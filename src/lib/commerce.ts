import {readPaymentProvider} from './commerce-provider';
import {ledgerCommitted,lockLedgerPaymentMutation,refreshLedgerEntitlement} from './finance-ledger-access';
import {ensureListContext,listQuery,listSourceIds,isListTarget} from './paging';
import { createCipheriv,createHash,createHmac,randomBytes,randomUUID } from 'node:crypto';
import { z } from 'zod';
import { assertAssetAvailable,assetAccess,audit, projectAccess } from './access';
import { appMode,appSecret } from './config';
import { assertInventoryHold,inventoryHoldUsage } from './resources-inventory';
import { Actor, CommandContext, DomainError, Payload, Sql, expectedRevision, invariant, requireRole } from './contracts';
import { assertSupplierPermission, supplierRoleCapabilities, type SupplierCapability } from './resources-access';
import { handlePaymentGatewayAction,readPaymentGateway } from './commerce-gateway';
export { handlePaymentGatewayWebhook } from './commerce-gateway';

const uuid = z.string().uuid();
const text = z.string().trim().min(1).max(4000);
const money = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const revision = z.number().int().positive();
const date = z.string().refine(v => Number.isFinite(Date.parse(v)), '请输入有效日期时间');
const qty = z.union([z.string(), z.number()]).transform(String).refine(v => /^\d+(\.\d{1,4})?$/.test(v) && Number(v) > 0 && Number(v) < 1e10, '数量必须为正数，最多四位小数');
const currency = z.literal('CNY').default('CNY');
const lineSchema = z.object({ label: text, quantity: qty, unit: text, unit_price_minor: money, tax_mode:z.enum(['unknown','included','excluded','not_applicable']).default('unknown'),tax_minor:money.default(0),included_items: z.array(text).default([]), excluded_items: z.array(text).default([]) }).strict();
const quoteFields = { plan_revision_id: uuid, title: text, valid_until: date, lines: z.array(lineSchema).min(1).max(100), currency };
const ownPrefixes = new Set(['quote','cost','contract','sales_order','supplier_request','purchase','reservation','payment','refund','settlement','invoice','payout_account','party_view','release','collaboration','change','task']);
type Row = Record<string, any>;

/** Round a non-negative decimal quantity to integer minor units, never use float addition. */
export function lineTotal(quantity: string | number, unitPriceMinor: number): number {
  invariant(Number.isSafeInteger(unitPriceMinor) && unitPriceMinor >= 0, '单价必须是非负整数分。');
  const value = qty.parse(quantity); const [whole, fraction = ''] = value.split('.');
  const scaled = BigInt(whole) * 10000n + BigInt(fraction.padEnd(4, '0'));
  const result = (scaled * BigInt(unitPriceMinor) + 5000n) / 10000n;
  invariant(result <= BigInt(Number.MAX_SAFE_INTEGER), '金额超过可支持的范围。');
  return Number(result);
}
function sumMoney(values: number[]) {
  const sum = values.reduce((a,b) => a + BigInt(b), 0n);
  invariant(sum <= BigInt(Number.MAX_SAFE_INTEGER), '合计金额超过可支持的范围。'); return Number(sum);
}
async function one(db: Sql, sql: string, args: any[] = [], message = '记录不存在或当前身份不可访问。'): Promise<Row> {
  const row = (await db.query(sql,args)).rows[0]; if (!row) throw new DomainError(404,'NOT_FOUND',message); return row;
}
async function load(db: Sql, actor: Actor, table: string, id: string): Promise<Row> {
  const row = await one(db, `SELECT * FROM ${table} WHERE id=$1 FOR UPDATE`, [id]);
  await projectAccess(db,actor,row.project_id,'read'); return row;
}
function ops(actor: Actor) { requireRole(actor,['ops']); }
function finance(actor: Actor) { requireRole(actor,['finance']); invariant(actor.permissions.includes('project.finance'), '缺少财务核验权限。','FORBIDDEN',403); }
function financialReader(actor: Actor) { return actor.role === 'ops' || (actor.role === 'finance' && actor.permissions.includes('project.finance')); }
async function ownSupplier(db:Sql,actor: Actor, row: Row,capability:SupplierCapability) { invariant(actor.role==='supplier' && actor.org_id===row.supplier_org_id,'仅本方供应商可以处理这项业务。','FORBIDDEN',403); await assertSupplierPermission(db,actor,row.supplier_org_id,capability); }
async function opsOrSupplier(db:Sql,actor: Actor,row: Row) { if(actor.role!=='ops') await ownSupplier(db,actor,row,'execute'); }
function recipient(actor: Actor,row: Row) { return (row.recipient_user_id && row.recipient_user_id===actor.id) || (!row.recipient_user_id && row.recipient_org_id && row.recipient_org_id===actor.org_id); }
async function issuer(db:Sql,actor: Actor,row: Row) {
  if(row.quote_type==='supplier_purchase')await ownSupplier(db,actor,{supplier_org_id:row.issuer_org_id},'catalog');
  else ops(actor);
}
async function customerApprover(db: Sql, actor: Actor, projectId: string) {
  invariant(actor.role==='client','需要客户确认人的身份。','FORBIDDEN',403);
  const p = await projectAccess(db,actor,projectId,'read');
  const member = (await db.query('SELECT role FROM project_members WHERE project_id=$1 AND user_id=$2 AND status=\'active\' AND (expires_at IS NULL OR expires_at>now())',[projectId,actor.id])).rows[0];
  invariant(p.created_by===actor.id || ['owner','approver','client'].includes(member?.role),'当前客户成员没有确认权限。','FORBIDDEN',403);
  return p;
}
async function evidence(db: Sql,actor: Actor,projectId: string,ref: string) {
  if(actor.is_demo && ref.startsWith('演练：')) return;
  invariant(z.string().uuid().safeParse(ref).success,'请上传凭据并填写文件编号；演练环境可使用“演练：凭据说明”。','EVIDENCE_REQUIRED');
  const asset = await assetAccess(db,actor,ref);
  invariant(asset.project_id===projectId || (!asset.project_id && asset.org_id===actor.org_id),'凭据不属于当前项目或本方资料。','FORBIDDEN',403);
  invariant(['ready','clean'].includes(asset.scan_status) && !['deleted','quarantined','revoked'].includes(asset.status),'凭据尚未通过文件检查。','EVIDENCE_NOT_READY');
}
async function newQuoteRevision(db: Sql, actor: Actor, quote: Row, data: z.infer<z.ZodObject<typeof quoteFields>>) {
  const plan = await one(db,'SELECT * FROM plan_revisions WHERE id=$1 AND project_id=$2',[data.plan_revision_id,quote.project_id]);
  invariant(['released','in_review','draft'].includes(plan.status),'无法引用已替代的方案。');
  invariant(Date.parse(data.valid_until)>Date.now(),'报价有效期必须晚于当前时间。');
  const version = Number((await db.query('SELECT COALESCE(MAX(version_no),0)+1 AS next FROM quote_revisions WHERE quote_id=$1',[quote.id])).rows[0].next);
  const id=randomUUID(); const totals=data.lines.map(l=>sumMoney([lineTotal(l.quantity,l.unit_price_minor),l.tax_mode==='excluded'?l.tax_minor:0])); const total=sumMoney(totals);
  for(const line of data.lines){if(['unknown','not_applicable'].includes(line.tax_mode))invariant(line.tax_minor===0,'未确认或不适用税费时不能填写确定税额。');if(line.tax_mode==='included')invariant(line.tax_minor<=lineTotal(line.quantity,line.unit_price_minor),'已含税额不能大于该行服务金额。');}
  await db.query('INSERT INTO quote_revisions(id,quote_id,project_id,version_no,plan_revision_id,title,total_minor,currency,valid_until) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',[id,quote.id,quote.project_id,version,data.plan_revision_id,data.title,total,data.currency,data.valid_until]);
  for(const [index,line] of data.lines.entries()) await db.query('INSERT INTO quote_lines(id,quote_revision_id,label,quantity,unit,unit_price_minor,total_minor,included_items,excluded_items,position,tax_mode,tax_minor) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',[randomUUID(),id,line.label,line.quantity,line.unit,line.unit_price_minor,totals[index],JSON.stringify(line.included_items),JSON.stringify(line.excluded_items),index,line.tax_mode,line.tax_minor]);
  if(quote.current_revision_id)await db.query("UPDATE quote_revisions SET replaced_by=$2,status=CASE WHEN status IN ('draft','sent') THEN 'superseded' ELSE status END WHERE id=$1",[quote.current_revision_id,id]);
  await db.query('UPDATE quotes SET current_revision_id=$2,revision=revision+1 WHERE id=$1',[quote.id,id]);
  await audit(db,actor,'quote.revision',quote.id,{version_no:version,total_minor:total});
  return {id:quote.id,quote_revision_id:id,version_no:version,total_minor:total,status:'draft',revision:Number(quote.revision)+1};
}
async function quoteCurrent(db: Sql,actor: Actor,id: string) {
  const reference=await one(db,'SELECT project_id FROM quotes WHERE id=$1',[id]);await lockQuoteProject(db,actor,reference.project_id);
  const q=await load(db,actor,'quotes',id); const r=await one(db,'SELECT * FROM quote_revisions WHERE id=$1 FOR UPDATE',[q.current_revision_id]); return {q,r};
}
async function lockQuoteProject(db:Sql,actor:Actor,projectId:string){
  await projectAccess(db,actor,projectId,'read');await db.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE',[projectId]);return projectAccess(db,actor,projectId,'read');
}
async function orgMember(db: Sql,projectId: string,orgId: string) {
  const p=await one(db,'SELECT * FROM projects WHERE id=$1',[projectId]);
  if(p.customer_org_id===orgId) return;
  if(p.owner_id&&(await db.query('SELECT 1 FROM users WHERE id=$1 AND org_id=$2 AND role=\'ops\'',[p.owner_id,orgId])).rows.length)return;
  const found=(await db.query('SELECT 1 FROM project_members WHERE project_id=$1 AND party_org_id=$2 AND status=\'active\' AND (expires_at IS NULL OR expires_at>now()) LIMIT 1',[projectId,orgId])).rows.length;
  invariant(found>0,'接收方尚未获授此项目权限。','PARTY_NOT_ASSIGNED');
}
async function supplierReady(db:Sql,supplierOrgId:string) {
  const a=(await db.query('SELECT review_state,cooperation_status FROM supplier_applications WHERE supplier_id=$1',[supplierOrgId])).rows[0];
  invariant(a?.review_state==='approved'&&a.cooperation_status==='active','供应商主体尚未通过审核或合作已暂停。','SUPPLIER_NOT_READY');
}

export async function handleCommerce(action: string, payload: Payload, ctx: CommandContext): Promise<any|undefined> {
  if(!ownPrefixes.has(action.split('.')[0])) return undefined;
  const {db,actor}=ctx;
  if(action.startsWith('payment.')||action.startsWith('refund.'))await lockLedgerPaymentMutation(db,payload);
  const gateway=await handlePaymentGatewayAction(action,payload,ctx);if(gateway!==undefined)return gateway;
  if(actor.role==='supplier'){invariant(actor.org_id,'请先选择供应商身份。','FORBIDDEN',403);await assertSupplierPermission(db,actor,actor.org_id,'read');}
  const completion=await handleCompletion(action,payload,ctx);if(completion!==undefined)return completion;
  if(action==='quote.create') {
    const d=z.object({project_id:uuid,quote_type:z.enum(['customer_sales','supplier_purchase','partner_agreement']),recipient_org_id:uuid,...quoteFields}).strict().parse(payload);
    const p=await lockQuoteProject(db,actor,d.project_id);
    if(p.selected_quote_plan_revision_id)invariant(p.selected_quote_plan_revision_id===d.plan_revision_id,'请使用客户当前选定用于报价的方案版本。','QUOTE_PLAN_CHANGED',409);
    if(d.quote_type==='supplier_purchase') {requireRole(actor,['supplier']);invariant(actor.org_id,'请先选择供应商身份。','FORBIDDEN',403);await assertSupplierPermission(db,actor,actor.org_id,'catalog');} else ops(actor);
    await orgMember(db,d.project_id,d.recipient_org_id);
    if(d.quote_type==='customer_sales') invariant(d.recipient_org_id===p.customer_org_id,'销售报价接收方必须是项目客户。');
    const id=randomUUID(); await db.query('INSERT INTO quotes(id,project_id,quote_type,issuer_org_id,recipient_org_id,issuer_user_id) VALUES($1,$2,$3,$4,$5,$6)',[id,d.project_id,d.quote_type,actor.org_id,d.recipient_org_id,actor.id]);
    return newQuoteRevision(db,actor,{id,project_id:d.project_id,revision:1},d);
  }
  if(action==='quote.revise') {
    const d=z.object({quote_id:uuid,expected_revision:revision,...quoteFields}).strict().parse(payload);
    const {q}=await quoteCurrent(db,actor,d.quote_id); await issuer(db,actor,q); expectedRevision(q.revision,d.expected_revision); return newQuoteRevision(db,actor,q,d);
  }
  if(['quote.send','quote.accept','quote.reject'].includes(action)) {
    const d=z.object({quote_id:uuid,expected_revision:revision,quote_revision_id:uuid.optional()}).strict().parse(payload);
    const {q,r}=await quoteCurrent(db,actor,d.quote_id); expectedRevision(q.revision,d.expected_revision);
    let state='sent';
    if(action==='quote.send') {await issuer(db,actor,q); invariant(r.status==='draft','只有草稿报价可以发送。');}
    else {
      invariant(d.quote_revision_id===r.id,'确认版本已经变化，请重新查看。','VERSION_CONFLICT',409);
      if(q.quote_type==='customer_sales') { await customerApprover(db,actor,q.project_id); invariant(actor.org_id===q.recipient_org_id,'只能确认本方报价。','FORBIDDEN',403); }
      else if(q.quote_type==='supplier_purchase') ops(actor);
      else {invariant(actor.org_id===q.recipient_org_id,'只有接收方可以确认报价。','FORBIDDEN',403);if(actor.role==='supplier')await assertSupplierPermission(db,actor,q.recipient_org_id,'catalog');}
      invariant(r.status==='sent','报价必须已发送且尚未确认。'); state=action==='quote.accept'?'accepted':'rejected';
    }
    invariant(Date.parse(r.valid_until)>Date.now(),'报价已过期，请申请更新。','QUOTE_EXPIRED',409);
    if(state==='accepted') { const plan=await one(db,'SELECT status FROM plan_revisions WHERE id=$1',[r.plan_revision_id]); invariant(plan.status==='released','请先将报价对应方案发布为固定版本。','PLAN_SNAPSHOT_REQUIRED');invariant(!(await db.query("SELECT 1 FROM quote_lines WHERE quote_revision_id=$1 AND tax_mode='unknown'",[r.id])).rows.length,'税费口径仍待确认，请先修订明确后再接受。','TAX_CONFIRMATION_REQUIRED'); }
    await db.query('UPDATE quote_revisions SET status=$2,accepted_by=$3,accepted_at=$4 WHERE id=$1',[r.id,state,state==='accepted'?actor.id:null,state==='accepted'?ctx.now:null]);
    await db.query('UPDATE quotes SET revision=revision+1 WHERE id=$1',[q.id]); await audit(db,actor,action,q.id,{quote_revision_id:r.id,status:state});
    return {id:q.id,quote_revision_id:r.id,status:state,revision:q.revision+1};
  }
  if(action==='cost.save') {
    invariant(actor.permissions.includes('finance.cost.write'),'缺少内部成本编辑权限。','FORBIDDEN',403);
    const d=z.object({project_id:uuid,id:uuid.optional(),expected_revision:revision.optional(),label:text,estimated_minor:money,actual_minor:money.nullable().optional()}).strict().parse(payload);
    await projectAccess(db,actor,d.project_id,'read'); const id=d.id??randomUUID();
    if(d.id) {const row=await load(db,actor,'internal_costs',d.id); invariant(row.project_id===d.project_id,'项目不匹配。'); expectedRevision(row.revision,d.expected_revision); await db.query('UPDATE internal_costs SET label=$2,estimated_minor=$3,actual_minor=$4,revision=revision+1,updated_by=$5,updated_at=now() WHERE id=$1',[id,d.label,d.estimated_minor,d.actual_minor??null,actor.id]);}
    else await db.query('INSERT INTO internal_costs(id,project_id,label,estimated_minor,actual_minor,updated_by) VALUES($1,$2,$3,$4,$5,$6)',[id,d.project_id,d.label,d.estimated_minor,d.actual_minor??null,actor.id]);
    await audit(db,actor,action,id,{}); return one(db,'SELECT * FROM internal_costs WHERE id=$1',[id]);
  }
  if(action==='contract.create') {
    ops(actor); const d=z.object({project_id:uuid,title:text,quote_revision_id:uuid,service_scope:text.optional(),effectiveness_conditions:text.optional(),parent_contract_id:uuid.optional(),change_request_id:uuid.optional()}).strict().parse(payload); await projectAccess(db,actor,d.project_id,'write');
    const q=await one(db,'SELECT r.*,q.quote_type FROM quote_revisions r JOIN quotes q ON q.id=r.quote_id WHERE r.id=$1 AND r.project_id=$2',[d.quote_revision_id,d.project_id]);
    invariant(q.status==='accepted'&&q.quote_type==='customer_sales','合同必须引用客户已接受的销售报价。');
    if(d.parent_contract_id){const parent=await load(db,actor,'contracts',d.parent_contract_id);invariant(parent.project_id===d.project_id&&parent.status==='effective','变更协议必须关联本项目有效合同。');}
    if(d.change_request_id)await one(db,'SELECT id FROM change_requests WHERE id=$1 AND project_id=$2',[d.change_request_id,d.project_id]);
    const id=randomUUID(); await db.query('INSERT INTO contracts(id,project_id,title,quote_revision_id,plan_revision_id,created_by,service_scope,effectiveness_conditions,parent_contract_id,change_request_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',[id,d.project_id,d.title,q.id,q.plan_revision_id,actor.id,d.service_scope??'按所引用报价服务明细执行',d.effectiveness_conditions??'双方签署并完成约定生效条件',d.parent_contract_id??null,d.change_request_id??null]); await audit(db,actor,action,id,{}); return one(db,'SELECT * FROM contracts WHERE id=$1',[id]);
  }
  if(['contract.review','contract.activate','contract.void','contract.evidence'].includes(action)) {
    const d=z.object({contract_id:uuid,expected_revision:revision,side:z.enum(['customer','provider']).optional(),evidence_ref:text.optional(),signed_at:date.optional(),conditions_met:z.boolean().optional(),reason:text.optional()}).strict().parse(payload);
    const c=await load(db,actor,'contracts',d.contract_id); expectedRevision(c.revision,d.expected_revision);
    if(action==='contract.review') {ops(actor); invariant(['draft','review'].includes(c.status),'该合同当前不能进入签署。'); await db.query('UPDATE contracts SET status=\'signing\',revision=revision+1 WHERE id=$1',[c.id]);}
    if(action==='contract.evidence') {
      invariant(c.status==='signing','合同须先审核进入签署阶段。'); invariant(d.side&&d.evidence_ref,'请选择签署方并提供凭据。');
      if(actor.role!=='ops') {invariant(d.side==='customer','客户只能提交本方签署资料。','FORBIDDEN',403); await customerApprover(db,actor,c.project_id);}
      await evidence(db,actor,c.project_id,d.evidence_ref);
      await db.query(`UPDATE contracts SET ${d.side==='customer'?'customer_evidence':'provider_evidence'}=$2,revision=revision+1 WHERE id=$1`,[c.id,JSON.stringify({evidence_ref:d.evidence_ref,signed_at:d.signed_at??ctx.now,recorded_by:actor.id})]);
    }
    if(action==='contract.activate') {
      ops(actor); invariant(c.status==='signing'&&c.customer_evidence&&c.provider_evidence&&d.conditions_met===true,'双方签署凭据及约定生效条件齐备后才能生效。');
      const q=await one(db,'SELECT r.*,q.recipient_org_id FROM quote_revisions r JOIN quotes q ON q.id=r.quote_id WHERE r.id=$1',[c.quote_revision_id]);
      invariant(q.status==='accepted','合同对应报价尚未被接受。');
      await db.query('UPDATE contracts SET status=\'effective\',conditions_met=true,revision=revision+1 WHERE id=$1',[c.id]);
      const services=(await db.query('SELECT label,quantity,unit,unit_price_minor,total_minor,tax_mode,tax_minor,included_items,excluded_items FROM quote_lines WHERE quote_revision_id=$1 ORDER BY position',[q.id])).rows;
      let order:Row;
      if(c.parent_contract_id){order=await one(db,'SELECT * FROM sales_orders WHERE project_id=$1 AND (contract_id=$2 OR latest_contract_id=$2) FOR UPDATE',[c.project_id,c.parent_contract_id]);invariant(['confirmed','fulfilling'].includes(order.status),'已结束订单需另建服务订单，不能覆盖历史履约。');await db.query('UPDATE sales_orders SET latest_contract_id=$2,total_minor=$3,service_snapshot=$4,revision=revision+1 WHERE id=$1',[order.id,c.id,q.total_minor,JSON.stringify(services)]);}
      else order=await one(db,'INSERT INTO sales_orders(id,project_id,contract_id,latest_contract_id,customer_org_id,total_minor,currency,service_snapshot) VALUES($1,$2,$3,$3,$4,$5,$6,$7) RETURNING *',[randomUUID(),c.project_id,c.id,q.recipient_org_id,q.total_minor,q.currency,JSON.stringify(services)]);
      await db.query('INSERT INTO sales_order_versions(id,project_id,sales_order_id,contract_id,quote_revision_id,total_minor,service_snapshot) VALUES($1,$2,$3,$4,$5,$6,$7)',[randomUUID(),c.project_id,order.id,c.id,q.id,q.total_minor,JSON.stringify(services)]);
    }
    if(action==='contract.void') {ops(actor); invariant(d.reason,'请记录作废原因。'); invariant(c.status!=='voided','合同已作废。');if(c.status==='effective')invariant(!(await db.query("SELECT id FROM sales_orders WHERE (contract_id=$1 OR latest_contract_id=$1) AND status<>'cancelled'",[c.id])).rows.length,'生效合同需先明确销售订单取消及后续结算。'); await db.query('UPDATE contracts SET status=\'voided\',void_reason=$2,revision=revision+1 WHERE id=$1',[c.id,d.reason]);}
    await audit(db,actor,action,c.id,{}); return one(db,'SELECT * FROM contracts WHERE id=$1',[c.id]);
  }
  if(action==='supplier_request.create') {
    ops(actor); const d=z.object({project_id:uuid,supplier_org_id:uuid,title:text,scope:text,quantity:qty,unit:text,due_at:date.optional()}).strict().parse(payload); await projectAccess(db,actor,d.project_id,'write'); await orgMember(db,d.project_id,d.supplier_org_id);
    const org=await one(db,'SELECT * FROM organizations WHERE id=$1',[d.supplier_org_id]); invariant(org.kind==='supplier','请选择供应商组织。');
    const id=randomUUID(); await db.query('INSERT INTO supplier_requests(id,project_id,supplier_org_id,title,scope,quantity,unit,due_at,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',[id,d.project_id,d.supplier_org_id,d.title,d.scope,d.quantity,d.unit,d.due_at??null,actor.id]); await audit(db,actor,action,id,{}); return one(db,'SELECT * FROM supplier_requests WHERE id=$1',[id]);
  }
  if(action==='supplier_request.respond') {
    const d=z.object({request_id:uuid,expected_revision:revision,response:z.enum(['quoted','needs_info','unavailable']),note:text,quoted_minor:money.optional(),valid_until:date.optional()}).strict().parse(payload);
    const r=await load(db,actor,'supplier_requests',d.request_id); await ownSupplier(db,actor,r,'catalog'); expectedRevision(r.revision,d.expected_revision); invariant(['sent','needs_info','quoted'].includes(r.status),'询价已结束，不能覆盖原回复。');
    if(d.response==='quoted') invariant(d.quoted_minor!==undefined&&d.valid_until&&Date.parse(d.valid_until)>Date.now(),'报价需金额和未来有效期。');
    await db.query('UPDATE supplier_requests SET status=$2,response=$3,quoted_minor=$4,valid_until=$5,revision=revision+1 WHERE id=$1',[r.id,d.response,d.note,d.response==='quoted'?d.quoted_minor:null,d.response==='quoted'?d.valid_until:null]); await audit(db,actor,action,r.id,{}); return one(db,'SELECT * FROM supplier_requests WHERE id=$1',[r.id]);
  }
  if(action==='purchase.create') {
    ops(actor); const d=z.object({project_id:uuid,request_id:uuid,title:text,quantity:qty,unit:text,total_minor:money,acceptance_criteria:text,payment_terms:text.default('按双方确认的付款安排执行'),currency}).strict().parse(payload);
    await projectAccess(db,actor,d.project_id,'write'); const r=await load(db,actor,'supplier_requests',d.request_id);
    invariant(r.project_id===d.project_id&&r.status==='quoted'&&Date.parse(r.valid_until)>Date.now(),'请选择本项目有效的供应商报价。');
    await supplierReady(db,r.supplier_org_id);
    invariant(Number(r.quoted_minor)===d.total_minor&&Number(r.quantity)===Number(d.quantity)&&r.unit===d.unit,'采购范围和金额必须匹配供应方报价；变化后请重新询价。');
    invariant((await db.query('SELECT 1 FROM contracts WHERE project_id=$1 AND status=\'effective\' LIMIT 1',[d.project_id])).rows.length,'客户合同生效后才能发起正式采购。');
    const id=randomUUID(); await db.query('INSERT INTO purchase_orders(id,project_id,supplier_org_id,request_id,title,scope,quantity,unit,total_minor,currency,acceptance_criteria) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',[id,d.project_id,r.supplier_org_id,r.id,d.title,r.scope,d.quantity,d.unit,d.total_minor,d.currency,d.acceptance_criteria]);
    await db.query('UPDATE purchase_orders SET payment_terms=$2 WHERE id=$1',[id,d.payment_terms]);
    await db.query('UPDATE supplier_requests SET status=\'selected\',revision=revision+1 WHERE id=$1',[r.id]); await audit(db,actor,action,id,{}); return one(db,'SELECT * FROM purchase_orders WHERE id=$1',[id]);
  }
  if(['purchase.approve','purchase.send','purchase.accept','purchase.complete','purchase.cancel'].includes(action)) {
    const d=z.object({purchase_order_id:uuid,expected_revision:revision,evidence_ref:text.optional(),reason:text.optional()}).strict().parse(payload); const r=await load(db,actor,'purchase_orders',d.purchase_order_id); expectedRevision(r.revision,d.expected_revision);
    if(action==='purchase.accept') await ownSupplier(db,actor,r,'execute'); else ops(actor);
    const states:Record<string,[string,string]>={'purchase.approve':['draft','approved'],'purchase.send':['approved','sent'],'purchase.accept':['sent','accepted'],'purchase.complete':['accepted','completed']};
    if(action==='purchase.cancel') {invariant(!(await db.query("SELECT id FROM reservations WHERE purchase_order_id=$1 AND status<>'cancelled' AND confirmed_quantity>0",[r.id])).rows.length,'请先取得已确认资源的取消回执，再取消采购。');invariant(r.status!=='cancelled'&&d.reason,'请记录取消原因及退改处理。'); await db.query('UPDATE purchase_orders SET status=\'cancelled\',cancellation_reason=$2,revision=revision+1 WHERE id=$1',[r.id,d.reason]);}
    else {const [from,to]=states[action]; invariant(r.status===from,'当前采购状态不允许这项操作。'); if(to==='completed'){invariant(d.evidence_ref,'请提供履约核验凭据。'); await evidence(db,actor,r.project_id,d.evidence_ref);} await db.query('UPDATE purchase_orders SET status=$2,accepted_by=CASE WHEN $2=\'accepted\' THEN $3 ELSE accepted_by END,accepted_at=CASE WHEN $2=\'accepted\' THEN now() ELSE accepted_at END,evidence_ref=COALESCE($4,evidence_ref),revision=revision+1 WHERE id=$1',[r.id,to,actor.id,d.evidence_ref??null]);}
    await audit(db,actor,action,r.id,{}); return one(db,'SELECT * FROM purchase_orders WHERE id=$1',[r.id]);
  }
  if(action==='reservation.create') {
    ops(actor); const d=z.object({project_id:uuid,purchase_order_id:uuid,sku_id:uuid,start_at:date,end_at:date,quantity:qty,expires_at:date.optional(),hold_id:uuid.optional()}).strict().parse(payload); await projectAccess(db,actor,d.project_id,'write'); const order=await load(db,actor,'purchase_orders',d.purchase_order_id);
    invariant(order.project_id===d.project_id&&order.status==='accepted','供应商接受本项目采购单后才能发起预订。'); invariant(Date.parse(d.end_at)>Date.parse(d.start_at),'结束时间必须晚于开始时间。');
    const sku=await one(db,'SELECT s.*,r.supplier_id,r.status FROM service_skus s JOIN resources r ON r.id=s.resource_id WHERE s.id=$1',[d.sku_id]); invariant(sku.supplier_id===order.supplier_org_id&&sku.status==='published','请选择此供应商已发布的资源规格。');
    const id=randomUUID(); await db.query('INSERT INTO reservations(id,project_id,purchase_order_id,supplier_org_id,sku_id,inventory_pool_id,start_at,end_at,quantity,expires_at,hold_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',[id,d.project_id,order.id,order.supplier_org_id,sku.id,sku.inventory_pool_id,d.start_at,d.end_at,d.quantity,d.expires_at??null,d.hold_id??null]); await audit(db,actor,action,id,{}); return one(db,'SELECT * FROM reservations WHERE id=$1',[id]);
  }
  if(['reservation.confirm','reservation.fail','reservation.cancel'].includes(action)) {
    const d=z.object({reservation_id:uuid,expected_revision:revision,confirmation_ref:text.optional(),confirmed_quantity:qty.optional(),reason:text.optional()}).strict().parse(payload); const r=await load(db,actor,'reservations',d.reservation_id); await opsOrSupplier(db,actor,r); expectedRevision(r.revision,d.expected_revision);
    if(action==='reservation.confirm') {
      invariant(['requested','pending','partial'].includes(r.status)&&d.confirmation_ref,'请提供供应商确认号或人工核验依据。'); invariant(!r.expires_at||Date.parse(r.expires_at)>Date.now(),'确认期限已过，请重新发起预订。');
      const confirmed=Number(d.confirmed_quantity??r.quantity);invariant(confirmed>Number(r.confirmed_quantity)&&confirmed<=Number(r.quantity),'累计确认数量必须增加且不能超过申请数量。');
      const pool=await one(db,'SELECT * FROM inventory_pools WHERE id=$1 FOR UPDATE',[r.inventory_pool_id]);
      await supplierReady(db,r.supplier_org_id);
      const resource=await one(db,'SELECT r.status,rr.evidence_valid_until FROM resources r LEFT JOIN resource_revisions rr ON rr.id=r.published_revision_id WHERE r.id=$1',[pool.resource_id]); invariant(resource.status==='published'&&(!resource.evidence_valid_until||Date.parse(resource.evidence_valid_until)>Date.now()),'资源已暂停或证据到期，需重新核验。');
      const availability=(await db.query("SELECT * FROM availability WHERE inventory_pool_id=$1 AND status='active' AND (valid_until IS NULL OR valid_until>now()) AND start_at<$3 AND end_at>$2",[r.inventory_pool_id,r.start_at,r.end_at])).rows;
      invariant(!availability.some(a=>a.kind==='blocked'||Number(a.capacity)===0),'该时段已登记禁售或不可用，请处理影响并更换资源。','INVENTORY_BLOCKED',409);
      const trustedRows=availability.filter(a=>a.trusted&&a.kind==='available'),start=Date.parse(r.start_at),end=Date.parse(r.end_at),points=[...new Set([start,end,...trustedRows.flatMap(a=>[Math.max(start,Date.parse(a.start_at)),Math.min(end,Date.parse(a.end_at))])])].sort((a,b)=>a-b);
      const trusted=points.slice(0,-1).every((point,i)=>trustedRows.some(a=>Date.parse(a.start_at)<=point&&Date.parse(a.end_at)>=points[i+1]));
      const capacity=Math.min(Number(pool.capacity),...trustedRows.map(a=>Number(a.capacity)));
      const used=Number((await db.query("SELECT COALESCE(SUM(confirmed_quantity),0) AS quantity FROM reservations WHERE inventory_pool_id=$1 AND status IN ('confirmed','partial','expired') AND start_at < $3 AND end_at > $2 AND id<>$4",[r.inventory_pool_id,r.start_at,r.end_at,r.id])).rows[0].quantity);
      const held=await inventoryHoldUsage(db,r.inventory_pool_id,r.start_at,r.end_at,r.hold_id??undefined);
      invariant(Math.round((used+held+confirmed)*10000)<=Math.round(capacity*10000),'同一资源时段容量不足，请协调其他时间或资源。','INVENTORY_CONFLICT',409);
      if(r.hold_id)await assertInventoryHold(db,actor,{hold_id:r.hold_id,pool_id:r.inventory_pool_id,project_id:r.project_id,start_at:new Date(r.start_at).toISOString(),end_at:new Date(r.end_at).toISOString(),quantity:confirmed-Number(r.confirmed_quantity)});
      await db.query('UPDATE reservations SET status=$2,confirmed_quantity=$3,confirmation_ref=$4,confirmation_mode=$5,confirmed_by=$6,confirmed_at=now(),hold_id=NULL,revision=revision+1 WHERE id=$1',[r.id,confirmed===Number(r.quantity)?'confirmed':'partial',confirmed,d.confirmation_ref,trusted?'trusted':'manual',actor.id]);
      if(confirmed<Number(r.quantity))await reservationIssue(db,r,'partial',`申请${r.quantity}，仅确认${confirmed}，需补足或批准服务调整。`);
      else await db.query("UPDATE reservation_issues SET status='resolved',resolution='原预订已补足确认',revision=revision+1 WHERE reservation_id=$1 AND status='open'",[r.id]);
    } else {invariant(!['failed','cancelled'].includes(r.status)&&d.reason,'请记录失败或取消原因。');invariant(action!=='reservation.fail'||Number(r.confirmed_quantity)===0,'已有确认数量，请记录取消凭据，不能将实际已确认数量改为失败。');if(Number(r.confirmed_quantity)>0)invariant(d.confirmation_ref,'取消已确认资源须记录供应方取消回执。');await db.query('UPDATE reservations SET status=$2,confirmed_quantity=0,reason=$3,confirmation_ref=COALESCE($4,confirmation_ref),revision=revision+1 WHERE id=$1',[r.id,action==='reservation.fail'?'failed':'cancelled',d.reason,d.confirmation_ref??null]);if(action==='reservation.fail'||Number(r.confirmed_quantity)>0)await reservationIssue(db,r,'failed',d.reason);}
    await audit(db,actor,action,r.id,{}); return one(db,'SELECT * FROM reservations WHERE id=$1',[r.id]);
  }
  return handleFinanceAndCollaboration(action,payload,ctx);
}

async function financeObject(db:Sql, projectId:string, purpose:string, relatedId:string) {
  if(purpose==='sales_order') return one(db,'SELECT o.*,p.customer_org_id AS customer FROM sales_orders o JOIN projects p ON p.id=o.project_id WHERE o.id=$1 AND o.project_id=$2',[relatedId,projectId]);
  if(purpose==='purchase_order') return one(db,'SELECT * FROM purchase_orders WHERE id=$1 AND project_id=$2',[relatedId,projectId]);
  if(purpose==='report_purchase') { const purchase=await one(db,'SELECT * FROM report_purchases WHERE id=$1 AND project_id=$2',[relatedId,projectId]); return {...purchase,customer_org_id:purchase.buyer_org_id}; }
  if(purpose==='expert_order') {const order=await one(db,'SELECT o.*,p.customer_org_id FROM expert_orders o JOIN projects p ON p.id=o.project_id WHERE o.id=$1 AND o.project_id=$2',[relatedId,projectId]);invariant(order.active_scope_id&&order.quoted_minor!==null,'专家服务的范围与报价尚未被客户接受。');return {...order,total_minor:order.quoted_minor,currency:'CNY'};}
  throw new DomainError(422,'INVALID_PAYMENT_PURPOSE','款项业务类型无效。');
}
async function handleFinanceAndCollaboration(action:string,payload:Payload,ctx:CommandContext):Promise<any> {
  const {db,actor}=ctx;
  if(action==='payment.record') {
    requireRole(actor,['ops','finance']); const d=z.object({project_id:uuid,direction:z.enum(['receivable','payable']),purpose:z.enum(['sales_order','purchase_order','report_purchase','expert_order']),related_id:uuid,amount_minor:money.positive(),currency,evidence_ref:text,provider_ref:text,payout_account_id:uuid.optional()}).strict().parse(payload);
    await projectAccess(db,actor,d.project_id,'read'); await evidence(db,actor,d.project_id,d.evidence_ref);
    const o=await financeObject(db,d.project_id,d.purpose,d.related_id); invariant((d.purpose!=='purchase_order')===(d.direction==='receivable'),'收付款方向与订单类型不匹配。'); invariant(o.currency===d.currency,'币种与订单不一致。');
    invariant(!['cancelled','draft','refunded'].includes(o.status),'订单当前不允许登记付款。');
    if(d.direction==='payable'){await db.query('SELECT id FROM organizations WHERE id=$1 FOR UPDATE',[o.supplier_org_id]);invariant(appMode()!=='live'||d.payout_account_id,'正式付款需要选择经独立复核的收款账户版本。');if(d.payout_account_id){const a=await one(db,"SELECT id FROM commerce_payout_accounts WHERE id=$1 AND supplier_org_id=$2 AND status='verified'",[d.payout_account_id,o.supplier_org_id]);invariant(a,'账户尚未通过验证。');}}
    const existing=(await db.query('SELECT * FROM payments WHERE provider=\'manual\' AND provider_ref=$1',[d.provider_ref])).rows[0];
    if(existing){invariant(existing.project_id===d.project_id&&existing.related_id===d.related_id&&Number(existing.amount_minor)===d.amount_minor,'该交易凭据已用于另一笔款项。','PAYMENT_CONFLICT',409);return existing;}
    const ledgerExisting=(await db.query("SELECT id FROM finance_flows WHERE external_ref=$1 AND own_org_id=$2 AND source='ledger' AND source_provider='manual' LIMIT 1",[d.provider_ref,actor.org_id])).rows[0];invariant(!ledgerExisting,'此流水已在统一流水登记，请分配到订单，勿再次登记付款。','LEDGER_FLOW_EXISTS',409);
    await db.query(`SELECT id FROM ${d.purpose==='sales_order'?'sales_orders':d.purpose==='report_purchase'?'report_purchases':d.purpose==='expert_order'?'expert_orders':'purchase_orders'} WHERE id=$1 FOR UPDATE`,[d.related_id]);
    invariant(await ledgerCommitted(db,d.purpose,d.related_id)+d.amount_minor<=Number(o.total_minor),'登记款项超过订单尚待核对金额。');
    const id=randomUUID(); await db.query('INSERT INTO payments(id,project_id,direction,purpose,related_id,payer_org_id,payee_org_id,amount_minor,currency,evidence_ref,provider_ref,entered_by,payout_account_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)',[id,d.project_id,d.direction,d.purpose,d.related_id,d.direction==='receivable'?o.customer_org_id:actor.org_id,d.direction==='payable'?o.supplier_org_id:actor.org_id,d.amount_minor,d.currency,d.evidence_ref,d.provider_ref,actor.id,d.payout_account_id??null]); await audit(db,actor,action,id,{}); return one(db,'SELECT * FROM payments WHERE id=$1',[id]);
  }
  if(action==='payment.verify') {
    finance(actor); const d=z.object({payment_id:uuid,expected_revision:revision,verification_note:text}).strict().parse(payload); const p=await load(db,actor,'payments',d.payment_id);expectedRevision(p.revision,d.expected_revision);
    invariant(p.provider==='manual'&&p.status==='pending'&&p.entered_by!==actor.id,'人工款项须由不同的财务人员核验；网关款项只能由已验证回调入账。');
    await evidence(db,actor,p.project_id,p.evidence_ref);
    const o=await financeObject(db,p.project_id,p.purpose,p.related_id);
    // Lock the order to serialize all concurrent verifications for one commercial obligation.
    await db.query(`SELECT id FROM ${p.purpose==='sales_order'?'sales_orders':p.purpose==='report_purchase'?'report_purchases':p.purpose==='expert_order'?'expert_orders':'purchase_orders'} WHERE id=$1 FOR UPDATE`,[p.related_id]);
    const paid=Number((await db.query('SELECT COALESCE(SUM(p.amount_minor-COALESCE((SELECT SUM(r.amount_minor) FROM refunds r WHERE r.payment_id=p.id AND r.status=\'succeeded\'),0)),0) AS amount FROM payments p WHERE p.related_id=$1 AND p.status=\'succeeded\'',[p.related_id])).rows[0].amount);
    invariant(paid+Number(p.amount_minor)<=Number(o.total_minor),'付款累计金额超过订单金额。');
    await db.query('UPDATE payments SET status=\'succeeded\',verified_by=$2,verification_note=$3,verified_at=now(),revision=revision+1 WHERE id=$1',[p.id,actor.id,d.verification_note]);
    if(p.purpose==='report_purchase'&&paid+Number(p.amount_minor)===Number(o.total_minor)) { await db.query('UPDATE report_purchases SET status=\'paid\',revision=revision+1 WHERE id=$1',[o.id]); await db.query('INSERT INTO report_entitlements(id,project_id,owner_user_id,owner_org_id,template_id,status,purchase_id) VALUES($1,$2,$3,$4,$5,\'active\',$6) ON CONFLICT(purchase_id) DO UPDATE SET status=EXCLUDED.status',[randomUUID(),o.project_id,o.buyer_user_id,o.buyer_org_id,o.template_id,o.id]); }
    await audit(db,actor,action,p.id,{});return one(db,'SELECT * FROM payments WHERE id=$1',[p.id]);
  }
  if(action==='refund.request') {
    const d=z.object({payment_id:uuid,amount_minor:money.positive(),reason:text}).strict().parse(payload); const p=await load(db,actor,'payments',d.payment_id);
    if(actor.role==='client') {await customerApprover(db,actor,p.project_id);invariant(p.direction==='receivable'&&p.payer_org_id===actor.org_id,'只能申请本方付款退款。','FORBIDDEN',403);} else requireRole(actor,['ops','finance']);
    invariant(p.status==='succeeded','只有已核验款项可以申请退款。');
    const used=Number((await db.query('SELECT COALESCE(SUM(amount_minor),0) AS amount FROM refunds WHERE payment_id=$1 AND status NOT IN (\'failed\',\'rejected\')',[p.id])).rows[0].amount);
    invariant(used+d.amount_minor<=Number(p.amount_minor),'申请金额超过剩余可退金额。');
    const id=randomUUID();await db.query('INSERT INTO refunds(id,project_id,payment_id,amount_minor,currency,reason,created_by) VALUES($1,$2,$3,$4,$5,$6,$7)',[id,p.project_id,p.id,d.amount_minor,p.currency,d.reason,actor.id]);await audit(db,actor,action,id,{});return one(db,'SELECT * FROM refunds WHERE id=$1',[id]);
  }
  if(['refund.approve','refund.complete','refund.reject'].includes(action)) {
    finance(actor);const d=z.object({refund_id:uuid,expected_revision:revision,evidence_ref:text.optional(),reason:text.optional()}).strict().parse(payload);const r=await load(db,actor,'refunds',d.refund_id);expectedRevision(r.revision,d.expected_revision);
    const p=await one(db,'SELECT * FROM payments WHERE id=$1 FOR UPDATE',[r.payment_id]);
    if(action==='refund.approve'){invariant(['requested','review'].includes(r.status),'退款申请当前不能批准。');const used=Number((await db.query('SELECT COALESCE(SUM(amount_minor),0) AS amount FROM refunds WHERE payment_id=$1 AND id<>$2 AND status IN (\'approved\',\'processing\',\'succeeded\')',[p.id,r.id])).rows[0].amount);invariant(used+Number(r.amount_minor)<=Number(p.amount_minor),'累计退款超过原付款。');await db.query('UPDATE refunds SET status=\'approved\',approved_by=$2,revision=revision+1 WHERE id=$1',[r.id,actor.id]);}
    if(action==='refund.complete'){invariant(['approved','processing'].includes(r.status)&&d.evidence_ref,'批准退款并取得实际退款凭据后才能完成。');await evidence(db,actor,r.project_id,d.evidence_ref);await db.query('UPDATE refunds SET status=\'succeeded\',evidence_ref=$2,revision=revision+1 WHERE id=$1',[r.id,d.evidence_ref]);
      if(p.purpose==='report_purchase') {const o=await financeObject(db,p.project_id,p.purpose,p.related_id);const returned=Number((await db.query('SELECT COALESCE(SUM(r.amount_minor),0) AS amount FROM refunds r JOIN payments p ON p.id=r.payment_id WHERE p.related_id=$1 AND p.purpose=\'report_purchase\' AND r.status=\'succeeded\'',[p.related_id])).rows[0].amount);if(returned>=Number(o.total_minor)){await db.query('UPDATE report_purchases SET status=\'refunded\',revision=revision+1 WHERE id=$1',[o.id]);await db.query('UPDATE report_entitlements SET status=\'revoked\' WHERE purchase_id=$1',[o.id]);}}
    }
    if(action==='refund.reject'){invariant(['requested','review','approved'].includes(r.status)&&d.reason,'请输入驳回原因；已退款记录不能撤销。');await db.query('UPDATE refunds SET status=\'rejected\',reason=reason || $2,revision=revision+1 WHERE id=$1',[r.id,'；驳回：'+d.reason]);}
    if(action==='refund.complete')await refreshLedgerEntitlement(db,p.purpose,p.related_id);
    await audit(db,actor,action,r.id,{});return one(db,'SELECT * FROM refunds WHERE id=$1',[r.id]);
  }
  if(action==='settlement.create') {
    ops(actor);const d=z.object({purchase_order_id:uuid}).strict().parse(payload);const p=await load(db,actor,'purchase_orders',d.purchase_order_id);invariant(['accepted','completed'].includes(p.status),'采购接单后才能建立结算。');
    const old=(await db.query('SELECT * FROM settlements WHERE purchase_order_id=$1',[p.id])).rows[0];if(old)return old;
    const id=randomUUID();await db.query('INSERT INTO settlements(id,project_id,supplier_org_id,purchase_order_id,total_minor) VALUES($1,$2,$3,$4,$5)',[id,p.project_id,p.supplier_org_id,p.id,p.total_minor]);await audit(db,actor,action,id,{});return one(db,'SELECT * FROM settlements WHERE id=$1',[id]);
  }
  if(['settlement.submit','settlement.approve','settlement.reconcile'].includes(action)) {
    const d=z.object({settlement_id:uuid,expected_revision:revision,evidence_ref:text.optional()}).strict().parse(payload);const s=await load(db,actor,'settlements',d.settlement_id);expectedRevision(s.revision,d.expected_revision);
    if(action==='settlement.submit'){await ownSupplier(db,actor,s,'finance');invariant(['draft','reconciliation_required'].includes(s.status)&&d.evidence_ref,'请提供本方对账资料。');await evidence(db,actor,s.project_id,d.evidence_ref);await db.query('UPDATE settlements SET status=\'submitted\',evidence_ref=$2,revision=revision+1 WHERE id=$1',[s.id,d.evidence_ref]);}
    else {finance(actor);const order=await one(db,'SELECT * FROM purchase_orders WHERE id=$1 FOR UPDATE',[s.purchase_order_id]);
      if(action==='settlement.approve'){invariant(s.status==='submitted'&&order.status==='completed','交付核验完成且供应商提交对账后才能批准。');await db.query('UPDATE settlements SET status=\'approved\',approved_by=$2,revision=revision+1 WHERE id=$1',[s.id,actor.id]);}
      else {invariant(['approved','payment_pending','paid'].includes(s.status),'请先批准结算单。');const paid=Number((await db.query('SELECT COALESCE(SUM(p.amount_minor-COALESCE((SELECT SUM(r.amount_minor) FROM refunds r WHERE r.payment_id=p.id AND r.status=\'succeeded\'),0)),0) AS amount FROM payments p WHERE p.related_id=$1 AND p.purpose=\'purchase_order\' AND p.status=\'succeeded\'',[s.purchase_order_id])).rows[0].amount);invariant(paid<=Number(s.total_minor),'款项与结算不符，请复核。');await db.query('UPDATE settlements SET paid_minor=$2,status=$3,revision=revision+1 WHERE id=$1',[s.id,paid,paid===Number(s.total_minor)?'paid':'payment_pending']);}
    }
    await audit(db,actor,action,s.id,{});return one(db,'SELECT * FROM settlements WHERE id=$1',[s.id]);
  }
  return handleCollaboration(action,payload,ctx);
}

/** One shared gate for both explicit changes and root plan.activate. Publishing alone never activates. */
export async function validateExecutionBaseline(db:Sql,actor:Actor,projectId:string,planRevisionId:string) {
  await projectAccess(db,actor,projectId,'read');
  const plan=await one(db,'SELECT * FROM plan_revisions WHERE id=$1 AND project_id=$2',[planRevisionId,projectId]);
  invariant(plan.status==='released','执行版本必须是已发布的不可变方案。');
  const releases=(await db.query('SELECT r.*,a.decision FROM view_releases r LEFT JOIN release_acknowledgements a ON a.release_id=r.id WHERE r.project_id=$1 AND r.plan_revision_id=$2 AND r.status=\'released\' AND r.required_ack=true',[projectId,planRevisionId])).rows;
  invariant(releases.length>0&&releases.every(r=>r.decision==='agree'),'必须发布执行版本，并取得所有必要接收方的明确认可。','ACK_REQUIRED');
  const customer=await one(db,'SELECT customer_org_id FROM projects WHERE id=$1',[projectId]);
  invariant(releases.some(r=>r.recipient_org_id===customer.customer_org_id&&r.decision==='agree'),'客户确认人尚未明确认可此执行版本。','CUSTOMER_ACK_REQUIRED');
  const quote=(await db.query('SELECT r.id FROM quote_revisions r JOIN quotes q ON q.id=r.quote_id WHERE q.project_id=$1 AND q.quote_type=\'customer_sales\' AND r.plan_revision_id=$2 AND r.status=\'accepted\' LIMIT 1',[projectId,planRevisionId])).rows[0];
  invariant(quote,'执行版本必须有客户已接受的对应报价。','QUOTE_REQUIRED');
  const unfinished=(await db.query("SELECT id FROM purchase_orders WHERE project_id=$1 AND status NOT IN ('accepted','completed','cancelled') UNION ALL SELECT id FROM reservations WHERE project_id=$1 AND status NOT IN ('confirmed','cancelled') AND NOT shortfall_resolved UNION ALL SELECT id FROM reservation_issues WHERE project_id=$1 AND status='open'",[projectId])).rows;
  invariant(unfinished.length===0,'相关采购和预订仍有待处理事项。','PROCUREMENT_PENDING');
  return plan;
}

async function handleCollaboration(action:string,payload:Payload,ctx:CommandContext):Promise<any> {
  const {db,actor}=ctx;
  if(action==='release.publish') {
    ops(actor);const d=z.object({project_id:uuid,plan_revision_id:uuid,quote_revision_id:uuid.optional(),recipient_org_id:uuid.optional(),recipient_user_id:uuid.optional(),title:text,message:text,required_ack:z.boolean().default(true)}).strict().parse(payload);
    const project=await projectAccess(db,actor,d.project_id,'write');invariant(d.recipient_org_id||d.recipient_user_id,'请选择接收组织或人员。');
    if(d.recipient_org_id)await orgMember(db,d.project_id,d.recipient_org_id);
    let recipientActor:Row|undefined;
    if(d.recipient_user_id) {recipientActor=await one(db,'SELECT u.*,m.party_org_id AS org_id FROM users u JOIN project_members m ON m.user_id=u.id WHERE u.id=$1 AND m.project_id=$2 AND m.status=\'active\' AND (m.expires_at IS NULL OR m.expires_at>now())',[d.recipient_user_id,d.project_id]);invariant(!d.recipient_org_id||recipientActor.org_id===d.recipient_org_id,'接收人不属于所选组织。');}
    const plan=await one(db,'SELECT * FROM plan_revisions WHERE id=$1 AND project_id=$2',[d.plan_revision_id,d.project_id]);invariant(plan.status==='released','请先发布方案快照，再发送给协作方。');
    const recipientOrg=d.recipient_org_id??recipientActor?.org_id??null;
    const org=recipientOrg?(await db.query('SELECT * FROM organizations WHERE id=$1',[recipientOrg])).rows[0]:null;
    const supplier=org?.kind==='supplier';
    const items=Array.isArray(plan.items)?plan.items:[];
    let visibleItems=items;
    if(supplier) {
      const allowed=(await db.query('SELECT r.id AS resource_id,s.id AS sku_id FROM resources r LEFT JOIN service_skus s ON s.resource_id=r.id WHERE r.supplier_id=$1',[recipientOrg])).rows;
      const rIds=new Set(allowed.map(r=>r.resource_id)),sIds=new Set(allowed.map(r=>r.sku_id));
      visibleItems=items.filter((i:Row)=>rIds.has(i.resource_id)||sIds.has(i.sku_id));
    }
    const snapshot:Row=await decoratePresentation(db,d.project_id,d.recipient_user_id,await partySnapshot(db,project,plan,recipientOrg));
    if(d.quote_revision_id) {const q=await one(db,'SELECT r.*,q.recipient_org_id,q.issuer_org_id,q.quote_type FROM quote_revisions r JOIN quotes q ON q.id=r.quote_id WHERE r.id=$1 AND r.project_id=$2',[d.quote_revision_id,d.project_id]);invariant(q.recipient_org_id===recipientOrg||q.issuer_org_id===recipientOrg,'报价不属于接收方。','FORBIDDEN',403);invariant(q.status==='accepted'||q.status==='sent','只能发布已发送或已接受的报价。');snapshot.quote={title:q.title,total_minor:q.total_minor,currency:q.currency,status:q.status,version_no:q.version_no};}
    const id=randomUUID();
    const previous=(await db.query("SELECT snapshot FROM view_releases WHERE project_id=$1 AND recipient_org_id IS NOT DISTINCT FROM $2 AND recipient_user_id IS NOT DISTINCT FROM $3 AND status='released' ORDER BY created_at DESC LIMIT 1",[d.project_id,recipientOrg,d.recipient_user_id??null])).rows[0];
    const prior=previous?.snapshot?.items??[],current=snapshot.items;const key=(i:Row)=>String(i.id??i.title);const differences={added:current.filter((i:Row)=>!prior.some((j:Row)=>key(i)===key(j))).map((i:Row)=>i.title),removed:prior.filter((i:Row)=>!current.some((j:Row)=>key(i)===key(j))).map((i:Row)=>i.title),changed:current.filter((i:Row)=>prior.some((j:Row)=>key(i)===key(j)&&JSON.stringify(i)!==JSON.stringify(j))).map((i:Row)=>i.title),quote_changed:JSON.stringify(snapshot.quote)!==JSON.stringify(previous?.snapshot?.quote)};
    await db.query('UPDATE view_releases SET status=\'superseded\',revision=revision+1 WHERE project_id=$1 AND recipient_org_id IS NOT DISTINCT FROM $2 AND recipient_user_id IS NOT DISTINCT FROM $3 AND status=\'released\'',[d.project_id,recipientOrg,d.recipient_user_id??null]);
    await db.query('INSERT INTO view_releases(id,project_id,plan_revision_id,quote_revision_id,recipient_org_id,recipient_user_id,title,message,required_ack,snapshot,released_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',[id,d.project_id,plan.id,d.quote_revision_id??null,recipientOrg,d.recipient_user_id??null,d.title,d.message,d.required_ack,JSON.stringify(snapshot),actor.id]);
    await db.query('UPDATE view_releases SET differences=$2 WHERE id=$1',[id,JSON.stringify(differences)]);
    await audit(db,actor,action,id,{plan_revision_id:plan.id,recipient_org_id:recipientOrg});return one(db,'SELECT * FROM view_releases WHERE id=$1',[id]);
  }
  if(action==='release.ack') {
    const d=z.object({release_id:uuid,expected_revision:revision,expected_ack_revision:revision.optional(),received:z.literal(true).optional(),decision:z.enum(['agree','request_changes','reject']).optional(),note:z.string().max(4000).default('')}).strict().parse(payload);
    const r=await load(db,actor,'view_releases',d.release_id);invariant(recipient(actor,r),'只有此发布的指定接收方可以确认。','FORBIDDEN',403);expectedRevision(r.revision,d.expected_revision);invariant(r.status==='released','此发布已失效，请查看新版本。','RELEASE_SUPERSEDED',409);invariant(d.received||d.decision,'请记录收到或明确意见。');
    if(actor.role==='client'&&d.decision)await customerApprover(db,actor,r.project_id);
    if(actor.role==='supplier'){invariant(actor.org_id,'请先选择供应商身份。','FORBIDDEN',403);await assertSupplierPermission(db,actor,actor.org_id,'execute');}
    const oldAck=(await db.query('SELECT revision FROM release_acknowledgements WHERE release_id=$1 FOR UPDATE',[r.id])).rows[0];if(oldAck)expectedRevision(oldAck.revision,d.expected_ack_revision);
    await db.query('INSERT INTO release_acknowledgements(release_id,actor_id,received,decision,note,received_at,decision_at) VALUES($1,$2,true,$3,$4,now(),CASE WHEN $3::text IS NULL THEN NULL ELSE now() END) ON CONFLICT(release_id) DO UPDATE SET actor_id=EXCLUDED.actor_id,received=true,decision=COALESCE(EXCLUDED.decision,release_acknowledgements.decision),note=EXCLUDED.note,received_at=COALESCE(release_acknowledgements.received_at,now()),decision_at=CASE WHEN EXCLUDED.decision IS NULL THEN release_acknowledgements.decision_at ELSE now() END',[r.id,actor.id,d.decision??null,d.note]);
    if(oldAck)await db.query('UPDATE release_acknowledgements SET revision=revision+1 WHERE release_id=$1',[r.id]);
    await audit(db,actor,action,r.id,{received:true,decision:d.decision??null});return one(db,'SELECT * FROM release_acknowledgements WHERE release_id=$1',[r.id]);
  }
  if(action==='release.revoke') {
    ops(actor);const d=z.object({release_id:uuid,expected_revision:revision,reason:text}).strict().parse(payload);const r=await load(db,actor,'view_releases',d.release_id);expectedRevision(r.revision,d.expected_revision);invariant(r.status==='released','只能撤销当前发布。');await db.query('UPDATE view_releases SET status=\'revoked\',revision=revision+1 WHERE id=$1',[r.id]);await audit(db,actor,action,r.id,{reason:d.reason});return {id:r.id,status:'revoked'};
  }
  if(action==='collaboration.create') {
    const d=z.object({project_id:uuid,title:text,body:text,due_at:date.optional(),visibility:z.enum(['party','project']).default('party'),target_type:z.enum(['agenda','resource','task','file']).optional(),target_id:text.optional()}).strict().parse(payload);requireRole(actor,['ops','client','supplier','expert']);await projectAccess(db,actor,d.project_id,'read');if(d.target_type||d.target_id){invariant(d.target_type&&d.target_id,'请同时选择备注定位类型和对象。');await validateTarget(db,actor,d.project_id,d.target_type,d.target_id);}const id=randomUUID();await db.query('INSERT INTO collaboration_requests(id,project_id,author_org_id,author_id,title,body,due_at,visibility,target_type,target_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',[id,d.project_id,actor.org_id,actor.id,d.title,d.body,d.due_at??null,d.visibility,d.target_type??null,d.target_id??null]);await audit(db,actor,action,id,{});return one(db,'SELECT * FROM collaboration_requests WHERE id=$1',[id]);
  }
  if(action==='collaboration.assign') {
    ops(actor);const d=z.object({request_id:uuid,expected_revision:revision,owner_id:uuid}).strict().parse(payload);const r=await load(db,actor,'collaboration_requests',d.request_id);expectedRevision(r.revision,d.expected_revision);invariant(!['done','cancelled','rejected'].includes(r.status),'已结束需求不能再次分派。');
    const owner=await one(db,'SELECT * FROM users WHERE id=$1',[d.owner_id]);if(owner.role!=='ops')await one(db,'SELECT * FROM project_members WHERE project_id=$1 AND user_id=$2 AND status=\'active\' AND (expires_at IS NULL OR expires_at>now())',[r.project_id,d.owner_id]);
    await db.query('UPDATE collaboration_requests SET owner_id=$2,status=\'accepted\',revision=revision+1 WHERE id=$1',[r.id,d.owner_id]);await audit(db,actor,action,r.id,{});return one(db,'SELECT * FROM collaboration_requests WHERE id=$1',[r.id]);
  }
  if(action==='collaboration.resolve') {
    const d=z.object({request_id:uuid,expected_revision:revision,resolution:z.string().trim().min(8).max(4000),change_request_id:uuid.optional(),evidence_ref:text.optional()}).strict().parse(payload);const r=await load(db,actor,'collaboration_requests',d.request_id);expectedRevision(r.revision,d.expected_revision);invariant(actor.role==='ops'||r.owner_id===actor.id,'只有负责人可以落实此需求。','FORBIDDEN',403);invariant(r.owner_id,'请先分派责任人，再记录实际落实。');invariant(!['done','cancelled','rejected'].includes(r.status),'该需求已结束。');
    const changes=[...r.change_request_ids,...(d.change_request_id?[d.change_request_id]:[])];invariant(d.evidence_ref||changes.length||r.task_ids.length||r.quote_revision_ids.length,'文字回复不能替代实际处理，请关联已完成动作或提供交付凭据。');
    if(d.evidence_ref)await evidence(db,actor,r.project_id,d.evidence_ref);
    for(const id of changes)invariant((await one(db,'SELECT status FROM change_requests WHERE id=$1 AND project_id=$2',[id,r.project_id])).status==='applied','关联变更尚未落实。');
    for(const id of r.task_ids)invariant((await one(db,'SELECT status FROM tasks WHERE id=$1 AND project_id=$2',[id,r.project_id])).status==='accepted','关联任务尚未验收。');
    for(const id of r.quote_revision_ids)invariant((await one(db,'SELECT status FROM quote_revisions WHERE id=$1 AND project_id=$2',[id,r.project_id])).status==='accepted','关联报价尚未被接受。');
    if(d.change_request_id){const c=await one(db,'SELECT * FROM change_requests WHERE id=$1 AND project_id=$2',[d.change_request_id,r.project_id]);invariant(c.status==='applied','关联执行变更尚未落实。');}
    await db.query('UPDATE collaboration_requests SET status=\'done\',resolution=$2,change_request_id=$3,owner_id=COALESCE(owner_id,$4),revision=revision+1 WHERE id=$1',[r.id,d.resolution,d.change_request_id??null,actor.id]);await db.query('UPDATE collaboration_requests SET resolution_evidence=$2 WHERE id=$1',[r.id,d.evidence_ref??null]);await audit(db,actor,action,r.id,{});return one(db,'SELECT * FROM collaboration_requests WHERE id=$1',[r.id]);
  }
  if(action==='change.create') {
    requireRole(actor,['ops','client','supplier','expert']);const d=z.object({project_id:uuid,title:text,reason:text,impact_budget_minor:z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER).default(0),impact_schedule:z.string().max(4000).default(''),proposed_plan_revision_id:uuid.optional(),quote_revision_id:uuid.optional(),required_release_ids:z.array(uuid).max(100).default([]),affected_purchase_ids:z.array(uuid).max(100).default([]),affected_reservation_ids:z.array(uuid).max(100).default([])}).strict().parse(payload);const project=await projectAccess(db,actor,d.project_id,'read');
    if(actor.role==='expert'){invariant((await db.query("SELECT 1 FROM expert_orders WHERE project_id=$1 AND expert_id=$2 AND expert_accepted_scope_id IS NOT NULL AND status<>'closed'",[d.project_id,actor.id])).rows.length,'仅已接单的获授权专家可以提出项目事实变更。','FORBIDDEN',403);invariant(!d.proposed_plan_revision_id&&!d.quote_revision_id&&!d.required_release_ids.length&&!d.affected_purchase_ids.length&&!d.affected_reservation_ids.length&&d.impact_budget_minor===0,'专家仅提出事实更正，执行和商务影响由运营评估。','FORBIDDEN',403);}
    for(const [table,list] of [['purchase_orders',d.affected_purchase_ids],['reservations',d.affected_reservation_ids]] as const)for(const id of list){const r=await load(db,actor,table,id);invariant(r.project_id===d.project_id,'影响对象必须属于当前项目。');if(actor.role==='supplier')invariant(r.supplier_org_id===actor.org_id,'只能关联本方采购预订。','FORBIDDEN',403);else invariant(actor.role==='ops','采购影响由项目运营评估。','FORBIDDEN',403);}
    if(d.proposed_plan_revision_id)await one(db,'SELECT id FROM plan_revisions WHERE id=$1 AND project_id=$2',[d.proposed_plan_revision_id,d.project_id]);
    if(d.quote_revision_id){const q=await one(db,'SELECT r.*,q.recipient_org_id,q.issuer_org_id FROM quote_revisions r JOIN quotes q ON q.id=r.quote_id WHERE r.id=$1 AND r.project_id=$2',[d.quote_revision_id,d.project_id]);invariant(actor.role==='ops'||q.recipient_org_id===actor.org_id||q.issuer_org_id===actor.org_id,'不能关联其他方报价。','FORBIDDEN',403);}
    for(const id of d.required_release_ids){const r=await one(db,'SELECT * FROM view_releases WHERE id=$1 AND project_id=$2',[id,d.project_id]);invariant(actor.role==='ops'||recipient(actor,r),'不能关联他方发布。','FORBIDDEN',403);}
    const id=randomUUID();await db.query('INSERT INTO change_requests(id,project_id,title,reason,impact_budget_minor,impact_schedule,proposed_plan_revision_id,quote_revision_id,required_release_ids,author_id,author_org_id,baseline_plan_revision_id,affected_purchase_ids,affected_reservation_ids) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)',[id,d.project_id,d.title,d.reason,d.impact_budget_minor,d.impact_schedule,d.proposed_plan_revision_id??null,d.quote_revision_id??null,d.required_release_ids,actor.id,actor.org_id,project.active_plan_revision_id,d.affected_purchase_ids,d.affected_reservation_ids]);await audit(db,actor,action,id,{});return one(db,'SELECT * FROM change_requests WHERE id=$1',[id]);
  }
  if(['change.approve','change.reject','change.apply'].includes(action)) {
    ops(actor);const d=z.object({change_request_id:uuid,expected_revision:revision,expected_project_revision:revision.optional(),reason:text.optional()}).strict().parse(payload);const c=await load(db,actor,'change_requests',d.change_request_id);expectedRevision(c.revision,d.expected_revision);
    if(action==='change.apply') {
      invariant(c.status==='approved'&&c.proposed_plan_revision_id,'需先批准变更并关联具体方案修订。');
      const p=await one(db,'SELECT * FROM projects WHERE id=$1 FOR UPDATE',[c.project_id]);expectedRevision(p.revision,d.expected_project_revision);invariant(p.active_plan_revision_id===c.baseline_plan_revision_id,'执行基线已经变化，请重新评估变更影响。','VERSION_CONFLICT',409);
      const actions=(await db.query('SELECT * FROM commerce_change_actions WHERE change_request_id=$1',[c.id])).rows;invariant(actions.length&&actions.every(a=>a.status==='done'),'批准后的关联修订待办尚未全部落实。');for(const a of actions)await validateChangeAction(db,c,a,a.target_id);
      await validateExecutionBaseline(db,actor,c.project_id,c.proposed_plan_revision_id);
      if(Number(c.impact_budget_minor)!==0){invariant(c.quote_revision_id,'费用变化必须关联客户接受的新报价。');const q=await one(db,'SELECT r.*,q.quote_type FROM quote_revisions r JOIN quotes q ON q.id=r.quote_id WHERE r.id=$1 AND r.project_id=$2',[c.quote_revision_id,c.project_id]);invariant(q.status==='accepted'&&q.quote_type==='customer_sales'&&q.plan_revision_id===c.proposed_plan_revision_id,'新的客户报价尚未接受或方案版本不一致。');}
      for(const id of c.required_release_ids){const r=await one(db,'SELECT r.status,r.plan_revision_id,a.decision FROM view_releases r LEFT JOIN release_acknowledgements a ON a.release_id=r.id WHERE r.id=$1 AND r.project_id=$2',[id,c.project_id]);invariant(r.status==='released'&&r.plan_revision_id===c.proposed_plan_revision_id&&r.decision==='agree','必要协作方尚未明确认可新版本。');}
      await db.query('UPDATE projects SET active_plan_revision_id=$2,revision=revision+1,updated_at=now() WHERE id=$1',[c.project_id,c.proposed_plan_revision_id]);await db.query('UPDATE change_requests SET status=\'applied\',revision=revision+1 WHERE id=$1',[c.id]);
    } else {invariant(['submitted','evaluating'].includes(c.status),'当前变更状态不允许审批。');if(action==='change.reject')invariant(d.reason,'请填写拒绝原因。');await db.query('UPDATE change_requests SET status=$2,decided_by=$3,decision_note=$4,revision=revision+1 WHERE id=$1',[c.id,action==='change.approve'?'approved':'rejected',actor.id,d.reason??null]);if(action==='change.approve')await createChangeActions(db,c);}
    await audit(db,actor,action,c.id,{});return one(db,'SELECT * FROM change_requests WHERE id=$1',[c.id]);
  }
  if(action==='task.create') {
    ops(actor);const d=z.object({project_id:uuid,title:text,description:z.string().max(4000).default(''),assigned_org_id:uuid.optional(),assignee_id:uuid.optional(),reviewer_id:uuid.optional(),due_at:date.optional(),acceptance_criteria:text}).strict().parse(payload);await projectAccess(db,actor,d.project_id,'write');
    const reviewerId=d.reviewer_id??actor.id;const reviewer=await one(db,"SELECT * FROM users WHERE id=$1 AND status='active'",[reviewerId]);invariant(['ops','client'].includes(reviewer.role),'验收人需为运营或获授权客户确认人。');if(reviewer.role==='client')await customerApprover(db,reviewer as Actor,d.project_id);
    if(d.assigned_org_id)await orgMember(db,d.project_id,d.assigned_org_id);if(d.assignee_id){const u=await one(db,'SELECT * FROM users WHERE id=$1',[d.assignee_id]);if(u.role!=='ops')await one(db,'SELECT * FROM project_members WHERE user_id=$1 AND project_id=$2 AND status=\'active\' AND (expires_at IS NULL OR expires_at>now())',[u.id,d.project_id]);invariant(!d.assigned_org_id||u.org_id===d.assigned_org_id,'执行人不属于指定组织。');}
    const id=randomUUID();await db.query('INSERT INTO tasks(id,project_id,title,description,assigned_org_id,assignee_id,due_at,acceptance_criteria,created_by,reviewer_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',[id,d.project_id,d.title,d.description,d.assigned_org_id??null,d.assignee_id??null,d.due_at??null,d.acceptance_criteria,actor.id,reviewerId]);await audit(db,actor,action,id,{});return one(db,'SELECT * FROM tasks WHERE id=$1',[id]);
  }
  if(['task.start','task.deliver','task.accept','task.reject'].includes(action)) {
    const d=z.object({task_id:uuid,expected_revision:revision,title:text.optional(),evidence_ref:text.optional(),review_note:text.optional(),deliverable_type:z.enum(['document','photo','video','material','service_receipt']).default('document')}).strict().parse(payload);const t=await load(db,actor,'tasks',d.task_id);expectedRevision(t.revision,d.expected_revision);
    const assigned=t.assignee_id? t.assignee_id===actor.id : t.assigned_org_id&&t.assigned_org_id===actor.org_id;
    if(['task.start','task.deliver'].includes(action)){invariant(actor.role==='ops'||assigned,'只有指定执行方可以操作任务。','FORBIDDEN',403);if(actor.role==='supplier'){invariant(actor.org_id,'请先选择供应商身份。','FORBIDDEN',403);await assertSupplierPermission(db,actor,actor.org_id,'execute');}}
    if(action==='task.start'){invariant(t.status==='open','任务当前不能开始。');await db.query('UPDATE tasks SET status=\'in_progress\',revision=revision+1 WHERE id=$1',[t.id]);}
    if(action==='task.deliver'){invariant(['open','in_progress'].includes(t.status)&&d.title&&d.evidence_ref,'请提供交付物名称与凭据。');invariant(t.reviewer_id!==actor.id,'执行人与指定验收人不能是同一人，请先调整任务分工。');await evidence(db,actor,t.project_id,d.evidence_ref);const version=Number((await db.query('SELECT COALESCE(MAX(version_no),0)+1 AS n FROM deliverables WHERE task_id=$1',[t.id])).rows[0].n);await db.query('INSERT INTO deliverables(id,project_id,task_id,title,evidence_ref,uploaded_by,deliverable_type,version_no) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[randomUUID(),t.project_id,t.id,d.title,d.evidence_ref,actor.id,d.deliverable_type,version]);await db.query('UPDATE tasks SET status=\'delivered\',revision=revision+1 WHERE id=$1',[t.id]);}
    if(['task.accept','task.reject'].includes(action)){invariant(t.reviewer_id===actor.id,'只有任务指定验收人可以接受或退回成果。','FORBIDDEN',403);if(actor.role!=='ops')await customerApprover(db,actor,t.project_id);invariant(t.status==='delivered'&&d.review_note,'请检查交付物并记录验收结果。');const deliverable=await one(db,'SELECT * FROM deliverables WHERE task_id=$1 AND status=\'delivered\' ORDER BY created_at DESC LIMIT 1 FOR UPDATE',[t.id]);invariant(deliverable.uploaded_by!==actor.id,'交付人不能验收自己的成果。','FORBIDDEN',403);await db.query('UPDATE deliverables SET status=$2,review_note=$3,reviewed_by=$4,reviewed_at=now(),revision=revision+1 WHERE id=$1',[deliverable.id,action==='task.accept'?'accepted':'rejected',d.review_note,actor.id]);await db.query('UPDATE tasks SET status=$2,revision=revision+1 WHERE id=$1',[t.id,action==='task.accept'?'accepted':'in_progress']);}
    await audit(db,actor,action,t.id,{});return one(db,'SELECT * FROM tasks WHERE id=$1',[t.id]);
  }
  throw new DomainError(400,'UNKNOWN_COMMAND','未识别的商务或协作操作。');
}

/** Read only explicit party projections; no global finance payload is sent then hidden in the browser. */
export async function readCommerce(db:Sql,actor:Actor,projectId?:string):Promise<Record<string,unknown>> {
 db=ensureListContext(db,actor);
  if(projectId)await projectAccess(db,actor,projectId,'read');
  const full=financialReader(actor);
  const ids=(await db.query(`SELECT p.id FROM projects p WHERE ($1::boolean OR p.created_by=$2 OR EXISTS(SELECT 1 FROM project_members m WHERE m.project_id=p.id AND m.user_id=$2 AND m.status='active' AND (m.expires_at IS NULL OR m.expires_at>now()))) AND ($3::uuid IS NULL OR p.id=$3) AND (p.visibility<>'restricted' OR p.owner_id=$2 OR p.created_by=$2 OR $4::boolean OR EXISTS(SELECT 1 FROM project_members m WHERE m.project_id=p.id AND m.user_id=$2 AND m.status='active' AND (m.expires_at IS NULL OR m.expires_at>now()))) ORDER BY p.created_at DESC`,[full,actor.id,projectId??null,(actor.role==='finance'&&actor.permissions.includes('project.finance'))||actor.permissions.includes('project.restricted.read')])).rows.map(p=>p.id);
  const empty={quotes:[],internal_costs:[],contracts:[],sales_orders:[],supplier_requests:[],purchase_orders:[],reservations:[],payments:[],refunds:[],settlements:[],releases:[],collaboration_requests:[],change_requests:[],tasks:[],deliverables:[],reservation_issues:[],payment_exceptions:[],invoice_requests:[],payout_accounts:[],party_views:[],change_actions:[],commercial_balances:[]};if(!ids.length)return empty;
  const customer=actor.role==='client';const supplier=actor.role==='supplier';
  const supplierMember=supplier?(await db.query('SELECT role FROM supplier_members WHERE supplier_id=$1 AND user_id=$2 AND status=\'active\'',[actor.org_id,actor.id])).rows[0]:null;
  const capabilities:SupplierCapability[]=supplierRoleCapabilities[supplierMember?.role]??[];
  if(supplier&&!capabilities.includes('read'))return empty;
  const supplierCatalog=supplier&&capabilities.includes('catalog'),supplierExecute=supplier&&capabilities.includes('execute'),supplierFinance=supplier&&capabilities.includes('finance');
  const qrows=full||customer||supplierCatalog||supplierFinance?(await listQuery(db,'quotes','SELECT q.*,r.version_no,r.status,r.title,r.total_minor,r.currency,r.valid_until,r.plan_revision_id,r.accepted_at FROM quotes q JOIN quote_revisions r ON r.id=q.current_revision_id WHERE q.project_id=ANY($1::uuid[]) AND ($2::boolean OR (($3::uuid IS NOT NULL AND (q.recipient_org_id=$3 OR q.issuer_org_id=$3)) AND $4::text IN (\'client\',\'supplier\'))) ORDER BY q.created_at DESC LIMIT 100',[ids,full,actor.org_id,actor.role])).rows:[];
  const histories=qrows.length?(await db.query('SELECT * FROM quote_revisions WHERE quote_id=ANY($1::uuid[]) ORDER BY version_no DESC',[qrows.map(q=>q.id)])).rows:[];
  const allLines=histories.length?(await db.query('SELECT * FROM quote_lines WHERE quote_revision_id=ANY($1::uuid[]) ORDER BY position',[histories.map(q=>q.id)])).rows:[];
  const quoteState=(r:Row)=>['draft','sent'].includes(r.status)&&Date.parse(r.valid_until)<=Date.now()?'expired':r.status;
  const quotes=qrows.map(q=>({...q,status:quoteState(q),stored_status:q.status,lines:allLines.filter(l=>l.quote_revision_id===q.current_revision_id),history:histories.filter(r=>r.quote_id===q.id).map(r=>({...r,status:quoteState(r),lines:allLines.filter(l=>l.quote_revision_id===r.id)}))}));
  const internal_costs=actor.permissions.includes('finance.cost.read')?(await listQuery(db,'internal_costs','SELECT * FROM internal_costs WHERE project_id=ANY($1::uuid[]) ORDER BY updated_at DESC LIMIT 100',[ids])).rows:[];
  const contracts=full||customer?(await listQuery(db,'contracts','SELECT c.* FROM contracts c JOIN projects p ON p.id=c.project_id WHERE c.project_id=ANY($1::uuid[]) AND ($2::boolean OR p.customer_org_id=$3) ORDER BY c.created_at DESC LIMIT 100',[ids,full,actor.org_id])).rows:[];
  const sales_orders=full||customer?(await listQuery(db,'sales_orders','SELECT * FROM sales_orders WHERE project_id=ANY($1::uuid[]) AND ($2::boolean OR customer_org_id=$3) ORDER BY created_at DESC LIMIT 100',[ids,full,actor.org_id])).rows:[];
  const orderVersions=sales_orders.length?(await db.query('SELECT * FROM sales_order_versions WHERE sales_order_id=ANY($1::uuid[]) ORDER BY created_at DESC',[sales_orders.map(o=>o.id)])).rows:[];
  for(const o of sales_orders)o.history=orderVersions.filter(v=>v.sales_order_id===o.id);
  const supplierCollection=async(table:string,allowed:boolean)=> full||allowed?(await listQuery(db,table,`SELECT * FROM ${table} WHERE project_id=ANY($1::uuid[]) AND ($2::boolean OR supplier_org_id=$3) ORDER BY created_at DESC LIMIT 100`,[ids,full,actor.org_id])).rows:[];
  const supplier_requests=await supplierCollection('supplier_requests',supplierCatalog||supplierFinance);const purchase_orders=await supplierCollection('purchase_orders',supplierExecute||supplierFinance);const reservations=await supplierCollection('reservations',supplierExecute);const settlements=await supplierCollection('settlements',supplierFinance);
  const payments=full||customer||supplierFinance?(await listQuery(db,'payments','SELECT * FROM payments WHERE project_id=ANY($1::uuid[]) AND ($2::boolean OR ($4=\'client\' AND direction=\'receivable\' AND payer_org_id=$3) OR ($4=\'supplier\' AND direction=\'payable\' AND payee_org_id=$3)) ORDER BY created_at DESC LIMIT 100',[ids,full,actor.org_id,actor.role])).rows:[];
  // External parties see receipt status and amount; internal verification notes and staff IDs stay internal.
  const visiblePayments=full?payments:payments.map(({verified_by,entered_by,verification_note,provider_ref,...rest})=>rest);
  const paymentIds=isListTarget(db,'refunds')?await listSourceIds(db,'payments'):[];
  const refunds=paymentIds.length?(await listQuery(db,'refunds','SELECT * FROM refunds WHERE payment_id=ANY($1::uuid[]) ORDER BY created_at DESC LIMIT 100',[paymentIds])).rows:[];
  const releaseRows=(await listQuery(db,'releases','SELECT r.*,a.received,a.decision,a.revision AS ack_revision,a.note AS acknowledgement_note FROM view_releases r LEFT JOIN release_acknowledgements a ON a.release_id=r.id WHERE r.project_id=ANY($1::uuid[]) AND ($2::boolean OR r.recipient_user_id=$3 OR (r.recipient_user_id IS NULL AND r.recipient_org_id=$4)) AND ($2::boolean OR r.status<>\'revoked\') AND (NOT $5::boolean OR $6::boolean OR ($7::boolean AND r.quote_revision_id IS NOT NULL)) ORDER BY r.created_at DESC',[ids,actor.role==='ops',actor.id,actor.org_id,supplier,supplierExecute,supplierCatalog||supplierFinance])).rows;
  const releases=releaseRows.filter(r=>(actor.role==='ops'||r.status!=='revoked')&&(!supplier||supplierExecute||((supplierCatalog||supplierFinance)&&r.quote_revision_id))).map(({received,decision,ack_revision,acknowledgement_note,...r})=>{const snapshot={...r.snapshot};if(supplier&&!supplierCatalog&&!supplierFinance)delete snapshot.quote;return {...r,snapshot,ack:received===null?null:{received,decision,revision:ack_revision,note:acknowledgement_note}};});
  const collaboration_requests=(await listQuery(db,'collaboration_requests','SELECT * FROM collaboration_requests WHERE project_id=ANY($1::uuid[]) AND ($2::boolean OR visibility=\'project\' OR author_id=$3 OR author_org_id=$4 OR owner_id=$3) ORDER BY created_at DESC LIMIT 100',[ids,actor.role==='ops',actor.id,actor.org_id])).rows;
  const change_requests=(await listQuery(db,'change_requests','SELECT * FROM change_requests WHERE project_id=ANY($1::uuid[]) AND ($2::boolean OR author_id=$3 OR author_org_id=$4) ORDER BY created_at DESC LIMIT 100',[ids,actor.role==='ops',actor.id,actor.org_id])).rows;
  const tasks=!supplier||supplierExecute?(await listQuery(db,'tasks','SELECT * FROM tasks WHERE project_id=ANY($1::uuid[]) AND ($2::boolean OR assignee_id=$3 OR reviewer_id=$3 OR (assignee_id IS NULL AND assigned_org_id=$4)) ORDER BY due_at NULLS LAST,created_at DESC LIMIT 100',[ids,actor.role==='ops',actor.id,actor.org_id])).rows:[];
  const taskIds=isListTarget(db,'deliverables','collaboration_requests')?await listSourceIds(db,'tasks'):[];
  const deliverables=taskIds.length?(await listQuery(db,'deliverables','SELECT * FROM deliverables WHERE task_id=ANY($1::uuid[]) ORDER BY created_at DESC LIMIT 100',[taskIds])).rows:[];
  const reservation_issues=await supplierCollection('reservation_issues',supplierExecute);
  const payment_exceptions=full?(await listQuery(db,'payment_exceptions','SELECT * FROM payment_exceptions WHERE project_id=ANY($1::uuid[]) ORDER BY created_at DESC',[ids])).rows:[];
  const invoice_requests=full||customer||supplierFinance?(await listQuery(db,'invoice_requests','SELECT * FROM commerce_invoice_requests WHERE project_id=ANY($1::uuid[]) AND ($2::boolean OR party_org_id=$3) ORDER BY created_at DESC',[ids,full,actor.org_id])).rows:[];
  const payout_accounts=full||supplierFinance?(await listQuery(db,'payout_accounts','SELECT id,project_id,supplier_org_id,holder_name,bank_name,account_last4,evidence_ref,status,revision,created_at FROM commerce_payout_accounts WHERE project_id=ANY($1::uuid[]) AND ($2::boolean OR supplier_org_id=$3) ORDER BY created_at DESC',[ids,full,actor.org_id])).rows:[];
  const party_views=actor.role==='ops'?(await listQuery(db,'party_views','SELECT * FROM commerce_party_views WHERE project_id=ANY($1::uuid[])',[ids])).rows:[];
  const change_actions=actor.role==='ops'?(await listQuery(db,'change_actions','SELECT * FROM commerce_change_actions WHERE project_id=ANY($1::uuid[]) ORDER BY created_at',[ids])).rows:[];
  const balanceSales=isListTarget(db,'commercial_balances')?await listSourceIds(db,'sales_orders'):[],balancePurchases=isListTarget(db,'commercial_balances')&&(full||supplierFinance)?await listSourceIds(db,'purchase_orders'):[];
  const commercial_balances=(await listQuery(db,'commercial_balances',`SELECT o.*,COALESCE(amounts.verified_minor,0)::bigint AS verified_minor,COALESCE(amounts.refunded_minor,0)::bigint AS refunded_minor,(COALESCE(amounts.verified_minor,0)-COALESCE(amounts.refunded_minor,0))::bigint AS net_minor,COALESCE(amounts.pending_minor,0)::bigint AS pending_minor,(o.total_minor-COALESCE(amounts.verified_minor,0)+COALESCE(amounts.refunded_minor,0))::bigint AS balance_minor FROM (SELECT id,project_id,'客户销售订单'::text AS title,'sales_order'::text AS purpose,total_minor,created_at FROM sales_orders WHERE id=ANY($1::uuid[]) UNION ALL SELECT id,project_id,title,'purchase_order',total_minor,created_at FROM purchase_orders WHERE id=ANY($2::uuid[])) o LEFT JOIN LATERAL (SELECT SUM(p.amount_minor) FILTER(WHERE p.status='succeeded') AS verified_minor,SUM(COALESCE((SELECT SUM(r.amount_minor) FROM refunds r WHERE r.payment_id=p.id AND r.status='succeeded'),0)) FILTER(WHERE p.status='succeeded') AS refunded_minor,SUM(p.amount_minor) FILTER(WHERE p.status IN ('pending','processing')) AS pending_minor FROM payments p WHERE p.related_id=o.id AND p.purpose=o.purpose) amounts ON true`,[balanceSales,balancePurchases])).rows;
  if(actor.role!=='ops'&&collaboration_requests.length){const quoteIds=await listSourceIds(db,'quotes'),allowedQuoteRevisions=quoteIds.length?(await db.query('SELECT id FROM quote_revisions WHERE quote_id=ANY($1::uuid[])',[quoteIds])).rows.map(r=>r.id):[],changeIds=await listSourceIds(db,'change_requests');for(const r of collaboration_requests){r.quote_revision_ids=r.quote_revision_ids.filter((id:string)=>allowedQuoteRevisions.includes(id));r.task_ids=r.task_ids.filter((id:string)=>taskIds.includes(id));r.change_request_ids=r.change_request_ids.filter((id:string)=>changeIds.includes(id));}}
  return {quotes,internal_costs,contracts,sales_orders,supplier_requests,purchase_orders,reservations,payments:visiblePayments,refunds,settlements,releases,collaboration_requests,change_requests,tasks,deliverables,reservation_issues,payment_exceptions,invoice_requests,payout_accounts,party_views,change_actions,commercial_balances,...(await readPaymentGateway(db,actor,ids)),...(await readPaymentProvider(db,actor,ids))};
}

async function reservationIssue(db:Sql,r:Row,kind:string,description:string) {
  await db.query("INSERT INTO reservation_issues(id,project_id,reservation_id,supplier_org_id,kind,description) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(reservation_id,kind) DO UPDATE SET status='open',description=EXCLUDED.description,revision=reservation_issues.revision+1",[randomUUID(),r.project_id,r.id,r.supplier_org_id,kind,description]);
}
async function validateTarget(db:Sql,actor:Actor,projectId:string,kind:string,id:string) {
  if(kind==='file'){const a=await assetAccess(db,actor,id);invariant(a.project_id===projectId,'备注文件必须属于当前项目。');return;}
  if(kind==='task'){const t=await load(db,actor,'tasks',id);invariant(t.project_id===projectId,'任务不属于当前项目。');invariant(actor.role==='ops'||t.assignee_id===actor.id||t.reviewer_id===actor.id||t.assigned_org_id===actor.org_id,'无权定位此任务。','FORBIDDEN',403);return;}
  if(kind==='resource'){const r=await one(db,'SELECT * FROM resources WHERE id=$1',[id]);if(actor.role==='supplier')invariant(r.supplier_id===actor.org_id,'不能定位其他供应商资源。','FORBIDDEN',403);else invariant(actor.role==='ops'||r.status==='published','此资源尚不可访问。','FORBIDDEN',403);return;}
  const plans=(await db.query("SELECT items FROM plan_revisions WHERE project_id=$1 AND status='released'",[projectId])).rows;
  invariant(plans.some(p=>p.items.some((i:Row)=>(i.id??i.item_id)===id)),'未找到已发布议程项。');
}
async function createChangeActions(db:Sql,c:Row) {
  const entries:{type:string;id:string|null}[]=[{type:'plan',id:c.baseline_plan_revision_id}];
  if(Number(c.impact_budget_minor)!==0)entries.push({type:'quote',id:null});
  entries.push(...c.affected_purchase_ids.map((id:string)=>({type:'purchase',id})),...c.affected_reservation_ids.map((id:string)=>({type:'reservation',id})));
  for(const e of entries){let sourceRevision=null;if(e.id&&['purchase','reservation'].includes(e.type))sourceRevision=(await one(db,`SELECT revision FROM ${e.type==='purchase'?'purchase_orders':'reservations'} WHERE id=$1`,[e.id])).revision;await db.query('INSERT INTO commerce_change_actions(id,project_id,change_request_id,object_type,source_id,source_revision) VALUES($1,$2,$3,$4,$5,$6)',[randomUUID(),c.project_id,c.id,e.type,e.id,sourceRevision]);}
}
async function validateChangeAction(db:Sql,c:Row,a:Row,targetId:string) {
  invariant(targetId,'请关联实际已落实的版本或业务对象。');
  const tables:Record<string,string>={plan:'plan_revisions',quote:'quote_revisions',purchase:'purchase_orders',reservation:'reservations'};
  const target=await one(db,`SELECT * FROM ${tables[a.object_type]} WHERE id=$1 AND project_id=$2`,[targetId,c.project_id]);
  if(a.object_type==='plan')invariant(target.status==='released'&&target.id===c.proposed_plan_revision_id&&target.id!==c.baseline_plan_revision_id,'请关联变更后的已发布新方案。');
  if(a.object_type==='quote')invariant(target.status==='accepted'&&target.id===c.quote_revision_id&&target.plan_revision_id===c.proposed_plan_revision_id,'变更后的对应报价尚未接受。');
  if(['purchase','reservation'].includes(a.object_type)){invariant(a.source_id!==targetId||target.revision>a.source_revision,'原业务对象还没有实际修订，请关联替代对象或处理原记录。');invariant(a.object_type==='purchase'?['accepted','completed','cancelled'].includes(target.status):['confirmed','cancelled'].includes(target.status)||target.shortfall_resolved,'采购或预订调整仍未处理完成。');}
}
async function partyActor(db:Sql,projectId:string,userId:string):Promise<Actor> {
  const u=await one(db,"SELECT u.*,m.party_org_id,m.role AS member_role FROM users u JOIN project_members m ON m.user_id=u.id AND m.project_id=$2 WHERE u.id=$1 AND u.status='active' AND m.status='active' AND (m.expires_at IS NULL OR m.expires_at>now())",[userId,projectId]);
  const org=u.party_org_id?(await db.query('SELECT kind FROM organizations WHERE id=$1',[u.party_org_id])).rows[0]:null;
  const role=org?.kind==='supplier'?'supplier':org?.kind==='customer'?'client':u.role;
  invariant(role!=='ops'&&role!=='finance','请选择实际客户或协作方接收人进行预览。');
  const actor={id:u.id,name:u.name,role,org_id:u.party_org_id,permissions:[],is_demo:u.is_demo} as Actor;
  if(role==='supplier')await assertSupplierPermission(db,actor,actor.org_id!,'read');
  return actor;
}
async function partySnapshot(db:Sql,project:Row,plan:Row,orgId:string|null) {
  const org=orgId?(await db.query('SELECT kind FROM organizations WHERE id=$1',[orgId])).rows[0]:null;
  let items=Array.isArray(plan.items)?plan.items:[];
  if(org?.kind==='supplier'){const allowed=(await db.query('SELECT r.id AS resource_id,s.id AS sku_id FROM resources r LEFT JOIN service_skus s ON s.resource_id=r.id WHERE r.supplier_id=$1',[orgId])).rows;const resources=new Set(allowed.map(r=>r.resource_id)),skus=new Set(allowed.map(r=>r.sku_id));items=items.filter((i:Row)=>resources.has(i.resource_id)||skus.has(i.sku_id));}
  return {project_name:project.name,business_line:project.business_line,timezone:project.timezone,plan_title:plan.title,version_no:plan.version_no,items:items.map((i:Row)=>({id:i.id??i.item_id,title:i.title??i.name,label:i.label,day:i.day,start_time:i.start_time,duration_minutes:i.duration_minutes,start_at:i.start_at,end_at:i.end_at,duration:i.duration,quantity:i.quantity,unit:i.unit,resource_id:i.resource_id,sku_id:i.sku_id}))} as Row;
}
async function decoratePresentation(db:Sql,projectId:string,userId:string|undefined,snapshot:Row) {
  if(!userId)return snapshot;
  const view=(await db.query('SELECT * FROM commerce_party_views WHERE project_id=$1 AND recipient_user_id=$2',[projectId,userId])).rows[0];if(!view)return snapshot;
  const contacts=(await db.query("SELECT u.id,u.name FROM users u WHERE u.id=ANY($1::uuid[]) AND u.status='active' AND (u.role='ops' OR EXISTS(SELECT 1 FROM project_members m WHERE m.project_id=$2 AND m.user_id=u.id AND m.status='active' AND (m.expires_at IS NULL OR m.expires_at>now())))",[view.contact_user_ids,projectId])).rows;
  const assets=(await db.query("SELECT * FROM media_assets WHERE id=ANY($1::uuid[]) AND project_id=$2 AND status='active' AND scan_status='ready' AND rights_confirmed AND purpose IN ('delivery','photo','resource')",[view.material_ids,projectId])).rows;
  invariant(assets.length===view.material_ids.length,'本方呈现资料已有失效项，请先重新选择可交付材料。');for(const asset of assets)await assertAssetAvailable(db,asset);const materials=assets.map(a=>({id:a.id,name:a.original_name,purpose:a.purpose}));
  return {...snapshot,items:snapshot.items.filter((i:Row)=>!view.omitted_item_ids.includes(i.id)),presentation:{title:view.display_title,notes:view.display_notes,contacts,materials,view_revision:view.revision}};
}

/** The asset route calls this only for a release-scoped download; ordinary asset authorization stays unchanged. */
export async function releaseAssetAccess(db:Sql,actor:Actor|null,releaseId:string,assetId:string) {
  invariant(actor,'请先登录后查看本方发布资料。','UNAUTHENTICATED',401);
  const r=await one(db,"SELECT * FROM view_releases WHERE id=$1 AND status='released'",[uuid.parse(releaseId)]);
  await projectAccess(db,actor,r.project_id);invariant(actor.role==='ops'||recipient(actor,r),'当前身份不是这份发布的接收方。','FORBIDDEN',403);
  if(actor.role==='supplier')await assertSupplierPermission(db,actor,actor.org_id!,'execute');
  invariant(r.snapshot.presentation?.materials?.some((a:Row)=>a.id===assetId),'该资料不属于此发布。','NOT_FOUND',404);
  const asset=await one(db,"SELECT * FROM media_assets WHERE id=$1 AND project_id=$2 AND status='active' AND scan_status='ready' AND rights_confirmed AND purpose IN ('delivery','photo','resource')",[uuid.parse(assetId),r.project_id]);await assertAssetAvailable(db,asset);return asset;
}

async function handleCompletion(action:string,payload:Payload,ctx:CommandContext):Promise<any|undefined> {
  const {db,actor}=ctx;
  if(action==='task.reassign'){ops(actor);const d=z.object({task_id:uuid,expected_revision:revision,assignee_id:uuid,reviewer_id:uuid,due_at:date.optional(),reason:text}).strict().parse(payload);const t=await load(db,actor,'tasks',d.task_id);expectedRevision(t.revision,d.expected_revision);invariant(['open','in_progress'].includes(t.status),'只可调整未交付任务的分工。');invariant(d.assignee_id!==d.reviewer_id,'执行人与验收人须分开。');const assignee=await one(db,"SELECT * FROM users WHERE id=$1 AND status='active'",[d.assignee_id]);if(assignee.role!=='ops')await one(db,"SELECT 1 FROM project_members WHERE project_id=$1 AND user_id=$2 AND status='active' AND (expires_at IS NULL OR expires_at>now())",[t.project_id,assignee.id]);const reviewer=await one(db,"SELECT * FROM users WHERE id=$1 AND status='active'",[d.reviewer_id]);invariant(['client','ops'].includes(reviewer.role),'验收人须为运营或授权客户确认人。');if(reviewer.role==='client')await customerApprover(db,reviewer as Actor,t.project_id);await db.query('UPDATE tasks SET assignee_id=$2,reviewer_id=$3,due_at=COALESCE($4,due_at),revision=revision+1 WHERE id=$1',[t.id,d.assignee_id,d.reviewer_id,d.due_at??null]);await audit(db,actor,action,t.id,{reason:d.reason});return one(db,'SELECT * FROM tasks WHERE id=$1',[t.id]);}
  if(action==='cost.export'){invariant(actor.permissions.includes('finance.cost.read'),'缺少成本导出权限。','FORBIDDEN',403);const d=z.object({project_id:uuid}).strict().parse(payload);await projectAccess(db,actor,d.project_id);const rows=(await db.query('SELECT label,estimated_minor,actual_minor FROM internal_costs WHERE project_id=$1 ORDER BY label',[d.project_id])).rows;const cell=(v:unknown)=>'"'+String(v??'').replace(/^[=+@-]/,"'$&").replaceAll('"','""')+'"';await audit(db,actor,action,d.project_id,{});return {filename:'internal-costs.csv',csv:'\uFEFF项目,预计成本（分）,实际成本（分）\r\n'+rows.map(r=>[r.label,r.estimated_minor,r.actual_minor].map(cell).join(',')).join('\r\n')};}
  if(action==='quote.expire'){const d=z.object({quote_id:uuid,expected_revision:revision}).strict().parse(payload);const {q,r}=await quoteCurrent(db,actor,d.quote_id);await issuer(db,actor,q);expectedRevision(q.revision,d.expected_revision);invariant(['draft','sent'].includes(r.status)&&Date.parse(r.valid_until)<=Date.now(),'仅可关闭已经过期且未被接受的报价。');await db.query("UPDATE quote_revisions SET status='expired' WHERE id=$1",[r.id]);await db.query('UPDATE quotes SET revision=revision+1 WHERE id=$1',[q.id]);await audit(db,actor,action,q.id,{});return {id:q.id,status:'expired'};}
  if(['sales_order.start','sales_order.complete','sales_order.cancel'].includes(action)){
    ops(actor);const d=z.object({order_id:uuid,expected_revision:revision,evidence_ref:text.optional(),reason:text.optional()}).strict().parse(payload);const o=await load(db,actor,'sales_orders',d.order_id);expectedRevision(o.revision,d.expected_revision);
    if(action==='sales_order.start'){invariant(o.status==='confirmed','销售订单只有确认后才能开始履约。');const c=await one(db,'SELECT * FROM contracts WHERE id=$1',[o.latest_contract_id??o.contract_id]);invariant(c.status==='effective','对应合同尚未生效。');const p=await one(db,'SELECT active_plan_revision_id FROM projects WHERE id=$1',[o.project_id]);invariant(p.active_plan_revision_id===c.plan_revision_id,'请先明确对应的执行基线。');await validateExecutionBaseline(db,actor,o.project_id,c.plan_revision_id);}
    if(action==='sales_order.complete'){invariant(o.status==='fulfilling'&&d.evidence_ref,'履约中订单需实际服务完成凭据。');await evidence(db,actor,o.project_id,d.evidence_ref);invariant(!(await db.query("SELECT id FROM tasks WHERE project_id=$1 AND status NOT IN ('accepted','cancelled') UNION ALL SELECT id FROM purchase_orders WHERE project_id=$1 AND status NOT IN ('completed','cancelled')",[o.project_id])).rows.length,'项目仍有未验收交付或未完成采购。');}
    if(action==='sales_order.cancel'){invariant(!['fulfilled','cancelled'].includes(o.status)&&d.reason,'请记录未完成订单的取消原因。');invariant(!(await db.query("SELECT id FROM purchase_orders WHERE project_id=$1 AND status NOT IN ('completed','cancelled') UNION ALL SELECT id FROM reservations WHERE project_id=$1 AND status<>'cancelled' AND confirmed_quantity>0",[o.project_id])).rows.length,'请先处理已承诺采购及已确认资源的取消影响。');}
    await db.query('UPDATE sales_orders SET status=$2,completion_evidence=COALESCE($3,completion_evidence),cancellation_reason=COALESCE($4,cancellation_reason),revision=revision+1 WHERE id=$1',[o.id,action==='sales_order.start'?'fulfilling':action==='sales_order.complete'?'fulfilled':'cancelled',d.evidence_ref??null,d.reason??null]);await audit(db,actor,action,o.id,{});return one(db,'SELECT * FROM sales_orders WHERE id=$1',[o.id]);
  }
  if(action==='reservation.expire'){ops(actor);const d=z.object({reservation_id:uuid,expected_revision:revision}).strict().parse(payload);const r=await load(db,actor,'reservations',d.reservation_id);expectedRevision(r.revision,d.expected_revision);invariant(['pending','requested','partial'].includes(r.status)&&r.expires_at&&Date.parse(r.expires_at)<=Date.now(),'仅处理已超过确认截止的未完成预订。');await db.query("UPDATE reservations SET status='expired',revision=revision+1 WHERE id=$1",[r.id]);await reservationIssue(db,r,'expired','确认截止已过，已确认部分保留，未确认部分需落实替代或取消。');await audit(db,actor,action,r.id,{});return one(db,'SELECT * FROM reservations WHERE id=$1',[r.id]);}
  if(action==='reservation.issue.resolve'){
    ops(actor);const d=z.object({issue_id:uuid,expected_revision:revision,change_request_id:uuid,replacement_reservation_id:uuid.optional(),resolution:text}).strict().parse(payload);const i=await load(db,actor,'reservation_issues',d.issue_id);expectedRevision(i.revision,d.expected_revision);invariant(i.status==='open','此影响已处理。');const c=await one(db,'SELECT * FROM change_requests WHERE id=$1 AND project_id=$2',[d.change_request_id,i.project_id]);invariant(['approved','applied'].includes(c.status),'请先评估并批准这项影响的变更。');const r=await one(db,'SELECT * FROM reservations WHERE id=$1',[i.reservation_id]);
    if(d.replacement_reservation_id){const replacement=await one(db,'SELECT * FROM reservations WHERE id=$1 AND project_id=$2',[d.replacement_reservation_id,i.project_id]);invariant(replacement.id!==r.id&&replacement.status==='confirmed'&&Number(replacement.confirmed_quantity)>=Number(r.quantity)-Number(r.confirmed_quantity),'替代预订尚未确认足够数量。');}
    else {invariant(r.status==='cancelled'&&c.proposed_plan_revision_id,'取消影响须关联已发布的新方案。');const plan=await one(db,"SELECT items FROM plan_revisions WHERE id=$1 AND status='released'",[c.proposed_plan_revision_id]);invariant(!plan.items.some((item:Row)=>item.sku_id===r.sku_id),'新方案仍包含已取消服务，需先落实调整。');}
    await db.query("UPDATE reservation_issues SET status='resolved',change_request_id=$2,replacement_reservation_id=$3,resolution=$4,revision=revision+1 WHERE id=$1",[i.id,c.id,d.replacement_reservation_id??null,d.resolution]);await db.query('UPDATE reservations SET shortfall_resolved=true,revision=revision+1 WHERE id=$1',[r.id]);await audit(db,actor,action,i.id,{});return one(db,'SELECT * FROM reservation_issues WHERE id=$1',[i.id]);
  }
  if(action==='payment.reject') {finance(actor);const d=z.object({payment_id:uuid,expected_revision:revision,reason:text}).strict().parse(payload);const p=await load(db,actor,'payments',d.payment_id);expectedRevision(p.revision,d.expected_revision);invariant(['pending','processing'].includes(p.status)&&p.entered_by!==actor.id,'待核验款项须由另一名财务记录异常。');await db.query("UPDATE payments SET status='failed',verification_note=$2,verified_by=$3,revision=revision+1 WHERE id=$1",[p.id,d.reason,actor.id]);await db.query('INSERT INTO payment_exceptions(id,project_id,payment_id,reason,created_by) VALUES($1,$2,$3,$4,$5)',[randomUUID(),p.project_id,p.id,d.reason,actor.id]);await audit(db,actor,action,p.id,{});return one(db,'SELECT * FROM payments WHERE id=$1',[p.id]);}
  if(action==='payment.exception.resolve'){finance(actor);const d=z.object({exception_id:uuid,expected_revision:revision,resolution:text,evidence_ref:text}).strict().parse(payload);const r=await load(db,actor,'payment_exceptions',d.exception_id);expectedRevision(r.revision,d.expected_revision);invariant(r.status==='open','异常已关闭。');await evidence(db,actor,r.project_id,d.evidence_ref);await db.query("UPDATE payment_exceptions SET status='resolved',resolution=$2,revision=revision+1 WHERE id=$1",[r.id,`${d.resolution}；凭据：${d.evidence_ref}`]);await audit(db,actor,action,r.id,{});return one(db,'SELECT * FROM payment_exceptions WHERE id=$1',[r.id]);}
  if(['refund.process','refund.fail','refund.retry'].includes(action)){finance(actor);const d=z.object({refund_id:uuid,expected_revision:revision,reason:text.optional(),evidence_ref:text.optional()}).strict().parse(payload);const r=await load(db,actor,'refunds',d.refund_id);expectedRevision(r.revision,d.expected_revision);const p=await one(db,'SELECT * FROM payments WHERE id=$1 FOR UPDATE',[r.payment_id]);
    if(action==='refund.process')invariant(r.status==='approved','批准后才能记录已交退款渠道处理。');
    if(action==='refund.fail'){invariant(r.status==='processing'&&d.reason&&d.evidence_ref,'处理中的退款失败需实际失败凭据及说明。');await evidence(db,actor,r.project_id,d.evidence_ref);}
    if(action==='refund.retry'){invariant(r.status==='failed'&&d.reason,'失败退款重试需要重新核对并说明。');const used=Number((await db.query("SELECT COALESCE(SUM(amount_minor),0) AS n FROM refunds WHERE payment_id=$1 AND id<>$2 AND status NOT IN ('failed','rejected')",[p.id,r.id])).rows[0].n);invariant(used+Number(r.amount_minor)<=Number(p.amount_minor),'重新批准将超出原付款可退金额。');}
    await db.query('UPDATE refunds SET status=$2,evidence_ref=COALESCE($3,evidence_ref),reason=reason||$4,revision=revision+1 WHERE id=$1',[r.id,action==='refund.process'?'processing':action==='refund.fail'?'failed':'approved',d.evidence_ref??null,d.reason?`；${d.reason}`:'']);await audit(db,actor,action,r.id,{});return one(db,'SELECT * FROM refunds WHERE id=$1',[r.id]);}
  if(action==='settlement.return'){finance(actor);const d=z.object({settlement_id:uuid,expected_revision:revision,reason:text}).strict().parse(payload);const s=await load(db,actor,'settlements',d.settlement_id);expectedRevision(s.revision,d.expected_revision);invariant(s.status==='submitted','只可退回尚待审核的结算资料。');await db.query("UPDATE settlements SET status='reconciliation_required',reconciliation_note=$2,revision=revision+1 WHERE id=$1",[s.id,d.reason]);await audit(db,actor,action,s.id,{});return one(db,'SELECT * FROM settlements WHERE id=$1',[s.id]);}
  if(action==='invoice.request'){
    const d=z.object({project_id:uuid,related_type:z.enum(['sales_order','purchase_order']),related_id:uuid,invoice_title:text,tax_identifier:z.string().trim().max(100).optional(),amount_minor:money.positive()}).strict().parse(payload);await projectAccess(db,actor,d.project_id);const order=await financeObject(db,d.project_id,d.related_type,d.related_id);const org=d.related_type==='sales_order'?order.customer_org_id:order.supplier_org_id;
    if(!financialReader(actor)){invariant(actor.org_id===org,'只能申请本方发票资料。','FORBIDDEN',403);if(actor.role==='supplier')await ownSupplier(db,actor,order,'finance');else await customerApprover(db,actor,d.project_id);}
    await db.query(`SELECT id FROM ${d.related_type==='sales_order'?'sales_orders':'purchase_orders'} WHERE id=$1 FOR UPDATE`,[order.id]);const issued=Number((await db.query("SELECT COALESCE(SUM(amount_minor),0) AS n FROM commerce_invoice_requests WHERE related_id=$1 AND status<>'rejected'",[order.id])).rows[0].n);invariant(issued+d.amount_minor<=Number(order.total_minor),'本次发票申请超过订单尚可申请金额。');const id=randomUUID();await db.query('INSERT INTO commerce_invoice_requests(id,project_id,related_type,related_id,party_org_id,invoice_title,tax_identifier,amount_minor,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',[id,d.project_id,d.related_type,order.id,org,d.invoice_title,d.tax_identifier??null,d.amount_minor,actor.id]);await audit(db,actor,action,id,{});return one(db,'SELECT * FROM commerce_invoice_requests WHERE id=$1',[id]);
  }
  if(['invoice.fulfill','invoice.reject'].includes(action)){finance(actor);const d=z.object({invoice_id:uuid,expected_revision:revision,evidence_ref:text.optional(),note:text}).strict().parse(payload);const r=await load(db,actor,'commerce_invoice_requests',d.invoice_id);expectedRevision(r.revision,d.expected_revision);invariant(r.status==='requested','发票资料请求已处理。');if(action==='invoice.fulfill'){invariant(d.evidence_ref,'请上传实际开具的发票资料。');await evidence(db,actor,r.project_id,d.evidence_ref);}await db.query('UPDATE commerce_invoice_requests SET status=$2,evidence_ref=$3,response_note=$4,revision=revision+1 WHERE id=$1',[r.id,action==='invoice.fulfill'?'issued':'rejected',d.evidence_ref??null,d.note]);await audit(db,actor,action,r.id,{});return one(db,'SELECT * FROM commerce_invoice_requests WHERE id=$1',[r.id]);}
  if(action==='payout_account.submit'){
    const d=z.object({project_id:uuid,supplier_org_id:uuid,holder_name:text,bank_name:text,account_number:z.string().regex(/^\d{12,34}$/),evidence_ref:text}).strict().parse(payload);await projectAccess(db,actor,d.project_id);await ownSupplier(db,actor,d,'finance');await evidence(db,actor,d.project_id,d.evidence_ref);await orgMember(db,d.project_id,d.supplier_org_id);const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',createHash('sha256').update(appSecret()).digest(),iv);const encrypted=[iv.toString('hex'),Buffer.concat([cipher.update(d.account_number,'utf8'),cipher.final()]).toString('hex'),cipher.getAuthTag().toString('hex')].join('.');const id=randomUUID();await db.query('INSERT INTO commerce_payout_accounts(id,project_id,supplier_org_id,holder_name,bank_name,account_last4,account_cipher,account_fingerprint,evidence_ref,submitted_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',[id,d.project_id,d.supplier_org_id,d.holder_name,d.bank_name,d.account_number.slice(-4),encrypted,createHmac('sha256',appSecret()).update(d.account_number).digest('hex'),d.evidence_ref,actor.id]);await audit(db,actor,action,id,{});return {id,status:'pending',account_last4:d.account_number.slice(-4)};
  }
  if(['payout_account.verify','payout_account.reject'].includes(action)){finance(actor);const d=z.object({account_id:uuid,expected_revision:revision,note:text}).strict().parse(payload);const a=await load(db,actor,'commerce_payout_accounts',d.account_id);expectedRevision(a.revision,d.expected_revision);invariant(a.status==='pending'&&a.submitted_by!==actor.id,'账户变更需由独立财务审核。');await evidence(db,actor,a.project_id,a.evidence_ref);await db.query('SELECT id FROM organizations WHERE id=$1 FOR UPDATE',[a.supplier_org_id]);if(action==='payout_account.verify')await db.query("UPDATE commerce_payout_accounts SET status='superseded',revision=revision+1 WHERE supplier_org_id=$1 AND status='verified'",[a.supplier_org_id]);await db.query('UPDATE commerce_payout_accounts SET status=$2,verified_by=$3,verification_note=$4,revision=revision+1 WHERE id=$1',[a.id,action==='payout_account.verify'?'verified':'rejected',actor.id,d.note]);await audit(db,actor,action,a.id,{});return {id:a.id,status:action==='payout_account.verify'?'verified':'rejected'};}
  if(action==='party_view.save'){
    ops(actor);const d=z.object({project_id:uuid,recipient_user_id:uuid,expected_revision:revision.optional(),display_title:text,display_notes:z.string().max(4000).default(''),omitted_item_ids:z.array(text).max(100).default([]),contact_user_ids:z.array(uuid).max(20).default([]),material_ids:z.array(uuid).max(30).default([])}).strict().parse(payload);await projectAccess(db,actor,d.project_id,'write');const target=await partyActor(db,d.project_id,d.recipient_user_id);invariant(!/(银行账号|身份证号|采购底价|内部成本)/.test(d.display_title+d.display_notes),'展示文案不能包含受限财务或身份资料。');for(const id of d.contact_user_ids)await one(db,"SELECT id FROM users WHERE id=$1 AND status='active' AND (role='ops' OR EXISTS(SELECT 1 FROM project_members m WHERE m.user_id=users.id AND m.project_id=$2 AND m.status='active' AND (m.expires_at IS NULL OR m.expires_at>now())))",[id,d.project_id]);for(const id of d.material_ids){const a=await assetAccess(db,actor,id);invariant(a.project_id===d.project_id&&['delivery','photo','resource'].includes(a.purpose)&&a.status==='active'&&a.scan_status==='ready'&&a.rights_confirmed,'请选择本项目已检查并获授权的交付资料，不能发布合同、财务或身份原件。');}const old=(await db.query('SELECT * FROM commerce_party_views WHERE project_id=$1 AND recipient_user_id=$2 FOR UPDATE',[d.project_id,target.id])).rows[0];if(old)expectedRevision(old.revision,d.expected_revision);const row=await one(db,'INSERT INTO commerce_party_views(id,project_id,recipient_user_id,recipient_org_id,display_title,display_notes,omitted_item_ids,contact_user_ids,material_ids,updated_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(project_id,recipient_user_id) DO UPDATE SET display_title=EXCLUDED.display_title,display_notes=EXCLUDED.display_notes,omitted_item_ids=EXCLUDED.omitted_item_ids,contact_user_ids=EXCLUDED.contact_user_ids,material_ids=EXCLUDED.material_ids,revision=commerce_party_views.revision+1 RETURNING *',[randomUUID(),d.project_id,target.id,target.org_id,d.display_title,d.display_notes,d.omitted_item_ids,d.contact_user_ids,d.material_ids,actor.id]);await audit(db,actor,action,row.id,{});return row;
  }
  if(action==='party_view.preview'){ops(actor);const d=z.object({project_id:uuid,recipient_user_id:uuid,plan_revision_id:uuid}).strict().parse(payload);const project=await projectAccess(db,actor,d.project_id,'write'),target=await partyActor(db,d.project_id,d.recipient_user_id);const plan=await one(db,'SELECT * FROM plan_revisions WHERE id=$1 AND project_id=$2',[d.plan_revision_id,d.project_id]);return {preview_for:{id:target.id,name:target.name,role:target.role},draft_snapshot:await decoratePresentation(db,d.project_id,target.id,await partySnapshot(db,project,plan,target.org_id)),visible:await readCommerce(db,target,d.project_id),notice:'按接收方当前权限预览；尚未发布的展示草稿不会替换执行方案。'};}
  if(action==='collaboration.link'){ops(actor);const d=z.object({request_id:uuid,expected_revision:revision,task_id:uuid.optional(),quote_revision_id:uuid.optional(),change_request_id:uuid.optional(),due_at:date.optional()}).strict().parse(payload);const r=await load(db,actor,'collaboration_requests',d.request_id);expectedRevision(r.revision,d.expected_revision);invariant(!['done','cancelled','rejected'].includes(r.status),'需求已结束。');for(const [table,id] of [['tasks',d.task_id],['quote_revisions',d.quote_revision_id],['change_requests',d.change_request_id]])if(id)await one(db,`SELECT id FROM ${table} WHERE id=$1 AND project_id=$2`,[id,r.project_id]);await db.query('UPDATE collaboration_requests SET task_ids=$2,quote_revision_ids=$3,change_request_ids=$4,due_at=COALESCE($5,due_at),revision=revision+1 WHERE id=$1',[r.id,[...new Set([...r.task_ids,...(d.task_id?[d.task_id]:[])])],[...new Set([...r.quote_revision_ids,...(d.quote_revision_id?[d.quote_revision_id]:[])])],[...new Set([...r.change_request_ids,...(d.change_request_id?[d.change_request_id]:[])])],d.due_at??null]);await audit(db,actor,action,r.id,{});return one(db,'SELECT * FROM collaboration_requests WHERE id=$1',[r.id]);}
  if(action==='collaboration.reject'){ops(actor);const d=z.object({request_id:uuid,expected_revision:revision,reason:text}).strict().parse(payload);const r=await load(db,actor,'collaboration_requests',d.request_id);expectedRevision(r.revision,d.expected_revision);invariant(!['done','cancelled','rejected'].includes(r.status),'此需求已结束。');await db.query("UPDATE collaboration_requests SET status='rejected',resolution=$2,revision=revision+1 WHERE id=$1",[r.id,d.reason]);await audit(db,actor,action,r.id,{});return {id:r.id,status:'rejected'};}
  if(action==='change.link'){ops(actor);const d=z.object({change_request_id:uuid,expected_revision:revision,proposed_plan_revision_id:uuid,quote_revision_id:uuid.optional(),required_release_ids:z.array(uuid).max(100).default([])}).strict().parse(payload);const c=await load(db,actor,'change_requests',d.change_request_id);expectedRevision(c.revision,d.expected_revision);invariant(['submitted','evaluating','approved'].includes(c.status),'此变更当前不能继续关联修订。');await one(db,'SELECT id FROM plan_revisions WHERE id=$1 AND project_id=$2',[d.proposed_plan_revision_id,c.project_id]);if(d.quote_revision_id)await one(db,'SELECT id FROM quote_revisions WHERE id=$1 AND project_id=$2',[d.quote_revision_id,c.project_id]);for(const id of d.required_release_ids)await one(db,'SELECT id FROM view_releases WHERE id=$1 AND project_id=$2',[id,c.project_id]);await db.query('UPDATE change_requests SET proposed_plan_revision_id=$2,quote_revision_id=$3,required_release_ids=$4,revision=revision+1 WHERE id=$1',[c.id,d.proposed_plan_revision_id,d.quote_revision_id??null,d.required_release_ids]);await db.query("UPDATE commerce_change_actions SET status='pending',target_id=NULL,revision=revision+1 WHERE change_request_id=$1 AND object_type IN ('plan','quote')",[c.id]);await audit(db,actor,action,c.id,{});return one(db,'SELECT * FROM change_requests WHERE id=$1',[c.id]);}
  if(action==='change.action.resolve'){ops(actor);const d=z.object({action_id:uuid,expected_revision:revision,target_id:uuid,resolution:text}).strict().parse(payload);const a=await load(db,actor,'commerce_change_actions',d.action_id);expectedRevision(a.revision,d.expected_revision);const c=await one(db,'SELECT * FROM change_requests WHERE id=$1',[a.change_request_id]);invariant(c.status==='approved','变更批准后才能落实关联修订。');await validateChangeAction(db,c,a,d.target_id);await db.query("UPDATE commerce_change_actions SET status='done',target_id=$2,resolution=$3,revision=revision+1 WHERE id=$1",[a.id,d.target_id,d.resolution]);await audit(db,actor,action,a.id,{});return one(db,'SELECT * FROM commerce_change_actions WHERE id=$1',[a.id]);}
  return undefined;
}
