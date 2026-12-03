import {createHash} from 'node:crypto';
import {DomainError,type Actor,type Sql} from './contracts';
import {listEntities,type ListFilters,type ListPage,type ListRequest} from './list-contract';
import {resourceFilterClauses} from './resource-catalog';

type Context={actor:Actor|null;request:ListRequest;pages:Record<string,ListPage>;sources:Map<string,{sql:string;params:any[]}>};
const contexts=new WeakMap<Sql,Context>();
export function createListContext(db:Sql,actor:Actor|null,request:ListRequest={}){
 const scoped:Sql={query:(sql,params)=>db.query(sql,params)};const context:Context={actor,request,pages:{},sources:new Map<string,{sql:string;params:any[]}>()};contexts.set(scoped,context);return {db:scoped,pages:context.pages};
}
export function ensureListContext(db:Sql,actor:Actor|null){return contexts.has(db)?db:createListContext(db,actor).db}
export async function listSourceIds(db:Sql,entity:string,column='id',booleanField?:string):Promise<any[]>{const source=contexts.get(db)?.sources.get(entity);if(!source)return [];if(!/^[a-z_]+$/.test(column)||booleanField&&!/^[a-z_]+$/.test(booleanField))throw Error('Invalid source key');return (await db.query(`SELECT DISTINCT ${column} FROM (${source.sql}) authorized_ids ${booleanField?'WHERE '+booleanField:''} ORDER BY ${column}`,source.params)).rows.map(r=>r[column])}
export function listRequest(db:Sql,entity:string):ListRequest{const c=contexts.get(db);return c?.request.entity===entity?c.request:{limit:20,filters:{}}}
export function isListTarget(db:Sql,...entities:string[]){const entity=contexts.get(db)?.request.entity;return !entity||entities.includes(entity)}
export function parseListRequest(params:URLSearchParams):ListRequest{
 const limit=Number(params.get('limit')||20);if(!Number.isInteger(limit)||limit<1||limit>100)throw new DomainError(400,'INVALID_PAGE','每页数量须为 1 至 100。');
 let filters:ListFilters={};try{const raw=JSON.parse(params.get('filters')||'{}');if(!raw||Array.isArray(raw)||typeof raw!=='object')throw Error();for(const [key,value] of Object.entries(raw)){if(!/^[a-z_]+$/.test(key)||!['string','number','boolean'].includes(typeof value)||String(value).length>(key==='id_in'?4000:200))throw Error();filters[key]=value as string|number|boolean}}catch{throw new DomainError(400,'INVALID_FILTER','筛选条件格式不正确，请重新选择。')}
 for(const key of ['q','status','stage','business_line','category','city','id','parent_id','thread_id','report_id','resource_id','sku_id','view'])if(params.has(key))filters[key]=params.get(key)!;
 const project_id=params.get('project_id')||undefined;if(project_id&&!/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(project_id))throw new DomainError(400,'INVALID_PROJECT','项目编号格式不正确。');
 const cursor=params.get('cursor')||undefined;if(cursor&&cursor.length>2500)throw new DomainError(400,'INVALID_CURSOR','分页位置已失效，请返回第一页。');return {limit,filters,project_id,cursor};
}
function hash(value:unknown){return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0,32)}
function literal(key:string){return "'"+key.replaceAll("'","''")+"'"}
const equalKeys=new Set(['id','status','direction','stage','business_line','category','city','project_id','supplier_id','org_id','user_id','target_user_id','owner_id','thread_id','report_id','resource_id','sku_id','entry_id','case_id','order_id','delivery_id','request_id','feedback_id','complaint_id','publication_id','item_id','type','kind','scope','registration_state','attendance_state','review_state','moderation_state','processing_state','role']);
const parentFields:Record<string,string>={discussionMessages:'thread_id',reportHistory:'report_id',serviceCaseEvents:'case_id',serviceCaseVersions:'case_id',supplierHelpEvents:'request_id',complaintEvents:'complaint_id',activityDeliveryRecipients:'delivery_id',cms_versions:'entry_id',supplierPrices:'sku_id',resourceAvailability:'inventory_pool_id',quoteHistory:'quote_id',orderHistory:'sales_order_id',expertScopes:'order_id',expertAssignments:'order_id',expertDeliveries:'order_id',expertMaterialRequests:'order_id',expertPaymentReviews:'order_id'};

/** Pagination is applied to an already authorized SQL relation, before projection and before transfer. */
export async function listQuery<T=Record<string,any>>(db:Sql,entity:string,sql:string,params:any[]=[],options:{resourceView?:'public'|'management'}={}):Promise<{rows:T[];page:ListPage}>{
 if(!listEntities.includes(entity))throw new Error('Unknown list entity '+entity);
 const context=contexts.get(db),request=listRequest(db,entity),filters=request.filters||{},limit=Math.max(1,Math.min(100,request.limit||20));
 // Remove only the legacy terminal cap. LIMIT 1 subqueries retain their domain meaning.
 const source=sql.trim().replace(/\s+LIMIT\s+\d+\s*;?$/i,'').replace(/;$/,'');
 context?.sources.set(entity,{sql:source,params});
 if(!isListTarget(db,entity))return {rows:[],page:{total:0,limit,has_more:false,next_cursor:null,start:0,end:0}};
 const args=[...params],bind=(value:unknown)=>{args.push(value);return '$'+args.length};
 const j='__data';const publicResource=entity==='resources'&&(options.resourceView?options.resourceView==='public':filters.view==='public'||!context?.actor);
 const field=(key:string)=>publicResource&&['name','category','city','description','capacity'].includes(key)?`${j}->'published'->>${literal(key)}`:`${j}->>${literal(key)}`;
 const clauses:string[]=[];
 if(entity==='resources')clauses.push(...resourceFilterClauses(filters,{field,bind,actorId:context?.actor?.id,publicView:publicResource}));
 else for(const [key,value] of Object.entries(filters)){
  if(value===undefined||value===''||value===false||key==='view'||key==='include_unknown')continue;
  if(equalKeys.has(key)){clauses.push(`${field(key)}=${bind(String(value))}`);continue}
  if(key==='id_in'){const ids=String(value).split(',');if(ids.length>100)throw new DomainError(400,'INVALID_FILTER','一次最多定位 100 条记录。');clauses.push(`${field('id')}=ANY(${bind(ids)}::text[])`);continue}
  if(key==='status_in'||key==='status_not_in'){const statuses=String(value).split(',').map(v=>v.trim()).filter(Boolean);if(!statuses.length||statuses.length>20)throw new DomainError(400,'INVALID_FILTER','请选择有效的状态范围。');clauses.push(`${key==='status_not_in'?'NOT ':''}(${field('status')}=ANY(${bind(statuses)}::text[]))`);continue}
  if(key==='gateway_only'&&entity==='refunds'){clauses.push(`EXISTS(SELECT 1 FROM payments paid WHERE paid.id::text=${field('payment_id')} AND paid.provider<>'manual')`);continue}
  if(key==='parent_id'){const parent=parentFields[entity];if(!parent)throw new DomainError(400,'INVALID_FILTER','这类列表不支持该关联筛选。');clauses.push(`${field(parent)}=${bind(String(value))}`);continue}
  if(entity==='resourceAvailability'&&['start_before','end_after'].includes(key)){const input=String(value);if(!/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(input)||!Number.isFinite(Date.parse(input)))throw new DomainError(400,'INVALID_FILTER','请选择有效的档期起止日期。');clauses.push(`(${field(key==='start_before'?'start_at':'end_at')})::timestamptz ${key==='start_before'?'<':'>'} ${bind(new Date(input).toISOString())}::timestamptz`);continue}
  if(key==='q'){const searchable=entity==='projects'?['name','scenario']:['name','title','subject','label','description','summary','city'];clauses.push(`concat_ws(' ',${searchable.map(field).join(',')},${['templates','publications'].includes(entity)?`${j}->'public_details'->>'themes'`:"''"}) ILIKE ${bind('%'+String(value).replace(/[\\%_]/g,'\\$&')+'%')} ESCAPE '\\'`);continue}
  if(key==='saved_only'){
   const user=context?.actor?.id;if(!user){clauses.push('false');continue}
   clauses.push(entity==='publications'?`EXISTS(SELECT 1 FROM content_reactions saved WHERE saved.publication_id::text=${field('id')} AND saved.user_id=${bind(user)}::uuid AND saved.kind='favorite' AND saved.active)`:`EXISTS(SELECT 1 FROM saved_content saved WHERE saved.target_id=${field('id')} AND saved.user_id=${bind(user)}::uuid AND saved.kind=${bind(entity==='resources'?'resource':'template')} AND saved.active)`);continue
  }
  if(key==='min_capacity'){const number=Number(value);if(!Number.isFinite(number)||number<0)throw new DomainError(400,'INVALID_FILTER','容量筛选须为非负数。');clauses.push(`(NULLIF(${field('capacity')},'')::numeric>=${bind(number)}${filters.include_unknown===false?'':` OR COALESCE(NULLIF(${field('capacity')},'')::numeric,0)=0`})`);continue}
  if(['region','duration','scale','budget_basis','max_budget_minor'].includes(key)){
   const details=`${j}->'public_details'`,days=`COALESCE(NULLIF(${details}->>'days','')::numeric,NULLIF(${j}->>'days','')::numeric)`,headcount=`COALESCE(NULLIF(${details}->>'headcount','')::numeric,NULLIF(${j}->>'headcount','')::numeric)`;
   if(key==='region')clauses.push(value==='unknown'?`COALESCE(${details}->>'region','')=''`:`${details}->>'region'=${bind(String(value))}`);
   if(key==='duration')clauses.push(value==='multi'?`${days}>=2`:`${days}=1`);
   if(key==='scale')clauses.push(value==='small'?`${headcount} BETWEEN 1 AND 10`:value==='medium'?`${headcount}>10 AND ${headcount}<=50`:`${headcount}>50`);
   if(key==='budget_basis')clauses.push(`COALESCE(${details}->>'budget_basis','pending')=${bind(String(value))}`);
   if(key==='max_budget_minor'&&['per_person','total'].includes(String(filters.budget_basis))){const amount=Number(value);if(!Number.isFinite(amount)||amount<0)throw new DomainError(400,'INVALID_FILTER','费用上限须为非负数。');clauses.push(`(NULLIF(${details}->>'budget_reference_minor','')::numeric<=${bind(amount)}${filters.include_unknown===false?'':` OR ${details}->>'budget_reference_minor' IS NULL`})`)}continue
  }
  throw new DomainError(400,'INVALID_FILTER','不支持的筛选字段：'+key);
 }
 if(filters.view==='public'&&['resources','publications'].includes(entity))clauses.push(`${field('status')}='published'`);
 if(publicResource)clauses.push(`${j}->'published'->>'status'='approved' AND (${j}->'published'->>'evidence_valid_until' IS NULL OR (${j}->'published'->>'evidence_valid_until')::timestamptz>now())`);
 const ascending=['suppliers','available_users','customer_organizations','project_users','supplierMembers','organization_members'].includes(entity);
 const sort=ascending?`COALESCE(${field('name')},'')`:`COALESCE(${field('created_at')},${field('updated_at')},${field('published_at')},${field('joined_at')},'')`;
 const key=`COALESCE(${field('id')},${field('asset_id')},concat_ws(':',${field('supplier_id')},${field('org_id')},${field('user_id')},${field('delivery_id')},${field('participation_id')},${field('report_id')},${field('case_id')},${field('revision')},${field('kind')},${field('target_id')},${field('key')},md5(${j}::text)))`;
 const relation=`WITH authorized AS (${source}), searchable AS (SELECT a.*,to_jsonb(a) AS __data FROM authorized a), filtered AS (SELECT * FROM searchable WHERE ${clauses.join(' AND ')||'true'}), keyed AS (SELECT *,${sort} AS __sort,${key} AS __key FROM filtered)`;
 const fingerprint=hash([entity,source,params,filters,context?.actor?.id,context?.actor?.role,context?.actor?.org_id,context?.actor?.permissions]);
 let cursor:{sort:string;key:string;seen:number}|undefined;
 if(request.cursor)try{const c=JSON.parse(Buffer.from(request.cursor,'base64url').toString('utf8'));if(c.v!==1||c.f!==fingerprint||typeof c.sort!=='string'||typeof c.key!=='string'||!Number.isSafeInteger(c.seen)||c.seen<0)throw Error();cursor=c}catch{throw new DomainError(400,'INVALID_CURSOR','筛选或访问权限已变化，请返回第一页继续浏览。')}
 const count=Number((await db.query(`${relation} SELECT count(*)::int AS total FROM filtered`,args)).rows[0]?.total||0);
 const condition=cursor?`WHERE (__sort,__key) ${ascending?'>':'<'} (${bind(cursor.sort)},${bind(cursor.key)})`:'';
 const result=(await db.query(`${relation} SELECT * FROM keyed ${condition} ORDER BY __sort ${ascending?'ASC':'DESC'},__key ${ascending?'ASC':'DESC'} LIMIT ${bind(limit+1)}`,args)).rows;
 const has_more=result.length>limit,chosen=result.slice(0,limit),last=chosen.at(-1),seen=cursor?.seen||0;
 const page:ListPage={total:count,limit,has_more,next_cursor:has_more&&last?Buffer.from(JSON.stringify({v:1,f:fingerprint,sort:last.__sort,key:last.__key,seen:seen+chosen.length})).toString('base64url'):null,start:chosen.length?seen+1:0,end:seen+chosen.length};
 if(context)context.pages[entity]=page;
 return {rows:chosen.map(({__data,__sort,__key,...row})=>row as T),page};
}
