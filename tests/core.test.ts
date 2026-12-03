import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createDatabase } from '../src/lib/db';
import { seedDemo,DEMO } from '../src/lib/seed';
import { seedResources } from '../src/lib/resources';
import { seedReportTemplates,readReports } from '../src/lib/reports';
import { createChallenge,verifyChallenge,newSession,switchContext,sessionActor,userProjection } from '../src/lib/auth';
import { executeCommand } from '../src/lib/dispatch';
import { readProjects } from '../src/lib/project';
import { assetAccess } from '../src/lib/access';
import { estimateRule } from '../src/lib/pricing';
import { rankResources } from '../src/lib/planning-rules';
import type { Actor } from '../src/lib/contracts';

test('capacity, whole-volume tier and rounding remain deterministic; unknown facts stay unknown',()=>{
  assert.equal(estimateRule({method:'capacity',billable_headcount:31,capacity_per_unit:10,unit_price_minor:10000}).total_minor,40000);
  assert.equal(estimateRule({method:'capacity',billable_headcount:31,capacity_per_unit:10,unit_price_minor:10000,periods:2,discount_basis_points:1000}).total_minor,72000);
  assert.equal(estimateRule({method:'tiered',billable_headcount:30,unit_price_minor:null,tiers:[{from:1,unit_price_minor:10000},{from:30,unit_price_minor:9000}]}).total_minor,270000);
  assert.equal(estimateRule({method:'fixed',billable_headcount:1,unit_price_minor:1,discount_basis_points:5000}).total_minor,1);
  const unknown=estimateRule({method:'per_person',billable_headcount:5,unit_price_minor:null,fixed_fee_minor:100});
  assert.equal(unknown.missing_prices,1);assert.equal(unknown.total_minor,100);
  assert.throws(()=>estimateRule({method:'tiered',billable_headcount:2,unit_price_minor:null,tiers:[{from:3,unit_price_minor:100}]}));
  const ranked=rankResources({target_headcount:30,requirements:{city:'北京',children:1}},[{id:'small',name:'小厅',category:'venue',city:'北京',capacity:20},{id:'unknown',name:'待核对厅',category:'venue',city:'北京',capacity:null}]);
  assert.equal(ranked.excluded[0].resource_id,'small');assert.equal(ranked.recommendations[0].resource_id,'unknown');assert.ok(ranked.recommendations[0].unconfirmed.includes('容量待核对'));
});

test('verified account lifecycle, retry receipts and switched workspaces enforce current project rights',async()=>{
  const db=await createDatabase({memory:true});
  try{
    await seedDemo(db);await seedResources(db);await seedReportTemplates(db);
    const users=(await db.query('SELECT * FROM users')).rows;
    const actor=(role:string)=>userProjection(users.find(u=>u.role===role)!);
    const client=actor('client'),participant=actor('participant'),finance=actor('finance');
    const challenge=await createChallenge(db,{phone:'19910000001'});
    assert.ok(challenge.demo_code);
    const login=await verifyChallenge(db,{challenge_id:challenge.challenge_id,code:challenge.demo_code});
    assert.ok(login.user?.id);await assert.rejects(verifyChallenge(db,{challenge_id:challenge.challenge_id,code:challenge.demo_code}));
    const bad=await createChallenge(db,{phone:'19910000002'});
    for(let n=0;n<5;n++)await assert.rejects(verifyChallenge(db,{challenge_id:bad.challenge_id,code:bad.demo_code==='000000'?'000001':'000000'}));
    await assert.rejects(verifyChallenge(db,{challenge_id:bad.challenge_id,code:bad.demo_code}));
    assert.equal((await db.query('SELECT attempts FROM phone_challenges WHERE id=$1',[bad.challenge_id])).rows[0].attempts,5);

    const key=randomUUID(),input={action:'project.create',payload:{name:'幂等与权限演练',business_line:'corporate_event',scenario:'team',target_headcount:30,requirements:{city:'北京',goals:'小组交流'},consent_service:true,contact:{phone:'19910000003'}}};
    const created=await executeCommand(db,client,input,key);
    assert.equal((await executeCommand(db,client,input,key)).id,created.id);
    await assert.rejects(executeCommand(db,client,{...input,payload:{...input.payload,name:'不同内容'}},key));

    const ops=actor('ops');
    const call=(a:Actor,action:string,payload:Record<string,unknown>)=>executeCommand(db,a,{action,payload},randomUUID());
    let delegated=await call(ops,'project.create',input.payload);
    delegated=await call(ops,'project.confirm',{id:delegated.id,expected_revision:delegated.revision});
    const assignment={id:delegated.id,expected_revision:delegated.revision,customer_user_id:client.id,reason:'为已核对客户建立项目授权'};
    await assert.rejects(call(client,'project.customer.assign',assignment));
    delegated=await call(ops,'project.customer.assign',assignment);
    assert.equal(delegated.customer_org_id,client.org_id);assert.equal(delegated.requirements.confirmed_at,null);
    await assert.rejects(call(ops,'project.customer.assign',{...assignment,expected_revision:delegated.revision}),/已有客户主体/);
    delegated=await call(client,'project.confirm',{id:delegated.id,expected_revision:delegated.revision});
    await call(ops,'project.transition',{id:delegated.id,to_stage:'planning',reason:'客户已确认需求'});
    delegated=await call(ops,'project.transition',{id:delegated.id,to_stage:'on_hold',reason:'等待需求重新确认'});
    await assert.rejects(call(ops,'project.transition',{id:delegated.id,to_stage:'on_hold',reason:'重复暂停请求'}),/已经处于/);
    await db.query("UPDATE projects SET requirements=requirements||'{\"confirmed_at\":null}'::jsonb WHERE id=$1",[delegated.id]);
    await assert.rejects(call(ops,'project.transition',{id:delegated.id,to_stage:'planning',reason:'试图跳过重新确认'}),/需求尚未确认/);
    await call(client,'project.confirm',{id:delegated.id,expected_revision:delegated.revision});
    assert.equal((await call(ops,'project.transition',{id:delegated.id,to_stage:'planning',reason:'需求已重新确认'})).stage,'planning');

    const report=await executeCommand(db,client,{action:'report.create',payload:{project_id:DEMO.project,report_type:'need_brief'}},randomUUID());
    await db.query("UPDATE reports SET sections='[{\"heading\":\"内部客户需求\",\"body\":\"仅获授权客户可见\"}]' WHERE id=$1",[report.id]);
    const token=await newSession(db,participant.id);
    await switchContext(db,participant,token,{role:'client'});
    const switched=(await sessionActor(db,token))!;
    assert.equal(switched.role,'client');
    const view=await readProjects(db,switched,DEMO.project);
    assert.equal(view.plans.length,0);assert.equal(view.projects.find(p=>p.id===DEMO.project)?.budget_minor,undefined);
    assert.equal((await readReports(db,switched,DEMO.project)).reports.length,0);
    await assert.rejects(executeCommand(db,switched,{action:'report.create',payload:{project_id:DEMO.project,report_type:'need_brief'}},randomUUID()));
    const asset=randomUUID();await db.query("INSERT INTO media_assets(id,owner_id,org_id,project_id,visibility,scan_status,rights_confirmed,purpose,original_name,storage_key,mime_type,byte_size,source_hash) VALUES($1,$2,$3,$4,'project','ready',true,'delivery','项目资料','tests/project','text/plain',1,'fixture')",[asset,client.id,client.org_id,DEMO.project]);
    await assert.rejects(assetAccess(db,switched,asset));

    const financeSession=await newSession(db,finance.id);
    await switchContext(db,finance,financeSession,{role:'client'});
    assert.deepEqual((await sessionActor(db,financeSession))?.permissions,[]);
    await switchContext(db,finance,financeSession,{role:'finance'});
    assert.ok((await sessionActor(db,financeSession))?.permissions.includes('finance.cost.read'));

    const scoped:Actor={...client,id:participant.id,org_id:client.org_id};
    await db.query("UPDATE project_members SET role='client' WHERE project_id=$1 AND user_id=$2",[DEMO.project,participant.id]);
    const receiptKey=randomUUID(),request={action:'report.create',payload:{project_id:DEMO.project,report_type:'need_brief'}};
    await executeCommand(db,scoped,request,receiptKey);
    await db.query("UPDATE project_members SET status='revoked' WHERE project_id=$1 AND user_id=$2",[DEMO.project,participant.id]);
    await assert.rejects(executeCommand(db,scoped,request,receiptKey),/权限或工作身份已变化/);
  }finally{await db.close();}
});
