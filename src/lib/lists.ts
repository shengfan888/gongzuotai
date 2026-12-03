import {type Actor,type Sql,DomainError} from './contracts';
import {createListContext,listQuery} from './paging';
import {listGroups,type ListRequest} from './list-contract';
import {readProjects,publicTemplates} from './project';
import {readResources} from './resources';
import {readCommerce} from './commerce';
import {readFinanceLedger} from './finance-ledger';
import {readParticipation} from './participation';
import {readContent} from './content';
import {readReports} from './reports';
import {readCms} from './cms';
import {readOrganizations} from './organizations';
import {readServiceCases} from './service-cases';
import {readActivityDelivery} from './activity-delivery';
import {readProjectMemberships} from './project-members';
import {readReadiness} from './operations-readiness';
import {readOperations} from './operations';
import {readEffectiveConfiguration} from './cms-configuration';
import {assertSupplierPermission} from './resources-access';
import {projectAccess} from './access';
import {resourceProjectScope} from './resources-project-scope';

export async function readAuxiliaryLists(db:Sql,actor:Actor){
 const args=[actor.id,actor.role==='ops',actor.role==='finance'&&actor.permissions.includes('project.finance'),actor.role==='ops'&&actor.permissions.includes('asset.sensitive.review')];
 const assets=(await listQuery(db,'assets',`SELECT a.id AS asset_id,a.id,a.owner_id,a.project_id,a.purpose,a.original_name,a.visibility,a.status,a.mime_type,a.upload_completed,a.scan_status,a.review_state,a.rights_confirmed,a.malware_scan_status,a.malware_scan_error,a.malware_scanned_at,a.created_at FROM media_assets a WHERE a.status='active' AND a.upload_completed AND (a.owner_id=$1 OR ($2::boolean AND a.purpose NOT IN ('finance','identity','health','visa','insurance')) OR ($3::boolean AND a.purpose='finance') OR ($4::boolean AND a.purpose IN ('identity','health','visa','insurance'))) AND (a.project_id IS NULL OR EXISTS(SELECT 1 FROM projects p WHERE p.id=a.project_id AND ($2::boolean OR $3::boolean OR p.created_by=$1 OR EXISTS(SELECT 1 FROM project_members m WHERE m.project_id=p.id AND m.user_id=$1 AND m.status='active' AND (m.expires_at IS NULL OR m.expires_at>now()))) AND ${resourceProjectScope(actor,'p','$1')}))`,args)).rows;
 const available_users=actor.role==='ops'?(await listQuery(db,'available_users',"SELECT id,name,role FROM users WHERE status='active'")).rows:[];
 return {assets,available_users};
}

export async function readList(db:Sql,actor:Actor|null,entity:string,request:ListRequest={}){
 const group=Object.keys(listGroups).find(key=>listGroups[key].includes(entity));if(!group)throw new DomainError(404,'LIST_NOT_FOUND','这个列表不存在。');
 const publicEntities=['resources','templates','publications','discussionThreads','discussionMessages','cms_public'];if(!actor&&!publicEntities.includes(entity))throw new DomainError(401,'UNAUTHENTICATED','请先登录后浏览授权记录。');
 const context=createListContext(db,actor,{...request,entity});db=context.db;let result:Record<string,any>={};
 const projectId=request.project_id;if(projectId&&actor)await projectAccess(db,actor,projectId);
 if(entity==='templates'){
  const configuration=await readEffectiveConfiguration(db),templates=[...configuration.templates,...publicTemplates.filter(t=>!configuration.templates.some(v=>v.id===t.id))];
  const page=await listQuery(db,entity,'SELECT * FROM jsonb_to_recordset($1::jsonb) AS t(id text,title text,business_line text,scenario text,description text,days integer,headcount integer,items jsonb,is_demo boolean,public_details jsonb)',[JSON.stringify(templates)]);return {items:page.rows,page:page.page};
 }
 if(entity==='supplierPrices'||entity==='resourceAvailability'){
  const parent=String(request.filters?.parent_id||request.filters?.sku_id||'');if(!/^[\da-f-]{36}$/i.test(parent))throw new DomainError(400,'PARENT_REQUIRED','请先选择需要查看历史的服务规格或库存池。');
  const resource=(await db.query(entity==='supplierPrices'?'SELECT r.supplier_id FROM service_skus s JOIN resources r ON r.id=s.resource_id WHERE s.id=$1':'SELECT r.supplier_id FROM inventory_pools p JOIN resources r ON r.id=p.resource_id WHERE p.id=$1',[parent])).rows[0];if(!resource)throw new DomainError(404,'NOT_FOUND','资源不存在或不可访问。');
  await assertSupplierPermission(db,actor!,resource.supplier_id,entity==='supplierPrices'?'finance':'read');
  const page=await listQuery(db,entity,entity==='supplierPrices'?'SELECT * FROM supplier_prices WHERE sku_id=$1':'SELECT * FROM availability WHERE inventory_pool_id=$1',[parent]);return {items:page.rows,page:page.page};
 }
 if(group==='projects')result=await readProjects(db,actor!,projectId);
 else if(group==='resources')result=await readResources(db,actor);
 else if(group==='commerce')result=await readCommerce(db,actor!,projectId);
 else if(group==='financeLedger')result=await readFinanceLedger(db,actor!,projectId);
 else if(group==='participation')result=await readParticipation(db,actor!,projectId);
 else if(group==='content')result=await readContent(db,actor,projectId);
 else if(group==='reports')result=await readReports(db,actor!,projectId);
 else if(group==='cms')result=await readCms(db,actor);
 else if(group==='organizations')result=await readOrganizations(db,actor);
 else if(group==='serviceCases')result=await readServiceCases(db,actor!,projectId);
 else if(group==='delivery')result=await readActivityDelivery(db,actor!,projectId);
 else if(group==='memberships')result=await readProjectMemberships(db,actor!,projectId);
 else if(group==='readiness')result=await readReadiness(db,actor!,projectId);
 else if(group==='operations'){result=await readOperations(db,actor!);result.operationsQueue=result.operationsSummary?.queue||[];result.operationsFailures=result.operationsSummary?.failures||[]}
 else if(['assets','available_users'].includes(entity))result=await readAuxiliaryLists(db,actor!);
 else if(entity==='quoteHistory'||entity==='orderHistory'){
  const parent=String(request.filters?.parent_id||''),collection=entity==='quoteHistory'?'quotes':'sales_orders';
  const parentContext=createListContext(db,actor,{entity:collection,project_id:projectId,filters:{id:parent}}),visible:Record<string,any>=await readCommerce(parentContext.db,actor!,projectId) as Record<string,any>,row=(visible[collection] as any[])?.find(r=>r.id===parent);
  if(!row)throw new DomainError(404,'NOT_FOUND','这项记录不存在或不可访问。');
  const page=await listQuery(db,entity,entity==='quoteHistory'?'SELECT * FROM quote_revisions WHERE quote_id=$1':'SELECT * FROM sales_order_versions WHERE sales_order_id=$1',[parent]);
  if(entity==='quoteHistory')for(const revision of page.rows)revision.lines=(await db.query('SELECT * FROM quote_lines WHERE quote_revision_id=$1 ORDER BY position',[revision.id])).rows;
  return {items:page.rows,page:page.page};
 }
 const items=Array.isArray(result[entity])?result[entity]:[];
 return {items,page:context.pages[entity]||{total:items.length,limit:request.limit||20,has_more:false,next_cursor:null,start:items.length?1:0,end:items.length}};
}
