import {ensureListContext,listQuery,listSourceIds} from './paging';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { assetAccess, audit, projectAccess } from './access';
import { Actor,CommandContext,expectedRevision,invariant,Payload,Sql } from './contracts';
import { initializeServiceCheckpoints,serviceReady,handleServiceWorkflow } from './service-workflow';

const uuid=z.string().uuid();
const caseTypes={
 visa:{label:'签证协助',fields:['destination','visa_type','departure_date','material_checklist'],sensitive:true},
 insurance:{label:'保险协助',fields:['product_id','terms_version','coverage_scene'],sensitive:true},
 medical_support:{label:'陪诊协调',fields:['institution','appointment_at','authorized_contact','handover_method'],sensitive:true},
 shooting:{label:'摄影旅拍',fields:['hours','photo_count','delivery_days','revision_rounds','rights_scope'],sensitive:false},
 design:{label:'视觉设计',fields:['dimensions','formats','revision_rounds','source_asset_ids'],sensitive:false},
 production:{label:'物料制作',fields:['design_version','dimensions','material','quantity','sample_approved'],sensitive:false},
 venue_setup:{label:'场地搭建',fields:['layout','site_conditions','setup_at','removal_at'],sensitive:false},
 staffing:{label:'人员排班',fields:['role','headcount','shift','backup_contact'],sensitive:false},
 gift:{label:'礼品定制',fields:['specification','quantity','sample_approved','delivery_address'],sensitive:false},
 airport:{label:'机场高铁接待',fields:['station','arrival_reference','arrival_at','meeting_point','delay_plan'],sensitive:false},
 vehicle:{label:'礼宾车辆',fields:['vehicle_level','seats','service_hours','pickup','dropoff'],sensitive:false},
 hotel:{label:'酒店协调',fields:['hotel','room_type','rooms','checkin','checkout'],sensitive:false},
 dining:{label:'餐饮私宴',fields:['venue','menu','tables','dietary_requirements'],sensitive:false},
 experience:{label:'文旅体验',fields:['resource','guide','language','duration','booking_conditions'],sensitive:false},
} as const;
type CaseType=keyof typeof caseTypes;
const typeSchema=z.enum(Object.keys(caseTypes) as [CaseType,...CaseType[]]);
const detail=z.record(z.string(),z.unknown());
function organizer(actor:Actor,p:Payload){return actor.role==='ops'||p.created_by===actor.id||(actor.role==='client'&&actor.org_id===p.customer_org_id&&['owner','editor','client','approver'].includes(p.member_role));}
function validateDetails(type:CaseType,details:Payload,complete=false) {
  const definition=caseTypes[type];const allowed=new Set<string>([...definition.fields,'notes','contact_scope','confirmed_version','provider_reference','cancellation_rule','delivery_asset_ids']);
  for(const [key,value] of Object.entries(details)){invariant(allowed.has(key),`该服务不接受字段 ${key}，请使用对应服务表单。`);if(typeof value==='number')invariant(Number.isFinite(value)&&value>=0,`${key} 不能为负数。`);}
  if(complete){for(const key of definition.fields){const v=details[key];invariant(v!==null&&v!==undefined&&v!==''&&(!Array.isArray(v)||v.length>0),`服务资料尚缺 ${key}，请补充后推进。`);}if(type==='production'||type==='gift')invariant(details.sample_approved===true,'样品尚未确认，不能标记制作交付完成。');}
}
export async function serviceCaseAccess(db:Sql,actor:Actor,id:string) {
  const row=(await db.query('SELECT * FROM service_cases WHERE id=$1 FOR UPDATE',[id])).rows[0];invariant(row,'服务工单不存在或不可访问。','NOT_FOUND',404);const project=await projectAccess(db,actor,row.project_id);
  const customer=actor.role==='client'&&organizer(actor,project);
  const restricted=caseTypes[row.type as CaseType]?.sensitive||project.visibility==='restricted';invariant(restricted?(row.owner_id===actor.id||row.authorized_user_ids.includes(actor.id)||(actor.role==='ops'&&actor.permissions.includes('service.sensitive.read'))):(row.owner_id===actor.id||customer||actor.role==='ops'),'没有该服务工单的资料权限。','FORBIDDEN',403);return {row,project};
}

export async function handleServiceCases(action:string,payload:Payload,ctx:CommandContext):Promise<any|undefined> {
  const {db,actor}=ctx;
  const workflow=await handleServiceWorkflow(action,payload,ctx);if(workflow!==undefined)return workflow;
  if(action==='service_case.authorize'){
    const p=z.object({id:uuid,expected_revision:z.number().int(),user_id:uuid,allowed:z.boolean(),reason:z.string().min(5).max(2000)}).strict().parse(payload);const {row,project}=await serviceCaseAccess(db,actor,p.id);invariant(organizer(actor,project),'专项资料授权需要项目组织者办理。','FORBIDDEN',403);expectedRevision(row.revision,p.expected_revision);const user=(await db.query("SELECT id,name,role,org_id,permissions,is_demo FROM users WHERE id=$1 AND status='active' AND phone_verified_at IS NOT NULL",[p.user_id])).rows[0];invariant(user,'请选择有效账户。');await projectAccess(db,user as Actor,row.project_id);invariant(p.allowed||p.user_id!==row.owner_id,'请先完成负责人交接。');const users=p.allowed?[...new Set([...row.authorized_user_ids,p.user_id])]:row.authorized_user_ids.filter((id:string)=>id!==p.user_id);await db.query('UPDATE service_cases SET authorized_user_ids=$2,revision=revision+1 WHERE id=$1',[row.id,users]);await audit(db,actor,action,row.id,{user_id:p.user_id,allowed:p.allowed,reason:p.reason});return {id:row.id,authorized_user_ids:users};
  }
  if(action==='service_case.create') {
    const p=z.object({project_id:uuid,type:typeSchema,title:z.string().trim().min(1).max(200),scope:z.string().trim().min(1).max(5000),provider:z.string().max(500).default(''),owner_id:uuid.optional(),due_at:z.string().datetime().optional(),details:detail.default({})}).strict().parse(payload);const project=await projectAccess(db,actor,p.project_id,'write');invariant(organizer(actor,project),'创建服务工单需要项目组织者权限。','FORBIDDEN',403);validateDetails(p.type,p.details);
    const owner=p.owner_id??project.owner_id;const person=(await db.query("SELECT id,role FROM users WHERE id=$1 AND status='active'",[owner])).rows[0];invariant(person,'服务负责人不可用。');if(person.role!=='ops')invariant((await db.query("SELECT 1 FROM project_members WHERE project_id=$1 AND user_id=$2 AND status='active' AND (expires_at IS NULL OR expires_at>now())",[project.id,owner])).rows.length,'服务负责人尚未获得本项目授权。');
    const result=(await db.query('INSERT INTO service_cases(id,project_id,type,title,scope,owner_id,provider,due_at,details,authorized_user_ids) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *',[randomUUID(),project.id,p.type,p.title,p.scope,owner,p.provider,p.due_at??null,JSON.stringify(p.details),[...new Set([owner,actor.id])]])).rows[0];await db.query('INSERT INTO service_case_events(id,case_id,actor_id,status,note) VALUES($1,$2,$3,\'open\',\'服务工单已建立，外部结果待确认。\')',[randomUUID(),result.id,actor.id]);await initializeServiceCheckpoints(db,result.id,p.type);await audit(db,actor,action,result.id,{type:p.type});return result;
  }
  if(action==='service_case.update') {
    const p=z.object({id:uuid,expected_revision:z.number().int(),scope:z.string().trim().min(1).max(5000).optional(),provider:z.string().max(500).optional(),due_at:z.string().datetime().nullable().optional(),details:detail.optional(),status:z.enum(['open','needs_info','in_progress','delivered','cancelled']).optional(),note:z.string().trim().min(1).max(5000)}).strict().parse(payload);const {row,project}=await serviceCaseAccess(db,actor,p.id);invariant(row.owner_id===actor.id||organizer(actor,project),'资料编辑需要负责人或组织者权限。','FORBIDDEN',403);expectedRevision(row.revision,p.expected_revision);invariant(!['completed','cancelled'].includes(row.status),'已完成或取消的服务工单保留历史，请另建后续工单。');
    await initializeServiceCheckpoints(db,row.id,row.type);const next={...row,...p,status:p.status??String(row.status),details:{...row.details,...p.details}};const transitions:Record<string,string[]>={open:['open','needs_info','in_progress','cancelled'],needs_info:['needs_info','open','in_progress','cancelled'],in_progress:['in_progress','needs_info','delivered','cancelled'],delivered:['delivered','in_progress']};invariant(transitions[row.status]?.includes(next.status),'请按资料补齐、执行、交付的顺序推进。');validateDetails(row.type,next.details,next.status==='delivered');if(next.status==='delivered')await serviceReady(db,row.id);if(next.status==='in_progress')invariant(next.provider,'请填写实际服务提供方或明确的协调负责人。');
    const result=(await db.query('UPDATE service_cases SET scope=$2,provider=$3,due_at=$4,details=$5,status=$6,revision=revision+1 WHERE id=$1 RETURNING *',[row.id,next.scope,next.provider,next.due_at,JSON.stringify(next.details),next.status])).rows[0];await db.query('INSERT INTO service_case_events(id,case_id,actor_id,status,note) VALUES($1,$2,$3,$4,$5)',[randomUUID(),row.id,actor.id,next.status,p.note]);await audit(db,actor,action,row.id,{status:next.status});return result;
  }
  if(action==='service_case.complete') {
    const p=z.object({id:uuid,expected_revision:z.number().int(),evidence_id:uuid,result_status:z.enum(['confirmed','not_obtained','assistance_completed']),note:z.string().trim().min(1).max(5000)}).strict().parse(payload);const {row,project}=await serviceCaseAccess(db,actor,p.id);invariant(organizer(actor,project),'服务成果需要项目组织者验收。','FORBIDDEN',403);expectedRevision(row.revision,p.expected_revision);invariant(row.status==='delivered','请先记录服务交付，再核对成果。');validateDetails(row.type,row.details,true);
    const evidence=await assetAccess(db,actor,p.evidence_id);invariant(evidence.scan_status==='ready'&&evidence.status==='active','交付凭据尚未核验。');invariant(evidence.project_id===row.project_id,'凭据来自其他项目。');if(row.type==='medical_support')invariant(p.result_status==='assistance_completed','陪诊工单仅记录协调完成，不记录诊疗结论或疗效。');if(['visa','insurance'].includes(row.type)&&p.result_status==='confirmed')invariant(row.provider&&row.details.provider_reference,'外部确认结果需要实际提供方与可核对的凭据编号。');
    const result=(await db.query('UPDATE service_cases SET status=\'completed\',result_status=$2,evidence_id=$3,revision=revision+1 WHERE id=$1 RETURNING *',[row.id,p.result_status,p.evidence_id])).rows[0];await db.query('INSERT INTO service_case_events(id,case_id,actor_id,status,note,evidence_id) VALUES($1,$2,$3,\'completed\',$4,$5)',[randomUUID(),row.id,actor.id,p.note,p.evidence_id]);await audit(db,actor,action,row.id,{result_status:p.result_status});return result;
  }
  return undefined;
}

export async function readServiceCases(db:Sql,actor:Actor,projectId?:string):Promise<Record<string,unknown>> {
 db=ensureListContext(db,actor);
  if(projectId)await projectAccess(db,actor,projectId);
  const rows=(await listQuery(db,'serviceCases',`SELECT c.* FROM service_cases c JOIN projects p ON p.id=c.project_id WHERE ($1::uuid IS NULL OR c.project_id=$1) AND
    (c.owner_id=$2 OR ($3::boolean AND ((c.type NOT IN ('visa','insurance','medical_support') AND p.visibility<>'restricted') OR p.owner_id=$2 OR $4::boolean)) OR ($5::boolean AND (p.created_by=$2 OR (p.customer_org_id=$6 AND EXISTS(SELECT 1 FROM project_members pm WHERE pm.project_id=p.id AND pm.user_id=$2 AND pm.status='active' AND (pm.expires_at IS NULL OR pm.expires_at>now()) AND pm.role IN ('owner','editor','client','approver'))))))
    AND ((c.type NOT IN ('visa','insurance','medical_support') AND p.visibility<>'restricted') OR c.owner_id=$2 OR $2=ANY(c.authorized_user_ids) OR ($3::boolean AND $4::boolean)) AND ($3::boolean OR EXISTS(SELECT 1 FROM project_members m WHERE m.project_id=c.project_id AND m.user_id=$2 AND m.status='active' AND (m.expires_at IS NULL OR m.expires_at>now())) OR p.created_by=$2) ORDER BY c.created_at DESC LIMIT 100`,[projectId??null,actor.id,actor.role==='ops',actor.permissions.includes('service.sensitive.read'),actor.role==='client',actor.org_id])).rows;
  const ids=await listSourceIds(db,'serviceCases');const events=ids.length?(await listQuery(db,'serviceCaseEvents','SELECT * FROM service_case_events WHERE case_id=ANY($1::uuid[]) ORDER BY created_at DESC LIMIT 300',[ids])).rows:[];
  const checkpoints=ids.length?(await db.query('SELECT * FROM service_checkpoints WHERE case_id=ANY($1::uuid[]) ORDER BY sequence_no',[rows.map(r=>r.id)])).rows:[];for(const row of rows)row.checkpoints=checkpoints.filter(c=>c.case_id===row.id);const versions=ids.length?(await listQuery(db,'serviceCaseVersions','SELECT case_id,revision,created_at FROM service_case_revisions WHERE case_id=ANY($1::uuid[]) ORDER BY revision DESC',[ids])).rows:[];return {serviceCases:rows,serviceCaseEvents:events,serviceCheckpoints:checkpoints,serviceCaseVersions:versions,serviceCaseTypes:Object.entries(caseTypes).map(([code,definition])=>({code,...definition}))};
}
