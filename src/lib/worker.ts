import { existsSync } from 'node:fs';
import { randomUUID,createHmac } from 'node:crypto';
import { type Database,DomainError } from './contracts';
import { userProjection,availableContexts } from './auth';
import { projectAccess } from './access';
import { renderSections,reportAccess,displayReportText } from './reports';
import { putFile,deleteFile } from './storage';
import { appSecret } from './config';
import { refineReport } from './ai';
import { maintainResources } from './resources';
import { expireUploadIntents } from './upload-protocol';
import { maintainParticipation } from './participation';
import { processSupplierRecognition } from './resources-recognition';
import { processNotifications } from './notifications';
import { processPaymentProvider } from './commerce-provider';
import {processAssetScans} from './asset-scanning';
export const workerToken=()=>process.env.WORKER_TOKEN||createHmac('sha256',appSecret()).update('local-worker').digest('hex');
async function authorizedJobActor(db:Database,user:any,context:any){const original=userProjection(user);if(!context)return original;const contexts=await availableContexts(db,original);if(!contexts.some(c=>c.role===context.role&&c.org_id===context.org_id))throw new DomainError(403,'REVOKED','任务发起时的工作身份已经失效。');return {...original,role:context.role,org_id:context.org_id,permissions:context.role===user.role?original.permissions:[]};}
async function currentJobActor(db:Database,id:string,context:any){const user=(await db.query("SELECT * FROM users WHERE id=$1 AND status='active'",[id])).rows[0];if(!user)throw new DomainError(403,'REVOKED','任务发起者已失去访问权限。');return authorizedJobActor(db,user,context);}
const escape=(value:unknown)=>String(value??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
export function reportHtml(report:any,template:any){
  const layout=template.layout;
  const classes=['standard','executive','comparison','operations','analysis','editorial','journey'];
  const cls=classes.includes(layout)?layout:'standard';
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(report.title)}</title><style>
  @page{size:A4;margin:18mm}*{box-sizing:border-box}body{margin:0;font:16px/1.8 "Microsoft YaHei","Noto Sans SC",sans-serif;color:#202b2b;background:white}main{max-width:860px;margin:auto;padding:32px}h1{font-size:30px;line-height:1.45;font-weight:600;margin:0 0 24px}h2{font-size:20px;line-height:1.5;margin:28px 0 12px;font-weight:600}p{white-space:pre-wrap;margin:0 0 14px;overflow-wrap:anywhere}header{padding-bottom:24px;border-bottom:1px solid #ced8d5}small{color:#52615c;font-size:13px}section{break-inside:avoid;padding:0 0 10px}.executive h1{font-size:34px}.executive section{border-bottom:1px solid #d7dfdb}.comparison section:nth-of-type(even){background:#f4f7f5;padding:20px}.operations h2{border-bottom:1px solid #b8c8c3;padding-bottom:8px}.analysis section{padding:16px 0}.editorial h1,.journey h1{font-family:"Noto Serif SC",SimSun,serif;font-size:38px}.editorial header{padding:32px 0}.journey section{border-top:1px solid #d7dfdb;padding-top:18px}@media print{body{font-size:14px;line-height:1.65}main{padding:0}h1{font-size:26px;margin-bottom:16px}h2{font-size:17px;margin:20px 0 9px}header{padding-bottom:16px}section{padding-bottom:5px}p{margin-bottom:10px}small{font-size:11px}h1,h2{break-after:avoid}footer{margin-top:14px;break-inside:avoid}}
  </style></head><body><main class="${cls}"><header><p>晟帆国旅 · ${escape(template.title)}</p><h1>${escape(report.title)}</h1><small>报告版本 ${report.revision} · 来源快照 ${escape(new Date(report.source_snapshot_at).toISOString())}${report.source_bundle?.is_demo?' · 演示资料':''}</small></header>${report.sections.map((s:any)=>`<section><h2>${escape(s.heading)}</h2><p>${escape(displayReportText(s.body))}</p></section>`).join('')}<footer><small>接收用途 ${escape(({customer:'客户沟通',internal:'内部执行',participant:'活动参与者',public:'公开宣传'} as Record<string,string>)[report.audience]||'授权阅读')} · 本文件依据指定版本生成，公开传播须另行取得授权。</small></footer></main></body></html>`;
}
async function pdfBytes(html:string){
  const {chromium}=await import('playwright');
  const candidates=[process.env.PDF_BROWSER_PATH,'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','C:/Program Files/Google/Chrome/Application/chrome.exe','/usr/bin/chromium','/usr/bin/chromium-browser'].filter(Boolean) as string[];
  const executablePath=candidates.find(existsSync);
  const browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{})});
  try{const page=await browser.newPage();await page.setContent(html,{waitUntil:'load'});await page.emulateMedia({media:'print'});return await page.pdf({format:'A4',printBackground:true,preferCSSPageSize:true});}finally{await browser.close();}
}
let activeJobs:Promise<{completed:number;failed:number}>|undefined;
export function runPendingJobs(db:Database,limit=3){
  if(activeJobs)return activeJobs;
  activeJobs=runJobBatch(db,limit).finally(()=>{activeJobs=undefined});return activeJobs;
}
async function runJobBatch(db:Database,limit=3){
  let completed=0,failed=0;
  await maintainResources(db,10);
  await db.transaction(tx=>maintainParticipation(tx));
  await expireUploadIntents(db);
  await processAssetScans(db,1);
  await processSupplierRecognition(db,1);
  await processNotifications(db,2);
  await processPaymentProvider(db,1);
  await db.query("DELETE FROM operational_events WHERE created_at<now()-interval '30 days'");
  await db.query('DELETE FROM sessions WHERE expires_at<now()');
  await db.query("DELETE FROM phone_challenges WHERE expires_at<now()-interval '1 day'");
  await db.query("UPDATE reports SET job_state='queued',last_error='任务中断后重新排队。' WHERE job_state='running' AND job_started_at<now()-interval '5 minutes'");
  await db.query("UPDATE report_exports SET status='queued',error='导出中断后重新排队。' WHERE status='running' AND job_started_at<now()-interval '5 minutes'");
  for(let i=0;i<limit;i++){
    const job=await db.transaction(async tx=>{const row=(await tx.query("SELECT * FROM reports WHERE job_state='queued' ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED")).rows[0];if(row)await tx.query("UPDATE reports SET job_state='running',job_started_at=now(),job_attempts=job_attempts+1 WHERE id=$1",[row.id]);return row;});
    if(!job)break;
    try{const user=(await db.query("SELECT * FROM users WHERE id=$1 AND status='active'",[job.created_by])).rows[0];if(!user)throw new DomainError(403,'REVOKED','发起者已失去访问权限。');const jobActor=await authorizedJobActor(db,user,job.created_context);await reportAccess(db,jobActor,job.id);const result=await refineReport(job.source_bundle,renderSections(job.source_bundle,job.report_type));await reportAccess(db,await currentJobActor(db,job.created_by,job.created_context),job.id);await db.query("UPDATE reports SET sections=$2,job_state='draft_ready',last_error=$3,generation_mode=$4,revision=revision+1 WHERE id=$1 AND job_state='running'",[job.id,JSON.stringify(result.sections),result.warning,result.mode]);completed++;}
    catch(error){await db.query("UPDATE reports SET job_state='failed',last_error=$2 WHERE id=$1",[job.id,error instanceof DomainError?error.message:'报告生成未完成，请重试或联系服务人员。']);failed++;}
  }
  const exportJob=await db.transaction(async tx=>{const row=(await tx.query("SELECT * FROM report_exports WHERE status='queued' ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED")).rows[0];if(row)await tx.query("UPDATE report_exports SET status='running',job_started_at=now() WHERE id=$1",[row.id]);return row;});
  if(exportJob){let pendingKey:string|undefined;try{const user=(await db.query("SELECT * FROM users WHERE id=$1 AND status='active'",[exportJob.requested_by])).rows[0];if(!user)throw new DomainError(403,'REVOKED','用户已失去访问权限。');const exportActor=await authorizedJobActor(db,user,exportJob.requested_context);const report=await reportAccess(db,exportActor,exportJob.report_id);const template=report.template_snapshot||(await db.query('SELECT * FROM report_templates WHERE id=$1',[report.template_id])).rows[0];const html=reportHtml(report,template);const bytes=exportJob.format==='pdf'?await pdfBytes(html):Buffer.from(html,'utf8');const key=`reports/${randomUUID()}.${exportJob.format}`;pendingKey=key;await putFile(key,bytes,exportJob.format==='pdf'?'application/pdf':'text/html');await reportAccess(db,await currentJobActor(db,exportJob.requested_by,exportJob.requested_context),report.id);await db.query("UPDATE report_exports SET status='ready',storage_key=$2 WHERE id=$1",[exportJob.id,key]);pendingKey=undefined;completed++;}
    catch(error){if(pendingKey)await deleteFile(pendingKey).catch(()=>{});await db.query("UPDATE report_exports SET status='failed',error=$2 WHERE id=$1",[exportJob.id,error instanceof DomainError?error.message:'导出失败，请检查浏览器渲染配置后重试。']);failed++;}}
  return {completed,failed};
}
