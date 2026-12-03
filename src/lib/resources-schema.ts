import { resourceFieldStates,requiredResourceFields } from './resources-field-rules';
import { readEffectiveConfiguration } from './cms-configuration';
import { DomainError,invariant,Payload,Sql } from './contracts';
const labels:Record<string,string>={area:'面积（平方米）',layout:'可用布局',time_slots:'服务时段',room_type:'房型',bed_type:'床型',occupancy:'入住人数',breakfast:'早餐安排',menu:'菜单',tables:'桌数',seats_per_table:'每桌人数',minimum_spend:'最低消费（元）',vehicle_type:'车型',seats:'座位数',luggage:'行李容量',service_hours:'服务时长（小时）',model:'型号',quantity:'数量',dimensions:'尺寸',power:'供电要求',setup_time:'搭建时间',service_type:'服务类型',languages:'服务语言',hours:'服务小时数',photo_count:'交付照片数量',delivery_days:'交付天数',rights_scope:'使用权范围',material:'材质',minimum_quantity:'起订数量',lead_days:'提前预约天数',duration:'时长（分钟）',audience:'适用人群',weather_alternative:'天气备选安排',provider:'实际提供方',service_boundary:'服务边界',booking_conditions:'预约条件',region:'服务地区'};
const numeric=new Set(['area','occupancy','tables','seats_per_table','minimum_spend','seats','service_hours','quantity','hours','photo_count','delivery_days','minimum_quantity','lead_days','duration']);
export async function effectiveResourceCategories(db:Sql):Promise<Payload[]> {
 const base:Payload[]=(await db.query('SELECT * FROM resource_categories WHERE is_custom=false ORDER BY code')).rows.map(c=>({...c,review_interval_days:90,form_schema:c.required_fields.map((key:string)=>({key,label:labels[key]??key,type:numeric.has(key)?'number':'text',required:true,min:numeric.has(key)?(['minimum_spend','lead_days','delivery_days'].includes(key)?0:1):undefined}))}));
 const configured=(await readEffectiveConfiguration(db)).resource_categories??[];const map=new Map<string,Payload>(base.map(c=>[c.code,c]));for(const category of configured)map.set(category.code,{review_interval_days:90,...category});return [...map.values()];
}
export async function ensureResourceCategory(db:Sql,code:string) {
 const category=(await effectiveResourceCategories(db)).find(c=>c.code===code);invariant(category,'该服务类别尚未生效或已撤回，请联系运营确认。');await db.query('INSERT INTO resource_categories(code,label,schema_version,required_fields,photo_slots,is_special,is_custom) VALUES($1,$2,$3,$4,$5,$6,true) ON CONFLICT(code) DO NOTHING',[category.code,category.label,category.schema_version,category.required_fields,category.photo_slots,category.is_special??false]);return category;
}
export function validateResourceAttributes(category:Payload,attributes:Payload) {
 const next={...attributes},errors:Record<string,string>={},states:Record<string,string>={},conditions=resourceFieldStates(category.form_schema??[],attributes);for(const field of category.form_schema??[]){const value=next[field.key];if(!conditions[field.key].visible){states[field.key]='not_applicable';continue;}if(value===null||value===undefined||value===''||value==='unknown'){next[field.key]=null;states[field.key]='unknown';continue;}states[field.key]='unconfirmed';
  if(field.type==='number'){const n=typeof value==='number'?value:typeof value==='string'&&value.trim()?Number(value):NaN;if(!Number.isFinite(n)||(field.min!==undefined&&n<field.min)||(field.max!==undefined&&n>field.max))errors[field.key]=`${field.label}请填写有效范围内的数字；尚未知晓可暂留空。`;else next[field.key]=n;}
  else if(typeof value!=='string')errors[field.key]=`${field.label}请填写文字。`;
  else if(field.type==='select'&&!field.options?.some((o:Payload)=>o.value===value))errors[field.key]=`${field.label}请选择当前有效选项。`;
 }
 next.field_confirmation_state=states;if(Object.keys(errors).length)throw new DomainError(422,'RESOURCE_SCHEMA_INVALID','请检查分类字段的格式与范围。',errors);return next;
}

export function resourceRequiredFields(category:Payload,attributes:Payload){return requiredResourceFields(category.form_schema??(category.required_fields??[]).map((key:string)=>({key,type:'text',required:true})),attributes);}
export async function resourceReviewInterval(db:Sql,categoryCode:string){const category=await ensureResourceCategory(db,categoryCode),days=category.review_interval_days??90;invariant(Number.isInteger(days)&&days>=1&&days<=3650,'类别复核周期配置无效，请联系运营核对。');return {days,cms_revision_id:category.cms_revision_id??null};}
