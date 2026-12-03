import {createHmac,randomUUID} from 'node:crypto';
import {z} from 'zod';
import {audit,projectAccess} from './access';
import {appSecret} from './config';
import {assertSupplierPermission,supplierMemberships} from './resources-access';
import {effectiveResourceCategories} from './resources-schema';
import {handleCommerce} from './commerce';
import {type Actor,type Sql,type Payload,type CommandContext,DomainError,invariant,expectedRevision,requireRole} from './contracts';

const uuid=z.string().uuid(),text=z.string().trim().min(1).max(4000),codes=z.array(z.string().min(1).max(100)).max(40);
const date=z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(v=>!Number.isNaN(Date.parse(v)),'日期无效。');
const normalizeRegion=(s:string)=>s.trim().replace(/市$/,'');
export function supplierSourcingSmsTemplate(){return process.env.NOTIFICATION_SUPPLIER_SOURCING_APPROVED==='true'&&process.env.NOTIFICATION_SUPPLIER_SOURCING_TEMPLATE?.trim()?process.env.NOTIFICATION_SUPPLIER_SOURCING_TEMPLATE.trim():null;}
const safeVersion=(v:Payload)=>({id:v.id,demand_id:v.demand_id,version_no:v.version_no,title:v.title,scope:v.scope,industries:v.industries,resource_types:v.resource_types,region:v.region,start_date:v.start_date,end_date:v.end_date,quantity:v.quantity,unit:v.unit,due_at:v.due_at,public_budget_minor:v.public_budget_minor,change_note:v.change_note,published_at:v.published_at});
async function demandAccess(db:Sql,actor:Actor,id:string){requireRole(actor,['ops']);const row=(await db.query('SELECT * FROM supplier_demands WHERE id=$1 FOR UPDATE',[id])).rows[0];invariant(row,'需求不存在。','NOT_FOUND',404);await projectAccess(db,actor,row.project_id,'write');return row;}

async function cancelUnsent(db:Sql,recipientIds:string[],note:string){
 if(!recipientIds.length)return;
 await db.query("UPDATE notification_jobs j SET status='cancelled',last_error=$2,revision=revision+1 FROM outbox_events e WHERE e.id=j.event_id AND e.event_type='supplier.sourcing.invitation' AND e.object_id=ANY($1::text[]) AND j.status IN ('queued','sending','retry','manual_required') AND j.dispatched_at IS NULL",[recipientIds,note]);
 await db.query("UPDATE outbox_events SET status='cancelled',notification_prepared_at=COALESCE(notification_prepared_at,now()) WHERE event_type='supplier.sourcing.invitation' AND object_id=ANY($1::text[]) AND notification_prepared_at IS NULL",[recipientIds]);
}
export async function maintainSourcing(db:Sql){
 await db.query("UPDATE supplier_demands d SET status='expired',revision=revision+1,updated_at=now() FROM supplier_demand_versions v WHERE v.id=d.current_version_id AND d.status='published' AND v.due_at<=now()");
 const expired=(await db.query("UPDATE supplier_demand_recipients r SET status='expired',revision=r.revision+1 FROM supplier_demand_versions v,supplier_demands d WHERE v.id=r.version_id AND d.id=r.demand_id AND r.status IN ('invited','responded') AND (v.due_at<=now() OR d.status='expired') RETURNING r.id")).rows;
 await cancelUnsent(db,expired.map(r=>r.id),'需求已过期，未发送提醒已取消。');
}

/** Internal matching result never includes a raw phone or a customer field. */
async function candidates(db:Sql,version:Payload,onlyIds?:string[]){
 const rows=(await db.query(`SELECT a.*,o.name,pr.recipient_id,pr.receive_demands,pr.sms_enabled,pr.categories AS preferred_categories,
  u.phone_lookup_hash,u.phone_verified_at,u.phone_cipher IS NOT NULL AS has_verified_phone,u.status AS user_status,
  EXISTS(SELECT 1 FROM supplier_members m WHERE m.supplier_id=a.supplier_id AND m.user_id=pr.recipient_id AND m.status='active' AND m.role IN ('owner','editor')) AS recipient_active,
  EXISTS(SELECT 1 FROM supplier_members m WHERE m.supplier_id=a.supplier_id AND m.status='active' AND m.role IN ('owner','editor')) AS has_member,
  EXISTS(SELECT 1 FROM supplier_business_contacts c WHERE c.supplier_id=a.supplier_id) AS contact_present,
  ARRAY(SELECT DISTINCT category FROM resources r WHERE r.supplier_id=a.supplier_id AND r.status<>'archived') AS resource_categories
  FROM supplier_applications a JOIN organizations o ON o.id=a.supplier_id LEFT JOIN supplier_sourcing_preferences pr ON pr.supplier_id=a.supplier_id
  LEFT JOIN users u ON u.id=pr.recipient_id WHERE ($1::uuid[] IS NULL OR a.supplier_id=ANY($1::uuid[])) ORDER BY a.updated_at DESC,a.supplier_id LIMIT 501`,[onlyIds??null])).rows;
 return {truncated:rows.length>500,rows:rows.slice(0,500).map((r):Payload=>{
  const reasons:string[]=[],excluded:string[]=[];
  if(r.cooperation_status!=='active')excluded.push('合作已暂停');
  if(r.registration_status!=='registered'&&r.review_state!=='approved')excluded.push('基础登记尚未完成');
  if(r.receive_demands===false)excluded.push('已关闭需求接收');
  const industry=version.industries.some((c:string)=>r.business_categories.includes(c));
  const resource=version.resource_types.some((c:string)=>r.resource_categories.includes(c)||r.business_categories.includes(c));
  if(!industry&&!resource)excluded.push('行业和服务类型不匹配');else reasons.push(...(industry?['服务行业匹配']:[]),...(resource?['资源或能力类型匹配']:[]));
  const wanted=[...version.industries,...version.resource_types];
  if(r.preferred_categories?.length&&!r.preferred_categories.some((c:string)=>wanted.includes(c)))excluded.push('不在订阅的需求类型内');
  if(!r.service_regions.length)reasons.push('地区待确认');
  else if(!version.region)reasons.push('需求地区待确认');
  else if(r.service_regions.some((region:string)=>normalizeRegion(region)===normalizeRegion(version.region)))reasons.push('服务地区匹配');
  else excluded.push('服务地区不匹配');
  const sms=!!(r.sms_enabled&&r.recipient_active&&r.user_status==='active'&&r.phone_verified_at&&r.has_verified_phone&&r.phone_lookup_hash);
  const delivery=sms?(supplierSourcingSmsTemplate()?'已订阅，发送前检查渠道':'短信模板未验收，站内/人工跟进'):r.has_member?'站内可查看；未启用有效短信接收':'尚未认领，待人工联系';
  return {...r,eligible:!excluded.length,reasons,excluded,sms_eligible:sms,delivery};
 })};
}
function candidateProjection(r:Payload){return {supplier_id:r.supplier_id,name:r.display_name||r.name,review_state:r.review_state,registration_status:r.registration_status,cooperation_status:r.cooperation_status,service_regions:r.service_regions,business_categories:r.business_categories,eligible:r.eligible,reasons:r.reasons,excluded:r.excluded,delivery:r.delivery,contact_present:r.contact_present};}

export async function sourcingNotificationRecipients(db:Sql,objectId:string):Promise<string[]>{
 const rows=(await db.query(`SELECT r.recipient_id FROM supplier_demand_recipients r JOIN supplier_demands d ON d.id=r.demand_id JOIN supplier_demand_versions v ON v.id=r.version_id
 JOIN supplier_sourcing_preferences p ON p.supplier_id=r.supplier_id AND p.recipient_id=r.recipient_id JOIN supplier_members m ON m.supplier_id=r.supplier_id AND m.user_id=r.recipient_id
 JOIN supplier_applications a ON a.supplier_id=r.supplier_id
 WHERE r.id::text=$1 AND r.status IN ('invited','responded') AND d.status='published' AND d.current_version_id=r.version_id AND v.due_at>now()
 AND p.receive_demands AND p.sms_enabled AND m.status='active' AND m.role IN ('owner','editor') AND a.cooperation_status='active' AND (a.registration_status='registered' OR a.review_state='approved')
 AND (cardinality(p.categories)=0 OR p.categories && (v.industries||v.resource_types))`,[objectId])).rows;
 return rows.map(r=>r.recipient_id);
}

export async function handleSourcing(action:string,payload:Payload,ctx:CommandContext):Promise<any|undefined>{
 if(!action.startsWith('sourcing.')&&action!=='supplier.sourcing.preference.save')return undefined;
 const {db,actor}=ctx;
 if(action==='supplier.sourcing.preference.save'){
  const p=z.object({supplier_id:uuid,expected_revision:z.number().int().min(0),receive_demands:z.boolean(),sms_enabled:z.boolean(),categories:codes.default([])}).strict().parse(payload);
  invariant(actor.role!=='ops','短信订阅须由接收人本人选择，工作人员不能代为同意。','FORBIDDEN',403);await assertSupplierPermission(db,actor,p.supplier_id,'manage');
  const available=await effectiveResourceCategories(db);invariant(p.categories.every(code=>available.some(c=>c.code===code)),'订阅类型已停用，请重新选择。');
  await db.query('SELECT id FROM organizations WHERE id=$1 FOR UPDATE',[p.supplier_id]);const old=(await db.query('SELECT * FROM supplier_sourcing_preferences WHERE supplier_id=$1',[p.supplier_id])).rows[0];expectedRevision(old?.revision??0,p.expected_revision);
  if(p.sms_enabled)invariant(p.receive_demands&&(await db.query("SELECT 1 FROM users WHERE id=$1 AND phone_verified_at IS NOT NULL AND phone_cipher IS NOT NULL AND status='active'",[actor.id])).rows.length,'请先完成本人登录手机号验证，再选择接收需求短信。');
  const row=(await db.query(`INSERT INTO supplier_sourcing_preferences(supplier_id,recipient_id,receive_demands,sms_enabled,categories) VALUES($1,$2,$3,$4,$5)
   ON CONFLICT(supplier_id) DO UPDATE SET recipient_id=EXCLUDED.recipient_id,receive_demands=EXCLUDED.receive_demands,sms_enabled=EXCLUDED.sms_enabled,categories=EXCLUDED.categories,revision=supplier_sourcing_preferences.revision+1,updated_at=now() RETURNING supplier_id,receive_demands,sms_enabled,categories,revision`,[p.supplier_id,actor.id,p.receive_demands,p.sms_enabled,p.categories])).rows[0];
  const invitations=(await db.query('SELECT id FROM supplier_demand_recipients WHERE supplier_id=$1',[p.supplier_id])).rows;
  if(!p.receive_demands||!p.sms_enabled||old?.recipient_id!==actor.id)await cancelUnsent(db,invitations.map(r=>r.id),'接收偏好或指定接收人已变化。');
  await audit(db,actor,action,p.supplier_id,{receive_demands:p.receive_demands,sms_enabled:p.sms_enabled,purpose:'supplier_sourcing',policy_version:'supplier-sourcing-v1'});return row;
 }
 if(action==='sourcing.save'){
  requireRole(actor,['ops']);const p=z.object({id:uuid.optional(),expected_revision:z.number().int().optional(),project_id:uuid,title:z.string().trim().min(1).max(200),scope:text,industries:codes.default([]),resource_types:codes.default([]),region:z.string().trim().max(200).optional(),start_date:date.nullish(),end_date:date.nullish(),quantity:z.number().positive().max(1e10).optional(),unit:z.string().trim().min(1).max(100).default('人'),due_at:z.string().datetime(),public_budget_minor:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable().default(null),change_note:z.string().trim().max(2000).default('')}).strict().parse(payload);
  const project=await projectAccess(db,actor,p.project_id,'write');invariant(!['closed','cancelled'].includes(project.stage),'已关闭或取消的项目不能发布新采购需求。');invariant(Date.parse(p.due_at)>Date.now(),'答复截止时间须晚于当前时间。');
  const available=await effectiveResourceCategories(db),selected=[...p.industries,...p.resource_types];invariant(selected.length&&selected.every(code=>available.some(c=>c.code===code)),'请至少选择一个有效行业或资源类型。');
  const prior=p.id?await demandAccess(db,actor,p.id):null;if(prior){expectedRevision(prior.revision,p.expected_revision);invariant(prior.project_id===p.project_id,'需求不能移到另一个项目。');invariant(!['closed','expired'].includes(prior.status),'需求已结束，请新建一项需求。');invariant(p.change_note,'修改需求请说明变更，接收人将看到新版本说明。');}
  const id=prior?.id??randomUUID();if(!prior)await db.query('INSERT INTO supplier_demands(id,project_id,created_by) VALUES($1,$2,$3)',[id,p.project_id,actor.id]);
  if(prior){const superseded=(await db.query("UPDATE supplier_demand_recipients SET status='superseded',revision=revision+1 WHERE demand_id=$1 AND status IN ('invited','responded') RETURNING id",[id])).rows;await cancelUnsent(db,superseded.map(r=>r.id),'需求已有新版本，旧版未发送提醒已取消。');}
  const versionId=randomUUID(),number=Number((await db.query('SELECT COALESCE(MAX(version_no),0)+1 AS n FROM supplier_demand_versions WHERE demand_id=$1',[id])).rows[0].n);
  const start=p.start_date===undefined?project.start_date:p.start_date,end=p.end_date===undefined?project.end_date:p.end_date;
  invariant(!start||!end||new Date(end)>=new Date(start),'结束日期不能早于开始日期。');
  await db.query(`INSERT INTO supplier_demand_versions(id,demand_id,version_no,title,scope,industries,resource_types,region,start_date,end_date,quantity,unit,due_at,public_budget_minor,change_note,project_revision,created_by)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,[versionId,id,number,p.title,p.scope,[...new Set(p.industries)],[...new Set(p.resource_types)],p.region??String(project.requirements?.city??''),start??null,end??null,p.quantity??project.target_headcount,p.unit,p.due_at,p.public_budget_minor,p.change_note,project.revision,actor.id]);
  const saved=(await db.query("UPDATE supplier_demands SET current_version_id=$2,status='draft',revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *",[id,versionId])).rows[0];await audit(db,actor,action,id,{version_id:versionId,version_no:number});return saved;
 }
 if(action==='sourcing.preview'){
  const p=z.object({id:uuid,expected_revision:z.number().int()}).strict().parse(payload),d=await demandAccess(db,actor,p.id);expectedRevision(d.revision,p.expected_revision);invariant(d.status==='draft','仅草稿可预览发布名单。');
  const v=(await db.query('SELECT * FROM supplier_demand_versions WHERE id=$1',[d.current_version_id])).rows[0];invariant(Date.parse(v.due_at)>Date.now(),'需求已过截止时间，请修改后再预览。');const found=await candidates(db,v),id=randomUUID();
  await db.query('INSERT INTO supplier_demand_previews(id,demand_id,version_id,demand_revision,candidate_ids,created_by) VALUES($1,$2,$3,$4,$5,$6)',[id,d.id,v.id,d.revision,found.rows.filter(r=>r.eligible).map(r=>r.supplier_id),actor.id]);
  return {preview_id:id,demand_id:d.id,version_id:v.id,revision:d.revision,version:safeVersion(v),candidates:found.rows.map(candidateProjection),truncated:found.truncated,limit:500,expires_at:new Date(Date.now()+15*60000).toISOString()};
 }
 if(action==='sourcing.publish'){
  const p=z.object({id:uuid,expected_revision:z.number().int(),preview_id:uuid,supplier_ids:z.array(uuid).min(1).max(100)}).strict().parse(payload),d=await demandAccess(db,actor,p.id);expectedRevision(d.revision,p.expected_revision);invariant(d.status==='draft','需求已发布或已结束。');
  const preview=(await db.query('SELECT * FROM supplier_demand_previews WHERE id=$1 FOR UPDATE',[p.preview_id])).rows[0];invariant(preview&&preview.demand_id===d.id&&preview.version_id===d.current_version_id&&preview.demand_revision===d.revision&&preview.created_by===actor.id&&!preview.used_at&&new Date(preview.expires_at)>new Date(),'名单预览已失效，请重新预览后发送。','PREVIEW_EXPIRED',409);
  const ids=[...new Set(p.supplier_ids)];invariant(ids.every(id=>preview.candidate_ids.includes(id)),'名单中包含未预览或不符合条件的供应商。');
  const v=(await db.query('SELECT * FROM supplier_demand_versions WHERE id=$1',[d.current_version_id])).rows[0];invariant(new Date(v.due_at)>new Date(),'答复截止时间已过。');
  const matched=await candidates(db,v,ids);invariant(matched.rows.length===ids.length&&matched.rows.every(r=>r.eligible),'候选供应商状态已变化，请重新预览。','CANDIDATES_CHANGED',409);
  let sms=0;const phoneKeys=new Set<string>();
  for(const s of matched.rows){const recipientId=randomUUID();const deliveryKey=s.sms_eligible?createHmac('sha256',appSecret()).update('supplier-demand|'+v.id+'|sms|'+s.phone_lookup_hash).digest('hex'):null;const duplicate=!!deliveryKey&&phoneKeys.has(deliveryKey);if(deliveryKey)phoneKeys.add(deliveryKey);
   await db.query('INSERT INTO supplier_demand_recipients(id,demand_id,version_id,supplier_id,recipient_id,notification_note) VALUES($1,$2,$3,$4,$5,$6)',[recipientId,d.id,v.id,s.supplier_id,s.recipient_active?s.recipient_id:null,duplicate?'同号提醒已合并；本方需求仍可在站内查看':s.delivery]);
   if(s.sms_eligible&&!duplicate){const eventId=randomUUID();await db.query("INSERT INTO outbox_events(id,event_type,object_id,payload,status,notification_prepared_at) VALUES($1,'supplier.sourcing.invitation',$2,'{}','queued',now())",[eventId,recipientId]);await db.query("INSERT INTO notification_jobs(id,event_id,recipient_id,channel,sourcing_delivery_key) VALUES($1,$2,$3,'sms',$4) ON CONFLICT(sourcing_delivery_key) WHERE sourcing_delivery_key IS NOT NULL DO NOTHING",[randomUUID(),eventId,s.recipient_id,deliveryKey]);sms++;}
  }
  await db.query('UPDATE supplier_demand_versions SET published_at=now() WHERE id=$1',[v.id]);await db.query('UPDATE supplier_demand_previews SET used_at=now() WHERE id=$1',[preview.id]);
  const result=(await db.query("UPDATE supplier_demands SET status='published',revision=revision+1,updated_at=now() WHERE id=$1 RETURNING id,status,revision",[d.id])).rows[0];await audit(db,actor,action,d.id,{version_id:v.id,supplier_count:ids.length,sms_queued:sms});return {...result,supplier_count:ids.length,sms_queued:sms,notice:'需求已发布。排队不代表短信已受理或送达；未配置渠道将转人工跟进。'};
 }
 if(action==='sourcing.close'||action==='sourcing.recipient.revoke'){
  const p=z.object({id:uuid,expected_revision:z.number().int(),recipient_id:uuid.optional(),reason:text}).strict().parse(payload),d=await demandAccess(db,actor,p.id);expectedRevision(d.revision,p.expected_revision);
  if(action==='sourcing.recipient.revoke')invariant(p.recipient_id,'请选择要撤销的接收方。');
  const rows=(await db.query("UPDATE supplier_demand_recipients SET status='revoked',revision=revision+1 WHERE demand_id=$1 AND ($2::uuid IS NULL OR id=$2) AND status IN ('invited','responded') RETURNING id",[d.id,action==='sourcing.close'?null:p.recipient_id])).rows;await cancelUnsent(db,rows.map(r=>r.id),p.reason);
  const saved=(await db.query('UPDATE supplier_demands SET status=CASE WHEN $2 THEN \'closed\' ELSE status END,revision=revision+1,updated_at=now() WHERE id=$1 RETURNING id,status,revision',[d.id,action==='sourcing.close'])).rows[0];await audit(db,actor,action,d.id,{reason:p.reason,recipient_id:p.recipient_id});return saved;
 }
 if(action==='sourcing.respond'){
  const p=z.object({recipient_id:uuid,expected_revision:z.number().int(),response:z.enum(['interested','unavailable','needs_info','quoted']),note:text,quoted_minor:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),valid_until:z.string().datetime().optional()}).strict().parse(payload);
  invariant(actor.role!=='ops','意向答复须由该供应商岗位本人提交。','FORBIDDEN',403);
  const r=(await db.query('SELECT r.*,d.status AS demand_status,d.current_version_id,v.due_at FROM supplier_demand_recipients r JOIN supplier_demands d ON d.id=r.demand_id JOIN supplier_demand_versions v ON v.id=r.version_id WHERE r.id=$1 FOR UPDATE OF r,d',[p.recipient_id])).rows[0];invariant(r,'邀请不存在。','NOT_FOUND',404);await assertSupplierPermission(db,actor,r.supplier_id,'catalog');expectedRevision(r.revision,p.expected_revision);
  invariant(r.demand_status==='published'&&r.current_version_id===r.version_id&&['invited','responded'].includes(r.status)&&new Date(r.due_at)>new Date(),'需求已撤销、结束或有新版本，请查看最新邀请。');
  if(p.response==='quoted')invariant(p.quoted_minor!==undefined&&p.valid_until&&Date.parse(p.valid_until)>Date.now(),'参考报价需要金额和未来有效期。');
  const result=(await db.query("UPDATE supplier_demand_recipients SET status='responded',response=$2,response_note=$3,quoted_minor=$4,valid_until=$5,responded_by=$6,responded_at=now(),revision=revision+1 WHERE id=$1 RETURNING id,status,response,revision",[r.id,p.response,p.note,p.response==='quoted'?p.quoted_minor:null,p.response==='quoted'?p.valid_until:null,actor.id])).rows[0];
  await db.query('INSERT INTO supplier_demand_responses(id,recipient_id,response,note,quoted_minor,valid_until,created_by) VALUES($1,$2,$3,$4,$5,$6,$7)',[randomUUID(),r.id,p.response,p.note,p.response==='quoted'?p.quoted_minor:null,p.response==='quoted'?p.valid_until:null,actor.id]);await audit(db,actor,action,r.id,{response:p.response,version_id:r.version_id});return result;
 }
 if(action==='sourcing.convert'){
  const p=z.object({id:uuid,expected_revision:z.number().int(),recipient_id:uuid,recipient_revision:z.number().int()}).strict().parse(payload),d=await demandAccess(db,actor,p.id);expectedRevision(d.revision,p.expected_revision);
  const r=(await db.query('SELECT * FROM supplier_demand_recipients WHERE id=$1 AND demand_id=$2 FOR UPDATE',[p.recipient_id,d.id])).rows[0];invariant(r,'接收方不存在。');if(r.supplier_request_id)return {supplier_request_id:r.supplier_request_id};expectedRevision(r.revision,p.recipient_revision);
  const v=(await db.query('SELECT * FROM supplier_demand_versions WHERE id=$1',[r.version_id])).rows[0];invariant(d.status==='published'&&d.current_version_id===r.version_id&&r.status==='responded'&&['quoted','interested'].includes(r.response)&&new Date(v.due_at)>new Date(),'请选择当前有效版本中有承接意向的答复。');
  const request=await handleCommerce('supplier_request.create',{project_id:d.project_id,supplier_org_id:r.supplier_id,title:v.title,scope:v.scope,quantity:v.quantity,unit:v.unit,due_at:new Date(v.due_at).toISOString()},ctx);
  await db.query('UPDATE supplier_demand_recipients SET supplier_request_id=$2,revision=revision+1 WHERE id=$1',[r.id,request.id]);await audit(db,actor,action,d.id,{recipient_id:r.id,supplier_request_id:request.id});return {supplier_request_id:request.id,notice:'已转为项目询价，请供应商正式确认报价。采购仍需资格核验与客户合同等前置条件。'};
 }
}

export async function readSourcing(db:Sql,actor:Actor,projectId?:string,options:{offset?:number;demand_id?:string;recipient_offset?:number}={}){
 const page=z.object({offset:z.number().int().min(0).max(1000000).default(0),demand_id:uuid.optional(),recipient_offset:z.number().int().min(0).max(1000000).default(0)}).strict().parse(options);
 const ops=actor.role==='ops',members=(await supplierMemberships(db,actor)).filter(m=>m.capabilities.includes('catalog')),ids=members.map(m=>m.supplier_id);
 invariant(ops||ids.length,'没有供应商需求查看权限。','FORBIDDEN',403);if(projectId){uuid.parse(projectId);if(ops)await projectAccess(db,actor,projectId);}
 const preferences=(await db.query('SELECT supplier_id,recipient_id,receive_demands,sms_enabled,categories,revision FROM supplier_sourcing_preferences WHERE supplier_id=ANY($1::uuid[])',[ids])).rows;
 if(ops){
  const all=(await db.query(`SELECT d.*,v.title,to_jsonb(v) AS version FROM supplier_demands d JOIN supplier_demand_versions v ON v.id=d.current_version_id
   JOIN projects p ON p.id=d.project_id WHERE ($1::uuid IS NULL OR d.project_id=$1) AND (p.visibility<>'restricted' OR p.created_by=$2 OR p.owner_id=$2 OR $3::boolean OR EXISTS(SELECT 1 FROM project_members m WHERE m.project_id=p.id AND m.user_id=$2 AND m.status='active' AND (m.expires_at IS NULL OR m.expires_at>now()))) ORDER BY d.updated_at DESC,d.id LIMIT 21 OFFSET $4`,[projectId??null,actor.id,actor.permissions.includes('project.restricted.read'),page.offset])).rows;
  const demands=all.slice(0,20);let selected=page.demand_id?demands.find(d=>d.id===page.demand_id):demands[0];
  if(page.demand_id&&!selected){selected=(await db.query('SELECT d.*,v.title,to_jsonb(v) AS version FROM supplier_demands d JOIN supplier_demand_versions v ON v.id=d.current_version_id WHERE d.id=$1',[page.demand_id])).rows[0];invariant(selected&&(!projectId||selected.project_id===projectId),'需求不存在或不属于此项目。','NOT_FOUND',404);await projectAccess(db,actor,selected.project_id);}
  const recipients=selected?(await db.query(`SELECT r.*,o.name AS supplier_name,v.version_no,to_jsonb(v) AS version,
   COALESCE((SELECT jsonb_agg(jsonb_build_object('status',j.status,'channel',j.channel,'last_error',j.last_error,'delivered_at',j.delivered_at)) FROM outbox_events e JOIN notification_jobs j ON j.event_id=e.id WHERE e.event_type='supplier.sourcing.invitation' AND e.object_id=r.id::text),'[]') AS notifications
   FROM supplier_demand_recipients r JOIN organizations o ON o.id=r.supplier_id JOIN supplier_demand_versions v ON v.id=r.version_id WHERE r.demand_id=$1 ORDER BY r.created_at DESC,r.id LIMIT 51 OFFSET $2`,[selected.id,page.recipient_offset])).rows:[];
  return {demands,selected_demand:selected??null,recipients:recipients.slice(0,50),preferences,demand_pagination:{offset:page.offset,limit:20,has_more:all.length>20},recipient_pagination:{offset:page.recipient_offset,limit:50,has_more:recipients.length>50},sms_template_approved:!!supplierSourcingSmsTemplate()};
 }
 const offset=options.recipient_offset??page.offset;
 const rows=(await db.query(`SELECT r.id,r.demand_id,r.version_id,r.supplier_id,r.status,r.response,r.response_note,r.quoted_minor,r.valid_until,r.responded_at,r.revision,r.created_at,r.supplier_request_id,r.notification_note,
  d.status AS demand_status,d.current_version_id,to_jsonb(v) AS version FROM supplier_demand_recipients r JOIN supplier_demands d ON d.id=r.demand_id JOIN supplier_demand_versions v ON v.id=r.version_id
  WHERE r.supplier_id=ANY($1::uuid[]) AND ($2::uuid IS NULL OR d.project_id=$2) AND ($3::uuid IS NULL OR r.demand_id=$3) ORDER BY r.created_at DESC,r.id LIMIT 51 OFFSET $4`,[ids,projectId??null,page.demand_id??null,offset])).rows;
 return {demands:[],selected_demand:null,recipients:rows.slice(0,50).map((r):Payload=>({...r,version:safeVersion(r.version)})),preferences,recipient_pagination:{offset,limit:50,has_more:rows.length>50},sms_template_approved:!!supplierSourcingSmsTemplate()};
}
