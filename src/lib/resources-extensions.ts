import {ensureListContext,listQuery,listSourceIds} from './paging';
import { resourceProjectScope } from './resources-project-scope';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { audit } from './access';
import { Actor, CommandContext, CommandHandler, expectedRevision, invariant, Payload, requireRole, Sql } from './contracts';
import { assertSupplierPermission, supplierMemberships } from './resources-access';
import { effectiveResourceCategories,validateResourceAttributes } from './resources-schema';

const uuid=z.string().uuid(), text=z.string().trim().min(1).max(2000);
const importRow=z.object({external_key:z.string().trim().min(1).max(100),name:z.string().trim().min(1).max(500),category:z.string().trim().min(1).max(100),city:z.string().trim().min(1).max(500),address:z.string().max(500).default(''),description:z.string().max(5000).default(''),capacity:z.number().int().positive().nullable().default(null),attributes:z.record(z.string(),z.unknown()).default({})}).strict();
const editableFields=new Set(['name','city','address','description','capacity']);
const attributeField=(key:string)=>/^attributes\.[a-z][a-z0-9_]{0,63}$/i.test(key)&&!['sku_snapshot','previous_category','constructor','prototype','__proto__'].includes(key.slice(11));
async function catalogSupplier(db:Sql,actor:Actor,id?:string) {
  const chosen=id??(actor.role==='supplier'?actor.org_id:null)??(await supplierMemberships(db,actor))[0]?.supplier_id;
  invariant(chosen,'请选择供应商。');await assertSupplierPermission(db,actor,chosen,'catalog');return chosen as string;
}
async function resourceSnapshot(db:Sql,id:string,lock=false) {
  return (await db.query(`SELECT r.*,to_jsonb(d) AS draft,md5(to_jsonb(r)::text||to_jsonb(d)::text) AS fingerprint FROM resources r JOIN resource_revisions d ON d.id=r.draft_revision_id WHERE r.id=$1${lock?' FOR UPDATE OF r,d':''}`,[id])).rows[0];
}
function values(row:Payload) {const source=row.draft??row;return Object.fromEntries(['name','category','city','address','description','capacity','attributes'].map(key=>[key,source[key]]));}
function differences(before:Payload,incoming:Payload) {
  const changes:Payload[]=[];
  for(const key of editableFields)if(JSON.stringify(before[key])!==JSON.stringify(incoming[key]))changes.push({field:key,before:before[key],incoming:incoming[key]});
  for(const key of Object.keys(incoming.attributes??{})){const field=`attributes.${key}`;if(attributeField(field)&&JSON.stringify(before.attributes?.[key])!==JSON.stringify(incoming.attributes[key]))changes.push({field,before:before.attributes?.[key]??null,incoming:incoming.attributes[key]});}
  return changes;
}

export async function handleResourceExtensions(action:string,payload:Payload,ctx:CommandContext,dispatch:CommandHandler):Promise<any|undefined> {
  const {db,actor}=ctx;
  if(action==='supplier.member.assign'||action==='supplier.member.revoke') {
    const p=z.object({supplier_id:uuid,user_id:uuid,role:z.enum(['owner','editor','executor','finance']).optional(),expected_revision:z.number().int().optional()}).strict().parse(payload);
    await assertSupplierPermission(db,actor,p.supplier_id,'manage');await db.query("SELECT id FROM organizations WHERE id=$1 AND kind='supplier' FOR UPDATE",[p.supplier_id]);
    const old=(await db.query('SELECT * FROM supplier_members WHERE supplier_id=$1 AND user_id=$2 FOR UPDATE',[p.supplier_id,p.user_id])).rows[0];if(old)expectedRevision(old.revision,p.expected_revision);
    const revoke=action.endsWith('revoke');if(revoke)invariant(old?.status==='active','该岗位成员当前不在启用状态。');else {invariant(p.role,'请选择成员岗位。');invariant((await db.query("SELECT 1 FROM users WHERE id=$1 AND status='active' AND phone_verified_at IS NOT NULL",[p.user_id])).rows.length,'该账户不存在或尚未完成手机号验证。');}
    if(old?.role==='owner'&&old.status==='active'&&(revoke||p.role!=='owner'))invariant(Number((await db.query("SELECT count(*) AS n FROM supplier_members WHERE supplier_id=$1 AND role='owner' AND status='active'",[p.supplier_id])).rows[0].n)>1,'请先指定另一名负责人，再移除当前负责人权限。');
    const result=revoke?(await db.query("UPDATE supplier_members SET status='revoked',revision=revision+1,updated_at=now() WHERE supplier_id=$1 AND user_id=$2 RETURNING *",[p.supplier_id,p.user_id])).rows[0]:(await db.query("INSERT INTO supplier_members(supplier_id,user_id,role) VALUES($1,$2,$3) ON CONFLICT(supplier_id,user_id) DO UPDATE SET role=EXCLUDED.role,status='active',revision=supplier_members.revision+1,updated_at=now() RETURNING *",[p.supplier_id,p.user_id,p.role])).rows[0];
    await audit(db,actor,action,p.supplier_id,{user_id:p.user_id,role:result.role,status:result.status});return result;
  }
  if(action==='resource.import.preview') {
    const p=z.object({supplier_id:uuid.optional(),rows:z.array(z.record(z.string(),z.unknown())).min(1).max(100)}).strict().parse(payload);const supplierId=await catalogSupplier(db,actor,p.supplier_id);
    const definitions=await effectiveResourceCategories(db),categories=definitions.map(r=>r.code);const seen=new Set<string>();const rows=[];
    for(let i=0;i<p.rows.length;i++) {
      const parsed=importRow.safeParse(p.rows[i]);const errors=parsed.success?[]:parsed.error.issues.map(e=>`${e.path.join('.')}: ${e.message}`);const data=parsed.success?parsed.data:p.rows[i];const key=String(data.external_key??'');
      if(seen.has(key))errors.push('本批次资源编号重复');seen.add(key);if(!categories.includes(data.category))errors.push('资源类别未配置');else if(parsed.success){try{parsed.data.attributes=validateResourceAttributes(definitions.find(c=>c.code===data.category)!,parsed.data.attributes);}catch(error){errors.push(error instanceof Error?error.message:'分类字段格式不正确');}}
      const existing=(await db.query('SELECT id FROM resources WHERE supplier_id=$1 AND external_key=$2',[supplierId,key])).rows[0];let conflict=null;
      if(existing){const current=await resourceSnapshot(db,existing.id);conflict={resource_id:existing.id,expected_resource_revision:current.revision,merge_allowed:current.status==='unpublished'&&!current.published_revision_id&&['draft','changes_requested','rejected'].includes(current.draft.status)&&current.category===data.category,current:values(current),fields:parsed.success?differences(values(current),parsed.data):[]};}
      rows.push({row:i+1,data,errors,conflict});
    }
    return (await db.query('INSERT INTO resource_import_jobs(id,supplier_id,created_by,rows) VALUES($1,$2,$3,$4) RETURNING *',[randomUUID(),supplierId,actor.id,JSON.stringify(rows)])).rows[0];
  }
  if(action==='resource.import.commit') {
    const p=z.object({id:uuid,expected_revision:z.number().int(),selections:z.array(z.object({row:z.number().int().positive(),action:z.enum(['skip','create','merge']),fields:z.array(z.string().max(100)).max(60).default([]),expected_resource_revision:z.number().int().optional()}).strict()).max(100).default([])}).strict().parse(payload);
    const job=(await db.query('SELECT * FROM resource_import_jobs WHERE id=$1 FOR UPDATE',[p.id])).rows[0];invariant(job,'导入任务不存在。','NOT_FOUND',404);await assertSupplierPermission(db,actor,job.supplier_id,'catalog');if(job.status==='committed')return job;invariant(job.status==='preview','该导入任务已经执行过。');expectedRevision(job.revision,p.expected_revision);
    invariant(new Set(p.selections.map(s=>s.row)).size===p.selections.length,'同一行只能选择一种处理方式。');invariant(p.selections.every(s=>job.rows.some((r:Payload)=>r.row===s.row)),'选择包含不存在的导入行。');const results=[];
    for(const row of job.rows) {
      const choice=p.selections.find(s=>s.row===row.row);const mode=choice?.action??(row.conflict?'skip':'create');
      if(mode==='skip'||row.errors.length){results.push({row:row.row,status:'skipped',errors:row.errors,reason:row.errors.length?'资料未通过检查':'保留现有资料'});continue;}
      const data=importRow.parse(row.data);const duplicate=(await db.query('SELECT id FROM resources WHERE supplier_id=$1 AND external_key=$2 FOR UPDATE',[job.supplier_id,data.external_key])).rows[0];let before=null,resource;
      if(mode==='merge') {
        invariant(row.conflict?.merge_allowed&&duplicate?.id===row.conflict.resource_id,'这行不能直接合并，请重新预览或使用资源版本编辑。','IMPORT_CONFLICT',409);
        before=await resourceSnapshot(db,duplicate.id,true);expectedRevision(before.revision,choice?.expected_resource_revision);invariant(before.status==='unpublished'&&!before.published_revision_id&&['draft','changes_requested','rejected'].includes(before.draft.status),'已送审或发布的资源不能通过导入覆盖。','IMPORT_CONFLICT',409);
        const selected=choice?.fields??[];invariant(selected.length,'请选择需要采用导入值的字段。');const options=new Set((row.conflict.fields as Payload[]).map(f=>f.field));invariant(selected.every(f=>options.has(f)&&(editableFields.has(f)||attributeField(f))),'只能选择预览中列出的差异字段。');const next=values(before);next.attributes={...next.attributes};
        for(const field of selected)if(attributeField(field))next.attributes[field.slice(11)]=data.attributes[field.slice(11)];else next[field]=data[field as keyof typeof data];
        resource=await dispatch('resource.save',{id:before.id,expected_revision:before.revision,...next,media_ids:before.draft.media_ids},ctx);
      }else {
        invariant(!duplicate,'导入编号已被其他操作占用，请重新预览。','IMPORT_CONFLICT',409);const {external_key,...fields}=data;resource=await dispatch('resource.save',{supplier_id:job.supplier_id,...fields},ctx);await db.query('UPDATE resources SET external_key=$2 WHERE id=$1',[resource.id,external_key]);
      }
      const after=await resourceSnapshot(db,resource.id);
      await db.query('INSERT INTO resource_import_changes(id,job_id,row_number,resource_id,change_type,before_snapshot,after_revision,after_draft_revision_id,after_fingerprint) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',[randomUUID(),job.id,row.row,resource.id,before?'updated':'created',before?JSON.stringify(before):null,after.revision,after.draft_revision_id,after.fingerprint]);
      results.push({row:row.row,status:before?'draft_merged':'draft_created',resource_id:resource.id,fields:choice?.fields??[]});
    }
    const result=(await db.query("UPDATE resource_import_jobs SET status='committed',results=$2,revision=revision+1 WHERE id=$1 RETURNING *",[job.id,JSON.stringify(results)])).rows[0];await audit(db,actor,action,job.id,{changed:results.filter(r=>r.status!=='skipped').length});return result;
  }
  if(action==='resource.import.rollback') {
    const p=z.object({id:uuid,expected_revision:z.number().int()}).strict().parse(payload);const job=(await db.query('SELECT * FROM resource_import_jobs WHERE id=$1 FOR UPDATE',[p.id])).rows[0];invariant(job,'导入任务不存在。','NOT_FOUND',404);await assertSupplierPermission(db,actor,job.supplier_id,'catalog');if(job.status==='rolled_back')return job;expectedRevision(job.revision,p.expected_revision);invariant(['committed','rollback_partial'].includes(job.status),'请先提交导入。');
    const changes=(await db.query('SELECT * FROM resource_import_changes WHERE job_id=$1 ORDER BY row_number FOR UPDATE',[job.id])).rows;const results=[];
    for(const change of changes) {
      if(change.rolled_back){results.push({row:change.row_number,resource_id:change.resource_id,status:'rolled_back'});continue;}
      const current=await resourceSnapshot(db,change.resource_id,true);
      if(!current||current.status!=='unpublished'||current.published_revision_id||current.revision!==change.after_revision||current.draft_revision_id!==change.after_draft_revision_id||current.draft.status!=='draft'||current.fingerprint!==change.after_fingerprint) {results.push({row:change.row_number,resource_id:change.resource_id,status:'retained',reason:'该草稿在导入后已修改或推进，保留当前资料。'});continue;}
      if(change.change_type==='created')await db.query("UPDATE resources SET status='archived',revision=revision+1,updated_at=now() WHERE id=$1",[current.id]);
      else {
        const before=change.before_snapshot,draft=before.draft;
        await db.query('UPDATE resource_revisions SET name=$2,category=$3,city=$4,address=$5,description=$6,capacity=$7,attributes=$8,media_ids=$9,status=$10,confirmed_by=$11,confirmed_at=$12,evidence_valid_until=$13 WHERE id=$1',[current.draft_revision_id,draft.name,draft.category,draft.city,draft.address,draft.description,draft.capacity,JSON.stringify(draft.attributes),draft.media_ids,draft.status,draft.confirmed_by,draft.confirmed_at,draft.evidence_valid_until]);
        await db.query('UPDATE resources SET name=$2,category=$3,city=$4,address=$5,description=$6,capacity=$7,revision=revision+1,updated_at=now() WHERE id=$1',[current.id,before.name,before.category,before.city,before.address,before.description,before.capacity]);
      }
      await db.query('UPDATE resource_import_changes SET rolled_back=true WHERE id=$1',[change.id]);results.push({row:change.row_number,resource_id:change.resource_id,status:'rolled_back'});
    }
    const result=(await db.query('UPDATE resource_import_jobs SET status=$2,results=$3,revision=revision+1 WHERE id=$1 RETURNING *',[job.id,results.some(r=>r.status==='retained')?'rollback_partial':'rolled_back',JSON.stringify(results)])).rows[0];await audit(db,actor,action,job.id,{rolled_back:results.filter(r=>r.status==='rolled_back').length,retained:results.filter(r=>r.status==='retained').length});return result;
  }
  if(['supplier.help.assign','supplier.help.reply','supplier.help.close','supplier.help.reopen'].includes(action)) {
    const p=z.object({id:uuid,expected_revision:z.number().int(),owner_id:uuid.optional(),body:text.optional(),resolution:text.optional()}).strict().parse(payload);const row=(await db.query('SELECT * FROM supplier_help_requests WHERE id=$1 FOR UPDATE',[p.id])).rows[0];invariant(row,'帮填工单不存在。','NOT_FOUND',404);await assertSupplierPermission(db,actor,row.supplier_id,'catalog');expectedRevision(row.revision,p.expected_revision);let status=row.status,body='';
    if(action==='supplier.help.assign') {requireRole(actor,['ops']);invariant(row.status!=='closed','请先重开工单。');invariant(p.owner_id&&(await db.query("SELECT id FROM users WHERE id=$1 AND role='ops' AND status='active'",[p.owner_id])).rows.length,'请选择可用的运营负责人。');status='assigned';body='已指派帮填负责人。';await db.query('UPDATE supplier_help_requests SET owner_id=$2 WHERE id=$1',[row.id,p.owner_id]);}
    if(action==='supplier.help.reply') {invariant(row.status!=='closed','请先重开工单。');invariant(p.body,'请填写回复内容。');if(actor.role==='ops')invariant(!row.owner_id||row.owner_id===actor.id,'请由工单负责人回复，或先重新指派。','FORBIDDEN',403);body=p.body;status=actor.role==='ops'?'responded':'open';await db.query('UPDATE supplier_help_requests SET last_response=$2 WHERE id=$1',[row.id,body]);}
    if(action==='supplier.help.close') {invariant(row.status!=='closed','工单已经关闭。');invariant(p.resolution,'请填写处理结果。');if(actor.role==='ops')invariant(!row.owner_id||row.owner_id===actor.id,'请由工单负责人确认处理结果。','FORBIDDEN',403);body=p.resolution;status='closed';await db.query('UPDATE supplier_help_requests SET resolution=$2,closed_at=now() WHERE id=$1',[row.id,body]);}
    if(action==='supplier.help.reopen') {invariant(row.status==='closed','仅已关闭的工单可以重开。');invariant(p.body,'请说明仍需协助的事项。');body=p.body;status='open';await db.query('UPDATE supplier_help_requests SET closed_at=NULL WHERE id=$1',[row.id]);}
    await db.query('INSERT INTO supplier_help_events(id,request_id,actor_id,action,body) VALUES($1,$2,$3,$4,$5)',[randomUUID(),row.id,actor.id,action,body]);const result=(await db.query('UPDATE supplier_help_requests SET status=$2,revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *',[row.id,status])).rows[0];await audit(db,actor,action,row.id,{status});return result;
  }
  return undefined;
}

export async function readResourceExtensions(db:Sql,actor:Actor) {
 db=ensureListContext(db,actor);
  const memberships=await supplierMemberships(db,actor),ops=actor.role==='ops';const catalogIds=memberships.filter(m=>m.capabilities.includes('catalog')).map(m=>m.supplier_id);const managedIds=memberships.filter(m=>m.capabilities.includes('manage')).map(m=>m.supplier_id);
  const supplierMembers=(await listQuery(db,'supplierMembers',`SELECT m.supplier_id,m.user_id,m.role,m.status,m.revision,u.name FROM supplier_members m JOIN users u ON u.id=m.user_id WHERE $1::boolean OR m.supplier_id=ANY($2::uuid[]) ORDER BY m.supplier_id,u.name LIMIT 200`,[ops,managedIds])).rows;
  const supplierHelpEvents=(await listQuery(db,'supplierHelpEvents','SELECT e.* FROM supplier_help_events e JOIN supplier_help_requests h ON h.id=e.request_id WHERE $1::boolean OR h.supplier_id=ANY($2::uuid[]) ORDER BY e.created_at DESC LIMIT 300',[ops,catalogIds])).rows;
  const resourceMaintenanceTasks=(await listQuery(db,'resourceMaintenanceTasks',"SELECT * FROM resource_maintenance_tasks WHERE $1::boolean OR (supplier_id=ANY($2::uuid[]) AND (reason NOT LIKE 'price_%' OR supplier_id=ANY($3::uuid[]))) ORDER BY status,created_at DESC",[ops,memberships.map(m=>m.supplier_id),memberships.filter(m=>m.capabilities.includes('finance')).map(m=>m.supplier_id)])).rows.map(row=>{if(!ops)delete row.details.affected_project_ids;return row;});
  if(ops){const affected=[...new Set(resourceMaintenanceTasks.flatMap(row=>row.details.affected_project_ids??[]))];const allowed=affected.length?(await db.query(`SELECT p.id FROM projects p WHERE p.id=ANY($1::uuid[]) AND ${resourceProjectScope(actor,'p','$2')}`,[affected,actor.id])).rows.map(p=>p.id):[];for(const row of resourceMaintenanceTasks)if(row.details.affected_project_ids)row.details.affected_project_ids=row.details.affected_project_ids.filter((id:string)=>allowed.includes(id));}
  return {supplierMemberships:memberships,supplierMembers,supplierHelpEvents,resourceMaintenanceTasks};
}
