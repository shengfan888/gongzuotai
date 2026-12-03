import {ensureListContext,listQuery} from './paging';
import { createHash,createHmac,randomUUID,timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { assetAccess,audit,projectAccess } from './access';
import { type Sql,type Actor,type CommandContext,type Payload,DomainError,invariant,expectedRevision,requireRole } from './contracts';

type Row=Record<string,any>;
const uuid=z.string().uuid(),purpose=z.enum(['sales_order','report_purchase','expert_order']),reference=z.string().trim().min(3).max(180).regex(/^[a-zA-Z0-9_:.\-]+$/),revision=z.number().int().positive();
const tables={sales_order:'sales_orders',report_purchase:'report_purchases',expert_order:'expert_orders'};
export function paymentGatewayConfig(){const secret=process.env.PAYMENT_GATEWAY_WEBHOOK_SECRET||'',merchant=process.env.PAYMENT_GATEWAY_MERCHANT_ID||'',provider=process.env.PAYMENT_GATEWAY_ID||'configured_gateway';return {secret,merchant,provider,enabled:secret.length>=32&&!!merchant&&/^[a-zA-Z0-9_-]{3,40}$/.test(provider)&&provider!=='manual'};}
function requiredConfig(){const c=paymentGatewayConfig();invariant(c.enabled,'外部支付网关尚未配置；请继续使用人工到账核验。','INTEGRATION_DISABLED',503);return c;}
async function target(db:Sql,projectId:string,kind:keyof typeof tables,id:string):Promise<Row>{
 const o=(await db.query(`SELECT o.*,p.customer_org_id AS project_customer_org_id FROM ${tables[kind]} o JOIN projects p ON p.id=o.project_id WHERE o.id=$1 AND o.project_id=$2 FOR UPDATE OF o`,[id,projectId])).rows[0];invariant(o,'关联订单不存在。','TARGET_NOT_FOUND',404);
 if(kind==='expert_order')invariant(o.active_scope_id&&o.quoted_minor!==null,'专家范围报价尚未被客户接受。');
 return {...o,total_minor:kind==='expert_order'?Number(o.quoted_minor):Number(o.total_minor),currency:kind==='expert_order'?'CNY':o.currency,customer_org_id:kind==='report_purchase'?o.buyer_org_id:o.project_customer_org_id};
}
async function committed(db:Sql,relatedId:string,exceptIntent?:string){
 const p=Number((await db.query("SELECT COALESCE(SUM(p.amount_minor-COALESCE((SELECT SUM(r.amount_minor) FROM refunds r WHERE r.payment_id=p.id AND r.status='succeeded'),0)),0) AS amount FROM payments p WHERE p.related_id=$1 AND p.status IN ('pending','processing','succeeded')",[relatedId])).rows[0].amount);
 const g=Number((await db.query("SELECT COALESCE(SUM(amount_minor),0) AS amount FROM payment_gateway_intents WHERE related_id=$1 AND status='pending' AND expires_at>now() AND ($2::uuid IS NULL OR id<>$2)",[relatedId,exceptIntent??null])).rows[0].amount);
 const d=Number((await db.query("SELECT COALESCE(SUM(amount_minor),0) AS amount FROM finance_allocations WHERE related_id=$1 AND status='draft' AND payment_id IS NULL",[relatedId])).rows[0].amount);return p+g+d;
}
export async function handlePaymentGatewayAction(action:string,payload:Payload,ctx:CommandContext):Promise<any|undefined>{
 const provider=await import('./commerce-provider');await provider.guardProviderRefundMutation(action,payload,ctx);
 if(!action.startsWith('payment.gateway.'))return undefined;const handled=await provider.handlePaymentProviderAction(action,payload,ctx);if(handled!==undefined)return handled;const {db,actor}=ctx;requireRole(actor,['ops','finance']);if(actor.role==='finance')invariant(actor.permissions.includes('project.finance'),'缺少项目财务权限。','FORBIDDEN',403);
 if(action==='payment.gateway.intent.create'){
  const cfg=requiredConfig();const p=z.object({project_id:uuid,purpose,related_id:uuid,expected_order_revision:revision,amount_minor:z.number().int().positive().max(Number.MAX_SAFE_INTEGER),merchant_reference:reference,expires_in_minutes:z.number().int().min(5).max(1440).default(60)}).strict().parse(payload);await projectAccess(db,actor,p.project_id);const o=await target(db,p.project_id,p.purpose,p.related_id);expectedRevision(o.revision,p.expected_order_revision);invariant(!['draft','cancelled','refunded'].includes(o.status),'订单当前不可登记网关收款目标。');invariant(o.currency==='CNY','当前适配器仅接受人民币收款。');
  invariant((await committed(db,o.id))+p.amount_minor<=o.total_minor,'已登记收款与有效网关目标累计超过订单金额。');const existing=(await db.query('SELECT id FROM payment_gateway_intents WHERE provider=$1 AND merchant_id=$2 AND merchant_reference=$3',[cfg.provider,cfg.merchant,p.merchant_reference])).rows[0];invariant(!existing,'该商户订单号已关联收款目标，请使用既有记录。','PAYMENT_CONFLICT',409);
  const id=randomUUID(),expires=new Date(Date.now()+p.expires_in_minutes*60000).toISOString();await db.query('INSERT INTO payment_gateway_intents(id,project_id,purpose,related_id,provider,merchant_id,merchant_reference,amount_minor,currency,customer_org_id,payee_org_id,expires_at,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)',[id,p.project_id,p.purpose,o.id,cfg.provider,cfg.merchant,p.merchant_reference,p.amount_minor,o.currency,o.customer_org_id,actor.org_id,expires,actor.id]);await audit(db,actor,action,id);return (await db.query('SELECT * FROM payment_gateway_intents WHERE id=$1',[id])).rows[0];
 }
 if(action==='payment.gateway.intent.cancel'){
  const p=z.object({id:uuid,expected_revision:revision,reason:z.string().trim().min(5).max(2000)}).strict().parse(payload);const i=(await db.query('SELECT * FROM payment_gateway_intents WHERE id=$1 FOR UPDATE',[p.id])).rows[0];invariant(i,'收款目标不存在。','NOT_FOUND',404);await projectAccess(db,actor,i.project_id);expectedRevision(i.revision,p.expected_revision);invariant(i.status==='pending','仅可取消本系统待收款目标。');await db.query("UPDATE payment_gateway_intents SET status='cancelled',revision=revision+1 WHERE id=$1",[i.id]);await audit(db,actor,action,i.id,{reason:p.reason});return {id:i.id,status:'cancelled',revision:i.revision+1,notice:'本系统已停止自动入账；外部商户订单需在对应渠道另行取消。'};
 }
 if(action==='payment.gateway.exception.resolve'){
  requireRole(actor,['finance']);const p=z.object({id:uuid,expected_revision:revision,evidence_ref:uuid,note:z.string().trim().min(10).max(4000)}).strict().parse(payload);const e=(await db.query('SELECT * FROM payment_gateway_exceptions WHERE id=$1 FOR UPDATE',[p.id])).rows[0];invariant(e,'网关异常不存在。','NOT_FOUND',404);if(e.project_id)await projectAccess(db,actor,e.project_id);expectedRevision(e.revision,p.expected_revision);invariant(e.status==='open','异常已经处置。');const a=await assetAccess(db,actor,p.evidence_ref);invariant(a.scan_status==='ready'&&a.rights_confirmed&&a.purpose==='finance'&&(!e.project_id||a.project_id===e.project_id),'请上传经检查的实际财务处置凭据。');await db.query("UPDATE payment_gateway_exceptions SET status='resolved',resolution_note=$2,evidence_ref=$3,resolved_by=$4,resolved_at=now(),revision=revision+1 WHERE id=$1",[e.id,p.note,a.id,actor.id]);await audit(db,actor,action,e.id);return {id:e.id,status:'resolved',revision:e.revision+1};
 }
 return undefined;
}
const eventSchema=z.object({event_id:reference,event_type:z.enum(['payment.succeeded','payment.failed']),merchant_id:z.string().min(1).max(120),merchant_reference:reference,intent_id:uuid,project_id:uuid,order_type:purpose,order_id:uuid,transaction_id:reference,amount_minor:z.number().int().positive().max(Number.MAX_SAFE_INTEGER),currency:z.string().regex(/^[A-Z]{3}$/),occurred_at:z.string().datetime({offset:true}),failure_code:z.string().max(100).optional()}).strict();
async function exception(db:Sql,event:Row,code:string,detail:string,dedupeSuffix=code){await db.query('INSERT INTO payment_gateway_exceptions(id,event_row_id,project_id,code,detail,dedupe_key) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(dedupe_key) DO NOTHING',[randomUUID(),event.id,event.project_id??null,code,detail,event.id+':'+dedupeSuffix]);}

/** Root passes the exact UTF-8 request text and runs this handler in one database transaction. */
export async function handlePaymentGatewayWebhook(db:Sql,rawBody:string,headers:{timestamp:string|null;signature:string|null},now=Date.now()){
 const cfg=requiredConfig();invariant(Buffer.byteLength(rawBody,'utf8')<=16384,'支付回调内容过大。','PAYLOAD_TOO_LARGE',413);
 invariant(headers.timestamp&&/^\d{10}$/.test(headers.timestamp)&&Math.abs(now/1000-Number(headers.timestamp))<=300,'支付回调时间戳无效或超出允许时间窗。','INVALID_WEBHOOK_SIGNATURE',401);
 const signature=headers.signature?.replace(/^sha256=/,'')??'';invariant(/^[a-fA-F0-9]{64}$/.test(signature),'支付回调签名无效。','INVALID_WEBHOOK_SIGNATURE',401);const expected=createHmac('sha256',cfg.secret).update(headers.timestamp+'.'+rawBody).digest();invariant(timingSafeEqual(expected,Buffer.from(signature,'hex')),'支付回调签名无效。','INVALID_WEBHOOK_SIGNATURE',401);
 const hash=createHash('sha256').update(rawBody).digest('hex');let input:unknown;try{input=JSON.parse(rawBody);}catch{input=null;}return applyVerifiedPaymentGatewayEvent(db,input,hash,cfg,now);
}
/** Internal entry: the caller must verify the enclosing response or webhook signature first. */
export async function applyVerifiedPaymentGatewayEvent(db:Sql,input:unknown,hash:string,cfg=requiredConfig(),now=Date.now()){
 if(input&&typeof input==='object'&&'event_type' in input&&String(input.event_type).startsWith('refund.')){const {handleProviderRefundEvent}=await import('./commerce-provider');return handleProviderRefundEvent(db,input,hash,cfg,now);}
 const parsed=eventSchema.safeParse(input),p=parsed.success?parsed.data:null;const payloadHash=p?gatewayPayloadHash(p):hash;
 const eventId=p?.event_id??'invalid:'+hash;const id=randomUUID();
 // Atomic insert serializes equal event IDs; do not catch database failures inside the transaction.
 const inserted=(await db.query("INSERT INTO payment_gateway_events(id,provider,merchant_id,event_id,body_sha256,event_type,transaction_id,amount_minor,currency,occurred_at,payload_sha256) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT(provider,merchant_id,event_id) DO NOTHING RETURNING *",[id,cfg.provider,cfg.merchant,eventId,hash,p?.event_type??null,p?.transaction_id??null,p?.amount_minor??null,p?.currency??null,p?.occurred_at??null,payloadHash])).rows[0];
 const event=inserted??(await db.query('SELECT * FROM payment_gateway_events WHERE provider=$1 AND merchant_id=$2 AND event_id=$3 FOR UPDATE',[cfg.provider,cfg.merchant,eventId])).rows[0];
 if(!inserted){if((event.payload_sha256??event.body_sha256)!==(event.payload_sha256?payloadHash:hash)){await exception(db,event,'EVENT_ID_CONFLICT','相同回调事件编号出现不同内容，原入账结果保持不变。',hash);return {ack:true,event_id:eventId,status:'exception'};}return {ack:true,event_id:eventId,status:event.status,payment_id:event.payment_id??undefined,duplicate:true};}
 const reject=async(code:string,detail:string)=>{await db.query("UPDATE payment_gateway_events SET status='exception',project_id=$2,intent_id=$3 WHERE id=$1",[event.id,event.project_id??null,event.intent_id??null]);await exception(db,event,code,detail);return {ack:true,event_id:eventId,status:'exception'};};
 if(!p)return reject('INVALID_PAYLOAD','已验签回调不符合字段协议；未记录原始内容，也未改变款项。');
 if(p.merchant_id!==cfg.merchant)return reject('MERCHANT_MISMATCH','签名对应的网关商户与回调商户不一致。');
 const intent=(await db.query('SELECT * FROM payment_gateway_intents WHERE id=$1 FOR UPDATE',[p.intent_id])).rows[0];
 if(!intent)return reject('UNKNOWN_INTENT','未找到预登记收款目标，需核查商户订单与项目对应关系。');
 event.project_id=intent.project_id;event.intent_id=intent.id;
 await db.query('UPDATE payment_gateway_events SET project_id=$2,intent_id=$3 WHERE id=$1',[event.id,intent.project_id,intent.id]);
 if(intent.provider!==cfg.provider||intent.merchant_id!==cfg.merchant||intent.merchant_reference!==p.merchant_reference||intent.project_id!==p.project_id||intent.purpose!==p.order_type||intent.related_id!==p.order_id)return reject('TARGET_MISMATCH','回调商户订单、项目、业务类型或关联订单与登记目标不一致。');
 if(Number(intent.amount_minor)!==p.amount_minor||intent.currency!==p.currency)return reject('AMOUNT_MISMATCH','回调金额或币种与预登记目标不一致，未计入到账。');
 if(Date.parse(p.occurred_at)>now+60000||Date.parse(p.occurred_at)<new Date(intent.created_at).getTime()-300000)return reject('EVENT_TIME_MISMATCH','交易发生时间早于收款目标或超出允许未来范围。');
 if(intent.status!=='pending'||new Date(intent.expires_at).getTime()<=now)return reject('INACTIVE_INTENT','收款目标已完成、取消、失败或过期，需人工核对渠道实际交易。');
 // Lock the commercial obligation before reserving the gateway transaction key and recording funds.
 let order:Row;try{order=await target(db,intent.project_id,intent.purpose,intent.related_id);}catch(e){if(e instanceof DomainError)return reject('INVALID_ORDER',e.message);throw e;}
 if(['draft','cancelled','refunded'].includes(order.status)||order.currency!==intent.currency||order.customer_org_id!==intent.customer_org_id)return reject('ORDER_CHANGED','订单状态、币种或收款主体已变化，需财务复核。');
 if(p.event_type==='payment.failed'){await db.query("UPDATE payment_gateway_intents SET status='failed',revision=revision+1 WHERE id=$1",[intent.id]);await db.query("UPDATE payment_gateway_events SET status='failed' WHERE id=$1",[event.id]);await exception(db,event,'CHANNEL_FAILED','已验签网关报告交易失败'+(p.failure_code?'：'+p.failure_code:'')+'，未生成到账记录。');return {ack:true,event_id:eventId,status:'failed'};}
 // Serialize transaction IDs across different intents/orders using an advisory transaction lock.
 await db.query('SELECT pg_advisory_xact_lock(hashtext($1))',[cfg.provider+':'+cfg.merchant+':'+p.transaction_id]);
 if((await db.query('SELECT id FROM payments WHERE provider=$1 AND provider_ref=$2',[cfg.provider,cfg.merchant+':'+p.transaction_id])).rows.length)return reject('TRANSACTION_REUSED','此渠道交易流水已用于另一笔入账，未重复记款。');
 if((await committed(db,order.id,intent.id))+p.amount_minor>order.total_minor)return reject('ORDER_AMOUNT_EXCEEDED','已到账、待核验款项及有效目标累计超过当前订单金额。');
 const paymentId=randomUUID();await db.query("INSERT INTO payments(id,project_id,direction,purpose,related_id,payer_org_id,payee_org_id,amount_minor,currency,status,provider,provider_ref,evidence_ref,entered_by,verification_note,verified_at) VALUES($1,$2,'receivable',$3,$4,$5,$6,$7,$8,'succeeded',$9,$10,$11,$12,'已验证配置网关签名、商户、订单、金额及币种',now())",[paymentId,intent.project_id,intent.purpose,intent.related_id,intent.customer_org_id,intent.payee_org_id,p.amount_minor,p.currency,cfg.provider,cfg.merchant+':'+p.transaction_id,'gateway-event:'+event.id,intent.created_by]);
 await db.query('UPDATE finance_flows SET occurred_at=$2 WHERE legacy_payment_id=$1',[paymentId,p.occurred_at]);
 await db.query("UPDATE payment_gateway_intents SET status='succeeded',payment_id=$2,revision=revision+1 WHERE id=$1",[intent.id,paymentId]);await db.query("UPDATE payment_gateway_events SET status='applied',payment_id=$2 WHERE id=$1",[event.id,paymentId]);
 if(intent.purpose==='report_purchase'){const net=Number((await db.query("SELECT COALESCE(SUM(p.amount_minor-COALESCE((SELECT SUM(r.amount_minor) FROM refunds r WHERE r.payment_id=p.id AND r.status='succeeded'),0)),0) AS amount FROM payments p WHERE p.related_id=$1 AND p.purpose='report_purchase' AND p.status='succeeded'",[order.id])).rows[0].amount);if(net===Number(order.total_minor)){await db.query("UPDATE report_purchases SET status='paid',revision=revision+1 WHERE id=$1",[order.id]);await db.query("INSERT INTO report_entitlements(id,project_id,owner_user_id,owner_org_id,template_id,status,purchase_id) VALUES($1,$2,$3,$4,$5,'active',$6) ON CONFLICT(purchase_id) DO UPDATE SET status='active'",[randomUUID(),order.project_id,order.buyer_user_id,order.buyer_org_id,order.template_id,order.id]);}}
 await db.query("UPDATE payment_gateway_intents SET external_state='paid',provider_checked_at=now() WHERE id=$1",[intent.id]);await db.query("UPDATE payment_provider_operations SET status='succeeded',lease_token=NULL,lease_until=NULL,revision=revision+1,updated_at=now() WHERE intent_id=$1 AND kind='order' AND status<>'succeeded'",[intent.id]);
 await db.query('INSERT INTO audit_events(id,actor_id,action,object_id,details) VALUES($1,NULL,$2,$3,$4)',[randomUUID(),'payment.gateway.verified',paymentId,JSON.stringify({event_id:event.id,intent_id:intent.id,provider:cfg.provider})]);return {ack:true,event_id:eventId,status:'applied',payment_id:paymentId};
}
export async function readPaymentGateway(db:Sql,actor:Actor,projectIds:string[]){
 db=ensureListContext(db,actor);
 const finance=actor.role==='finance'&&actor.permissions.includes('project.finance');if(actor.role!=='ops'&&!finance)return {gateway_intents:[],gateway_events:[],gateway_exceptions:[]};
 const cfg=paymentGatewayConfig();return {payment_gateway:{enabled:cfg.enabled,provider:cfg.provider,merchant_id:cfg.enabled?cfg.merchant:null},gateway_intents:(await listQuery(db,'gateway_intents','SELECT * FROM payment_gateway_intents WHERE project_id=ANY($1::uuid[]) ORDER BY created_at DESC',[projectIds])).rows.map(i=>({...i,status:i.status==='pending'&&new Date(i.expires_at).getTime()<=Date.now()?'expired':i.status})),gateway_events:(await listQuery(db,'gateway_events','SELECT * FROM payment_gateway_events WHERE project_id=ANY($1::uuid[]) OR ($2::boolean AND project_id IS NULL) ORDER BY created_at DESC',[projectIds,finance])).rows,gateway_exceptions:(await listQuery(db,'gateway_exceptions','SELECT * FROM payment_gateway_exceptions WHERE project_id=ANY($1::uuid[]) OR ($2::boolean AND project_id IS NULL) ORDER BY created_at DESC',[projectIds,finance])).rows};
}

export function gatewayPayloadHash(value:Record<string,unknown>){return createHash('sha256').update(JSON.stringify(Object.fromEntries(Object.keys(value).sort().map(k=>[k,value[k]])))).digest('hex');}
