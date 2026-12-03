import {z} from 'zod';
import {DomainError} from './contracts';

export type PortalSection='tourism'|'business'|'red';
export type IntentField={key:string;label:string;required?:boolean;hint?:string};
export type ServiceTag={code:string;label:string;group:string;portal:PortalSection;business_line:'private_travel'|'corporate_event'|'vip_reception';scenario:string;scenario_tag?:string;description:string;fields?:IntentField[]};
const travel=(code:string,label:string,group:string,description:string,fields:IntentField[]=[],scenario='service_request',scenario_tag?:string):ServiceTag=>({code,label,group,description,fields,scenario,scenario_tag,portal:'tourism',business_line:'private_travel'});
const business=(code:string,label:string,scenario:string,description:string,line:'corporate_event'|'vip_reception'='corporate_event',scenario_tag?:string):ServiceTag=>({code,label,group:line==='vip_reception'?'接待安排':'会议与团队',portal:'business',business_line:line,scenario,scenario_tag,description});
export const serviceTags:ServiceTag[]=[
 travel('custom_trip','定制游','出游方式','按时间、人数和偏好整理一份专属安排。'),
 travel('group_tour','跟团游','出游方式','先核对目的地与团期意向，再确认实际线路。',[{key:'destination',label:'想去哪里',required:true},{key:'departure_city',label:'从哪里出发'}]),
 travel('independent_trip','自由行','出游方式','按需安排住宿、交通或部分体验。'),
 travel('cruise','邮轮','出游方式','先记录航线、日期和人数，舱位与价格另行核对。',[{key:'cruise_route',label:'意向航线或出发港',required:true,hint:'尚未确定可填“希望推荐”。'},{key:'cabin_preference',label:'舱房偏好（选填）'}]),
 travel('solo_trip','独自游','和谁出游','按个人兴趣安排节奏。',[],'solo','solo_trip'),
 travel('family_trip','亲子游','和谁出游','按儿童年龄与同行安排核对适合的体验。',[],'family','family_trip'),
 travel('parents','长辈游','和谁出游','关注休息、步行距离与行程衔接。',[],'senior','parents'),
 travel('friends_trip','朋友游','和谁出游','一起商量活动、房间和费用安排。',[],'friends','friends_trip'),
 travel('partners','情侣游','和谁出游','按两个人的兴趣与纪念安排定制。',[],'couple','partners'),
 travel('three_generations','三代同游','和谁出游','兼顾不同年龄成员的节奏。',[],'family','three_generations'),
 travel('ticket','门票','单项服务','先询景点、使用日期和人数，不自动锁票。',[{key:'attraction',label:'景点或场馆名称',required:true}]),
 travel('visa','签证','单项服务','先了解目的地和出行安排；材料在实际办理时单独收集。',[{key:'destination',label:'目的地国家或地区',required:true},{key:'visa_purpose',label:'出行目的（选填）'}]),
 travel('tour_hotel','酒店','单项服务','核对地点、入住日期和房间需求。',[{key:'hotel_area',label:'入住城市或区域',required:true}]),
 travel('tour_transfer','接送','单项服务','按抵达与出发安排核对接送服务。',[{key:'pickup_route',label:'接送地点或路线',required:true}]),
 travel('charter','包车','单项服务','核对用车范围、时间和乘车人数。',[{key:'vehicle_route',label:'用车区域或路线',required:true}]),
 travel('travel_photo','旅拍','单项服务','说明拍摄地点、风格和交付意向。',[{key:'photo_location',label:'意向拍摄地点'}]),
 business('reception','接待','business','协调接送、住宿与用餐。','vip_reception'),
 business('meeting','会议','study_visit','整理会议目的、人数和场地需求。','corporate_event','meeting'),
 business('team_building','团建','team_building','结合团队目标、强度和室内备选安排。'),
 business('annual_event','年会','annual_event','统筹议程、场地和现场执行。'),
 business('celebration','庆典','annual_event','整理流程、布置与服务协作。'),
 business('salon','沙龙','salon','明确主题、席位与交流形式。'),
 business('study_visit','参访','study_visit','核对参访目的与接待单位。'),
 business('study_trip','研学','study_visit','明确学习对象、课程与参访安排。'),
 business('corporate_family','亲子活动','corporate_family','协调员工与家属的活动安排。'),
 business('business_transfer','接送','airport','核对站场、日期与接送安排。','vip_reception'),
 business('business_vehicle','用车','vehicle','安排礼宾与商务用车。','vip_reception'),
 business('business_hotel','酒店','hotel','协调商务住宿与入住安排。','vip_reception'),
 business('business_dining','宴请','dining','核对人数、用餐要求与场地。','vip_reception'),
 ...[{code:'party_education',label:'主题学习'},{code:'red_visit',label:'红色参访'},{code:'education_base',label:'教育基地'},{code:'on_site_teaching',label:'现场教学'}].map(({code,label}):ServiceTag=>({code,label,group:'红色党建',portal:'red',business_line:'corporate_event',scenario:'study_visit',scenario_tag:'party_education',description:'围绕主题、人数与行程，核对实际场地和教学安排。',fields:[{key:'learning_theme',label:'学习主题或活动目标',required:true},{key:'preferred_site',label:'意向地点（选填）'}]})),
];
export const portalNavigation=[{href:'/tourism',label:'旅游',section:'tourism'},{href:'/business',label:'商务接待',section:'business'},{href:'/red',label:'红色党建',section:'red'},{href:'/about',label:'公司简介'}] as const;
export const loginRoleOrder=['client','ops','supplier','participant','finance','expert'] as const;
export function serviceTag(code:unknown){return serviceTags.find(tag=>tag.code===code)}
export function intentFields(codes:string[]){const fields=new Map<string,IntentField>();for(const tag of serviceTags.filter(tag=>codes.includes(tag.code)))for(const field of tag.fields||[])fields.set(field.key,{...fields.get(field.key),...field,required:!!field.required||!!fields.get(field.key)?.required});return [...fields.values()]}
export function intentHref(tag:ServiceTag){const query=new URLSearchParams({intent:tag.code,business_line:tag.business_line,scenario:tag.scenario});if(tag.scenario_tag)query.set('scenario_tag',tag.scenario_tag);return '/requirements/new?'+query}
export const portalIntentSchema=z.object({primary_tag:z.string().min(1).max(80),tags:z.array(z.string().min(1).max(80)).min(1).max(12),answers:z.record(z.string(),z.string().trim().max(1000)).default({})}).strict();
export type PortalIntent=z.infer<typeof portalIntentSchema>;
/** Shared by the form and project commands; display labels never become business enum values. */
export function validatePortalIntentRequirements(requirements:Record<string,unknown>,businessLine:string,scenario:string):PortalIntent|undefined {
 if(requirements.service_intent==null)return;
 const value=portalIntentSchema.parse(requirements.service_intent),primary=serviceTag(value.primary_tag);
 if(!primary||primary.business_line!==businessLine||primary.scenario!==scenario)throw new DomainError(422,'INVALID_SERVICE_INTENT','服务标签与业务场景不一致，请重新选择。');
 if(!value.tags.includes(primary.code)||new Set(value.tags).size!==value.tags.length||value.tags.some(code=>!serviceTag(code)||serviceTag(code)!.business_line!==businessLine))throw new DomainError(422,'INVALID_SERVICE_INTENT','请使用当前业务的有效标签，且不要重复选择。');
 const ways=value.tags.filter(code=>serviceTag(code)?.group==='出游方式');if(ways.length>1)throw new DomainError(422,'INVALID_SERVICE_INTENT','请先选择一种主要出游方式，其他想法可写在需求说明中。');
 const fields=intentFields(value.tags);for(const key of Object.keys(value.answers))if(!fields.some(field=>field.key===key))throw new DomainError(422,'INVALID_SERVICE_INTENT','服务补充字段已不适用，请重新核对。');
 for(const field of fields)if(field.required&&!value.answers[field.key])throw new DomainError(422,'INVALID_SERVICE_INTENT',`请填写${field.label}。`);
 return value;
}
