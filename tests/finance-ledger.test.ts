import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createDatabase} from '../src/lib/db';
import {seedDemo,DEMO} from '../src/lib/seed';
import {handleFinanceLedger,readFinanceLedger} from '../src/lib/finance-ledger';
import {handleCommerce} from '../src/lib/commerce';
import {ledgerImportedDate,parseLedgerDelimited} from '../src/lib/finance-ledger-import';
import {ledgerEvidence} from '../src/lib/finance-ledger-access';
import {type Actor,type Database} from '../src/lib/contracts';

test('ledger conserves one real flow through multi-project allocation, independent verification, refunds and reassignment',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'sf-finance-ledger-'));process.env.DATA_DIR=dir;process.env.APP_MODE='demo';delete process.env.MIGRATIONS_MODE;const db=await createDatabase({memory:true});
 try{
  await seedDemo(db);const actors=Object.fromEntries((await db.query('SELECT id,name,role,org_id,permissions,is_demo FROM users')).rows.map(r=>[r.role,r])) as Record<string,Actor>;const {ops,finance,client}=actors;
  const call=(actor:Actor,action:string,payload:Record<string,any>)=>db.transaction(async tx=>(action.startsWith('finance.')?handleFinanceLedger:handleCommerce)(action,payload,{db:tx,actor,now:new Date().toISOString()}));
  await db.query("INSERT INTO report_templates(id,title,tier,report_types,price_minor,layout) VALUES('ledger-test','财务定向模板','paid',ARRAY['proposal'],1200000,'standard')");
  const project2='30000000-0000-4000-8000-000000000002';const order1=randomUUID(),order2=randomUUID(),order3=randomUUID();for(const [id,project,total] of [[order1,DEMO.project,1200000],[order2,project2,1500000],[order3,project2,1200000]])await db.query("INSERT INTO report_purchases(id,project_id,buyer_user_id,buyer_org_id,template_id,total_minor) VALUES($1,$2,$3,$4,'ledger-test',$5)",[id,project,client.id,client.org_id,total]);
  const account=await call(ops,'finance.account.create',{name:'对账测试基本户',account_last4:'1234'});
  let flow=await call(ops,'finance.flow.create',{account_id:account.id,direction:'receivable',amount_minor:3000000,counterparty_name:'第三方代付人',external_ref:'BANK-A-001',evidence_ref:'演练：整笔三万元回单'});
  const same=await call(ops,'finance.flow.create',{account_id:account.id,direction:'receivable',amount_minor:3000000,counterparty_name:'第三方代付人',external_ref:'BANK-A-001',evidence_ref:'演练：重复点击'});assert.equal(same.id,flow.id);
  await assert.rejects(call(ops,'finance.flow.create',{account_id:account.id,direction:'receivable',amount_minor:1,external_ref:'BANK-A-001',evidence_ref:'演练：冲突'}),/不同金额/);
  flow=(await call(ops,'finance.allocation.save',{flow_id:flow.id,expected_revision:flow.revision,allocations:[{project_id:DEMO.project,purpose:'report_purchase',related_id:order1,amount_minor:1200000,relationship:'third_party',note:'代客户项目甲付款'},{project_id:project2,purpose:'report_purchase',related_id:order2,amount_minor:1500000}]})).flow;
  assert.equal(Number(flow.available_minor),300000);assert.equal((await db.query('SELECT COUNT(*) AS n FROM payments')).rows[0].n,0);
  await assert.rejects(call(ops,'finance.flow.verify',{flows:[{id:flow.id,expected_revision:flow.revision}],note:'自己确认'}),/财务/);
  await assert.rejects(call(finance,'finance.allocation.save',{flow_id:flow.id,expected_revision:flow.revision,allocations:[{project_id:project2,purpose:'report_purchase',related_id:order3,amount_minor:300001}]}),/超过未分配/);
  flow=(await call(finance,'finance.flow.verify',{flows:[{id:flow.id,expected_revision:flow.revision}],note:'已核对演练回单金额与对方'})).flows[0];assert.equal(flow.status,'verified');assert.equal(Number(flow.allocated_minor),2700000);assert.equal(flow.occurred_at,null);assert.equal(flow.booked_at,null);
  assert.equal((await db.query("SELECT COUNT(*) AS n FROM payments WHERE status='succeeded'")).rows[0].n,2);assert.equal((await db.query("SELECT COUNT(*) AS n FROM report_entitlements WHERE status='active'")).rows[0].n,2);
  const allocations=(await db.query('SELECT * FROM finance_allocations WHERE flow_id=$1 ORDER BY amount_minor',[flow.id])).rows;const first=allocations[0];
  let refund=await call(ops,'refund.request',{payment_id:first.payment_id,amount_minor:100000,reason:'演练部分服务退款'});refund=await call(finance,'refund.approve',{refund_id:refund.id,expected_revision:refund.revision});
  await assert.rejects(call(finance,'finance.allocation.reverse',{allocation_id:first.id,expected_revision:first.revision,reason:'改挂'}),/未结束退款/);
  await call(finance,'refund.complete',{refund_id:refund.id,expected_revision:refund.revision,evidence_ref:'演练：实际退回一千元'});
  assert.equal((await db.query('SELECT status FROM report_entitlements WHERE purchase_id=$1',[order1])).rows[0].status,'revoked');
  flow=(await call(finance,'finance.allocation.reverse',{allocation_id:first.id,expected_revision:first.revision,reason:'原归属选错，退回部分仍保留资金事实'})).flow;assert.equal(Number(flow.available_minor),1400000);assert.equal(Number(flow.refunded_minor),100000);
  flow=(await call(finance,'finance.allocation.save',{flow_id:flow.id,expected_revision:flow.revision,approve:true,allocations:[{project_id:project2,purpose:'report_purchase',related_id:order3,amount_minor:1200000,relationship:'third_party'}]})).flow;assert.equal(Number(flow.available_minor),200000);assert.equal(Number((await db.query("SELECT SUM(amount_minor) AS n FROM payments WHERE status='succeeded'")).rows[0].n),2700000);
  let unused=await call(ops,'finance.flow_refund.request',{flow_id:flow.id,expected_revision:flow.revision,amount_minor:200000,reason:'余款退回'});unused=await call(finance,'finance.flow_refund.approve',{refund_id:unused.id,expected_revision:unused.revision});await call(finance,'finance.flow_refund.complete',{refund_id:unused.id,expected_revision:unused.revision,evidence_ref:'演练：退回未分配余款'});
  const raw=(await db.query('SELECT * FROM finance_flow_balances WHERE id=$1',[flow.id])).rows[0];assert.equal(Number(raw.available_minor),0);assert.equal(Number(raw.allocated_minor)+Number(raw.refunded_minor),3000000);
  assert.deepEqual(await readFinanceLedger(db,client),{});const view=await readFinanceLedger(db,finance);assert.equal(view.finance_flows.length,1);assert.equal(view.finance_ledger_summary[0].received_minor,3000000);
  const otherOps={...ops,id:randomUUID()};await db.query("INSERT INTO users(id,name,role,org_id,is_demo,phone_lookup_hash) VALUES($1,'其他运营','ops',$2,true,$3)",[otherOps.id,ops.org_id,randomUUID()]);assert.equal((await readFinanceLedger(db,otherOps)).finance_flows.length,0);
  // An original order payment is mirrored once, and dates remain unknown until supplied evidence resolves them.
  const legacy=await call(ops,'payment.record',{project_id:DEMO.project,direction:'receivable',purpose:'report_purchase',related_id:order1,amount_minor:1200000,evidence_ref:'演练：旧流程录入',provider_ref:'OLD-REF-001'});assert.ok(legacy.ledger_flow_id);assert.equal((await db.query('SELECT booked_at FROM finance_flows WHERE id=$1',[legacy.ledger_flow_id])).rows[0].booked_at,null);
  await call(finance,'payment.verify',{payment_id:legacy.id,expected_revision:legacy.revision,verification_note:'独立核对旧入口'});assert.equal((await db.query('SELECT status FROM finance_flows WHERE id=$1',[legacy.ledger_flow_id])).rows[0].status,'verified');
  await assert.rejects(call(ops,'finance.flow.create',{account_id:account.id,direction:'receivable',amount_minor:1200000,external_ref:'OLD-REF-001',evidence_ref:'演练：不得二次记录',possible_duplicate_ack:true}),/关联旧流水/);
  const oldBatch=await call(ops,'finance.import.preview',{account_id:account.id,text:'流水号\t金额\t日期\nOLD-REF-001\t12000.00\t2026-01-01',delimiter:'tsv',mapping:{external_ref:'流水号',amount:'金额',booked_at:'日期'},amount_unit:'major',evidence_ref:'演练：历史对账资料'});
  await assert.rejects(call(ops,'finance.import.commit',{import_id:oldBatch.id,expected_revision:oldBatch.revision,selections:[{row_number:2,decision:'link',existing_flow_id:legacy.ledger_flow_id}]}),/须由财务/);await call(finance,'finance.import.commit',{import_id:oldBatch.id,expected_revision:oldBatch.revision,selections:[{row_number:2,decision:'link',existing_flow_id:legacy.ledger_flow_id}]});assert.equal((await db.query('SELECT COUNT(*) AS n FROM finance_flows')).rows[0].n,2);assert.ok((await db.query('SELECT booked_at FROM finance_flows WHERE id=$1',[legacy.ledger_flow_id])).rows[0].booked_at);
  const clientEvidence=randomUUID();await db.query("INSERT INTO media_assets(id,owner_id,org_id,project_id,scan_status,rights_confirmed,purpose,original_name,storage_key,mime_type,byte_size,source_hash,upload_completed,malware_scan_status) VALUES($1,$2,$3,$4,'ready',true,'finance','客户回单.pdf',$5,'application/pdf',20,'synthetic-source',true,'clean')",[clientEvidence,client.id,client.org_id,DEMO.project,'ledger-test/'+clientEvidence]);await ledgerEvidence(db,finance,clientEvidence);await assert.rejects(ledgerEvidence(db,ops,clientEvidence),/不可访问/);
 }finally{await db.close();await rm(dir,{recursive:true,force:true});}
});

test('CSV and Excel paste preview, saved mapping, honest historical dates, due schedules and safe export',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'sf-finance-import-'));process.env.DATA_DIR=dir;process.env.APP_MODE='demo';delete process.env.MIGRATIONS_MODE;const db=await createDatabase({memory:true});
 try{
  await seedDemo(db);const rows=(await db.query('SELECT id,name,role,org_id,permissions,is_demo FROM users')).rows;const ops=rows.find(r=>r.role==='ops') as Actor,finance=rows.find(r=>r.role==='finance') as Actor,client=rows.find(r=>r.role==='client') as Actor;const call=(actor:Actor,action:string,payload:Record<string,any>)=>db.transaction(tx=>handleFinanceLedger(action,payload,{db:tx,actor,now:new Date().toISOString()}));
  const account=await call(ops,'finance.account.create',{name:'导入测试账户'}),mapping={external_ref:'流水号',counterparty_name:'对方',amount:'金额',booked_at:'到账日期'};
  await call(ops,'finance.mapping.save',{name:'银行导出',delimiter:'tsv',mapping,amount_unit:'major'});
  let batch=await call(ops,'finance.import.preview',{account_id:account.id,text:'流水号\t对方\t金额\t到账日期\nREF001\t=不执行公式\t300.50\t2026-01-02\nREF002\t未知日期客户\t200.00\t\nREF003\t错误日期\t10.00\t02/03/26',delimiter:'tsv',mapping,amount_unit:'major',evidence_ref:'演练：银行流水汇总'});assert.equal(batch.rows[0].amount_minor,30050);assert.equal(batch.rows[1].booked_at,null);assert.ok(batch.rows[2].errors.length);
  batch=await call(ops,'finance.import.commit',{import_id:batch.id,expected_revision:batch.revision,selections:[{row_number:2,decision:'create'},{row_number:3,decision:'create'},{row_number:4,decision:'skip'}]});assert.equal(batch.results.filter((r:any)=>r.status==='created').length,2);
  const again=await call(ops,'finance.import.commit',{import_id:batch.id,expected_revision:1,selections:[{row_number:2,decision:'create'}]});assert.equal(again.results.length,3);assert.equal((await db.query('SELECT COUNT(*) AS n FROM finance_flows')).rows[0].n,2);
  const csv=parseLedgerDelimited('序号,对方,金额\r\n1,"含,逗号",12.30','csv');assert.equal(csv.rows[0][1],'含,逗号');assert.throws(()=>ledgerImportedDate('2026-02-30'));assert.throws(()=>ledgerImportedDate('45678'));
  const exported=await call(finance,'finance.ledger.export',{kind:'flows'});assert.equal(exported.row_count,2);assert.match(exported.csv,/'=不执行公式/);assert.match(exported.csv,/实际到账时间（未知留空）/);
  const id=randomUUID();await db.query("INSERT INTO report_templates(id,title,tier,report_types,price_minor,layout) VALUES('schedule-test','模板','paid',ARRAY['proposal'],30050,'standard')");await db.query("INSERT INTO report_purchases(id,project_id,buyer_user_id,buyer_org_id,template_id,total_minor) VALUES($1,$2,$3,$4,'schedule-test',30050)",[id,DEMO.project,client.id,client.org_id]);
  await assert.rejects(call(ops,'finance.schedule.save',{project_id:DEMO.project,purpose:'report_purchase',related_id:id,expected_revision:0,items:[{label:'超额',amount_minor:40000}]}),/分期总额/);
  await call(ops,'finance.schedule.save',{project_id:DEMO.project,purpose:'report_purchase',related_id:id,expected_revision:0,items:[{label:'首期',amount_minor:10000,due_at:'2020-01-01'},{label:'尾期',amount_minor:20050}]});const view=await readFinanceLedger(db,finance);assert.equal(view.finance_schedules.find((s:any)=>s.label==='首期').due_status,'overdue');assert.equal(view.finance_schedules.find((s:any)=>s.label==='尾期').due_status,'unknown_date');
 }finally{await db.close();await rm(dir,{recursive:true,force:true});}
});
