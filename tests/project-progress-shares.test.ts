import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createDatabase} from '../src/lib/db';
import {seedDemo,DEMO} from '../src/lib/seed';
import {userProjection} from '../src/lib/auth';
import {executeCommand} from '../src/lib/dispatch';
import {readProjectProgressShares,readSharedProjectProgress,readSharedProgressAsset} from '../src/lib/project-progress-shares';
import type {Actor,Payload} from '../src/lib/contracts';

test('progress sharing exposes selected customer facts, follows real milestones, and withdraws links without opening workspace data',async()=>{
 const db=await createDatabase({memory:true});
 try{
  await seedDemo(db);const users=(await db.query('SELECT * FROM users ORDER BY id')).rows;
  const ops=userProjection(users.find(u=>u.role==='ops')!),client=userProjection(users.find(u=>u.role==='client')!),supplier=userProjection(users.find(u=>u.role==='supplier')!);
  const command=(actor:Actor,action:string,payload:Payload)=>executeCommand(db,actor,{action,payload},randomUUID());
  const fields={project_id:DEMO.project,title:'客户可见的合成进度',customer_note:'请核对参加人数',customer_tasks:['提供意向日期'],expires_at:new Date(Date.now()+86400000).toISOString(),acknowledged_external_sharing:true};
  await assert.rejects(command(supplier,'project.share.create',fields));
  await db.query("UPDATE projects SET requirements=requirements||'{\"internal_note\":\"INTERNAL_SECRET_PROGRESS\"}'::jsonb WHERE id=$1",[DEMO.project]);
  const receipt=await command(ops,'project.share.create',fields);assert.equal(receipt.token,undefined);assert.equal(receipt.path,undefined);
  const management=await readProjectProgressShares(db,ops,DEMO.project),share=management.items.find(row=>row.id===receipt.id)!;
  const token=share.path!.split('/').at(-1)!;
  const first:Payload=await readSharedProjectProgress(db,token);
  assert.equal(first.title,fields.title);assert.equal(first.stage,'需求确认');assert.equal(first.financial,undefined);assert.equal(first.project_id,undefined);
  assert.ok(!JSON.stringify(first).includes('INTERNAL_SECRET_PROGRESS'));assert.ok(!JSON.stringify(first).includes(DEMO.project));
  assert.ok(!JSON.stringify((await db.query('SELECT result FROM command_receipts')).rows).includes(token));
  await command(client,'project.contact.save',{project_id:DEMO.project,expected_revision:0,contact:{phone:'19910009012'}});
  const project=(await db.query('SELECT revision FROM projects WHERE id=$1',[DEMO.project])).rows[0];
  await command(client,'project.confirm',{id:DEMO.project,expected_revision:project.revision});
  await command(ops,'project.transition',{id:DEMO.project,to_stage:'planning',reason:'合成资料确认后进入方案'});
  assert.equal((await readSharedProjectProgress(db,token) as Payload).stage,'方案定制');
  await assert.rejects(readSharedProgressAsset(db,token,randomUUID()),{code:'NOT_FOUND'});
  const rotated=await command(ops,'project.share.rotate',{id:receipt.id,expected_revision:receipt.revision});
  await assert.rejects(readSharedProjectProgress(db,token),{code:'NOT_FOUND'});
  const fresh=(await readProjectProgressShares(db,ops,DEMO.project)).items.find(row=>row.id===receipt.id)!.path!.split('/').at(-1)!;
  assert.notEqual(fresh,token);assert.equal((await readSharedProjectProgress(db,fresh) as Payload).stage,'方案定制');
  await command(ops,'project.share.revoke',{id:receipt.id,expected_revision:rotated.revision});
  await assert.rejects(readSharedProjectProgress(db,fresh),{code:'NOT_FOUND'});
 }finally{await db.close()}
});

test('progress codes gate financial summaries, throttle failures, and enforce expiry and current grant authority',async()=>{
 const db=await createDatabase({memory:true});
 try{
  await seedDemo(db);const ops=userProjection((await db.query("SELECT * FROM users WHERE role='ops' ORDER BY id LIMIT 1")).rows[0]);
  const command=(action:string,payload:Payload)=>executeCommand(db,ops,{action,payload},randomUUID());
  const fields={project_id:DEMO.project,title:'受限客户进度',include_financial:true,expires_at:new Date(Date.now()+86400000).toISOString(),acknowledged_external_sharing:true};
  await assert.rejects(command('project.share.create',fields),{code:'SHARE_ACCESS_CODE_REQUIRED'});
  const created=await command('project.share.create',{...fields,access_code:'Demo6258'});
  const token=(await readProjectProgressShares(db,ops,DEMO.project)).items.find(row=>row.id===created.id)!.path!.split('/').at(-1)!;
  assert.deepEqual(await readSharedProjectProgress(db,token),{requires_access_code:true});
  for(let i=0;i<8;i++)await assert.rejects(readSharedProjectProgress(db,token,'wrong123'),{code:'SHARE_CODE_INVALID'});
  await assert.rejects(readSharedProjectProgress(db,token,'Demo6258'),{code:'SHARE_RATE_LIMITED'});
  await db.query("UPDATE project_progress_shares SET blocked_until=now()-interval '1 minute',failed_window_at=now()-interval '16 minutes' WHERE id=$1",[created.id]);
  const allowed:Payload=await readSharedProjectProgress(db,token,'Demo6258');assert.ok(allowed.financial);assert.equal(allowed.requires_access_code,false);assert.ok(!JSON.stringify(allowed).includes('Demo6258'));
  const stored=(await db.query('SELECT * FROM project_progress_shares WHERE id=$1',[created.id])).rows[0];assert.ok(!JSON.stringify(stored).includes('Demo6258'));assert.ok(!JSON.stringify(stored).includes(token));
  await db.query("UPDATE users SET status='suspended' WHERE id=$1",[ops.id]);
  await assert.rejects(readSharedProjectProgress(db,token,'Demo6258'),{code:'NOT_FOUND'});
  await db.query("UPDATE users SET status='active' WHERE id=$1",[ops.id]);
  await db.query("UPDATE project_progress_shares SET expires_at=now()-interval '1 second' WHERE id=$1",[created.id]);
  await assert.rejects(readSharedProjectProgress(db,token,'Demo6258'),{code:'NOT_FOUND'});
 }finally{await db.close()}
});
