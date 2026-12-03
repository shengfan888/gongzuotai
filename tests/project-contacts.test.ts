import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createDatabase} from '../src/lib/db';
import {seedDemo,DEMO} from '../src/lib/seed';
import {executeCommand} from '../src/lib/dispatch';
import {createChallenge,verifyChallenge,userProjection} from '../src/lib/auth';
import {readProjectContact} from '../src/lib/project-contacts';
import {readProjects} from '../src/lib/project';
import {bundleFor,seedReportTemplates} from '../src/lib/reports';
import type {Actor,Payload} from '../src/lib/contracts';

test('every requirement entry collects a private callback number without granting phone identity or exposing cached data',async()=>{
 const db=await createDatabase({memory:true});
 try{
  await seedDemo(db);await seedReportTemplates(db);
  const users=(await db.query('SELECT * FROM users')).rows;
  const client=userProjection(users.find(user=>user.role==='client')!),ops=userProjection(users.find(user=>user.role==='ops')!),finance=userProjection(users.find(user=>user.role==='finance')!);
  const call=(actor:Actor,action:string,payload:Payload,key=randomUUID())=>executeCommand(db,actor,{action,payload},key);
  const base={name:'客户联系采集演练',business_line:'corporate_event',scenario:'team',target_headcount:12,requirements:{city:'北京',goals:'团队交流',business_reference:'20261202001',budget_reference:1500000},consent_service:true};
  const explicit={phone:'19912340001'};
  await assert.rejects(call(client,'project.create',base),{code:'PROJECT_CONTACT_REQUIRED'});
  await assert.rejects(call(ops,'project.create',base),{code:'CUSTOMER_CONTACT_REQUIRED'});
  await assert.rejects(call(client,'template.clone',{template_id:'beijing-team',target_headcount:12,consent_service:true}),{code:'PROJECT_CONTACT_REQUIRED'});
  const publication=randomUUID();
  await db.query("INSERT INTO publications(id,created_by,title,summary,business_line,status,token_hash,authorization_note,is_demo) VALUES($1,$2,'合成公开案例','仅用于复制入口验证','corporate_event','published',$3,'测试夹具，不代表实际授权',true)",[publication,ops.id,randomUUID()]);
  await assert.rejects(call(client,'publication.clone',{id:publication,name:'案例复制演练',target_headcount:12,consent_service:true}),{code:'PROJECT_CONTACT_REQUIRED'});
  await assert.rejects(call(client,'project.create',{...base,contact:explicit,requirements:{...base.requirements,custom_fields:{contact_phone:explicit.phone}}}),{code:'CONTACT_IN_REQUIREMENTS'});
  await assert.rejects(call(client,'project.create',{...base,contact:explicit,requirements:{...base.requirements,notes:`联系电话：${explicit.phone}`}}),{code:'CONTACT_IN_REQUIREMENTS'});
  const before=(await db.query('SELECT phone_lookup_hash,phone_cipher,phone_verified_at FROM users WHERE id=$1',[client.id])).rows[0];
  const key=randomUUID(),project=await call(client,'project.create',{...base,contact:explicit},key);
  assert.equal((await call(client,'project.create',{...base,contact:explicit},key)).id,project.id);
  assert.match((await db.query('SELECT request_hash FROM command_receipts WHERE actor_id=$1 AND idempotency_key=$2',[client.id,key])).rows[0].request_hash,/^contact-v1:[0-9a-f]{64}$/);
  const stored=(await db.query('SELECT * FROM project_contacts WHERE project_id=$1',[project.id])).rows[0];
  assert.equal(stored.verification_status,'unverified');assert.equal(stored.verified_at,null);assert.equal(stored.source,'provided');assert.ok(!JSON.stringify(stored).includes(explicit.phone));
  assert.deepEqual((await db.query('SELECT phone_lookup_hash,phone_cipher,phone_verified_at FROM users WHERE id=$1',[client.id])).rows[0],before);
  assert.equal((await readProjectContact(db,client,project.id)).contact?.phone,explicit.phone);
  assert.equal((await readProjectContact(db,ops,project.id)).contact?.phone,explicit.phone);
  const outsider={...ops,id:randomUUID()};await db.query("INSERT INTO users(id,name,role,org_id,is_demo) VALUES($1,'其他项目顾问','ops',$2,true)",[outsider.id,ops.org_id]);
  await assert.rejects(readProjectContact(db,outsider,project.id),{code:'FORBIDDEN'});await assert.rejects(readProjectContact(db,finance,project.id),{code:'FORBIDDEN'});
  await assert.rejects(call(outsider,'project.contact.save',{project_id:project.id,expected_revision:1,contact:{phone:'19912340002'}}),{code:'FORBIDDEN'});
  const extraClient={...client,id:randomUUID()};await db.query("INSERT INTO users(id,name,role,org_id,is_demo) VALUES($1,'已授权客户联系人','client',$2,true)",[extraClient.id,client.org_id]);
  await db.query("INSERT INTO project_members(project_id,user_id,party_org_id,role) VALUES($1,$2,$3,'client')",[project.id,extraClient.id,client.org_id]);
  assert.equal((await readProjectContact(db,extraClient,project.id)).contact?.phone,explicit.phone);
  await db.query("UPDATE project_members SET expires_at=now()-interval '1 second' WHERE project_id=$1 AND user_id=$2",[project.id,extraClient.id]);
  await assert.rejects(readProjectContact(db,extraClient,project.id),{code:'NOT_FOUND'});
  const saved=await call(client,'project.contact.save',{project_id:project.id,expected_revision:1,contact:{phone:'19912340002'}});
  assert.equal(saved.revision,2);assert.equal(saved.verification_status,'unverified');assert.ok(!JSON.stringify(saved).includes('19912340002'));
  await assert.rejects(call(client,'project.contact.save',{project_id:project.id,expected_revision:1,contact:explicit}),{code:'VERSION_CONFLICT'});
  assert.equal((await db.query('SELECT revision FROM projects WHERE id=$1',[project.id])).rows[0].revision,project.revision);
  for(const value of [await readProjects(db,ops,project.id),await bundleFor(db,ops,project.id,'internal'),(await db.query('SELECT result FROM command_receipts')).rows,(await db.query('SELECT details FROM audit_events')).rows]){
   assert.ok(!JSON.stringify(value).includes(explicit.phone));assert.ok(!JSON.stringify(value).includes('19912340002'));assert.ok(!JSON.stringify(value).includes(stored.phone_cipher));
  }
  const template=await call(client,'template.clone',{template_id:'beijing-team',target_headcount:12,consent_service:true,contact:explicit});
  const copied=await call(client,'publication.clone',{id:publication,name:'案例复制有联系信息',target_headcount:12,consent_service:true,contact:explicit});
  assert.ok((await readProjectContact(db,client,template.project.id)).contact);assert.ok((await readProjectContact(db,client,copied.project.id)).contact);
  // An actual stored registration cipher may be reused; mock OTP remains explicitly unverified service contact.
  const challenge=await createChallenge(db,{phone:'19912340003'}),login=await verifyChallenge(db,{challenge_id:challenge.challenge_id,code:challenge.demo_code});
  const registered=await call(login.user!,'project.create',base),reused=(await readProjectContact(db,login.user!,registered.id)).contact!;
  assert.equal(reused.phone,'19912340003');assert.equal(reused.source,'registered_account');assert.equal(reused.verification_status,'unverified');
  await db.query('UPDATE users SET phone_cipher=(SELECT phone_cipher FROM users WHERE id=$2),phone_verified_at=now() WHERE id=$1',[ops.id,login.user!.id]);
  await assert.rejects(call(ops,'project.create',{...base,contact:{use_registered_phone:true}}),{code:'CUSTOMER_CONTACT_REQUIRED'});
  // Legacy demo records are not silently furnished with a fabricated callable phone.
  await assert.rejects(call(client,'project.confirm',{id:DEMO.project,expected_revision:1}),{code:'PROJECT_CONTACT_REQUIRED'});
  await call(client,'project.contact.save',{project_id:DEMO.project,expected_revision:0,contact:explicit});
  assert.ok((await call(client,'project.confirm',{id:DEMO.project,expected_revision:1})).requirements.confirmed_at);
 }finally{await db.close();}
});

test('scope edits invalidate unaccepted snapshots, preserve facts, and serialize with quote acceptance',async()=>{
 const db=await createDatabase({memory:true});
 try{
  await seedDemo(db);await seedReportTemplates(db);
  const users=(await db.query('SELECT * FROM users')).rows,ops=userProjection(users.find(user=>user.role==='ops')!),client=userProjection(users.find(user=>user.role==='client')!);
  const call=(actor:Actor,action:string,payload:Payload)=>executeCommand(db,actor,{action,payload},randomUUID());
  let project=await call(client,'project.create',{name:'需求修订与报价演练',business_line:'corporate_event',scenario:'team',target_headcount:12,budget_minor:150000,requirements:{city:'北京',goals:'核对服务范围'},consent_service:true,contact:{phone:'19912340004'}});
  project=await call(client,'project.confirm',{id:project.id,expected_revision:project.revision});
  let plan=await call(ops,'plan.save',{project_id:project.id,title:'已发布安排',items:[{id:'session',name:'团队共创',day:1,start_time:'09:00',duration_minutes:60,quantity:'12',unit:'人',unit_price_minor:1000}]});
  plan=await call(ops,'plan.release',{id:plan.id,expected_revision:plan.revision});
  project=await call(client,'plan.select_for_quote',{id:plan.id,expected_revision:plan.revision,expected_project_revision:project.revision});
  const quotePayload={plan_revision_id:plan.id,title:'客户销售报价',valid_until:'2099-12-31T00:00:00Z',lines:[{label:'团队共创服务',quantity:'12',unit:'人',unit_price_minor:1000,tax_mode:'included'}]};
  let quote=await call(ops,'quote.create',{project_id:project.id,quote_type:'customer_sales',recipient_org_id:client.org_id,...quotePayload});
  quote=await call(ops,'quote.send',{quote_id:quote.id,expected_revision:quote.revision});
  const report=await call(client,'report.create',{project_id:project.id,report_type:'need_brief'}),reportSnapshot=(await db.query('SELECT source_bundle FROM reports WHERE id=$1',[report.id])).rows[0].source_bundle;
  const originalPlan=(await db.query('SELECT items,title,total_minor FROM plan_revisions WHERE id=$1',[plan.id])).rows[0],originalQuote=(await db.query('SELECT title,total_minor FROM quote_revisions WHERE id=$1',[quote.quote_revision_id])).rows[0];
  const confirmedAt=project.requirements.confirmed_at;
  project=await call(ops,'project.update',{id:project.id,expected_revision:project.revision,name:'项目标题勘误'});
  assert.equal(project.requirements_changed,false);assert.equal(project.requirements.confirmed_at,confirmedAt);assert.equal(project.invalidated_plan_count,0);
  assert.equal((await db.query('SELECT status FROM plan_revisions WHERE id=$1',[plan.id])).rows[0].status,'released');
  assert.equal((await db.query('SELECT status FROM quote_revisions WHERE id=$1',[quote.quote_revision_id])).rows[0].status,'sent');
  const unchanged=await call(ops,'project.update',{id:project.id,expected_revision:project.revision});assert.equal(unchanged.revision,project.revision);
  await assert.rejects(call(ops,'project.update',{id:project.id,expected_revision:project.revision-1,target_headcount:20}),{code:'VERSION_CONFLICT'});
  project=await call(ops,'project.update',{id:project.id,expected_revision:project.revision,target_headcount:20});
  assert.equal(project.requirements_changed,true);assert.equal(project.requirements.confirmed_at,null);assert.equal(project.requirements.confirmed_by,null);assert.equal(project.selected_quote_plan_revision_id,null);assert.equal(project.invalidated_plan_count,1);assert.equal(project.invalidated_quote_count,1);
  assert.deepEqual((await db.query('SELECT items,title,total_minor FROM plan_revisions WHERE id=$1',[plan.id])).rows[0],originalPlan);
  assert.deepEqual((await db.query('SELECT title,total_minor FROM quote_revisions WHERE id=$1',[quote.quote_revision_id])).rows[0],originalQuote);
  assert.deepEqual((await db.query('SELECT source_bundle FROM reports WHERE id=$1',[report.id])).rows[0].source_bundle,reportSnapshot);
  const supersededPlan=(await db.query('SELECT revision FROM plan_revisions WHERE id=$1',[plan.id])).rows[0];
  await assert.rejects(call(client,'plan.select_for_quote',{id:plan.id,expected_revision:supersededPlan.revision,expected_project_revision:project.revision}),/请先发布/);
  const stale=(await db.query('SELECT revision FROM quotes WHERE id=$1',[quote.id])).rows[0];
  await assert.rejects(call(client,'quote.accept',{quote_id:quote.id,quote_revision_id:quote.quote_revision_id,expected_revision:stale.revision}),/尚未确认/);
  await assert.rejects(call(ops,'quote.revise',{quote_id:quote.id,expected_revision:stale.revision,...quotePayload}),/已替代/);
  let renewedPlan=await call(ops,'plan.clone',{id:plan.id,title:'核对人数后的新安排'});
  await assert.rejects(call(ops,'plan.release',{id:renewedPlan.id,expected_revision:renewedPlan.revision}),{code:'REQUIREMENTS_RECONFIRMATION_REQUIRED'});
  project=await call(client,'project.confirm',{id:project.id,expected_revision:project.revision});
  renewedPlan=await call(ops,'plan.release',{id:renewedPlan.id,expected_revision:renewedPlan.revision});
  quote=await call(ops,'quote.revise',{quote_id:quote.id,expected_revision:stale.revision,...quotePayload,plan_revision_id:renewedPlan.id});
  quote=await call(ops,'quote.send',{quote_id:quote.id,expected_revision:quote.revision});
  const competing=await Promise.allSettled([
   call(client,'quote.accept',{quote_id:quote.id,quote_revision_id:quote.quote_revision_id,expected_revision:quote.revision}),
   call(ops,'project.update',{id:project.id,expected_revision:project.revision,target_headcount:25}),
  ]);
  assert.equal(competing.filter(result=>result.status==='fulfilled').length,1);
  assert.equal(competing[0].status,'fulfilled');assert.equal(competing[1].status,'rejected');
  if(competing[1].status==='rejected')assert.equal(competing[1].reason.code,'CHANGE_REQUEST_REQUIRED');
  await call(client,'project.contact.save',{project_id:project.id,expected_revision:1,contact:{phone:'19912340005'}});
  assert.equal((await db.query('SELECT total_minor,status FROM quote_revisions WHERE id=$1',[quote.quote_revision_id])).rows[0].status,'accepted');
  assert.equal((await db.query('SELECT total_minor FROM quote_revisions WHERE id=$1',[quote.quote_revision_id])).rows[0].total_minor,12000);
  const vip=await call(client,'project.create',{name:'业务线权限收紧演练',business_line:'corporate_event',scenario:'team',target_headcount:2,requirements:{city:'北京',goals:'接待安排'},consent_service:true,contact:{phone:'19912340006'}});
  assert.equal((await call(ops,'project.update',{id:vip.id,expected_revision:vip.revision,business_line:'vip_reception',scenario:'business'})).visibility,'restricted');
 }finally{await db.close();}
});
