import test from 'node:test';
import assert from 'node:assert/strict';
import {createDatabase} from '../src/lib/db';
import {seedDemo,DEMO} from '../src/lib/seed';
import {seedResources} from '../src/lib/resources';
import {createListContext,listQuery,parseListRequest} from '../src/lib/paging';
import {readProjects} from '../src/lib/project';
import {readList} from '../src/lib/lists';
import type {Actor} from '../src/lib/contracts';

test('cursor pages preserve authorized filtered totals and deep project links bypass the first page',async()=>{
 const db=await createDatabase({memory:true});try{
  await seedDemo(db);const actor=(await db.query("SELECT id,name,role,org_id,permissions,is_demo FROM users WHERE role='client' LIMIT 1")).rows[0] as Actor;
  await db.query("INSERT INTO projects(id,name,business_line,scenario,created_by,owner_id,target_headcount,created_at,updated_at) SELECT ('90000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,CASE WHEN n%2=0 THEN '目标项目 ' ELSE '其他项目 ' END||n,'corporate_event','team_building',$1,$1,10,'2020-01-01'::timestamptz,'2020-01-01'::timestamptz FROM generate_series(1,145) n",[actor.id]);
  const old='90000000-0000-4000-8000-000000000001';const deep=await readProjects(db,actor,old);assert.equal(deep.selectedProject?.id,old);assert.equal(deep.projects.length,20);assert.ok(!deep.projects.some(p=>p.id===old));
  let cursor:string|undefined,ids:string[]=[];do{const page=await readList(db,actor,'projects',{limit:20,cursor,filters:{q:'目标项目'}});assert.equal(page.page.total,72);assert.ok(page.items.length<=20);ids.push(...page.items.map(p=>p.id));cursor=page.page.next_cursor||undefined}while(cursor);assert.equal(ids.length,72);assert.equal(new Set(ids).size,72);
  const first=await readList(db,actor,'projects',{limit:20,filters:{q:'目标项目'}});await assert.rejects(readList(db,actor,'projects',{limit:20,cursor:first.page.next_cursor!,filters:{q:'其他项目'}}),(e:any)=>e.code==='INVALID_CURSOR');
  const other={...actor,id:'10000000-0000-4000-8000-000000000004'};const noLeak=await readList(db,other,'projects',{filters:{q:'目标项目'}});assert.equal(noLeak.page.total,0);assert.equal(noLeak.items.length,0);
  const bounded=createListContext(db,actor,{entity:'projects',limit:100});const capped=await listQuery(bounded.db,'projects','SELECT id,name FROM projects WHERE created_by=$1 ORDER BY id LIMIT 30',[actor.id]);assert.equal(capped.rows.length,100);assert.ok(capped.page.total>=145);assert.equal(capped.page.has_more,true);
  assert.throws(()=>parseListRequest(new URLSearchParams('limit=101')));assert.throws(()=>parseListRequest(new URLSearchParams('filters=[]')));
  const empty=await readList(db,actor,'projects',{filters:{q:'不存在的项目'}});assert.equal(empty.page.total,0);assert.equal(empty.page.has_more,false);
  await seedResources(db);const ops=(await db.query("SELECT id,name,role,org_id,permissions,is_demo FROM users WHERE role='ops' LIMIT 1")).rows[0] as Actor;
  for(const entity of ['resources','suppliers','quotes','commercial_balances','participations','feedback','publications','discussionMessages','savedItems','referralLinks','reports','expertOrders','cms_entries','cms_versions','reportCatalog','projectMembers','project_users','project_parties','serviceCases','activityDeliveries','operationsQueue','operationsFailures','provider_operations','assets','available_users']){const page=await readList(db,ops,entity,{project_id:DEMO.project});assert.ok(Array.isArray(page.items),entity);assert.ok(page.items.length<=20,entity)}
  const publicResources=await readList(db,null,'resources',{filters:{view:'public',city:'北京'}});assert.ok(publicResources.page.total>0);assert.ok(publicResources.items.every(r=>r.city==='北京'&&!('draft' in r)&&!('supplier_id' in r)));
  const templates=await readList(db,null,'templates',{});assert.ok(templates.items.length>0);
  await db.query("INSERT INTO payments(id,project_id,direction,purpose,related_id,amount_minor,status,provider,provider_ref,evidence_ref,entered_by,created_at) SELECT ('92000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,$1,'receivable','sales_order',$1,100,'succeeded','configured','paging-test-'||n,'演练：分页测试',$2,'2020-01-01'::timestamptz+n*interval '1 day' FROM generate_series(1,25) n",[DEMO.project,ops.id]);
  await db.query("INSERT INTO refunds(id,project_id,payment_id,amount_minor,currency,status,reason,created_by) VALUES('93000000-0000-4000-8000-000000000001',$1,'92000000-0000-4000-8000-000000000001',100,'CNY','approved','演练：旧付款退款',$2)",[DEMO.project,ops.id]);
  const refunds=await readList(db,ops,'refunds',{project_id:DEMO.project,filters:{gateway_only:true,status_in:'approved,processing,failed'}});assert.equal(refunds.page.total,1);assert.equal(refunds.items[0].payment_id,'92000000-0000-4000-8000-000000000001');
 }finally{await db.close()}
});
