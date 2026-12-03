import {ensureListContext,listQuery,listSourceIds,isListTarget,listRequest} from './paging';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { audit,assertAssetAvailable } from './access';
import { phoneLookup } from './auth';
import { Actor, CommandContext, DomainError, expectedRevision, invariant, Payload, requireRole, Sql } from './contracts';
import { assertSupplierPermission, SupplierCapability, supplierMemberships } from './resources-access';
import { handleResourceExtensions, readResourceExtensions } from './resources-extensions';
import { handleResourceMaintenance,recordResourcePauseImpact } from './resources-maintenance';
import { handleSupplierRecognition,readSupplierRecognition } from './resources-recognition';
import { handleResourcePhoto,photoDraft } from './resources-photo';
import { handleResourceInventory } from './resources-inventory';
import { handleResourceCompletion,readResourceCompletion,resourceCompleteness } from './resources-completion';
import { effectiveResourceCategories,ensureResourceCategory,validateResourceAttributes,resourceRequiredFields,resourceReviewInterval } from './resources-schema';
import {resourceCatalogSource,publicResourceProjection} from './resource-catalog';
import {handleSupplierRegistration} from './supplier-registration';
import {handleSourcing} from './sourcing';
export { assertSupplierPermission } from './resources-access';
export { maintainResources } from './resources-maintenance';

const uuid = z.string().uuid();
const str = z.string().trim().min(1).max(500);
const unit = z.enum(['person','table','room_night','vehicle_day','hour','event','item','fixed']);
const dict = z.record(z.string(), z.unknown());
const list = z.array(z.string().trim().min(1).max(200)).max(40);
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const categories = [
  ['venue','会议及活动场地',['area','layout','time_slots'],['entrance','panorama','layout']],
  ['hotel','酒店住宿',['room_type','bed_type','occupancy','breakfast'],['room','bathroom']],
  ['dining','餐饮私宴',['menu','tables','seats_per_table','minimum_spend'],['room','menu']],
  ['vehicle','车辆接送',['vehicle_type','seats','luggage','service_hours'],['exterior','seats','luggage']],
  ['equipment','设备搭建',['model','quantity','dimensions','power','setup_time'],['equipment','model']],
  ['staff','人员服务',['service_type','languages','hours'],['work']],
  ['photography','摄影旅拍',['hours','photo_count','delivery_days','rights_scope'],['portfolio']],
  ['gift','礼品物料',['material','dimensions','minimum_quantity','lead_days'],['product','scale']],
  ['experience','体验研学',['duration','audience','lead_days','weather_alternative'],['space','activity']],
  ['vip','站场贵宾服务',['provider','service_boundary','booking_conditions'],['service']],
  ['assistance','签证保险陪诊协助',['provider','service_boundary','region'],['qualification']],
] as const;

async function supplierAccess(db: Sql, actor: Actor, supplierId?: string, capability:SupplierCapability='catalog') {
  let id = supplierId;
  if (!id && actor.role === 'supplier') id = actor.org_id ?? undefined;
  if (!id) id = (await db.query('SELECT supplier_id FROM supplier_members WHERE user_id=$1 AND status=\'active\' LIMIT 1',[actor.id])).rows[0]?.supplier_id;
  invariant(id, '请先接受供应商邀请，或指定需要管理的供应商。');
  await assertSupplierPermission(db,actor,id,capability);
  const org = (await db.query('SELECT id,name,is_demo FROM organizations WHERE id=$1 AND kind=\'supplier\'',[id])).rows[0];
  invariant(org, '供应商不存在或不可访问。','NOT_FOUND',404);
  return org;
}

async function editableResource(db: Sql, actor: Actor, id: string, capability:SupplierCapability='catalog') {
  const resource = (await db.query('SELECT * FROM resources WHERE id=$1 FOR UPDATE',[id])).rows[0];
  invariant(resource, '资源不存在或不可访问。','NOT_FOUND',404);
  await supplierAccess(db,actor,resource.supplier_id,capability);
  return resource;
}

async function application(db:Sql, actor:Actor, supplierId?:string) {
  const supplier = await supplierAccess(db,actor,supplierId);
  let app = (await db.query('SELECT * FROM supplier_applications WHERE supplier_id=$1 FOR UPDATE',[supplier.id])).rows[0];
  if (!app) app=(await db.query('INSERT INTO supplier_applications(id,supplier_id,display_name,created_by,is_demo) VALUES($1,$2,$3,$4,$5) RETURNING *',[randomUUID(),supplier.id,supplier.name,actor.id,supplier.is_demo])).rows[0];
  return app;
}

function confirmActor(actor:Actor, isDemo:boolean) {
  invariant(actor.role !== 'ops' || isDemo, '工作人员代录的关键资料需要供应商本人确认。');
}

async function submitChecks(db:Sql, resource:Payload, revision:Payload) {
  const category=(await effectiveResourceCategories(db)).find(c=>c.code===revision.category);
  invariant(category, '该资源类别尚未配置。');
  validateResourceAttributes(category,revision.attributes);
  const missing:Record<string,string>={};
  for(const field of resourceRequiredFields(category,revision.attributes)) {
    const value=revision.attributes[field];
    if(value===null || value===undefined || value==='' || value==='unknown' || (Array.isArray(value) && !value.length)) missing[field]='请填写已确认的资料；不能用推测或零代替未知。';
  }
  if(!revision.confirmed_by) missing.confirmation='请先确认资源事实。';
  const skus=(await db.query('SELECT id FROM service_skus WHERE resource_id=$1',[resource.id])).rows;
  if(!skus.length) missing.sku='请至少登记一个可询价的服务规格。';
  const waiver=resource.is_demo && revision.attributes.demo_photo_waiver===true;
  const media=(await db.query(`SELECT m.slot,m.asset_id,m.is_example,a.scan_status,a.rights_confirmed,a.status,COALESCE(origin.source_hash,a.source_hash) AS original_hash
    FROM resource_media m JOIN media_assets a ON a.id=m.asset_id LEFT JOIN media_assets origin ON origin.id=m.source_asset_id WHERE m.resource_id=$1 AND m.status='active' AND a.upload_completed=true AND (origin.id IS NULL OR origin.status='active')`,[resource.id])).rows;
  if(!waiver) {
    for(const item of media){try{await assertAssetAvailable(db,(await db.query('SELECT * FROM media_assets WHERE id=$1',[item.asset_id])).rows[0]);}catch(error){if(!(error instanceof DomainError))throw error;item.scan_status='quarantined';}}
    for(const slot of category.photo_slots) if(!media.some(m=>m.slot===slot&&!m.is_example&&m.scan_status==='ready'&&m.rights_confirmed&&m.status==='active')) missing[`photo.${slot}`]='请上传对应的真实照片或受限证明资料。';
    const valid=media.filter(m=>!m.is_example&&category.photo_slots.includes(m.slot));
    if(new Set(valid.map(m=>m.original_hash)).size<category.photo_slots.length) missing.photos='每个必要拍摄角度需要相应资料，同一原图的重复上传或裁剪不能重复充数。';
  }
  if(revision.evidence_valid_until && new Date(revision.evidence_valid_until)<=new Date()) missing.evidence='资源证明已过期，请补齐后再送审。';
  if(Object.keys(missing).length) throw new DomainError(422,'RESOURCE_INCOMPLETE','资源资料尚未齐备，请补充标出的项目。',missing);
}

export async function handleResources(action:string,payload:Payload,ctx:CommandContext):Promise<any|undefined> {
  const {db,actor}=ctx;
  const registration=await handleSupplierRegistration(action,payload,ctx);if(registration!==undefined)return registration;
  const sourcing=await handleSourcing(action,payload,ctx);if(sourcing!==undefined)return sourcing;
  const recognition=await handleSupplierRecognition(action,payload,ctx,handleResources);if(recognition!==undefined)return recognition;
  const completion=await handleResourceCompletion(action,payload,ctx,handleResources);if(completion!==undefined)return completion;
  const photo=await handleResourcePhoto(action,payload,ctx);if(photo!==undefined)return photo;
  const inventory=await handleResourceInventory(action,payload,ctx);if(inventory!==undefined)return inventory;
  const extension=await handleResourceExtensions(action,payload,ctx,handleResources);if(extension!==undefined)return extension;
  const maintenance=await handleResourceMaintenance(action,payload,ctx);if(maintenance!==undefined)return maintenance;
  if(action==='supplier.invite') {
    requireRole(actor,['ops']);
    const p=z.object({supplier_id:uuid.optional(),name:str,target_phone:z.string().regex(/^\+?[0-9]{7,16}$/),allowed_categories:list.default([]),service_regions:list.default([]),expires_days:z.number().int().min(1).max(30).default(7)}).strict().parse(payload);
    if(!p.supplier_id){const same=(await db.query("SELECT id FROM organizations WHERE kind='supplier' AND lower(trim(name))=lower(trim($1))",[p.name])).rows;invariant(same.length<2,'存在多个同名主体，请明确选择本次认领的档案。');p.supplier_id=same[0]?.id;}
    if(p.supplier_id)await supplierAccess(db,actor,p.supplier_id,'manage');
    const token=randomBytes(32).toString('base64url'),id=randomUUID(),expires=new Date(Date.now()+p.expires_days*86400000).toISOString();
    await db.query('UPDATE supplier_invitations SET status=\'revoked\' WHERE target_phone_hash=$1 AND status=\'pending\'',[phoneLookup(p.target_phone)]);
    await db.query('INSERT INTO supplier_invitations(id,token_hash,target_phone_hash,name,allowed_categories,service_regions,expires_at,created_by,supplier_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',[id,digest(token),phoneLookup(p.target_phone),p.name,p.allowed_categories,p.service_regions,expires,actor.id,p.supplier_id??null]);
    await audit(db,actor,action,id,{name:p.name,delivery:'manual'});
    return {id,token,path:`/supplier/invites/${token}`,expires_at:expires,status:'pending',delivery:'manual'};
  }
  if(action==='supplier.invite.revoke') {
    requireRole(actor,['ops']); const p=z.object({id:uuid}).strict().parse(payload);
    const row=(await db.query('UPDATE supplier_invitations SET status=\'revoked\' WHERE id=$1 AND status=\'pending\' RETURNING id,status',[p.id])).rows[0];
    invariant(row,'邀请已被使用或不可撤销。');await audit(db,actor,action,p.id,{});return row;
  }
  if(action==='supplier.invite.claim') {
    const p=z.object({token:z.string().min(20).max(100)}).strict().parse(payload);
    const inv=(await db.query('SELECT * FROM supplier_invitations WHERE token_hash=$1 FOR UPDATE',[digest(p.token)])).rows[0];
    const identity=(await db.query('SELECT phone_lookup_hash,phone_verified_at FROM users WHERE id=$1',[actor.id])).rows[0];
    invariant(inv&&inv.status==='pending'&&new Date(inv.expires_at)>new Date()&&identity?.phone_verified_at&&identity.phone_lookup_hash===inv.target_phone_hash,'此邀请暂不可用，请联系邀请人。','INVITATION_UNAVAILABLE',403);
    let supplierId=inv.supplier_id??(actor.role==='supplier'&&actor.org_id&&(await db.query("SELECT 1 FROM supplier_members WHERE supplier_id=$1 AND user_id=$2 AND role='owner' AND status='active'",[actor.org_id,actor.id])).rows.length?actor.org_id:null);
    if(!supplierId){const owned=(await supplierMemberships(db,actor)).filter(m=>m.role==='owner');invariant(owned.length<2,'已有多个主体，请由运营明确邀请对应主体。');supplierId=owned[0]?.supplier_id??null;}
    if(!supplierId) {invariant(!(await db.query("SELECT 1 FROM organizations WHERE kind='supplier' AND lower(trim(name))=lower(trim($1))",[inv.name])).rows.length,'已有同名合作主体，请运营从原档案重新生成认领邀请。','DUPLICATE_ENTITY',409);supplierId=randomUUID();await db.query('INSERT INTO organizations(id,name,kind,is_demo) VALUES($1,$2,\'supplier\',$3)',[supplierId,inv.name,actor.is_demo]);}
    await db.query('INSERT INTO supplier_members(supplier_id,user_id,role) VALUES($1,$2,\'owner\') ON CONFLICT(supplier_id,user_id) DO UPDATE SET status=\'active\'',[supplierId,actor.id]);
    await db.query('UPDATE supplier_invitations SET status=\'accepted\',claimed_by=$2,supplier_id=$3,claimed_at=now() WHERE id=$1',[inv.id,actor.id,supplierId]);
    await db.query('INSERT INTO supplier_applications(id,supplier_id,display_name,service_regions,business_categories,created_by,is_demo) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(supplier_id) DO NOTHING',[randomUUID(),supplierId,inv.name,inv.service_regions,inv.allowed_categories,actor.id,actor.is_demo]);
    await audit(db,actor,action,inv.id,{supplier_id:supplierId});return {supplier_id:supplierId,status:'accepted'};
  }
  if(action==='supplier.application.save') {
    const p=z.object({supplier_id:uuid.optional(),expected_revision:z.number().int().optional(),legal_name:z.string().max(200).optional(),display_name:z.string().max(200).optional(),introduction:z.string().max(2000).optional(),entity_type:z.enum(['company','individual']).optional(),registration_identifier:z.string().max(100).optional(),registered_region:z.string().max(200).optional(),contact_name:z.string().max(100).optional(),service_regions:list.optional(),business_categories:list.optional(),step:z.number().int().min(1).max(6).optional()}).strict().parse(payload);
    const app=await application(db,actor,p.supplier_id); if(p.expected_revision!==undefined||app.revision>1||app.legal_name)expectedRevision(app.revision,p.expected_revision);
    const next:Payload={...app,...p};
    const qualificationChanged=['legal_name','entity_type','registration_identifier','registered_region'].some(key=>next[key]!==app[key]);
    invariant(!qualificationChanged||!['submitted','under_review'].includes(app.review_state),'主体资质正在审核，请等待审核意见后修改关键字段。');
    if(next.registration_identifier) { const same=(await db.query('SELECT id FROM supplier_applications WHERE registration_identifier=$1 AND supplier_id<>$2',[next.registration_identifier,app.supplier_id])).rows; invariant(!same.length,'该主体可能已存在，请联系运营申请加入。','DUPLICATE_ENTITY',409); }
    const row=(await db.query(`UPDATE supplier_applications SET legal_name=$2,display_name=$3,entity_type=$4,registration_identifier=$5,registered_region=$6,contact_name=$7,service_regions=$8,business_categories=$9,step=$10,introduction=$11,review_state=CASE WHEN $12 THEN 'draft' ELSE review_state END,confirmed_by=CASE WHEN $12 THEN NULL ELSE confirmed_by END,confirmed_at=CASE WHEN $12 THEN NULL ELSE confirmed_at END,revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *`,[app.id,next.legal_name,next.display_name,next.entity_type,next.registration_identifier,next.registered_region,next.contact_name,next.service_regions,next.business_categories,next.step,next.introduction,qualificationChanged])).rows[0];
    await audit(db,actor,action,app.id,{step:next.step,assisted:actor.role==='ops'});return row;
  }
  if(['supplier.application.confirm','supplier.application.submit','supplier.application.review'].includes(action)) {
    const p=z.object({supplier_id:uuid,expected_revision:z.number().int(),decision:z.enum(['approved','changes_requested','rejected']).optional(),notes:z.record(z.string(),z.string().max(1000)).optional()}).strict().parse(payload);
    const app=await application(db,actor,p.supplier_id);expectedRevision(app.revision,p.expected_revision);
    if(action.endsWith('.confirm')) {await assertSupplierPermission(db,actor,app.supplier_id,'manage');confirmActor(actor,app.is_demo);invariant(['draft','changes_requested'].includes(app.review_state),'当前版本不可确认。');await db.query('UPDATE supplier_applications SET confirmed_by=$2,confirmed_at=now(),revision=revision+1,updated_at=now() WHERE id=$1',[app.id,actor.id]);}
    if(action.endsWith('.submit')) {
      invariant(['draft','changes_requested','rejected'].includes(app.review_state),'当前资料不在待送审状态。');
      const missing:Record<string,string>={}; for(const field of ['legal_name','display_name','registered_region','contact_name'])if(!app[field])missing[field]='请填写该项。';
      if(app.entity_type==='company'&&!app.registration_identifier)missing.registration_identifier='企业需要填写主体登记编号。';
      if(!app.business_categories.length)missing.business_categories='请选择服务类别。';if(!app.service_regions.length)missing.service_regions='请填写服务地区。';if(!app.confirmed_by)missing.confirmation='请由供应商确认关键资料。';
      if(Object.keys(missing).length)throw new DomainError(422,'APPLICATION_INCOMPLETE','请补全主体资料后送审。',missing);
      await db.query('UPDATE supplier_applications SET review_state=\'submitted\',revision=revision+1,updated_at=now() WHERE id=$1',[app.id]);
    }
    if(action.endsWith('.review')) {requireRole(actor,['ops']);invariant(['submitted','under_review'].includes(app.review_state),'只能审核已经送审的版本。');invariant(p.decision,'请选择审核结果。');if(p.decision!=='approved')invariant(p.notes&&Object.keys(p.notes).length,'请逐项说明需要补充或不通过的原因。');await db.query('UPDATE supplier_applications SET review_state=$2,review_notes=$3,revision=revision+1,updated_at=now() WHERE id=$1',[app.id,p.decision,JSON.stringify(p.notes??{})]);}
    await audit(db,actor,action,app.id,{decision:p.decision});return (await db.query('SELECT * FROM supplier_applications WHERE id=$1',[app.id])).rows[0];
  }
  if(action==='supplier.pause') {
    requireRole(actor,['ops']);const p=z.object({supplier_id:uuid,reason:str}).strict().parse(payload);await supplierAccess(db,actor,p.supplier_id);
    await db.query('UPDATE supplier_applications SET cooperation_status=\'suspended\',revision=revision+1,updated_at=now() WHERE supplier_id=$1',[p.supplier_id]);
    for(const resource of (await db.query("SELECT * FROM resources WHERE supplier_id=$1 AND status='published' FOR UPDATE",[p.supplier_id])).rows)await recordResourcePauseImpact(db,resource,'supplier_paused',p.reason);
    await db.query('UPDATE resources SET status=\'paused\',revision=revision+1,updated_at=now() WHERE supplier_id=$1 AND status=\'published\'',[p.supplier_id]);await audit(db,actor,action,p.supplier_id,{reason:p.reason});return {supplier_id:p.supplier_id,status:'suspended'};
  }
  if(action==='resource.save') {
    const p=z.object({id:uuid.optional(),supplier_id:uuid.optional(),expected_revision:z.number().int().optional(),name:str,category:str,city:str,address:z.string().max(500).default(''),description:z.string().max(5000).default(''),capacity:z.number().int().positive().nullable().optional(),attributes:dict.default({}),media_ids:z.array(uuid).max(100).default([]),evidence_valid_until:z.string().datetime().nullable().optional(),category_change_confirmed:z.boolean().optional()}).strict().parse(payload);
    const definition=await ensureResourceCategory(db,p.category);p.attributes=validateResourceAttributes(definition,p.attributes);
    let resource:Payload,versionId:string;
    if(p.id) {
      resource=await editableResource(db,actor,p.id);expectedRevision(resource.revision,p.expected_revision);
      if(resource.category!==p.category)invariant(p.category_change_confirmed,'变更类别会改变所需字段，请确认后继续。');
      const old=(await db.query('SELECT * FROM resource_revisions WHERE id=$1',[resource.draft_revision_id])).rows[0];
      invariant(!['submitted','under_review'].includes(old.status),'资源正在审核，待审核结果后再修改。');invariant(resource.status!=='archived','已归档的导入草稿不能继续编辑，请重新导入。');
      const attrs=resource.category===p.category?p.attributes:{...p.attributes,previous_category:{code:old.category,attributes:old.attributes}};
      if(['draft','changes_requested','rejected'].includes(old.status)) {
        versionId=old.id;await db.query(`UPDATE resource_revisions SET name=$2,category=$3,city=$4,address=$5,description=$6,capacity=$7,attributes=$8,media_ids=$9,status='draft',confirmed_by=NULL,confirmed_at=NULL,evidence_valid_until=$10 WHERE id=$1`,[old.id,p.name,p.category,p.city,p.address,p.description,p.capacity??null,JSON.stringify(attrs),p.media_ids,p.evidence_valid_until===undefined?old.evidence_valid_until:p.evidence_valid_until]);
      } else {
        versionId=randomUUID(); const number=(await db.query('SELECT COALESCE(MAX(version_no),0)+1 AS n FROM resource_revisions WHERE resource_id=$1',[resource.id])).rows[0].n;
        await db.query('INSERT INTO resource_revisions(id,resource_id,version_no,name,category,city,address,description,capacity,attributes,media_ids,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',[versionId,resource.id,number,p.name,p.category,p.city,p.address,p.description,p.capacity??null,JSON.stringify(attrs),p.media_ids,actor.id]);
        await db.query('UPDATE resource_revisions SET evidence_valid_until=$2 WHERE id=$1',[versionId,p.evidence_valid_until===undefined?old.evidence_valid_until:p.evidence_valid_until]);
      }
      await db.query('UPDATE resources SET name=$2,category=$3,city=$4,address=$5,description=$6,capacity=$7,draft_revision_id=$8,revision=revision+1,updated_at=now() WHERE id=$1',[resource.id,p.name,p.category,p.city,p.address,p.description,p.capacity??null,versionId]);
    } else {
      const supplier=await supplierAccess(db,actor,p.supplier_id);const id=randomUUID(),poolId=randomUUID();versionId=randomUUID();
      resource=(await db.query('INSERT INTO resources(id,supplier_id,name,category,city,address,description,capacity,created_by,is_demo) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *',[id,supplier.id,p.name,p.category,p.city,p.address,p.description,p.capacity??null,actor.id,supplier.is_demo])).rows[0];
      await db.query('INSERT INTO inventory_pools(id,resource_id,capacity) VALUES($1,$2,1)',[poolId,id]);
      await db.query('INSERT INTO resource_revisions(id,resource_id,version_no,name,category,city,address,description,capacity,attributes,media_ids,created_by) VALUES($1,$2,1,$3,$4,$5,$6,$7,$8,$9,$10,$11)',[versionId,id,p.name,p.category,p.city,p.address,p.description,p.capacity??null,JSON.stringify(p.attributes),p.media_ids,actor.id]);
      await db.query('UPDATE resources SET inventory_pool_id=$2,draft_revision_id=$3 WHERE id=$1',[id,poolId,versionId]);
      if(p.evidence_valid_until)await db.query('UPDATE resource_revisions SET evidence_valid_until=$2 WHERE id=$1',[versionId,p.evidence_valid_until]);
    }
    await db.query('UPDATE resource_revisions SET schema_version=$2 WHERE id=$1',[versionId,definition.schema_version]);await audit(db,actor,action,resource.id,{name:p.name,assisted:actor.role==='ops'});return (await db.query('SELECT * FROM resources WHERE id=$1',[resource.id])).rows[0];
  }
  if(['resource.confirm','resource.submit','resource.review','resource.publish','resource.pause'].includes(action)) {
    const p=z.object({id:uuid,expected_revision:z.number().int(),decision:z.enum(['approved','changes_requested','rejected']).optional(),notes:z.record(z.string(),z.string().max(1000)).optional(),field_reviews:z.record(z.string().min(1).max(100),z.object({state:z.enum(['passed','needs_clarification','replace','not_applicable']),note:z.string().trim().max(800).default('')}).strict()).optional(),reason:z.string().max(1000).optional()}).strict().parse(payload);
    const resource=await editableResource(db,actor,p.id);expectedRevision(resource.revision,p.expected_revision);
    const rev=(await db.query('SELECT * FROM resource_revisions WHERE id=$1',[resource.draft_revision_id])).rows[0];
    if(action==='resource.confirm') {confirmActor(actor,resource.is_demo);invariant(['draft','changes_requested'].includes(rev.status),'当前资源版本不可确认。');const states=Object.fromEntries(Object.entries(rev.attributes.field_confirmation_state??{}).map(([field,state])=>[field,['unknown','not_applicable'].includes(String(state))?state:'confirmed']));await db.query('UPDATE resource_revisions SET confirmed_by=$2,confirmed_at=now(),attributes=attributes||$3::jsonb WHERE id=$1',[rev.id,actor.id,JSON.stringify({field_confirmation_state:states})]);const schedule=await resourceReviewInterval(db,rev.category);await db.query("UPDATE resources SET last_supplier_confirmed_at=now(),next_review_at=now()+($2::int*interval '1 day') WHERE id=$1",[resource.id,schedule.days]);await audit(db,actor,'resource.review_schedule',resource.id,{review_interval_days:schedule.days,category_revision_id:schedule.cms_revision_id});}
    if(action==='resource.submit') {invariant(['draft','changes_requested','rejected'].includes(rev.status),'当前资源版本不在待送审状态。');await submitChecks(db,resource,rev);await db.query('UPDATE resource_revisions SET status=\'submitted\' WHERE id=$1',[rev.id]);}
    if(action==='resource.review') {requireRole(actor,['ops']);invariant(['submitted','under_review'].includes(rev.status),'只能审核已经送审的资源。');invariant(p.decision,'请选择审核结果。');if(p.field_reviews){const reviews=Object.entries(p.field_reviews);invariant(reviews.length,'请逐项登记审核结论。');invariant(reviews.every(([,value])=>!['needs_clarification','replace'].includes(value.state)||value.note),'需要补录的字段必须填写原因和指引。');invariant(p.decision!=='approved'||reviews.every(([,value])=>['passed','not_applicable'].includes(value.state)),'仍有待说明或需替换字段，不能审核通过。');const labels={passed:'通过',needs_clarification:'需说明',replace:'需替换',not_applicable:'不适用'};p.notes={...p.notes,...Object.fromEntries(reviews.map(([key,value])=>[key,labels[value.state]+(value.note?'：'+value.note:'')]))};}if(p.decision==='approved')await submitChecks(db,resource,rev);else invariant(p.notes&&Object.keys(p.notes).length,'请指出需要补充的字段和原因。');const snapshot=(await db.query('SELECT id,name,unit,capacity,included_items,excluded_items,duration_minutes,lead_hours,cancellation_rule FROM service_skus WHERE resource_id=$1',[resource.id])).rows;await db.query('UPDATE resource_revisions SET status=$2,review_notes=$3,reviewed_by=$4,reviewed_at=now(),attributes=attributes || $5::jsonb WHERE id=$1',[rev.id,p.decision,JSON.stringify(p.notes??{}),actor.id,JSON.stringify({sku_snapshot:snapshot,media_snapshot:(await db.query("SELECT asset_id,slot,usage_scope,material_kind,sku_id,source_asset_id FROM resource_media WHERE resource_id=$1 AND status='active'",[resource.id])).rows})]);}
    if(action==='resource.publish') {requireRole(actor,['ops']);const app=(await db.query('SELECT * FROM supplier_applications WHERE supplier_id=$1',[resource.supplier_id])).rows[0];invariant(app?.review_state==='approved'&&app.cooperation_status==='active','供应商主体尚未通过审核或已暂停合作。');invariant(rev.status==='approved','只能发布审核通过的资源版本。');await submitChecks(db,resource,rev);await db.query('UPDATE resources SET status=\'published\',published_revision_id=$2 WHERE id=$1',[resource.id,rev.id]);}
    if(action==='resource.pause') {const reason=p.reason?.trim();invariant(reason,'请填写停用原因。');await recordResourcePauseImpact(db,resource,'resource_paused',reason);await db.query('UPDATE resources SET status=\'paused\' WHERE id=$1',[resource.id]);}
    await db.query('UPDATE resources SET revision=revision+1,updated_at=now() WHERE id=$1',[resource.id]);await audit(db,actor,action,resource.id,{decision:p.decision,reason:p.reason});return (await db.query('SELECT * FROM resources WHERE id=$1',[resource.id])).rows[0];
  }
  if(action==='resource.sku.save') {
    const p=z.object({id:uuid.optional(),resource_id:uuid,name:str,unit,capacity:z.number().int().positive().nullable().optional(),expected_revision:z.number().int().optional(),included_items:list.default([]),excluded_items:list.default([]),duration_minutes:z.number().int().positive().nullable().optional(),lead_hours:z.number().int().min(0).nullable().optional(),cancellation_rule:z.string().max(2000).default('')}).strict().parse(payload);
    const resource=await photoDraft(db,actor,p.resource_id);let row;
    if(p.id) {const old=(await db.query('SELECT * FROM service_skus WHERE id=$1 AND resource_id=$2 FOR UPDATE',[p.id,resource.id])).rows[0];invariant(old,'服务规格不存在。','NOT_FOUND',404);expectedRevision(old.revision,p.expected_revision);invariant(!resource.published_revision_id,'曾发布的规格需要保留历史，请新增替代规格。');row=(await db.query('UPDATE service_skus SET name=$2,unit=$3,capacity=$4,included_items=$5,excluded_items=$6,revision=revision+1 WHERE id=$1 RETURNING *',[old.id,p.name,p.unit,p.capacity??null,p.included_items,p.excluded_items])).rows[0];}
    else row=(await db.query('INSERT INTO service_skus(id,resource_id,inventory_pool_id,name,unit,capacity,included_items,excluded_items) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',[randomUUID(),resource.id,resource.inventory_pool_id,p.name,p.unit,p.capacity??null,p.included_items,p.excluded_items])).rows[0];
    await db.query('UPDATE service_skus SET duration_minutes=$2,lead_hours=$3,cancellation_rule=$4 WHERE id=$1',[row.id,p.duration_minutes??null,p.lead_hours??null,p.cancellation_rule]);await db.query('UPDATE resources SET revision=revision+1,updated_at=now() WHERE id=$1',[resource.id]);await audit(db,actor,action,row.id,{});return {...row,duration_minutes:p.duration_minutes??null,lead_hours:p.lead_hours??null,cancellation_rule:p.cancellation_rule};
  }
  if(action==='resource.price.save') {
    const p=z.object({sku_id:uuid,amount_minor:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),currency:z.literal('CNY').default('CNY'),unit,valid_from:z.string().datetime(),valid_until:z.string().datetime(),minimum_quantity:z.number().positive().default(1),conditions:dict.default({})}).strict().parse(payload);
    if(p.conditions.tax_mode!==undefined)p.conditions.tax_mode=z.enum(['unknown','included','excluded','not_applicable']).parse(p.conditions.tax_mode);
    if(p.conditions.tiers!==undefined){const tiers=z.array(z.object({from_quantity:z.number().positive(),amount_minor:z.number().int().min(0)}).strict()).min(1).max(30).parse(p.conditions.tiers);invariant(new Set(tiers.map(t=>t.from_quantity)).size===tiers.length&&tiers.every(t=>t.from_quantity>=p.minimum_quantity),'阶梯起订数量不能重复或低于最低起订数量。');p.conditions.tiers=tiers.sort((a,b)=>a.from_quantity-b.from_quantity);}
    const sku=(await db.query('SELECT * FROM service_skus WHERE id=$1',[p.sku_id])).rows[0];invariant(sku,'服务规格不存在。','NOT_FOUND',404);await editableResource(db,actor,sku.resource_id,'finance');invariant(sku.unit===p.unit,'报价计价单位必须与服务规格一致。');invariant(new Date(p.valid_until)>new Date(p.valid_from),'报价结束时间应晚于开始时间。');
    const row=(await db.query('INSERT INTO supplier_prices(id,sku_id,amount_minor,currency,unit,status,valid_from,valid_until,minimum_quantity,conditions,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *',[randomUUID(),p.sku_id,p.amount_minor,p.currency,p.unit,p.amount_minor===null?'needs_inquiry':'quoted',p.valid_from,p.valid_until,p.minimum_quantity,JSON.stringify(p.conditions),actor.id])).rows[0];await db.query('UPDATE resources SET revision=revision+1,updated_at=now() WHERE id=$1',[sku.resource_id]);await audit(db,actor,action,row.id,{amount_minor:p.amount_minor});return row;
  }
  if(action==='resource.availability.save') {
    const p=z.object({resource_id:uuid,start_at:z.string().datetime(),end_at:z.string().datetime(),capacity:z.number().int().min(0),source:str.default('供应商人工申报，待项目确认'),trusted:z.boolean().default(false),kind:z.enum(['available','blocked']).optional(),valid_until:z.string().datetime().optional()}).strict().parse(payload);
    const resource=await editableResource(db,actor,p.resource_id,'execute');invariant(new Date(p.end_at)>new Date(p.start_at),'结束时间应晚于开始时间。');if(p.trusted){requireRole(actor,['ops']);invariant(payload.source&&p.source!=='供应商人工申报，待项目确认','核验可用量需要记录实际确认来源或凭据。');}
    const pool=(await db.query('SELECT * FROM inventory_pools WHERE id=$1 FOR UPDATE',[resource.inventory_pool_id])).rows[0];invariant(p.capacity<=pool.capacity,'申报容量不能超过共享资源池容量。');
    const kind=p.kind??(p.capacity===0?'blocked':'available');invariant((kind==='blocked')===(p.capacity===0),'禁售档期容量应为零；可用档期容量须大于零。');invariant(!p.valid_until||new Date(p.valid_until)>new Date(),'复核有效期需要晚于当前时间。');
    const row=(await db.query('INSERT INTO availability(id,inventory_pool_id,start_at,end_at,capacity,trusted,source,confirmed_at,created_by,kind,valid_until) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *',[randomUUID(),pool.id,p.start_at,p.end_at,p.capacity,p.trusted,p.source,p.trusted?ctx.now:null,actor.id,kind,p.valid_until??null])).rows[0];await db.query('UPDATE resources SET revision=revision+1,updated_at=now() WHERE id=$1',[resource.id]);await audit(db,actor,action,row.id,{trusted:p.trusted,kind});return row;
  }
  if(action==='resource.media.attach') {
    const p=z.object({resource_id:uuid,asset_id:uuid,slot:str,usage_scope:z.enum(['public','project','review']),is_example:z.boolean().default(false),rights_confirmed:z.boolean(),material_kind:z.enum(['real','sample','render','example']).optional(),sku_id:uuid.optional(),expected_revision:z.number().int().optional()}).strict().parse(payload);
    const resource=await photoDraft(db,actor,p.resource_id,p.expected_revision);const asset=(await db.query('SELECT * FROM media_assets WHERE id=$1',[p.asset_id])).rows[0];invariant(asset&&(asset.owner_id===actor.id||actor.role==='ops'||asset.org_id===resource.supplier_id),'文件不存在或不可使用。','FORBIDDEN',403);invariant(asset.scan_status==='ready'&&asset.upload_completed!==false&&asset.status==='active'&&!asset.project_id&&['resource','photo'].includes(asset.purpose),'请使用已检查的资源资料，项目和敏感附件不能作为资源证据。');invariant(p.rights_confirmed&&asset.rights_confirmed,'请先确认素材使用权。');await assertAssetAvailable(db,asset);const category=await ensureResourceCategory(db,resource.category);invariant(category.photo_slots.includes(p.slot),'请选择该类别对应的照片位置。');if(p.sku_id)invariant((await db.query('SELECT 1 FROM service_skus WHERE id=$1 AND resource_id=$2',[p.sku_id,resource.id])).rows.length,'服务规格与资源不匹配。');invariant(p.slot!=='qualification'||p.usage_scope==='review','资格证明仅供受限审核使用。');
    const kind=p.material_kind??(p.is_example?'example':'real');const row=(await db.query("INSERT INTO resource_media(id,resource_id,asset_id,slot,usage_scope,is_example,rights_confirmed,created_by,material_kind,sku_id,source_asset_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT(resource_id,asset_id,slot) DO UPDATE SET usage_scope=EXCLUDED.usage_scope,is_example=EXCLUDED.is_example,rights_confirmed=EXCLUDED.rights_confirmed,material_kind=EXCLUDED.material_kind,sku_id=EXCLUDED.sku_id,status='active' RETURNING *",[randomUUID(),resource.id,p.asset_id,p.slot,p.usage_scope,kind!=='real',p.rights_confirmed,actor.id,kind,p.sku_id??null,asset.source_asset_id??asset.id])).rows[0];await db.query('UPDATE resource_revisions SET media_ids=(SELECT array_agg(asset_id) FROM resource_media WHERE resource_id=$2 AND status=\'active\') WHERE id=$1',[resource.draft_revision_id,resource.id]);await db.query('UPDATE resources SET revision=revision+1,updated_at=now() WHERE id=$1',[resource.id]);await audit(db,actor,action,row.id,{slot:p.slot});return row;
  }
  if(action==='supplier.help') {const p=z.object({supplier_id:uuid.optional(),resource_id:uuid.optional(),message:str}).strict().parse(payload);const supplier=await supplierAccess(db,actor,p.supplier_id);if(p.resource_id){const r=await editableResource(db,actor,p.resource_id);invariant(r.supplier_id===supplier.id,'资源与供应商不匹配。');}return (await db.query('INSERT INTO supplier_help_requests(id,supplier_id,resource_id,message,created_by) VALUES($1,$2,$3,$4,$5) RETURNING *',[randomUUID(),supplier.id,p.resource_id??null,p.message,actor.id])).rows[0];}
  return undefined;
}

export async function readResources(db:Sql,actor:Actor|null):Promise<Record<string,unknown>> {
 db=ensureListContext(db,actor);
  const resourceCategories=isListTarget(db,'resources')?await effectiveResourceCategories(db):[];
  const memberships=actor?await supplierMemberships(db,actor):[];
  const owned=memberships.map(m=>m.supplier_id),catalogIds=memberships.filter(m=>m.capabilities.includes('catalog')).map(m=>m.supplier_id),financeIds=memberships.filter(m=>m.capabilities.includes('finance')).map(m=>m.supplier_id);
  const ops=actor?.role==='ops';
  const catalog=resourceCatalogSource(actor,memberships,resourceCategories,listRequest(db,'resources').filters?.view);
  const all=(await listQuery(db,'resources',catalog.sql,catalog.params,{resourceView:catalog.view})).rows;
  const resources=[];
  for(const r of all) {
    if(catalog.view==='management') {
      const skus=(await db.query('SELECT * FROM service_skus WHERE resource_id=$1 ORDER BY created_at',[r.id])).rows;
      for(const sku of skus){sku.prices=ops||financeIds.includes(r.supplier_id)?(await db.query('SELECT * FROM supplier_prices WHERE sku_id=$1 ORDER BY created_at DESC LIMIT 20',[sku.id])).rows:[];sku.availability=(await db.query('SELECT * FROM availability WHERE inventory_pool_id=$1 ORDER BY start_at LIMIT 60',[sku.inventory_pool_id])).rows;}
      const media=(await db.query("SELECT m.id,m.asset_id,m.slot,m.usage_scope,m.is_example,m.rights_confirmed,m.material_kind,m.sku_id,m.source_asset_id,m.transform,a.original_name,a.mime_type,a.scan_status,a.status AS asset_status,(origin.id IS NULL OR origin.status='active') AS source_active,COALESCE(origin.source_hash,a.source_hash) AS original_hash FROM resource_media m JOIN media_assets a ON a.id=m.asset_id LEFT JOIN media_assets origin ON origin.id=m.source_asset_id WHERE m.resource_id=$1 AND m.status='active' AND a.upload_completed=true",[r.id])).rows;
      for(const m of media)m.duplicate_warning=media.some(other=>other.id!==m.id&&other.original_hash===m.original_hash);for(const m of media)delete m.original_hash;
      resources.push({...r,booking_mode:r.selectable?'inquiry_only':'unavailable',skus,media,completeness:resourceCompleteness(r,resourceCategories.find(c=>c.code===r.category)??{},skus,media),supplier_capabilities:ops?['read','catalog','manage','execute','finance']:memberships.find(m=>m.supplier_id===r.supplier_id)?.capabilities??[]});
    }else {
      resources.push(publicResourceProjection(r,resourceCategories));
    }
  }
  if(!actor)return {resources,resourceCategories};
  const suppliers=(await listQuery(db,'suppliers',`SELECT o.id,o.name,o.is_demo,a.cooperation_status AS status,a.review_state,a.registration_status,a.pending_self_confirmation,a.revision,a.service_regions,a.business_categories AS categories FROM organizations o LEFT JOIN supplier_applications a ON a.supplier_id=o.id WHERE o.kind='supplier' AND ($1::boolean OR o.id=ANY($2::uuid[])) ORDER BY o.name LIMIT 100`,[ops,owned])).rows;
  const supplierApplications=(await listQuery(db,'supplierApplications','SELECT a.*,EXISTS(SELECT 1 FROM supplier_business_contacts c WHERE c.supplier_id=a.supplier_id) AS contact_present FROM supplier_applications a WHERE $1::boolean OR a.supplier_id=ANY($2::uuid[]) ORDER BY a.updated_at DESC LIMIT 100',[ops,catalogIds])).rows;
  const supplierInvitations=ops?(await listQuery(db,'supplierInvitations','SELECT id,name,supplier_id,allowed_categories,service_regions,status,expires_at,created_at FROM supplier_invitations ORDER BY created_at DESC LIMIT 100')).rows:[];
  const importJobs=(await listQuery(db,'importJobs','SELECT * FROM resource_import_jobs WHERE $1::boolean OR supplier_id=ANY($2::uuid[]) ORDER BY created_at DESC LIMIT 30',[ops,catalogIds])).rows;
  const supplierHelp=(await listQuery(db,'supplierHelp','SELECT * FROM supplier_help_requests WHERE $1::boolean OR supplier_id=ANY($2::uuid[]) ORDER BY created_at DESC LIMIT 100',[ops,catalogIds])).rows;
  return {resources,resourceCategories,suppliers,supplierApplications,supplierInvitations,importJobs,supplierHelp,...await readResourceExtensions(db,actor),...await readResourceCompletion(db,actor),...await readSupplierRecognition(db,actor)};
}

export async function seedResourceCategories(db:Sql) {
  for(const [code,label,fields,slots] of categories)await db.query('INSERT INTO resource_categories(code,label,required_fields,photo_slots,is_special) VALUES($1,$2,$3,$4,$5) ON CONFLICT(code) DO NOTHING',[code,label,[...fields],[...slots],code==='assistance'||code==='vip']);
}

export async function seedResources(db:Sql) {
  await seedResourceCategories(db);
  const supplier='20000000-0000-4000-8000-000000000003',owner='10000000-0000-4000-8000-000000000003';
  if(!(await db.query('SELECT id FROM organizations WHERE id=$1',[supplier])).rows.length)return;
  await db.query('INSERT INTO supplier_members(supplier_id,user_id,role) VALUES($1,$2,\'owner\') ON CONFLICT DO NOTHING',[supplier,owner]);
  await db.query(`INSERT INTO supplier_applications(id,supplier_id,legal_name,display_name,registered_region,contact_name,service_regions,business_categories,review_state,confirmed_by,confirmed_at,created_by,is_demo,registration_identifier) VALUES($1,$2,'山行资源演示主体','山行资源','北京','资源联系人',ARRAY['北京'],ARRAY['venue','dining','vehicle','photography','experience'],'approved',$3,now(),$3,true,'DEMO-SUPPLIER-001') ON CONFLICT(supplier_id) DO NOTHING`,['40000000-0000-4000-8000-000000000001',supplier,owner]);
  const samples=[
    ['山间会客厅','venue','怀柔','临山的活动空间，提供会议与团队活动的安排参考。',60,'event',480000,{area:160,layout:'课桌式 / 围坐式',time_slots:'09:00–17:00'}],
    ['庭院午宴','dining','怀柔','按桌安排的午宴，菜单与忌口需按项目确认。',10,'table',80000,{menu:'家常风味菜单',tables:6,seats_per_table:10,minimum_spend:0}],
    ['舒适团队接送','vehicle','北京','车辆等级与行李空间需按实际出行安排核实。',39,'vehicle_day',240000,{vehicle_type:'团队客车',seats:39,luggage:'随身行李',service_hours:8}],
    ['活动纪实摄影','photography','北京','记录团队活动与合影，交付数量和用途明确约定。',1,'event',180000,{hours:8,photo_count:100,delivery_days:5,rights_scope:'项目成员内部使用，公开需单独授权'}],
    ['山野协作体验','experience','怀柔','适度户外协作体验，保留室内天气备选安排。',60,'person',15000,{duration:120,audience:'成年人及授权陪同家庭',lead_days:7,weather_alternative:'室内协作课程'}],
    ['庭院双床房','hotel','北京','家庭出行住宿安排参考，儿童床位和早餐另行确认。',2,'room_night',68000,{room_type:'庭院双床房',bed_type:'双床',occupancy:2,breakfast:'按报价确认'}],
  ] as const;
  for(let i=0;i<samples.length;i++) {
    const [name,category,city,description,capacity,pricingUnit,price,attrs]=samples[i];
    const suffix=String(i+1).padStart(12,'0'),id=`50000000-0000-4000-8000-${suffix}`,revision=`51000000-0000-4000-8000-${suffix}`,pool=`52000000-0000-4000-8000-${suffix}`,sku=`53000000-0000-4000-8000-${suffix}`;
    if((await db.query('SELECT 1 FROM resources WHERE id=$1',[id])).rows.length)continue;
    await db.query('INSERT INTO resources(id,supplier_id,name,category,city,description,capacity,created_by,is_demo) VALUES($1,$2,$3,$4,$5,$6,$7,$8,true)',[id,supplier,name,category,city,description,capacity,owner]);
    await db.query('INSERT INTO inventory_pools(id,resource_id,capacity) VALUES($1,$2,$3)',[pool,id,category==='hotel'?10:1]);
    const skuSnapshot={id:sku,name:'基础服务',unit:pricingUnit,capacity,included_items:[],excluded_items:['实际档期与费用需确认']};
    await db.query(`INSERT INTO resource_revisions(id,resource_id,version_no,name,category,city,description,capacity,status,attributes,confirmed_by,confirmed_at,reviewed_by,reviewed_at,created_by) VALUES($1,$2,1,$3,$4,$5,$6,$7,'approved',$8,$9,now(),$9,now(),$9)`,[revision,id,name,category,city,description,capacity,JSON.stringify({...attrs,demo_photo_waiver:true,sku_snapshot:[skuSnapshot]}),owner]);
    await db.query('INSERT INTO service_skus(id,resource_id,inventory_pool_id,name,unit,capacity,excluded_items) VALUES($1,$2,$3,\'基础服务\',$4,$5,$6)',[sku,id,pool,pricingUnit,capacity,['实际档期与费用需确认']]);
    await db.query('UPDATE resources SET status=\'published\',draft_revision_id=$2,published_revision_id=$2,inventory_pool_id=$3 WHERE id=$1',[id,revision,pool]);
    await db.query(`INSERT INTO supplier_prices(id,sku_id,amount_minor,currency,unit,status,valid_from,valid_until,conditions,created_by) VALUES($1,$2,$3,'CNY',$4,'quoted',now()-interval '1 day',now()+interval '90 days',$5,$6)`,[randomUUID(),sku,price,pricingUnit,JSON.stringify({is_demo:true,tax_mode:'demo_included',note:'公式演示金额，不代表真实售价'}),owner]);
  }
}
