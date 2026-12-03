import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createDatabase} from '../src/lib/db';
import {seedDemo,seedDemoReviewer,DEMO} from '../src/lib/seed';
import {seedResources,handleResources} from '../src/lib/resources';
import {handleCms} from '../src/lib/cms';
import {readList} from '../src/lib/lists';
import {readResourceCatalog} from '../src/lib/resource-catalog';
import {handlePlanningRules} from '../src/lib/planning-rules';
import {withPrivateMaterial} from '../src/lib/private-materials';
import {type Actor,type Database,type Payload} from '../src/lib/contracts';

async function isolated(work:(db:Database)=>Promise<void>){
 const previous={DATA_DIR:process.env.DATA_DIR,APP_MODE:process.env.APP_MODE,APP_ENV:process.env.APP_ENV};
 try{await withPrivateMaterial('ocr',async directory=>{process.env.DATA_DIR=directory;process.env.APP_MODE='demo';process.env.APP_ENV='test';const db=await createDatabase({memory:true});try{await seedDemo(db);await seedDemoReviewer(db);await seedResources(db);await work(db)}finally{await db.close()}})}finally{for(const [key,value]of Object.entries(previous))if(value===undefined)delete process.env[key];else process.env[key]=value;}
}
async function published(db:Database,owner:Actor,input:{name:string;category?:string;city?:string;status?:string;expires?:string}){
 const id=randomUUID(),revision=randomUUID();await db.query('INSERT INTO resources(id,supplier_id,name,category,city,status,created_by,is_demo) VALUES($1,$2,$3,$4,$5,$6,$7,true)',[id,owner.org_id,input.name,input.category||'venue',input.city||'北京',input.status||'published',owner.id]);
 await db.query("INSERT INTO resource_revisions(id,resource_id,version_no,name,category,city,status,attributes,created_by,evidence_valid_until) VALUES($1,$2,1,$3,$4,$5,'approved','{}',$6,$7)",[revision,id,input.name,input.category||'venue',input.city||'北京',owner.id,input.expires??null]);await db.query('UPDATE resources SET draft_revision_id=$2,published_revision_id=$2 WHERE id=$1',[id,revision]);return id;
}

test('catalog facets and quick lookup share published snapshots, effective categories and supplier authorization',async()=>isolated(async db=>{
 const users=(await db.query('SELECT id,name,role,org_id,permissions,is_demo FROM users')).rows as Actor[],supplier=users.find(user=>user.role==='supplier')!,client=users.find(user=>user.role==='client')!,ops=users.find(user=>user.role==='ops'&&user.permissions.includes('cms.edit'))!,reviewer=users.find(user=>user.permissions.includes('cms.review'))!;
 const run=(actor:Actor,action:string,payload:Payload)=>db.transaction(tx=>(action.startsWith('cms.')?handleCms:handleResources)(action,payload,{db:tx,actor,now:new Date().toISOString()}));
 const original=(await db.query("SELECT * FROM resources WHERE category='venue' AND status='published' LIMIT 1")).rows[0];
 await run(supplier,'resource.save',{id:original.id,expected_revision:original.revision,name:'未发布的保密草稿名称',category:'hotel',city:'保密草稿城市',attributes:{},category_change_confirmed:true});
 for(const actor of [null,client,supplier,ops]){
  const metadata=await readResourceCatalog(db,actor,{view:'public',category:'venue',city:original.city}),page=await readList(db,actor,'resources',{filters:{view:'public',category:'venue',city:original.city}});
  assert.equal(metadata.total,page.page.total);assert.equal(metadata.selectable_total,metadata.total);assert.ok(metadata.categories.find(category=>category.code==='venue')!.count>0);assert.ok(!metadata.cities.some(city=>city.value==='保密草稿城市'));
  const picked=await readList(db,actor,'resources',{filters:{view:'public',id:original.id}});assert.equal(picked.items[0].name,original.name);assert.equal(picked.items[0].category,'venue');assert.equal('draft' in picked.items[0],false);assert.equal('supplier_id' in picked.items[0],false);
  assert.equal((await readResourceCatalog(db,actor,{view:'public',q:'保密草稿'})).total,0);
 }
 // Logged-in ordinary viewers get the same snapshot semantics without spelling view=public.
 assert.equal((await readList(db,client,'resources',{filters:{id:original.id,category:'venue'}})).page.total,1);
 await assert.rejects(readList(db,client,'resources',{filters:{supplier_id:supplier.org_id!}}),(error:any)=>error.code==='INVALID_FILTER');
 const managed=await readResourceCatalog(db,supplier,{view:'management',q:'保密草稿'});assert.equal(managed.total,1);assert.equal(managed.categories.find(category=>category.code==='hotel')!.count,1);
 const org=randomUUID(),userId=randomUUID();await db.query("INSERT INTO organizations(id,name,kind,is_demo) VALUES($1,'另一个合成供应商','supplier',true)",[org]);await db.query("INSERT INTO users(id,name,role,org_id,is_demo) VALUES($1,'另一个供应商负责人','supplier',$2,true)",[userId,org]);await db.query("INSERT INTO supplier_members(supplier_id,user_id,role) VALUES($1,$2,'owner')",[org,userId]);await db.query("INSERT INTO supplier_applications(id,supplier_id,display_name,created_by,review_state,is_demo) VALUES($1,$2,'另一个合成供应商',$3,'approved',true)",[randomUUID(),org,userId]);const other:Actor={id:userId,name:'另一个供应商负责人',role:'supplier',org_id:org,permissions:[],is_demo:true};
 const otherPublic=await published(db,other,{name:'其他方的公开场地',city:'外方公开城市'});await run(other,'resource.save',{name:'其他方保密资源',category:'hotel',city:'外方保密城市',attributes:{}});
 assert.equal((await readList(db,supplier,'resources',{filters:{id:otherPublic}})).page.total,0);assert.equal((await readResourceCatalog(db,supplier,{view:'management',city:'外方保密城市'})).total,0);assert.ok(!(await readResourceCatalog(db,supplier,{view:'management'})).cities.some(city=>city.value==='外方公开城市'||city.value==='外方保密城市'));
 const paused=await published(db,supplier,{name:'已暂停资源',status:'paused'}),archived=await published(db,supplier,{name:'已归档资源',status:'archived'}),expired=await published(db,supplier,{name:'已过期资源',expires:'2000-01-01T00:00:00Z'});
 const quick=await readList(db,null,'resources',{filters:{id_in:[original.id,paused,archived,expired].join(',')}});assert.deepEqual(quick.items.map(resource=>resource.id),[original.id]);const unavailable=await readList(db,supplier,'resources',{filters:{id_in:[paused,archived,expired].join(',')}});assert.equal(unavailable.items.length,3);assert.ok(unavailable.items.every(resource=>resource.selectable===false&&resource.booking_mode==='unavailable'));
 await db.query("UPDATE supplier_applications SET cooperation_status='suspended' WHERE supplier_id=$1",[org]);assert.equal((await readList(db,null,'resources',{filters:{id:otherPublic}})).page.total,0);
 // CMS drafts do not create public navigation; an independent approval/publish makes it effective.
 const code='catalog_custom';await db.query("INSERT INTO resource_categories(code,label,is_custom) VALUES($1,'尚未生效的目录类别',true)",[code]);const custom=await published(db,supplier,{name:'CMS分类测试资源',category:code});
 let entry=await run(ops,'cms.save',{slug:'resource-category-catalog-custom',content_type:'resource_category',title:'目录分类配置',claim_text:'合成测试类别，以独立审核后的有效版本作为目录依据。',reviewer:reviewer.id,review_due:'2099-01-01T00:00:00Z',structured_data:{code,label:'已发布自定义类别',required_fields:['detail'],photo_slots:[],form_schema:[{key:'detail',label:'服务内容',type:'text',required:true}]}});
 assert.ok(!(await readResourceCatalog(db,null)).categories.some(category=>category.code===code));assert.equal((await readList(db,null,'resources',{filters:{id:custom}})).page.total,0);
 entry=await run(ops,'cms.submit',{id:entry.id,revision_id:entry.latest_revision_id,expected_revision:entry.revision});entry=await run(reviewer,'cms.review',{id:entry.id,revision_id:entry.latest_revision_id,expected_revision:entry.revision,decision:'approved',note:'已核对目录标签、分类字段与有效期。'});entry=await run(ops,'cms.publish',{id:entry.id,revision_id:entry.latest_revision_id,expected_revision:entry.revision});
 const effective=await readResourceCatalog(db,null,{category:code});assert.equal(effective.total,1);assert.equal(effective.categories.find(category=>category.code===code)!.label,'已发布自定义类别');assert.equal((await readList(db,null,'resources',{filters:{category:code}})).page.total,effective.total);
 await run(ops,'cms.withdraw',{id:entry.id,expected_revision:entry.revision,reason:'合成测试：停止采用本分类配置。'});assert.equal((await readResourceCatalog(db,null,{category:code})).total,0);assert.equal((await readResourceCatalog(db,supplier,{view:'management',category:code})).categories.find(category=>category.code===code)!.active,false);
 await db.query("UPDATE supplier_members SET status='revoked' WHERE user_id=$1",[other.id]);await assert.rejects(readResourceCatalog(db,other,{view:'management'}),(error:any)=>error.code==='FORBIDDEN');await assert.rejects(readResourceCatalog(db,null,{view:'management'}),(error:any)=>error.code==='UNAUTHENTICATED');
}));

test('recommendation filters precede the bounded candidate window and facets cover beyond the first page',async()=>isolated(async db=>{
 const ops=(await db.query("SELECT id,name,role,org_id,permissions,is_demo FROM users WHERE id='10000000-0000-4000-8000-000000000001'")).rows[0] as Actor;
 await db.query(`INSERT INTO resources(id,supplier_id,name,category,city,capacity,status,created_by,is_demo,created_at,updated_at)
  SELECT ('86000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,$1,CASE WHEN n<=105 THEN '同类礼品 ' ELSE '更新的其他类 ' END||n,CASE WHEN n<=105 THEN 'gift' ELSE 'venue' END,'筛选测试城',100,'published',$2,true,CASE WHEN n<=105 THEN '2020-01-01' ELSE '2030-01-01' END::timestamptz,now() FROM generate_series(1,135) n`,[DEMO.supplierOrg,'10000000-0000-4000-8000-000000000003']);
 await db.query(`INSERT INTO resource_revisions(id,resource_id,version_no,name,category,city,capacity,status,attributes,created_by,created_at,reviewed_at)
  SELECT ('87000000-0000-4000-8000-'||right(r.id::text,12))::uuid,r.id,1,r.name,r.category,r.city,r.capacity,'approved','{}',r.created_by,r.created_at,r.created_at FROM resources r WHERE r.id::text LIKE '86000000-%'`);
 await db.query("UPDATE resources SET draft_revision_id=('87000000-0000-4000-8000-'||right(id::text,12))::uuid,published_revision_id=('87000000-0000-4000-8000-'||right(id::text,12))::uuid WHERE id::text LIKE '86000000-%'");
 await db.query("UPDATE projects SET requirements=requirements||'{\"city\":\"筛选测试城市\"}'::jsonb WHERE id=$1",[DEMO.project]);
 const initial=await readList(db,null,'resources',{filters:{city:'筛选测试城'},limit:20});assert.ok(initial.items.every(resource=>resource.category==='venue'));
 let calls=0;const counted={query:async<T=Record<string,any>>(sql:string,params?:any[])=>{calls++;return db.query<T>(sql,params)}};const facets=await readResourceCatalog(counted,null,{category:'gift',city:'筛选测试城'});assert.equal(facets.total,105);assert.equal(facets.categories.find(category=>category.code==='venue')!.count,30);assert.equal(facets.categories.find(category=>category.code==='gift')!.count,105);assert.equal(facets.cities.find(city=>city.value==='筛选测试城')!.count,105);assert.ok(calls<=4,'facets must use fixed SQL queries, not traverse pages');
 const result=await db.transaction(tx=>handlePlanningRules('planning.recommend',{project_id:DEMO.project,category:'gift'},{db:tx,actor:ops,now:new Date().toISOString()}));assert.ok(result&&'candidate_scope' in result);assert.equal(result.candidate_scope.filtered_total,105);assert.equal(result.candidate_scope.returned,100);assert.equal(result.candidate_scope.truncated,true);assert.equal(result.recommendations.length,100);assert.ok(result.recommendations.every((candidate:Payload)=>candidate.name.startsWith('同类礼品')&&candidate.source_revision_id));
 const selected=result.recommendations.slice(0,3).map((candidate:Payload)=>candidate.resource_id);const quick=await readList(db,ops,'resources',{filters:{view:'public',category:'gift',id_in:selected.join(',')}});assert.equal(quick.items.length,3);assert.ok(quick.items.every(resource=>selected.includes(resource.id)&&!('draft' in resource)));
 await assert.rejects(readList(db,null,'resources',{filters:{id_in:Array.from({length:101},()=>selected[0]).join(',')}}),(error:any)=>error.code==='INVALID_FILTER');
}));
