import {ensureListContext,listQuery,listSourceIds,isListTarget} from './paging';
import { resourceProjectScope } from './resources-project-scope';
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { audit, projectAccess } from './access';
import { Actor, CommandContext, expectedRevision, invariant, Payload, requireRole, Sql } from './contracts';
import { handleParticipationImport, readParticipationImports } from './participation-import';
import { handleParticipationCompletion,readParticipationCompletion } from './participation-completion';
export { maintainParticipation,feedbackExport } from './participation-completion';

const uuid=z.string().uuid();
const text=z.string().trim().min(1).max(5000);
const digest=(value:string)=>createHash('sha256').update(value).digest('hex');
const registration=z.object({project_id:uuid.optional(),token:z.string().min(20).max(100).optional(),person_id:uuid.optional(),name:z.string().trim().min(1).max(100),age_band:z.enum(['adult','child','senior']).default('adult'),relationship:z.enum(['self','child','family']).default('self'),guardian_consent:z.boolean().default(false)}).strict();

function organizer(actor:Actor,project:Payload) {
  return actor.role==='ops'||project.created_by===actor.id||(actor.role==='client'&&actor.org_id===project.customer_org_id&&['owner','editor','client','approver'].includes(project.member_role));
}
async function managedProject(db:Sql,actor:Actor,id:string) {
  const p=await projectAccess(db,actor,id,'read');invariant(organizer(actor,p),'这项操作需要项目组织者权限。','FORBIDDEN',403);return p;
}
async function participationAccess(db:Sql,actor:Actor,id:string,allowOrganizer=false) {
  const row=(await db.query(`SELECT p.*,s.name,s.age_band,s.relationship,s.owner_user_id FROM participations p JOIN person_profiles s ON s.id=p.person_id WHERE p.id=$1 FOR UPDATE OF p`,[id])).rows[0];
  invariant(row,'参与记录不存在或不可访问。','NOT_FOUND',404);const project=await projectAccess(db,actor,row.project_id,'read');
  invariant(row.registered_by===actor.id||row.account_user_id===actor.id||row.owner_user_id===actor.id||(allowOrganizer&&organizer(actor,project)),'不能操作他人的参与记录。','FORBIDDEN',403);return {row,project};
}

export async function handleParticipation(action:string,payload:Payload,ctx:CommandContext):Promise<any|undefined> {
  const {db,actor}=ctx;
  const completion=await handleParticipationCompletion(action,payload,ctx);if(completion!==undefined)return completion;
  const imported=await handleParticipationImport(action,payload,ctx,handleParticipation);if(imported!==undefined)return imported;
  if(action==='participation.invite') {
    const p=z.object({project_id:uuid,expires_days:z.number().int().min(1).max(90).default(14)}).strict().parse(payload);await managedProject(db,actor,p.project_id);
    const token=randomBytes(32).toString('base64url'),expires=new Date(Date.now()+p.expires_days*86400000).toISOString(),id=randomUUID();
    await db.query('INSERT INTO participation_invitations(id,project_id,token_hash,expires_at,created_by) VALUES($1,$2,$3,$4,$5)',[id,p.project_id,digest(token),expires,actor.id]);await audit(db,actor,action,id,{project_id:p.project_id});return {id,path:`/join/${token}`,token,expires_at:expires};
  }
  if(action==='participation.invite.revoke') {
    const p=z.object({id:uuid}).strict().parse(payload);const inv=(await db.query('SELECT * FROM participation_invitations WHERE id=$1',[p.id])).rows[0];invariant(inv,'邀请不存在。','NOT_FOUND',404);await managedProject(db,actor,inv.project_id);await db.query('UPDATE participation_invitations SET status=\'revoked\' WHERE id=$1',[p.id]);return {id:p.id,status:'revoked'};
  }
  if(action==='participation.register'||action==='participation.join') {
    const p=registration.parse(payload);let projectId=p.project_id;
    if(action==='participation.join') {invariant(p.token,'请使用有效活动邀请。');const inv=(await db.query('SELECT project_id FROM participation_invitations WHERE token_hash=$1 AND status=\'active\' AND expires_at>now()',[digest(p.token)])).rows[0];invariant(inv,'活动邀请已过期或不可用。','INVITATION_UNAVAILABLE',403);projectId=inv.project_id;}
    else {invariant(projectId,'请选择活动项目。');await projectAccess(db,actor,projectId,'read');}
    invariant(projectId,'活动项目不存在。');const project=(await db.query('SELECT * FROM projects WHERE id=$1 FOR UPDATE',[projectId])).rows[0];invariant(project&&!['closed','cancelled'].includes(project.stage),'当前活动已结束或取消，暂不接受报名。');
    invariant(p.age_band!=='child'||(p.relationship!=='self'&&p.guardian_consent),'儿童报名需要授权监护人代登记并确认监护关系。');
    let person;
    if(p.person_id){person=(await db.query('SELECT * FROM person_profiles WHERE id=$1 AND owner_user_id=$2',[p.person_id,actor.id])).rows[0];invariant(person,'同行人不存在或没有代登记权限。','FORBIDDEN',403);}
    else if(p.relationship==='self')person=(await db.query('SELECT * FROM person_profiles WHERE owner_user_id=$1 AND relationship=\'self\'',[actor.id])).rows[0];
    if(!person)person=(await db.query('INSERT INTO person_profiles(id,owner_user_id,name,age_band,relationship,guardian_consent) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',[randomUUID(),actor.id,p.name,p.age_band,p.relationship,p.guardian_consent])).rows[0];
    invariant(person.age_band!=='child'||person.guardian_consent,'需要先由监护人确认代登记关系。');
    const existing=(await db.query('SELECT * FROM participations WHERE project_id=$1 AND person_id=$2',[projectId,person.id])).rows[0];
    if(existing&&existing.registration_state!=='cancelled')return {...existing,name:person.name};
    const count=Number((await db.query('SELECT count(*) AS n FROM participations WHERE project_id=$1 AND registration_state=\'confirmed\'',[projectId])).rows[0].n);
    const state=project.target_headcount>0&&count>=project.target_headcount?'waitlisted':'confirmed';
    let result;
    if(existing)result=(await db.query('UPDATE participations SET registration_state=$2,attendance_state=\'not_arrived\',checked_in_at=NULL,checked_in_by=NULL,revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *',[existing.id,state])).rows[0];
    else result=(await db.query('INSERT INTO participations(id,project_id,person_id,account_user_id,registered_by,registration_state) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',[randomUUID(),projectId,person.id,person.relationship==='self'?actor.id:null,actor.id,state])).rows[0];
    await db.query(`INSERT INTO project_members(project_id,user_id,party_org_id,role,status) VALUES($1,$2,NULL,'participant','active') ON CONFLICT(project_id,user_id) DO NOTHING`,[projectId,actor.id]);
    await audit(db,actor,action,result.id,{project_id:projectId,registration_state:state});return {...result,name:person.name};
  }
  if(action==='participation.cancel') {
    const p=z.object({id:uuid,expected_revision:z.number().int(),reason:text}).strict().parse(payload);const {row}=await participationAccess(db,actor,p.id,true);await db.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE',[row.project_id]);expectedRevision(row.revision,p.expected_revision);invariant(row.attendance_state!=='checked_in','已签到人员的更正需联系工作人员核对，不能直接取消。');
    const result=(await db.query('UPDATE participations SET registration_state=\'cancelled\',cancel_reason=$2,revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *',[p.id,p.reason])).rows[0];
    if(row.registration_state==='confirmed'){const next=(await db.query('SELECT id FROM participations WHERE project_id=$1 AND registration_state=\'waitlisted\' ORDER BY created_at,id LIMIT 1 FOR UPDATE',[row.project_id])).rows[0];if(next)await db.query('UPDATE participations SET registration_state=\'confirmed\',revision=revision+1,updated_at=now() WHERE id=$1',[next.id]);}
    if(row.registration_state==='confirmed'&&(await db.query("SELECT 1 FROM purchase_orders WHERE project_id=$1 AND status IN ('approved','sent','accepted','completed') LIMIT 1",[row.project_id])).rows.length)await db.query('INSERT INTO participation_cancellation_reviews(id,project_id,participation_id,participation_revision,reason) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',[randomUUID(),row.project_id,row.id,result.revision,p.reason]);
    await audit(db,actor,action,p.id,{reason:p.reason,procurement_requires_review:true});return {...result,notice:'报名资格已处理；已有采购安排时已创建退改核对事项，不自动改订单或退款。'};
  }
  if(action==='participation.checkin.code') {
    const p=z.object({project_id:uuid}).strict().parse(payload);await managedProject(db,actor,p.project_id);const code=String(randomInt(100000,1000000)),expires=new Date(Date.now()+5*60000).toISOString();
    await db.query('DELETE FROM participation_checkin_codes WHERE project_id=$1',[p.project_id]);await db.query('INSERT INTO participation_checkin_codes(id,project_id,code_hash,expires_at,created_by) VALUES($1,$2,$3,$4,$5)',[randomUUID(),p.project_id,digest(`${p.project_id}:${code}`),expires,actor.id]);return {code,expires_at:expires};
  }
  if(action==='participation.checkin') {
    const p=z.object({id:uuid,code:z.string().regex(/^\d{6}$/).optional(),manual_reason:text.optional(),operation_id:uuid.optional()}).strict().parse(payload);const {row,project}=await participationAccess(db,actor,p.id,true);invariant(row.registration_state==='confirmed','只有已确认报名人员可以签到。');
    if(p.operation_id){const previous=(await db.query('SELECT * FROM participation_checkin_operations WHERE id=$1',[p.operation_id])).rows[0];invariant(!previous||(previous.user_id===actor.id&&previous.participation_id===row.id),'同步操作与原始签到记录不一致。','IDEMPOTENCY_CONFLICT',409);}
    if(row.attendance_state==='checked_in')return row;
    if(p.manual_reason){invariant(organizer(actor,project),'人工签到需要项目组织者权限。','FORBIDDEN',403);}
    else{invariant((await db.query("SELECT 1 FROM users WHERE id=$1 AND status='active' AND phone_verified_at IS NOT NULL",[actor.id])).rows.length,'请先完成账户手机号验证，再使用现场签到码。','PHONE_VERIFICATION_REQUIRED',403);invariant(p.code,'请输入活动现场的有效签到码。');const valid=(await db.query('SELECT id FROM participation_checkin_codes WHERE project_id=$1 AND code_hash=$2 AND expires_at>now()',[row.project_id,digest(`${row.project_id}:${p.code}`)])).rows[0];invariant(valid,'签到码无效或已过期，请获取现场新码。','CHECKIN_CODE_INVALID',422);}
    const result=(await db.query('UPDATE participations SET attendance_state=\'checked_in\',checked_in_at=now(),checked_in_by=$2,checkin_reason=$3,revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *',[p.id,actor.id,p.manual_reason??'现场活动码验证'])).rows[0];if(p.operation_id)await db.query('INSERT INTO participation_checkin_operations(id,user_id,participation_id) VALUES($1,$2,$3)',[p.operation_id,actor.id,row.id]);await audit(db,actor,action,p.id,{manual:!!p.manual_reason});return result;
  }
  if(action==='feedback.submit') {
    const p=z.object({participation_id:uuid,type:z.enum(['internal_survey','service_review']),visibility_mode:z.enum(['named','organizer_anonymous']),rating:z.number().int().min(1).max(5),body:text}).strict().parse(payload);const {row}=await participationAccess(db,actor,p.participation_id);invariant(row.registration_state==='confirmed','反馈需要有效的活动参与资格。');
    const existing=(await db.query('SELECT f.* FROM feedback_responses f JOIN feedback_identity_links l ON l.feedback_id=f.id WHERE l.participation_id=$1 AND l.feedback_type=$2 FOR UPDATE OF f',[row.id,p.type])).rows[0];let result;
    if(existing){await db.query('INSERT INTO feedback_history(id,feedback_id,revision,body,rating) VALUES($1,$2,$3,$4,$5)',[randomUUID(),existing.id,existing.revision,existing.body,existing.rating]);result=(await db.query('UPDATE feedback_responses SET body=$2,rating=$3,visibility_mode=$4,display_name=$5,revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *',[existing.id,p.body,p.rating,p.visibility_mode,p.visibility_mode==='named'?row.name:null])).rows[0];}
    else{result=(await db.query('INSERT INTO feedback_responses(id,project_id,type,visibility_mode,display_name,rating,body) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *',[randomUUID(),row.project_id,p.type,p.visibility_mode,p.visibility_mode==='named'?row.name:null,p.rating,p.body])).rows[0];await db.query('INSERT INTO feedback_identity_links(feedback_id,participation_id,feedback_type,created_by) VALUES($1,$2,$3,$4)',[result.id,row.id,p.type,actor.id]);}
    // Anonymous author identity is deliberately absent from normal audit events and all DTOs.
    if(p.visibility_mode==='named')await audit(db,actor,action,result.id,{type:p.type});
    return {...result,notice:p.visibility_mode==='organizer_anonymous'?'本反馈对组织者匿名。平台按受限权限保留参与资格记录。':undefined};
  }
  if(action==='feedback.reply') {
    const p=z.object({id:uuid,body:text}).strict().parse(payload);const feedback=(await db.query('SELECT * FROM feedback_responses WHERE id=$1',[p.id])).rows[0];invariant(feedback,'反馈不存在。','NOT_FOUND',404);await managedProject(db,actor,feedback.project_id);
    const result=(await db.query('UPDATE feedback_responses SET reply=$2,processing_state=CASE WHEN processing_state=\'unreviewed\' THEN \'acknowledged\' ELSE processing_state END,revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *',[p.id,p.body])).rows[0];await audit(db,actor,action,p.id,{});return result;
  }
  if(action==='feedback.moderate') {
    requireRole(actor,['ops']);const p=z.object({id:uuid,state:z.enum(['visible','hidden']),reason:text,policy_basis:z.enum(['personal_data','spam','threats','unlawful_content','restored_after_review'])}).strict().parse(payload);
    const feedback=(await db.query('SELECT * FROM feedback_responses WHERE id=$1',[p.id])).rows[0];invariant(feedback,'反馈不存在。','NOT_FOUND',404);await projectAccess(db,actor,feedback.project_id);invariant(feedback.type==='service_review','内部调查保留用于复盘，不使用公开评价审核功能隐藏。');
    invariant(p.state!=='hidden'||p.policy_basis!=='restored_after_review','请选择实际违反的内容规则，不能仅因评价负面而隐藏。');
    const result=(await db.query('UPDATE feedback_responses SET status=$2,moderation_reason=$3,moderation_basis=$4,revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *',[p.id,p.state,p.reason,p.policy_basis])).rows[0];await audit(db,actor,action,p.id,{policy_basis:p.policy_basis,reason:p.reason});return result;
  }
  return undefined;
}

export async function readParticipation(db:Sql,actor:Actor,projectId?:string):Promise<Record<string,unknown>> {
 db=ensureListContext(db,actor);
  let project:Payload|undefined;
  if(projectId)project=await projectAccess(db,actor,projectId,'read');
  const manager=actor.role==='ops'||!!project&&organizer(actor,project);
  const participations=(await listQuery(db,'participations',`SELECT p.id,p.project_id,p.person_id,s.name,s.age_band,s.relationship,p.account_user_id,p.registered_by,p.registration_state,p.attendance_state,p.checked_in_at,p.preferences,p.revision,p.created_at
    FROM participations p JOIN person_profiles s ON s.id=p.person_id JOIN projects pr ON pr.id=p.project_id
    WHERE ${resourceProjectScope(actor,'pr','$3')} AND ($1::uuid IS NULL OR p.project_id=$1) AND
    ($2::boolean OR p.registered_by=$3 OR p.account_user_id=$3 OR (pr.created_by=$3) OR ($4::boolean AND pr.customer_org_id=$5 AND EXISTS(SELECT 1 FROM project_members pm WHERE pm.project_id=p.project_id AND pm.user_id=$3 AND pm.status='active' AND (pm.expires_at IS NULL OR pm.expires_at>now()) AND pm.role IN ('owner','editor','client','approver'))))
    ORDER BY p.created_at LIMIT 100`,[projectId??null,actor.role==='ops',actor.id,actor.role==='client',actor.org_id])).rows;
  const people=(await listQuery(db,'people','SELECT id,name,age_band,relationship,guardian_consent FROM person_profiles WHERE owner_user_id=$1 ORDER BY created_at LIMIT 100',[actor.id])).rows;
  // Identity table is used only inside authorization predicate; it is never selected into output.
  const feedback=(await listQuery(db,'feedback',`SELECT f.id,f.project_id,f.type,f.visibility_mode,f.display_name,f.rating,f.body,f.status,f.reply,f.processing_state,f.revision,f.created_at,f.updated_at FROM feedback_responses f JOIN projects visible_project ON visible_project.id=f.project_id
    WHERE ${resourceProjectScope(actor,'visible_project','$3')} AND ($1::uuid IS NULL OR f.project_id=$1) AND ($2::boolean OR
    EXISTS(SELECT 1 FROM projects p JOIN project_members pm ON pm.project_id=p.id WHERE p.id=f.project_id AND pm.user_id=$3 AND pm.status='active' AND (pm.expires_at IS NULL OR pm.expires_at>now()) AND (p.created_by=$3 OR ($4::boolean AND p.customer_org_id=$5 AND pm.role IN ('owner','editor','client','approver')))) OR
    EXISTS(SELECT 1 FROM feedback_identity_links l WHERE l.feedback_id=f.id AND l.created_by=$3)) ORDER BY f.created_at DESC LIMIT 100`,[projectId??null,actor.role==='ops',actor.id,actor.role==='client',actor.org_id])).rows;
  const complaints=(await listQuery(db,'complaints',`SELECT id,project_id,subject,body,urgent,status,owner_id,response,ticket_number,response_due_at,first_responded_at,revision,created_at,updated_at FROM complaints WHERE EXISTS(SELECT 1 FROM projects visible_project WHERE visible_project.id=complaints.project_id AND ${resourceProjectScope(actor,'visible_project','$3')}) AND ($1::uuid IS NULL OR project_id=$1) AND ($2::boolean OR created_by=$3) ORDER BY created_at DESC LIMIT 100`,[projectId??null,actor.role==='ops',actor.id])).rows;
  const activityInvitations=projectId&&manager?(await listQuery(db,'activityInvitations','SELECT id,project_id,status,expires_at,created_at FROM participation_invitations WHERE project_id=$1 ORDER BY created_at DESC LIMIT 20',[projectId])).rows:[];
  let participationCounts=null;
  if(projectId&&manager){const count=(await db.query(`SELECT count(*) FILTER(WHERE registration_state='confirmed') AS registered_headcount,count(*) FILTER(WHERE attendance_state='checked_in' AND registration_state='confirmed') AS attended_headcount FROM participations WHERE project_id=$1`,[projectId])).rows[0];const basis=(await db.query('SELECT billable_headcount,quote_revision_id FROM participation_billing_basis WHERE project_id=$1 ORDER BY created_at DESC LIMIT 1',[projectId])).rows[0];participationCounts={target_headcount:project!.target_headcount,registered_headcount:Number(count.registered_headcount),attended_headcount:Number(count.attended_headcount),billable_headcount:basis?.billable_headcount??null,billable_quote_revision_id:basis?.quote_revision_id??null};}
  return {participations,people,feedback,complaints,activityInvitations,participationCounts,...await readParticipationImports(db,actor,projectId),...(isListTarget(db,'feedback','feedbackImprovements','complaintEvents','cancellationReviews')?await readParticipationCompletion(db,actor,projectId,feedback,complaints):{})};
}

export async function seedParticipation(db:Sql) {
  const user='10000000-0000-4000-8000-000000000004',project='30000000-0000-4000-8000-000000000001',person='60000000-0000-4000-8000-000000000001',participation='61000000-0000-4000-8000-000000000001';
  if(!(await db.query('SELECT id FROM users WHERE id=$1',[user])).rows.length||!(await db.query('SELECT id FROM projects WHERE id=$1',[project])).rows.length)return;
  const displayName=(await db.query('SELECT name FROM users WHERE id=$1',[user])).rows[0].name;
  await db.query('INSERT INTO person_profiles(id,owner_user_id,name,age_band,relationship) VALUES($1,$2,$3,\'adult\',\'self\') ON CONFLICT DO NOTHING',[person,user,displayName]);
  await db.query('INSERT INTO participations(id,project_id,person_id,account_user_id,registered_by,registration_state) VALUES($1,$2,$3,$4,$4,\'confirmed\') ON CONFLICT DO NOTHING',[participation,project,person,user]);
  await db.query('INSERT INTO project_members(project_id,user_id,party_org_id,role,status) VALUES($1,$2,NULL,\'participant\',\'active\') ON CONFLICT DO NOTHING',[project,user]);
}
