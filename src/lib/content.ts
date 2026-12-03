import {resourceProjectScope} from './resources-project-scope';
import {ensureListContext,listQuery,listSourceIds,isListTarget} from './paging';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {publicDetailsSchema} from './public-details';
import { assetAccess, audit, projectAccess,canReadProjectDetails } from './access';
import { Actor, CommandContext, DomainError,expectedRevision, invariant, Payload, requireRole, Sql } from './contracts';
import { handleProject } from './project';
import {projectContactInputSchema} from './project-contacts';
import { handleContentCompletion,readContentCompletion } from './content-completion';
export {recordReferralVisit,attributeReferral} from './content-completion';

const uuid=z.string().uuid();
const title=z.string().trim().min(1).max(200);
const text=z.string().trim().min(1).max(10000);
const digest=(s:string)=>createHash('sha256').update(s).digest('hex');
const publicSettingKeys=['brand_name','service_hours','first_response_target','complaint_contact','service_regions'];
const settingKeys=[...publicSettingKeys,'emergency_contact','backup_contact','privacy_retention_days'];

function publicText(...values:string[]) {
  invariant(!/(?:\+?86[\s-]?)?1[3-9]\d{9}/.test(values.join('\n')),'公开内容中包含疑似完整手机号，请去除或脱敏。');
  invariant(!/(身份证号|银行账号|内部成本|采购底价|病历详情|证件号码|匿名反馈原文)/.test(values.join('\n')),'公开内容包含受限信息标识，请重新核对来源和公开范围。');
}
async function publicationAccess(db:Sql,actor:Actor,id:string) {
  const row=(await db.query('SELECT * FROM publications WHERE id=$1 FOR UPDATE',[id])).rows[0];invariant(row,'案例不存在或不可访问。','NOT_FOUND',404);
  await projectAccess(db,actor,row.project_id,'write');return row;
}
async function publicPublication(db:Sql,id:string) {
  const row=(await db.query("SELECT * FROM publications WHERE id=$1 AND status='published'",[id])).rows[0];invariant(row,'这份公开内容暂不可访问。','NOT_FOUND',404);return row;
}
async function approvedSource(db:Sql,actor:Actor,reportId:string) {
  const report=(await db.query('SELECT * FROM reports WHERE id=$1',[reportId])).rows[0];invariant(report,'报告不存在或不可访问。','NOT_FOUND',404);const project=await projectAccess(db,actor,report.project_id,'write');
  invariant(report.status==='approved'&&report.report_type==='publicity'&&report.audience==='public','请先生成并批准面向公众的宣传报告。');
  return {report,project};
}
async function checkAssets(db:Sql,actor:Actor,ids:string[],projectId:string) {
  for(const id of ids){const asset=await assetAccess(db,actor,id);invariant(asset.upload_completed!==false&&asset.scan_status==='ready'&&asset.review_state==='approved'&&asset.rights_confirmed&&asset.status==='active','选中的素材尚未完成检查、审核或授权。');invariant(asset.visibility==='public','选中的素材尚未授权公开。');invariant(!['identity','health','visa','insurance','finance','contract'].includes(asset.purpose),'受限材料不能作为公开案例素材。');invariant(!asset.project_id||asset.project_id===projectId,'不能使用其他项目的素材。');}
}
async function publicCopyable(db:Sql,project:Payload,report:Payload) {
  if(project.business_line!=='corporate_event'||!report.source_plan_revision_id)return [];
  const plan=(await db.query('SELECT items FROM plan_revisions WHERE id=$1 AND project_id=$2',[report.source_plan_revision_id,project.id])).rows[0];
  const items=[];
  for(const item of plan?.items??[]){if(!item.resource_id)continue;const resource=(await db.query("SELECT r.id,rr.name FROM resources r JOIN resource_revisions rr ON rr.id=r.published_revision_id WHERE r.id=$1 AND r.status='published' AND rr.status='approved'",[item.resource_id])).rows[0];if(!resource)continue;items.push({name:resource.name,resource_id:resource.id,day:item.day,start_time:item.start_time,duration_minutes:item.duration_minutes,quantity:'1',unit:item.unit,unit_price_minor:null,confirmed:false,notes:'复制后的数量、价格与档期需重新确认。',locked:false,price_source:'inquiry'});}
  return items;
}
function publicProjection(row:Payload) {
  return {id:row.id,title:row.title,summary:row.summary,body:row.body,business_line:row.business_line,asset_ids:row.asset_ids,copyable_items:row.copyable_items,is_demo:row.is_demo,published_at:row.published_at,information_updated_at:row.reviewed_at||row.published_at,public_details:row.public_details,like_count:Number(row.like_count??0),favorite_count:Number(row.favorite_count??0)};
}
async function threadAccess(db:Sql,actor:Actor|null,id:string) {
  const thread=(await db.query('SELECT * FROM discussion_threads WHERE id=$1',[id])).rows[0];invariant(thread,'讨论不存在或不可访问。','NOT_FOUND',404);
  if(thread.scope==='public')await publicPublication(db,thread.publication_id);else{invariant(actor,'请先登录。','UNAUTHENTICATED',401);const project=await projectAccess(db,actor,thread.project_id);await participantDiscussionAccess(db,actor,project);}
  return thread;
}
function projectOrganizer(actor:Actor,p:Payload){return actor.role==='ops'||p.created_by===actor.id||(actor.role==='client'&&p.customer_org_id===actor.org_id&&['owner','editor','client','approver'].includes(p.member_role));}
async function participantDiscussionAccess(db:Sql,actor:Actor,project:Payload) {
  if(projectOrganizer(actor,project))return;
  invariant((await db.query("SELECT 1 FROM participations WHERE project_id=$1 AND registration_state='confirmed' AND (account_user_id=$2 OR registered_by=$2)",[project.id,actor.id])).rows.length,'这项讨论仅限本活动的参与者与组织者。','FORBIDDEN',403);
}

export async function handleContent(action:string,payload:Payload,ctx:CommandContext):Promise<any|undefined> {
  const {db,actor}=ctx;
  const completion=await handleContentCompletion(action,payload,ctx);if(completion!==undefined)return completion;
  if(action==='publication.review'){
    requireRole(actor,['ops']);const p=z.object({id:uuid,expected_revision:z.number().int(),decision:z.enum(['approved','rejected']),note:z.string().trim().min(10).max(3000)}).strict().parse(payload);const row=await publicationAccess(db,actor,p.id);expectedRevision(row.revision,p.expected_revision);invariant(row.status==='draft','只能审核待发布草稿。');
    await db.query('UPDATE publications SET review_state=$2,review_note=$3,reviewed_by=$4,reviewed_at=now(),revision=revision+1 WHERE id=$1',[p.id,p.decision,p.note,actor.id]);await audit(db,actor,action,p.id,{decision:p.decision,note:p.note});return {id:p.id,review_state:p.decision,revision:row.revision+1};
  }
  if(action==='publication.create') {
    const p=z.object({report_id:uuid,title,summary:text,asset_ids:z.array(uuid).max(30).default([]),authorization_note:text,allow_private_project:z.boolean().default(false),public_details:publicDetailsSchema.optional()}).strict().parse(payload);
    const {report,project}=await approvedSource(db,actor,p.report_id);if(project.business_line!=='corporate_event')invariant(p.allow_private_project,'私人旅行与商务接待默认私密，请明确核对本次公开授权。');
    const sections=z.array(z.object({heading:z.string().max(200),body:z.string().max(20000)}).strict()).max(30).parse(report.sections);publicText(p.title,p.summary,...sections.map(s=>s.body),...Object.values(p.public_details||{}).filter((v):v is string=>typeof v==='string'));await checkAssets(db,actor,p.asset_ids,project.id);
    const token=randomBytes(32).toString('base64url'),id=randomUUID();const copied=await publicCopyable(db,project,report);
    const row=(await db.query('INSERT INTO publications(id,project_id,report_id,created_by,title,summary,body,business_line,token_hash,asset_ids,copyable_items,authorization_note,is_demo,public_details) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *',[id,project.id,report.id,actor.id,p.title,p.summary,JSON.stringify(sections),project.business_line,digest(token),p.asset_ids,JSON.stringify(copied),JSON.stringify({note:p.authorization_note,allow_private_project:p.allow_private_project,authorized_by:actor.id,at:ctx.now}),project.is_demo,JSON.stringify(p.public_details||{})])).rows[0];
    await audit(db,actor,action,id,{report_id:report.id});const {token_hash,...safe}=row;return {...safe,token,path:`/s/${token}`};
  }
  if(action==='publication.publish'||action==='publication.revoke') {
    const p=z.object({id:uuid,expected_revision:z.number().int(),reason:text.optional()}).strict().parse(payload);const row=await publicationAccess(db,actor,p.id);expectedRevision(row.revision,p.expected_revision);
    if(action==='publication.publish'){invariant(row.review_state==='approved','请先完成案例文案和选用素材的公开审核。');invariant(row.status==='draft','只可发布待审核草稿；撤回内容需要创建新的授权版本。');await approvedSource(db,actor,row.report_id);await checkAssets(db,actor,row.asset_ids,row.project_id);publicText(row.title,row.summary,...row.body.map((s:Payload)=>s.body));if(row.asset_ids.length&&!row.is_demo){const consent=(await db.query("SELECT choice FROM consent_records WHERE user_id=$1 AND purpose='media_publication' ORDER BY recorded_at DESC LIMIT 1",[actor.id])).rows[0];invariant(consent?.choice,'请在个人授权设置中确认本次素材公开用途。');}await db.query("UPDATE publications SET status='published',published_at=now(),revision=revision+1 WHERE id=$1",[row.id]);}
    else{invariant(p.reason,'请记录撤回原因。');await db.query("UPDATE publications SET status='revoked',revision=revision+1 WHERE id=$1",[row.id]);}
    await audit(db,actor,action,p.id,{reason:p.reason});return {id:p.id,status:action==='publication.publish'?'published':'revoked',revision:row.revision+1};
  }
  if(action==='publication.clone') {
    const p=z.object({id:uuid,name:title,date:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),end_date:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),scenario:z.string().min(1).max(80).optional(),requirements:z.record(z.string(),z.unknown()).optional(),target_headcount:z.number().int().min(1).max(10000),budget_minor:z.number().int().min(0).optional(),consent_service:z.literal(true),contact:projectContactInputSchema.optional()}).strict().parse(payload);const source=await publicPublication(db,p.id);
    const project=await handleProject('project.create',{name:p.name,business_line:source.business_line,scenario:p.scenario||'case_copy',start_date:p.date,end_date:p.end_date,target_headcount:p.target_headcount,budget_minor:p.budget_minor,requirements:{goals:'根据公开案例重新定制',city:'待确认',...p.requirements,source_publication_id:source.id},consent_service:true,contact:p.contact},ctx);
    const items=[];
    for(const item of source.copyable_items){const resource=item.resource_id?(await db.query("SELECT id FROM resources WHERE id=$1 AND status='published'",[item.resource_id])).rows[0]:null;items.push({...item,id:randomUUID(),resource_id:resource?.id??null,sku_id:null,quantity:'1',unit_price_minor:null,confirmed:false,locked:false,notes:resource?'复制后需要重新询价和确认档期。':'原资源已不可用，请选择替代资源。',price_source:'inquiry'});}
    const plan=items.length?await handleProject('plan.save',{project_id:project.id,title:'复制后的待确认方案',items},ctx):null;return {project,plan,notice:'已创建独立需求，价格、日期和资源需要重新核对。'};
  }
  if(action==='publication.favorite'||action==='publication.reaction') {
    const p=z.object({id:uuid,active:z.boolean()}).strict().parse(payload);if(p.active)await publicPublication(db,p.id);const kind=action.endsWith('favorite')?'favorite':'like';await db.query('INSERT INTO content_reactions(publication_id,user_id,kind,active) VALUES($1,$2,$3,$4) ON CONFLICT(publication_id,user_id,kind) DO UPDATE SET active=EXCLUDED.active',[p.id,actor.id,kind,p.active]);return {id:p.id,kind,active:p.active};
  }
  if(action==='discussion.create') {
    const p=z.object({scope:z.enum(['public','project']),publication_id:uuid.optional(),project_id:uuid.optional(),plan_revision_id:uuid.optional(),item_id:z.string().min(1).max(80).optional(),title,body:text}).strict().parse(payload);
    if(p.scope==='public'){invariant(p.publication_id&&!p.project_id,'公开问答需要关联公开案例。');await publicPublication(db,p.publication_id);}else{invariant(p.project_id&&!p.publication_id,'活动讨论需要关联项目。');const project=await projectAccess(db,actor,p.project_id);await participantDiscussionAccess(db,actor,project);}
    if(p.item_id||p.plan_revision_id){invariant(p.scope==='project'&&p.item_id&&p.plan_revision_id,'安排讨论须同时关联项目、方案和安排编号。');const plan=(await db.query('SELECT items FROM plan_revisions WHERE id=$1 AND project_id=$2',[p.plan_revision_id,p.project_id])).rows[0];invariant(plan?.items.some((i:Payload)=>i.id===p.item_id),'关联安排不存在。');const scopeProject=await projectAccess(db,actor,p.project_id!);invariant(canReadProjectDetails(actor,scopeProject)||scopeProject.active_plan_revision_id===p.plan_revision_id,'这份安排尚未向参与者发布。','FORBIDDEN',403);}
    const id=randomUUID(),messageId=randomUUID();await db.query('INSERT INTO discussion_threads(id,scope,project_id,publication_id,author_id,title,plan_revision_id,item_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[id,p.scope,p.project_id??null,p.publication_id??null,actor.id,p.title,p.plan_revision_id??null,p.item_id??null]);const state=p.scope==='project'||actor.role==='ops'?'visible':'pending';await db.query('INSERT INTO discussion_messages(id,thread_id,author_id,body,moderation_state) VALUES($1,$2,$3,$4,$5)',[messageId,id,actor.id,p.body,state]);return {id,message_id:messageId,moderation_state:state};
  }
  if(action==='discussion.message') {const p=z.object({thread_id:uuid,body:text}).strict().parse(payload);const thread=await threadAccess(db,actor,p.thread_id);return (await db.query('INSERT INTO discussion_messages(id,thread_id,author_id,body,moderation_state) VALUES($1,$2,$3,$4,$5) RETURNING id,thread_id,body,moderation_state,created_at',[randomUUID(),p.thread_id,actor.id,p.body,thread.scope==='project'||actor.role==='ops'?'visible':'pending'])).rows[0];}
  if(action==='discussion.moderate'||action==='discussion.withdraw') {
    const p=z.object({id:uuid,state:z.enum(['visible','hidden','rejected']).optional(),reason:text.optional()}).strict().parse(payload);const row=(await db.query('SELECT * FROM discussion_messages WHERE id=$1 FOR UPDATE',[p.id])).rows[0];invariant(row,'消息不存在。','NOT_FOUND',404);await threadAccess(db,actor,row.thread_id);
    if(action==='discussion.withdraw'){invariant(row.author_id===actor.id,'只能撤回自己的讨论内容。','FORBIDDEN',403);await db.query("UPDATE discussion_messages SET moderation_state='withdrawn' WHERE id=$1",[p.id]);await audit(db,actor,action,p.id,{});return {id:p.id,moderation_state:'withdrawn'};}
    requireRole(actor,['ops']);invariant(p.state&&p.reason,'请填写审核结果及原因。');invariant(row.moderation_state!=='withdrawn','作者已撤回，不能重新显示其内容。');await db.query('UPDATE discussion_messages SET moderation_state=$2,moderation_reason=$3 WHERE id=$1',[p.id,p.state,p.reason]);await audit(db,actor,action,p.id,{state:p.state,reason:p.reason});return {id:p.id,moderation_state:p.state};
  }
  if(action==='poll.create') {
    const p=z.object({project_id:uuid,title,options:z.array(z.string().trim().min(1).max(200)).min(2).max(8),closes_at:z.string().datetime(),result_visibility:z.enum(['participants','organizers']).default('participants')}).strict().parse(payload);const project=await projectAccess(db,actor,p.project_id);invariant(projectOrganizer(actor,project),'只有项目组织者可以创建活动投票。','FORBIDDEN',403);invariant(new Set(p.options).size===p.options.length,'投票选项不能重复。');invariant(new Date(p.closes_at)>new Date(),'截止时间需要晚于当前时间。');return (await db.query('INSERT INTO polls(id,project_id,created_by,title,options,closes_at,result_visibility) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *',[randomUUID(),p.project_id,actor.id,p.title,JSON.stringify(p.options),p.closes_at,p.result_visibility])).rows[0];
  }
  if(action==='poll.vote') {
    const p=z.object({id:uuid,participation_id:uuid,option_index:z.number().int().min(0).max(7)}).strict().parse(payload);const poll=(await db.query('SELECT * FROM polls WHERE id=$1 FOR UPDATE',[p.id])).rows[0];invariant(poll,'投票不存在。','NOT_FOUND',404);await projectAccess(db,actor,poll.project_id);invariant(new Date(poll.closes_at)>new Date(),'投票已经截止。');invariant(p.option_index<poll.options.length,'投票选项无效。');
    const participation=(await db.query('SELECT p.* FROM participations p JOIN person_profiles person ON person.id=p.person_id WHERE p.id=$1 AND p.project_id=$2 AND p.registration_state=\'confirmed\' AND (p.account_user_id=$3 OR p.registered_by=$3 OR person.owner_user_id=$3)',[p.participation_id,poll.project_id,actor.id])).rows[0];invariant(participation,'没有本次投票的参与资格或代理权限。','FORBIDDEN',403);
    await db.query('INSERT INTO poll_votes(poll_id,participation_id,option_index) VALUES($1,$2,$3) ON CONFLICT(poll_id,participation_id) DO UPDATE SET option_index=EXCLUDED.option_index,updated_at=now()',[poll.id,participation.id,p.option_index]);return {poll_id:poll.id,participation_id:participation.id,option_index:p.option_index,notice:'偏好已记录，正式安排仍由授权确认人决定。'};
  }
  if(action==='consent.save') {
    const p=z.object({purpose:z.enum(['service','media_publication','marketing','activity_notification']),choice:z.boolean(),policy_version:z.string().min(1).max(100)}).strict().parse(payload);const row=(await db.query('INSERT INTO consent_records(id,user_id,purpose,policy_version,choice) VALUES($1,$2,$3,$4,$5) RETURNING *',[randomUUID(),actor.id,p.purpose,p.policy_version,p.choice])).rows[0];
    if(p.purpose==='media_publication'&&!p.choice){await db.query("UPDATE publications SET status='revoked',revision=revision+1 WHERE created_by=$1 AND status='published'",[actor.id]);await db.query("UPDATE media_assets SET status='revoked' WHERE owner_id=$1 AND visibility='public'",[actor.id]);}
    await audit(db,actor,action,row.id,{purpose:p.purpose,choice:p.choice});return row;
  }
  if(action==='privacy.request') {const p=z.object({request_type:z.enum(['access','delete','withdraw']),notes:z.string().max(5000).default('')}).strict().parse(payload);return (await db.query('INSERT INTO privacy_requests(id,user_id,request_type,notes) VALUES($1,$2,$3,$4) RETURNING *',[randomUUID(),actor.id,p.request_type,p.notes])).rows[0];}
  if(action==='privacy.respond') {requireRole(actor,['ops']);const p=z.object({id:uuid,status:z.enum(['processing','resolved']),response:text}).strict().parse(payload);const row=(await db.query('UPDATE privacy_requests SET status=$2,response=$3 WHERE id=$1 RETURNING *',[p.id,p.status,p.response])).rows[0];invariant(row,'资料请求不存在。','NOT_FOUND',404);await audit(db,actor,action,p.id,{status:p.status});return row;}
  if(action==='settings.save') {
    requireRole(actor,['ops']);const p=z.object({key:z.string(),value:z.unknown(),expected_revision:z.number().int().optional()}).strict().parse(payload);invariant(settingKeys.includes(p.key),'该配置项不能通过此界面修改。');invariant(!['service_hours','complaint_contact','emergency_contact','backup_contact','first_response_target'].includes(p.key),'此服务信息需在运营内容与发布版本中编制、审核并发布，不能即时覆盖。');
    const value=p.key==='service_regions'?z.array(z.string().min(1).max(100)).max(100).parse(p.value):p.key==='privacy_retention_days'?z.number().int().min(1).max(3650).parse(p.value):z.string().max(1000).parse(p.value);
    const old=(await db.query('SELECT * FROM operational_settings WHERE key=$1 FOR UPDATE',[p.key])).rows[0];if(old)expectedRevision(old.revision,p.expected_revision);
    const row=(await db.query('INSERT INTO operational_settings(key,value,updated_by) VALUES($1,$2,$3) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_by=EXCLUDED.updated_by,updated_at=now(),revision=operational_settings.revision+1 RETURNING *',[p.key,JSON.stringify(value),actor.id])).rows[0];await audit(db,actor,action,p.key,{});return row;
  }
  return undefined;
}

export async function readContent(db:Sql,actor:Actor|null,projectId?:string):Promise<Record<string,unknown>> {
 db=ensureListContext(db,actor);
  if(projectId){invariant(actor,'请先登录。','UNAUTHENTICATED',401);await projectAccess(db,actor,projectId);}
  const scoped=new Map<string,Payload|null>();
  async function accessible(id:string){if(!actor)return null;if(scoped.has(id))return scoped.get(id)!;try{const p=await projectAccess(db,actor,id);scoped.set(id,p);return p}catch(e){if(e instanceof DomainError&&[403,404].includes(e.status)){scoped.set(id,null);return null}throw e}}
  const all=(await listQuery(db,'publications',`SELECT p.*,(SELECT count(*) FROM content_reactions r WHERE r.publication_id=p.id AND kind='like' AND active) AS like_count,(SELECT count(*) FROM content_reactions r WHERE r.publication_id=p.id AND kind='favorite' AND active) AS favorite_count FROM publications p WHERE (p.status='published' OR (($1::uuid IS NULL OR p.project_id=$1) AND ($2::boolean OR p.created_by=$3) AND EXISTS(SELECT 1 FROM projects scoped WHERE scoped.id=p.project_id AND ${actor?resourceProjectScope(actor,'scoped','$3'):'false'} AND ($2::boolean OR scoped.created_by=$3 OR EXISTS(SELECT 1 FROM project_members access_member WHERE access_member.project_id=scoped.id AND access_member.user_id=$3 AND access_member.status='active' AND (access_member.expires_at IS NULL OR access_member.expires_at>now())))))) ORDER BY p.created_at DESC LIMIT 100`,[projectId??null,actor?.role==='ops',actor?.id??null])).rows;
  const publications:Payload[]=[];for(const row of all){if(actor&&(actor.role==='ops'||actor.id===row.created_by)&&await accessible(row.project_id)){const {token_hash,...safe}=row;publications.push(safe);}else if(row.status==='published')publications.push(publicProjection(row));}
  const favorites=actor?(await db.query("SELECT r.publication_id,r.kind,r.active FROM content_reactions r JOIN publications p ON p.id=r.publication_id WHERE r.user_id=$1 AND r.active AND p.status='published'",[actor.id])).rows:[];
  const eligibleProject=(column:string)=>`EXISTS(SELECT 1 FROM projects pr LEFT JOIN project_members m ON m.project_id=pr.id AND m.user_id=$3 AND m.status='active' AND (m.expires_at IS NULL OR m.expires_at>now()) WHERE pr.id=${column} AND ${actor?resourceProjectScope(actor,'pr','$3'):'false'} AND (pr.created_by=$3 OR (m.user_id IS NOT NULL AND (($4::boolean AND pr.customer_org_id=$5 AND m.role IN ('owner','editor','client','approver')) OR EXISTS(SELECT 1 FROM participations part WHERE part.project_id=pr.id AND part.registration_state='confirmed' AND (part.account_user_id=$3 OR part.registered_by=$3))))))`;
  const candidates=(await listQuery(db,'discussionThreads',`SELECT t.id,t.scope,t.project_id,t.publication_id,t.title,t.created_at,t.plan_revision_id,t.item_id FROM discussion_threads t LEFT JOIN publications p ON p.id=t.publication_id WHERE (t.scope='public' AND p.status='published' AND ($2::boolean OR t.author_id=$3 OR EXISTS(SELECT 1 FROM discussion_messages dm WHERE dm.thread_id=t.id AND dm.moderation_state='visible'))) OR (t.scope='project' AND ($1::uuid IS NULL OR t.project_id=$1) AND ($2::boolean OR ${eligibleProject('t.project_id')}) AND EXISTS(SELECT 1 FROM projects scoped WHERE scoped.id=t.project_id AND ${actor?resourceProjectScope(actor,'scoped','$3'):'false'})) ORDER BY t.created_at DESC LIMIT 100`,[projectId??null,actor?.role==='ops',actor?.id??null,actor?.role==='client',actor?.org_id??null])).rows;
  const discussionThreads:Payload[]=[];for(const thread of candidates){const p=thread.scope==='project'?await accessible(thread.project_id):null;if(thread.scope==='project'&&!p)continue;discussionThreads.push(thread);if(thread.plan_revision_id&&thread.item_id&&p&&actor&&(canReadProjectDetails(actor,p)||p.active_plan_revision_id===thread.plan_revision_id)){const plan=(await db.query('SELECT items FROM plan_revisions WHERE id=$1',[thread.plan_revision_id])).rows[0];thread.item_name=plan?.items.find((i:Payload)=>i.id===thread.item_id)?.name??null;}}
  const threadIds=isListTarget(db,'discussionMessages')?await listSourceIds(db,'discussionThreads'):[];
  const discussionMessages=threadIds.length?(await listQuery(db,'discussionMessages',`SELECT m.id,m.thread_id,u.name AS display_name,(m.author_id=$2) AS can_withdraw,m.body,m.moderation_state,m.moderation_reason,m.created_at FROM discussion_messages m JOIN users u ON u.id=m.author_id WHERE m.thread_id=ANY($1::uuid[]) AND m.moderation_state<>'withdrawn' AND (m.moderation_state='visible' OR m.author_id=$2 OR $3::boolean) ORDER BY m.created_at LIMIT 300`,[threadIds,actor?.id??null,actor?.role==='ops'])).rows:[];
  const polls:Payload[]=[];
  if(actor){const rows=(await listQuery(db,'polls',`SELECT p.* FROM polls p WHERE ($1::uuid IS NULL OR p.project_id=$1) AND ($2::boolean OR ${eligibleProject('p.project_id')}) AND EXISTS(SELECT 1 FROM projects scoped WHERE scoped.id=p.project_id AND ${resourceProjectScope(actor,'scoped','$3')}) ORDER BY created_at DESC LIMIT 50`,[projectId??null,actor.role==='ops',actor.id,actor.role==='client',actor.org_id])).rows;
    for(const row of rows){const project=await accessible(row.project_id);if(!project)continue;const canManage=projectOrganizer(actor,project);const canSee=row.result_visibility==='participants'||canManage;const counts=canSee?(await db.query('SELECT option_index,count(*) AS n FROM poll_votes WHERE poll_id=$1 GROUP BY option_index',[row.id])).rows:[];const mine=(await db.query('SELECT v.participation_id,v.option_index FROM poll_votes v JOIN participations p ON p.id=v.participation_id WHERE v.poll_id=$1 AND (p.account_user_id=$2 OR p.registered_by=$2)',[row.id,actor.id])).rows;polls.push({...row,can_manage:canManage,closed:new Date(row.closes_at)<=new Date(),results:canSee?row.options.map((_:unknown,i:number)=>Number(counts.find(c=>c.option_index===i)?.n??0)):null,my_votes:mine});}}
  const consents=actor?(await db.query('SELECT DISTINCT ON(purpose) purpose,choice,policy_version,recorded_at FROM consent_records WHERE user_id=$1 ORDER BY purpose,recorded_at DESC',[actor.id])).rows:[];
  const privacyRequests=actor?(await listQuery(db,'privacyRequests','SELECT * FROM privacy_requests WHERE user_id=$1 OR $2::boolean ORDER BY created_at DESC LIMIT 100',[actor.id,actor.role==='ops'])).rows:[];
  const settings=(await db.query('SELECT key,value,revision FROM operational_settings WHERE key=ANY($1::text[]) ORDER BY key',[actor?.role==='ops'?settingKeys:publicSettingKeys])).rows;
  return {publications,favorites,discussionThreads,discussionMessages,polls,consents,privacyRequests,settings,...(isListTarget(db,'savedItems','contentReports','referralLinks')?await readContentCompletion(db,actor):{})};
}

export async function readSharedPublication(db:Sql,token:string) {
  invariant(token.length>=20&&token.length<=100,'这份分享暂不可访问。','NOT_FOUND',404);const row=(await db.query("SELECT * FROM publications WHERE token_hash=$1 AND status='published'",[digest(token)])).rows[0];invariant(row,'这份分享暂不可访问。','NOT_FOUND',404);return publicProjection(row);
}
