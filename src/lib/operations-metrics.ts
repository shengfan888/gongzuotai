import { type Sql } from './contracts';
export async function operationsMetrics(db:Sql){
 const project=(await db.query("SELECT count(*)::int AS total,count(first_response_at)::int AS responded,count(*) FILTER(WHERE requirements->>'confirmed_at' IS NOT NULL)::int AS confirmed,ROUND(AVG(EXTRACT(EPOCH FROM(first_response_at-created_at))/60)::numeric,1) AS response_minutes FROM projects")).rows[0];
 const proposal=(await db.query("SELECT count(*)::int AS samples,ROUND(AVG(EXTRACT(EPOCH FROM(released_at-created_at))/60)::numeric,1) AS minutes FROM (SELECT p.id,p.created_at,min(a.created_at) AS released_at FROM projects p JOIN plan_revisions r ON r.project_id=p.id JOIN audit_events a ON a.object_id=r.id::text AND a.action='plan.release' GROUP BY p.id,p.created_at) s")).rows[0];
 const quotes=(await db.query("SELECT count(*)::int AS sent,count(*) FILTER(WHERE r.status='accepted')::int AS accepted FROM quote_revisions r JOIN quotes q ON q.id=r.quote_id WHERE q.quote_type='customer_sales' AND r.status IN ('sent','accepted','expired','rejected','superseded')")).rows[0];
 const variance=(await db.query("SELECT count(*)::int AS samples,ROUND(AVG((s.total_minor-p.total_minor)::numeric/p.total_minor*100),2) AS percent FROM (SELECT DISTINCT ON(q.project_id) r.total_minor,r.plan_revision_id FROM quotes q JOIN quote_revisions r ON r.quote_id=q.id WHERE q.quote_type='customer_sales' AND r.status='accepted' ORDER BY q.project_id,r.accepted_at DESC,r.created_at DESC) s JOIN plan_revisions p ON p.id=s.plan_revision_id WHERE p.total_minor>0 AND p.missing_prices=0")).rows[0];
 const delivery=(await db.query("SELECT count(*)::int AS due,count(*) FILTER(WHERE status='accepted' AND EXISTS(SELECT 1 FROM audit_events a WHERE a.object_id=tasks.id::text AND a.action='task.accept' AND a.created_at<=tasks.due_at))::int AS on_time FROM tasks WHERE due_at<=now() AND status<>'cancelled'")).rows[0];
 const feedback=(await db.query("SELECT (SELECT count(*)::int FROM participations WHERE attendance_state='checked_in') AS attended,(SELECT count(DISTINCT l.participation_id)::int FROM feedback_identity_links l JOIN feedback_responses f ON f.id=l.feedback_id JOIN participations p ON p.id=l.participation_id WHERE p.attendance_state='checked_in') AS responded")).rows[0];
 return [
  {title:'首次人工响应',value:project.response_minutes==null?'待积累':project.response_minutes+' 分钟',denominator:`已记录回应 ${project.responded} / 全部项目 ${project.total}；以运营记录的实际回应时间为依据。`},
  {title:'需求确认率',value:project.total?Math.round(project.confirmed/project.total*100)+'%':'待积累',denominator:`已确认 ${project.confirmed} / 全部项目 ${project.total}；撤回确认不计入。`},
  {title:'首方案用时',value:proposal.minutes==null?'待积累':proposal.minutes+' 分钟',denominator:`有首次发布记录 ${proposal.samples} 个项目，从创建至首次方案发布。`},
  {title:'销售报价认可率',value:quotes.sent?Math.round(quotes.accepted/quotes.sent*100)+'%':'待积累',denominator:`接受 ${quotes.accepted} / 已对外发送的报价版本 ${quotes.sent}；包含历史版本，非项目成交率。`},
  {title:'报价相对估算偏差',value:variance.percent==null?'待积累':variance.percent+'%',denominator:`每项目最新接受报价，对比无缺价且非零的对应方案估算；样本 ${variance.samples}。`},
  {title:'到期任务准时验收率',value:delivery.due?Math.round(delivery.on_time/delivery.due*100)+'%':'待积累',denominator:`期限内验收 ${delivery.on_time} / 已到期且未取消任务 ${delivery.due}。`},
  {title:'出席者反馈率',value:feedback.attended?Math.round(feedback.responded/feedback.attended*100)+'%':'待积累',denominator:`有反馈的实际参与记录 ${feedback.responded} / 已签到记录 ${feedback.attended}；多份反馈只计一人次。`},
 ];
}
