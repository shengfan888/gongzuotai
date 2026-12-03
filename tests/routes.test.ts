import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {createDatabase} from '../src/lib/db';
import {seedDemo} from '../src/lib/seed';
import {checkRoute,readRouteChecks} from '../src/lib/routes';
import type {Actor} from '../src/lib/contracts';
test('road routing binds saved plan revision, validates roads and excludes private facts from provider request',async()=>{
 const previous=process.env.OSRM_URL;let requested='';let noRoute=false;
 const server=createServer((req,res)=>{requested=req.url||'';res.setHeader('Content-Type','application/json');res.end(JSON.stringify(noRoute?{code:'NoRoute'}:{code:'Ok',routes:[{distance:2011.4,duration:300,geometry:{type:'LineString',coordinates:[[116.38,39.91],[116.39,39.92]]},legs:[{distance:2011.4,duration:300}]}]}))});await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));process.env.OSRM_URL='http://127.0.0.1:'+(server.address() as any).port;
 const db=await createDatabase({memory:true});try{
  await seedDemo(db);const client=(await db.query("SELECT * FROM users WHERE role='client'")).rows[0] as Actor,supplier=(await db.query("SELECT * FROM users WHERE role='supplier'")).rows[0] as Actor;const plan=(await db.query("INSERT INTO plan_revisions(id,project_id,version_no,title,items,created_by) VALUES($1,'30000000-0000-4000-8000-000000000001',1,'道路测试',$2,$3) RETURNING *",[randomUUID(),JSON.stringify([{id:'point-a',day:1,name:'地点甲'},{id:'point-b',day:1,name:'地点乙'}]),client.id])).rows[0];
  const input={plan_id:plan.id,expected_revision:plan.revision,consent_transmit:true,waypoints:plan.items.slice(0,2).map((i:any,n:number)=>({item_id:i.id,location:[116.38+n*.01,39.91+n*.01]}))};
  const result=await checkRoute(db,client,input);assert.equal(result.result.distance_m,2011.4);assert.equal(result.result.includes_live_traffic,false);assert.ok(requested.startsWith('/route/v1/driving/116.38,39.91;'));assert.equal(requested.includes(client.name),false);assert.equal((await readRouteChecks(db,client,plan.id)).checks[0].id,result.id);await assert.rejects(checkRoute(db,supplier,input));await assert.rejects(checkRoute(db,client,{...input,expected_revision:plan.revision+1}),/更新/);
  await db.query("UPDATE route_checks SET created_at=now()-interval '3 seconds'");noRoute=true;await assert.rejects(checkRoute(db,client,input),/没有可用道路/);assert.equal((await db.query('SELECT count(*) AS n FROM route_checks')).rows[0].n,1);
 }finally{await db.close();await new Promise<void>(r=>server.close(()=>r()));if(previous===undefined)delete process.env.OSRM_URL;else process.env.OSRM_URL=previous}
});
