import {ensureListContext,listQuery,listSourceIds} from './paging';
import { randomUUID,createHash } from 'node:crypto';
import {createRequire} from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access,mkdir,writeFile } from 'node:fs/promises';
import { resolve,join } from 'node:path';
import sharp from 'sharp';
import { z } from 'zod';
import { assetAccess,assertAssetAvailable,audit } from './access';
import { dataDir } from './config';
import {supplierPdfCapability,renderSupplierPdf,SUPPLIER_PDF_LIMITS} from './resources-pdf';
import {assertAssetScanReady} from './asset-scanning';
import {withPrivateMaterial} from './private-materials';
import { getFile } from './storage';
import { assertSupplierPermission,supplierMemberships } from './resources-access';
import { Actor,CommandContext,Database,DomainError,expectedRevision,invariant,Payload,Sql } from './contracts';

const execute=promisify(execFile),uuid=z.string().uuid();
const allowedFields=['legal_name','registration_identifier','registered_region'] as const;
const fieldLabels={legal_name:'主体名称',registration_identifier:'主体登记编号',registered_region:'登记地区或住所'};
const imageTypes=['image/jpeg','image/png','image/webp'];
type RecognitionCapability={mode:string;available:boolean;reason:string;pdf?:Awaited<ReturnType<typeof supplierPdfCapability>>};
let cachedCapability:{key:string;until:number;value:RecognitionCapability}|undefined;

function localLanguages(){const raw=process.env.OCR_LANGUAGES||'chi_sim+eng';invariant(/^[a-z0-9_]+(?:\+[a-z0-9_]+)*$/i.test(raw),'本地识别语言配置无效。');return raw.split('+');}
export async function supplierRecognitionCapability():Promise<RecognitionCapability> {
 const mode=process.env.OCR_MODE||'wasm',key=[mode,process.env.OCR_BINARY,process.env.OCR_LANG_PATH,process.env.OCR_LANGUAGES,process.env.PDFINFO_BINARY,process.env.PDFTOPPM_BINARY].join('|');if(cachedCapability?.key===key&&cachedCapability.until>Date.now())return cachedCapability.value;
 let value:RecognitionCapability={mode,available:false,reason:'本地材料识别未启用，可继续手工填写主体资料。'};
 try {
  const languages=localLanguages();
  if(mode==='wasm'){
   const langPath=process.env.OCR_LANG_PATH||resolve('assets/ocr');invariant(!/^https?:/i.test(langPath),'识别语言包必须位于本机目录。');
   await Promise.all(languages.map(language=>access(join(resolve(/* turbopackIgnore: true */ langPath),`${language}.traineddata.gz`))));
   await import('tesseract.js');value={mode,available:true,reason:'由本机识别引擎处理，建议字段需要逐项确认。'};
  } else if(mode==='tesseract') {
   await execute(process.env.OCR_BINARY||'tesseract',['--version'],{timeout:2500,windowsHide:true,maxBuffer:262144});
   const listing=await execute(process.env.OCR_BINARY||'tesseract',['--list-langs'],{timeout:2500,windowsHide:true,maxBuffer:262144});const installed=listing.stdout.split(/\r?\n/).map(line=>line.trim());invariant(languages.every(language=>installed.includes(language)),'本地识别语言包尚未安装。');value={mode,available:true,reason:'由本机识别引擎处理，建议字段需要逐项确认。'};
  }
 }catch{value={mode,available:false,reason:'本地识别引擎或语言包暂不可用。原件已保存，可手填或配置后重试。'};}
 value.pdf=await supplierPdfCapability();cachedCapability={key,until:Date.now()+60000,value};return value;
}

/** Candidates are literal OCR suggestions. They never confirm identity or legal validity. */
export function supplierRecognitionCandidates(text:string,confidence:number|null=null) {
 const lines=text.replace(/\r/g,'').split('\n').map(line=>line.trim().replace(/([\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])/g,'$1')).filter(Boolean).slice(0,300);
 const candidates:Payload[]=[];
 const add=(field:typeof allowedFields[number],value:string,sourceLine:string)=>{value=value.trim().replace(/^[:：\s]+/,'').trim();if(!value||value.length>(field==='registration_identifier'?100:200)||candidates.some(c=>c.field===field))return;candidates.push({field,label:fieldLabels[field],value,source_excerpt:sourceLine.slice(0,240),confirmation_state:'unconfirmed',confidence:confidence===null?null:Math.max(0,Math.min(100,confidence))});};
 for(let index=0;index<lines.length;index++) {
  const line=lines[index],next=lines[index+1]||'';
  const company=line.match(/^(?:企业名称|公司名称|名称|Company\s+Name)\s*[:：]?\s*(.*)$/i);if(company)add('legal_name',company[1]||next,line+(company[1]?'':' '+next));
  const identifier=line.match(/(?:统一社会信用代码|注册号|登记编号|Registration\s*(?:Number|No\.?))\s*[:：]?\s*([A-Z0-9\s-]*)/i);if(identifier){const value=(identifier[1]||next).replace(/\s/g,'').toUpperCase();if(/^[A-Z0-9-]{8,30}$/.test(value))add('registration_identifier',value,line+(identifier[1]?'':' '+next));}
  const address=line.match(/^(?:住所|注册地址|登记地址|经营场所|Registered\s+Address)\s*[:：]?\s*(.*)$/i);if(address)add('registered_region',address[1]||next,line+(address[1]?'':' '+next));
 }
 return candidates;
}

/** A supplier owner may inspect only materials explicitly attached to their organization. */
export async function canReadSupplierRecognitionAsset(db:Sql,actor:Actor,asset:Payload) {
 if(asset.purpose!=='identity'||asset.visibility!=='private'||asset.project_id||![...imageTypes,'application/pdf'].includes(asset.mime_type))return false;
 try{await assertAssetAvailable(db,asset);}catch(error){if(error instanceof DomainError)return false;throw error;}
 if(asset.scan_status!=='ready'||!asset.rights_confirmed)return false;
 if(actor.role==='ops'&&actor.permissions.includes('asset.sensitive.review'))return !!(await db.query('SELECT 1 FROM supplier_recognition_jobs WHERE asset_id=$1',[asset.id])).rows.length;
 return !!(await db.query("SELECT 1 FROM supplier_recognition_jobs j JOIN supplier_members m ON m.supplier_id=j.supplier_id AND m.user_id=$2 AND m.status='active' AND m.role='owner' WHERE j.asset_id=$1",[asset.id,actor.id])).rows.length;
}
async function recognitionSource(db:Sql,actor:Actor,assetId:string) {
 const asset=await assetAccess(db,actor,assetId);invariant(asset.purpose==='identity'&&asset.visibility==='private'&&!asset.project_id&&[...imageTypes,'application/pdf'].includes(asset.mime_type)&&asset.scan_status==='ready'&&asset.rights_confirmed,'请选择已完成检查和人工复核的私密登记或资格材料（图片或 PDF）。银行、健康及项目材料不能用于本流程。');await assertAssetScanReady(db,asset);if(asset.mime_type==='application/pdf')invariant(Number(asset.original_byte_size??asset.byte_size)<=SUPPLIER_PDF_LIMITS.max_bytes,'PDF 识别只接受 10 MB 以内的材料。');return asset;
}
function safeRecognition(job:Payload,canConfirm:boolean){return {id:job.id,supplier_id:job.supplier_id,asset_id:job.asset_id,document_type:job.document_type,status:job.status,engine:job.engine,candidates:job.candidates,confirmations:job.confirmations,confirmed_at:job.confirmed_at,applied_application_revision:job.applied_application_revision,last_error:job.last_error,attempts:job.attempts,revision:job.revision,created_at:job.created_at,updated_at:job.updated_at,can_confirm:canConfirm};}

export async function handleSupplierRecognition(action:string,payload:Payload,ctx:CommandContext,dispatch:(action:string,payload:Payload,ctx:CommandContext)=>Promise<any>):Promise<any|undefined> {
 const {db,actor}=ctx;
 if(action==='supplier.recognition.status'){const p=z.object({id:uuid}).strict().parse(payload),job=(await db.query('SELECT * FROM supplier_recognition_jobs WHERE id=$1',[p.id])).rows[0];invariant(job,'识别记录不存在。','NOT_FOUND',404);const membership=await assertSupplierPermission(db,actor,job.supplier_id,'catalog');await recognitionSource(db,actor,job.asset_id);return safeRecognition(job,actor.role!=='ops'&&membership.capabilities.includes('manage'));}
 if(action==='supplier.recognition.request') {
  const p=z.object({supplier_id:uuid,asset_id:uuid,document_type:z.enum(['business_registration','service_qualification']).default('business_registration')}).strict().parse(payload);await assertSupplierPermission(db,actor,p.supplier_id,'catalog');
  const asset=await recognitionSource(db,actor,p.asset_id);invariant(asset.owner_id===actor.id||(asset.org_id===p.supplier_id&&actor.role==='supplier')||(actor.role==='ops'&&actor.permissions.includes('asset.sensitive.review')),'不能将无关主体的证件用于识别。','FORBIDDEN',403);
  const existing=(await db.query('SELECT * FROM supplier_recognition_jobs WHERE supplier_id=$1 AND asset_id=$2',[p.supplier_id,asset.id])).rows[0];if(existing)return safeRecognition(existing,false);
  const capability=await supplierRecognitionCapability(),available=capability.available&&(asset.mime_type!=='application/pdf'||capability.pdf?.available),reason=asset.mime_type==='application/pdf'&&!capability.pdf?.available?capability.pdf?.reason:capability.reason,id=randomUUID();const job=(await db.query('INSERT INTO supplier_recognition_jobs(id,supplier_id,asset_id,source_hash,document_type,status,engine,last_error,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *',[id,p.supplier_id,asset.id,asset.source_hash,p.document_type,available?'queued':'disabled',capability.mode,available?null:reason,actor.id])).rows[0];await audit(db,actor,action,id,{supplier_id:p.supplier_id,asset_id:asset.id,status:job.status});return safeRecognition(job,false);
 }
 if(action==='supplier.recognition.retry'||action==='supplier.recognition.cancel') {
  const p=z.object({id:uuid,expected_revision:z.number().int()}).strict().parse(payload),job=(await db.query('SELECT * FROM supplier_recognition_jobs WHERE id=$1 FOR UPDATE',[p.id])).rows[0];invariant(job,'识别记录不存在。','NOT_FOUND',404);await assertSupplierPermission(db,actor,job.supplier_id,'catalog');const source=await recognitionSource(db,actor,job.asset_id);expectedRevision(job.revision,p.expected_revision);invariant(!['applied','running'].includes(job.status),'已应用或正在识别的记录不能改动。');
  const capability=await supplierRecognitionCapability(),available=capability.available&&(source.mime_type!=='application/pdf'||capability.pdf?.available),reason=source.mime_type==='application/pdf'&&!capability.pdf?.available?capability.pdf?.reason:capability.reason,status=action.endsWith('cancel')?'cancelled':available?'queued':'disabled';const result=(await db.query('UPDATE supplier_recognition_jobs SET status=$2,engine=$3,candidates=\'[]\',last_error=$4,revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *',[job.id,status,capability.mode,status==='disabled'?reason:null])).rows[0];await audit(db,actor,action,job.id,{status});return safeRecognition(result,false);
 }
 if(action==='supplier.recognition.confirm') {
  const p=z.object({id:uuid,expected_revision:z.number().int(),expected_application_revision:z.number().int(),fields:z.array(z.object({field:z.enum(allowedFields),value:z.string().trim().min(1).max(200),confirmed:z.literal(true)}).strict()).min(1).max(3)}).strict().parse(payload);const job=(await db.query('SELECT * FROM supplier_recognition_jobs WHERE id=$1 FOR UPDATE',[p.id])).rows[0];invariant(job,'识别记录不存在。','NOT_FOUND',404);await assertSupplierPermission(db,actor,job.supplier_id,'manage');invariant(actor.role!=='ops','识别建议须由供应商负责人逐字段确认，运营不能代为确认。','FORBIDDEN',403);await recognitionSource(db,actor,job.asset_id);expectedRevision(job.revision,p.expected_revision);invariant(job.status==='needs_confirmation','当前识别记录没有待确认字段。');invariant(new Set(p.fields.map(f=>f.field)).size===p.fields.length&&p.fields.every(f=>job.candidates.some((c:Payload)=>c.field===f.field)),'只能逐项核对本材料实际识别出的建议字段。');
  const values=Object.fromEntries(p.fields.map(f=>[f.field,f.value]));const application=await dispatch('supplier.application.save',{supplier_id:job.supplier_id,expected_revision:p.expected_application_revision,...values},ctx);const confirmations=p.fields.map(f=>({...f,suggested_value:job.candidates.find((c:Payload)=>c.field===f.field).value,source_asset_id:job.asset_id,source_hash:job.source_hash,source_page:job.candidates.find((c:Payload)=>c.field===f.field).source_page??null}));
  const result=(await db.query("UPDATE supplier_recognition_jobs SET status='applied',confirmations=$2,confirmed_by=$3,confirmed_at=now(),applied_application_revision=$4,revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *",[job.id,JSON.stringify(confirmations),actor.id,application.revision])).rows[0];await audit(db,actor,action,job.id,{supplier_id:job.supplier_id,fields:p.fields.map(f=>f.field),application_revision:application.revision});return {...safeRecognition(result,true),notice:'已将确认字段写入主体草稿；仍需核对整份资料并独立送审。'};
 }
 return undefined;
}

async function recognizeLocal(bytes:Buffer,mode:string,timeout=45000) {
 const deadline=Date.now()+timeout,image=await sharp(bytes,{limitInputPixels:60000000}).rotate().png().toBuffer();
 return withPrivateMaterial('ocr',async directory=>{
  const input=join(directory,'material.png');await writeFile(input,image,{mode:0o600,flag:'wx'});timeout=deadline-Date.now();invariant(timeout>0,'本机识别超时，请减小材料后重试。','OCR_TIMEOUT');
  if(mode==='tesseract'){const output=await execute(process.env.OCR_BINARY||'tesseract',[input,'stdout','-l',localLanguages().join('+'),'--psm','6'],{timeout,windowsHide:true,maxBuffer:1048576});return {text:output.stdout,confidence:null};}
  invariant(mode==='wasm','本地识别模式未启用。');const cachePath=join(dataDir(),'ocr');await mkdir(cachePath,{recursive:true});
  // A separate local process bounds both WASM initialization and recognition. A timeout kills
  // its worker threads before the private input directory is removed; no remote OCR is used.
  const script="const [input,langPath,cachePath,languages,entry]=process.argv.slice(1);const {createWorker}=require(entry);(async()=>{let worker;try{worker=await createWorker(languages.split('+'),1,{langPath,cachePath,gzip:true,logger:()=>{}});await worker.setParameters({user_defined_dpi:'300'});const result=await worker.recognize(input);process.stdout.write(JSON.stringify({text:result.data.text,confidence:result.data.confidence}));}finally{if(worker)await worker.terminate();}})().catch(()=>{process.stderr.write('LOCAL_OCR_FAILED');process.exitCode=1});";
  const entry=createRequire(import.meta.url).resolve('tesseract.js'),output=await execute(process.execPath,['--input-type=commonjs','-e',script,input,resolve(/* turbopackIgnore: true */ process.env.OCR_LANG_PATH||'assets/ocr'),cachePath,localLanguages().join('+'),entry],{timeout,windowsHide:true,maxBuffer:1048576});const result=JSON.parse(output.stdout);invariant(typeof result.text==='string'&&result.text.length<=500000,'本机识别返回内容无效。');return {text:result.text as string,confidence:Number.isFinite(result.confidence)?Number(result.confidence):null};
 });
}

export async function processSupplierRecognition(db:Database,limit=3) {
 const capability=await supplierRecognitionCapability();let processed=0;
 await db.query("UPDATE supplier_recognition_jobs SET status='failed',last_error='本地识别任务中断，请重试。',revision=revision+1,updated_at=now() WHERE status='running' AND started_at<now()-interval '5 minutes'");
 for(let index=0;index<Math.min(10,Math.max(1,limit));index++) {
  const job=await db.transaction(async tx=>{const row=(await tx.query("SELECT * FROM supplier_recognition_jobs WHERE status='queued' ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED")).rows[0];if(row)await tx.query("UPDATE supplier_recognition_jobs SET status='running',engine=$2,started_at=now(),attempts=attempts+1,revision=revision+1,updated_at=now() WHERE id=$1",[row.id,capability.mode]);return row;});if(!job)break;
  if(!capability.available){await db.query("UPDATE supplier_recognition_jobs SET status='disabled',last_error=$2,revision=revision+1,updated_at=now() WHERE id=$1",[job.id,capability.reason]);continue;}
  try {
   const actor=(await db.query("SELECT id,name,role,org_id,permissions,is_demo FROM users WHERE id=$1 AND status='active'",[job.created_by])).rows[0] as Actor|undefined;invariant(actor,'申请识别的账户已停用。');await assertSupplierPermission(db,actor,job.supplier_id,'catalog');const asset=await recognitionSource(db,actor,job.asset_id);invariant(asset.source_hash===job.source_hash,'材料版本发生变化，请重新上传识别。');
   const deadline=Date.now()+SUPPLIER_PDF_LIMITS.total_timeout_ms,sourceBytes=await getFile(asset.original_storage_key||asset.storage_key);invariant(createHash('sha256').update(sourceBytes).digest('hex')===asset.source_hash,'来源原件内容与记录不一致。');const pages=asset.mime_type==='application/pdf'?await renderSupplierPdf(sourceBytes):[{page:1,bytes:sourceBytes}];const candidates:Payload[]=[];for(const page of pages){const remaining=deadline-Date.now();invariant(remaining>1000,'材料识别总耗时超出限制，请拆分材料后重试。','OCR_TIMEOUT');const output=await recognizeLocal(page.bytes,capability.mode,Math.min(45000,remaining));for(const candidate of supplierRecognitionCandidates(output.text,output.confidence)){const previous=candidates.find(item=>item.field===candidate.field);if(!previous)candidates.push({...candidate,source_page:page.page});else if(previous.value!==candidate.value)(previous.alternatives??=[]).push({...candidate,source_page:page.page});}}
   await db.transaction(async tx=>{const source=(await tx.query('SELECT * FROM media_assets WHERE id=$1',[job.asset_id])).rows[0];await assertAssetAvailable(tx,source);await assertAssetScanReady(tx,source);invariant(source.scan_status==='ready'&&source.rights_confirmed,'材料复核或授权已变化。');await tx.query('UPDATE supplier_recognition_jobs SET status=$2,candidates=$3,last_error=$4,revision=revision+1,updated_at=now() WHERE id=$1 AND status=\'running\'',[job.id,candidates.length?'needs_confirmation':'no_text',JSON.stringify(candidates),candidates.length?null:'未识别出可填写字段。请查看原件手工填写，或换用清晰材料后重试。']);});processed++;
  }catch(error){const reason=error instanceof DomainError?error.message:'本地识别未完成，或材料权限已变化。请核对原件后重试，也可继续手工填写。';await db.query("UPDATE supplier_recognition_jobs SET status=$2,candidates='[]',last_error=$3,revision=revision+1,updated_at=now() WHERE id=$1",[job.id,error instanceof DomainError&&error.code==='OCR_PDF_DISABLED'?'disabled':'failed',reason]);}
 }
 return {processed,mode:capability.mode,available:capability.available};
}

export async function readSupplierRecognition(db:Sql,actor:Actor) {
 db=ensureListContext(db,actor);
 const memberships=await supplierMemberships(db,actor),ids=memberships.filter(m=>m.capabilities.includes('catalog')).map(m=>m.supplier_id);const rows=(await listQuery(db,'supplierRecognitionJobs','SELECT * FROM supplier_recognition_jobs WHERE $1::boolean OR supplier_id=ANY($2::uuid[]) ORDER BY created_at DESC LIMIT 50',[actor.role==='ops',ids])).rows;const supplierRecognitionJobs=[];
 for(const job of rows){try{await recognitionSource(db,actor,job.asset_id);supplierRecognitionJobs.push(safeRecognition(job,actor.role!=='ops'&&memberships.some(m=>m.supplier_id===job.supplier_id&&m.capabilities.includes('manage'))));}catch(error){if(!(error instanceof DomainError))throw error;}}
 return {supplierRecognitionJobs,supplierRecognitionCapability:await supplierRecognitionCapability()};
}
