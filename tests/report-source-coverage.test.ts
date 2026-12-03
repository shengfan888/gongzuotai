import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createDatabase} from '../src/lib/db';
import {seedDemo} from '../src/lib/seed';
import {bundleFor,renderSections} from '../src/lib/reports';
import type {Actor} from '../src/lib/contracts';
test('reports preserve an older active plan and total all authorized tasks while labeling excerpts',async()=>{
 const db=await createDatabase({memory:true});try{
  await seedDemo(db);const actor=(await db.query("SELECT * FROM users WHERE role='ops' ORDER BY id LIMIT 1")).rows[0] as Actor,project='30000000-0000-4000-8000-000000000001';let active='';
  for(let n=1;n<=12;n++){const id=randomUUID();if(n===1)active=id;await db.query("INSERT INTO plan_revisions(id,project_id,version_no,title,items,created_by,status) VALUES($1,$2,$3,$4,'[]',$5,$6)",[id,project,n,'方案'+n,actor.id,n===1?'released':'draft'])}
  await db.query('UPDATE projects SET active_plan_revision_id=$2 WHERE id=$1',[project,active]);
  for(let n=0;n<60;n++)await db.query('INSERT INTO tasks(id,project_id,title,status,acceptance_criteria,created_by) VALUES($1,$2,$3,$4,$5,$6)',[randomUUID(),project,'私有执行事项'+n,n<55?'accepted':'open','按约定验收',actor.id]);
  const internal=await bundleFor(db,actor,project,'internal');assert.equal(internal.plan?.id,active);assert.equal(internal.options.length,10);assert.equal(internal.source_coverage.delivery_total,60);assert.equal(internal.deliveries.length,50);assert.ok(internal.source_coverage.notes.some(n=>n.includes('共 12 个版本')));assert.ok(renderSections(internal,'closeout_internal').some(s=>s.body.includes('记录 60 项')));
  const published=await bundleFor(db,actor,project,'public');assert.equal(published.source_coverage.delivery_total,55);assert.equal(JSON.stringify(published).includes('私有执行事项'),false);assert.ok(renderSections(published,'publicity').some(s=>s.body.includes('55 项')));
 }finally{await db.close()}
});
