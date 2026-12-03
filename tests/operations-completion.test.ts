import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { zipSync,strToU8 } from 'fflate';
import { createDatabase } from '../src/lib/db';
import { seedDemo,seedDemoReviewer,DEMO } from '../src/lib/seed';
import { seedReportTemplates } from '../src/lib/reports';
import { readiness } from '../src/lib/operations-readiness';
import { executeCommand } from '../src/lib/dispatch';
import { documentType } from '../src/lib/document-upload';
import type { Actor,Payload } from '../src/lib/contracts';

test('office containers are recognized without accepting renamed executables or macro payloads',()=>{
 const root='word/document.xml',content='application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml';
 const create=(extra:Record<string,Uint8Array>={})=>Buffer.from(zipSync({'[Content_Types].xml':strToU8(`<Types><Override ContentType="${content}"/></Types>`),[root]:strToU8('<document/>'),...extra}));
 assert.equal(documentType(create(),'proposal.docx','delivery')?.ext,'docx');
 assert.throws(()=>documentType(Buffer.from('MZnot-a-document'),'proposal.docx','delivery'));
 assert.throws(()=>documentType(create({'word/vbaProject.bin':strToU8('macro')}),'proposal.docx','delivery'));
 assert.throws(()=>documentType(create(),'proposal.pptx','delivery'));
 assert.equal(documentType(create(),'proposal.docx','identity'),null);
});

test('independent handover and template review keep an accepted report tied to its original edition',async()=>{
 const db=await createDatabase({memory:true});try{
  await seedDemo(db);await seedDemoReviewer(db);await seedReportTemplates(db);
  const users=(await db.query('SELECT id,name,role,org_id,permissions,is_demo FROM users')).rows as Actor[],ops=users.find(u=>u.id.endsWith('000001'))!,reviewer=users.find(u=>u.id.endsWith('000007'))!,client=users.find(u=>u.role==='client')!;
  const call=(actor:Actor,action:string,payload:Payload)=>executeCommand(db,actor,{action,payload},randomUUID());
  const initial=await readiness(db,ops,DEMO.project);assert.equal(initial.checks.find(c=>c.key==='handover')?.ready,false);
  const handover=await call(ops,'execution.handover.save',{project_id:DEMO.project,expected_revision:0,backup_id:reviewer.id,starts_at:'2099-01-01T00:00:00Z',ends_at:'2099-01-02T00:00:00Z',service_note:'双方分别接受任务，突发事项按约定升级。'});
  await assert.rejects(call(client,'execution.handover.accept',{project_id:DEMO.project,expected_revision:handover.revision}));
  await call(ops,'execution.handover.accept',{project_id:DEMO.project,expected_revision:handover.revision});
  assert.equal((await readiness(db,ops,DEMO.project)).checks.find(c=>c.key==='handover')?.ready,false);
  await call(reviewer,'execution.handover.accept',{project_id:DEMO.project,expected_revision:handover.revision+1});
  assert.equal((await readiness(db,ops,DEMO.project)).checks.find(c=>c.key==='handover')?.ready,true);
  const shape={template_id:'reviewed-report',title:'执行简报模板',expected_version:0,tier:'free',report_types:['need_brief'],price_minor:0,formats:['pdf','html'],layout:'executive'};
  const draft=await call(ops,'report_template.save',shape);
  await assert.rejects(call(ops,'report_template.publish',{id:draft.id,expected_revision:draft.revision}));
  await assert.rejects(call(ops,'report_template.review',{id:draft.id,expected_revision:draft.revision,decision:'approved',note:'模板编写者不能自行确认发布质量。'}));
  await call(reviewer,'report_template.review',{id:draft.id,expected_revision:draft.revision,decision:'approved',note:'核对版式字段与收费说明，批准发布。'});
  await call(ops,'report_template.publish',{id:draft.id,expected_revision:draft.revision+1});
  const report=await call(client,'report.create',{project_id:DEMO.project,report_type:'need_brief',template_id:shape.template_id});
  await db.query("UPDATE reports SET sections='[]',job_state='draft_ready' WHERE id=$1",[report.id]);
  await call(client,'report.approve',{id:report.id,expected_revision:report.revision});
  await call(ops,'report_template.disable',{template_id:shape.template_id,expected_version:draft.version,reason:'准备修订新的模板版式'});
  const exported=await call(client,'report.export',{id:report.id,format:'html'});assert.equal(exported.status,'queued');
  const stored=(await db.query('SELECT template_snapshot,status FROM reports WHERE id=$1',[report.id])).rows[0];assert.equal(stored.template_snapshot.layout,'executive');assert.equal(stored.status,'approved');
  await assert.rejects(call(client,'report.create',{project_id:DEMO.project,report_type:'need_brief',template_id:shape.template_id}));
 }finally{await db.close();}
});
