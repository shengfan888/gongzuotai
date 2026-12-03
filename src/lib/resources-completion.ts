import {ensureListContext,listQuery,listSourceIds} from './paging';
import { resourceProjectScope } from './resources-project-scope';
import { createHash,randomBytes,randomUUID } from 'node:crypto';
import { z } from 'zod';
import { audit } from './access';
import { Actor,CommandContext,CommandHandler,expectedRevision,invariant,Payload,requireRole,Sql } from './contracts';
import { assertSupplierPermission,supplierMemberships } from './resources-access';
import { effectiveResourceCategories,resourceRequiredFields } from './resources-schema';

const uuid=z.string().uuid(),text=z.string().trim().min(1).max(1000),digest=(s:string)=>createHash('sha256').update(s).digest('hex');
export async function handleResourceCompletion(action:string,payload:Payload,ctx:CommandContext,dispatch:CommandHandler):Promise<any|undefined> {
 const {db,actor}=ctx;
 if(action==='supplier.progress.save') {
  const p=z.object({supplier_id:uuid,step:z.number().int().min(1).max(6),resource_id:uuid.optional()}).strict().parse(payload);await assertSupplierPermission(db,actor,p.supplier_id,'catalog');if(p.resource_id)invariant((await db.query('SELECT 1 FROM resources WHERE id=$1 AND supplier_id=$2',[p.resource_id,p.supplier_id])).rows.length,'资源与供应商不匹配。');return (await db.query('INSERT INTO supplier_onboarding_progress(supplier_id,user_id,step,resource_id) VALUES($1,$2,$3,$4) ON CONFLICT(supplier_id,user_id) DO UPDATE SET step=EXCLUDED.step,resource_id=EXCLUDED.resource_id,updated_at=now() RETURNING *',[p.supplier_id,actor.id,p.step,p.resource_id??null])).rows[0];
 }
 if(action==='supplier.contacts.save') {
  const p=z.object({supplier_id:uuid,expected_revision:z.number().int(),primary_contact_id:uuid,backup_contact_id:uuid.nullable().default(null)}).strict().parse(payload);await assertSupplierPermission(db,actor,p.supplier_id,'manage');const app=(await db.query('SELECT * FROM supplier_applications WHERE supplier_id=$1 FOR UPDATE',[p.supplier_id])).rows[0];invariant(app,'请先保存主体资料。');expectedRevision(app.revision,p.expected_revision);invariant(!['submitted','under_review'].includes(app.review_state),'主体资料正在审核，请等待后再修改联系人。');for(const id of [p.primary_contact_id,p.backup_contact_id].filter(Boolean))invariant((await db.query("SELECT 1 FROM supplier_members m JOIN users u ON u.id=m.user_id WHERE m.supplier_id=$1 AND m.user_id=$2 AND m.status='active' AND u.status='active' AND u.phone_verified_at IS NOT NULL",[p.supplier_id,id])).rows.length,'联系人必须是本方已验证的有效岗位成员。');const row=(await db.query('UPDATE supplier_applications SET primary_contact_id=$2,backup_contact_id=$3,revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *',[app.id,p.primary_contact_id,p.backup_contact_id])).rows[0];await audit(db,actor,action,app.id,{primary_contact_id:p.primary_contact_id,backup_contact_id:p.backup_contact_id});return row;
 }
 if(action==='supplier.invite.preview') {
  const p=z.object({token:z.string().min(20).max(100)}).strict().parse(payload);const inv=(await db.query('SELECT i.name,i.allowed_categories,i.service_regions,i.expires_at FROM supplier_invitations i JOIN users u ON u.id=$2 AND u.phone_lookup_hash=i.target_phone_hash AND u.phone_verified_at IS NOT NULL WHERE i.token_hash=$1 AND i.status=\'pending\' AND i.expires_at>now()',[digest(p.token),actor.id])).rows[0];invariant(inv,'邀请不可用，请核对已验证的受邀账户。','INVITATION_UNAVAILABLE',403);return inv;
 }
 if(action==='supplier.invite.resend') {
  requireRole(actor,['ops']);const p=z.object({id:uuid}).strict().parse(payload);const inv=(await db.query('SELECT * FROM supplier_invitations WHERE id=$1 FOR UPDATE',[p.id])).rows[0];invariant(inv&&inv.status!=='accepted','已认领邀请不能重发。');await db.query("UPDATE supplier_invitations SET status='revoked' WHERE id=$1",[inv.id]);const id=randomUUID(),token=randomBytes(32).toString('base64url');await db.query("INSERT INTO supplier_invitations(id,token_hash,target_phone_hash,name,allowed_categories,service_regions,expires_at,created_by,supplier_id) VALUES($1,$2,$3,$4,$5,$6,now()+interval '7 days',$7,$8)",[id,digest(token),inv.target_phone_hash,inv.name,inv.allowed_categories,inv.service_regions,actor.id,inv.supplier_id]);await audit(db,actor,action,id,{previous_invitation_id:inv.id,delivery:'manual'});return {id,token,path:`/supplier/invites/${token}`,status:'pending',delivery:'manual'};
 }
 if(action==='supplier.join.request') {
  const p=z.object({registration_identifier:text,message:text}).strict().parse(payload);invariant((await db.query('SELECT 1 FROM users WHERE id=$1 AND phone_verified_at IS NOT NULL',[actor.id])).rows.length,'请先验证联系人身份。');const existing=(await db.query("SELECT * FROM supplier_join_requests WHERE requested_by=$1 AND registration_identifier=$2 AND status='pending'",[actor.id,p.registration_identifier])).rows[0];if(existing)return {id:existing.id,status:'pending'};const match=(await db.query('SELECT supplier_id FROM supplier_applications WHERE registration_identifier=$1',[p.registration_identifier])).rows[0];const id=randomUUID();await db.query('INSERT INTO supplier_join_requests(id,supplier_id,requested_by,registration_identifier,message) VALUES($1,$2,$3,$4,$5)',[id,match?.supplier_id??null,actor.id,p.registration_identifier,p.message]);return {id,status:'pending',notice:'申请已登记，由运营核实主体与授权关系；不自动合并账户。'};
 }
 if(action==='supplier.join.review') {
  requireRole(actor,['ops']);const p=z.object({id:uuid,expected_revision:z.number().int(),decision:z.enum(['approved','rejected']),role:z.enum(['editor','executor','finance']).default('editor'),response:text}).strict().parse(payload);const request=(await db.query('SELECT * FROM supplier_join_requests WHERE id=$1 FOR UPDATE',[p.id])).rows[0];invariant(request,'申请不存在。','NOT_FOUND',404);expectedRevision(request.revision,p.expected_revision);invariant(request.status==='pending','申请已处理。');if(p.decision==='approved'){invariant(request.supplier_id,'主体尚未匹配，不能自动加入。');await dispatch('supplier.member.assign',{supplier_id:request.supplier_id,user_id:request.requested_by,role:p.role,...((await db.query('SELECT revision FROM supplier_members WHERE supplier_id=$1 AND user_id=$2',[request.supplier_id,request.requested_by])).rows[0]?.revision?{expected_revision:(await db.query('SELECT revision FROM supplier_members WHERE supplier_id=$1 AND user_id=$2',[request.supplier_id,request.requested_by])).rows[0].revision}:{})},ctx);}const row=(await db.query('UPDATE supplier_join_requests SET status=$2,response=$3,reviewed_by=$4,revision=revision+1 WHERE id=$1 RETURNING *',[request.id,p.decision,p.response,actor.id])).rows[0];await audit(db,actor,action,row.id,{decision:p.decision});return row;
 }
 if(action==='resource.category.preview'||action==='resource.copy') {
  const p=z.object({id:uuid,category:z.string().max(100).optional(),name:z.string().trim().min(1).max(500).optional()}).strict().parse(payload);const row=(await db.query('SELECT r.*,to_jsonb(d) AS draft FROM resources r JOIN resource_revisions d ON d.id=r.draft_revision_id WHERE r.id=$1',[p.id])).rows[0];invariant(row,'资源不存在。','NOT_FOUND',404);await assertSupplierPermission(db,actor,row.supplier_id,'catalog');
  if(action.endsWith('preview')){invariant(p.category,'请选择目标类别。');const category=(await effectiveResourceCategories(db)).find(c=>c.code===p.category);invariant(category,'类别未配置。');return {resource_id:row.id,old_category:row.category,new_category:p.category,preserved_fields:row.draft.attributes,required_fields:category.required_fields,photo_slots:category.photo_slots,missing:resourceRequiredFields(category,row.draft.attributes).filter((key:string)=>row.draft.attributes[key]===undefined||row.draft.attributes[key]==='')};}
  const attrs={...row.draft.attributes,source_resource_id:row.id};delete attrs.sku_snapshot;delete attrs.media_snapshot;return dispatch('resource.save',{supplier_id:row.supplier_id,name:p.name??`${row.name}（待核对副本）`,category:row.category,city:row.city,address:row.address,description:row.description,capacity:row.capacity,attributes:attrs,media_ids:[]},ctx);
 }
 return undefined;
}
export function resourceCompleteness(r:Payload,category:Payload,skus:Payload[],media:Payload[]) {
 const missing:Payload[]=[];for(const field of resourceRequiredFields(category??{},r.draft?.attributes??{})){const value=r.draft?.attributes?.[field];if(value===undefined||value===null||value===''||value==='unknown')missing.push({field,section:'resource',reason:'尚未确认'});}
 if(!skus.length)missing.push({field:'sku',section:'price',reason:'尚未登记可售规格'});
 if(!(r.is_demo&&r.draft?.attributes?.demo_photo_waiver))for(const slot of category?.photo_slots??[])if(!media.some(m=>m.slot===slot&&m.material_kind==='real'&&m.scan_status==='ready'&&m.rights_confirmed&&m.asset_status==='active'&&m.source_active!==false))missing.push({field:slot,section:'photo',reason:'尚缺已检查的真实照片或证明'});
 if(!r.draft?.confirmed_by)missing.push({field:'confirmation',section:'review',reason:'待供应商核对事实'});
 return {ready_to_submit:missing.length===0,missing,next_step:missing.some(m=>m.section==='resource')?3:missing.some(m=>m.section==='photo')?4:missing.some(m=>m.section==='price')?5:6};
}
export async function readResourceCompletion(db:Sql,actor:Actor) {
 db=ensureListContext(db,actor);
 const memberships=await supplierMemberships(db,actor),ids=memberships.filter(m=>m.capabilities.includes('catalog')).map(m=>m.supplier_id),ops=actor.role==='ops';
 const supplierProgress=(await db.query('SELECT * FROM supplier_onboarding_progress WHERE user_id=$1',[actor.id])).rows;
 const supplierJoinRequests=(await listQuery(db,'supplierJoinRequests','SELECT id,supplier_id,requested_by,registration_identifier,message,status,response,revision,created_at FROM supplier_join_requests WHERE $1::boolean OR requested_by=$2 ORDER BY created_at DESC LIMIT 100',[ops,actor.id])).rows;
 const resourceHolds=(await listQuery(db,'resourceHolds',`SELECT h.* FROM resource_inventory_holds h JOIN resources r ON r.id=h.resource_id JOIN projects p ON p.id=h.project_id WHERE ${resourceProjectScope(actor,'p','$3')} AND ($1::boolean OR (r.supplier_id=ANY($2::uuid[]) AND (p.created_by=$3 OR EXISTS(SELECT 1 FROM project_members m WHERE m.project_id=p.id AND m.user_id=$3 AND m.status='active' AND (m.expires_at IS NULL OR m.expires_at>now()))))) ORDER BY h.created_at DESC LIMIT 100`,[ops,memberships.filter(m=>m.capabilities.includes('execute')).map(m=>m.supplier_id),actor.id])).rows;
 const resourcePhotoNotes=(await db.query('SELECT n.* FROM resource_photo_notes n JOIN resources r ON r.id=n.resource_id WHERE $1::boolean OR r.supplier_id=ANY($2::uuid[])',[ops,ids])).rows;
 return {supplierProgress,supplierJoinRequests,resourceHolds,resourcePhotoNotes};
}
