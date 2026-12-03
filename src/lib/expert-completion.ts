import {resourceProjectScope} from './resources-project-scope';
import {ensureListContext,listQuery,listSourceIds} from './paging';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { assetAccess,assertAssetAvailable,audit,projectAccess } from './access';
import { type Actor,type Sql,type Payload,type CommandContext,DomainError,invariant,requireRole,expectedRevision } from './contracts';
import { handleCommerce } from './commerce';

const uuid=z.string().uuid(),text=z.string().trim().min(5).max(12000),revision=z.number().int().positive();
const base={id:uuid,expected_revision:revision};
const formats=z.enum(['pdf','docx','pptx','xlsx','html','txt']);
type Row=Record<string,any>;
const safePurposes=new Set(['delivery','expert_deliverable','report','photo','resource']);
async function orderAccess(db:Sql,actor:Actor,id:string,lock=true):Promise<Row>{
 const o=(await db.query(`SELECT * FROM expert_orders WHERE id=$1${lock?' FOR UPDATE':''}`,[id])).rows[0];
 invariant(o,'专家服务不存在或不可访问。','NOT_FOUND',404);const project=await projectAccess(db,actor,o.project_id);
 invariant(actor.role==='ops'||(actor.role==='finance'&&actor.permissions.includes('project.finance'))||(actor.role==='client'&&o.customer_user_id===actor.id)||(actor.role==='expert'&&o.expert_id===actor.id&&project.member_role==='expert'),'专家服务不存在或不可访问。','NOT_FOUND',404);return o;
}
async function readOrder(db:Sql,id:string){return (await db.query('SELECT * FROM expert_orders WHERE id=$1',[id])).rows[0];}
async function scopeFor(db:Sql,o:Row,id:string){const s=(await db.query('SELECT * FROM expert_scope_versions WHERE id=$1 AND order_id=$2',[id,o.id])).rows[0];invariant(s,'服务范围版本不存在。');return s;}
async function safeAsset(db:Sql,actor:Actor,projectId:string,id:string){const a=await assetAccess(db,actor,id);invariant(a.project_id===projectId&&safePurposes.has(a.purpose)&&a.scan_status==='ready'&&a.rights_confirmed,'请选择本项目已检查并确认使用权的交付或资料文件。');return a;}
async function assignedExpert(db:Sql,actor:Actor,o:Row){invariant(actor.role==='expert'&&o.expert_id===actor.id,'仅当前获授权专家可以操作。','FORBIDDEN',403);await projectAccess(db,actor,o.project_id);}
async function deliveryAvailable(db:Sql,actor:Actor,o:Row,deliveryId:string){const files=(await db.query('SELECT asset_id FROM expert_delivery_files WHERE delivery_version_id=$1',[deliveryId])).rows;invariant(files.length,'交付版本没有可核验的附件。');for(const file of files)await expertAssetAccess(db,actor,o.id,file.asset_id);}
function customer(actor:Actor,o:Row){invariant(actor.role==='client'&&o.customer_user_id===actor.id,'仅服务需求方可以确认范围或验收交付。','FORBIDDEN',403);}
async function paymentSummary(db:Sql,o:Row,scope?:Row){
 if(!o.active_scope_id)return {policy:null,total_minor:null,verified_net_minor:0,conditions_met:false};
 const s=scope??await scopeFor(db,o,o.active_scope_id);
 const net=Number((await db.query("SELECT COALESCE(SUM(p.amount_minor-COALESCE((SELECT SUM(r.amount_minor) FROM refunds r WHERE r.payment_id=p.id AND r.status='succeeded'),0)),0) AS amount FROM payments p WHERE p.purpose='expert_order' AND p.related_id=$1 AND p.status='succeeded'",[o.id])).rows[0].amount);
 let credit=false;
 if(s.payment_policy==='credit'){const r=(await db.query('SELECT * FROM expert_payment_reviews WHERE scope_version_id=$1',[s.id])).rows[0];if(r){const a=(await db.query('SELECT * FROM media_assets WHERE id=$1',[r.evidence_ref])).rows[0];try{await assertAssetAvailable(db,a);credit=a.scan_status==='ready'&&a.rights_confirmed;}catch(e){if(!(e instanceof DomainError))throw e;}}}
 return {policy:s.payment_policy,total_minor:Number(s.total_minor),verified_net_minor:net,conditions_met:s.payment_policy==='free'?Number(s.total_minor)===0:s.payment_policy==='credit'?credit:net>=Number(s.total_minor)};
}
function safeOrder(o:Row){const {payment_conditions_met,...safe}=o;return safe;}

export async function handleExpertCompletion(action:string,payload:Payload,ctx:CommandContext):Promise<any|undefined>{
 if(!action.startsWith('expert.'))return undefined;
 const {db,actor}=ctx;
 if(action==='expert.create'){
  requireRole(actor,['ops','client']);const p=z.object({project_id:uuid,title:z.string().trim().min(2).max(120),brief:z.string().trim().min(10).max(12000),customer_user_id:uuid.optional()}).strict().parse(payload);const project=await projectAccess(db,actor,p.project_id,'write');
  const customerId=actor.role==='client'?actor.id:p.customer_user_id??project.created_by;
  const user=(await db.query("SELECT id FROM users WHERE id=$1 AND status='active' AND (role='client' OR EXISTS(SELECT 1 FROM project_members m WHERE m.project_id=$3 AND m.user_id=users.id AND m.role='client' AND m.status='active' AND (m.expires_at IS NULL OR m.expires_at>now()))) AND (id=$2 OR EXISTS(SELECT 1 FROM project_members m WHERE m.project_id=$3 AND m.user_id=users.id AND m.status='active' AND (m.expires_at IS NULL OR m.expires_at>now())))",[customerId,project.created_by,p.project_id])).rows[0];invariant(user,'需求确认人必须是本项目有效客户成员。');
  const id=randomUUID();await db.query('INSERT INTO expert_orders(id,project_id,created_by,customer_user_id,title,brief) VALUES($1,$2,$3,$4,$5,$6)',[id,p.project_id,actor.id,customerId,p.title,p.brief]);await audit(db,actor,action,id);return safeOrder(await readOrder(db,id));
 }
 if(action==='expert.scope'||action==='expert.scope.addon'){
  requireRole(actor,['ops']);const p=z.object({...base,expert_id:uuid,deliverables:text,formats:z.array(formats).min(1).max(6),due_at:z.string().datetime({offset:true}),revision_allowance:z.number().int().min(0).max(20),quoted_minor:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),acceptance_criteria:text,confidentiality_scope:text,extra_scope_rules:text,payment_policy:z.enum(['prepaid','credit','free']),payment_terms:text,authorized_asset_ids:z.array(uuid).max(100).default([])}).strict().parse(payload);
  const o=await orderAccess(db,actor,p.id);expectedRevision(o.revision,p.expected_revision);invariant(o.status!=='closed','已结项服务须新建需求。');const addon=action==='expert.scope.addon';
  invariant(addon?!!o.active_scope_id:!o.active_scope_id,'已有已接受范围请提交追加范围。');if(addon)invariant(p.expert_id===o.expert_id,'追加范围由当前专家承接；更换专家请另建服务工单并明确交接。');invariant(Date.parse(p.due_at)>Date.now(),'请与专家确认未来可兑现的交付期限。');
  const expert=(await db.query("SELECT u.id FROM users u JOIN project_members m ON m.user_id=u.id AND m.project_id=$2 WHERE u.id=$1 AND u.status='active' AND m.role='expert' AND m.status='active' AND (m.expires_at IS NULL OR m.expires_at>now())",[p.expert_id,o.project_id])).rows[0];invariant(expert,'请先为专家取得有效项目授权，不能自动恢复已撤销成员。');
  for(const id of p.authorized_asset_ids)await safeAsset(db,actor,o.project_id,id);
  const current=addon?await scopeFor(db,o,o.active_scope_id):null;const total=Number(current?.total_minor??0)+p.quoted_minor,limit=Number(current?.revision_limit??0)+p.revision_allowance;
  invariant(Number.isSafeInteger(total)&&limit<=100,'总金额或修改轮次超过支持范围。');invariant((p.payment_policy==='free')===(total===0),'零金额请选择免费约定，有偿服务必须明确预付或账期条款。');
  if(o.pending_scope_id)await db.query("UPDATE expert_scope_versions SET status='superseded',response_note='运营提交了更新版本' WHERE id=$1 AND status='proposed'",[o.pending_scope_id]);
  const version=Number((await db.query('SELECT COALESCE(MAX(version_no),0)+1 AS n FROM expert_scope_versions WHERE order_id=$1',[o.id])).rows[0].n),id=randomUUID();
  await db.query('INSERT INTO expert_scope_versions(id,order_id,project_id,version_no,kind,base_scope_id,expert_id,deliverables,formats,due_at,revision_allowance,revision_limit,quoted_minor,total_minor,acceptance_criteria,confidentiality_scope,extra_scope_rules,payment_policy,payment_terms,authorized_asset_ids,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)',[id,o.id,o.project_id,version,addon?'addon':'initial',current?.id??null,p.expert_id,p.deliverables,[...new Set(p.formats)],p.due_at,p.revision_allowance,limit,p.quoted_minor,total,p.acceptance_criteria,p.confidentiality_scope,p.extra_scope_rules,p.payment_policy,p.payment_terms,p.authorized_asset_ids,actor.id]);
  // Proposals preserve the existing accepted scope, including its assignee and working state.
  await db.query("UPDATE expert_orders SET pending_scope_id=$2,expert_id=CASE WHEN active_scope_id IS NULL THEN $3 ELSE expert_id END,status=CASE WHEN active_scope_id IS NULL THEN 'scoped' ELSE status END,revision=revision+1 WHERE id=$1",[o.id,id,p.expert_id]);await audit(db,actor,action,o.id,{scope_version_id:id});return safeOrder(await readOrder(db,o.id));
 }
 if(action==='expert.assignment.accept'){
  const p=z.object({...base,scope_version_id:uuid,note:text}).strict().parse(payload);const o=await orderAccess(db,actor,p.id);expectedRevision(o.revision,p.expected_revision);const s=await scopeFor(db,o,p.scope_version_id);
  invariant(actor.role==='expert'&&actor.id===s.expert_id&&[o.active_scope_id,o.pending_scope_id].includes(s.id)&&['proposed','accepted'].includes(s.status),'仅当前范围的获授权专家可以确认接单。','FORBIDDEN',403);
  invariant(Date.parse(s.due_at)>Date.now(),'当前交付期限已过，请先由运营修订范围与排期。');
  invariant(!(await db.query('SELECT 1 FROM expert_scope_assignments WHERE scope_version_id=$1',[s.id])).rows.length,'此范围已经确认接单。');await db.query('INSERT INTO expert_scope_assignments(scope_version_id,expert_id,note) VALUES($1,$2,$3)',[s.id,actor.id,p.note]);await db.query('UPDATE expert_orders SET expert_accepted_scope_id=CASE WHEN active_scope_id IS NULL OR active_scope_id=$2 THEN $2 ELSE expert_accepted_scope_id END,expert_accepted_at=CASE WHEN active_scope_id IS NULL OR active_scope_id=$2 THEN now() ELSE expert_accepted_at END,revision=revision+1 WHERE id=$1',[o.id,s.id]);await audit(db,actor,action,o.id,{scope_version_id:s.id,note:p.note});return safeOrder(await readOrder(db,o.id));
 }
 if(action==='expert.accept'||action==='expert.scope.reject'){
  const p=z.object({...base,scope_version_id:uuid,note:text}).strict().parse(payload);const o=await orderAccess(db,actor,p.id);customer(actor,o);expectedRevision(o.revision,p.expected_revision);const s=await scopeFor(db,o,p.scope_version_id);invariant(o.pending_scope_id===s.id&&s.status==='proposed','请选择最新待确认范围版本。');
  if(action==='expert.accept'){
   invariant(Date.parse(s.due_at)>Date.now(),'范围交付期限已过，请重新确认排期。');
   await db.query("UPDATE expert_scope_versions SET status='accepted',accepted_by=$2,accepted_at=now(),response_note=$3 WHERE id=$1",[s.id,actor.id,p.note]);
   await db.query("UPDATE expert_orders SET active_scope_id=$2,pending_scope_id=NULL,expert_id=$3,deliverables=$4,due_at=$5,revision_limit=$6,quoted_minor=$7,status='accepted',started_scope_id=NULL,expert_accepted_scope_id=(SELECT scope_version_id FROM expert_scope_assignments WHERE scope_version_id=$2),expert_accepted_at=(SELECT accepted_at FROM expert_scope_assignments WHERE scope_version_id=$2),revision=revision+1 WHERE id=$1",[o.id,s.id,s.expert_id,s.deliverables,s.due_at,s.revision_limit,s.total_minor]);
  }else{await db.query("UPDATE expert_scope_versions SET status='rejected',response_note=$2 WHERE id=$1",[s.id,p.note]);await db.query("UPDATE expert_orders SET pending_scope_id=NULL,status=CASE WHEN active_scope_id IS NULL THEN 'brief_pending' ELSE status END,revision=revision+1 WHERE id=$1",[o.id]);}
  await audit(db,actor,action,o.id,{scope_version_id:s.id});return safeOrder(await readOrder(db,o.id));
 }
 if(action==='expert.payment.review'){
  requireRole(actor,['finance']);invariant(actor.permissions.includes('project.finance'),'当前财务岗位无项目财务核验权限。','FORBIDDEN',403);const p=z.object({...base,scope_version_id:uuid,evidence_ref:uuid,note:text}).strict().parse(payload);const o=await orderAccess(db,actor,p.id);expectedRevision(o.revision,p.expected_revision);const s=await scopeFor(db,o,p.scope_version_id);invariant(s.id===o.active_scope_id&&s.status==='accepted'&&s.payment_policy==='credit','仅可核验已接受范围的账期约定。');invariant(s.created_by!==actor.id,'范围制定人不能复核自己的账期证据。','FORBIDDEN',403);
  const a=await assetAccess(db,actor,p.evidence_ref);invariant(a.project_id===o.project_id&&['finance','contract'].includes(a.purpose)&&a.scan_status==='ready'&&a.rights_confirmed,'请上传本项目已检查的实际账期协议凭据。');
  invariant(!(await db.query('SELECT id FROM expert_payment_reviews WHERE scope_version_id=$1',[s.id])).rows.length,'当前范围账期已复核，需新范围版本才能更换约定。');
  await db.query('INSERT INTO expert_payment_reviews(id,order_id,project_id,scope_version_id,evidence_ref,note,reviewed_by) VALUES($1,$2,$3,$4,$5,$6,$7)',[randomUUID(),o.id,o.project_id,s.id,a.id,p.note,actor.id]);await db.query('UPDATE expert_orders SET revision=revision+1 WHERE id=$1',[o.id]);await audit(db,actor,action,o.id,{scope_version_id:s.id});return safeOrder(await readOrder(db,o.id));
 }
 if(action==='expert.start'){
  requireRole(actor,['ops']);const p=z.object({...base,note:text}).strict().parse(payload);const o=await orderAccess(db,actor,p.id);expectedRevision(o.revision,p.expected_revision);invariant(o.status==='accepted'&&o.active_scope_id,'请先由客户接受范围与报价。');const s=await scopeFor(db,o,o.active_scope_id);
  invariant(o.expert_accepted_scope_id===s.id,'专家尚未明确确认当前范围与排期。');const currentExpert=(await db.query("SELECT u.id FROM users u JOIN project_members m ON m.user_id=u.id AND m.project_id=$2 WHERE u.id=$1 AND u.status='active' AND m.role='expert' AND m.status='active' AND (m.expires_at IS NULL OR m.expires_at>now())",[o.expert_id,o.project_id])).rows[0];invariant(currentExpert,'专家项目授权已失效，请重新分派。');invariant(Date.parse(s.due_at)>Date.now(),'约定交付期已过，须先重新确认范围排期。');
  invariant((await paymentSummary(db,o,s)).conditions_met,'当前范围尚未满足经核验的付款或账期条件。');await db.query("UPDATE expert_orders SET status='in_progress',started_scope_id=$2,revision=revision+1 WHERE id=$1",[o.id,s.id]);await audit(db,actor,action,o.id,{scope_version_id:s.id,note:p.note});return safeOrder(await readOrder(db,o.id));
 }
 if(action==='expert.deliver'){
  const p=z.object({...base,scope_version_id:uuid,asset_id:uuid.optional(),format:formats.optional(),files:z.array(z.object({asset_id:uuid,format:formats}).strict()).min(1).max(20).optional(),notes:text}).strict().parse(payload);const o=await orderAccess(db,actor,p.id);await assignedExpert(db,actor,o);expectedRevision(o.revision,p.expected_revision);
  invariant(['in_progress','revision'].includes(o.status)&&o.started_scope_id===o.active_scope_id&&p.scope_version_id===o.active_scope_id,'请完成当前范围开工确认，再提交本轮交付。');const s=await scopeFor(db,o,p.scope_version_id);invariant((await paymentSummary(db,o,s)).conditions_met,'付款条件发生变化，须重新核验后交付。');const files=p.files??(p.asset_id&&p.format?[{asset_id:p.asset_id,format:p.format}]:[]);invariant(files.length&&new Set(files.map(f=>f.asset_id)).size===files.length,'请提交本轮不重复的交付附件。');invariant(s.formats.every((f:string)=>files.some(file=>file.format===f)),'本轮交付必须包括范围约定的全部文件格式。');
  for(const file of files){invariant(s.formats.includes(file.format),'交付格式不在本轮约定范围内。');const a=await safeAsset(db,actor,o.project_id,file.asset_id);invariant(['delivery','expert_deliverable'].includes(a.purpose),'请选择专家交付文件。');invariant(a.original_name.toLowerCase().endsWith('.'+file.format),'文件扩展名与所选交付格式不一致。');}
  const id=randomUUID(),version=Number((await db.query('SELECT COALESCE(MAX(version_no),0)+1 AS n FROM expert_delivery_versions WHERE order_id=$1',[o.id])).rows[0].n);
  await db.query('INSERT INTO expert_delivery_versions(id,order_id,project_id,scope_version_id,version_no,asset_id,format,notes,submitted_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',[id,o.id,o.project_id,s.id,version,files[0].asset_id,files[0].format,p.notes,actor.id]);for(const file of files)await db.query('INSERT INTO expert_delivery_files(delivery_version_id,asset_id,format) VALUES($1,$2,$3)',[id,file.asset_id,file.format]);await db.query("UPDATE expert_orders SET latest_delivery_id=$2,delivery_asset_id=$3,status='client_review',revision=revision+1 WHERE id=$1",[o.id,id,files[0].asset_id]);await audit(db,actor,action,o.id,{delivery_version_id:id});return safeOrder(await readOrder(db,o.id));
 }
 if(action==='expert.review'){
  const p=z.object({...base,delivery_version_id:uuid,decision:z.enum(['accept','request_changes']),note:text,omissions:text.optional(),responsible_party:z.string().trim().min(2).max(100).optional()}).strict().parse(payload);const o=await orderAccess(db,actor,p.id);customer(actor,o);expectedRevision(o.revision,p.expected_revision);const d=(await db.query('SELECT * FROM expert_delivery_versions WHERE id=$1 AND order_id=$2',[p.delivery_version_id,o.id])).rows[0];invariant(o.status==='client_review'&&d&&o.latest_delivery_id===d.id&&d.scope_version_id===o.active_scope_id&&d.status==='delivered','只能审阅当前范围的最新交付版本。');
  await deliveryAvailable(db,actor,o,d.id);if(p.decision==='request_changes'){invariant(p.omissions&&p.responsible_party,'请记录遗漏事项与处理责任方。');invariant(o.revisions_used<o.revision_limit,'约定修改轮次已用完，须先明确并接受追加范围；不会自动收费。');}
  await db.query('UPDATE expert_delivery_versions SET status=$2,review_note=$3,omissions=$4,responsible_party=$5,reviewed_by=$6,reviewed_at=now() WHERE id=$1',[d.id,p.decision==='accept'?'accepted':'changes_requested',p.note,p.omissions??null,p.responsible_party??null,actor.id]);await db.query("UPDATE expert_orders SET status=$2,review_note=$3,revisions_used=revisions_used+$4,revision=revision+1 WHERE id=$1",[o.id,p.decision==='accept'?'accepted_delivery':'revision',p.note,p.decision==='request_changes'?1:0]);await audit(db,actor,action,o.id,{delivery_version_id:d.id,decision:p.decision});return safeOrder(await readOrder(db,o.id));
 }
 if(action==='expert.close'){
  requireRole(actor,['ops']);const p=z.object(base).strict().parse(payload);const o=await orderAccess(db,actor,p.id);expectedRevision(o.revision,p.expected_revision);invariant(o.status==='accepted_delivery'&&!o.pending_scope_id,'请先完成当前交付验收并处理待确认追加范围。');const d=(await db.query("SELECT * FROM expert_delivery_versions WHERE id=$1 AND order_id=$2 AND scope_version_id=$3 AND status='accepted'",[o.latest_delivery_id,o.id,o.active_scope_id])).rows[0];invariant(d,'当前范围尚无已验收交付版本。');await deliveryAvailable(db,actor,o,d.id);await db.query("UPDATE expert_orders SET status='closed',revision=revision+1 WHERE id=$1",[o.id]);await audit(db,actor,action,o.id);return safeOrder(await readOrder(db,o.id));
 }
 if(action==='expert.material.request'||action==='expert.fact_change'){
  const p=z.object({...base,kind:z.enum(['missing_material','client_confirmation']).optional(),title:z.string().trim().min(2).max(120),body:text}).strict().parse(payload);const o=await orderAccess(db,actor,p.id);await assignedExpert(db,actor,o);expectedRevision(o.revision,p.expected_revision);invariant(o.status!=='closed'&&o.expert_accepted_scope_id,'请先确认接单，结项后请新建服务需求。');
  let changeId:string|null=null;if(action==='expert.fact_change'){const c=await handleCommerce('change.create',{project_id:o.project_id,title:p.title,reason:p.body},{...ctx});changeId=c.id;}
  else invariant(p.kind,'请选择缺失资料或客户确认事项。');const id=randomUUID();await db.query('INSERT INTO expert_material_requests(id,order_id,project_id,kind,title,body,requested_by,related_change_request_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[id,o.id,o.project_id,changeId?'fact_change':p.kind,p.title,p.body,actor.id,changeId]);await db.query('UPDATE expert_orders SET revision=revision+1 WHERE id=$1',[o.id]);await audit(db,actor,action,id);return {id,related_change_request_id:changeId};
 }
 if(action==='expert.material.respond'||action==='expert.material.confirm'){
  const p=z.object({request_id:uuid,expected_revision:revision,response_text:text.optional(),asset_id:uuid.optional()}).strict().parse(payload);const r=(await db.query('SELECT * FROM expert_material_requests WHERE id=$1 FOR UPDATE',[p.request_id])).rows[0];invariant(r,'资料请求不存在。','NOT_FOUND',404);const o=await orderAccess(db,actor,r.order_id);expectedRevision(r.revision,p.expected_revision);invariant(o.status!=='closed','已结项的资料记录不再修改。');
  if(action==='expert.material.respond'){invariant(actor.role==='ops'||(actor.role==='client'&&o.customer_user_id===actor.id),'仅客户或项目运营可以补充资料。','FORBIDDEN',403);invariant(r.status==='requested'&&p.response_text,'请填写事实答复，已确认资料不可覆盖。');if(p.asset_id)await safeAsset(db,actor,o.project_id,p.asset_id);await db.query("UPDATE expert_material_requests SET status='responded',response_text=$2,asset_id=$3,responded_by=$4,responded_at=now(),revision=revision+1 WHERE id=$1",[r.id,p.response_text,p.asset_id??null,actor.id]);}
  else{await assignedExpert(db,actor,o);invariant(r.status==='responded','请等待需求方补充资料。');await db.query("UPDATE expert_material_requests SET status='confirmed',confirmed_by=$2,confirmed_at=now(),revision=revision+1 WHERE id=$1",[r.id,actor.id]);}
  await audit(db,actor,action,r.id);return (await db.query('SELECT * FROM expert_material_requests WHERE id=$1',[r.id])).rows[0];
 }
 return undefined;
}

/** Narrow grant for private expert files; original/raw variants retain the root route's owner checks. */
export async function expertAssetAccess(db:Sql,actor:Actor|null,orderId:string,assetId:string){
 invariant(actor,'文件不存在或不可访问。','NOT_FOUND',404);const o=await orderAccess(db,actor,orderId,false);invariant(actor.role!=='finance','财务岗位只读取付款审核证据。','FORBIDDEN',403);
 if(actor.role==='expert')invariant(o.expert_accepted_scope_id&&o.expert_id===actor.id,'尚未确认获授权专家服务。','FORBIDDEN',403);
 const linked=(await db.query('SELECT 1 FROM expert_delivery_files f JOIN expert_delivery_versions d ON d.id=f.delivery_version_id WHERE d.order_id=$1 AND f.asset_id=$2 UNION ALL SELECT 1 FROM expert_scope_versions WHERE order_id=$1 AND id=ANY($3::uuid[]) AND status IN (\'proposed\',\'accepted\') AND $2=ANY(authorized_asset_ids) UNION ALL SELECT 1 FROM expert_material_requests WHERE order_id=$1 AND asset_id=$2 AND status IN (\'responded\',\'confirmed\')',[o.id,assetId,[o.active_scope_id,o.pending_scope_id].filter(Boolean)])).rows.length>0||o.delivery_asset_id===assetId;
 invariant(linked,'文件未授权给此服务工单。','NOT_FOUND',404);const a=(await db.query('SELECT * FROM media_assets WHERE id=$1',[assetId])).rows[0];await assertAssetAvailable(db,a);invariant(a.project_id===o.project_id&&safePurposes.has(a.purpose)&&a.scan_status==='ready'&&a.rights_confirmed,'资料不可下载或授权已撤回。','NOT_FOUND',404);return a;
}
export async function readExpertCompletion(db:Sql,actor:Actor,projectId?:string){
 db=ensureListContext(db,actor);
 if(projectId)await projectAccess(db,actor,projectId);const finance=actor.role==='finance'&&actor.permissions.includes('project.finance');
 const rows=(await listQuery(db,'expertOrders',`SELECT o.* FROM expert_orders o JOIN projects pr ON pr.id=o.project_id WHERE ($1::uuid IS NULL OR o.project_id=$1) AND ${resourceProjectScope(actor,'pr','$3')} AND ($2::boolean OR pr.created_by=$3 OR EXISTS(SELECT 1 FROM project_members access_member WHERE access_member.project_id=pr.id AND access_member.user_id=$3 AND access_member.status='active' AND (access_member.expires_at IS NULL OR access_member.expires_at>now()))) AND ($2::boolean OR (o.customer_user_id=$3 AND $4::text='client') OR (o.expert_id=$3 AND $4::text='expert' AND EXISTS(SELECT 1 FROM project_members m WHERE m.project_id=o.project_id AND m.user_id=$3 AND m.role='expert' AND m.status='active' AND (m.expires_at IS NULL OR m.expires_at>now())))) ORDER BY o.created_at DESC`,[projectId??null,actor.role==='ops'||finance,actor.id,actor.role])).rows;const orders:Row[]=[];
 for(const o of rows){try{await orderAccess(db,actor,o.id,false);const summary=await paymentSummary(db,o),scope_snapshots=(await db.query('SELECT s.*,EXISTS(SELECT 1 FROM expert_scope_assignments a WHERE a.scope_version_id=s.id) AS expert_accepted FROM expert_scope_versions s WHERE s.order_id=$1 AND s.id=ANY($2::uuid[])',[o.id,[o.active_scope_id,o.pending_scope_id].filter(Boolean)])).rows;orders.push({...safeOrder(o),scope_snapshots,payment_summary:actor.role==='expert'?{policy:summary.policy,conditions_met:summary.conditions_met}:summary});}catch(e){if(!(e instanceof DomainError&&e.status===404))throw e;}}
 const ids=await listSourceIds(db,'expertOrders');if(!ids.length)return {expertOrders:[],expertScopes:[],expertAssignments:[],expertDeliveries:[],expertMaterialRequests:[],expertPaymentReviews:[]};
 const scopes=(await listQuery(db,'expertScopes','SELECT s.*,EXISTS(SELECT 1 FROM expert_scope_assignments a WHERE a.scope_version_id=s.id) AS expert_accepted FROM expert_scope_versions s WHERE order_id=ANY($1::uuid[]) ORDER BY version_no DESC',[ids])).rows;
 const deliveries=(await listQuery(db,'expertDeliveries','SELECT d.*,a.original_name FROM expert_delivery_versions d JOIN media_assets a ON a.id=d.asset_id WHERE d.order_id=ANY($1::uuid[]) ORDER BY d.version_no DESC',[ids])).rows;
 const files=(await db.query('SELECT f.*,a.original_name FROM expert_delivery_files f JOIN expert_delivery_versions d ON d.id=f.delivery_version_id JOIN media_assets a ON a.id=f.asset_id WHERE d.id=ANY($1::uuid[])',[deliveries.map(d=>d.id)])).rows;for(const d of deliveries)d.files=files.filter(f=>f.delivery_version_id===d.id);
 const materials=(await listQuery(db,'expertMaterialRequests','SELECT r.*,a.original_name FROM expert_material_requests r LEFT JOIN media_assets a ON a.id=r.asset_id WHERE r.order_id=ANY($1::uuid[]) ORDER BY r.created_at DESC',[ids])).rows;
 const reviews=actor.role==='expert'?[]:(await listQuery(db,'expertPaymentReviews','SELECT * FROM expert_payment_reviews WHERE order_id=ANY($1::uuid[]) ORDER BY created_at DESC',[ids])).rows;
 const assignments=(await listQuery(db,'expertAssignments','SELECT a.*,s.order_id FROM expert_scope_assignments a JOIN expert_scope_versions s ON s.id=a.scope_version_id WHERE s.order_id=ANY($1::uuid[])',[ids])).rows;
 return {expertOrders:orders,expertScopes:scopes,expertAssignments:assignments,expertDeliveries:deliveries,expertMaterialRequests:materials,expertPaymentReviews:reviews};
}
