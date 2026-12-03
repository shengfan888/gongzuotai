import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {assetAccess,projectAccess} from './access';
import {appMode} from './config';
import {type Actor,type Payload,type Sql,invariant,requireRole} from './contracts';
export type LedgerRow=Record<string,any>;
export const ledgerUuid=z.string().uuid();
export const ledgerMoney=z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const ledgerPurpose=z.enum(['sales_order','purchase_order','report_purchase','expert_order']);
export const ledgerText=z.string().trim().min(1).max(2000);
export const ledgerDate=z.string().datetime({offset:true}).refine(value=>Date.parse(value)<=Date.now()+86400000,'实际日期不能晚于明天');
export const ledgerFinance=(actor:Actor)=>actor.role==='finance'&&actor.permissions.includes('project.finance');
export function ledgerStaff(actor:Actor){requireRole(actor,['ops','finance']);if(actor.role==='finance')invariant(ledgerFinance(actor),'需要财务项目核验权限。','FORBIDDEN',403);invariant(actor.org_id,'请先选择有效的工作组织。','FORBIDDEN',403);}
export function requireLedgerFinance(actor:Actor){invariant(ledgerFinance(actor),'仅具有项目财务权限的财务人员可以办理。','FORBIDDEN',403);}
export async function ledgerAccount(db:Sql,actor:Actor,id:string):Promise<LedgerRow>{ledgerStaff(actor);const row=(await db.query("SELECT * FROM finance_accounts WHERE id=$1 AND org_id=$2 AND status='active'",[id,actor.org_id])).rows[0];invariant(row,'本方收付账户不存在或已停用。','NOT_FOUND',404);return row;}
export async function ledgerEvidence(db:Sql,actor:Actor,ref:string){
 if(actor.is_demo&&appMode()==='demo'&&ref.startsWith('演练：'))return;
 invariant(ledgerUuid.safeParse(ref).success,'请先上传并选择实际财务凭据。','EVIDENCE_REQUIRED',422);
 const asset=await assetAccess(db,actor,ref);invariant(asset.purpose==='finance'&&asset.scan_status==='ready','请选择已经通过文件检查的财务凭据。','EVIDENCE_NOT_READY',422);
 invariant(asset.org_id===actor.org_id||asset.owner_id===actor.id||(!!asset.project_id&&ledgerFinance(actor)),'凭据不属于本工作组织或当前有权核验的项目。','FORBIDDEN',403);
}
export async function ledgerFlow(db:Sql,actor:Actor,id:string,lock=true):Promise<LedgerRow>{
 ledgerStaff(actor);if(lock)await db.query('SELECT id FROM finance_flows WHERE id=$1 FOR UPDATE',[id]);
 const row=(await db.query('SELECT * FROM finance_flow_balances WHERE id=$1 AND (own_org_id=$2 OR (own_org_id IS NULL AND ($4::boolean OR entered_by=$3))) AND ($4::boolean OR entered_by=$3)',[id,actor.org_id,actor.id,ledgerFinance(actor)])).rows[0];invariant(row,'流水不存在或无权读取原始流水。','NOT_FOUND',404);return row;
}
export async function ledgerTarget(db:Sql,actor:Actor,projectId:string,purpose:string,id:string,lock=true):Promise<LedgerRow>{
 ledgerStaff(actor);await projectAccess(db,actor,projectId);
 const tables:Record<string,string>={sales_order:'sales_orders',purchase_order:'purchase_orders',report_purchase:'report_purchases',expert_order:'expert_orders'};
 const table=tables[purpose];invariant(table,'账款对象无效。');
 const row=(await db.query(`SELECT * FROM ${table} WHERE id=$1 AND project_id=$2${lock?' FOR UPDATE':''}`,[id,projectId])).rows[0];invariant(row,'订单不属于所选项目。','NOT_FOUND',404);
 if(purpose==='expert_order')invariant(row.active_scope_id&&row.quoted_minor!==null,'专家服务范围与价格尚未被接受。');
 return {...row,purpose,total_minor:Number(purpose==='expert_order'?row.quoted_minor:row.total_minor),currency:row.currency||'CNY',customer_org_id:row.customer_org_id||row.buyer_org_id||null};
}
export async function ledgerCommitted(db:Sql,purpose:string,relatedId:string,excludeDraftIds:string[]=[]){
 const paid=Number((await db.query("SELECT COALESCE(SUM(p.amount_minor-COALESCE((SELECT SUM(r.amount_minor) FROM refunds r WHERE r.payment_id=p.id AND r.status='succeeded'),0)),0) AS n FROM payments p WHERE p.purpose=$1 AND p.related_id=$2 AND p.status IN ('pending','processing','succeeded')",[purpose,relatedId])).rows[0].n);
 const draft=Number((await db.query("SELECT COALESCE(SUM(amount_minor),0) AS n FROM finance_allocations WHERE purpose=$1 AND related_id=$2 AND status='draft' AND payment_id IS NULL AND NOT(id=ANY($3::uuid[]))",[purpose,relatedId,excludeDraftIds])).rows[0].n);
 const gateway=Number((await db.query("SELECT COALESCE(SUM(amount_minor),0) AS n FROM payment_gateway_intents WHERE purpose=$1 AND related_id=$2 AND status='pending' AND expires_at>now()",[purpose,relatedId])).rows[0].n);
 return paid+draft+gateway;
}
export async function refreshLedgerEntitlement(db:Sql,purpose:string,relatedId:string){
 if(purpose!=='report_purchase')return;
 const order=(await db.query('SELECT * FROM report_purchases WHERE id=$1 FOR UPDATE',[relatedId])).rows[0];if(!order)return;
 const net=Number((await db.query("SELECT COALESCE(SUM(p.amount_minor-COALESCE((SELECT SUM(r.amount_minor) FROM refunds r WHERE r.payment_id=p.id AND r.status='succeeded'),0)),0) AS n FROM payments p WHERE p.purpose='report_purchase' AND p.related_id=$1 AND p.status='succeeded'",[relatedId])).rows[0].n);
 if(net>=Number(order.total_minor)){await db.query("UPDATE report_purchases SET status='paid',revision=revision+1 WHERE id=$1",[relatedId]);await db.query("INSERT INTO report_entitlements(id,project_id,owner_user_id,owner_org_id,template_id,status,purchase_id) VALUES($1,$2,$3,$4,$5,'active',$6) ON CONFLICT(purchase_id) DO UPDATE SET status='active'",[randomUUID(),order.project_id,order.buyer_user_id,order.buyer_org_id,order.template_id,relatedId]);}
 else{await db.query("UPDATE report_entitlements SET status='revoked' WHERE purchase_id=$1",[relatedId]);await db.query("UPDATE report_purchases SET status=CASE WHEN status='refunded' THEN status ELSE 'pending' END,revision=revision+1 WHERE id=$1",[relatedId]);}
}
/** Run before legacy payment/refund mutations, so allocation and refund capacity use one flow lock. */
export async function lockLedgerPaymentMutation(db:Sql,payload:Payload){
 const paymentId=payload.payment_id??(payload.refund_id?(await db.query('SELECT payment_id FROM refunds WHERE id=$1',[payload.refund_id])).rows[0]?.payment_id:null);
 if(paymentId){const p=(await db.query('SELECT ledger_flow_id FROM payments WHERE id=$1',[paymentId])).rows[0];if(p?.ledger_flow_id)await db.query('SELECT id FROM finance_flows WHERE id=$1 FOR UPDATE',[p.ledger_flow_id]);}
}
export async function activateLedgerAllocations(db:Sql,actor:Actor,flow:LedgerRow,ids?:string[]){
 requireLedgerFinance(actor);invariant(flow.status==='verified','请先独立核验真实收付，再核销项目。');
 const rows=(await db.query("SELECT * FROM finance_allocations WHERE flow_id=$1 AND status='draft' AND ($2::uuid[] IS NULL OR id=ANY($2::uuid[])) ORDER BY related_id,id FOR UPDATE",[flow.id,ids??null])).rows;
 for(const allocation of rows){
  const order=await ledgerTarget(db,actor,allocation.project_id,allocation.purpose,allocation.related_id);
  invariant(!['draft','cancelled','refunded'].includes(order.status),'订单状态已变化，请撤销这条草稿分配后重新核对。');invariant(order.currency===flow.currency,'订单和流水币种不同。');
  invariant(await ledgerCommitted(db,allocation.purpose,order.id,[allocation.id])+(allocation.payment_id?0:Number(allocation.amount_minor))<=order.total_minor,'核销将超过订单金额，请调整分配。');
  if(flow.direction==='payable'){
   await db.query('SELECT id FROM organizations WHERE id=$1 FOR UPDATE',[order.supplier_org_id]);
   invariant(appMode()!=='live'||allocation.payout_account_id,'正式供应商付款必须选择已独立核验的收款账户。');
   if(allocation.payout_account_id)invariant((await db.query("SELECT id FROM commerce_payout_accounts WHERE id=$1 AND supplier_org_id=$2 AND status='verified'",[allocation.payout_account_id,order.supplier_org_id])).rows[0],'供应商收款账户已失效，请撤销草稿分配后重新选择。');
  }
  const project=(await db.query('SELECT customer_org_id FROM projects WHERE id=$1',[allocation.project_id])).rows[0];
  const paymentId=allocation.payment_id||randomUUID();
  if(allocation.payment_id)await db.query("UPDATE payments SET status='succeeded',verified_by=$2,verification_note='统一流水独立核验',verified_at=now(),revision=revision+1 WHERE id=$1 AND status IN ('pending','processing')",[paymentId,actor.id]);
  else await db.query("INSERT INTO payments(id,project_id,direction,purpose,related_id,payer_org_id,payee_org_id,amount_minor,currency,status,provider,provider_ref,evidence_ref,entered_by,verified_by,verification_note,verified_at,ledger_flow_id,ledger_allocation_id,payout_account_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'succeeded','ledger',$10,$11,$12,$13,'来自已独立核验流水的项目分配',now(),$14,$15,$16)",[paymentId,allocation.project_id,flow.direction,allocation.purpose,allocation.related_id,flow.direction==='receivable'?(order.customer_org_id||project.customer_org_id):flow.own_org_id,flow.direction==='payable'?order.supplier_org_id:flow.own_org_id,allocation.amount_minor,flow.currency,'allocation:'+allocation.id,flow.evidence_ref,flow.entered_by,flow.verified_by||actor.id,flow.id,allocation.id,allocation.payout_account_id||null]);
  await db.query("UPDATE finance_allocations SET status='active',payment_id=$2,approved_by=$3,revision=revision+1 WHERE id=$1",[allocation.id,paymentId,actor.id]);
  await refreshLedgerEntitlement(db,allocation.purpose,allocation.related_id);
 }
 return rows.length;
}
