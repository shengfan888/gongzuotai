import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { type Sql,type Payload,type CommandContext,invariant,expectedRevision } from './contracts';
import { assetAccess,audit,projectAccess } from './access';
import { serviceCaseAccess } from './service-cases';
type Step=[string,string,boolean?,boolean?];
export const serviceSteps:Record<string,Step[]>={
 visa:[['materials','材料清单与版本核对',true],['submission','实际递交凭据',true],['result','受理结果及交接',true]],
 insurance:[['terms','产品条款与适用范围确认',true],['application','实际投保申请凭据',true],['result','出单或未获承保结果',true]],
 medical_support:[['scope','陪同范围与联系人确认'],['handover','流程协助及授权交接',true]],
 shooting:[['brief','拍摄说明与排班确认'],['sample','样片交付',true],['revision','约定修改完成',false,false],['final','成品交付与媒体授权范围',true]],
 design:[['dimensions','尺寸与格式版本确认'],['artwork','KV及设计稿交付',true],['production_file','可生产文件确认',true]],
 production:[['file','可生产文件及尺寸版本',true],['sample','打样与客户确认',true],['production','生产完成'],['receipt','收货与缺损检查',true],['replacement','缺损补发',true,false]],
 venue_setup:[['survey','勘场与尺寸布局',true],['arrival','设备进场'],['rehearsal','彩排核对'],['removal','设备撤场与场地交接',true]],
 staffing:[['shift','岗位与人员班次'],['backup','替补人员确认'],['attendance','人员服务验收',true]],
 gift:[['specification','礼品规格确认'],['sample','打样确认',true],['receipt','收货验收',true],['replacement','缺损补发',true,false]],
 airport:[['arrival','航班车次及接站信息确认'],['dispatch','接待与派车确认'],['handover','抵达接送交接',true]],
 vehicle:[['dispatch','车辆司机与服务时段确认'],['pickup','上下车地点确认'],['handover','接送完成交接',true]],
 hotel:[['booking','酒店房型与入住条件确认'],['guest','嘉宾入住安排确认'],['handover','入住协调交接',true]],
 dining:[['menu','菜单与饮食要求确认'],['booking','私宴场地与人数确认'],['service','餐饮服务验收',true]],
 experience:[['guide','导览人员语言与时段确认'],['booking','项目预约条件确认'],['service','体验完成验收',true]],
};
export async function initializeServiceCheckpoints(db:Sql,caseId:string,type:string){let i=0;for(const [key,title,evidence=false,required=true] of serviceSteps[type]||[])await db.query('INSERT INTO service_checkpoints(id,case_id,step_key,title,evidence_required,required,sequence_no) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(case_id,step_key) DO NOTHING',[randomUUID(),caseId,key,title,evidence,required,i++]);}
export async function serviceReady(db:Sql,id:string){const rows=(await db.query("SELECT title FROM service_checkpoints WHERE case_id=$1 AND required AND status<>'accepted' ORDER BY sequence_no",[id])).rows;invariant(!rows.length,'服务检查尚未完成：'+rows.map(r=>r.title).join('、'));}
export async function handleServiceWorkflow(action:string,payload:Payload,ctx:CommandContext){
 if(!action.startsWith('service_case.checkpoint.')&&action!=='service_case.reconfirm')return;
 const {db,actor}=ctx;
 if(action==='service_case.reconfirm'){
  const p=z.object({id:z.string().uuid(),expected_revision:z.number().int(),reason:z.string().min(5).max(2000),affected_steps:z.array(z.string()).min(1).max(20)}).strict().parse(payload);const {row}=await serviceCaseAccess(db,actor,p.id);expectedRevision(row.revision,p.expected_revision);invariant(!['completed','cancelled'].includes(row.status),'已办结服务请另建后续工单。');
  const steps=(await db.query('SELECT step_key FROM service_checkpoints WHERE case_id=$1',[row.id])).rows;invariant(p.affected_steps.every(s=>steps.some(r=>r.step_key===s)),'存在无效检查项。');await db.query("UPDATE service_checkpoints SET status='open',accepted_by=NULL,delivered_by=NULL,evidence_id=NULL,revision=revision+1,updated_at=now() WHERE case_id=$1 AND step_key=ANY($2::text[])",[row.id,p.affected_steps]);await db.query("UPDATE service_cases SET status='needs_info',revision=revision+1 WHERE id=$1",[row.id]);await db.query("INSERT INTO service_case_events(id,case_id,actor_id,status,note) VALUES($1,$2,$3,'needs_info',$4)",[randomUUID(),row.id,actor.id,p.reason]);await audit(db,actor,action,row.id,{affected_steps:p.affected_steps,reason:p.reason});return {status:'needs_info'};
 }
 const p=z.object({id:z.string().uuid(),expected_revision:z.number().int(),evidence_id:z.string().uuid().optional(),note:z.string().min(5).max(4000),decision:z.enum(['accept','return','waive']).optional()}).strict().parse(payload);
 const step=(await db.query('SELECT * FROM service_checkpoints WHERE id=$1 FOR UPDATE',[p.id])).rows[0];invariant(step,'服务检查项不存在。');const {row,project}=await serviceCaseAccess(db,actor,step.case_id);expectedRevision(step.revision,p.expected_revision);invariant(!['completed','cancelled'].includes(row.status),'已办结服务保留历史。');
 if(action==='service_case.checkpoint.deliver'){
  invariant(step.status==='open','请先退回或发起重新确认，再提交新的证据。');if(step.evidence_required)invariant(p.evidence_id,'本检查项需要实际凭据。');if(p.evidence_id){const file=await assetAccess(db,actor,p.evidence_id);invariant(file.project_id===row.project_id&&file.scan_status==='ready','请使用本项目已核验的资料。');if(['visa','insurance','medical_support'].includes(row.type))invariant(file.visibility==='private'&&['visa','insurance','health','identity'].includes(file.purpose),'此资料必须使用受限专项用途上传。');}
  await db.query("UPDATE service_checkpoints SET status='delivered',evidence_id=$2,details=$3,delivered_by=$4,revision=revision+1,updated_at=now() WHERE id=$1",[step.id,p.evidence_id??null,JSON.stringify({note:p.note}),actor.id]);
 }else if(action==='service_case.checkpoint.review'){
  invariant(actor.role==='ops'||project.created_by===actor.id||(actor.role==='client'&&['owner','editor','client'].includes(project.member_role)),'需要组织者确认。','FORBIDDEN',403);invariant(p.decision,'请选择确认结果。');
  if(p.decision==='waive')invariant(!step.required,'必需检查项不能免除。');else invariant(step.status==='delivered','请先提交该检查项。');if(p.decision==='accept')invariant(step.delivered_by!==actor.id,'提交人与确认人需要分开。');
  await db.query('UPDATE service_checkpoints SET status=$2,accepted_by=$3,details=details||$4::jsonb,revision=revision+1,updated_at=now() WHERE id=$1',[step.id,p.decision==='accept'?'accepted':p.decision==='return'?'open':'waived',p.decision==='accept'?actor.id:null,JSON.stringify({review_note:p.note})]);
 }else invariant(false,'不支持的服务检查操作。');
 await db.query('INSERT INTO service_case_events(id,case_id,actor_id,status,note,evidence_id) VALUES($1,$2,$3,$4,$5,$6)',[randomUUID(),row.id,actor.id,row.status,`${step.title}：${p.note}`,p.evidence_id??step.evidence_id]);await audit(db,actor,action,row.id,{step_key:step.step_key,decision:p.decision});return {id:step.id,revision:step.revision+1};
}
