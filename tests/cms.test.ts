import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createDatabase } from '../src/lib/db';
import { handleCms, readCms } from '../src/lib/cms';
import {readEffectiveConfiguration,validateConfiguredRequirements} from '../src/lib/cms-configuration';
import type { Actor, Payload } from '../src/lib/contracts';

test('CMS keeps drafts isolated, requires independent review and evidence, and publishes only valid revisions',async()=>{
  const previousMode=process.env.APP_MODE,previousMigrations=process.env.MIGRATIONS_MODE;
  process.env.APP_MODE='live';process.env.MIGRATIONS_MODE='auto';
  const db=await createDatabase({memory:true});
  try {
    const author:Actor={id:randomUUID(),name:'内容作者',role:'ops',org_id:null,permissions:['cms.review','cms.edit','cms.publish'],is_demo:false};
    const reviewer:Actor={id:randomUUID(),name:'独立审核人',role:'ops',org_id:null,permissions:['cms.review'],is_demo:false};
    const client:Actor={id:randomUUID(),name:'访客客户',role:'client',org_id:null,permissions:[],is_demo:false};
    for(const a of [author,reviewer,client])await db.query('INSERT INTO users(id,name,role,permissions,is_demo) VALUES($1,$2,$3,$4,false)',[a.id,a.name,a.role,a.permissions]);
    const call=(actor:Actor,action:string,payload:Payload,now=new Date().toISOString())=>db.transaction(tx=>handleCms(action,payload,{db:tx,actor,now}));
    const draft={slug:'service-notice',content_type:'home_notice',title:'服务通知',claim_text:'行程安排以双方确认版本为准。',reviewer:reviewer.id,review_due:'2099-12-31T23:59:59Z'};
    let item=await call(author,'cms.save',draft);const firstId=item.latest_revision_id;
    assert.deepEqual((await readCms(db,null)).cms_public,[]);
    item=await call(author,'cms.submit',{id:item.id,revision_id:firstId,expected_revision:item.revision});
    await assert.rejects(call(author,'cms.review',{id:item.id,revision_id:firstId,expected_revision:item.revision,decision:'approved',note:'作者自审'}),/独立审核人/);
    item=await call(reviewer,'cms.review',{id:item.id,revision_id:firstId,expected_revision:item.revision,decision:'approved',note:'核对服务安排说明与当前流程一致'});
    assert.deepEqual((await readCms(db,null)).cms_public,[]);
    item=await call(author,'cms.publish',{id:item.id,revision_id:firstId,expected_revision:item.revision});
    const publicRead=await readCms(db,client),published=(publicRead.cms_public as Payload[])[0];
    assert.equal(published.version_no,1);assert.equal(published.claim_text,draft.claim_text);
    assert.equal('evidence_ref' in published,false);assert.equal('reviewer' in published,false);
    assert.deepEqual(publicRead.cms_entries,[]);assert.deepEqual(publicRead.cms_review_queue,[]);
    await assert.rejects(call(client,'cms.withdraw',{id:item.id,expected_revision:item.revision,reason:'越权撤回'}));
    item=await call(author,'cms.save',{...draft,id:item.id,expected_revision:item.revision,claim_text:'具体服务范围请以双方确认的合同和执行版本为准。'});
    assert.equal(((await readCms(db,null)).cms_public as Payload[])[0].version_no,1);
    const secondId=item.latest_revision_id;
    item=await call(author,'cms.submit',{id:item.id,revision_id:secondId,expected_revision:item.revision});
    item=await call(reviewer,'cms.review',{id:item.id,revision_id:secondId,expected_revision:item.revision,decision:'approved',note:'确认措辞与合同边界一致'});
    item=await call(author,'cms.publish',{id:item.id,revision_id:secondId,expected_revision:item.revision});
    assert.equal(((await readCms(db,null)).cms_public as Payload[])[0].version_no,2);
    item=await call(author,'cms.rollback',{id:item.id,revision_id:firstId,expected_revision:item.revision,reason:'恢复仍然有效的原服务提示'});
    assert.equal(((await readCms(db,null)).cms_public as Payload[])[0].version_no,1);
    await assert.rejects(db.query('UPDATE cms_revisions SET claim_text=$2 WHERE id=$1',[firstId,'悄悄覆盖已发布内容']),/immutable/);
    const unproved=await call(author,'cms.save',{...draft,slug:'unproved-promise',content_type:'service_claim',title:'24小时响应',claim_text:'所有服务请求均承诺24小时响应。',quantified_claim:false});
    await assert.rejects(call(author,'cms.submit',{id:unproved.id,revision_id:unproved.latest_revision_id,expected_revision:unproved.revision}),/真实证据/);

    // Simulate a historically valid publication whose review date has now passed.
    const historicalNow='2020-01-01T00:00:00Z';
    let expired=await call(author,'cms.save',{...draft,slug:'expired-notice',review_due:'2020-02-01T00:00:00Z'},historicalNow);
    const expiredId=expired.latest_revision_id;
    expired=await call(author,'cms.submit',{id:expired.id,revision_id:expiredId,expected_revision:expired.revision},historicalNow);
    expired=await call(reviewer,'cms.review',{id:expired.id,revision_id:expiredId,expected_revision:expired.revision,decision:'approved',note:'历史审核'},historicalNow);
    await call(author,'cms.publish',{id:expired.id,revision_id:expiredId,expected_revision:expired.revision},historicalNow);
    assert.equal((await readCms(db,null)).cms_public instanceof Array,true);
    assert.equal(((await readCms(db,null)).cms_public as Payload[]).some(r=>r.id===expired.id),false);
  } finally {
    await db.close();
    if(previousMode===undefined)delete process.env.APP_MODE;else process.env.APP_MODE=previousMode;
    if(previousMigrations===undefined)delete process.env.MIGRATIONS_MODE;else process.env.MIGRATIONS_MODE=previousMigrations;
  }
});

test('structured configuration activates only on approved publication, validates real form input and hides private duties',async()=>{
 const previous=process.env.APP_MODE;process.env.APP_MODE='demo';const db=await createDatabase({memory:true});
 try{
  const editor:Actor={id:randomUUID(),name:'配置编辑',role:'ops',org_id:null,permissions:['cms.edit'],is_demo:true},reviewer:Actor={id:randomUUID(),name:'配置复核',role:'ops',org_id:null,permissions:['cms.review'],is_demo:true},publisher:Actor={id:randomUUID(),name:'发布岗位',role:'ops',org_id:null,permissions:['cms.publish'],is_demo:true};
  for(const a of [editor,reviewer,publisher])await db.query('INSERT INTO users(id,name,role,permissions,is_demo) VALUES($1,$2,$3,$4,true)',[a.id,a.name,a.role,a.permissions]);
  const call=(actor:Actor,action:string,payload:Payload)=>db.transaction(tx=>handleCms(action,payload,{db:tx,actor,now:new Date().toISOString()}));
  const source={slug:'requirement-schema-corporate-event',content_type:'requirement_schema',title:'企业活动补充资料',claim_text:'用于核对活动会议安排。',reviewer:reviewer.id,review_due:'2099-01-01T00:00:00Z',structured_data:{business_line:'corporate_event',fields:[{key:'meeting_count',label:'会议数量',type:'number',required:true,min:1,max:5}]}};
  let entry=await call(editor,'cms.save',source),id=entry.latest_revision_id;assert.equal((await readEffectiveConfiguration(db)).requirement_schemas.length,0);
  await assert.rejects(call(editor,'cms.publish',{id:entry.id,revision_id:id,expected_revision:entry.revision}),/cms.publish/);
  entry=await call(editor,'cms.submit',{id:entry.id,revision_id:id,expected_revision:entry.revision});entry=await call(reviewer,'cms.review',{id:entry.id,revision_id:id,expected_revision:entry.revision,decision:'approved',note:'核对字段边界和实际活动用途'});assert.equal((await readEffectiveConfiguration(db)).requirement_schemas.length,0);
  entry=await call(publisher,'cms.publish',{id:entry.id,revision_id:id,expected_revision:entry.revision});const config=await readEffectiveConfiguration(db);
  assert.throws(()=>validateConfiguredRequirements(config,'corporate_event',{custom_fields:{meeting_count:6},custom_schema_revision_id:id}),/不能大于/);
  assert.throws(()=>validateConfiguredRequirements(config,'corporate_event',{custom_fields:{meeting_count:2,secret:'x'},custom_schema_revision_id:id}),/不在当前表单/);
  assert.throws(()=>validateConfiguredRequirements(config,'corporate_event',{custom_fields:{meeting_count:2},custom_schema_revision_id:randomUUID()}),/已经更新/);
  assert.doesNotThrow(()=>validateConfiguredRequirements(config,'corporate_event',{custom_fields:{meeting_count:2},custom_schema_revision_id:id}));
  assert.doesNotThrow(()=>validateConfiguredRequirements(config,'corporate_event',{}, {allowLegacy:true}));
  entry=await call(editor,'cms.save',{...source,id:entry.id,expected_revision:entry.revision,structured_data:{business_line:'corporate_event',fields:[{key:'meeting_count',label:'会议数量',type:'number',required:true,min:1,max:10}]}});assert.equal((await readEffectiveConfiguration(db)).requirement_schemas[0].fields[0].max,5);
  await assert.rejects(db.query('UPDATE cms_revisions SET structured_data=$2 WHERE id=$1',[id,'{}']),/immutable/);
  entry=await call(publisher,'cms.withdraw',{id:entry.id,expected_revision:entry.revision,reason:'该补充表单暂停使用'});assert.equal((await readEffectiveConfiguration(db)).requirement_schemas.length,0);
  let duty=await call(editor,'cms.save',{slug:'duty-contacts',content_type:'duty_contacts',title:'内部值班安排',claim_text:'仅供授权运营协调使用。',reviewer:reviewer.id,review_due:'2099-01-01T00:00:00Z',structured_data:{primary:{name:'主值班',contact:'内部分机 A'},backup:{name:'备用值班',contact:'内部分机 B'},coverage_note:'内部项目响应与交接。'}});const dutyId=duty.latest_revision_id;duty=await call(editor,'cms.submit',{id:duty.id,revision_id:dutyId,expected_revision:duty.revision});duty=await call(reviewer,'cms.review',{id:duty.id,revision_id:dutyId,expected_revision:duty.revision,decision:'approved',note:'已核对人员岗位和受限可见范围'});await call(publisher,'cms.publish',{id:duty.id,revision_id:dutyId,expected_revision:duty.revision});
  assert.equal((await readEffectiveConfiguration(db)).duty_contacts,null);assert.equal((await readEffectiveConfiguration(db,{includePrivate:true})).duty_contacts?.primary.name,'主值班');assert.equal(((await readCms(db,null)).cms_public as Payload[]).some(p=>p.content_type==='duty_contacts'),false);
 }finally{await db.close();if(previous===undefined)delete process.env.APP_MODE;else process.env.APP_MODE=previous;}
});
