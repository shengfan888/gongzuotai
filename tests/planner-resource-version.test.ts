import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createDatabase} from '../src/lib/db';
import {seedDemo,DEMO} from '../src/lib/seed';
import {seedResources} from '../src/lib/resources';
import {handleProject} from '../src/lib/project';
import type {Actor,Payload} from '../src/lib/contracts';

test('stale resource revisions cannot save or release; a locked stale item can be unlocked before revalidation without rewriting snapshots',async()=>{
 const db=await createDatabase({memory:true});try{
  await seedDemo(db);await seedResources(db);const actor=(await db.query("SELECT id,name,role,org_id,permissions,is_demo FROM users WHERE role='ops' LIMIT 1")).rows[0] as Actor;
  const run=(action:string,payload:Payload)=>db.transaction(tx=>handleProject(action,payload,{db:tx,actor,now:new Date().toISOString()}));
  const resource=(await db.query("SELECT * FROM resources WHERE status='published' LIMIT 1")).rows[0];
  const input={project_id:DEMO.project,title:'资源来源核验',items:[{id:randomUUID(),resource_id:resource.id,name:'待核验安排',day:1,start_time:'09:00',duration_minutes:60,quantity:'1',unit:'场',unit_price_minor:10000,confirmed:false,locked:true,notes:''}]};
  const plan=await run('plan.save',input);assert.equal(plan.items[0].resource_revision_id,resource.published_revision_id);
  const branch=await run('plan.clone',{id:plan.id});assert.equal(branch.items[0].id,plan.items[0].id);assert.equal(branch.items[0].unit_price_minor,10000);const released=await run('plan.release',{id:branch.id,expected_revision:branch.revision});
  const newer=randomUUID();await db.query(`INSERT INTO resource_revisions(id,resource_id,version_no,name,category,city,address,description,capacity,status,attributes,media_ids,created_by,confirmed_by,confirmed_at,reviewed_by,reviewed_at) SELECT $1,resource_id,version_no+1,name,category,city,address,description||' 演练：服务条件更新。',capacity,'approved',attributes,media_ids,created_by,confirmed_by,confirmed_at,reviewed_by,now() FROM resource_revisions WHERE id=$2`,[newer,resource.published_revision_id]);await db.query('UPDATE resources SET draft_revision_id=$2,published_revision_id=$2,revision=revision+1 WHERE id=$1',[resource.id,newer]);
  await assert.rejects(run('plan.save',{project_id:DEMO.project,id:plan.id,expected_revision:plan.revision,title:plan.title,items:plan.items}),(e:any)=>e.status===409&&e.code==='RESOURCE_CHANGED');
  await assert.rejects(run('plan.release',{id:plan.id,expected_revision:plan.revision}),(e:any)=>e.status===409&&e.code==='RESOURCE_CHANGED');assert.equal((await db.query('SELECT revision FROM plan_revisions WHERE id=$1',[plan.id])).rows[0].revision,plan.revision);
  const unlocked=await run('plan.save',{project_id:DEMO.project,id:plan.id,expected_revision:plan.revision,title:plan.title,items:plan.items.map((i:Payload)=>({...i,locked:false}))});assert.equal(unlocked.items[0].resource_revision_id,resource.published_revision_id);assert.ok(unlocked.warnings.some((s:string)=>s.includes('重新选择资源')));
  const checked=await run('plan.save',{project_id:DEMO.project,id:plan.id,expected_revision:unlocked.revision,title:plan.title,items:unlocked.items.map((i:Payload)=>({...i,resource_revision_id:newer,unit_price_minor:null}))});await run('plan.release',{id:checked.id,expected_revision:checked.revision});
  const revised=await run('plan.clone',{id:released.id});assert.equal(revised.items[0].id,released.items[0].id);assert.equal(revised.items[0].resource_revision_id,newer);assert.equal(revised.items[0].unit_price_minor,null);assert.equal((await db.query('SELECT items FROM plan_revisions WHERE id=$1',[released.id])).rows[0].items[0].resource_revision_id,resource.published_revision_id);
 }finally{await db.close();}
});
