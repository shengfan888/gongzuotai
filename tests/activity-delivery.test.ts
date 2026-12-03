import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { createDatabase } from '../src/lib/db';
import { seedDemo } from '../src/lib/seed';
import { handleParticipation,seedParticipation } from '../src/lib/participation';
import { canReadDeliveredAsset,handleActivityDelivery,readActivityDelivery } from '../src/lib/activity-delivery';
import type {Actor,Payload} from '../src/lib/contracts';
import {createListContext} from '../src/lib/paging';

test('activity delivery stays bound to confirmed own/proxy recipients, safe project assets and current grants',async()=>{
  const db=await createDatabase({memory:true});
  try {
    await seedDemo(db);await seedParticipation(db);
    const users=(await db.query('SELECT id,name,role,org_id,permissions,is_demo FROM users')).rows as Actor[];
    const client=users.find(u=>u.role==='client')!,participant=users.find(u=>u.role==='participant')!,outsider=users.find(u=>u.role==='supplier')!;
    const project='30000000-0000-4000-8000-000000000001';
    const run=(actor:Actor,action:string,payload:Payload)=>db.transaction(tx=>{const ctx={db:tx,actor,now:new Date().toISOString()};return action.startsWith('participation.')?handleParticipation(action,payload,ctx):handleActivityDelivery(action,payload,ctx);});
    const child=await run(participant,'participation.register',{project_id:project,name:'授权同行儿童',relationship:'child',age_band:'child',guardian_consent:true});
    const other=await run(outsider,'participation.register',{project_id:project,name:'另一位参加者'});
    const photoId=randomUUID();const photo=(await db.query(`INSERT INTO media_assets(id,owner_id,project_id,visibility,scan_status,rights_confirmed,purpose,original_name,storage_key,mime_type,byte_size,source_hash,review_state,is_demo) VALUES($1,$2,$3,'private','ready',true,'photo','受限同行合照.jpg',$4,'image/jpeg',100,'safe-fixture','approved',true) RETURNING *`,[photoId,client.id,project,`test/${photoId}.jpg`])).rows[0];
    const masquerading={...participant,role:'client',org_id:client.org_id} as Actor;
    await assert.rejects(run(masquerading,'activity.delivery.publish',{project_id:project,kind:'notice',title:'越权发布',body:'只有身份标签，没有项目编辑权限。'}),/负责人或编辑/);
    const item=await run(client,'activity.delivery.publish',{project_id:project,kind:'material',title:'同行人的授权照片',asset_id:photoId,audience:'selected',participation_ids:[child.id],manual_notification:true});
    const own:any=await readActivityDelivery(db,participant,project);assert.equal(own.activityDeliveries.length,1);assert.equal(own.activityDeliveryRecipients.length,1);assert.equal(own.activityDeliveryRecipients[0].participation_id,child.id);assert.equal(own.activityDeliveryRecipients[0].notification_state,'manual_pending');assert.equal(JSON.stringify(own).includes('storage_key'),false);
    assert.equal(((await readActivityDelivery(db,outsider,project)).activityDeliveries as Payload[]).length,0);assert.equal(await canReadDeliveredAsset(db,participant,photo),true);assert.equal(await canReadDeliveredAsset(db,outsider,photo),false);
    await assert.rejects(run(outsider,'activity.delivery.ack',{id:item.id,participation_id:child.id}),/只能确认/);
    await run(client,'activity.delivery.notification',{id:item.id,participation_id:child.id,expected_revision:1,state:'manual_failed',note:'电话未接通，站内资料保留。'});
    const first=await run(participant,'activity.delivery.ack',{id:item.id,participation_id:child.id}),again=await run(participant,'activity.delivery.ack',{id:item.id,participation_id:child.id});assert.equal(first.revision,again.revision);assert.equal((await db.query('SELECT notification_state FROM activity_delivery_recipients WHERE delivery_id=$1',[item.id])).rows[0].notification_state,'manual_failed');
    await db.query("UPDATE media_assets SET purpose='health' WHERE id=$1",[photoId]);assert.equal(await canReadDeliveredAsset(db,participant,photo),false);assert.equal(((await readActivityDelivery(db,participant,project)).activityDeliveries as Payload[]).length,0);await assert.rejects(run(client,'activity.delivery.publish',{project_id:project,kind:'material',title:'不允许的敏感资料',asset_id:photoId}),/受限照片或交付/);
    await db.query("UPDATE media_assets SET purpose='photo',project_id=$2 WHERE id=$1",[photoId,'30000000-0000-4000-8000-000000000002']);assert.equal(await canReadDeliveredAsset(db,participant,photo),false);await assert.rejects(run(client,'activity.delivery.publish',{project_id:project,kind:'material',title:'其他项目资料',asset_id:photoId}),/受限照片或交付/);
    await db.query('UPDATE media_assets SET project_id=$2 WHERE id=$1',[photoId,project]);await db.query("UPDATE participations SET registration_state='waitlisted' WHERE id=$1",[child.id]);assert.equal(await canReadDeliveredAsset(db,participant,photo),false);await db.query("UPDATE participations SET registration_state='confirmed' WHERE id=$1",[child.id]);
    const sourceId=randomUUID();await db.query("INSERT INTO media_assets(id,owner_id,project_id,visibility,scan_status,rights_confirmed,purpose,original_name,storage_key,mime_type,byte_size,source_hash) VALUES($1,$2,$3,'private','ready',true,'photo','来源.jpg',$4,'image/jpeg',100,'fixture')",[sourceId,client.id,project,'test/'+sourceId]);await db.query('UPDATE media_assets SET source_asset_id=$2 WHERE id=$1',[photoId,sourceId]);await db.query("UPDATE media_assets SET status='revoked' WHERE id=$1",[sourceId]);const paged=createListContext(db,participant,{entity:'activityDeliveries',limit:20,project_id:project});const invisible=await readActivityDelivery(paged.db,participant,project);assert.equal((invisible.activityDeliveries as any[]).length,0);assert.equal(paged.pages.activityDeliveries.total,0);await db.query('UPDATE media_assets SET source_asset_id=NULL WHERE id=$1',[photoId]);
    await run(client,'activity.delivery.revoke',{id:item.id,expected_revision:1,reason:'撤回本次领取授权'});assert.equal(await canReadDeliveredAsset(db,participant,photo),false);assert.equal(((await readActivityDelivery(db,participant,project)).activityDeliveries as Payload[]).length,0);await assert.rejects(run(participant,'activity.delivery.ack',{id:item.id,participation_id:child.id}),/撤回或到期/);
    const notice=await run(client,'activity.delivery.publish',{project_id:project,kind:'notice',title:'活动后集合提醒',body:'请查看约定集合地点。',audience:'confirmed'});const otherView:any=await readActivityDelivery(db,outsider,project);assert.equal(otherView.activityDeliveries[0].id,notice.id);assert.deepEqual(otherView.activityDeliveryRecipients.map((r:Payload)=>r.participation_id),[other.id]);
  }finally {await db.close();}
});
