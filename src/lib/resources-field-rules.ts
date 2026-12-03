/** Shared by the browser and server. Conditions are data, never expressions or code. */
export type ResourceFieldCondition={field:string;operator:'eq'|'includes';value:string|number};
export type ResourceRuleField={key:string;type:string;required?:boolean;visible_when?:ResourceFieldCondition;required_when?:ResourceFieldCondition;options?:{value:string;label?:string}[];min?:number;max?:number};
export type ResourceFieldState={visible:boolean;required:boolean};
const empty=(value:unknown)=>value===undefined||value===null||value===''||value==='unknown';

export function resourceConditionErrors(fields:ResourceRuleField[]):string[] {
 const errors:string[]=[],known=new Map(fields.map(field=>[field.key,field])),edges=new Map<string,string[]>();
 for(const field of fields){const dependencies:string[]=[];for(const condition of [field.visible_when,field.required_when]){
  if(!condition)continue;const source=known.get(condition.field);dependencies.push(condition.field);
  if(!source){errors.push(`${field.key} 的条件引用了不存在的字段 ${condition.field}。`);continue;}
  if(source.key===field.key)errors.push(`${field.key} 不能以自己作为条件。`);
  if(source.type==='number'){
   if(condition.operator!=='eq'||typeof condition.value!=='number'||!Number.isFinite(condition.value))errors.push(`${field.key} 的数字条件只支持与明确数字相等。`);
  }else if(typeof condition.value!=='string'||!condition.value.trim())errors.push(`${field.key} 的文字条件需要明确的非空文字。`);
  else if(source.type==='select'&&condition.operator==='eq'&&!source.options?.some(option=>option.value===condition.value))errors.push(`${field.key} 的条件值必须是 ${source.key} 的现有选项。`);
 }
 edges.set(field.key,dependencies);}
 const visited=new Set<string>(),visiting=new Set<string>();
 function visit(key:string){if(visiting.has(key)){errors.push('条件字段不能形成循环依赖。');return;}if(visited.has(key))return;visiting.add(key);for(const next of edges.get(key)||[])visit(next);visiting.delete(key);visited.add(key);}
 for(const field of fields)visit(field.key);return [...new Set(errors)];
}

export function resourceFieldStates(fields:ResourceRuleField[],values:Record<string,unknown>):Record<string,ResourceFieldState> {
 const known=new Map(fields.map(field=>[field.key,field])),states:Record<string,ResourceFieldState>={},visiting=new Set<string>();
 function matches(condition:ResourceFieldCondition){const source=known.get(condition.field);if(!source||!state(source.key).visible)return false;const value=values[source.key];if(empty(value))return false;
  if(source.type==='number'){const actual=typeof value==='number'?value:typeof value==='string'&&value.trim()?Number(value):NaN;return condition.operator==='eq'&&Number.isFinite(actual)&&typeof condition.value==='number'&&actual===condition.value;}
  if(typeof condition.value!=='string')return false;
  if(condition.operator==='includes')return typeof value==='string'?value.includes(condition.value):Array.isArray(value)&&value.some(item=>item===condition.value);
  return typeof value==='string'&&value.trim()===condition.value;
 }
 function state(key:string):ResourceFieldState {if(states[key])return states[key];if(visiting.has(key))throw new Error('资源字段条件存在循环，请联系运营修正配置。');const field=known.get(key);if(!field)return {visible:false,required:false};visiting.add(key);const visible=!field.visible_when||matches(field.visible_when),required=visible&&(!!field.required||!!field.required_when&&matches(field.required_when));visiting.delete(key);return states[key]={visible,required};}
 for(const field of fields)state(field.key);return states;
}

export function requiredResourceFields(fields:ResourceRuleField[],values:Record<string,unknown>) {const states=resourceFieldStates(fields,values);return fields.filter(field=>states[field.key].required).map(field=>field.key);}
export function resourceConditionDescription(condition:ResourceFieldCondition,fields:ResourceRuleField[]|Record<string,any>[]) {const field=fields.find(field=>field.key===condition.field);return `${(field as Record<string,any>|undefined)?.label||condition.field}${condition.operator==='eq'?'等于':'包含'}“${condition.value}”` ;}
