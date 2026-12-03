import { unzipSync,strFromU8 } from 'fflate';
import { invariant } from './contracts';

const office={
 docx:{root:'word/document.xml',type:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',main:'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml'},
 pptx:{root:'ppt/presentation.xml',type:'application/vnd.openxmlformats-officedocument.presentationml.presentation',main:'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml'},
 xlsx:{root:'xl/workbook.xml',type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',main:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml'}
};
/** Detect accepted document containers. This is format checking, not a malware scan. */
export function documentType(bytes:Buffer,filename:string,purpose:string):{mime:string;ext:string}|null{
 if(bytes.subarray(0,4).toString()==='%PDF')return {mime:'application/pdf',ext:'pdf'};
 const ext=filename.split('.').at(-1)?.toLowerCase()||'';
 if(!['delivery','contract','brand'].includes(purpose))return null;
 if(ext in office){
  const definition=office[ext as keyof typeof office];let total=0,count=0;const entries=new Set<string>();
  let types='';try{const data=unzipSync(bytes,{filter:file=>{
   total+=file.originalSize;count++;
   invariant(count<=10000&&total<=150*1024*1024&&file.originalSize<=50*1024*1024,'办公文件解压后的体积过大。');
   invariant(!entries.has(file.name)&&!file.name.includes('..')&&!file.name.startsWith('/')&&!file.name.includes('\\'),'办公文件目录无效。');entries.add(file.name);
   invariant(!/vbaProject|activeX|macrosheet/i.test(file.name),'请移除宏与活动控件后重新上传。');
   if(file.name!=='[Content_Types].xml')return false;
   invariant(file.originalSize<=128*1024,'办公文件类型清单过大。');return true;
  }});types=strFromU8(data['[Content_Types].xml']||new Uint8Array());}catch{invariant(false,'办公文档格式无法识别，或包含不支持的宏与活动控件。');}
  invariant(entries.has(definition.root)&&types.includes(definition.main)&&!/macroEnabled/i.test(types),'文件内容与办公文档类型不一致。');
  return {mime:definition.type,ext};
 }
 if(ext==='txt'||ext==='html'){
  invariant(bytes.length<=2*1024*1024,'文本文件须在 2 MB 以内。');let decoded='';try{decoded=new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{invariant(false,'请使用 UTF-8 编码的文本文件。');}
  invariant(!decoded.includes('\0'),'文本文件包含无法识别的内容。');
  if(ext==='html')invariant(/<!doctype\s+html|<html[\s>]/i.test(decoded),'请上传完整的 HTML 文档。');
  return {mime:ext==='html'?'text/html; charset=utf-8':'text/plain; charset=utf-8',ext};
 }
 return null;
}
