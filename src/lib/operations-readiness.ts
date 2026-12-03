import {ensureListContext,listQuery,listSourceIds} from './paging';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { type Sql,type Actor,type Payload,type CommandContext,invariant,requireRole,expectedRevision } from './contracts';
import { projectAccess,audit,canReadProjectDetails } from './access';
import { validateExecutionBaseline } from './commerce';
export async function readiness(db:Sql,actor:Actor,projectId:string){
 db=ensureListContext(db,actor);
 const p=await projectAccess(db,actor,projectId);invariant(canReadProjectDetails(actor,p),'当前身份不能查看执行准备详情。','FORBIDDEN',403);
 const handover=(await db.query('SELECT h.*,u.name AS owner_name,b.name AS backup_name FROM project_handovers h JOIN users u ON u.id=h.owner_id JOIN users b ON b.id=h.backup_id WHERE project_id=$1',[projectId])).rows[0];
 const checks:{key:string;title:string;ready:boolean;detail:string}[]=[];
 checks.push({key:'handover',title:'管家与备岗接受交接',ready:!!handover?.owner_accepted_at&&!!handover?.backup_accepted_at&&handover.owner_id===p.owner_id,detail:handover?`${handover.owner_name} / ${handover.backup_name}；双方分别接受后生效。`:'需明确主岗、备岗及服务时段。'});
 let baseline='请先设置正式执行版本。';if(p.active_plan_revision_id)try{await validateExecutionBaseline(db,actor,p.id,p.active_plan_revision_id);baseline='';}catch(e){baseline=(e as Error).message;}
 checks.push({key:'baseline',title:'执行版本与各方认可',ready:!baseline,detail:baseline||'报价、采购预订和必要接收方的明确认可已核对。'});
 const change=Number((await db.query("SELECT count(*) AS n FROM change_requests WHERE project_id=$1 AND status IN ('approved','evaluating')",[projectId])).rows[0].n);checks.push({key:'changes',title:'关键变更落实',ready:change===0,detail:change?`仍有 ${change} 项评估或已批准变更未落实。`:'无待落实的已批准或评估中变更。'});
 const notifications=(await db.query("SELECT count(*)::int AS total,count(*) FILTER(WHERE EXISTS(SELECT 1 FROM activity_delivery_recipients r JOIN activity_deliveries d ON d.id=r.delivery_id WHERE r.participation_id=p.id AND d.project_id=p.project_id AND d.kind='notice' AND d.status='published' AND (d.expires_at IS NULL OR d.expires_at>now()) AND (r.received_at IS NOT NULL OR r.notification_state='manual_reported_delivered')))::int AS delivered FROM participations p WHERE p.project_id=$1 AND p.registration_state='confirmed'",[projectId])).rows[0];checks.push({key:'notifications',title:'参与者安排通知',ready:notifications.total===notifications.delivered,detail:`已确认报名 ${notifications.total} 人，记录收到或人工送达 ${notifications.delivered} 人；通知送达不表示同意变更。`});
 const unassigned=Number((await db.query("SELECT count(*) AS n FROM tasks WHERE project_id=$1 AND status NOT IN ('accepted','cancelled') AND assignee_id IS NULL AND assigned_org_id IS NULL",[projectId])).rows[0].n);checks.push({key:'people',title:'执行任务责任人',ready:unassigned===0,detail:unassigned?`${unassigned} 项任务尚无受派人或承接方。`:'现有执行任务均有明确承接方。'});
 return {ready:checks.every(c=>c.ready),checks,handover:handover||null};
}
export async function handleReadiness(action:string,payload:Payload,ctx:CommandContext){
 const {db,actor}=ctx;
 if(action==='execution.handover.save'){
  requireRole(actor,['ops']);const p=z.object({project_id:z.string().uuid(),expected_revision:z.number().int().nonnegative(),backup_id:z.string().uuid(),starts_at:z.string().datetime(),ends_at:z.string().datetime(),service_note:z.string().min(10).max(4000)}).strict().parse(payload);const project=await projectAccess(db,actor,p.project_id,'write');invariant(!['closed','cancelled'].includes(project.stage),'已结束项目不再配置交接。');invariant(p.backup_id!==project.owner_id,'备岗需要另一位工作人员。');invariant(new Date(p.ends_at)>new Date(p.starts_at),'服务结束时间需晚于开始时间。');const backup=(await db.query("SELECT id,name,role,org_id,permissions,is_demo FROM users WHERE id=$1 AND role='ops' AND status='active'",[p.backup_id])).rows[0];invariant(backup,'备岗需要有效的运营人员。');await projectAccess(db,backup as Actor,project.id);const old=(await db.query('SELECT revision FROM project_handovers WHERE project_id=$1 FOR UPDATE',[project.id])).rows[0];expectedRevision(old?.revision??0,p.expected_revision);
  const row=(await db.query('INSERT INTO project_handovers(project_id,owner_id,backup_id,starts_at,ends_at,service_note) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(project_id) DO UPDATE SET owner_id=$2,backup_id=$3,starts_at=$4,ends_at=$5,service_note=$6,owner_accepted_at=NULL,backup_accepted_at=NULL,revision=project_handovers.revision+1 RETURNING *',[project.id,project.owner_id,p.backup_id,p.starts_at,p.ends_at,p.service_note])).rows[0];await audit(db,actor,action,project.id);return row;
 }
 if(action==='execution.handover.accept'){
  const p=z.object({project_id:z.string().uuid(),expected_revision:z.number().int()}).strict().parse(payload);await projectAccess(db,actor,p.project_id);const row=(await db.query('SELECT * FROM project_handovers WHERE project_id=$1 FOR UPDATE',[p.project_id])).rows[0];invariant(row,'尚未明确交接安排。');expectedRevision(row.revision,p.expected_revision);invariant(actor.id===row.owner_id||actor.id===row.backup_id,'只能本人接受自己的主岗或备岗职责。','FORBIDDEN',403);await db.query(`UPDATE project_handovers SET ${actor.id===row.owner_id?'owner_accepted_at':'backup_accepted_at'}=now(),revision=revision+1 WHERE project_id=$1`,[row.project_id]);await audit(db,actor,action,row.project_id);return {project_id:row.project_id,accepted:true};
 }
 if(action==='execution.log'){
  requireRole(actor,['ops']);const p=z.object({project_id:z.string().uuid(),event_type:z.enum(['started','completed','exception','handover','followup']),note:z.string().min(5).max(4000),owner_id:z.string().uuid().optional(),due_at:z.string().datetime().optional()}).strict().parse(payload);await projectAccess(db,actor,p.project_id,'write');if(['exception','followup'].includes(p.event_type))invariant(p.owner_id&&p.due_at,'异常或遗留事项需指定负责人和处理期限。');if(p.owner_id){const owner=(await db.query("SELECT id,name,role,org_id,permissions,is_demo FROM users WHERE id=$1 AND status='active'",[p.owner_id])).rows[0];invariant(owner,'负责人不可用。');await projectAccess(db,owner as Actor,p.project_id);}const row=(await db.query('INSERT INTO execution_logs(id,project_id,actor_id,event_type,note,owner_id,due_at,status) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',[randomUUID(),p.project_id,actor.id,p.event_type,p.note,p.owner_id??null,p.due_at??null,['exception','followup'].includes(p.event_type)?'open':'recorded'])).rows[0];await audit(db,actor,action,p.project_id,{event_id:row.id,event_type:p.event_type});return row;
 }
 if(action==='execution.resolve'){
  requireRole(actor,['ops']);const p=z.object({id:z.string().uuid(),expected_revision:z.number().int(),resolution:z.string().min(10).max(4000)}).strict().parse(payload);const row=(await db.query('SELECT * FROM execution_logs WHERE id=$1 FOR UPDATE',[p.id])).rows[0];invariant(row,'现场事项不存在。');await projectAccess(db,actor,row.project_id,'write');expectedRevision(row.revision,p.expected_revision);invariant(row.status==='open','事项已经处理。');await db.query("UPDATE execution_logs SET status='resolved',resolution=$2,resolved_by=$3,revision=revision+1 WHERE id=$1",[row.id,p.resolution,actor.id]);await audit(db,actor,action,row.project_id,{event_id:row.id});return {id:row.id,status:'resolved'};
 }
}
export async function readReadiness(db:Sql,actor:Actor,projectId?:string){
 db=ensureListContext(db,actor);
 if(!projectId)return {};const project=await projectAccess(db,actor,projectId);if(!canReadProjectDetails(actor,project))return {};
 const events=(await listQuery(db,'projectTimeline',"SELECT a.id,a.action,a.created_at,u.name AS actor_name FROM audit_events a LEFT JOIN users u ON u.id=a.actor_id WHERE a.object_id=$1 AND a.action IN ('project.create','project.confirm','project.update','project.transition','project.assign','project.respond','plan.select_for_quote','execution.handover.save','execution.handover.accept','execution.log','execution.resolve') ORDER BY a.created_at DESC LIMIT 100",[projectId])).rows;
 const logs=actor.role==='ops'?(await listQuery(db,'executionLogs','SELECT * FROM execution_logs WHERE project_id=$1 ORDER BY created_at DESC LIMIT 100',[projectId])).rows:[];
 return {projectTimeline:events,executionLogs:logs,...(actor.role==='ops'?{executionReadiness:await readiness(db,actor,projectId)}:{})};
}
