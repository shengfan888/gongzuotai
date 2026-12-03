import {ensureListContext,listQuery,listSourceIds,listRequest,isListTarget} from './paging';
import { canEditPrivateRequirements,privateProjectProjection } from './project-privacy';
import { privateRequirementKeys } from './scenario-dictionary';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import Decimal from 'decimal.js';
import { z } from 'zod';
import { type Sql,type Actor,type CommandContext,type Payload,DomainError,invariant,expectedRevision,requireRole } from './contracts';
import { projectAccess,audit,canReadProjectDetails } from './access';
import { estimateRule, pricingRuleSchema } from './pricing';
import { readEffectiveConfiguration,validateConfiguredRequirements } from './cms-configuration';
import {projectContactInputSchema,resolveProjectContact,storeProjectContact,requireProjectContact} from './project-contacts';
import {assertNoRequirementContact} from './project-contact-privacy';
import {validatePortalIntentRequirements} from './portal-taxonomy';
export const businessLines=['private_travel','corporate_event','vip_reception'] as const;
export const stageLabels: Record<string,string>={needs_confirmation:'需求确认',planning:'方案定制',pricing:'价格调整',contracting:'合同签订',preparing:'管家筹备',delivering:'服务交付',reviewing:'调研复盘',closed:'项目结项',on_hold:'已暂停',cancelled:'已取消'};
const stages=Object.keys(stageLabels).slice(0,8);
const uuid=z.string().uuid();
const date=z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(v=>!Number.isNaN(Date.parse(v)),'日期无效');
const money=z.number().int().min(0).max(1_000_000_000_000);
const baseProject=z.object({name:z.string().trim().min(2).max(120),business_line:z.enum(businessLines),scenario:z.string().min(1).max(80),start_date:date.nullish(),end_date:date.nullish(),target_headcount:z.number().int().min(1).max(10000),budget_minor:money.nullish(),requirements:z.record(z.string(),z.unknown()).default({})});
const itemSchema=z.object({id:z.string().min(1).max(80),resource_id:uuid.nullish(),resource_revision_id:uuid.nullish(),sku_id:uuid.nullish(),name:z.string().min(1).max(120),day:z.number().int().min(1).max(180),start_time:z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),duration_minutes:z.number().int().min(1).max(1440),quantity:z.union([z.string().regex(/^\d+(\.\d{1,4})?$/),z.number().positive()]).transform(String).refine(v=>new Decimal(v).gt(0)&&new Decimal(v).lte(100000),'数量超出范围'),unit:z.string().min(1).max(20),unit_price_minor:money.nullable(),pricing_rule:pricingRuleSchema.optional(),confirmed:z.boolean().default(false),locked:z.boolean().default(false),notes:z.string().max(2000).default(''),track:z.string().max(80).default('主行程'),optional:z.boolean().default(false),price_source:z.enum(['operator_estimate','customer_assumption','inquiry']).default('inquiry')}).strict();
export type PlanItem=z.infer<typeof itemSchema>;
export function calculatePlan(items: PlanItem[]) {
  let total=new Decimal(0);let missing=0;const warnings:string[]=[];
  for(const item of items){if(item.optional)continue;if(item.pricing_rule){const computed=estimateRule(item.pricing_rule);missing+=computed.missing_prices;total=total.plus(computed.total_minor);}else if(item.unit_price_minor===null)missing++;else total=total.plus(new Decimal(item.quantity).times(item.unit_price_minor).toDecimalPlaces(0,Decimal.ROUND_HALF_UP));}
  for(let i=0;i<items.length;i++)for(let j=i+1;j<items.length;j++){const a=items[i],b=items[j];if(a.day!==b.day||a.optional||b.optional)continue;const toMinutes=(v:string)=>Number(v.slice(0,2))*60+Number(v.slice(3));if((a.track===b.track||(a.resource_id&&a.resource_id===b.resource_id))&&toMinutes(a.start_time)<toMinutes(b.start_time)+b.duration_minutes&&toMinutes(b.start_time)<toMinutes(a.start_time)+a.duration_minutes)warnings.push(`${a.name}与${b.name}的时间重叠。`);}
  invariant(total.lte(1_000_000_000_000),'方案金额超出支持范围。');
  return {total_minor:total.toNumber(),missing_prices:missing,warnings};
}
export const publicTemplates=[
 {id:'beijing-team',title:'在山野间，重新认识彼此',business_line:'corporate_event',scenario:'team_building',description:'北京一日团队活动结构，包含交流、午餐与自然体验。',days:1,headcount:30,is_demo:true,items:[['09:00','集合与出发',60,'车辆'],['10:30','团队共创与自然体验',90,'活动'],['12:30','午餐与自由交流',90,'餐饮'],['14:30','小组任务与合影',90,'体验']]},
 {id:'beijing-family',title:'把一天，留给一家人',business_line:'private_travel',scenario:'family',description:'为家庭安排留有休息时间的城市文化体验，资源按实际年龄与需求核验。',days:1,headcount:4,is_demo:true,items:[['09:30','城市文化漫步',90,'体验'],['11:30','家庭午餐',90,'餐饮'],['14:00','亲子手作与旅拍',120,'体验']]},
 {id:'beijing-vip',title:'每一次抵达，都有安排',business_line:'vip_reception',scenario:'business',description:'接站、入住、私宴的接待结构，真实航班和服务方由管家确认。',days:1,headcount:6,is_demo:true,items:[['10:00','抵达接站与礼宾车辆',90,'接送'],['12:00','酒店入住协调',60,'住宿'],['18:00','商务私宴',120,'餐饮']]},
];

async function createProject(input: Payload,ctx: CommandContext) {
  requireRole(ctx.actor,['ops','client']);
  const p=baseProject.extend({consent_service:z.literal(true),contact:projectContactInputSchema.optional()}).strict().parse(input);
  delete p.requirements.confirmed_at;delete p.requirements.confirmed_by;
  assertNoRequirementContact(p.requirements);
  const portalIntent=validatePortalIntentRequirements(p.requirements,p.business_line,p.scenario);
  invariant(p.scenario!=='service_request'||portalIntent,'请从当前服务标签选择办理事项。','INVALID_SERVICE_INTENT',422);
  const contact=await resolveProjectContact(ctx.db,ctx.actor,p.contact);
  const configuration=await readEffectiveConfiguration(ctx.db);validateConfiguredRequirements(configuration,p.business_line,p.requirements);const configuredScenarios=configuration.business_scenarios.find(s=>s.business_line===p.business_line);if(configuredScenarios)invariant(configuredScenarios.options.some((s:Payload)=>s.code===p.scenario)||(portalIntent&&p.business_line==='private_travel'&&p.scenario==='service_request'),'业务场景已更新，请重新选择。','SCHEMA_CHANGED',409);
  invariant(!p.start_date||!p.end_date||p.end_date>=p.start_date,'结束日期不能早于开始日期。');
  const owner=(await ctx.db.query("SELECT id FROM users WHERE role='ops' AND status='active' ORDER BY created_at LIMIT 1")).rows[0];
  invariant(owner,'暂时没有可分派的顾问，请联系运营人员。','OWNER_UNAVAILABLE',503);
  const id=randomUUID();
  const project=(await ctx.db.query(`INSERT INTO projects(id,customer_org_id,created_by,owner_id,name,business_line,scenario,start_date,end_date,target_headcount,budget_minor,requirements,is_demo,visibility) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,[id,ctx.actor.role==='client'?ctx.actor.org_id:null,ctx.actor.id,owner.id,p.name,p.business_line,p.scenario,p.start_date||null,p.end_date||null,p.target_headcount,p.budget_minor??null,JSON.stringify(p.requirements),ctx.actor.is_demo,p.business_line==='vip_reception'?'restricted':'team'])).rows[0];
  await storeProjectContact(ctx.db,ctx.actor,id,contact);
  await ctx.db.query('INSERT INTO project_members(project_id,user_id,party_org_id,role) VALUES($1,$2,$3,$4)',[id,ctx.actor.id,ctx.actor.org_id,'owner']);
  await ctx.db.query('INSERT INTO consent_records(id,user_id,purpose,policy_version,choice) VALUES($1,$2,\'service\',\'v1\',true)',[randomUUID(),ctx.actor.id]);
  await ctx.db.query('INSERT INTO outbox_events(id,event_type,object_id,payload) VALUES($1,\'requirement.submitted\',$2,$3)',[randomUUID(),id,JSON.stringify({owner_id:owner.id})]);
  await audit(ctx.db,ctx.actor,'project.create',id,{business_line:p.business_line});return project;
}
async function createPlan(input: Payload,ctx: CommandContext) {
  const p=z.object({project_id:uuid,id:uuid.optional(),expected_revision:z.number().int().optional(),title:z.string().min(1).max(120),items:z.array(itemSchema).max(500)}).strict().parse(input);
  const project=await projectAccess(ctx.db,ctx.actor,p.project_id,'write');
  invariant(!['closed','cancelled'].includes(project.stage),'已结项或取消的项目不能修改方案。');
  const existing=p.id?(await ctx.db.query('SELECT * FROM plan_revisions WHERE id=$1 AND project_id=$2 FOR UPDATE',[p.id,p.project_id])).rows[0]:null;
  if(p.id){invariant(existing,'方案不存在。','NOT_FOUND',404);if(existing.revision!==p.expected_revision)throw new DomainError(409,'VERSION_CONFLICT','方案已有更新，本地修改已保留，请对照后保存。',{latest_revision:String(existing.revision),plan_id:existing.id});invariant(existing.status==='draft','已发布方案不可直接修改，请复制为新版本。','IMMUTABLE_VERSION',409);}
  const resourceWarnings:string[]=[];
  for(const item of p.items){
    const unlocking=existing?.items.some((old:PlanItem)=>old.id===item.id&&old.locked&&!item.locked);
    if(item.resource_id){const resource=(await ctx.db.query('SELECT id,status,published_revision_id FROM resources WHERE id=$1 FOR SHARE',[item.resource_id])).rows[0];
      if(unlocking&&(!resource||resource.status!=='published'||item.resource_revision_id&&item.resource_revision_id!==resource.published_revision_id)){resourceWarnings.push(`${item.name}已解锁，资源已变化；请重新选择资源并保存后再发布。`);}
      else{invariant(resource&&resource.status==='published'&&resource.published_revision_id,`${item.name}的资源尚未上架或已暂停。`);if(item.resource_revision_id&&item.resource_revision_id!==resource.published_revision_id)throw new DomainError(409,'RESOURCE_CHANGED',`${item.name}的公开资源资料已有新版，请重新核验或替换资源；原输入已保留。`,{resource_id:item.resource_id,latest_resource_revision_id:resource.published_revision_id});item.resource_revision_id=resource.published_revision_id;}
    }else item.resource_revision_id=null;
    if(item.sku_id&&!unlocking){const sku=(await ctx.db.query('SELECT resource_id FROM service_skus WHERE id=$1',[item.sku_id])).rows[0];invariant(sku&&sku.resource_id===item.resource_id,'服务规格与资源不匹配。');}
    // A planning click never establishes a supplier reservation.
    item.confirmed=false;item.price_source=item.unit_price_minor===null?'inquiry':ctx.actor.role==='ops'?'operator_estimate':'customer_assumption';
  }
  if(existing){for(const old of existing.items as PlanItem[]){if(old.locked){const newer=p.items.find(v=>v.id===old.id);invariant(newer,'删除锁定项前请先解锁并保存。');const original=itemSchema.parse(old);for(const key of Object.keys(original) as (keyof PlanItem)[]){if(['locked','confirmed','price_source'].includes(key)||(key==='resource_revision_id'&&original.resource_revision_id==null))continue;invariant(JSON.stringify(original[key])===JSON.stringify(newer[key]),'修改锁定项前请先解锁并保存。');}}}}
  const budget=calculatePlan(p.items);budget.warnings.push(...resourceWarnings);
  if(project.budget_minor!==null&&budget.total_minor>Number(project.budget_minor))budget.warnings.push('已知费用超过当前预算，请调整资源或确认预算范围。');
  let plan;
  if(existing)plan=(await ctx.db.query('UPDATE plan_revisions SET title=$2,items=$3,total_minor=$4,missing_prices=$5,revision=revision+1 WHERE id=$1 RETURNING *',[p.id,p.title,JSON.stringify(p.items),budget.total_minor,budget.missing_prices])).rows[0];
  else{await ctx.db.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE',[p.project_id]);const version=Number((await ctx.db.query('SELECT COALESCE(MAX(version_no),0)+1 AS next FROM plan_revisions WHERE project_id=$1',[p.project_id])).rows[0].next);plan=(await ctx.db.query('INSERT INTO plan_revisions(id,project_id,version_no,title,items,total_minor,missing_prices,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',[randomUUID(),p.project_id,version,p.title,JSON.stringify(p.items),budget.total_minor,budget.missing_prices,ctx.actor.id])).rows[0];}
  await audit(ctx.db,ctx.actor,'plan.save',plan.id,{version_no:plan.version_no});return {...plan,warnings:budget.warnings};
}
export async function handleProject(action:string,payload:Payload,ctx:CommandContext):Promise<any|undefined>{
  const {db,actor}=ctx;
  if(action==='project.create')return createProject(payload,ctx);
  if(action==='template.clone'){
    const p=z.object({template_id:z.string(),name:z.string().optional(),scenario:z.string().min(1).max(80).optional(),end_date:date.optional(),requirements:z.record(z.string(),z.unknown()).optional(),target_headcount:z.number().int().positive(),start_date:date.optional(),budget_minor:money.optional(),consent_service:z.literal(true),contact:projectContactInputSchema.optional()}).strict().parse(payload);
    const configured=await readEffectiveConfiguration(db);const template=[...configured.templates,...publicTemplates].find(t=>t.id===p.template_id);invariant(template,'模板不存在。','NOT_FOUND',404);
    const project=await createProject({name:p.name||template.title,business_line:template.business_line,scenario:p.scenario||template.scenario,start_date:p.start_date,end_date:p.end_date,target_headcount:p.target_headcount,budget_minor:p.budget_minor,requirements:{...p.requirements,source_template:template.id,source_template_revision_id:(template as Payload).cms_revision_id??null},consent_service:true,contact:p.contact},ctx);
    const plan=await createPlan({project_id:project.id,title:'初步方案',items:template.items.map((item:any)=>Array.isArray(item)?({id:randomUUID(),name:item[1],day:1,start_time:item[0],duration_minutes:item[2],quantity:'1',unit:item[3],unit_price_minor:null}):({...item,id:randomUUID(),quantity:'1',unit_price_minor:null}))},ctx);return {project,plan};
  }
  if(action==='project.update'){
    const p=baseProject.partial().extend({id:uuid,expected_revision:z.number().int()}).strict().parse(payload);const project=await projectAccess(db,actor,p.id,'write');expectedRevision(project.revision,p.expected_revision);
    invariant(['needs_confirmation','planning','pricing'].includes(project.stage),'当前项目需通过变更申请调整需求。');
    if(p.requirements){delete p.requirements.confirmed_at;delete p.requirements.confirmed_by;assertNoRequirementContact(p.requirements);}
    if(p.requirements&&!canEditPrivateRequirements(actor,project))invariant(!privateRequirementKeys.some(key=>key in p.requirements!),'私密需求仅由发起人、负责人或明确授权人员修改。','FORBIDDEN',403);
    const merged:Payload={...project,...p,requirements:{...project.requirements,...p.requirements}};
    const portalIntent=validatePortalIntentRequirements(merged.requirements,merged.business_line,merged.scenario);
    invariant(merged.scenario!=='service_request'||portalIntent,'请从当前服务标签选择办理事项。','INVALID_SERVICE_INTENT',422);
    const comparable=(key:string,value:any)=>['start_date','end_date'].includes(key)&&value instanceof Date?value.toISOString().slice(0,10):value;
    const changedFields=Object.keys(baseProject.shape).filter(key=>!isDeepStrictEqual(comparable(key,project[key]),comparable(key,merged[key])));
    if(!changedFields.length)return {...project,requirements_changed:false,invalidated_plan_count:0,invalidated_quote_count:0};
    const scopeChanged=changedFields.some(key=>key!=='name');
    if(scopeChanged){
      invariant(!(await db.query("SELECT 1 FROM quote_revisions WHERE project_id=$1 AND status='accepted' UNION ALL SELECT 1 FROM contracts WHERE project_id=$1 AND status<>'voided' LIMIT 1",[p.id])).rows.length,'已有接受报价或合同，需求范围调整须通过变更申请处理。','CHANGE_REQUEST_REQUIRED',409);
      merged.requirements.confirmed_at=null;merged.requirements.confirmed_by=null;
    }
    const configuration=await readEffectiveConfiguration(db);validateConfiguredRequirements(configuration,merged.business_line,p.business_line&&p.business_line!==project.business_line?merged.requirements:p.requirements||{},{allowLegacy:!p.business_line||p.business_line===project.business_line});if(p.scenario||p.business_line){const configured=configuration.business_scenarios.find(s=>s.business_line===merged.business_line);if(configured)invariant(configured.options.some((s:Payload)=>s.code===merged.scenario)||(portalIntent&&merged.business_line==='private_travel'&&merged.scenario==='service_request'),'业务场景已更新，请重新选择。','SCHEMA_CHANGED',409);}
    invariant(!merged.start_date||!merged.end_date||String(merged.end_date)>=String(merged.start_date),'日期范围不正确。');
    let invalidatedPlans:Payload[]=[],invalidatedQuotes:Payload[]=[];
    if(scopeChanged){
      invalidatedQuotes=(await db.query("UPDATE quote_revisions SET status='superseded' WHERE project_id=$1 AND status IN ('draft','sent') RETURNING id,quote_id",[p.id])).rows;
      if(invalidatedQuotes.length)await db.query('UPDATE quotes SET revision=revision+1 WHERE id=ANY($1::uuid[])',[[...new Set(invalidatedQuotes.map(row=>row.quote_id))]]);
      invalidatedPlans=(await db.query("UPDATE plan_revisions SET status='superseded',revision=revision+1 WHERE project_id=$1 AND status IN ('draft','in_review','released') RETURNING id",[p.id])).rows;
    }
    const result=(await db.query('UPDATE projects SET name=$2,business_line=$3,scenario=$4,start_date=$5,end_date=$6,target_headcount=$7,budget_minor=$8,requirements=$9,selected_quote_plan_revision_id=CASE WHEN $10 THEN NULL ELSE selected_quote_plan_revision_id END,visibility=CASE WHEN $3=\'vip_reception\' THEN \'restricted\' ELSE visibility END,revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *',[p.id,merged.name,merged.business_line,merged.scenario,merged.start_date,merged.end_date,merged.target_headcount,merged.budget_minor,JSON.stringify(merged.requirements),scopeChanged])).rows[0];
    await audit(db,actor,action,p.id,{changed_fields:changedFields,requirements_changed:scopeChanged,invalidated_plan_count:invalidatedPlans.length,invalidated_quote_count:invalidatedQuotes.length});
    return {...result,requirements_changed:scopeChanged,invalidated_plan_count:invalidatedPlans.length,invalidated_quote_count:invalidatedQuotes.length,...(scopeChanged?{next_step:'重新确认需求；复制旧方案并核对后发布，再重新报价。历史版本内容保持不变。'}:{})};
  }
  if(action==='project.confirm'){
    const p=z.object({id:uuid,expected_revision:z.number().int()}).strict().parse(payload);const project=await projectAccess(db,actor,p.id,'write');expectedRevision(project.revision,p.expected_revision);
    invariant(['needs_confirmation','planning','pricing'].includes(project.stage==='on_hold'?project.previous_stage:project.stage),'当前项目须通过变更申请调整已确认需求。');
    await requireProjectContact(db,p.id);
    invariant(project.requirements.goals&&project.requirements.city,'请补充活动目标和城市后确认需求。');
    const result=(await db.query("UPDATE projects SET requirements=requirements||$2::jsonb,revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *",[p.id,JSON.stringify({confirmed_at:ctx.now,confirmed_by:actor.id})])).rows[0];await audit(db,actor,action,p.id);return result;
  }
  if(action==='project.transition'){
    requireRole(actor,['ops']);const p=z.object({id:uuid,to_stage:z.string().refine(v=>[...stages,'on_hold','cancelled'].includes(v)),reason:z.string().trim().min(2).max(2000)}).strict().parse(payload);const project=await projectAccess(db,actor,p.id,'write');
    invariant(project.stage!=='cancelled','取消项目请通过售后工单处理。');invariant(project.stage!==p.to_stage,'项目已经处于该阶段。');
    if(p.to_stage==='on_hold'||p.to_stage==='cancelled'){invariant(project.stage!=='closed','已结项项目请通过售后工单处理。');}
    else{
      if(project.stage==='on_hold')invariant(p.to_stage===project.previous_stage,'暂停恢复须返回原阶段，并重新核验资料时效。');
      else invariant(stages.indexOf(p.to_stage)===stages.indexOf(project.stage)+1,'请按服务阶段逐步推进。');
      if(['planning','pricing','contracting'].includes(p.to_stage)){await requireProjectContact(db,p.id);invariant(project.requirements.confirmed_at,'需求尚未确认。');}
      if(p.to_stage==='pricing')invariant((await db.query("SELECT id FROM plan_revisions WHERE project_id=$1 AND status='released'",[p.id])).rows.length,'请先发布用于报价的方案版本。');
      if(p.to_stage==='contracting')invariant((await db.query("SELECT qr.id FROM quote_revisions qr JOIN quotes q ON q.id=qr.quote_id WHERE q.project_id=$1 AND q.quote_type='customer_sales' AND qr.status='accepted'",[p.id])).rows.length,'客户尚未接受销售报价。');
      if(p.to_stage==='preparing')invariant((await db.query("SELECT id FROM contracts WHERE project_id=$1 AND status='effective'",[p.id])).rows.length,'合同尚未生效。');
      if(p.to_stage==='delivering'){const {readiness}=await import('./operations-readiness');const prepared=await readiness(db,actor,p.id);invariant(prepared.ready,prepared.checks.filter(c=>!c.ready).map(c=>c.detail).join(' '));invariant(project.active_plan_revision_id,'请先确认正式执行方案。');const {validateExecutionBaseline}=await import('./commerce');await validateExecutionBaseline(db,actor,p.id,project.active_plan_revision_id);const reservations=(await db.query('SELECT status,shortfall_resolved FROM reservations WHERE project_id=$1',[p.id])).rows;invariant(reservations.some(r=>r.status==='confirmed'||r.status==='partial')&&reservations.every(r=>r.status==='confirmed'||r.status==='cancelled'||r.shortfall_resolved),'必需资源尚未全部确认。');}
      if(p.to_stage==='reviewing'){const pending=(await db.query("SELECT id FROM tasks WHERE project_id=$1 AND status NOT IN ('accepted','completed','cancelled')",[p.id])).rows;invariant(!pending.length,'仍有执行任务或成果待验收。');}
      if(p.to_stage==='closed'){const outstanding=(await db.query("SELECT id FROM execution_logs WHERE project_id=$1 AND status='open' UNION ALL SELECT id FROM service_cases WHERE project_id=$1 AND status NOT IN ('completed','cancelled')",[p.id])).rows;invariant(!outstanding.length,'仍有专项服务或现场遗留事项未完成。');const pending=(await db.query("SELECT id FROM complaints WHERE project_id=$1 AND urgent=true AND status NOT IN ('resolved')",[p.id])).rows;invariant(!pending.length,'紧急投诉尚未解决，请先完成处理。');}
    }
    const updated=(await db.query('UPDATE projects SET previous_stage=$2,stage=$3,revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *',[p.id,p.to_stage==='on_hold'?project.stage:project.previous_stage,p.to_stage])).rows[0];await audit(db,actor,action,p.id,{from:project.stage,to:p.to_stage,reason:p.reason});return updated;
  }
  if(action==='project.member.add'){
    requireRole(actor,['ops']);const p=z.object({project_id:uuid,user_id:uuid,role:z.enum(['owner','editor','client','supplier','participant','expert'])}).strict().parse(payload);await projectAccess(db,actor,p.project_id,'write');const user=(await db.query('SELECT id,org_id FROM users WHERE id=$1',[p.user_id])).rows[0];invariant(user,'用户不存在。');await db.query("INSERT INTO project_members(project_id,user_id,party_org_id,role) VALUES($1,$2,$3,$4) ON CONFLICT(project_id,user_id) DO UPDATE SET role=$4,status='active'",[p.project_id,p.user_id,user.org_id,p.role]);await audit(db,actor,action,p.project_id,{user_id:p.user_id});return {id:p.user_id,status:'active'};
  }
  if(action==='project.member.remove'){
    requireRole(actor,['ops']);const p=z.object({project_id:uuid,user_id:uuid}).strict().parse(payload);const project=await projectAccess(db,actor,p.project_id,'write');invariant(p.user_id!==project.created_by&&p.user_id!==project.owner_id,'请先完成项目负责人交接。');await db.query("UPDATE project_members SET status='revoked' WHERE project_id=$1 AND user_id=$2",[p.project_id,p.user_id]);await audit(db,actor,action,p.project_id,{user_id:p.user_id});return {status:'revoked'};
  }
  if(action==='plan.save')return createPlan(payload,ctx);
  if(action==='plan.select_for_quote'){
    const p=z.object({id:uuid,expected_revision:z.number().int(),expected_project_revision:z.number().int()}).strict().parse(payload);const reference=(await db.query('SELECT project_id FROM plan_revisions WHERE id=$1',[p.id])).rows[0];invariant(reference,'方案不存在。');const project=await projectAccess(db,actor,reference.project_id,'write');const plan=(await db.query('SELECT * FROM plan_revisions WHERE id=$1 FOR UPDATE',[p.id])).rows[0];expectedRevision(plan.revision,p.expected_revision);expectedRevision(project.revision,p.expected_project_revision);invariant(plan.status==='released','请先发布需要报价的方案。');invariant(['needs_confirmation','planning','pricing'].includes(project.stage),'已进入签约后的调整请通过变更申请处理。');const updated=(await db.query('UPDATE projects SET selected_quote_plan_revision_id=$2,revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *',[project.id,p.id])).rows[0];await audit(db,actor,action,project.id,{plan_revision_id:p.id});return updated;
  }
  if(action==='plan.clone'){
    const p=z.object({id:uuid,title:z.string().optional(),target_headcount:z.number().int().positive().optional()}).strict().parse(payload);const plan=(await db.query('SELECT * FROM plan_revisions WHERE id=$1',[p.id])).rows[0];invariant(plan,'方案不存在。','NOT_FOUND',404);await projectAccess(db,actor,plan.project_id,'write');const items:PlanItem[]=[];let changed=false;for(const item of plan.items as PlanItem[]){const resource=item.resource_id?(await db.query('SELECT status,published_revision_id FROM resources WHERE id=$1',[item.resource_id])).rows[0]:null;const unavailable=item.resource_id&&resource?.status!=='published',updated=item.resource_revision_id&&resource?.published_revision_id!==item.resource_revision_id;changed=changed||!!unavailable||!!updated;items.push({...item,confirmed:false,...(unavailable?{resource_id:null,resource_revision_id:null,sku_id:null,unit_price_minor:null,pricing_rule:undefined,locked:false,price_source:'inquiry' as const,notes:(item.notes+' 原资源已不可用，请重新选择。').slice(0,2000)}:updated&&resource?{resource_revision_id:resource.published_revision_id,unit_price_minor:null,pricing_rule:undefined,price_source:'inquiry' as const}:{})});}const copy=await createPlan({project_id:plan.project_id,title:p.title||`${plan.title} · 备选`,items},ctx);return changed?{...copy,warnings:[...copy.warnings,'来源资源发生变化的条目已重新绑定或解除资源关联，原价格假设已清空，需重新确认。']}:copy;
  }
  if(action==='plan.release'||action==='plan.activate'){
    const p=z.object({id:uuid,expected_revision:z.number().int(),expected_project_revision:z.number().int().optional()}).strict().parse(payload);const reference=(await db.query('SELECT project_id FROM plan_revisions WHERE id=$1',[p.id])).rows[0];invariant(reference,'方案不存在。','NOT_FOUND',404);const currentProject=await projectAccess(db,actor,reference.project_id,'write');const plan=(await db.query('SELECT * FROM plan_revisions WHERE id=$1 FOR UPDATE',[p.id])).rows[0];expectedRevision(plan.revision,p.expected_revision);
    if(action==='plan.release')invariant(currentProject.requirements.confirmed_at!==null,'需求已经调整，请重新确认后再发布方案。','REQUIREMENTS_RECONFIRMATION_REQUIRED',409);
    if(action==='plan.release'){expectedRevision(plan.revision,p.expected_revision);invariant(plan.status==='draft'||plan.status==='in_review','此版本已经发布。');invariant(plan.items.length,'请先添加方案安排。');for(const item of plan.items as PlanItem[]){if(!item.resource_id)continue;const resource=(await db.query('SELECT status,published_revision_id FROM resources WHERE id=$1 FOR SHARE',[item.resource_id])).rows[0];invariant(resource?.status==='published','方案中有已下架资源，请复制或编辑草稿重新核验。');if(!item.resource_revision_id||item.resource_revision_id!==resource.published_revision_id)throw new DomainError(409,'RESOURCE_CHANGED',`${item.name}的来源资料已变化或尚未绑定，需重新核验保存后再发布。`);}const check=calculatePlan(plan.items);invariant(!check.warnings.length,check.warnings.join(' '));const result=(await db.query("UPDATE plan_revisions SET status='released',revision=revision+1 WHERE id=$1 RETURNING *",[p.id])).rows[0];await audit(db,actor,action,p.id);return result;}
    requireRole(actor,['ops']);const project=(await db.query('SELECT revision FROM projects WHERE id=$1 FOR UPDATE',[plan.project_id])).rows[0];expectedRevision(project.revision,p.expected_project_revision);const {validateExecutionBaseline}=await import('./commerce');await validateExecutionBaseline(db,actor,plan.project_id,p.id);await db.query('UPDATE projects SET active_plan_revision_id=$2,revision=revision+1 WHERE id=$1',[plan.project_id,p.id]);await audit(db,actor,action,p.id);return {active_plan_revision_id:p.id};
  }
}

export async function readProjects(db:Sql,actor:Actor,projectId?:string) {
 db=ensureListContext(db,actor);
  const projects=(await listQuery(db,'projects',`SELECT DISTINCT p.*,m.role AS member_role FROM projects p LEFT JOIN project_members m ON m.project_id=p.id AND m.user_id=$1 AND m.status='active' AND (m.expires_at IS NULL OR m.expires_at>now())
    WHERE ($2::boolean OR m.user_id IS NOT NULL OR p.created_by=$1) AND (p.visibility<>'restricted' OR p.created_by=$1 OR p.owner_id=$1 OR m.user_id IS NOT NULL OR $3::boolean) ORDER BY p.updated_at DESC LIMIT 100`,[actor.id,actor.role==='ops'||(actor.role==='finance'&&actor.permissions.includes('project.finance')),actor.permissions.includes('project.restricted.read')||(actor.role==='finance'&&actor.permissions.includes('project.finance'))])).rows;
  const selectedRecord=projectId?await projectAccess(db,actor,projectId):projects[0];
  const safeProjects=projects.map(p=>canReadProjectDetails(actor,p)?privateProjectProjection(actor,p):{id:p.id,name:p.name,business_line:p.business_line,scenario:p.scenario,stage:p.stage,timezone:p.timezone,start_date:p.start_date,end_date:p.end_date,is_demo:p.is_demo,revision:p.revision});
  const selected=projectId||projects[0]?.id;
  let plans:any[]=[];let parties:any[]=[];let people:any[]=[];
  if(selected&&canReadProjectDetails(actor,selectedRecord||{})){plans=(await listQuery(db,'plans','SELECT * FROM plan_revisions WHERE project_id=$1 ORDER BY version_no DESC',[selected])).rows;
    if(actor.role==='ops'||actor.role==='client'){parties=(await (listRequest(db,'project_parties').entity?listQuery.bind(null,db,'project_parties'):db.query.bind(db))('SELECT DISTINCT o.id AS org_id,o.name FROM organizations o JOIN project_members m ON m.party_org_id=o.id WHERE m.project_id=$1 AND m.status=\'active\' AND (m.expires_at IS NULL OR m.expires_at>now())',[selected])).rows;people=(await (listRequest(db,'project_users').entity?listQuery.bind(null,db,'project_users'):db.query.bind(db))('SELECT u.id,u.name,u.role FROM users u JOIN project_members m ON m.user_id=u.id WHERE m.project_id=$1 AND m.status=\'active\' AND (m.expires_at IS NULL OR m.expires_at>now())',[selected])).rows;}}
  let participantPlan=null;
  const current=selectedRecord;
  if(current?.active_plan_revision_id){const plan=(await db.query("SELECT title,version_no,items FROM plan_revisions WHERE id=$1 AND project_id=$2 AND status IN ('released','superseded')",[current.active_plan_revision_id,current.id])).rows[0];if(plan)participantPlan={title:plan.title,version_no:plan.version_no,items:plan.items.map((i:PlanItem)=>({id:i.id,name:i.name,day:i.day,start_time:i.start_time,duration_minutes:i.duration_minutes}))};}
  const selectedProject=selectedRecord?(canReadProjectDetails(actor,selectedRecord)?privateProjectProjection(actor,selectedRecord):{id:selectedRecord.id,name:selectedRecord.name,business_line:selectedRecord.business_line,scenario:selectedRecord.scenario,stage:selectedRecord.stage,timezone:selectedRecord.timezone,start_date:selectedRecord.start_date,end_date:selectedRecord.end_date,is_demo:selectedRecord.is_demo,revision:selectedRecord.revision}):null;
  const visibleIds=isListTarget(db,'projects')?await listSourceIds(db,'projects'):[];const projectSummary=visibleIds.length?(await db.query('SELECT stage,count(*)::int AS count FROM projects WHERE id=ANY($1::uuid[]) GROUP BY stage',[visibleIds])).rows:[];
  return {projects:safeProjects,selectedProject,projectSummary,plans,participantPlan,project_parties:parties,project_users:people,templates:publicTemplates,stageLabels};
}
