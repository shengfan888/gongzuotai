import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createDatabase } from '../src/lib/db';
import { seedDemo } from '../src/lib/seed';
import { handleResources, readResources, seedResources } from '../src/lib/resources';
import { handleParticipation, readParticipation, seedParticipation } from '../src/lib/participation';
import type { Actor, Database, Payload } from '../src/lib/contracts';

let db:Database;
let ops:Actor,supplier:Actor,client:Actor,participant:Actor;
const project='30000000-0000-4000-8000-000000000001';
const resource='50000000-0000-4000-8000-000000000001';
before(async()=>{
  db=await createDatabase({memory:true});await seedDemo(db);
  await db.transaction(async tx=>{await seedResources(tx);await seedParticipation(tx);});
  const users=(await db.query('SELECT id,name,role,org_id,permissions,is_demo FROM users')).rows as Actor[];
  ops=users.find(u=>u.role==='ops')!;supplier=users.find(u=>u.role==='supplier')!;client=users.find(u=>u.role==='client')!;participant=users.find(u=>u.role==='participant')!;
});
after(async()=>{await db?.close();});
const run=(actor:Actor,action:string,payload:Payload)=>db.transaction(tx=>action.startsWith('resource.')||action.startsWith('supplier.')?handleResources(action,payload,{db:tx,actor,now:new Date().toISOString()}):handleParticipation(action,payload,{db:tx,actor,now:new Date().toISOString()}));

test('published resource snapshot and purchase prices remain isolated while supplier edits draft',async()=>{
  const publicBefore:any=await readResources(db,null);const old=publicBefore.resources.find((r:any)=>r.id===resource);
  assert.equal(old.name,'山间会客厅');assert.equal(old.price_status,'needs_inquiry');assert.equal(JSON.stringify(old).includes('480000'),false);
  const updated=await run(supplier,'resource.save',{id:resource,expected_revision:1,name:'待审核的新名称',category:'venue',city:'怀柔',capacity:60,attributes:{area:180,layout:'围坐',time_slots:'全天'}});
  assert.equal(updated.revision,2);
  const publicAfter:any=await readResources(db,client);assert.equal(publicAfter.resources.find((r:any)=>r.id===resource).name,old.name);
  await assert.rejects(run(client,'resource.save',{id:resource,expected_revision:2,name:'越权修改',category:'venue',city:'北京'}),/没有该供应商/);
  await assert.rejects(run(supplier,'resource.save',{id:resource,expected_revision:1,name:'旧版覆盖',category:'venue',city:'北京'}),/已被更新/);
  await assert.rejects(run(ops,'resource.publish',{id:resource,expected_revision:2}),/审核通过/);
});

test('supplier invitation verifies target identity and consumes the token once',async()=>{
  const invitation=await run(ops,'supplier.invite',{name:'演示邀请',target_phone:'19900000003'});
  await assert.rejects(run(participant,'supplier.invite.claim',{token:invitation.token}),/暂不可用/);
  const claim=await run(supplier,'supplier.invite.claim',{token:invitation.token});assert.equal(claim.status,'accepted');
  await assert.rejects(run(supplier,'supplier.invite.claim',{token:invitation.token}),/暂不可用/);
  const workspace:any=await readResources(db,ops);assert.equal(JSON.stringify(workspace.supplierInvitations).includes(invitation.token),false);
});

test('one account has distinct family participants, capacity waitlist and idempotent checkin',async()=>{
  await db.query('UPDATE projects SET target_headcount=2 WHERE id=$1',[project]);
  const self=await run(participant,'participation.register',{project_id:project,name:'许宁'});
  const again=await run(participant,'participation.register',{project_id:project,name:'许宁'});assert.equal(self.id,again.id);
  const child=await run(participant,'participation.register',{project_id:project,name:'同行儿童',age_band:'child',relationship:'child',guardian_consent:true});assert.equal(child.account_user_id,null);assert.equal(child.registration_state,'confirmed');
  const family=await run(participant,'participation.register',{project_id:project,name:'同行长辈',age_band:'senior',relationship:'family'});assert.equal(family.registration_state,'waitlisted');
  await run(participant,'participation.cancel',{id:child.id,expected_revision:child.revision,reason:'调整同行安排'});
  assert.equal((await db.query('SELECT registration_state FROM participations WHERE id=$1',[family.id])).rows[0].registration_state,'confirmed');
  const code=await run(client,'participation.checkin.code',{project_id:project});
  const first=await run(participant,'participation.checkin',{id:self.id,code:code.code});
  const second=await run(participant,'participation.checkin',{id:self.id,code:code.code});assert.equal(first.revision,second.revision);
  await assert.rejects(run(supplier,'participation.checkin',{id:family.id,manual_reason:'越权补签'}),/不能操作/);
  const workspace:any=await readParticipation(db,client,project);assert.equal(workspace.participationCounts.registered_headcount,2);assert.equal(workspace.participationCounts.attended_headcount,1);
});

test('anonymous feedback never includes identity mapping in organizer output and negative survey is retained',async()=>{
  const own=(await readParticipation(db,participant,project)).participations as any[];
  const self=own.find(p=>p.registration_state==='confirmed'&&p.relationship==='self');
  const feedback=await run(participant,'feedback.submit',{participation_id:self.id,type:'internal_survey',visibility_mode:'organizer_anonymous',rating:1,body:'集合信息不够清楚，希望提前说明。'});
  const workspace:any=await readParticipation(db,client,project);const dto=workspace.feedback.find((f:any)=>f.id===feedback.id);
  assert.equal(dto.display_name,null);for(const field of ['participation_id','person_id','created_by','user_id','account_user_id','phone'])assert.equal(field in dto,false);
  await assert.rejects(run(ops,'feedback.moderate',{id:feedback.id,state:'hidden',reason:'内容不合适',policy_basis:'spam'}),/内部调查保留/);
  const reply=await run(client,'feedback.reply',{id:feedback.id,body:'已收到，后续统一提前发布集合说明。'});assert.equal(reply.rating,1);
});
