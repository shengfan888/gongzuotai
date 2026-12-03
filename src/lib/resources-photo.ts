import { createHash,randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { z } from 'zod';
import { audit,assertAssetAvailable } from './access';
import { getFile,putFile } from './storage';
import { Actor,CommandContext,DomainError,expectedRevision,invariant,Payload,Sql } from './contracts';
import { assertSupplierPermission } from './resources-access';
import { ensureResourceCategory } from './resources-schema';
import {queueAssetScan} from './asset-scanning';

const uuid=z.string().uuid(),material=z.enum(['real','sample','render','example']);
export async function canReadResourceAsset(db:Sql,actor:Actor,asset:Payload) {
  if(asset.status!=='active'||!asset.rights_confirmed||asset.upload_completed===false||asset.scan_status!=='ready'||asset.project_id||!['resource','photo'].includes(asset.purpose))return false;
  try{await assertAssetAvailable(db,asset);}catch(error){if(error instanceof DomainError)return false;throw error;}
  return !!(await db.query("SELECT 1 FROM resource_media media JOIN resources r ON r.id=media.resource_id JOIN supplier_members m ON m.supplier_id=r.supplier_id AND m.user_id=$2 AND m.status='active' AND m.role IN ('owner','editor') WHERE media.asset_id=$1 OR media.source_asset_id=$1 LIMIT 1",[asset.id,actor.id])).rows[0];
}
export async function photoDraft(db:Sql,actor:Actor,resourceId:string,revision?:number) {
  const r=(await db.query('SELECT * FROM resources WHERE id=$1 FOR UPDATE',[resourceId])).rows[0];invariant(r,'资源不存在。','NOT_FOUND',404);await assertSupplierPermission(db,actor,r.supplier_id,'catalog');if(revision!==undefined)expectedRevision(r.revision,revision);
  const old=(await db.query('SELECT * FROM resource_revisions WHERE id=$1',[r.draft_revision_id])).rows[0];invariant(old&&!['submitted','under_review'].includes(old.status)&&r.status!=='archived','审核中或归档的资源不能修改照片。');
  if(old.status==='approved') {
    const id=randomUUID(),version=Number((await db.query('SELECT MAX(version_no)+1 AS n FROM resource_revisions WHERE resource_id=$1',[r.id])).rows[0].n);const attrs={...old.attributes};delete attrs.media_snapshot;delete attrs.sku_snapshot;
    await db.query("INSERT INTO resource_revisions(id,resource_id,version_no,name,category,city,address,description,capacity,attributes,media_ids,evidence_valid_until,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)",[id,r.id,version,old.name,old.category,old.city,old.address,old.description,old.capacity,JSON.stringify(attrs),old.media_ids,old.evidence_valid_until,actor.id]);await db.query('UPDATE resource_revisions SET schema_version=$2 WHERE id=$1',[id,old.schema_version]);await db.query('UPDATE resources SET draft_revision_id=$2 WHERE id=$1',[r.id,id]);r.draft_revision_id=id;
  }else await db.query("UPDATE resource_revisions SET status='draft',confirmed_by=NULL,confirmed_at=NULL WHERE id=$1",[old.id]);
  return r;
}
async function currentPhoto(db:Sql,actor:Actor,id:string,revision:number) {
  const media=(await db.query('SELECT * FROM resource_media WHERE id=$1',[id])).rows[0];invariant(media?.status==='active','这张照片已经被替换，请刷新后选择当前照片。','VERSION_CONFLICT',409);const resource=await photoDraft(db,actor,media.resource_id,revision);return {media,resource};
}
async function acceptAsset(db:Sql,actor:Actor,resource:Payload,assetId:string) {
  const asset=(await db.query('SELECT * FROM media_assets WHERE id=$1',[assetId])).rows[0];invariant(asset&&asset.status==='active'&&asset.upload_completed!==false&&asset.scan_status==='ready'&&asset.rights_confirmed&&!asset.project_id&&['resource','photo'].includes(asset.purpose),'请选择已检查且有使用权的资源照片；项目资料不能转成资源证据。');invariant(asset.owner_id===actor.id||actor.role==='ops'||asset.org_id===resource.supplier_id,'没有使用该文件的权限。','FORBIDDEN',403);await assertAssetAvailable(db,asset);return asset;
}
async function replace(db:Sql,actor:Actor,resource:Payload,old:Payload,asset:Payload,kind:string,transform:Payload={},sourceId?:string) {
  const id=randomUUID();await db.query('INSERT INTO resource_media(id,resource_id,asset_id,slot,usage_scope,is_example,rights_confirmed,created_by,material_kind,sku_id,source_asset_id,transform) VALUES($1,$2,$3,$4,$5,$6,true,$7,$8,$9,$10,$11)',[id,resource.id,asset.id,old.slot,old.usage_scope,kind!=='real',actor.id,kind,old.sku_id,sourceId??asset.source_asset_id??asset.id,JSON.stringify(transform)]);
  await db.query("UPDATE resource_media SET status='replaced',replaced_by=$2 WHERE id=$1",[old.id,id]);await db.query('UPDATE resource_revisions SET media_ids=(SELECT array_agg(asset_id) FROM resource_media WHERE resource_id=$2 AND status=\'active\') WHERE id=$1',[resource.draft_revision_id,resource.id]);
  await db.query('UPDATE resources SET revision=revision+1,updated_at=now() WHERE id=$1',[resource.id]);return {id,asset_id:asset.id,resource_id:resource.id,resource_revision:resource.revision+1,slot:old.slot,material_kind:kind,source_asset_id:sourceId??asset.id,notice:'已保存编辑副本，原件和先前版本保留；新照片须随资源重新核对。'};
}
export async function handleResourcePhoto(action:string,payload:Payload,ctx:CommandContext):Promise<any|undefined> {
  const {db,actor}=ctx;
  if(action==='resource.photo.move') {
    const p=z.object({media_id:uuid,expected_revision:z.number().int(),slot:z.string().min(1).max(100),sku_id:uuid.nullable().optional()}).strict().parse(payload);const {media,resource}=await currentPhoto(db,actor,p.media_id,p.expected_revision);const category=await ensureResourceCategory(db,resource.category);invariant(category.photo_slots.includes(p.slot),'请选择该类别的照片位置。');invariant(media.slot!=='qualification'||p.slot==='qualification','受限资格证明不能移入展示照片位置。');if(p.sku_id)invariant((await db.query('SELECT 1 FROM service_skus WHERE id=$1 AND resource_id=$2',[p.sku_id,resource.id])).rows.length,'服务规格与资源不匹配。');invariant(!(await db.query('SELECT 1 FROM resource_media WHERE resource_id=$1 AND asset_id=$2 AND slot=$3 AND id<>$4',[resource.id,media.asset_id,p.slot,media.id])).rows.length,'这份资料已关联该位置，请使用对应记录。');await acceptAsset(db,actor,resource,media.asset_id);
    const result=(await db.query("UPDATE resource_media SET slot=$2,sku_id=$3,usage_scope=CASE WHEN $2='qualification' THEN 'review' ELSE usage_scope END WHERE id=$1 RETURNING *",[media.id,p.slot,p.sku_id===undefined?media.sku_id:p.sku_id])).rows[0];await db.query('UPDATE resources SET revision=revision+1,updated_at=now() WHERE id=$1',[resource.id]);await audit(db,actor,action,media.id,{resource_id:resource.id,from_slot:media.slot,to_slot:p.slot,sku_id:result.sku_id});return {...result,resource_revision:resource.revision+1};
  }
  if(action==='resource.photo.transform') {
    const p=z.object({media_id:uuid,expected_revision:z.number().int(),rotation:z.union([z.literal(0),z.literal(90),z.literal(180),z.literal(270)]).default(0),crop:z.object({left:z.number().min(0).max(1),top:z.number().min(0).max(1),width:z.number().min(.02).max(1),height:z.number().min(.02).max(1)}).optional()}).strict().parse(payload);
    invariant(p.rotation!==0||p.crop,'请选择旋转角度或裁剪范围。');if(p.crop)invariant(p.crop.left+p.crop.width<=1.000001&&p.crop.top+p.crop.height<=1.000001,'裁剪范围不能超出照片。');
    const {media,resource}=await currentPhoto(db,actor,p.media_id,p.expected_revision);const source=await acceptAsset(db,actor,resource,media.asset_id);invariant(source.mime_type.startsWith('image/'),'旋转和裁剪仅适用于图片，证明文件请替换上传。');
    const bytes=await getFile(source.storage_key);let processed=await sharp(bytes,{limitInputPixels:60000000}).rotate(p.rotation).toBuffer({resolveWithObject:true});
    if(p.crop){const left=Math.round(p.crop.left*processed.info.width),top=Math.round(p.crop.top*processed.info.height),width=Math.min(processed.info.width-left,Math.max(1,Math.round(p.crop.width*processed.info.width))),height=Math.min(processed.info.height-top,Math.max(1,Math.round(p.crop.height*processed.info.height)));invariant(width>=32&&height>=32,'裁剪范围过小，请保留足够清晰的主体。');processed=await sharp(processed.data).extract({left,top,width,height}).toBuffer({resolveWithObject:true});}
    const output=await sharp(processed.data).webp({quality:90}).toBuffer(),thumb=await sharp(output).resize({width:480,height:480,fit:'inside',withoutEnlargement:true}).webp({quality:78}).toBuffer();const id=randomUUID(),key=`uploads/${id}.webp`,thumbnail=`thumbnails/${id}.webp`,rootSource=media.source_asset_id??source.source_asset_id??source.id;
    await putFile(key,output,'image/webp');await putFile(thumbnail,thumb,'image/webp');
    const asset=(await db.query("INSERT INTO media_assets(id,owner_id,org_id,visibility,scan_status,rights_confirmed,purpose,original_name,storage_key,mime_type,byte_size,source_hash,is_demo,original_storage_key,original_mime_type,original_byte_size,thumbnail_storage_key,source_asset_id) VALUES($1,$2,$3,'private','ready',true,'resource',$4,$5,'image/webp',$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *",[id,actor.id,resource.supplier_id,`编辑副本-${source.original_name}`.slice(0,180),key,output.length,createHash('sha256').update(output).digest('hex'),resource.is_demo,source.original_storage_key??source.storage_key,source.original_mime_type??source.mime_type,source.original_byte_size??source.byte_size,thumbnail,rootSource])).rows[0];
    await queueAssetScan(db,asset);const result=await replace(db,actor,resource,media,asset,media.material_kind,{rotation:p.rotation,crop:p.crop??null},rootSource);await audit(db,actor,action,id,{source_asset_id:rootSource,resource_id:resource.id,rotation:p.rotation,crop:p.crop});return result;
  }
  if(action==='resource.photo.replace') {
    const p=z.object({media_id:uuid,asset_id:uuid,expected_revision:z.number().int(),material_kind:material.default('real')}).strict().parse(payload);const {media,resource}=await currentPhoto(db,actor,p.media_id,p.expected_revision);invariant(media.asset_id!==p.asset_id,'请上传或选择另一份资料。');const asset=await acceptAsset(db,actor,resource,p.asset_id);const result=await replace(db,actor,resource,media,asset,p.material_kind);await audit(db,actor,action,result.id,{replaced_media_id:media.id,resource_id:resource.id});return result;
  }
  if(action==='resource.photo.unavailable') {
    const p=z.object({resource_id:uuid,slot:z.string().min(1).max(100),reason:z.string().trim().min(1).max(1000),expected_revision:z.number().int()}).strict().parse(payload);const resource=await photoDraft(db,actor,p.resource_id,p.expected_revision);const category=await ensureResourceCategory(db,resource.category);invariant(category.photo_slots.includes(p.slot),'请选择本类别需要的拍摄位置。');await db.query('INSERT INTO resource_photo_notes(resource_id,slot,reason,updated_by) VALUES($1,$2,$3,$4) ON CONFLICT(resource_id,slot) DO UPDATE SET reason=EXCLUDED.reason,updated_by=EXCLUDED.updated_by,updated_at=now()',[resource.id,p.slot,p.reason,actor.id]);await db.query('UPDATE resources SET revision=revision+1,updated_at=now() WHERE id=$1',[resource.id]);await audit(db,actor,action,resource.id,{slot:p.slot,reason:p.reason});return {resource_id:resource.id,slot:p.slot,reason:p.reason,revision:resource.revision+1,notice:'已记录补拍困难，必需照片仍需补齐后再送审。'};
  }
  return undefined;
}
