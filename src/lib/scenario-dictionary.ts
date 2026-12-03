export type ScenarioOption={code:string;label:string};
export type ScenarioField={name:string;label:string;type?:'text'|'textarea'|'number'|'date'|'datetime-local'|'select';min?:number;max?:number;hint?:string;options?:ScenarioOptionValue[]};
type ScenarioOptionValue={value:string;label:string};
const options=(...labels:string[])=>labels.map(label=>({value:label,label}));
export const defaultScenarioOptions:Record<string,ScenarioOption[]>={
  private_travel:[{code:'service_request',label:'旅行与单项服务'},{code:'solo',label:'独自游'},{code:'family',label:'亲子游'},{code:'senior',label:'长辈游'},{code:'friends',label:'朋友游'},{code:'couple',label:'情侣游'}],
 corporate_event:[{code:'study_visit',label:'参访研学'},{code:'salon',label:'臻享沙龙'},{code:'team_building',label:'团建策划'},{code:'annual_event',label:'年会庆典'},{code:'corporate_family',label:'企业亲子'}],
 vip_reception:[{code:'business',label:'综合接待'},{code:'airport',label:'站场接待'},{code:'vehicle',label:'礼宾车辆'},{code:'hotel',label:'精选酒店'},{code:'dining',label:'商务私宴'},{code:'experience',label:'文旅体验'},{code:'medical_support',label:'陪诊协调'}],
};
export const scenarioTags:Record<string,Array<ScenarioOption&{scenario:string}>>={
 private_travel:[{code:'family_trip',label:'家庭',scenario:'family'},{code:'solo_trip',label:'独行',scenario:'solo'},{code:'girlfriends',label:'闺蜜',scenario:'friends'},{code:'friends_trip',label:'朋友',scenario:'friends'},{code:'single_friends',label:'朋友单身',scenario:'friends'},{code:'parents',label:'父母',scenario:'senior'},{code:'three_generations',label:'三代同游',scenario:'family'},{code:'partners',label:'伴侣',scenario:'couple'},{code:'wedding_photos',label:'婚纱旅拍',scenario:'couple'}],
 corporate_event:[{code:'meeting',label:'会议',scenario:'study_visit'},{code:'party_education',label:'党建',scenario:'study_visit'},{code:'public_welfare',label:'公益',scenario:'team_building'}],
};
const legacyScenarioLabels:Record<string,Record<string,string>>={private_travel:{'单人旅行':'solo','亲子家庭':'family','父母长辈':'senior','朋友结伴':'friends','情侣新婚':'couple'}};
export function canonicalScenario(line:string,value:string){return defaultScenarioOptions[line]?.find(s=>s.code===value||s.label===value)?.code||legacyScenarioLabels[line]?.[value]||value;}
export const scenarioRequirementFields:Record<string,Record<string,ScenarioField[]>>={
 private_travel:{
  solo:[{name:'single_room',label:'单房需求',type:'select',options:options('独立单房','可讨论房间组合','尚未确定')},{name:'companion_preference',label:'独处与陪同偏好',type:'select',options:options('自主出行','部分行程需要向导陪同','希望全程协调陪同','与顾问商量')}],
  family:[{name:'children_age_bands',label:'儿童年龄段（无需姓名和证件）'},{name:'guardian_arrangement',label:'监护与照看责任安排',type:'textarea'},{name:'family_goals',label:'家庭旅行目标',type:'select',options:options('学习体验','休闲娱乐','两者兼顾','尚未确定')}],
  senior:[{name:'walking_tolerance',label:'希望的单次步行距离或时间'},{name:'stairs_tolerance',label:'台阶与爬坡接受度'},{name:'rest_interval',label:'期望每隔多少分钟休息',type:'number',min:1,max:1440},{name:'accessibility_needs',label:'无障碍与行动协助需求',type:'textarea',hint:'仅记录所需服务条件，资源的无障碍能力仍需实际核验。'},{name:'dining_needs',label:'用餐与口味需求',type:'textarea'}],
  friends:[{name:'room_combination',label:'同行者房间组合',type:'textarea'},{name:'budget_alignment',label:'预算分歧与费用分担意向',type:'textarea'},{name:'confirmation_role',label:'希望由谁统一确认方案与付款安排',hint:'这里记录责任安排意向，实际确认权以项目成员授权为准。'},{name:'group_contact_role',label:'公共联络岗位或已指定联系人（不填手机号）'}],
  couple:[{name:'anniversary_date',label:'纪念日期（私密，可留空）',type:'date'},{name:'shooting_needs',label:'旅拍或婚纱拍摄需求',type:'textarea'},{name:'ceremony_preferences',label:'纪念体验与布置偏好',type:'textarea'},{name:'surprise_note',label:'惊喜安排与保密事项（私密）',type:'textarea'},{name:'private_contact_scope',label:'私密安排的联系范围（私密）',type:'textarea',hint:'仅创建人、项目负责人及明确获准人员可处理，不能默认公开给同行者。'}],
 },
 corporate_event:{
  study_visit:[{name:'participant_type',label:'参访或研学对象类型',type:'select',options:options('企业高管','企业员工','未成年人','混合人群，需分别安排')},{name:'study_objectives',label:'参访与课程目标',type:'textarea'},{name:'host_institution',label:'意向接待单位（未确认可留空）'},{name:'lecturer',label:'意向讲师与专业要求'},{name:'course_outline',label:'课程与访问安排',type:'textarea'},{name:'visit_restrictions',label:'访问限制与现场规则',type:'textarea'}],
  salon:[{name:'salon_theme',label:'沙龙主题'},{name:'host_notes',label:'主持人与主持要求'},{name:'guest_notes',label:'意向嘉宾与确认情况',type:'textarea',hint:'需求中记录的意向不表示嘉宾已确认出席。'},{name:'seating_notes',label:'席位与候补安排',type:'textarea'},{name:'speaking_order',label:'发言顺序与时长',type:'textarea'},{name:'disclosure_scope',label:'邀请与对外披露范围',type:'select',options:options('内部闭门','仅受邀人可见','经审核后可对外宣传')}],
  team_building:[{name:'activity_objectives',label:'团队活动目标',type:'textarea'},{name:'grouping_plan',label:'分组意向',type:'textarea'},{name:'intensity',label:'活动强度',type:'select',options:options('轻松交流','适度运动','较高强度，需核对适用条件','待推荐')},{name:'participation_restrictions',label:'参加限制与需适配条件',type:'textarea'},{name:'indoor_alternative',label:'室内或雨天替代安排',type:'textarea'},{name:'award_notes',label:'奖项与激励安排',type:'textarea'}],
  annual_event:[{name:'layout_notes',label:'场地布局意向',type:'textarea'},{name:'agenda_outline',label:'议程与流程',type:'textarea'},{name:'program_notes',label:'节目安排',type:'textarea'},{name:'recognition_notes',label:'表彰与颁奖需求',type:'textarea'},{name:'stage_equipment',label:'舞台、音视频与设备要求',type:'textarea'},{name:'setup_window',label:'布场与进场时间要求'},{name:'teardown_window',label:'撤场期限'},{name:'rehearsal_window',label:'彩排时间与参与岗位'}],
  corporate_family:[{name:'family_relationships',label:'员工与同行家属关系范围'},{name:'child_age_groups',label:'儿童年龄段'},{name:'grouping_plan',label:'家庭活动分组',type:'textarea'},{name:'care_responsibility',label:'照看责任与交接安排',type:'textarea'},{name:'brand_requirements',label:'企业品牌与现场呈现要求',type:'textarea'}],
 },
};
export const privateRequirementKeys=['anniversary_date','surprise_note','private_contact_scope','arrival_reference','arrival_time','privacy_note'];
