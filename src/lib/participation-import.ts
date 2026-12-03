import {ensureListContext,listQuery,listSourceIds} from './paging';
import { resourceProjectScope } from './resources-project-scope';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { audit, projectAccess } from './access';
import { phoneLookup } from './auth';
import { Actor, CommandContext, CommandHandler, expectedRevision, invariant, Payload, Sql } from './contracts';

const uuid=z.string().uuid();
const rosterRow=z.object({name:z.string().trim().min(1).max(100),phone:z.string().regex(/^\+?[0-9]{7,16}$/),age_band:z.enum(['adult','child','senior']).default('adult'),relationship:z.enum(['self','child','family']).default('self')}).strict();
const manager=(actor:Actor,p:Payload)=>actor.role==='ops'||p.created_by===actor.id||(actor.role==='client'&&['owner','editor','client','approver'].includes(p.member_role)&&p.customer_org_id===actor.org_id);
const safeJob=(job:Payload)=>({...job,rows:job.rows.map(({target_phone_hash,...row}:Payload)=>row)});

export async function handleParticipationImport(action:string,payload:Payload,ctx:CommandContext,dispatch:CommandHandler):Promise<any|undefined> {
  const {db,actor}=ctx;
  if(action==='participation.import.preview') {
    const p=z.object({project_id:uuid,rows:z.array(z.record(z.string(),z.unknown())).min(1).max(200)}).strict().parse(payload);const project=await projectAccess(db,actor,p.project_id);invariant(manager(actor,project),'导入名单需要项目组织者权限。','FORBIDDEN',403);invariant(!['closed','cancelled'].includes(project.stage),'已经结束的活动不能导入新名单。');
    const seen=new Set<string>(),rows=[];
    for(let i=0;i<p.rows.length;i++) {
      const parsed=rosterRow.safeParse(p.rows[i]);const source=parsed.success?parsed.data:p.rows[i];const phone=typeof source.phone==='string'?source.phone:'';const validPhone=/^\+?[0-9]{7,16}$/.test(phone);const phoneHash=validPhone?phoneLookup(phone):null;
      const row={row:i+1,name:typeof source.name==='string'?source.name.trim().slice(0,100):'',phone_mask:validPhone?`${phone.slice(0,3)}****${phone.slice(-4)}`:'号码格式待更正',target_phone_hash:phoneHash,age_band:source.age_band??'adult',relationship:source.relationship??'self',errors:parsed.success?[]:parsed.error.issues.map(e=>`${e.path.join('.')}: ${e.message}`)};
      if(row.age_band==='child'&&row.relationship==='self')row.errors.push('儿童需填写监护人手机号，并以 child 或 family 关系待认领');
      const key=`${phoneHash}:${row.relationship==='self'?'self':row.name+':'+row.relationship}`;if(seen.has(key))row.errors.push('本批次人员记录重复');seen.add(key);rows.push(row);
    }
    const job=(await db.query('INSERT INTO participation_import_jobs(id,project_id,created_by,rows) VALUES($1,$2,$3,$4) RETURNING *',[randomUUID(),p.project_id,actor.id,JSON.stringify(rows)])).rows[0];await audit(db,actor,action,job.id,{project_id:p.project_id,rows:rows.length});return safeJob(job);
  }
  if(action==='participation.import.commit') {
    const p=z.object({id:uuid,expected_revision:z.number().int()}).strict().parse(payload);const job=(await db.query('SELECT * FROM participation_import_jobs WHERE id=$1 FOR UPDATE',[p.id])).rows[0];invariant(job,'名单导入任务不存在。','NOT_FOUND',404);const project=await projectAccess(db,actor,job.project_id);invariant(manager(actor,project),'导入名单需要项目组织者权限。','FORBIDDEN',403);if(job.status==='committed')return safeJob(job);expectedRevision(job.revision,p.expected_revision);invariant(!['closed','cancelled'].includes(project.stage),'已经结束的活动不能导入新名单。');const results=[];
    await db.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE',[job.project_id]);
    for(const row of job.rows) {
      if(row.errors.length){results.push({row:row.row,status:'skipped',errors:row.errors});continue;}
      const duplicate=(await db.query("SELECT id FROM pending_participations WHERE project_id=$1 AND target_phone_hash=$2 AND status IN ('pending','claimed') AND (relationship='self' AND $3='self' OR relationship=$3 AND name=$4)",[job.project_id,row.target_phone_hash,row.relationship,row.name])).rows[0];
      if(duplicate){results.push({row:row.row,status:'skipped',reason:'该人员已有待认领或已认领记录'});continue;}
      const id=randomUUID();await db.query('INSERT INTO pending_participations(id,project_id,import_job_id,row_number,target_phone_hash,phone_mask,name,age_band,relationship,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',[id,job.project_id,job.id,row.row,row.target_phone_hash,row.phone_mask,row.name,row.age_band,row.relationship,actor.id]);results.push({row:row.row,status:'pending_claim',id});
    }
    const result=(await db.query("UPDATE participation_import_jobs SET status='committed',results=$2,revision=revision+1 WHERE id=$1 RETURNING *",[job.id,JSON.stringify(results)])).rows[0];await audit(db,actor,action,job.id,{pending:results.filter(r=>r.status==='pending_claim').length,accounts_created:0});return safeJob(result);
  }
  if(action==='participation.claim') {
    const p=z.object({id:uuid,guardian_consent:z.boolean().default(false)}).strict().parse(payload);const row=(await db.query('SELECT * FROM pending_participations WHERE id=$1 FOR UPDATE',[p.id])).rows[0];const identity=(await db.query("SELECT phone_lookup_hash,phone_verified_at FROM users WHERE id=$1 AND status='active'",[actor.id])).rows[0];
    invariant(row&&identity?.phone_verified_at&&identity.phone_lookup_hash===row.target_phone_hash&&row.status!=='cancelled','该待认领记录不可用，请使用已经验证的受邀手机号账户。','CLAIM_UNAVAILABLE',403);
    if(row.status==='claimed'){invariant(row.claimed_by===actor.id,'该记录已经认领。','CLAIM_UNAVAILABLE',403);return {id:row.id,status:'claimed',participation_id:row.participation_id};}
    invariant(row.age_band!=='child'||p.guardian_consent,'儿童参与记录需要监护人确认授权关系。');
    await db.query("INSERT INTO project_members(project_id,user_id,party_org_id,role,status) VALUES($1,$2,NULL,'participant','active') ON CONFLICT(project_id,user_id) DO NOTHING",[row.project_id,actor.id]);
    const participation=await dispatch('participation.register',{project_id:row.project_id,name:row.name,age_band:row.age_band,relationship:row.relationship,guardian_consent:p.guardian_consent},ctx);
    await db.query("UPDATE pending_participations SET status='claimed',claimed_by=$2,participation_id=$3,claimed_at=now() WHERE id=$1",[row.id,actor.id,participation.id]);await audit(db,actor,action,row.id,{project_id:row.project_id,participation_id:participation.id});return {id:row.id,status:'claimed',participation_id:participation.id,registration_state:participation.registration_state};
  }
  if(action==='participation.pending.cancel') {
    const p=z.object({id:uuid,reason:z.string().trim().min(1).max(1000)}).strict().parse(payload);const row=(await db.query('SELECT * FROM pending_participations WHERE id=$1 FOR UPDATE',[p.id])).rows[0];invariant(row,'待认领记录不存在。','NOT_FOUND',404);const project=await projectAccess(db,actor,row.project_id);invariant(manager(actor,project),'需要项目组织者处理待认领记录。','FORBIDDEN',403);invariant(row.status==='pending','已认领的人员请使用报名记录处理退改。');await db.query("UPDATE pending_participations SET status='cancelled' WHERE id=$1",[row.id]);await audit(db,actor,action,row.id,{reason:p.reason});return {id:row.id,status:'cancelled'};
  }
  return undefined;
}

export async function readParticipationImports(db:Sql,actor:Actor,projectId?:string) {
 db=ensureListContext(db,actor);
  const args=[projectId??null,actor.role==='ops',actor.id,actor.role==='client',actor.org_id];
  const organizerSql="(pr.created_by=$3 OR ($4::boolean AND pr.customer_org_id=$5 AND EXISTS(SELECT 1 FROM project_members m WHERE m.project_id=pr.id AND m.user_id=$3 AND m.status='active' AND (m.expires_at IS NULL OR m.expires_at>now()) AND m.role IN ('owner','editor','client','approver'))))";
  const jobs=(await listQuery(db,'participationImportJobs',`SELECT j.* FROM participation_import_jobs j JOIN projects pr ON pr.id=j.project_id WHERE ($1::uuid IS NULL OR j.project_id=$1) AND ${resourceProjectScope(actor,'pr','$3')} AND ($2::boolean OR ${organizerSql}) ORDER BY j.created_at DESC LIMIT 30`,args)).rows;
  const pendingRegistrations=(await listQuery(db,'pendingRegistrations',`SELECT p.id,p.project_id,pr.name AS project_name,p.import_job_id,p.row_number,p.phone_mask,p.name,p.age_band,p.relationship,p.status,p.participation_id,p.created_at,
    EXISTS(SELECT 1 FROM users u WHERE u.id=$3 AND u.status='active' AND u.phone_verified_at IS NOT NULL AND u.phone_lookup_hash=p.target_phone_hash) AND p.status='pending' AS can_claim
    FROM pending_participations p JOIN projects pr ON pr.id=p.project_id WHERE ($1::uuid IS NULL OR p.project_id=$1) AND ((($2::boolean OR ${organizerSql}) AND ${resourceProjectScope(actor,'pr','$3')}) OR EXISTS(SELECT 1 FROM users u WHERE u.id=$3 AND u.status='active' AND u.phone_verified_at IS NOT NULL AND u.phone_lookup_hash=p.target_phone_hash)) ORDER BY p.created_at DESC LIMIT 200`,args)).rows;
  return {participationImportJobs:jobs.map(safeJob),pendingRegistrations};
}
