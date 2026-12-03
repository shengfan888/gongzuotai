import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,basename,sep} from 'node:path';
import {createDatabase} from '../src/lib/db';
import {seedDemo} from '../src/lib/seed';
import {handleResources,seedResources} from '../src/lib/resources';
import {readSourcing} from '../src/lib/sourcing';
import {availableContexts,newSession,switchContext,sessionActor} from '../src/lib/auth';
import type {Actor,Payload} from '../src/lib/contracts';

test('sourcing pages keep older demands and every response reachable; new registrant switches the same account to its supplier membership',async()=>{
 const original={dir:process.env.DATA_DIR,secret:process.env.APP_SECRET},dir=await mkdtemp(join(tmpdir(),'sf-sourcing-pages-'));process.env.DATA_DIR=dir;process.env.APP_SECRET='sourcing-pagination-test-secret-only-123456789';
 const db=await createDatabase({memory:true});
 try{
  await seedDemo(db);await seedResources(db);const users=(await db.query('SELECT * FROM users')).rows as Actor[],ops=users.find(u=>u.role==='ops')!,supplier=users.find(u=>u.role==='supplier')!,client=users.find(u=>u.role==='client')!,project='30000000-0000-4000-8000-000000000001';
  const run=(actor:Actor,action:string,payload:Payload)=>db.transaction(tx=>handleResources(action,payload,{db:tx,actor,now:new Date().toISOString()}));
  const demands:Payload[]=[];for(let n=0;n<21;n++)demands.push(await run(ops,'sourcing.save',{project_id:project,title:'分页需求 '+n,scope:'合成历史需求，仅验证读取范围',industries:['vehicle'],due_at:new Date(Date.now()+86400000).toISOString()}));
  const oldest=demands[0];await db.query("UPDATE supplier_demands SET updated_at='2020-01-01T00:00:00Z' WHERE id=$1",[oldest.id]);
  const versionIds=[oldest.current_version_id,...Array.from({length:50},()=>randomUUID())];
  await db.query(`INSERT INTO supplier_demand_versions(id,demand_id,version_no,title,scope,industries,quantity,unit,due_at,project_revision,created_by,published_at)
   SELECT value,$2,ordinality+1,'历史版本','合成答复分页资料',ARRAY['vehicle'],1,'项',now()+interval '1 day',1,$3,now() FROM unnest($1::uuid[]) WITH ORDINALITY AS version(value,ordinality)`,[versionIds.slice(1),oldest.id,ops.id]);
  await db.query("INSERT INTO supplier_demand_recipients(id,demand_id,version_id,supplier_id,status) SELECT value,$2,version,$3,'superseded' FROM unnest($1::uuid[],$4::uuid[]) AS entries(value,version)",[versionIds.map(()=>randomUUID()),oldest.id,supplier.org_id,versionIds]);
  const first=await readSourcing(db,ops),second=await readSourcing(db,ops,undefined,{offset:20});assert.equal(first.demands.length,20);assert.equal(first.demand_pagination?.has_more,true);assert.equal(second.demands.length,1);assert.equal(second.demands[0].id,oldest.id);
  const details=await readSourcing(db,ops,undefined,{demand_id:oldest.id}),tail=await readSourcing(db,ops,undefined,{demand_id:oldest.id,recipient_offset:50});assert.equal(details.selected_demand?.id,oldest.id);assert.equal(details.recipients.length,50);assert.equal(details.recipient_pagination.has_more,true);assert.equal(tail.recipients.length,1);assert.equal(tail.recipient_pagination.has_more,false);assert.ok(!details.recipients.some(r=>r.id===tail.recipients[0].id));
  assert.equal((await readSourcing(db,supplier,undefined,{recipient_offset:50})).recipients.length,1);await assert.rejects(readSourcing(db,ops,undefined,{offset:-1}));
  const registration=await run(client,'supplier.registration.save',{display_name:'新客户同账号合作登记',introduction:'提供团队设备支持',business_categories:['equipment'],contact:{phone:'13812344321'}});
  assert.ok((await availableContexts(db,client)).some(c=>c.role==='supplier'&&c.org_id===registration.supplier_id));const token=await newSession(db,client.id);await switchContext(db,client,token,{role:'supplier',org_id:registration.supplier_id});const switched=await sessionActor(db,token);assert.equal(switched?.id,client.id);assert.equal(switched?.org_id,registration.supplier_id);assert.equal((await readSourcing(db,switched!)).recipients.length,0);
 }finally{await db.close();if(original.dir===undefined)delete process.env.DATA_DIR;else process.env.DATA_DIR=original.dir;if(original.secret===undefined)delete process.env.APP_SECRET;else process.env.APP_SECRET=original.secret;assert.ok(resolve(dir).startsWith(resolve(tmpdir())+sep)&&basename(dir).startsWith('sf-sourcing-pages-'));await rm(dir,{recursive:true,force:true});}
});
