import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID,createHash } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { createDatabase } from '../src/lib/db';
import { seedDemo } from '../src/lib/seed';
import { seedReportTemplates,bundleFor } from '../src/lib/reports';
import { executeCommand } from '../src/lib/dispatch';
import { createUploadIntent,uploadAsset,completeUploadIntent,expireUploadIntents } from '../src/lib/upload-protocol';
import { assetAccess,projectAccess } from '../src/lib/access';
import { getFile } from '../src/lib/storage';
import type {Actor,Payload} from '../src/lib/contracts';

test('upload intent retries preserve one file, explicit completion gates use, expiry cleans only incomplete uploads',async()=>{
 const previous=process.env.DATA_DIR;process.env.DATA_DIR=await mkdtemp(join(tmpdir(),'shengfan-upload-'));const db=await createDatabase({memory:true});
 try{await seedDemo(db);const users=(await db.query('SELECT id,name,role,org_id,permissions,is_demo FROM users')).rows as Actor[];const owner=users.find(u=>u.role==='client')!,other=users.find(u=>u.role==='participant')!;
  const bytes=await sharp({create:{width:4,height:4,channels:3,background:{r:30,g:80,b:100}}}).png().toBuffer();const input={filename:'本地上传演练.png',byte_size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),purpose:'delivery',visibility:'private',rights_confirmed:true};const key=randomUUID();const intent=await createUploadIntent(db,owner,input,key);assert.equal((await createUploadIntent(db,owner,input,key)).id,intent.id);
  const form=()=>{const data=new FormData();data.set('file',new File([new Uint8Array(bytes)],input.filename));data.set('intent_id',intent.id);data.set('upload_token',intent.upload_token);return data};const saved=await uploadAsset(db,owner,form());assert.equal((await uploadAsset(db,owner,form())).id,saved.id);await assert.rejects(assetAccess(db,owner,saved.id),/不可访问/);await assert.rejects(completeUploadIntent(db,other,intent.id),/不可访问/);
  assert.equal((await completeUploadIntent(db,owner,intent.id)).id,saved.id);assert.equal((await completeUploadIntent(db,owner,intent.id)).id,saved.id);const asset=await assetAccess(db,owner,saved.id);assert.deepEqual(await getFile(asset.original_storage_key),bytes);
  const abandoned=await createUploadIntent(db,owner,input,randomUUID());const abandonedForm=form();abandonedForm.set('intent_id',abandoned.id);abandonedForm.set('upload_token',abandoned.upload_token);const pending=await uploadAsset(db,owner,abandonedForm);const storage=(await db.query('SELECT storage_key FROM media_assets WHERE id=$1',[pending.id])).rows[0].storage_key;await db.query("UPDATE upload_intents SET expires_at=now()-interval '1 second' WHERE id=$1",[abandoned.id]);assert.equal(await expireUploadIntents(db),1);await assert.rejects(getFile(storage));assert.equal((await assetAccess(db,owner,saved.id)).id,saved.id);
 }finally{await db.close();if(previous===undefined)delete process.env.DATA_DIR;else process.env.DATA_DIR=previous;}
});

test('project invitation expiry, private reception and retained report versions enforce current authority',async()=>{
 const db=await createDatabase({memory:true});try{await seedDemo(db);await seedReportTemplates(db);const users=(await db.query('SELECT id,name,role,org_id,permissions,is_demo FROM users')).rows as Actor[];const ops=users.find(u=>u.role==='ops')!,client=users.find(u=>u.role==='client')!,participant=users.find(u=>u.role==='participant')!;const call=(a:Actor,action:string,payload:Payload)=>executeCommand(db,a,{action,payload},randomUUID());
  const project=await call(ops,'project.create',{name:'邀请有效期演练',business_line:'corporate_event',scenario:'team',target_headcount:5,requirements:{city:'北京',goals:'核对协作权限',confirmed_at:new Date().toISOString()},consent_service:true,contact:{phone:'19910000004'}});assert.equal(project.requirements.confirmed_at,undefined);
  const invitation=await call(ops,'project.invite',{project_id:project.id,user_id:participant.id,role:'participant',expires_at:'2099-12-31T00:00:00Z',member_expires_at:'2099-12-31T00:00:00Z'});await assert.rejects(projectAccess(db,participant,project.id));await call(participant,'project.invitation.accept',{id:invitation.id,expected_revision:1});await projectAccess(db,participant,project.id);await db.query("UPDATE project_members SET expires_at='2000-01-01' WHERE project_id=$1 AND user_id=$2",[project.id,participant.id]);await assert.rejects(projectAccess(db,participant,project.id));
  const vip=await call(client,'project.create',{name:'受限接待演练',business_line:'vip_reception',scenario:'business',target_headcount:2,requirements:{city:'北京',goals:'受限接送安排'},consent_service:true,contact:{phone:'19910000004'}});const outsider={...ops,id:randomUUID()};await db.query("INSERT INTO users(id,name,role,org_id,phone_verified_at) VALUES($1,'非受派运营','ops',$2,now())",[outsider.id,ops.org_id]);await assert.rejects(projectAccess(db,outsider,vip.id));await projectAccess(db,ops,vip.id);
  const report=await call(client,'report.create',{project_id:vip.id,report_type:'need_brief'});await db.query("UPDATE reports SET sections='[{\"heading\":\"已核对事实\",\"body\":\"仅授权接收人查看。\"}]',job_state='draft_ready',revision=revision+1 WHERE id=$1",[report.id]);const approved=await call(client,'report.approve',{id:report.id,expected_revision:2});await assert.rejects(db.query("UPDATE reports SET sections='[]' WHERE id=$1",[report.id]),/APPROVED_REPORT_IMMUTABLE/);const revision=await call(client,'report.revise',{id:report.id,expected_revision:approved.revision,refresh_sources:false});assert.equal(revision.parent_report_id,report.id);assert.equal(revision.status,'draft');assert.equal((await db.query('SELECT status FROM reports WHERE id=$1',[report.id])).rows[0].status,'approved');assert.deepEqual((await bundleFor(db,client,vip.id,'participant')).quotes,[]);
 }finally{await db.close();}
});

test('private scenario details do not leak in operator projections or cached mutation receipts',async()=>{
 const db=await createDatabase({memory:true});try{
  await seedDemo(db);const users=(await db.query('SELECT id,name,role,org_id,permissions,is_demo FROM users')).rows as Actor[];
  const ops=users.find(u=>u.role==='ops')!,client=users.find(u=>u.role==='client')!,outsider={...ops,id:randomUUID()};
  await db.query("INSERT INTO users(id,name,role,org_id,phone_verified_at) VALUES($1,'其他顾问','ops',$2,now())",[outsider.id,ops.org_id]);
  const call=(actor:Actor,action:string,payload:Payload,key=randomUUID())=>executeCommand(db,actor,{action,payload},key);
  const project=await call(client,'project.create',{name:'私密场景字段演练',business_line:'private_travel',scenario:'couple',target_headcount:2,requirements:{city:'北京',goals:'纪念行程',surprise_note:'仅发起人与负责顾问知悉的安排'},consent_service:true,contact:{phone:'19910000004'}});
  const changed=await call(outsider,'project.update',{id:project.id,expected_revision:project.revision,name:'更新公共名称'});assert.equal(changed.requirements.surprise_note,undefined);assert.equal(changed.can_edit_private_requirements,false);
  await assert.rejects(call(outsider,'project.update',{id:project.id,expected_revision:changed.revision,requirements:{surprise_note:'尝试覆盖'}}),/私密需求/);
  const key=randomUUID(),input={id:project.id,expected_revision:changed.revision};const confirmed=await call(ops,'project.confirm',input,key);assert.ok(confirmed.requirements.surprise_note);
  await call(ops,'project.assign',{id:project.id,expected_revision:confirmed.revision,owner_id:outsider.id,reason:'由另外一位顾问接手此项目'});
  await assert.rejects(call(ops,'project.confirm',input,key),/权限或工作身份已变化/);
 }finally{await db.close();}
});
