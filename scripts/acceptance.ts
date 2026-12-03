import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir,writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const base=process.env.ACCEPTANCE_URL||'http://127.0.0.1:3000';
const allowed=new URL(base);if(!['127.0.0.1','localhost'].includes(allowed.hostname))throw new Error('验收脚本仅用于本机隔离演示。');
const cookies=new Map<string,string>();let operations=0;
async function request(role:string,path:string,payload?:unknown){
  const response=await fetch(base+'/api/v1/'+path,{method:payload===undefined?'GET':'POST',headers:{Origin:base,'Content-Type':'application/json',...(cookies.has(role)?{Cookie:cookies.get(role)!}:{}),'Idempotency-Key':randomUUID()},...(payload===undefined?{}:{body:JSON.stringify(payload)}),signal:AbortSignal.timeout(30000)});
  const cookie=response.headers.get('set-cookie');if(cookie)cookies.set(role,cookie.split(';')[0]);
  const result=await response.json();if(!response.ok)throw new Error(`${path} ${JSON.stringify(result.error)}`);return result.data;
}
async function command(role:string,action:string,payload:Record<string,unknown>){operations++;return request(role,'commands',{action,payload});}
const health=await request('public','health');assert.equal(health.mode,'demo','禁止在正式环境运行合成验收');
for(const [role,n] of [['ops',1],['client',2],['supplier',3],['finance',5],['backup',7]] as const)await request(role,'auth/demo',{user_id:`10000000-0000-4000-8000-${String(n).padStart(12,'0')}`});
const clientOrg='20000000-0000-4000-8000-000000000002',supplierOrg='20000000-0000-4000-8000-000000000003',supplierUser='10000000-0000-4000-8000-000000000003';
const created=await command('client','project.create',{contact:{phone:'19910009002'},name:'验收演练 · 企业活动完整流程',business_line:'corporate_event',scenario:'团队共创',target_headcount:31,start_date:'2099-12-21',end_date:'2099-12-21',budget_minor:2000000,requirements:{city:'北京',goals:'核对版本确认、凭据与实际交付的完整链路'},consent_service:true});
const projectId=created.id;
await command('client','project.confirm',{id:projectId,expected_revision:created.revision});
await command('ops','project.member.add',{project_id:projectId,user_id:supplierUser,role:'supplier'});
await command('ops','project.transition',{id:projectId,to_stage:'planning',reason:'演练：需求已由客户确认'});
let plan=await command('client','plan.save',{project_id:projectId,title:'团队共创执行方案',items:[{id:randomUUID(),name:'山间会客厅',resource_id:'50000000-0000-4000-8000-000000000001',sku_id:'53000000-0000-4000-8000-000000000001',day:1,start_time:'09:00',duration_minutes:480,quantity:'1',unit:'场',unit_price_minor:480000}]});
plan=await command('client','plan.release',{id:plan.id,expected_revision:plan.revision});
await command('ops','project.transition',{id:projectId,to_stage:'pricing',reason:'演练：方案版本已发布'});
let quote=await command('ops','quote.create',{project_id:projectId,quote_type:'customer_sales',recipient_org_id:clientOrg,plan_revision_id:plan.id,title:'活动服务销售报价',valid_until:'2099-12-20T23:00:00Z',lines:[{label:'会议与团队活动服务',quantity:'1',unit:'场',unit_price_minor:480000,tax_mode:'included',tax_minor:0}]});
quote=await command('ops','quote.send',{quote_id:quote.id,expected_revision:quote.revision});
quote=await command('client','quote.accept',{quote_id:quote.id,quote_revision_id:quote.quote_revision_id||quote.current_revision_id,expected_revision:quote.revision});
await command('ops','project.transition',{id:projectId,to_stage:'contracting',reason:'演练：客户已接受指定报价'});
let contract=await command('ops','contract.create',{project_id:projectId,title:'企业活动服务合同',quote_revision_id:quote.quote_revision_id||quote.current_revision_id});
contract=await command('ops','contract.review',{contract_id:contract.id,expected_revision:contract.revision});
contract=await command('client','contract.evidence',{contract_id:contract.id,expected_revision:contract.revision,side:'customer',evidence_ref:'演练：客户签署记录，不代表真实合同'});
contract=await command('ops','contract.evidence',{contract_id:contract.id,expected_revision:contract.revision,side:'provider',evidence_ref:'演练：经营方签署记录，不代表真实合同'});
contract=await command('ops','contract.activate',{contract_id:contract.id,expected_revision:contract.revision,conditions_met:true});
await command('ops','project.transition',{id:projectId,to_stage:'preparing',reason:'演练：双方签署证据齐备'});
let inquiry=await command('ops','supplier_request.create',{project_id:projectId,supplier_org_id:supplierOrg,title:'场地询价',scope:'一天场地与基础服务',quantity:'1',unit:'场'});
inquiry=await command('supplier','supplier_request.respond',{request_id:inquiry.id,expected_revision:inquiry.revision,response:'quoted',note:'演练：供应方报价，仍需另行确认档期',quoted_minor:380000,valid_until:'2099-12-20T23:00:00Z'});
let purchase=await command('ops','purchase.create',{project_id:projectId,request_id:inquiry.id,title:'场地服务采购',quantity:'1',unit:'场',total_minor:380000,acceptance_criteria:'完成场地布置、现场服务与撤场核验'});
purchase=await command('ops','purchase.approve',{purchase_order_id:purchase.id,expected_revision:purchase.revision});
purchase=await command('ops','purchase.send',{purchase_order_id:purchase.id,expected_revision:purchase.revision});
purchase=await command('supplier','purchase.accept',{purchase_order_id:purchase.id,expected_revision:purchase.revision});
let reservation=await command('ops','reservation.create',{project_id:projectId,purchase_order_id:purchase.id,sku_id:'53000000-0000-4000-8000-000000000001',start_at:'2099-12-21T01:00:00Z',end_at:'2099-12-21T09:00:00Z',quantity:'1'});
reservation=await command('supplier','reservation.confirm',{reservation_id:reservation.id,expected_revision:reservation.revision,confirmation_ref:'演练：供应商人工确认，不代表真实预订'});
for(const [org,role] of [[clientOrg,'client'],[supplierOrg,'supplier']]){const release=await command('ops','release.publish',{project_id:projectId,plan_revision_id:plan.id,recipient_org_id:org,title:'执行版本确认',message:'演练：请核对本方执行事项',required_ack:true});await command(role,'release.ack',{release_id:release.id,expected_revision:release.revision,decision:'agree'});}
let readyState=await request('ops',`workspace?project_id=${projectId}`);
await command('ops','plan.activate',{id:plan.id,expected_revision:plan.revision,expected_project_revision:readyState.projects.find((p:any)=>p.id===projectId).revision});
let handover=await command('ops','execution.handover.save',{project_id:projectId,expected_revision:0,backup_id:'10000000-0000-4000-8000-000000000007',starts_at:'2099-12-21T01:00:00Z',ends_at:'2099-12-21T12:00:00Z',service_note:'演练：主岗与备岗分别接受现场交接清单及服务时段。'});
await command('ops','execution.handover.accept',{project_id:projectId,expected_revision:handover.revision});
await command('backup','execution.handover.accept',{project_id:projectId,expected_revision:handover.revision+1});
await command('ops','project.transition',{id:projectId,to_stage:'delivering',reason:'演练：报价、版本和资源确认已分别核对'});
let task=await command('ops','task.create',{project_id:projectId,title:'完成场地交付',assigned_org_id:supplierOrg,acceptance_criteria:'现场布置与物料清点完成'});
task=await command('supplier','task.start',{task_id:task.id,expected_revision:task.revision});
task=await command('supplier','task.deliver',{task_id:task.id,expected_revision:task.revision,title:'交付凭据',evidence_ref:'演练：现场交接记录'});
let state=await request('ops',`workspace?project_id=${projectId}`);task=state.tasks.find((t:any)=>t.id===task.id)||state.tasks[0];
await command('ops','task.accept',{task_id:task.id,expected_revision:task.revision,review_note:'演练：已核对现场服务与交付清单'});
purchase=await command('ops','purchase.complete',{purchase_order_id:purchase.id,expected_revision:purchase.revision,evidence_ref:'演练：采购服务已验收'});
state=await request('ops',`workspace?project_id=${projectId}`);
let payment=await command('ops','payment.record',{project_id:projectId,direction:'receivable',purpose:'sales_order',related_id:state.sales_orders[0].id,amount_minor:480000,evidence_ref:'演练：收款凭据，仅模拟核验流程',provider_ref:'acceptance-'+randomUUID()});
payment=await command('finance','payment.verify',{payment_id:payment.id,expected_revision:payment.revision,verification_note:'演练：独立财务核对原始凭据与订单金额'});
assert.equal(payment.status,'succeeded');
await command('ops','project.transition',{id:projectId,to_stage:'reviewing',reason:'演练：执行成果已经验收'});
await command('ops','project.transition',{id:projectId,to_stage:'closed',reason:'演练：复盘事项与售后入口已交接'});
const report=await command('client','report.create',{project_id:projectId,report_type:'closeout_internal',template_id:'standard',tier:'free',audience:'customer'});
const final=await request('client',`workspace?project_id=${projectId}`);
assert.equal(final.projects.find((p:any)=>p.id===projectId).stage,'closed');assert.equal(final.internal_costs.length,0);
const foreign=await request('supplier',`workspace?project_id=${projectId}`);assert.equal(foreign.quotes.filter((q:any)=>q.quote_type==='customer_sales').length,0);
let generated:any;
for(let i=0;i<20;i++){generated=(await request('client',`workspace?project_id=${projectId}`)).reports.find((r:any)=>r.id===report.id);if(generated?.job_state==='draft_ready')break;if(generated?.job_state==='failed')throw new Error(generated.last_error);await new Promise(r=>setTimeout(r,1000));}
assert.equal(generated?.job_state,'draft_ready');
await command('client','report.approve',{id:report.id,expected_revision:generated.revision});
const exported=await command('client','report.export',{id:report.id,format:'pdf'});
let pdf:Buffer|undefined;
for(let i=0;i<30;i++){const download=await fetch(base+'/api/v1/report-exports/'+exported.id,{headers:{Cookie:cookies.get('client')!}});if(download.status===200&&download.headers.get('content-type')==='application/pdf'){pdf=Buffer.from(await download.arrayBuffer());break;}if(download.status!==202)throw new Error(await download.text());await new Promise(r=>setTimeout(r,1000));}
assert.ok(pdf?.subarray(0,4).toString()==='%PDF');await writeFile(resolve('artifacts/sample-report-completion.pdf'),pdf!);
const evidence={at:new Date().toISOString(),mode:'demo',project_id:projectId,plan_id:plan.id,report_id:report.id,stage:'closed',operations,checks:['需求与八阶段','不可变方案与客户报价','合同双方凭据','供应商采购与人工预订','双方发布认可后切换执行版','交付与独立验收','登记与财务核验分离','客户与供应商字段隔离','管家与备岗独立接受','当前构建PDF实际生成下载'],limits:['本地合成资料','无真实转账、签署或资源预订']};
await mkdir(resolve('artifacts'),{recursive:true});await writeFile(resolve('artifacts/http-acceptance.json'),JSON.stringify(evidence,null,2));console.log(JSON.stringify(evidence,null,2));
