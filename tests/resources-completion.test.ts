import assert from 'node:assert/strict';
import { after,before,test } from 'node:test';
import { createHash,randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { createDatabase } from '../src/lib/db';
import { seedDemo } from '../src/lib/seed';
import { handleResources,readResources,seedResources } from '../src/lib/resources';
import { handleParticipation,readParticipation,seedParticipation,maintainParticipation } from '../src/lib/participation';
import { assertInventoryHold,expireResourceHolds,inventoryHoldUsage } from '../src/lib/resources-inventory';
import { getFile,putFile } from '../src/lib/storage';
import type {Actor,Database,Payload} from '../src/lib/contracts';

let db:Database,ops:Actor,supplier:Actor,client:Actor,participant:Actor;
const project='30000000-0000-4000-8000-000000000001';
before(async()=>{db=await createDatabase({memory:true});await seedDemo(db);await db.transaction(async tx=>{await seedResources(tx);await seedParticipation(tx);});const users=(await db.query('SELECT id,name,role,org_id,permissions,is_demo FROM users')).rows as Actor[];ops=users.find(u=>u.role==='ops')!;supplier=users.find(u=>u.role==='supplier')!;client=users.find(u=>u.role==='client')!;participant=users.find(u=>u.role==='participant')!;});
after(async()=>{await db?.close();});
const run=(actor:Actor,action:string,payload:Payload)=>db.transaction(tx=>{const ctx={db:tx,actor,now:new Date().toISOString()};return action.startsWith('resource.')||action.startsWith('supplier.')?handleResources(action,payload,ctx):handleParticipation(action,payload,ctx);});

test('photo edits create traceable copies, preserve originals and cannot count the same original twice',async()=>{
 const bytes=await sharp({create:{width:320,height:200,channels:3,background:{r:40,g:110,b:130}}}).png().toBuffer(),assetId=randomUUID(),key=`test/${assetId}.png`;await putFile(key,bytes,'image/png');
 await db.query("INSERT INTO media_assets(id,owner_id,org_id,visibility,scan_status,rights_confirmed,purpose,original_name,storage_key,mime_type,byte_size,source_hash,is_demo) VALUES($1,$2,$3,'private','ready',true,'resource','test.png',$4,'image/png',$5,$6,true)",[assetId,supplier.id,supplier.org_id,key,bytes.length,createHash('sha256').update(bytes).digest('hex')]);
 const r=await run(supplier,'resource.save',{name:'拍照完成测试资源',category:'hotel',city:'北京',attributes:{room_type:'双床',bed_type:'双床',occupancy:2,breakfast:'含早餐'}});await run(supplier,'resource.sku.save',{resource_id:r.id,name:'标准房',unit:'room_night',duration_minutes:1440,lead_hours:24,cancellation_rule:'入住前两日核对退改'});
 const media=await run(supplier,'resource.media.attach',{resource_id:r.id,asset_id:assetId,slot:'room',usage_scope:'public',rights_confirmed:true});let resource=(await db.query('SELECT * FROM resources WHERE id=$1',[r.id])).rows[0];
 await assert.rejects(run(client,'resource.photo.transform',{media_id:media.id,expected_revision:resource.revision,rotation:90}),/岗位权限/);
 const edited=await run(supplier,'resource.photo.transform',{media_id:media.id,expected_revision:resource.revision,rotation:90,crop:{left:0,top:0,width:.8,height:.8}});assert.notEqual(edited.asset_id,assetId);assert.deepEqual(await getFile(key),bytes);assert.equal((await db.query('SELECT source_asset_id FROM media_assets WHERE id=$1',[edited.asset_id])).rows[0].source_asset_id,assetId);
 await run(supplier,'resource.media.attach',{resource_id:r.id,asset_id:edited.asset_id,slot:'bathroom',usage_scope:'public',rights_confirmed:true});resource=(await db.query('SELECT * FROM resources WHERE id=$1',[r.id])).rows[0];await run(supplier,'resource.confirm',{id:r.id,expected_revision:resource.revision});await assert.rejects(run(supplier,'resource.submit',{id:r.id,expected_revision:resource.revision+1}),/资料尚未齐备/);
 const workspace:any=await readResources(db,supplier);assert.equal(workspace.resources.find((v:Payload)=>v.id===r.id).media.every((m:Payload)=>m.duplicate_warning),true);
});

test('shared holds require trusted coverage, reject blocked capacity, expire without deleting evidence and consume once',async()=>{
 const resource='50000000-0000-4000-8000-000000000003',pool='52000000-0000-4000-8000-000000000003',start=new Date(Date.now()+86400000).toISOString(),end=new Date(Date.now()+2*86400000).toISOString();
 await assert.rejects(run(ops,'resource.hold.create',{resource_id:resource,project_id:project,start_at:start,end_at:end,quantity:1,source:'拟定活动占位'}),/可信档期/);
 await run(ops,'resource.availability.save',{resource_id:resource,start_at:start,end_at:end,capacity:1,trusted:true,source:'已核验供应商档期回执'});
 const hold=await run(ops,'resource.hold.create',{resource_id:resource,project_id:project,start_at:start,end_at:end,quantity:1,source:'临时容量保留'});await assert.rejects(run(ops,'resource.hold.create',{resource_id:resource,project_id:project,start_at:start,end_at:end,quantity:1,source:'同池第二个申请'}),/共享库存/);
 await db.query("UPDATE resource_inventory_holds SET expires_at=now()-interval '1 second' WHERE id=$1",[hold.id]);await db.transaction(expireResourceHolds);assert.equal(await inventoryHoldUsage(db,pool,start,end),0);assert.equal((await db.query('SELECT status FROM resource_inventory_holds WHERE id=$1',[hold.id])).rows[0].status,'expired');
 const block=await run(supplier,'resource.availability.save',{resource_id:resource,start_at:start,end_at:end,capacity:0,kind:'blocked',source:'车辆保养暂停接单'});await assert.rejects(run(ops,'resource.hold.create',{resource_id:resource,project_id:project,start_at:start,end_at:end,quantity:1,source:'禁售时段申请'}),/禁售/);await run(supplier,'resource.availability.retire',{id:block.id,expected_revision:1,reason:'保养安排解除，恢复原核验档期'});
 const next=await run(ops,'resource.hold.create',{resource_id:resource,project_id:project,start_at:start,end_at:end,quantity:1,source:'重新申请可信容量'});await db.transaction(tx=>assertInventoryHold(tx,ops,{hold_id:next.id,pool_id:pool,project_id:project,start_at:start,end_at:end,quantity:1}));await assert.rejects(db.transaction(tx=>assertInventoryHold(tx,ops,{hold_id:next.id,pool_id:pool,project_id:project,start_at:start,end_at:end,quantity:1})),/已使用/);
});

test('anonymous improvement workflow and complaint history retain privacy and truthful receipt/SLA state',async()=>{
 const feedback=await run(participant,'feedback.submit',{participation_id:'61000000-0000-4000-8000-000000000001',type:'internal_survey',visibility_mode:'organizer_anonymous',rating:1,body:'集合说明不清楚，希望改进。'});const task=await run(client,'feedback.improvement.create',{feedback_id:feedback.id,title:'补充集合地点说明',owner_id:ops.id,due_at:new Date(Date.now()+86400000).toISOString()});await run(ops,'feedback.improvement.update',{id:task.id,expected_revision:1,status:'done',result:'行程通知已增加集合照片和位置说明。'});
 const exported=await run(client,'feedback.export',{project_id:project,format:'json'});for(const row of exported.rows)for(const key of ['participation_id','person_id','created_by','account_user_id'])assert.equal(key in row,false);const workspace:any=await readParticipation(db,client,project);assert.equal(workspace.feedback.find((f:Payload)=>f.id===feedback.id).processing_state,'closed');assert.equal(workspace.feedbackSummary[0].average_rating,null);
 const complaint=await run(participant,'complaint.create',{project_id:project,subject:'现场协助问题',body:'请说明后续处理方式。',urgent:true});assert.ok(complaint.ticket_number.startsWith('SF-'));await db.query("UPDATE complaints SET response_due_at=now()-interval '1 minute' WHERE id=$1",[complaint.id]);assert.equal((await db.transaction(maintainParticipation)).overdue_complaints,1);assert.equal((await db.transaction(maintainParticipation)).overdue_complaints,0);
 const response=await run(ops,'complaint.respond',{id:complaint.id,expected_revision:1,status:'responded',response:'已经联系现场服务人员核对。'});const done=await run(ops,'complaint.respond',{id:complaint.id,expected_revision:response.revision,status:'resolved',response:'处理措施已落实，并保留复查渠道。'});await run(participant,'complaint.respond',{id:complaint.id,expected_revision:done.revision,status:'reopened',response:'还有一项实际情况需要复核。'});const mine:any=await readParticipation(db,participant,project);assert.equal(mine.complaintEvents.filter((e:Payload)=>e.complaint_id===complaint.id).length,4);
 const code=await run(client,'participation.checkin.code',{project_id:project}),operation=randomUUID();const first=await run(participant,'participation.checkin',{id:'61000000-0000-4000-8000-000000000001',code:code.code,operation_id:operation});const retry=await run(participant,'participation.checkin',{id:first.id,code:code.code,operation_id:operation});assert.equal(first.revision,retry.revision);
});

test('anonymous identity inspection requires explicit authority and records only a scoped audit',async()=>{
 const feedback=await run(participant,'feedback.submit',{participation_id:'61000000-0000-4000-8000-000000000001',type:'internal_survey',visibility_mode:'organizer_anonymous',rating:2,body:'专项核查测试，普通视图保持匿名。'});
 const plain={...ops,permissions:ops.permissions.filter(p=>p!=='feedback.identity.read')},specialist={...plain,permissions:[...plain.permissions,'feedback.identity.read']},reason='根据已登记的服务争议进行专项核查，仅核对本次反馈对应的参与资格记录。';
 await assert.rejects(run(plain,'feedback.identity.inspect',{id:feedback.id,reason}),/专项核查权限/);
 const result=await run(specialist,'feedback.identity.inspect',{id:feedback.id,reason});assert.deepEqual(Object.keys(result).sort(),['feedback_id','participation_id','person_id']);assert.equal(result.participation_id,'61000000-0000-4000-8000-000000000001');
 const events=(await db.query("SELECT actor_id,object_id,details FROM audit_events WHERE action='feedback.identity.inspect' AND object_id=$1",[feedback.id])).rows;assert.equal(events.length,1);assert.equal(events[0].actor_id,ops.id);assert.deepEqual(events[0].details,{reason,feedback_id:feedback.id});
 const workspace:any=await readParticipation(db,specialist,project),projected=workspace.feedback.find((r:Payload)=>r.id===feedback.id);assert.equal('participation_id' in projected,false);assert.equal('person_id' in projected,false);assert.equal('created_by' in projected,false);
});
