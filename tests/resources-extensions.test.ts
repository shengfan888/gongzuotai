import assert from 'node:assert/strict';
import { after,before,test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { createDatabase } from '../src/lib/db';
import { seedDemo } from '../src/lib/seed';
import { handleResources,maintainResources,readResources,seedResources } from '../src/lib/resources';
import { handleParticipation,readParticipation,seedParticipation } from '../src/lib/participation';
import { handleContent,readContent } from '../src/lib/content';
import type {Actor,Database,Payload} from '../src/lib/contracts';

let db:Database,ops:Actor,client:Actor,supplier:Actor,participant:Actor;
const project='30000000-0000-4000-8000-000000000001',supplierId='20000000-0000-4000-8000-000000000003';
before(async()=>{db=await createDatabase({memory:true});await seedDemo(db);await db.transaction(async tx=>{await seedResources(tx);await seedParticipation(tx);});const actors=(await db.query('SELECT id,name,role,org_id,permissions,is_demo FROM users')).rows as Actor[];ops=actors.find(a=>a.role==='ops')!;client=actors.find(a=>a.role==='client')!;supplier=actors.find(a=>a.role==='supplier')!;participant=actors.find(a=>a.role==='participant')!;});
after(async()=>{await db?.close();});
const run=(actor:Actor,action:string,payload:Payload)=>db.transaction(tx=>{const ctx={db:tx,actor,now:new Date().toISOString()};return action.startsWith('resource.')||action.startsWith('supplier.')?handleResources(action,payload,ctx):action.startsWith('participation.')?handleParticipation(action,payload,ctx):handleContent(action,payload,ctx);});

test('import merges only selected fields and rollback preserves later edits',async()=>{
  const preview=await run(supplier,'resource.import.preview',{rows:['A','B','C'].map(key=>({external_key:`extension-${key}`,name:`原名称${key}`,category:'venue',city:'北京',attributes:{area:100,layout:'原布局'}}))});
  const imported=await run(supplier,'resource.import.commit',{id:preview.id,expected_revision:preview.revision});const [a,b,c]=imported.results.map((r:Payload)=>r.resource_id);
  const mergePreview=await run(supplier,'resource.import.preview',{rows:[{external_key:'extension-A',name:'导入的新名称',category:'venue',city:'上海',attributes:{area:200,layout:'导入布局'}}]});
  const conflict=mergePreview.rows[0].conflict;assert.equal(conflict.merge_allowed,true);
  const merged=await run(supplier,'resource.import.commit',{id:mergePreview.id,expected_revision:1,selections:[{row:1,action:'merge',fields:['name','attributes.area'],expected_resource_revision:conflict.expected_resource_revision}]});
  let current=(await db.query('SELECT r.*,d.attributes FROM resources r JOIN resource_revisions d ON d.id=r.draft_revision_id WHERE r.id=$1',[a])).rows[0];assert.equal(current.name,'导入的新名称');assert.equal(current.city,'北京');assert.equal(current.attributes.area,200);assert.equal(current.attributes.layout,'原布局');assert.equal(current.attributes.time_slots,null);assert.deepEqual(current.attributes.field_confirmation_state,{area:'unconfirmed',layout:'unconfirmed',time_slots:'unknown'});
  const restored=await run(supplier,'resource.import.rollback',{id:merged.id,expected_revision:merged.revision});assert.equal(restored.status,'rolled_back');current=(await db.query('SELECT name FROM resources WHERE id=$1',[a])).rows[0];assert.equal(current.name,'原名称A');
  await run(supplier,'resource.save',{id:b,expected_revision:1,name:'人工后续修改',category:'venue',city:'北京'});
  const rollback=await run(supplier,'resource.import.rollback',{id:imported.id,expected_revision:imported.revision});assert.equal(rollback.status,'rollback_partial');assert.equal(rollback.results.filter((r:Payload)=>r.status==='retained').length,2);assert.equal((await db.query('SELECT status FROM resources WHERE id=$1',[c])).rows[0].status,'archived');assert.equal((await db.query('SELECT name FROM resources WHERE id=$1',[b])).rows[0].name,'人工后续修改');
});

test('supplier membership gates roles and private financial data without organization fallback',async()=>{
  const editor={...participant,role:'supplier',org_id:supplierId} as Actor;
  await assert.rejects(run(editor,'resource.save',{name:'冒认供应商',category:'venue',city:'北京'}),/岗位权限/);
  await run(supplier,'supplier.member.assign',{supplier_id:supplierId,user_id:participant.id,role:'editor'});
  const draft=await run(editor,'resource.save',{name:'编辑员草稿',category:'venue',city:'北京'});assert.ok(draft.id);
  const workspace:any=await readResources(db,editor);assert.equal(workspace.resources.some((r:Payload)=>r.skus.some((s:Payload)=>s.prices.length)),false);
  const price={sku_id:'53000000-0000-4000-8000-000000000001',amount_minor:50000,unit:'event',valid_from:new Date().toISOString(),valid_until:new Date(Date.now()+86400000*30).toISOString()};
  await assert.rejects(run(editor,'resource.price.save',price),/岗位权限/);await assert.rejects(run(editor,'supplier.member.assign',{supplier_id:supplierId,user_id:client.id,role:'owner'}),/岗位权限/);
  await assert.rejects(run(supplier,'supplier.member.revoke',{supplier_id:supplierId,user_id:supplier.id,expected_revision:1}),/另一名负责人/);
  const financeMember=await run(supplier,'supplier.member.assign',{supplier_id:supplierId,user_id:participant.id,role:'finance',expected_revision:1});assert.equal((await run(editor,'resource.price.save',price)).status,'quoted');await assert.rejects(run(editor,'resource.save',{name:'财务越权编辑',category:'venue',city:'北京'}),/岗位权限/);
  await run(supplier,'supplier.member.revoke',{supplier_id:supplierId,user_id:participant.id,expected_revision:financeMember.revision});await assert.rejects(run(editor,'resource.price.save',price),/岗位权限/);
});

test('help request assignment, replies and closing retain a readable history',async()=>{
  const help=await run(supplier,'supplier.help',{message:'请协助核对照片角度。'});const assigned=await run(ops,'supplier.help.assign',{id:help.id,owner_id:ops.id,expected_revision:help.revision});assert.equal(assigned.status,'assigned');
  const reply=await run(ops,'supplier.help.reply',{id:help.id,body:'已标明需要补充的两个角度，请拍摄后上传。',expected_revision:assigned.revision});const closed=await run(supplier,'supplier.help.close',{id:help.id,resolution:'已按说明补充资料。',expected_revision:reply.revision});assert.equal(closed.status,'closed');
  const workspace:any=await readResources(db,supplier);assert.equal(workspace.supplierHelpEvents.filter((e:Payload)=>e.request_id===help.id).length,3);await assert.rejects(run(ops,'supplier.help.reply',{id:help.id,body:'关闭后直接回复',expected_revision:closed.revision}),/重开/);
});

test('roster import reveals no phone mapping and only a verified matching account can claim',async()=>{
  const before=Number((await db.query('SELECT count(*) AS n FROM participations')).rows[0].n),users=Number((await db.query('SELECT count(*) AS n FROM users')).rows[0].n);
  const preview=await run(client,'participation.import.preview',{project_id:project,rows:[{name:'待认领儿童',phone:'19900000004',age_band:'child',relationship:'child'}]});assert.equal(JSON.stringify(preview).includes('19900000004'),false);assert.equal(JSON.stringify(preview).includes('target_phone_hash'),false);
  const job=await run(client,'participation.import.commit',{id:preview.id,expected_revision:1}),pendingId=job.results[0].id;assert.equal(Number((await db.query('SELECT count(*) AS n FROM participations')).rows[0].n),before);assert.equal(Number((await db.query('SELECT count(*) AS n FROM users')).rows[0].n),users);
  await assert.rejects(run(supplier,'participation.claim',{id:pendingId,guardian_consent:true}),/不可用/);await assert.rejects(run(participant,'participation.claim',{id:pendingId,phone:'19900000004',guardian_consent:true}),/Unrecognized key/);
  await db.query('UPDATE users SET phone_verified_at=NULL WHERE id=$1',[participant.id]);assert.equal(((await readParticipation(db,participant)).pendingRegistrations as Payload[]).length,0);await assert.rejects(run(participant,'participation.claim',{id:pendingId,guardian_consent:true}),/不可用/);
  await db.query('UPDATE users SET phone_verified_at=now() WHERE id=$1',[participant.id]);const own:any=await readParticipation(db,participant);assert.equal(own.pendingRegistrations[0].can_claim,true);assert.equal(JSON.stringify(own.pendingRegistrations).includes('target_phone_hash'),false);await assert.rejects(run(participant,'participation.claim',{id:pendingId}),/监护人/);
  await db.query('UPDATE projects SET target_headcount=1 WHERE id=$1',[project]);const claim=await run(participant,'participation.claim',{id:pendingId,guardian_consent:true});assert.equal(claim.registration_state,'waitlisted');const again=await run(participant,'participation.claim',{id:pendingId,guardian_consent:true});assert.equal(again.participation_id,claim.participation_id);
});

test('maintenance is deduplicated, retryable, honest about delivery and preserves booked orders',async()=>{
  const resource='50000000-0000-4000-8000-000000000003',rev=randomUUID(),request=randomUUID(),order=randomUUID(),reservation=randomUUID();
  await db.query("INSERT INTO resource_revisions(id,resource_id,version_no,name,category,city,description,capacity,status,attributes,confirmed_by,reviewed_by,evidence_valid_until,created_by) SELECT $1,resource_id,2,name,category,city,description,capacity,'approved',attributes,confirmed_by,reviewed_by,now()-interval '1 day',created_by FROM resource_revisions WHERE resource_id=$2 AND version_no=1",[rev,resource]);
  await db.query("UPDATE resources SET draft_revision_id=$2,published_revision_id=$2,next_review_at=now()-interval '1 day' WHERE id=$1",[resource,rev]);
  await db.query("INSERT INTO supplier_requests(id,project_id,supplier_org_id,title,scope,quantity,unit,created_by) VALUES($1,$2,$3,'保留旧采购','模拟已确认服务',1,'event',$4)",[request,project,supplierId,ops.id]);
  await db.query("INSERT INTO purchase_orders(id,project_id,supplier_org_id,request_id,title,scope,quantity,unit,total_minor,status,acceptance_criteria) VALUES($1,$2,$3,$4,'保留旧采购','模拟已确认服务',1,'event',100,'accepted','人工核验交付')",[order,project,supplierId,request]);
  await db.query("INSERT INTO reservations(id,project_id,purchase_order_id,supplier_org_id,sku_id,inventory_pool_id,start_at,end_at,quantity,confirmed_quantity,status) VALUES($1,$2,$3,$4,$5,$6,now()+interval '2 days',now()+interval '3 days',1,1,'confirmed')",[reservation,project,order,supplierId,'53000000-0000-4000-8000-000000000003','52000000-0000-4000-8000-000000000003']);
  const first=await maintainResources(db);assert.equal(first.paused,1);assert.equal(first.failed,0);const next=await maintainResources(db);assert.equal(next.created,0);assert.equal((await db.query('SELECT status FROM reservations WHERE id=$1',[reservation])).rows[0].status,'confirmed');assert.equal((await db.query('SELECT status FROM purchase_orders WHERE id=$1',[order])).rows[0].status,'accepted');
  let task=(await db.query("SELECT * FROM resource_maintenance_tasks WHERE resource_id=$1 AND reason='evidence_expired'",[resource])).rows[0];assert.equal(task.notification_state,'manual_required');assert.deepEqual(task.details.affected_project_ids,[project]);
  await assert.rejects(run(supplier,'resource.maintenance.resolve',{id:task.id,expected_revision:task.revision,note:'直接忽略过期证明'}),/仍未解决/);
  await run(ops,'resource.maintenance.retry',{id:task.id,expected_revision:task.revision,note:'再次准备待联系资料'});await maintainResources(db);assert.equal(Number((await db.query("SELECT count(*) AS n FROM outbox_events WHERE event_type='resource.maintenance' AND object_id=$1",[task.id])).rows[0].n),1);
  const proxy={...db,transaction:async <T>(fn:(tx:any)=>Promise<T>)=>db.transaction(tx=>fn({query:(sql:string,args?:any[])=>{if(sql.startsWith('SELECT DISTINCT v.project_id'))throw new Error('temporary reminder query failure');return tx.query(sql,args);}}))} as Database;
  task=(await db.query('SELECT * FROM resource_maintenance_tasks WHERE id=$1',[task.id])).rows[0];await run(ops,'resource.maintenance.retry',{id:task.id,expected_revision:task.revision,note:'验证重试恢复'});assert.equal((await maintainResources(proxy)).failed,1);task=(await db.query('SELECT * FROM resource_maintenance_tasks WHERE id=$1',[task.id])).rows[0];assert.equal(task.notification_state,'failed');assert.ok(new Date(task.next_attempt_at).getTime()>Date.now());await run(ops,'resource.maintenance.retry',{id:task.id,expected_revision:task.revision,note:'重试恢复正常'});assert.equal((await maintainResources(db)).prepared,1);
  const supplierWorkspace:any=await readResources(db,supplier);assert.equal(supplierWorkspace.resourceMaintenanceTasks.some((t:Payload)=>'affected_project_ids' in t.details),false);
});

test('switching participant context to client does not grant organizer discussion or poll results',async()=>{
  const disguised={...participant,role:'client',org_id:client.org_id} as Actor;
  const poll=await run(client,'poll.create',{project_id:project,title:'组织者查看的偏好',options:['上午','下午'],closes_at:new Date(Date.now()+3600000).toISOString(),result_visibility:'organizers'});
  assert.equal(((await readContent(db,disguised,project)).polls as Payload[]).find(p=>p.id===poll.id)!.results,null);
  await assert.rejects(run(disguised,'poll.create',{project_id:project,title:'身份标签越权',options:['A','B'],closes_at:new Date(Date.now()+3600000).toISOString()}),/组织者/);
  const discussion=await run(client,'discussion.create',{scope:'project',project_id:project,title:'参与者讨论',body:'仅有效参与者可见。'});
  await db.query("UPDATE participations SET registration_state='cancelled' WHERE project_id=$1 AND registered_by=$2",[project,participant.id]);const workspace:any=await readContent(db,disguised,project);assert.equal(workspace.discussionThreads.some((t:Payload)=>t.id===discussion.id),false);assert.equal(workspace.polls.some((p:Payload)=>p.id===poll.id),false);
});
