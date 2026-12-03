import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { audit } from './access';
import { CommandContext, Database, expectedRevision, invariant, Payload, requireRole, Sql } from './contracts';
import { assertSupplierPermission } from './resources-access';
import { resourceReviewInterval } from './resources-schema';
import { expireResourceHolds } from './resources-inventory';

const uuid=z.string().uuid(),note=z.string().trim().min(1).max(2000);
const expired=(value:unknown,days=0)=>!!value&&new Date(String(value)).getTime()<=Date.now()+days*86400000;

export async function recordResourcePauseImpact(db:Sql,resource:Payload,cause:'resource_paused'|'supplier_paused',reason:string) {
 const affected=(await db.query("SELECT DISTINCT r.project_id FROM reservations r JOIN inventory_pools p ON p.id=r.inventory_pool_id WHERE p.resource_id=$1 AND r.end_at>now() AND (r.status IN ('requested','pending') OR r.confirmed_quantity>0)",[resource.id])).rows.map(row=>row.project_id);
 await db.query("INSERT INTO resource_maintenance_tasks(id,resource_id,supplier_id,reason,dedupe_key,due_at,details) VALUES($1,$2,$3,'review_due',$4,now(),$5) ON CONFLICT(dedupe_key) DO NOTHING",[randomUUID(),resource.id,resource.supplier_id,`${cause}:${resource.id}:${resource.revision}`,JSON.stringify({cause,pause_reason:reason,affected_project_ids:affected,orders_unchanged:true})]);
}

async function taskStillRequired(db:Sql,task:Payload) {
  const row=(await db.query('SELECT r.*,p.evidence_valid_until FROM resources r LEFT JOIN resource_revisions p ON p.id=r.published_revision_id WHERE r.id=$1',[task.resource_id])).rows[0];
  if(!row||row.status==='archived')return false;
  if(task.details.cause==='resource_paused'||task.details.cause==='supplier_paused')return false;
  if(task.reason==='review_due')return expired(row.next_review_at);
  if(task.reason.startsWith('evidence_'))return expired(row.evidence_valid_until,task.reason==='evidence_expiring'?7:0);
  const price=(await db.query('SELECT * FROM supplier_prices WHERE sku_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1',[task.details.sku_id])).rows[0];
  return !!price&&price.status==='quoted'&&expired(price.valid_until,task.reason==='price_expiring'?7:0);
}

export async function handleResourceMaintenance(action:string,payload:Payload,ctx:CommandContext):Promise<any|undefined> {
  const {db,actor}=ctx;
  if(action==='resource.reconfirm') {
    const p=z.object({id:uuid,expected_revision:z.number().int(),note}).strict().parse(payload);const r=(await db.query('SELECT * FROM resources WHERE id=$1 FOR UPDATE',[p.id])).rows[0];invariant(r,'资源不存在。','NOT_FOUND',404);await assertSupplierPermission(db,actor,r.supplier_id,'catalog');expectedRevision(r.revision,p.expected_revision);
    invariant(r.status!=='archived','归档资源不再复核。');invariant(actor.role!=='ops'||r.is_demo,'实际资源的定期事实复核需要供应商本人确认。');
    const published=r.published_revision_id?(await db.query('SELECT category FROM resource_revisions WHERE id=$1',[r.published_revision_id])).rows[0]:null;const schedule=await resourceReviewInterval(db,published?.category??r.category);
    const result=(await db.query("UPDATE resources SET last_supplier_confirmed_at=now(),next_review_at=now()+($2::int*interval '1 day'),revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *",[r.id,schedule.days])).rows[0];
    await audit(db,actor,action,r.id,{note:p.note,next_review_at:result.next_review_at,qualification_expiry_unchanged:true,review_interval_days:schedule.days,category_revision_id:schedule.cms_revision_id});return result;
  }
  if(action==='resource.maintenance.resolve'||action==='resource.maintenance.retry') {
    const p=z.object({id:uuid,expected_revision:z.number().int(),note}).strict().parse(payload);const task=(await db.query('SELECT * FROM resource_maintenance_tasks WHERE id=$1 FOR UPDATE',[p.id])).rows[0];invariant(task,'复核任务不存在。','NOT_FOUND',404);
    await assertSupplierPermission(db,actor,task.supplier_id,task.reason.startsWith('price_')?'finance':'catalog');expectedRevision(task.revision,p.expected_revision);invariant(task.status==='open','该复核任务已经完成。');
    if(action.endsWith('retry')) {requireRole(actor,['ops']);invariant(['failed','manual_required'].includes(task.notification_state),'这项提醒当前无需重试。');const result=(await db.query("UPDATE resource_maintenance_tasks SET notification_state='pending',next_attempt_at=now(),last_error=NULL,revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *",[task.id])).rows[0];await audit(db,actor,action,task.id,{note:p.note});return result;}
    invariant(!(await taskStillRequired(db,task)),'到期或复核条件仍未解决，请先完成事实复核、更新报价或重新审核证明资料。');
    const result=(await db.query("UPDATE resource_maintenance_tasks SET status='done',resolution=$2,resolved_by=$3,revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *",[task.id,p.note,actor.id])).rows[0];await audit(db,actor,action,task.id,{resolution:p.note});return result;
  }
  return undefined;
}

/** Retryable local reminder queue. It records manual follow-up, never claims to have sent SMS or changes booked orders. */
export async function maintainResources(db:Database,limit=30) {
  const bounded=Math.max(1,Math.min(100,limit));let created=0,prepared=0,failed=0,paused=0;
  await db.transaction(async tx=>{
    await expireResourceHolds(tx);
    await tx.query("UPDATE resource_maintenance_tasks SET notification_state='pending',next_attempt_at=now(),last_error='提醒任务中断，已重新排队。',revision=revision+1,updated_at=now() WHERE status='open' AND notification_state='running' AND started_at<now()-interval '5 minutes'");
    const due=(await tx.query(`WITH candidates AS (
      SELECT r.id AS resource_id,r.supplier_id,'review_due' AS reason,r.next_review_at AS due_at,
       r.id::text||':review:'||r.next_review_at::text AS dedupe_key,'{}'::jsonb AS details
      FROM resources r WHERE r.status IN ('published','paused') AND r.next_review_at<=now()
      UNION ALL
      SELECT r.id,r.supplier_id,CASE WHEN p.evidence_valid_until<=now() THEN 'evidence_expired' ELSE 'evidence_expiring' END,p.evidence_valid_until,
       p.id::text||CASE WHEN p.evidence_valid_until<=now() THEN ':evidence_expired' ELSE ':evidence_expiring' END,jsonb_build_object('revision_id',p.id)
      FROM resources r JOIN resource_revisions p ON p.id=r.published_revision_id WHERE r.status IN ('published','paused') AND p.evidence_valid_until<=now()+interval '7 days'
      UNION ALL
      SELECT r.id,r.supplier_id,CASE WHEN p.valid_until<=now() THEN 'price_expired' ELSE 'price_expiring' END,p.valid_until,
       p.id::text||CASE WHEN p.valid_until<=now() THEN ':price_expired' ELSE ':price_expiring' END,jsonb_build_object('sku_id',s.id,'price_id',p.id)
      FROM resources r JOIN service_skus s ON s.resource_id=r.id JOIN LATERAL (SELECT * FROM supplier_prices WHERE sku_id=s.id ORDER BY created_at DESC,id DESC LIMIT 1) p ON true
      WHERE r.status IN ('published','paused') AND p.status='quoted' AND p.valid_until<=now()+interval '7 days'
    ) SELECT c.* FROM candidates c WHERE NOT EXISTS(SELECT 1 FROM resource_maintenance_tasks t WHERE t.dedupe_key=c.dedupe_key) ORDER BY c.due_at LIMIT 200`)).rows;
    for(const row of due) {
      const inserted=(await tx.query('INSERT INTO resource_maintenance_tasks(id,resource_id,supplier_id,reason,dedupe_key,due_at,details) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(dedupe_key) DO NOTHING RETURNING id',[randomUUID(),row.resource_id,row.supplier_id,row.reason,row.dedupe_key,row.due_at,JSON.stringify(row.details)])).rows[0];
      if(!inserted)continue;created++;
      if(row.reason==='evidence_expired')paused+=(await tx.query("UPDATE resources SET status='paused',revision=revision+1,updated_at=now() WHERE id=$1 AND status='published' RETURNING id",[row.resource_id])).rows.length;
    }
  });
  for(let i=0;i<bounded;i++) {
    const task=await db.transaction(async tx=>{const row=(await tx.query("SELECT * FROM resource_maintenance_tasks WHERE status='open' AND notification_state IN ('pending','failed') AND next_attempt_at<=now() ORDER BY due_at,created_at LIMIT 1 FOR UPDATE SKIP LOCKED")).rows[0];if(row)await tx.query("UPDATE resource_maintenance_tasks SET notification_state='running',started_at=now(),attempts=attempts+1,revision=revision+1,updated_at=now() WHERE id=$1",[row.id]);return row;});
    if(!task)break;
    try {
      await db.transaction(async tx=>{
        const current=(await tx.query('SELECT * FROM resource_maintenance_tasks WHERE id=$1 FOR UPDATE',[task.id])).rows[0];if(current.status!=='open'||current.notification_state!=='running')return;
        const projects=(await tx.query("SELECT DISTINCT v.project_id FROM reservations v JOIN inventory_pools p ON p.id=v.inventory_pool_id WHERE p.resource_id=$1 AND (v.status IN ('requested','pending') OR v.confirmed_quantity>0) AND v.end_at>now()",[task.resource_id])).rows.map(r=>r.project_id);
        const details={...current.details,affected_project_ids:projects,delivery:'manual_required',orders_unchanged:true};
        const existing=(await tx.query("SELECT id FROM outbox_events WHERE event_type='resource.maintenance' AND object_id=$1 FOR UPDATE",[task.id])).rows[0];
        if(!existing)await tx.query("INSERT INTO outbox_events(id,event_type,object_id,payload,status) VALUES($1,'resource.maintenance',$2,$3,'manual_required')",[randomUUID(),task.id,JSON.stringify({resource_id:task.resource_id,supplier_id:task.supplier_id,reason:task.reason,affected_project_ids:projects,delivery:'manual_required'})]);
        await tx.query("UPDATE resource_maintenance_tasks SET notification_state='manual_required',details=$2,last_error=NULL,revision=revision+1,updated_at=now() WHERE id=$1",[task.id,JSON.stringify(details)]);
      });prepared++;
    }catch {
      const delay=Math.min(3600,30*2**Math.min(task.attempts,7));await db.query("UPDATE resource_maintenance_tasks SET notification_state='failed',last_error='提醒资料未准备完成，系统将重试。',next_attempt_at=now()+($2::int*interval '1 second'),revision=revision+1,updated_at=now() WHERE id=$1 AND notification_state='running'",[task.id,delay]);failed++;
    }
  }
  return {created,prepared,failed,paused,delivery:'manual_required'};
}
