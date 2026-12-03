import { createHash,randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { z } from 'zod';
import { type Sql,type Actor,invariant } from './contracts';
import { projectAccess,audit } from './access';
import { putFile } from './storage';
import { documentType } from './document-upload';
export async function storeUploadedAsset(db:Sql,actor:Actor,form:FormData,onFileWritten?:(key:string)=>void){
  const file=form.get('file');invariant(file instanceof File,'请选择需要上传的文件。');invariant(file.size>0&&file.size<=20*1024*1024,'文件大小须在 20 MB 以内。');
  const fields=z.object({purpose:z.enum(['resource','delivery','contract','finance','identity','health','visa','insurance','brand','photo']).default('delivery'),project_id:z.string().uuid().optional(),visibility:z.enum(['private','project','public']).default('private'),rights_confirmed:z.boolean()}).parse({purpose:form.get('purpose')||undefined,project_id:form.get('project_id')||undefined,visibility:form.get('visibility')||undefined,rights_confirmed:form.get('rights_confirmed')==='true'});
  if(fields.project_id)await projectAccess(db,actor,fields.project_id);
  if(['finance','identity','health','visa','insurance','contract'].includes(fields.purpose))fields.visibility='private';
  const bytes=Buffer.from(await file.arrayBuffer());let mime='';let originalMime='';let stored=bytes;let scan='quarantined';let ext='bin';let thumbnail:Buffer|undefined;
  const document=documentType(bytes,file.name,fields.purpose);
  if(document){mime=document.mime;originalMime=mime;ext=document.ext;}
  else{
    try{const metadata=await sharp(bytes,{limitInputPixels:60_000_000}).metadata();invariant(['jpeg','png','webp','heif'].includes(metadata.format||''),'仅支持可识别的照片或 PDF 文件。');originalMime=`image/${metadata.format}`;stored=await sharp(bytes,{limitInputPixels:60_000_000}).rotate().resize({width:2400,height:2400,fit:'inside',withoutEnlargement:true}).webp({quality:88}).toBuffer();thumbnail=await sharp(stored).resize({width:480,height:480,fit:'inside',withoutEnlargement:true}).webp({quality:75}).toBuffer();mime='image/webp';ext='webp';scan='ready';}catch{invariant(false,'图片格式无法处理，请使用 JPEG、PNG、WebP 或 PDF 文件。');}
  }
  const id=randomUUID(),key=`uploads/${id}.${ext}`,originalKey=`originals/${id}.bin`,thumbnailKey=thumbnail?`thumbnails/${id}.webp`:null;
  // Documents remain restricted and quarantined pending explicit operator review.
  if(scan!=='ready')fields.visibility='private';
  await putFile(key,stored,mime);
  onFileWritten?.(key);
  await putFile(originalKey,bytes,originalMime);
  onFileWritten?.(originalKey);
  if(thumbnail&&thumbnailKey){await putFile(thumbnailKey,thumbnail,'image/webp');onFileWritten?.(thumbnailKey);}
  const result=await (async()=>{await db.query('INSERT INTO media_assets(id,owner_id,org_id,project_id,visibility,scan_status,rights_confirmed,purpose,original_name,storage_key,mime_type,byte_size,source_hash,is_demo) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)',[id,actor.id,actor.org_id,fields.project_id||null,fields.visibility,scan,fields.rights_confirmed,fields.purpose,file.name.replace(/[\\/\x00-\x1f]/g,'_').slice(0,180),key,mime,stored.length,createHash('sha256').update(bytes).digest('hex'),actor.is_demo]);await db.query('UPDATE media_assets SET original_storage_key=$2,original_mime_type=$3,original_byte_size=$4,thumbnail_storage_key=$5 WHERE id=$1',[id,originalKey,originalMime,bytes.length,thumbnailKey]);await audit(db,actor,'asset.upload',id,{purpose:fields.purpose,mime_type:mime});return {asset_id:id,id,scan_status:scan,malware_scan_status:'not_configured',visibility:fields.visibility,original_name:file.name,notice:scan==='quarantined'?'文件已保存，待人工安全复核。':'图片已保存，公开使用仍需审核。'};})();return result;
}
export { uploadAsset } from './upload-protocol';
