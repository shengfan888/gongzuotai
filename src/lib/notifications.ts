import {createHash,createHmac,randomUUID,randomBytes,createCipheriv,createDecipheriv,timingSafeEqual} from 'node:crypto';
import {z} from 'zod';
import {Actor,CommandContext,Database,DomainError,expectedRevision,invariant,Payload,Sql} from './contracts';
import {appMode,appSecret} from './config';
import {audit,projectAccess} from './access';
import {userProjection} from './auth';
import {canReadDeliveredAsset} from './activity-delivery';
import {maintainSourcing,sourcingNotificationRecipients,supplierSourcingSmsTemplate} from './sourcing';

const uuid=z.string().uuid(),channel=z.enum(['sms','email','wechat']);
const key=()=>createHash('sha256').update(appSecret()).digest();
function seal(text:string){const iv=randomBytes(12),c=createCipheriv('aes-256-gcm',key(),iv);return [iv.toString('hex'),Buffer.concat([c.update(text,'utf8'),c.final()]).toString('hex'),c.getAuthTag().toString('hex')].join('.')}
function unseal(text:string){const [iv,data,tag]=text.split('.'),c=createDecipheriv('aes-256-gcm',key(),Buffer.from(iv,'hex'));c.setAuthTag(Buffer.from(tag,'hex'));return Buffer.concat([c.update(Buffer.from(data,'hex')),c.final()]).toString('utf8')}
export function notificationGateway(){
 const raw=process.env.NOTIFICATION_GATEWAY_URL,secret=process.env.NOTIFICATION_GATEWAY_SECRET;
 if(!raw||!secret||secret.length<32)return null;
 try{const url=new URL(raw);if(url.username||url.password||url.search||url.hash)return null;if(url.protocol!=='https:'&&!(appMode()==='demo'&&url.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(url.hostname)))return null;return {url:url.toString().replace(/\/$/,''),secret}}catch{return null}
}
async function gatewayPost(path:string,id:string,data:Payload){
 const config=notificationGateway();invariant(config,'业务通知渠道未配置，保留人工通知。','CHANNEL_UNAVAILABLE',503);
 const body=JSON.stringify(data),timestamp=String(Math.floor(Date.now()/1000));
 const res=await fetch(config.url+path,{method:'POST',redirect:'error',headers:{'Content-Type':'application/json','Idempotency-Key':id,'x-sf-timestamp':timestamp,'x-sf-signature':createHmac('sha256',config.secret).update(timestamp+'.'+body).digest('hex')},body,signal:AbortSignal.timeout(10000)});
 invariant(res.ok,'通知渠道未受理，稍后重试。','PROVIDER_UNAVAILABLE',503);
 const reader=res.body?.getReader();let size=0;const chunks:Uint8Array[]=[];
 if(reader)while(true){const p=await reader.read();if(p.done)break;size+=p.value.length;if(size>16384){await reader.cancel();throw new Error('provider response limit')}chunks.push(p.value)}
 return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
async function consent(db:Sql,userId:string,purpose:string){return (await db.query('SELECT choice FROM consent_records WHERE user_id=$1 AND purpose=$2 ORDER BY recorded_at DESC,id DESC LIMIT 1',[userId,purpose])).rows[0]?.choice===true}

/** Resolve the current audience; no contact details or private event body enter the queue. */
async function recipients(db:Sql,event:Payload):Promise<string[]>{
 if(event.event_type==='supplier.sourcing.invitation')return sourcingNotificationRecipients(db,event.object_id);
 if(event.event_type==='activity.delivery.notification')return (await db.query(`SELECT DISTINCT s.owner_user_id AS id FROM activity_deliveries d JOIN activity_delivery_recipients r ON r.delivery_id=d.id JOIN participations p ON p.id=r.participation_id JOIN person_profiles s ON s.id=p.person_id JOIN project_members m ON m.project_id=d.project_id AND m.user_id=s.owner_user_id AND m.status='active' AND (m.expires_at IS NULL OR m.expires_at>now()) WHERE d.id=$1 AND d.status='published' AND (d.expires_at IS NULL OR d.expires_at>now()) AND p.registration_state='confirmed' AND (p.account_user_id=s.owner_user_id OR p.registered_by=s.owner_user_id) AND (s.age_band<>'child' OR s.guardian_consent)`,[event.object_id])).rows.map(r=>r.id);
 if(event.event_type==='resource.maintenance')return (await db.query(`SELECT m.user_id AS id FROM resource_maintenance_tasks t JOIN supplier_members m ON m.supplier_id=t.supplier_id AND m.status='active' WHERE t.id=$1 AND t.status='open' AND (m.role='owner' OR (t.reason LIKE 'price_%' AND m.role='finance') OR (t.reason NOT LIKE 'price_%' AND m.role='editor'))`,[event.object_id])).rows.map(r=>r.id);
 const table=event.event_type.startsWith('complaint.')?'complaints':event.event_type==='feedback_improvement.overdue'?'feedback_improvements':null;
 if(!table)return [];
 const row=(await db.query(`SELECT owner_id,project_id,status FROM ${table} WHERE id=$1`,[event.object_id])).rows[0];
 if(!row?.owner_id||['resolved','done','closed'].includes(row.status))return [];
 const u=(await db.query("SELECT * FROM users WHERE id=$1 AND status='active'",[row.owner_id])).rows[0];if(!u)return [];
 try{await projectAccess(db,userProjection(u),row.project_id);return [u.id]}catch(e){if(e instanceof DomainError)return [];throw e}
}
async function eligible(db:Sql,event:Payload,user:Payload,ch:string){
 if(user.status!=='active'||!(await recipients(db,event)).includes(user.id))return false;
 if(event.event_type==='supplier.sourcing.invitation')return ch==='sms'&&!!user.phone_verified_at&&!!user.phone_cipher;
 if(!(await db.query('SELECT 1 FROM notification_preferences WHERE user_id=$1 AND channel=$2 AND enabled',[user.id,ch])).rows.length)return false;
 if(event.event_type==='activity.delivery.notification'){
  if(!await consent(db,user.id,'activity_notification'))return false;
  const d=(await db.query('SELECT * FROM activity_deliveries WHERE id=$1',[event.object_id])).rows[0];
  if(d?.kind==='material'){const a=(await db.query('SELECT * FROM media_assets WHERE id=$1',[d.asset_id])).rows[0];if(!await canReadDeliveredAsset(db,userProjection(user),a))return false}
 }
 return true;
}
export async function handleNotifications(action:string,payload:Payload,{db,actor}:CommandContext):Promise<any|undefined>{
 if(action==='notification.preference.save'){
  const p=z.object({channel,enabled:z.boolean(),expected_revision:z.number().int().min(0)}).strict().parse(payload);
  await db.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[actor.id]);const old=(await db.query('SELECT * FROM notification_preferences WHERE user_id=$1 AND channel=$2',[actor.id,p.channel])).rows[0];expectedRevision(old?.revision??0,p.expected_revision);
  const result=(await db.query('INSERT INTO notification_preferences(user_id,channel,enabled) VALUES($1,$2,$3) ON CONFLICT(user_id,channel) DO UPDATE SET enabled=EXCLUDED.enabled,revision=notification_preferences.revision+1,updated_at=now() RETURNING channel,enabled,revision',[actor.id,p.channel,p.enabled])).rows[0];
  if(!p.enabled)await db.query("UPDATE notification_jobs SET status='cancelled',last_error='接收人已关闭此渠道。',revision=revision+1 WHERE recipient_id=$1 AND channel=$2 AND status IN ('queued','retry','manual_required')",[actor.id,p.channel]);
  await audit(db,actor,action,actor.id,{channel:p.channel,enabled:p.enabled});return result;
 }
 if(action==='notification.binding.request'){
  const p=z.object({channel:z.enum(['email','wechat']),email:z.string().email().max(254).optional()}).strict().parse(payload);invariant(notificationGateway(),'请先配置业务通知渠道。','CHANNEL_UNAVAILABLE',503);invariant(p.channel==='email'?!!p.email:!p.email,'邮箱绑定需填写邮箱；微信绑定不接受邮箱。');
  await db.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[actor.id]);
  invariant(!(await db.query("SELECT 1 FROM notification_bindings WHERE user_id=$1 AND channel=$2 AND created_at>now()-interval '1 minute'",[actor.id,p.channel])).rows.length,'请稍后再申请，上一条验证可能仍在处理中。','RATE_LIMIT',429);
  await db.query("UPDATE notification_bindings SET status='revoked',target_cipher=NULL,verification_url=NULL WHERE user_id=$1 AND channel=$2 AND status IN ('queued','running','pending')",[actor.id,p.channel]);
  const row=(await db.query('INSERT INTO notification_bindings(id,user_id,channel,target_cipher) VALUES($1,$2,$3,$4) RETURNING id,channel,status,expires_at',[randomUUID(),actor.id,p.channel,p.email?seal(p.email):null])).rows[0];await audit(db,actor,action,row.id,{channel:p.channel});return row;
 }
 if(action==='notification.binding.revoke'){
  const p=z.object({id:uuid}).strict().parse(payload);const result=(await db.query("UPDATE notification_bindings SET status='revoked',target_cipher=NULL,verification_url=NULL WHERE id=$1 AND user_id=$2 RETURNING id,status",[p.id,actor.id])).rows[0];invariant(result,'渠道绑定不存在。','NOT_FOUND',404);await audit(db,actor,action,p.id);return result;
 }
 if(action==='notification.retry'){
  const p=z.object({id:uuid,expected_revision:z.number().int()}).strict().parse(payload);const row=(await db.query('SELECT j.*,e.event_type,e.object_id FROM notification_jobs j JOIN outbox_events e ON e.id=j.event_id WHERE j.id=$1 FOR UPDATE OF j',[p.id])).rows[0];invariant(row&&row.recipient_id===actor.id,'只能重试发送给本人的提醒。','FORBIDDEN',403);expectedRevision(row.revision,p.expected_revision);invariant(['failed','manual_required'].includes(row.status),'此提醒无需重试。');invariant(notificationGateway(),'渠道未配置。','CHANNEL_UNAVAILABLE',503);
  invariant(row.event_type!=='supplier.sourcing.invitation'||!row.dispatched_at,'这项需求短信已经请求过渠道，请核对回执；不能盲目重发未知结果。','DELIVERY_UNCERTAIN',409);
  const user=(await db.query('SELECT * FROM users WHERE id=$1',[actor.id])).rows[0];invariant(await eligible(db,row,user,row.channel),'授权或订阅已失效，请先核对。','FORBIDDEN',403);
  const result=(await db.query("UPDATE notification_jobs SET status='retry',next_attempt_at=now(),last_error=NULL,revision=revision+1 WHERE id=$1 RETURNING id,status",[row.id])).rows[0];await audit(db,actor,action,row.id);return result;
 }
}
export async function readNotifications(db:Sql,actor:Actor,before?:string){
 let cursor:{created_at:string;id:string}|null=null;
 if(before){invariant(before.length<=1024&&/^[\w-]+$/.test(before),'分页游标无效。','INVALID_CURSOR',400);try{cursor=z.object({created_at:z.string().datetime(),id:uuid}).parse(JSON.parse(Buffer.from(before,'base64url').toString('utf8')))}catch{throw new DomainError(400,'INVALID_CURSOR','分页游标无效，请回到第一页。')}}
 const preferences=(await db.query('SELECT channel,enabled,revision FROM notification_preferences WHERE user_id=$1',[actor.id])).rows;
 const bindings=(await db.query("SELECT id,channel,status,verification_url,expires_at,last_error,created_at FROM (SELECT *,row_number() OVER(PARTITION BY channel,(status='verified') ORDER BY created_at DESC,id DESC) AS n FROM notification_bindings WHERE user_id=$1 AND status IN ('queued','running','pending','verified','failed')) current_bindings WHERE n=1 ORDER BY created_at DESC",[actor.id])).rows;
 const jobs=(await db.query('SELECT j.id,j.channel,j.status,j.attempts,j.last_error,j.created_at,j.accepted_at,j.delivered_at,j.revision,e.event_type FROM notification_jobs j JOIN outbox_events e ON e.id=j.event_id WHERE j.recipient_id=$1 AND ($2::timestamptz IS NULL OR (j.created_at,j.id)<($2::timestamptz,$3::uuid)) ORDER BY j.created_at DESC,j.id DESC LIMIT 21',[actor.id,cursor?.created_at??null,cursor?.id??null])).rows;
 const next=jobs.length>20?jobs[19]:null;
 const phoneVerified=!!(await db.query('SELECT 1 FROM users WHERE id=$1 AND phone_verified_at IS NOT NULL AND phone_cipher IS NOT NULL',[actor.id])).rows.length;
 return {configured:!!notificationGateway(),phone_verified:phoneVerified,preferences,bindings,jobs:jobs.slice(0,20),next_cursor:next?Buffer.from(JSON.stringify({created_at:new Date(next.created_at).toISOString(),id:next.id})).toString('base64url'):null};
}
export async function processNotifications(db:Database,limit=10){
 let prepared=0,accepted=0,failed=0;
 await maintainSourcing(db);
 await db.query("UPDATE notification_bindings SET status='expired',target_cipher=NULL,verification_url=NULL WHERE status IN ('queued','running','pending') AND expires_at<=now()");
 await db.query("UPDATE notification_bindings SET status='queued' WHERE status='running' AND started_at<now()-interval '2 minutes'");
 await db.query("UPDATE notification_jobs SET status=CASE WHEN sourcing_delivery_key IS NOT NULL AND dispatched_at IS NOT NULL THEN 'unknown' ELSE 'retry' END,next_attempt_at=now(),last_error=CASE WHEN sourcing_delivery_key IS NOT NULL AND dispatched_at IS NOT NULL THEN '发送结果未知，请核查渠道记录，系统不会自动重发。' ELSE '发送中断，将用原请求编号重试。' END WHERE status='sending' AND started_at<now()-interval '2 minutes'");
 await db.query("UPDATE notification_jobs SET status=CASE WHEN sourcing_delivery_key IS NOT NULL THEN 'unknown' ELSE 'manual_required' END,last_error='渠道受理后超过24小时未返回送达回执，请核对渠道记录。',revision=revision+1 WHERE status='accepted' AND accepted_at<now()-interval '24 hours'");
 await db.transaction(async tx=>{
  const events=(await tx.query("SELECT * FROM outbox_events WHERE notification_prepared_at IS NULL AND event_type IN ('activity.delivery.notification','resource.maintenance','complaint.created','complaint.overdue','feedback_improvement.overdue') ORDER BY created_at LIMIT 20 FOR UPDATE SKIP LOCKED")).rows;
  for(const e of events){for(const id of await recipients(tx,e)){
   const prefs=(await tx.query('SELECT channel FROM notification_preferences WHERE user_id=$1 AND enabled',[id])).rows;
   for(const p of prefs)await tx.query('INSERT INTO notification_jobs(id,event_id,recipient_id,channel) VALUES($1,$2,$3,$4) ON CONFLICT(event_id,recipient_id,channel) DO NOTHING',[randomUUID(),e.id,id,p.channel]);
  }await tx.query("UPDATE outbox_events SET notification_prepared_at=now(),status=CASE WHEN EXISTS(SELECT 1 FROM notification_jobs WHERE event_id=$1) THEN 'queued' ELSE 'manual_required' END WHERE id=$1",[e.id]);prepared++}
 });
 const config=notificationGateway();
 if(config){const binding=await db.transaction(async tx=>{const b=(await tx.query("SELECT * FROM notification_bindings WHERE status='queued' AND attempts<3 ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED")).rows[0];if(b)await tx.query("UPDATE notification_bindings SET status='running',attempts=attempts+1,started_at=now() WHERE id=$1",[b.id]);return b});
  if(binding)try{const result=z.object({binding_id:uuid,verification_url:z.string().url().optional()}).parse(await gatewayPost('/bindings',binding.id,{binding_id:binding.id,user_ref:binding.user_id,channel:binding.channel,...(binding.target_cipher?{email:unseal(binding.target_cipher)}:{}),expires_at:new Date(binding.expires_at).toISOString()}));invariant(result.binding_id===binding.id,'渠道绑定编号不匹配。');if(result.verification_url)invariant(new URL(result.verification_url).origin===new URL(config.url).origin,'绑定地址不属于配置的验证渠道。');await db.query("UPDATE notification_bindings SET status='pending',verification_url=$2,last_error=NULL WHERE id=$1 AND status='running'",[binding.id,result.verification_url??null])}catch{await db.query("UPDATE notification_bindings SET status='failed',last_error='验证请求未完成，请稍后重新申请。' WHERE id=$1 AND status='running'",[binding.id]);failed++}
 }
 for(let i=0;i<Math.min(30,Math.max(1,limit));i++){
  const job=await db.transaction(async tx=>{const row=(await tx.query("SELECT j.*,e.event_type,e.object_id FROM notification_jobs j JOIN outbox_events e ON e.id=j.event_id WHERE j.status IN ('queued','retry') AND j.next_attempt_at<=now() ORDER BY j.created_at LIMIT 1 FOR UPDATE OF j SKIP LOCKED")).rows[0];if(row)await tx.query("UPDATE notification_jobs SET status='sending',started_at=now(),attempts=attempts+1,revision=revision+1 WHERE id=$1",[row.id]);return row});if(!job)break;
  try{
   const user=(await db.query('SELECT * FROM users WHERE id=$1',[job.recipient_id])).rows[0];
   if(!user||!await eligible(db,job,user,job.channel)){await db.query("UPDATE notification_jobs SET status='cancelled',last_error='订阅或接收范围已失效。',revision=revision+1 WHERE id=$1 AND status='sending'",[job.id]);continue}
   let destination:Payload;
   if(job.channel==='sms'){invariant(user.phone_verified_at&&user.phone_cipher,'尚无经验证的接收手机号。','DESTINATION_UNAVAILABLE');destination={phone:unseal(user.phone_cipher)}}
   else{const binding=(await db.query("SELECT id,provider_ref FROM notification_bindings WHERE user_id=$1 AND channel=$2 AND status='verified'",[user.id,job.channel])).rows[0];invariant(binding?.provider_ref,'请先验证此通知渠道的接收账号。','DESTINATION_UNAVAILABLE');destination={binding_id:binding.id,provider_ref:binding.provider_ref}}
   invariant(config,'通知渠道未配置，请人工跟进。','CHANNEL_UNAVAILABLE');
   if(job.event_type==='supplier.sourcing.invitation'){
    invariant(supplierSourcingSmsTemplate(),'供应商需求短信模板尚未完成渠道验收，请人工跟进。','CHANNEL_UNAVAILABLE');
   }
   const fingerprint=createHmac('sha256',appSecret()).update('notification-destination|'+JSON.stringify({channel:job.channel,destination,gateway:config.url})).digest('hex');
   if(job.destination_fingerprint&&job.destination_fingerprint!==fingerprint){await db.query("UPDATE notification_jobs SET status='cancelled',last_error='原接收账号或通知渠道已变化，原请求停止重发，请核对原送达记录。',revision=revision+1 WHERE id=$1 AND status='sending'",[job.id]);continue}
   const dispatch=await db.transaction(async tx=>{
    if(job.event_type==='supplier.sourcing.invitation'){
     // Close/version/subscription changes and per-number throttling serialize with the final send gate.
     const reference=(await tx.query('SELECT demand_id,supplier_id FROM supplier_demand_recipients WHERE id::text=$1',[job.object_id])).rows[0];
     if(!reference)return null;
     await tx.query('SELECT id FROM supplier_demands WHERE id=$1 FOR UPDATE',[reference.demand_id]);
     await tx.query('SELECT id FROM organizations WHERE id=$1 FOR UPDATE',[reference.supplier_id]);
     await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))',['sourcing-sms:'+user.phone_lookup_hash]);
     if(!await eligible(tx,job,user,job.channel)){await tx.query("UPDATE notification_jobs SET status='cancelled',last_error='需求或订阅在发送前已失效。',revision=revision+1 WHERE id=$1 AND status='sending' AND dispatched_at IS NULL",[job.id]);return null;}
     const sent=(await tx.query("SELECT count(*)::int AS n FROM notification_jobs j JOIN users u ON u.id=j.recipient_id WHERE j.sourcing_delivery_key IS NOT NULL AND j.dispatched_at>now()-interval '1 hour' AND u.phone_lookup_hash=$1 AND j.id<>$2",[user.phone_lookup_hash,job.id])).rows[0];
     invariant(Number(sent.n)<3,'该号码一小时内已发送三项需求提醒，请人工跟进。','CHANNEL_UNAVAILABLE');
    }
    return (await tx.query("UPDATE notification_jobs SET destination_fingerprint=$2,dispatched_at=COALESCE(dispatched_at,now()) WHERE id=$1 AND status='sending' RETURNING id",[job.id,fingerprint])).rows[0];
   });if(!dispatch)continue;
   const result=z.object({notification_id:uuid,provider_message_id:z.string().min(1).max(200),status:z.literal('accepted')}).parse(await gatewayPost('/messages',job.id,{notification_id:job.id,recipient_ref:user.id,channel:job.channel,destination,template:job.event_type==='supplier.sourcing.invitation'?supplierSourcingSmsTemplate():job.event_type,message:job.event_type==='activity.delivery.notification'?'您有一项活动通知，请登录晟帆国旅查看。':job.event_type==='supplier.sourcing.invitation'?'您有一项合作需求邀请，请登录晟帆国旅查看。':'您有一项服务事项待处理，请登录晟帆国旅查看。'}));invariant(result.notification_id===job.id,'通知编号不匹配。');
   await db.query("UPDATE notification_jobs SET status='accepted',provider_message_id=$2,accepted_at=now(),last_error=NULL,revision=revision+1 WHERE id=$1 AND status='sending'",[job.id,result.provider_message_id]);accepted++;
  }catch(e){const manual=e instanceof DomainError&&['DESTINATION_UNAVAILABLE','CHANNEL_UNAVAILABLE'].includes(e.code);const exhausted=job.attempts+1>=5;
   const uncertain=job.event_type==='supplier.sourcing.invitation'&&!!(await db.query('SELECT dispatched_at FROM notification_jobs WHERE id=$1',[job.id])).rows[0]?.dispatched_at;
   await db.query("UPDATE notification_jobs SET status=$2,last_error=$3,next_attempt_at=now()+($4::int*interval '1 second'),revision=revision+1 WHERE id=$1 AND status='sending'",[job.id,uncertain?'unknown':manual?'manual_required':exhausted?'failed':'retry',uncertain?'渠道发送结果未知，请核查渠道记录，系统不会自动重发。':manual?(e as Error).message:exhausted?'多次发送未获受理，请人工核对。':'渠道暂未受理，将使用原通知编号重试。',Math.min(3600,30*2**job.attempts)]);failed++;
  }
 }
 await syncEventStates(db);
 return {prepared,accepted,failed};
}
async function syncEventStates(db:Sql){await db.query(`UPDATE outbox_events e SET status=q.state FROM (SELECT event_id,CASE WHEN bool_and(status='delivered') THEN 'delivered' WHEN bool_or(status IN ('queued','sending','retry')) THEN 'queued' WHEN bool_or(status='unknown') THEN 'unknown' WHEN bool_or(status IN ('failed','manual_required')) THEN 'manual_required' WHEN bool_or(status='accepted') THEN 'awaiting_receipt' ELSE 'cancelled' END AS state FROM notification_jobs GROUP BY event_id) q WHERE e.id=q.event_id AND e.status<>q.state`)}
export async function handleNotificationReceipt(db:Sql,raw:string,headers:{timestamp:string|null;signature:string|null}){
 const config=notificationGateway();invariant(config,'通知回执渠道未配置。','CHANNEL_UNAVAILABLE',503);
 const ts=headers.timestamp??'',signature=(headers.signature??'').replace(/^sha256=/,'');
 invariant(/^\d{10}$/.test(ts)&&Math.abs(Date.now()/1000-Number(ts))<=300&&/^[a-f0-9]{64}$/i.test(signature),'回执签名或时间窗无效。','INVALID_SIGNATURE',401);
 const expected=createHmac('sha256',config.secret).update(ts+'.'+raw).digest();invariant(timingSafeEqual(expected,Buffer.from(signature,'hex')),'回执签名无效。','INVALID_SIGNATURE',401);
 let input:unknown;try{input=JSON.parse(raw)}catch{throw new DomainError(400,'INVALID_JSON','回执格式无效。')}
 const p=z.discriminatedUnion('event_type',[
  z.object({event_id:z.string().min(8).max(200),event_type:z.literal('binding.verified'),binding_id:uuid,user_ref:uuid,channel:z.enum(['email','wechat']),provider_ref:z.string().min(1).max(200)}).strict(),
  z.object({event_id:z.string().min(8).max(200),event_type:z.literal('message.receipt'),notification_id:uuid,provider_message_id:z.string().min(1).max(200),status:z.enum(['delivered','failed']),occurred_at:z.string().datetime()}).strict()
 ]).parse(input);const hash=createHash('sha256').update(raw).digest('hex');
 await db.query('SELECT pg_advisory_xact_lock(hashtext($1))',['notification:'+p.event_id]);const old=(await db.query('SELECT * FROM notification_receipts WHERE event_id=$1',[p.event_id])).rows[0];
 if(old){invariant(old.body_hash===hash,'同一回执编号内容不同。','EVENT_CONFLICT',409);return {ack:true,status:old.outcome}}
 let outcome:string='ignored';
 if(p.event_type==='binding.verified'){
  await db.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[p.user_ref]);const b=(await db.query('SELECT * FROM notification_bindings WHERE id=$1 FOR UPDATE',[p.binding_id])).rows[0];
  invariant(b&&b.user_id===p.user_ref&&b.channel===p.channel,'绑定回执对象不匹配。','BINDING_MISMATCH',422);
  if((['running','pending'].includes(b.status)||(b.status==='failed'&&b.attempts>0))&&new Date(b.expires_at)>new Date()){
   await db.query("UPDATE notification_bindings SET status='revoked',target_cipher=NULL,verification_url=NULL WHERE user_id=$1 AND channel=$2 AND status='verified'",[b.user_id,b.channel]);
   await db.query("UPDATE notification_bindings SET status='verified',provider_ref=$2,verified_at=now(),target_cipher=NULL,verification_url=NULL WHERE id=$1",[b.id,p.provider_ref]);outcome='verified';
  }
  await db.query('INSERT INTO notification_receipts(event_id,body_hash,binding_id,outcome) VALUES($1,$2,$3,$4)',[p.event_id,hash,p.binding_id,outcome]);
 }else{
  const job=(await db.query('SELECT * FROM notification_jobs WHERE id=$1 FOR UPDATE',[p.notification_id])).rows[0];invariant(job,'通知目标不存在。','NOT_FOUND',404);
  invariant(job.dispatched_at,'此通知没有向渠道发起过请求，不能接受送达回执。','MESSAGE_NOT_DISPATCHED',422);
  invariant(!job.provider_message_id||job.provider_message_id===p.provider_message_id,'渠道通知编号不匹配。','MESSAGE_MISMATCH',422);invariant(Date.parse(p.occurred_at)<=Date.now()+300000&&Date.parse(p.occurred_at)>=new Date(job.created_at).getTime()-300000,'送达时间不合理。');
  if(['sending','accepted','retry','manual_required','failed','unknown'].includes(job.status)){
   outcome=p.status;await db.query("UPDATE notification_jobs SET status=$2,provider_message_id=$3,delivered_at=CASE WHEN $2='delivered' THEN $4::timestamptz ELSE NULL END,last_error=CASE WHEN $2='failed' THEN '渠道报告送达失败，请核对后重试。' ELSE NULL END,revision=revision+1 WHERE id=$1",[job.id,p.status,p.provider_message_id,p.occurred_at]);
  }else outcome=job.status;
  await db.query('INSERT INTO notification_receipts(event_id,body_hash,job_id,outcome) VALUES($1,$2,$3,$4)',[p.event_id,hash,job.id,outcome]);
 }
 await syncEventStates(db);return {ack:true,status:outcome};
}
