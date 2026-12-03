import {z} from 'zod';
import {appMode} from './config';
import {resourceConditionErrors} from './resources-field-rules';
import {publicDetailsSchema} from './public-details';
import {invariant,type Sql,type Payload} from './contracts';

const label=z.string().trim().min(1).max(120),key=z.string().regex(/^[a-z][a-z0-9_]{1,63}$/).refine(v=>!['__proto__','prototype','constructor','password','token','secret','phone','identity','health','cost','bank_account','consent'].includes(v),'此字段标识为系统保留项'),line=z.enum(['private_travel','corporate_event','vip_reception']);
export const configurationTypes=['business_scenarios','resource_category','requirement_schema','plan_template','service_hours','complaint_info','duty_contacts'] as const;
export const configurableField=z.object({key,label,type:z.enum(['text','number','textarea','select']),required:z.boolean().default(false),options:z.array(z.object({value:label,label}).strict()).max(50).optional(),min:z.number().optional(),max:z.number().optional()}).strict().superRefine((field,ctx)=>{if(field.type==='select'&&!field.options?.length)ctx.addIssue({code:'custom',message:'选择字段必须提供选项。'});if(field.options&&new Set(field.options.map(o=>o.value)).size!==field.options.length)ctx.addIssue({code:'custom',message:'选项值不能重复。'});if(field.min!=null&&field.max!=null&&field.min>field.max)ctx.addIssue({code:'custom',message:'最小值不能大于最大值。'});});
const fields=z.array(configurableField).min(1).max(40).refine(v=>new Set(v.map(f=>f.key)).size===v.length,'字段标识不能重复。');
const resourceCondition=z.object({field:key,operator:z.enum(['eq','includes']),value:z.union([z.string().trim().min(1).max(200),z.number().finite()])}).strict();
const resourceFields=z.array(configurableField.safeExtend({visible_when:resourceCondition.optional(),required_when:resourceCondition.optional()})).min(1).max(40).superRefine((definitions,ctx)=>{if(new Set(definitions.map(f=>f.key)).size!==definitions.length)ctx.addIssue({code:'custom',message:'字段标识不能重复。'});for(const message of resourceConditionErrors(definitions))ctx.addIssue({code:'custom',message});});
const safeLine=z.string().trim().min(1).max(2000);
const schemas:Record<string,z.ZodType>={
 business_scenarios:z.object({business_line:line,options:z.array(z.object({code:label,label,description:z.string().max(500).optional()}).strict()).min(1).max(50)}).strict().refine(v=>new Set(v.options.map(o=>o.code)).size===v.options.length,'场景标识不能重复。'),
 resource_category:z.object({code:key,label,required_fields:z.array(key).max(40),photo_slots:z.array(key).max(30),form_schema:resourceFields,review_interval_days:z.number().int().min(1).max(3650).default(90),is_special:z.boolean().default(false)}).strict().superRefine((c,ctx)=>{for(const required of c.required_fields)if(!c.form_schema.some(f=>f.key===required&&f.required))ctx.addIssue({code:'custom',message:`必填项 ${required} 需要对应必填表单字段。`});if(new Set(c.photo_slots).size!==c.photo_slots.length)ctx.addIssue({code:'custom',message:'照片槽位不能重复。'});}),
 requirement_schema:z.object({business_line:line,fields}).strict(),
 plan_template:z.object({public_details:publicDetailsSchema.optional(),id:z.string().regex(/^[a-z][a-z0-9-]{1,70}$/),business_line:line,scenario:label,description:z.string().min(1).max(3000),days:z.number().int().min(1).max(180),headcount:z.number().int().min(1).max(10000),items:z.array(z.object({name:label,day:z.number().int().min(1).max(180),start_time:z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),duration_minutes:z.number().int().min(1).max(1440),unit:z.string().min(1).max(20),track:z.string().max(80).default('主行程'),notes:z.string().max(1000).default('')}).strict()).min(1).max(100)}).strict().refine(v=>v.items.every(i=>i.day<=v.days),'安排天数不能超过模板总天数。'),
 service_hours:z.object({timezone:z.literal('Asia/Shanghai'),schedule:z.array(z.object({days:z.array(z.number().int().min(0).max(6)).min(1).max(7),start:z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),end:z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)}).strict()).min(1).max(14),note:z.string().max(1000).default('')}).strict().refine(v=>v.schedule.every(s=>s.start<s.end),'每个服务时段的结束时间须晚于开始时间；跨午夜请拆成两个时段。'),
 complaint_info:z.object({channel:z.enum(['in_app','phone','email','web']),contact_label:label,contact_value:z.string().trim().max(200),response_note:safeLine}).strict().superRefine((v,ctx)=>{if(v.channel==='web'&&!/^https:\/\//.test(v.contact_value))ctx.addIssue({code:'custom',message:'网站联系方式须为 HTTPS 地址。'});if(v.channel!=='in_app'&&!v.contact_value)ctx.addIssue({code:'custom',message:'请填写对外服务联系方式。'});}),
 duty_contacts:z.object({primary:z.object({name:label,contact:safeLine}).strict(),backup:z.object({name:label,contact:safeLine}).strict(),coverage_note:safeLine}).strict(),
};
export function validateConfiguration(contentType:string,value:unknown,slug:string):Payload{
 const schema=schemas[contentType];if(!schema){invariant(value==null||typeof value==='object'&&Object.keys(value as object).length===0,'此文案类型不接受结构化配置。');return {};}
 const data=schema.parse(value) as Payload;
 if(!['complaint_info','duty_contacts'].includes(contentType)){const copy=JSON.stringify(data);invariant(!/(?:\+?86[\s-]?)?1[3-9]\d{9}/.test(copy)&&!/(身份证号|银行账号|内部成本|采购底价|病历详情|证件号码|匿名反馈原文)/.test(copy),'公开字典或模板包含受限信息，请移除或使用独立授权的资料流程。');}
 const expected=contentType==='resource_category'?'resource-category-'+data.code.replaceAll('_','-'):contentType==='plan_template'?'plan-template-'+data.id:['business_scenarios','requirement_schema'].includes(contentType)?contentType.replaceAll('_','-')+'-'+data.business_line.replaceAll('_','-'):contentType.replaceAll('_','-');
 invariant(slug===expected,`此配置的固定标识应为 ${expected}，以避免重复覆盖同一字典。`);return data;
}
export function validateConfiguredRequirements(configuration:{requirement_schemas:Payload[]},businessLine:string,requirements:Payload,options:{allowLegacy?:boolean}={}){
 const values=requirements.custom_fields;
 if(options.allowLegacy&&values===undefined&&requirements.custom_schema_revision_id===undefined)return;
 const schema=configuration.requirement_schemas.find(s=>s.business_line===businessLine);
 if(!schema){invariant(values===undefined||values&&typeof values==='object'&&!Array.isArray(values)&&Object.keys(values).length===0,'当前业务没有启用附加需求表单，请刷新后移除已过期字段。','SCHEMA_CHANGED',409);invariant(!requirements.custom_schema_revision_id,'附加表单版本已撤回，请刷新后核对。','SCHEMA_CHANGED',409);return;}
 invariant(requirements.custom_schema_revision_id===schema.cms_revision_id,'需求表单已经更新，请刷新后核对新增字段；已填资料仍可保留。','SCHEMA_CHANGED',409);
 invariant(values&&typeof values==='object'&&!Array.isArray(values),'请填写当前需求表单的附加字段。');
 const known=new Set(schema.fields.map((f:Payload)=>f.key));for(const name of Object.keys(values))invariant(known.has(name),`附加字段 ${name} 已不在当前表单中，请刷新后核对。`,'SCHEMA_CHANGED',409);
 for(const field of schema.fields){const value=values[field.key],empty=value===undefined||value===null||value==='';if(empty){invariant(!field.required,`请填写${field.label}。`);continue;}
  if(field.type==='number'){invariant(typeof value==='number'&&Number.isFinite(value),`${field.label}须填写有效数字。`);invariant(field.min==null||value>=field.min,`${field.label}不能小于 ${field.min}。`);invariant(field.max==null||value<=field.max,`${field.label}不能大于 ${field.max}。`);}
  else{invariant(typeof value==='string'&&value.trim().length>0&&value.length<=10000,`${field.label}须填写有效文字。`);if(field.type==='select')invariant(field.options.some((o:Payload)=>o.value===value),`${field.label}的选项已变更，请重新选择。`);}
 }
}
export async function readEffectiveConfiguration(db:Sql,options:{includePrivate?:boolean}={}){
 const rows=(await db.query(`SELECT e.content_type,e.id,e.is_demo,r.id AS revision_id,r.version_no,r.title,r.reviewed_at,r.structured_data FROM cms_entries e JOIN cms_revisions r ON r.id=e.published_revision_id AND r.entry_id=e.id LEFT JOIN media_assets a ON a.id=r.evidence_ref WHERE e.publication_state='published' AND r.status='approved' AND r.review_due>now() AND e.content_type=ANY($1::text[]) AND (NOT $2::boolean OR NOT e.is_demo) AND (NOT $2::boolean OR NOT r.requires_evidence OR (a.upload_completed AND a.status='active' AND a.scan_status='ready' AND a.review_state='approved' AND a.rights_confirmed AND NOT a.is_demo AND a.byte_size>0 AND a.source_hash IS NOT NULL)) ORDER BY e.published_at`,[configurationTypes.filter(t=>options.includePrivate||t!=='duty_contacts'),appMode()==='live'])).rows;
 const output:{business_scenarios:Payload[];resource_categories:Payload[];requirement_schemas:Payload[];templates:Payload[];service_hours:Payload|null;complaint_info:Payload|null;duty_contacts:Payload|null}={business_scenarios:[],resource_categories:[],requirement_schemas:[],templates:[],service_hours:null,complaint_info:null,duty_contacts:null};
 for(const row of rows){const data={...row.structured_data,schema_version:row.version_no,cms_revision_id:row.revision_id};if(row.content_type==='business_scenarios')output.business_scenarios.push(data);else if(row.content_type==='resource_category')output.resource_categories.push({review_interval_days:90,...data});else if(row.content_type==='requirement_schema')output.requirement_schemas.push(data);else if(row.content_type==='plan_template')output.templates.push({...data,title:row.title,is_demo:row.is_demo,source_cms_entry_id:row.id,information_updated_at:row.reviewed_at});else if(row.content_type==='service_hours')output.service_hours=data;else if(row.content_type==='complaint_info')output.complaint_info=data;else if(row.content_type==='duty_contacts'&&options.includePrivate)output.duty_contacts=data;}
 return output;
}
