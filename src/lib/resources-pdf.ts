import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {writeFile,readFile,readdir,stat} from 'node:fs/promises';
import {join} from 'node:path';
import {DomainError,invariant} from './contracts';
import {withPrivateMaterial} from './private-materials';
const execute=promisify(execFile);
export const SUPPLIER_PDF_LIMITS={max_bytes:10*1024*1024,max_pages:3,render_timeout_ms:25000,total_timeout_ms:90000};
type PdfCapability={available:boolean;reason:string;max_bytes:number;max_pages:number};
let cache:{key:string;until:number;value:PdfCapability}|undefined;
export async function supplierPdfCapability():Promise<PdfCapability>{
 const key=[process.env.PDFINFO_BINARY,process.env.PDFTOPPM_BINARY].join('|');if(cache?.key===key&&cache.until>Date.now())return cache.value;
 let available=false;try{await Promise.all([execute(process.env.PDFINFO_BINARY||'pdfinfo',['-v'],{timeout:2500,windowsHide:true,maxBuffer:16384}),execute(process.env.PDFTOPPM_BINARY||'pdftoppm',['-v'],{timeout:2500,windowsHide:true,maxBuffer:16384})]);available=true;}catch{/* A missing local renderer disables only PDF recognition. */}
 const value={available,reason:available?'支持本机处理最多 3 页、10 MB 的未加密 PDF；材料仍需逐字段确认。':'本机 PDF 转图组件尚未就绪。可继续使用清晰图片，或配置 Poppler 后重试 PDF。',max_bytes:SUPPLIER_PDF_LIMITS.max_bytes,max_pages:SUPPLIER_PDF_LIMITS.max_pages};cache={key,until:Date.now()+60000,value};return value;
}
/** Render only bounded, authorized input bytes. Original documents and page images never leave this host. */
export async function renderSupplierPdf(bytes:Buffer):Promise<{page:number;bytes:Buffer}[]>{
 invariant(bytes.length>0&&bytes.length<=SUPPLIER_PDF_LIMITS.max_bytes,'PDF 识别只接受 10 MB 以内的材料。','OCR_PDF_SIZE');invariant(bytes.subarray(0,5).toString()==='%PDF-','PDF 文件内容无法识别。','OCR_PDF_FORMAT');const capability=await supplierPdfCapability();invariant(capability.available,capability.reason,'OCR_PDF_DISABLED',503);
 return withPrivateMaterial('ocr',async directory=>{
  const input=join(directory,'material.pdf'),prefix=join(directory,'page');await writeFile(input,bytes,{mode:0o600,flag:'wx'});let info:string;
  try{info=(await execute(process.env.PDFINFO_BINARY||'pdfinfo',['-enc','UTF-8',input],{timeout:5000,windowsHide:true,maxBuffer:32768,env:{...process.env,LC_ALL:'C'}})).stdout;}catch{throw new DomainError(422,'OCR_PDF_FORMAT','PDF 无法读取或已加密，请提供未加密、清晰的材料。');}
  const pages=Number(info.match(/^Pages:\s*(\d+)\s*$/m)?.[1]);invariant(Number.isInteger(pages)&&pages>=1&&pages<=SUPPLIER_PDF_LIMITS.max_pages,'PDF 识别最多处理 3 页，请拆分本次需要核对的材料后上传。','OCR_PDF_PAGES');invariant(!/^Encrypted:\s*yes/im.test(info),'加密 PDF 不能进入识别，请提供未加密的授权材料。','OCR_PDF_ENCRYPTED');
  try{await execute(process.env.PDFTOPPM_BINARY||'pdftoppm',['-f','1','-l',String(pages),'-r','150','-scale-to','2000','-png',input,prefix],{timeout:SUPPLIER_PDF_LIMITS.render_timeout_ms,windowsHide:true,maxBuffer:65536,env:{...process.env,LC_ALL:'C'}});}catch{throw new DomainError(422,'OCR_PDF_RENDER','PDF 本机转图未完成或超时。请更换清晰材料后重试。');}
  const names=(await readdir(directory)).filter(name=>/^page-\d+\.png$/.test(name)).sort((a,b)=>Number(a.match(/\d+/)![0])-Number(b.match(/\d+/)![0]));invariant(names.length===pages,'PDF 未能完整转图，未产生部分识别结果。','OCR_PDF_RENDER');let total=0;const result=[];
  for(const [index,name] of names.entries()){const path=join(directory,name),size=(await stat(path)).size;total+=size;invariant(size>0&&size<=10*1024*1024&&total<=24*1024*1024,'PDF 转图结果过大，请减小材料尺寸。','OCR_PDF_RENDER_SIZE');result.push({page:index+1,bytes:await readFile(path)});}
  return result;
 });
}
