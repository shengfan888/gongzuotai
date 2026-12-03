export type DraftItem=Record<string,any>;
export type PlannerDraft={title:string;items:DraftItem[]};
export type PlannerHistory={past:PlannerDraft[];present:PlannerDraft;future:PlannerDraft[]};
export function publishedResource(resource:DraftItem):DraftItem{if('published' in resource&&!resource.published)return {...resource,status:'unavailable'};const p=resource.published;return p?{...resource,...p,id:resource.id,status:resource.status,published_revision_id:resource.published_revision_id||p.id,skus:p.attributes?.sku_snapshot||resource.skus||[]}:resource;}
export const initialHistory=(draft:PlannerDraft):PlannerHistory=>({past:[],present:structuredClone(draft),future:[]});
export function changeDraft(state:PlannerHistory,next:PlannerDraft):PlannerHistory{
 if(JSON.stringify(state.present)===JSON.stringify(next))return state;
 return {past:[...state.past.slice(-39),state.present],present:structuredClone(next),future:[]};
}
export function undoDraft(state:PlannerHistory):PlannerHistory{return state.past.length?{past:state.past.slice(0,-1),present:state.past[state.past.length-1],future:[state.present,...state.future]}:state;}
export function redoDraft(state:PlannerHistory):PlannerHistory{return state.future.length?{past:[...state.past,state.present],present:state.future[0],future:state.future.slice(1)}:state;}
export function copyDay(items:DraftItem[],sourceDay:number,targetDay:number,id:()=>string):DraftItem[]{
 if(sourceDay===targetDay||targetDay<1||targetDay>180||!Number.isInteger(targetDay))throw new Error('请选择不同的目标天数（1 至 180）。');
 const source=items.filter(i=>i.day===sourceDay);if(!source.length)throw new Error('来源日期还没有安排。');
 return [...items,...source.map(item=>({...structuredClone(item),id:id(),day:targetDay,confirmed:false,locked:false,price_source:item.unit_price_minor==null?'inquiry':item.price_source||'customer_assumption'}))];
}
const units:Record<string,string>={person:'人',table:'桌',room_night:'间夜',vehicle_day:'车天',hour:'小时',event:'场',item:'件',fixed:'固定服务'};
export function replaceResource(item:DraftItem,resource:DraftItem,sku?:DraftItem):DraftItem{
 if(item.locked)throw new Error('请先解锁这项安排。');
 return {...item,resource_id:resource.id,resource_revision_id:resource.published_revision_id??undefined,sku_id:sku?.id??null,name:resource.name,unit:units[sku?.unit]||sku?.unit||'场',quantity:'1',unit_price_minor:null,pricing_rule:undefined,confirmed:false,price_source:'inquiry'};
}
/** Reordering changes sequence within a day/track; locked times remain fixed anchors. */
export function reflowTimeline(items:DraftItem[]):DraftItem[]{
 const next=structuredClone(items),groups=new Map<string,DraftItem[]>();
 for(const item of next){if(item.optional)continue;const key=`${item.day}:${item.track||'主行程'}`;groups.set(key,[...(groups.get(key)||[]),item]);}
 const minute=(time:string)=>Number(time.slice(0,2))*60+Number(time.slice(3));
 for(const group of groups.values()){let cursor=Math.min(...group.map(i=>minute(i.start_time)));for(const item of group){if(item.locked){if(cursor>minute(item.start_time))throw new Error(`排序将挤占锁定安排「${item.name}」，请先调整时长或解锁。`);cursor=minute(item.start_time);}else item.start_time=String(Math.floor(cursor/60)).padStart(2,'0')+':'+String(cursor%60).padStart(2,'0');cursor+=Number(item.duration_minutes);if(cursor>1440)throw new Error(`第 ${item.day} 天的「${item.track||'主行程'}」已超出当天，请拆分安排。`);}}
 return next;
}
const comparedFields:Record<string,string>={name:'安排名称',resource_id:'资源',resource_revision_id:'资源资料版本',sku_id:'服务规格',day:'日期',start_time:'开始时间',duration_minutes:'时长',track:'并行分组',quantity:'数量',unit:'单位',unit_price_minor:'单价假设',pricing_rule:'计价规则',optional:'是否备选',locked:'是否锁定',notes:'安排说明'};
export function compareDrafts(before:PlannerDraft,after:PlannerDraft){
 const old=new Map(before.items.map((item,index)=>[item.id,{item,index}])),newItems=new Map(after.items.map((item,index)=>[item.id,{item,index}]));
 const rows:Array<{id:string;name:string;kind:'added'|'removed'|'changed';fields:Array<{key:string;label:string;before:any;after:any}>}>=[];
 for(const [id,{item,index}]of old){const next=newItems.get(id);if(!next){rows.push({id,name:item.name,kind:'removed',fields:[]});continue;}const fields=Object.entries(comparedFields).filter(([key])=>JSON.stringify(item[key]??null)!==JSON.stringify(next.item[key]??null)).map(([key,label])=>({key,label,before:item[key],after:next.item[key]}));if(index!==next.index)fields.push({key:'position',label:'显示顺序',before:index+1,after:next.index+1});if(fields.length)rows.push({id,name:next.item.name,kind:'changed',fields});}
 for(const [id,{item}]of newItems)if(!old.has(id))rows.push({id,name:item.name,kind:'added',fields:[]});
 return {titleChanged:before.title!==after.title,rows};
}
