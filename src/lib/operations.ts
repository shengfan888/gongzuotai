import {resourceProjectScope} from './resources-project-scope';
import {ensureListContext,listQuery,listSourceIds} from './paging';
import { z } from 'zod';
import { audit,projectAccess } from './access';
import { type Sql,type Actor,type Payload,type CommandContext,requireRole,invariant,expectedRevision } from './contracts';
import { operationsMetrics } from './operations-metrics';
export async function handleOperations(action:string,payload:Payload,ctx:CommandContext){
  const {db,actor}=ctx;
  if(action==='project.respond'){
    requireRole(actor,['ops']);const p=z.object({id:z.string().uuid(),expected_revision:z.number().int(),channel:z.enum(['phone','message','in_person']),note:z.string().min(10).max(2000)}).strict().parse(payload);const project=await projectAccess(db,actor,p.id,'write');expectedRevision(project.revision,p.expected_revision);await db.query('UPDATE projects SET first_response_at=COALESCE(first_response_at,now()),first_response_channel=COALESCE(first_response_channel,$2),revision=revision+1 WHERE id=$1',[p.id,p.channel]);await audit(db,actor,action,p.id,{channel:p.channel,note:p.note,mode:'manual_record'});return {recorded:true};
  }
  if(action==='project.customer.assign'){
    requireRole(actor,['ops']);const p=z.object({id:z.string().uuid(),expected_revision:z.number().int(),customer_user_id:z.string().uuid(),customer_org_id:z.string().uuid().optional(),reason:z.string().min(5).max(2000)}).strict().parse(payload);
    const project=await projectAccess(db,actor,p.id,'write');expectedRevision(project.revision,p.expected_revision);invariant(!project.customer_org_id,'项目已有客户主体，不支持直接替换。');invariant(['needs_confirmation','planning','pricing'].includes(project.stage),'合同阶段之后需另行处理客户主体变更。');
    invariant(!(await db.query("SELECT 1 FROM quotes q JOIN quote_revisions r ON r.quote_id=q.id WHERE q.project_id=$1 AND r.status='accepted'",[p.id])).rows.length,'存在已接受报价，不能直接替换客户主体。');
    const user=(await db.query("SELECT id,personal_org_id,org_id FROM users WHERE id=$1 AND status='active' AND phone_verified_at IS NOT NULL",[p.customer_user_id])).rows[0];invariant(user,'客户账号尚未有效验证。');const org=p.customer_org_id||user.personal_org_id||user.org_id;
    invariant((await db.query("SELECT 1 FROM org_memberships m JOIN organizations o ON o.id=m.org_id WHERE m.user_id=$1 AND m.org_id=$2 AND o.kind='customer' AND m.status='active' AND m.role IN ('owner','manager') AND (m.expires_at IS NULL OR m.expires_at>now())",[user.id,org])).rows.length,'客户确认人需要有效的客户主体管理资格。');
    await db.query("INSERT INTO project_members(project_id,user_id,party_org_id,role) VALUES($1,$2,$3,'client') ON CONFLICT(project_id,user_id) DO UPDATE SET party_org_id=$3,role='client',status='active'",[p.id,user.id,org]);
    const row=(await db.query("UPDATE projects SET customer_org_id=$2,requirements=requirements||'{\"confirmed_at\":null,\"confirmed_by\":null}'::jsonb,revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *",[p.id,org])).rows[0];await audit(db,actor,action,p.id,{customer_user_id:user.id,customer_org_id:org,reason:p.reason});return row;
  }
  if(action==='project.assign'){
    requireRole(actor,['ops']);const p=z.object({id:z.string().uuid(),expected_revision:z.number().int(),owner_id:z.string().uuid(),reason:z.string().min(5).max(2000)}).strict().parse(payload);
    const project=await projectAccess(db,actor,p.id,'write');expectedRevision(project.revision,p.expected_revision);
    invariant((await db.query("SELECT id FROM users WHERE id=$1 AND role='ops' AND status='active'",[p.owner_id])).rows.length,'请选择有效的运营顾问。');
    const row=(await db.query('UPDATE projects SET owner_id=$2::uuid,owner_accepted_at=CASE WHEN $2::uuid=$3::uuid THEN COALESCE(owner_accepted_at,now()) ELSE NULL END,revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *',[p.id,p.owner_id,actor.id])).rows[0];
    await audit(db,actor,action,p.id,{from:project.owner_id,to:p.owner_id,reason:p.reason});return row;
  }
  if(action==='account.recovery.respond'){
    requireRole(actor,['ops']);const p=z.object({id:z.string().uuid(),expected_revision:z.number().int(),status:z.enum(['processing','resolved']),response:z.string().min(10).max(4000)}).strict().parse(payload);
    const row=(await db.query('SELECT * FROM account_recovery_requests WHERE id=$1 FOR UPDATE',[p.id])).rows[0];invariant(row,'恢复工单不存在。');expectedRevision(row.revision,p.expected_revision);
    const result=(await db.query('UPDATE account_recovery_requests SET status=$2,response=$3,handled_by=$4,revision=revision+1 WHERE id=$1 RETURNING *',[p.id,p.status,p.response,actor.id])).rows[0];await audit(db,actor,action,p.id,{status:p.status});return result;
  }
}
export async function readOperations(db:Sql,actor:Actor){
 db=ensureListContext(db,actor);
  const recoveryRequests=(await listQuery(db,'recoveryRequests','SELECT id,reason,status,response,revision,created_at FROM account_recovery_requests WHERE created_by=$1 OR $2::boolean ORDER BY created_at DESC LIMIT 100',[actor.id,actor.role==='ops'])).rows;
  if(actor.role!=='ops')return {recoveryRequests};
  const [stages,metrics,queue,jobs,failures,allowed,kpis]=await Promise.all([
    db.query('SELECT stage,count(*)::int AS count FROM projects GROUP BY stage'),
    db.query("SELECT count(*)::int AS total_projects,count(owner_accepted_at)::int AS accepted_projects,ROUND(AVG(EXTRACT(EPOCH FROM (owner_accepted_at-created_at))/60)::numeric,1) AS avg_owner_accept_minutes FROM projects"),
    listQuery(db,'operationsQueue',`SELECT queued.* FROM (SELECT 'quote_expired' AS type,q.project_id,r.title,r.valid_until AS due_at FROM quotes q JOIN quote_revisions r ON r.id=q.current_revision_id WHERE r.status='sent' AND r.valid_until<now() UNION ALL SELECT 'reservation_overdue',project_id,'预订确认逾期',expires_at FROM reservations WHERE status IN ('requested','pending') AND expires_at<now() UNION ALL SELECT 'task_overdue',project_id,title,due_at FROM tasks WHERE status NOT IN ('accepted','completed','cancelled') AND due_at<now() ORDER BY due_at) queued JOIN projects pr ON pr.id=queued.project_id WHERE ${resourceProjectScope(actor,'pr','$1')}`,[actor.id]),
    db.query("SELECT (SELECT count(*)::int FROM reports WHERE job_state IN ('queued','running')) AS reports_pending,(SELECT count(*)::int FROM report_exports WHERE status='failed') AS exports_failed,(SELECT count(*)::int FROM outbox_events WHERE status IN ('pending','manual_required')) AS notifications_need_handling"),
    listQuery(db,'operationsFailures',"SELECT category,code,http_status,count(*)::int AS count,max(created_at) AS last_at FROM operational_events WHERE created_at>now()-interval '24 hours' GROUP BY category,code,http_status ORDER BY count(*) DESC LIMIT 30"),
    db.query("SELECT p.id FROM projects p WHERE p.visibility<>'restricted' OR p.owner_id=$1 OR p.created_by=$1 OR $2::boolean OR EXISTS(SELECT 1 FROM project_members m WHERE m.project_id=p.id AND m.user_id=$1 AND m.status='active' AND (m.expires_at IS NULL OR m.expires_at>now()))",[actor.id,actor.permissions.includes('project.restricted.read')]),
    operationsMetrics(db),
  ]);
  const allowedIds=new Set(allowed.rows.map(p=>p.id));
  return {recoveryRequests,operationsSummary:{stages:stages.rows,metrics:metrics.rows[0],jobs:jobs.rows[0],queue:queue.rows.filter(r=>allowedIds.has(r.project_id)),kpis,failures:failures.rows,definitions:{avg_owner_accept_minutes:'已由本人接单项目，从创建到首次接单的分钟均值；样本为 accepted_projects，无样本显示待积累。',notifications_need_handling:'待处理站内事件或待人工送达事件数量，不代表已发送短信。'}}};
}
