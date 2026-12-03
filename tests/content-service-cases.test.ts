import assert from 'node:assert/strict';
import { after,before,test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { createDatabase } from '../src/lib/db';
import { seedDemo } from '../src/lib/seed';
import { seedResources } from '../src/lib/resources';
import { seedParticipation } from '../src/lib/participation';
import { seedReportTemplates } from '../src/lib/reports';
import { handleContent,readContent,readSharedPublication } from '../src/lib/content';
import { handleServiceCases,readServiceCases } from '../src/lib/service-cases';
import type {Actor,Database,Payload} from '../src/lib/contracts';

let db:Database,ops:Actor,client:Actor,supplier:Actor,participant:Actor;
const project='30000000-0000-4000-8000-000000000001';
before(async()=>{db=await createDatabase({memory:true});await seedDemo(db);await db.transaction(async tx=>{await seedResources(tx);await seedParticipation(tx);await seedReportTemplates(tx);});const actors=(await db.query('SELECT id,name,role,org_id,permissions,is_demo FROM users')).rows as Actor[];ops=actors.find(a=>a.role==='ops')!;client=actors.find(a=>a.role==='client')!;supplier=actors.find(a=>a.role==='supplier')!;participant=actors.find(a=>a.role==='participant')!;});
after(async()=>{await db?.close();});
const run=(actor:Actor,action:string,payload:Payload)=>db.transaction(tx=>action.startsWith('service_case.')?handleServiceCases(action,payload,{db:tx,actor,now:new Date().toISOString()}):handleContent(action,payload,{db:tx,actor,now:new Date().toISOString()}));

test('published snapshots, public moderation, participant-only discussion, vote uniqueness and revoked share',async()=>{
  const reportId=randomUUID();await db.query(`INSERT INTO reports(id,project_id,created_by,audience,title,report_type,tier,template_id,template_version,source_snapshot_at,source_bundle,sections,status,job_state) VALUES($1,$2,$3,'public','演示宣传记录','publicity','free','standard',1,now(),'{}',$4,'approved','draft_ready')`,[reportId,project,ops.id,JSON.stringify([{heading:'活动记录',body:'本记录为隔离演示。'}])]);
  const publication=await run(ops,'publication.create',{report_id:reportId,title:'一次山野相聚',summary:'来自已批准的演示报告',authorization_note:'演示资料与公开用途已核对。'});
  await assert.rejects(readSharedPublication(db,publication.token),/暂不可访问/);
  await run(ops,'publication.review',{id:publication.id,expected_revision:publication.revision,decision:'approved',note:'已核对案例正文、摘要和本次公开授权。'});await run(ops,'publication.publish',{id:publication.id,expected_revision:publication.revision+1});assert.equal((await readSharedPublication(db,publication.token)).title,'一次山野相聚');
  const question=await run(participant,'discussion.create',{scope:'public',publication_id:publication.id,title:'适合家庭参加吗',body:'想了解家庭参与条件。'});
  const anonymous:any=await readContent(db,null);assert.equal(anonymous.discussionThreads.some((t:any)=>t.id===question.id),false);
  await run(ops,'discussion.moderate',{id:question.message_id,state:'visible',reason:'问题内容与公开服务相关。'});assert.equal(((await readContent(db,null)).discussionMessages as any[]).length,1);
  const discussion=await run(participant,'discussion.create',{scope:'project',project_id:project,title:'出行偏好',body:'希望留出自由交流时间。'});
  await assert.rejects(run(supplier,'discussion.message',{thread_id:discussion.id,body:'越权访问参与者讨论'}),/仅限本活动/);
  const poll=await run(client,'poll.create',{project_id:project,title:'下午偏好',options:['手作','散步'],closes_at:new Date(Date.now()+3600000).toISOString()});
  const id='61000000-0000-4000-8000-000000000001';await run(participant,'poll.vote',{id:poll.id,participation_id:id,option_index:0});await run(participant,'poll.vote',{id:poll.id,participation_id:id,option_index:1});assert.equal(Number((await db.query('SELECT count(*) n FROM poll_votes WHERE poll_id=$1',[poll.id])).rows[0].n),1);
  await assert.rejects(run(supplier,'poll.vote',{id:poll.id,participation_id:id,option_index:0}),/参与资格/);
  await run(ops,'publication.revoke',{id:publication.id,expected_revision:3,reason:'演示公开授权撤回'});await assert.rejects(readSharedPublication(db,publication.token),/暂不可访问/);
  assert.equal(((await readContent(db,null)).discussionMessages as any[]).length,0);
});

test('special services require structured fields and evidence, and medical result remains coordination-only',async()=>{
  const service=await run(ops,'service_case.create',{project_id:project,type:'medical_support',title:'受限陪诊协调演练',scope:'只协调接送、陪同和交接。',provider:'演示协调人员'});
  assert.equal(((await readServiceCases(db,supplier,project)).serviceCases as any[]).length,0);
  await assert.rejects(run(supplier,'service_case.update',{id:service.id,expected_revision:1,note:'越权更改'}),/没有该服务/);
  const active=await run(ops,'service_case.update',{id:service.id,expected_revision:1,status:'in_progress',note:'明确协调人员，开始收集必要资料。'});
  await assert.rejects(run(ops,'service_case.update',{id:service.id,expected_revision:active.revision,status:'delivered',note:'资料不齐尝试完成'}),/尚缺/);
  const assetId=randomUUID();await db.query(`INSERT INTO media_assets(id,owner_id,project_id,visibility,scan_status,rights_confirmed,purpose,original_name,storage_key,mime_type,byte_size,source_hash,review_state,is_demo) VALUES($1,$2,$3,'private','ready',true,'health','演练交接证明.pdf',$4,'application/pdf',100,'demo-proof','approved',true)`,[assetId,ops.id,project,`test/${assetId}.pdf`]);
  await run(ops,'service_case.authorize',{id:service.id,expected_revision:active.revision,user_id:client.id,allowed:true,reason:'授权客户确认本次流程协助交接'});
  const checkpoints=(await db.query('SELECT * FROM service_checkpoints WHERE case_id=$1 ORDER BY sequence_no',[service.id])).rows;
  for(const step of checkpoints){await run(ops,'service_case.checkpoint.deliver',{id:step.id,expected_revision:step.revision,...(step.evidence_required?{evidence_id:assetId}:{}),note:'按实际协调范围提交检查结果'});await assert.rejects(run(ops,'service_case.checkpoint.review',{id:step.id,expected_revision:2,decision:'accept',note:'提交人不能自行确认结果'}),/需要分开/);await run(client,'service_case.checkpoint.review',{id:step.id,expected_revision:2,decision:'accept',note:'客户已核对本次协调及交接'});}
  const delivered=await run(ops,'service_case.update',{id:service.id,expected_revision:active.revision+1,status:'delivered',details:{institution:'演示服务机构',appointment_at:new Date().toISOString(),authorized_contact:'项目指定联系人',handover_method:'现场授权交接'},note:'已完成约定陪同及交接。'});
  await assert.rejects(run(ops,'service_case.complete',{id:service.id,expected_revision:delivered.revision,evidence_id:assetId,result_status:'confirmed',note:'把协调完成误记为诊疗结果'}),/仅记录协调完成/);
  const done=await run(ops,'service_case.complete',{id:service.id,expected_revision:delivered.revision,evidence_id:assetId,result_status:'assistance_completed',note:'授权交接资料已核对，协调服务结束。'});assert.equal(done.status,'completed');assert.equal(done.result_status,'assistance_completed');
});
