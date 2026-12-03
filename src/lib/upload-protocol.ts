import { createHash,createHmac,randomUUID,timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { type Database,type Sql,type Actor,type Payload,invariant } from './contracts';
import { projectAccess,audit } from './access';
import { deleteFile } from './storage';
import { appSecret } from './config';
import { storeUploadedAsset } from './uploads';
import {queueAssetScan} from './asset-scanning';
const fieldsSchema=z.object({purpose:z.enum(['resource','delivery','contract','finance','identity','health','visa','insurance','brand','photo']).default('delivery'),project_id:z.string().uuid().optional(),visibility:z.enum(['private','project','public']).default('private'),rights_confirmed:z.literal(true)}).strict();
const sha=(v:Buffer|string)=>createHash('sha256').update(v).digest('hex');
const credential=(row:Payload)=>createHmac('sha256',appSecret()).update(`upload:${row.id}:${row.owner_id}:${new Date(row.expires_at).toISOString()}`).digest('hex');
async function authorize(db:Sql,actor:Actor,row:Payload){invariant(row&&row.owner_id===actor.id,'上传任务不存在或不可访问。','NOT_FOUND',404);if(row.project_id)await projectAccess(db,actor,row.project_id);}
const receipt=(row:Payload)=>({id:row.id,asset_id:row.id,scan_status:row.scan_status,malware_scan_status:row.malware_scan_status||'not_configured',visibility:row.visibility,original_name:row.original_name,notice:['pending','running','failed','disabled'].includes(row.malware_scan_status)?'文件已保存并隔离，等待病毒扫描完成后再复核或关联。':row.scan_status==='quarantined'?'文件已保存，待人工资料复核。'+(row.malware_scan_status==='clean'?'病毒扫描已完成。':'尚未配置病毒扫描。'):'图片格式检查已完成，公开使用仍需审核。'+(row.malware_scan_status==='clean'?'病毒扫描已完成。':'尚未配置病毒扫描。')});
export async function createUploadIntent(db:Database,actor:Actor,input:unknown,key:string){
  invariant(/^[a-zA-Z0-9_-]{8,128}$/.test(key),'上传需要有效请求编号。','IDEMPOTENCY_KEY_REQUIRED',400);
  const p=fieldsSchema.extend({filename:z.string().min(1).max(180),byte_size:z.number().int().positive().max(20*1024*1024),sha256:z.string().regex(/^[a-f0-9]{64}$/)}).parse(input);
  if(p.project_id)await projectAccess(db,actor,p.project_id);
  const {filename,byte_size,sha256,...fields}=p;if(['finance','identity','health','visa','insurance','contract'].includes(fields.purpose))fields.visibility='private';
  return db.transaction(async tx=>{
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`upload:${actor.id}:${key}`]);
    let row=(await tx.query('SELECT * FROM upload_intents WHERE owner_id=$1 AND idempotency_key=$2',[actor.id,key])).rows[0];
    if(row)invariant(row.request_hash===sha(JSON.stringify(p)),'同一上传请求不能替换文件或用途。','IDEMPOTENCY_CONFLICT',409);
    else{await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`upload-content:${actor.id}:${sha(JSON.stringify(p))}`]);row=(await tx.query("SELECT * FROM upload_intents WHERE owner_id=$1 AND request_hash=$2 AND status IN ('pending','uploaded') AND expires_at>now() ORDER BY created_at DESC LIMIT 1",[actor.id,sha(JSON.stringify(p))])).rows[0];if(!row)row=(await tx.query("INSERT INTO upload_intents(id,owner_id,project_id,idempotency_key,request_hash,fields,filename,expected_size,expected_hash,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now()+interval '30 minutes') RETURNING *",[randomUUID(),actor.id,p.project_id??null,key,sha(JSON.stringify(p)),JSON.stringify(fields),filename.replace(/[\\/\x00-\x1f]/g,'_'),byte_size,sha256])).rows[0];}
    return {id:row.id,status:row.status,expires_at:row.expires_at,upload_token:credential(row),asset_id:row.asset_id};
  });
}
export async function readUploadIntent(db:Sql,actor:Actor,id:string){
  z.string().uuid().parse(id);const row=(await db.query('SELECT * FROM upload_intents WHERE id=$1',[id])).rows[0];await authorize(db,actor,row);
  return {id:row.id,status:row.status,asset_id:row.asset_id,expires_at:row.expires_at,filename:row.filename};
}
export async function completeUploadIntent(db:Database,actor:Actor,id:string){
  z.string().uuid().parse(id);return db.transaction(async tx=>{
    const row=(await tx.query('SELECT * FROM upload_intents WHERE id=$1 FOR UPDATE',[id])).rows[0];await authorize(tx,actor,row);
    invariant(row.status==='completed'||(row.status==='uploaded'&&new Date(row.expires_at)>new Date()),'请先完成文件上传；过期任务需要重新发起。','UPLOAD_INCOMPLETE',409);
    let asset=(await tx.query('SELECT * FROM media_assets WHERE id=$1 AND status=\'active\'',[row.asset_id])).rows[0];invariant(asset,'文件已撤回。','NOT_FOUND',404);
    if(row.status!=='completed'){await tx.query('UPDATE media_assets SET upload_completed=true WHERE id=$1',[asset.id]);await tx.query("UPDATE upload_intents SET status='completed',completed_at=now() WHERE id=$1",[id]);await audit(tx,actor,'asset.upload.complete',asset.id,{intent_id:id});}
    asset=await queueAssetScan(tx,asset);return receipt(asset);
  });
}
export async function uploadAsset(db:Database,actor:Actor,form:FormData){
  const file=form.get('file');invariant(file instanceof File,'请选择需要上传的文件。');invariant(file.size>0&&file.size<=20*1024*1024,'文件大小须在 20 MB 以内。');
  const bytes=Buffer.from(await file.arrayBuffer()),legacy=!form.get('intent_id');
  const intent=legacy?await createUploadIntent(db,actor,{purpose:form.get('purpose')||undefined,project_id:form.get('project_id')||undefined,visibility:form.get('visibility')||undefined,rights_confirmed:form.get('rights_confirmed')==='true',filename:file.name,byte_size:file.size,sha256:sha(bytes)},randomUUID()):{id:z.string().uuid().parse(form.get('intent_id')),upload_token:String(form.get('upload_token')||'')};
  const written:string[]=[];let committed=false;
  try{const result=await db.transaction(async tx=>{
    const row=(await tx.query('SELECT * FROM upload_intents WHERE id=$1 FOR UPDATE',[intent.id])).rows[0];await authorize(tx,actor,row);
    const token=credential(row);invariant(intent.upload_token.length===token.length&&timingSafeEqual(Buffer.from(intent.upload_token),Buffer.from(token)),'上传凭证无效。','FORBIDDEN',403);
    invariant(['pending','uploaded','completed'].includes(row.status),'上传任务已关闭。','UPLOAD_EXPIRED',410);
    invariant(Number(row.expected_size)===bytes.length,'文件大小与上传任务不一致。');invariant(row.expected_hash===sha(bytes),'文件内容已改变，请重新选择。');
    if(row.status==='completed'||row.status==='uploaded'){invariant(row.status==='completed'||new Date(row.expires_at)>new Date(),'上传凭证已过期。','UPLOAD_EXPIRED',410);const asset=(await tx.query('SELECT * FROM media_assets WHERE id=$1 AND status=\'active\'',[row.asset_id])).rows[0];invariant(asset,'文件已撤回。','NOT_FOUND',404);return {...receipt(asset),intent_id:row.id};}
    invariant(new Date(row.expires_at)>new Date(),'上传凭证已过期。','UPLOAD_EXPIRED',410);
    const trusted=new FormData();trusted.set('file',file);for(const [key,value] of Object.entries(row.fields))trusted.set(key,String(value));
    const asset=await storeUploadedAsset(tx,actor,trusted,key=>written.push(key));await tx.query('UPDATE media_assets SET upload_completed=false WHERE id=$1',[asset.id]);
    await tx.query("UPDATE upload_intents SET status='uploaded',asset_id=$2 WHERE id=$1",[row.id,asset.id]);return {...asset,intent_id:row.id};
  });committed=true;return legacy?await completeUploadIntent(db,actor,intent.id):result;
  }finally{if(!committed)await Promise.allSettled(written.map(deleteFile));}
}
export async function expireUploadIntents(db:Database){
  return db.transaction(async tx=>{const expired=(await tx.query("SELECT i.id,i.asset_id,a.storage_key,a.original_storage_key,a.thumbnail_storage_key FROM upload_intents i LEFT JOIN media_assets a ON a.id=i.asset_id WHERE i.status IN ('pending','uploaded') AND i.expires_at<now() ORDER BY i.expires_at LIMIT 10 FOR UPDATE OF i SKIP LOCKED")).rows;
    for(const row of expired){for(const key of [row.storage_key,row.original_storage_key,row.thumbnail_storage_key].filter(Boolean))await deleteFile(key);if(row.asset_id)await tx.query("UPDATE media_assets SET status='revoked' WHERE id=$1 AND upload_completed=false",[row.asset_id]);await tx.query("UPDATE upload_intents SET status='expired' WHERE id=$1",[row.id]);}return expired.length;});
}
