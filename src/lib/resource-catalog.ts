import {type Actor,type Payload,type Sql,invariant} from './contracts';
import type {ListFilters} from './list-contract';
import {effectiveResourceCategories} from './resources-schema';
import {supplierMemberships,type SupplierCapability} from './resources-access';

type Membership=Record<string,any>&{capabilities:SupplierCapability[]};
export type ResourceCatalogView='public'|'management';
type Source={view:ResourceCatalogView;sql:string;params:any[]};
const filterNames=['view','q','category','city','status','status_in','status_not_in','id','id_in','min_capacity','include_unknown','saved_only','supplier_id'] as const;
const states=['unpublished','published','paused','archived'];
const cityFacetLimit=200;
export const RESOURCE_CANDIDATE_LIMIT=100;

/** One authorized relation is shared by lists, navigation counts and recommendation candidates. */
export function resourceCatalogSource(actor:Actor|null,memberships:Membership[],categories:Payload[],requested?:unknown):Source{
 invariant(requested===undefined||requested===''||requested==='public'||requested==='management','资源目录只支持 public 或 management 视图。','INVALID_FILTER',400);
 const owned=memberships.filter(member=>member.capabilities.includes('read')).map(member=>member.supplier_id);
 const view:ResourceCatalogView=requested==='public'?'public':requested==='management'||actor&&(actor.role==='ops'||actor.role==='supplier'||owned.length>0)?'management':'public';
 if(view==='management'){
  invariant(actor,'请先登录后管理资源。','UNAUTHENTICATED',401);
  invariant(actor.role==='ops'||owned.length>0,'没有当前供应商的资源管理权限。','FORBIDDEN',403);
 }
 const params:any[]=[],bind=(value:unknown)=>{params.push(value);return '$'+params.length};
 const categoryParameter=bind(categories.map(category=>category.code));
 const eligible=`r.status='published' AND p.status='approved' AND (p.evidence_valid_until IS NULL OR p.evidence_valid_until>now()) AND a.cooperation_status='active' AND p.category=ANY(${categoryParameter}::text[])`;
 const joins="FROM resources r LEFT JOIN resource_revisions p ON p.id=r.published_revision_id AND p.resource_id=r.id LEFT JOIN supplier_applications a ON a.supplier_id=r.supplier_id";
 if(view==='public')return {view,params,sql:`SELECT r.id,r.published_revision_id,p.name,p.category,p.city,p.address,p.description,p.capacity,r.status,r.is_demo,r.revision,p.created_at,COALESCE(p.reviewed_at,p.created_at) AS updated_at,to_jsonb(p) AS published,true AS selectable ${joins} WHERE ${eligible}`};
 return {view,params,sql:`SELECT r.*,to_jsonb(d) AS draft,to_jsonb(p) AS published,COALESCE((${eligible}),false) AS selectable ${joins} LEFT JOIN resource_revisions d ON d.id=r.draft_revision_id AND d.resource_id=r.id WHERE (${bind(actor!.role==='ops')}::boolean OR r.supplier_id=ANY(${bind(owned)}::uuid[]))`};
}

/** Resource-only filters are shared with the existing list paginator, so facets cannot drift. */
export function resourceFilterClauses(filters:ListFilters,options:{field:(key:string)=>string;bind:(value:unknown)=>string;actorId?:string;publicView:boolean}){
 const {field,bind,actorId,publicView}=options,clauses:string[]=[];
 for(const [key,value]of Object.entries(filters)){
  invariant((filterNames as readonly string[]).includes(key),'不支持的资源筛选字段：'+key,'INVALID_FILTER',400);
  if(value===undefined||value===''||value===false)continue;
  invariant(['string','number','boolean'].includes(typeof value)&&String(value).length<=(key==='id_in'?4000:200),'资源筛选条件过长或格式无效。','INVALID_FILTER',400);
  if(key==='view'||key==='include_unknown')continue;
  if(key==='supplier_id')invariant(!publicView,'公开目录不提供供应商内部编号筛选。','INVALID_FILTER',400);
  if(['category','city','status','id','supplier_id'].includes(key)){clauses.push(`${field(key)}::text=${bind(String(value))}`);continue;}
  if(key==='id_in'){const ids=String(value).split(',').map(id=>id.trim());invariant(ids.length<=100,'一次最多定位 100 条资源。','INVALID_FILTER',400);clauses.push(`${field('id')}::text=ANY(${bind(ids)}::text[])`);continue;}
  if(key==='status_in'||key==='status_not_in'){const selected=String(value).split(',').map(status=>status.trim()).filter(Boolean);invariant(selected.length>0&&selected.length<=20,'请选择有效的资源状态范围。','INVALID_FILTER',400);clauses.push(`${key==='status_not_in'?'NOT ':''}(${field('status')}::text=ANY(${bind(selected)}::text[]))`);continue;}
  if(key==='q'){const query=String(value).replace(/[\\%_]/g,'\\$&');clauses.push(`concat_ws(' ',${['name','description','city'].map(field).join(',')}) ILIKE ${bind('%'+query+'%')} ESCAPE '\\'`);continue;}
  if(key==='saved_only'){clauses.push(actorId?`EXISTS(SELECT 1 FROM saved_content saved WHERE saved.target_id=${field('id')}::text AND saved.user_id=${bind(actorId)}::uuid AND saved.kind='resource' AND saved.active)`:'false');continue;}
  if(key==='min_capacity'){const minimum=Number(value);invariant(Number.isFinite(minimum)&&minimum>=0,'容量筛选须为非负数。','INVALID_FILTER',400);const capacity=`NULLIF(${field('capacity')}::text,'')::numeric`;clauses.push(`(${capacity}>=${bind(minimum)}${filters.include_unknown===false?'':` OR ${capacity} IS NULL`})`);}
 }
 return clauses;
}

export function publicResourceProjection(row:Payload,categories:Payload[]){
 const published=row.published;
 const allowed=(categories.find(category=>category.code===published.category)?.required_fields??[]) as string[];
 const attributes=Object.fromEntries([...allowed,'included_items','excluded_items','accessibility_notes'].filter(key=>published.attributes[key]!==undefined).map(key=>[key,published.attributes[key]]));
 return {id:row.id,published_revision_id:row.published_revision_id,name:published.name,category:published.category,city:published.city,address:published.address,description:published.description,capacity:published.capacity,status:row.status,is_demo:row.is_demo,revision:row.revision,attributes,skus:published.attributes.sku_snapshot??[],price_status:'needs_inquiry',booking_mode:'inquiry_only',selectable:true,updated_at:published.reviewed_at??published.created_at};
}

/** Fixed aggregate queries; no full resource transfer or iteration through result pages. */
export async function readResourceCatalog(db:Sql,actor:Actor|null,filters:ListFilters={}){
 const [categories,memberships]=await Promise.all([effectiveResourceCategories(db),actor?supplierMemberships(db,actor):Promise.resolve([])]);
 const source=resourceCatalogSource(actor,memberships,categories,filters.view),params=[...source.params],bind=(value:unknown)=>{params.push(value);return '$'+params.length};
 const where=(omit?:string)=>resourceFilterClauses(Object.fromEntries(Object.entries(filters).filter(([key])=>key!==omit)),{field:key=>'v.'+key,bind,actorId:actor?.id,publicView:source.view==='public'}).join(' AND ')||'true';
 const matchedWhere=where(),categoryWhere=where('category'),cityWhere=where('city'),selectedCity=bind(String(filters.city||''));
 const rows=(await db.query(`WITH visible AS (${source.sql}),
  category_counts AS (SELECT category AS value,count(*)::int AS count,count(*) FILTER(WHERE selectable)::int AS selectable_count FROM visible v WHERE ${categoryWhere} GROUP BY category),
  city_counts AS (SELECT city AS value,count(*)::int AS count,count(*) FILTER(WHERE selectable)::int AS selectable_count FROM visible v WHERE ${cityWhere} GROUP BY city),
  chosen_cities AS (SELECT * FROM city_counts ORDER BY (value=${selectedCity}) DESC,count DESC,value LIMIT ${cityFacetLimit+1})
 SELECT 'total' AS kind,'' AS value,count(*)::int AS count,count(*) FILTER(WHERE selectable)::int AS selectable_count FROM visible v WHERE ${matchedWhere}
 UNION ALL SELECT 'category',value,count,selectable_count FROM category_counts
 UNION ALL SELECT 'city',value,count,selectable_count FROM chosen_cities`,params)).rows;
 const totals=rows.find(row=>row.kind==='total')!,counts=new Map(rows.filter(row=>row.kind==='category').map(row=>[row.value,row]));
 const categoryFacets=categories.map(category=>({code:category.code,label:category.label,count:Number(counts.get(category.code)?.count||0),selectable_count:Number(counts.get(category.code)?.selectable_count||0),active:true,schema_version:category.schema_version,is_special:!!category.is_special}));
 // Authorized historical resources remain maintainable after a custom category is withdrawn.
 if(source.view==='management')for(const [code,count]of counts)if(!categoryFacets.some(category=>category.code===code))categoryFacets.push({code,label:'已停用类别 · '+code,count:Number(count.count),selectable_count:0,active:false,schema_version:null,is_special:false});
 const currentCity=String(filters.city||'');
 const cityRows=rows.filter(row=>row.kind==='city').sort((a,b)=>Number(b.value===currentCity)-Number(a.value===currentCity)||Number(b.count)-Number(a.count)||(a.value<b.value?-1:a.value>b.value?1:0));
 return {view:source.view,selection_mode:'inquiry_only',total:Number(totals.count),selectable_total:Number(totals.selectable_count),categories:categoryFacets,cities:cityRows.slice(0,cityFacetLimit).map(row=>({value:row.value,label:row.value||'城市待核实',count:Number(row.count),selectable_count:Number(row.selectable_count)})),city_facets:{limit:cityFacetLimit,truncated:cityRows.length>cityFacetLimit},facet_semantics:'exclude_own_filter',filter_capabilities:{supported:filterNames.filter(key=>source.view==='management'||key!=='supplier_id'),statuses:source.view==='public'?['published']:states,category_source:'effective_resource_categories',city_match:'exact'},quick_select:{endpoint:'/api/v1/lists/resources',filters:{view:source.view},single_id:'id',multiple_ids:'id_in',id_in_limit:100},applied_filters:{...filters,view:source.view}};
}

/** Apply category/city before the bounded candidate window, and always report truncation. */
export async function readResourceCandidates(db:Sql,criteria:{category?:string;city?:string;headcount?:number},limit=RESOURCE_CANDIDATE_LIMIT){
 invariant(Number.isInteger(limit)&&limit>=1&&limit<=RESOURCE_CANDIDATE_LIMIT,'资源候选上限须为 1 至 100。','INVALID_FILTER',400);
 const categories=await effectiveResourceCategories(db),source=resourceCatalogSource(null,[],categories,'public'),params=[...source.params],bind=(value:unknown)=>{params.push(value);return '$'+params.length};
 const clauses=resourceFilterClauses({category:criteria.category},{field:key=>'v.'+key,bind,publicView:true});
 const city=String(criteria.city||'').trim().replace(/市$/,'');if(city)clauses.push(`(regexp_replace(v.city,'市$','')=${bind(city)} OR v.city='')`);
 const preferred=criteria.headcount&&Number.isInteger(criteria.headcount)&&criteria.headcount>0?`(v.capacity>=${bind(criteria.headcount)}) DESC NULLS LAST,`:'';
 const rows=(await db.query(`SELECT v.*,count(*) OVER()::int AS catalog_total FROM (${source.sql}) v WHERE ${clauses.join(' AND ')||'true'} ORDER BY ${preferred}v.updated_at DESC,v.id LIMIT ${bind(limit)}`,params)).rows,total=Number(rows[0]?.catalog_total||0);
 return {resources:rows.map(row=>publicResourceProjection(row,categories)),candidate_scope:{view:'public',category:criteria.category||null,city:city||null,city_match:'normalized_city_suffix',filtered_total:total,returned:rows.length,limit,truncated:total>rows.length}};
}
