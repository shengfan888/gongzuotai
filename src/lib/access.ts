import { randomUUID } from 'node:crypto';
import { DomainError, type Actor, type Sql } from './contracts';
import {assertAssetScanReady,assetScanConfigured} from './asset-scanning';
/** SQL counterpart of the source-chain gate, so a page is counted after file authorization. */
export function assetLineageAvailableSql(alias:string){
 if(!/^[a-z_]+$/.test(alias))throw Error('Invalid asset alias');
 return `NOT EXISTS (WITH RECURSIVE lineage AS (
  SELECT x.id,x.source_asset_id,x.status,x.upload_completed,x.malware_scan_status,ARRAY[x.id] AS path FROM media_assets x WHERE x.id=${alias}.id
  UNION ALL SELECT x.id,x.source_asset_id,x.status,x.upload_completed,x.malware_scan_status,l.path||x.id FROM media_assets x JOIN lineage l ON x.id=l.source_asset_id WHERE NOT x.id=ANY(l.path) AND cardinality(l.path)<50
 ) SELECT 1 FROM lineage l WHERE l.status<>'active' OR NOT l.upload_completed OR l.malware_scan_status='infected'
 OR ((${assetScanConfigured()?'true':'false'} OR l.malware_scan_status<>'not_configured') AND l.malware_scan_status<>'clean')
 OR (l.source_asset_id IS NOT NULL AND (l.source_asset_id=ANY(l.path) OR cardinality(l.path)>=50 OR NOT EXISTS(SELECT 1 FROM media_assets parent WHERE parent.id=l.source_asset_id))))`;
}
export function canReadProjectDetails(actor:Actor,p:Record<string,any>) {return actor.role==='ops'||(actor.role==='finance'&&actor.permissions.includes('project.finance'))||p.created_by===actor.id||['owner','editor','client'].includes(p.member_role);}
export async function projectAccess(db: Sql, actor: Actor, id: string, mode: 'read'|'write' = 'read') {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new DomainError(404,'NOT_FOUND','项目不存在或不可访问。');
  const { rows } = await db.query(`SELECT p.*,pm.role AS member_role,pm.party_org_id FROM projects p
    LEFT JOIN project_members pm ON pm.project_id=p.id AND pm.user_id=$2 AND pm.status='active' AND (pm.expires_at IS NULL OR pm.expires_at>now())
    WHERE p.id=$1${mode==='write'?' FOR UPDATE OF p':''}`, [id,actor.id]);
  const p = rows[0];
  const operator = actor.role === 'ops';
  const finance = actor.role === 'finance' && actor.permissions.includes('project.finance');
  if (!p || (!operator && !finance && !p.member_role && p.created_by !== actor.id)) throw new DomainError(404,'NOT_FOUND','项目不存在或不可访问。');
  if(p.visibility==='restricted'&&!p.member_role&&p.created_by!==actor.id&&p.owner_id!==actor.id&&!actor.permissions.includes('project.restricted.read')&&!finance)throw new DomainError(404,'NOT_FOUND','项目不存在或不可访问。');
  if (mode === 'write' && !operator && !(actor.role === 'client' && (p.created_by === actor.id || ['owner','editor','client'].includes(p.member_role)))) throw new DomainError(403,'FORBIDDEN','当前身份不能修改项目执行资料。');
  return p;
}
export async function audit(db: Sql, actor: Actor, action: string, objectId: string, details: Record<string,unknown> = {}) {
  await db.query('INSERT INTO audit_events(id,actor_id,action,object_id,details) VALUES($1,$2,$3,$4,$5)',[randomUUID(),actor.id,action,objectId,JSON.stringify(details)]);
}
export async function assertAssetAvailable(db:Sql,asset:Record<string,any>|undefined){
  if (!asset||!asset.upload_completed) throw new DomainError(404,'NOT_FOUND','文件不存在或不可访问。');
  if(asset.source_asset_id){const ancestors=(await db.query("WITH RECURSIVE chain AS (SELECT id,source_asset_id,status,upload_completed,ARRAY[id] AS path FROM media_assets WHERE id=$1 UNION ALL SELECT a.id,a.source_asset_id,a.status,a.upload_completed,c.path||a.id FROM media_assets a JOIN chain c ON a.id=c.source_asset_id WHERE NOT a.id=ANY(c.path) AND cardinality(c.path)<50) SELECT status,upload_completed FROM chain",[asset.source_asset_id])).rows;if(!ancestors.length||ancestors.some(a=>a.status!=='active'||!a.upload_completed))throw new DomainError(404,'NOT_FOUND','来源资料已撤回或尚未完成，副本暂不可用。');}
  if(asset.status!=='active')throw new DomainError(404,'NOT_FOUND','文件已撤回。');
  await assertAssetScanReady(db,asset);
}
export async function assetAccess(db: Sql, actor: Actor | null, id: string) {
  const asset = (await db.query('SELECT * FROM media_assets WHERE id=$1 AND status=\'active\'',[id])).rows[0];await assertAssetAvailable(db,asset);
  if (asset.visibility === 'public' && asset.review_state === 'approved' && asset.scan_status === 'ready' && asset.rights_confirmed) return asset;
  if (!actor) throw new DomainError(404,'NOT_FOUND','文件不存在或不可访问。');
  if(asset.project_id)await projectAccess(db,actor,asset.project_id);
  if(asset.purpose==='brand'&&asset.org_id&&asset.visibility==='private'&&actor.role!=='ops'){
    const member=(await db.query("SELECT 1 FROM org_memberships WHERE org_id=$1 AND user_id=$2 AND status='active' AND (expires_at IS NULL OR expires_at>now())",[asset.org_id,actor.id])).rows[0];
    if(member)return asset;throw new DomainError(404,'NOT_FOUND','品牌资料不存在或不可访问。');
  }
  if(actor.role==='ops'&&actor.permissions.includes('asset.sensitive.review')&&['identity','health','visa','insurance'].includes(asset.purpose)){if(asset.project_id)await projectAccess(db,actor,asset.project_id);return asset;}
  if(actor.role==='finance'&&actor.permissions.includes('project.finance')&&asset.purpose==='finance')return asset;
  if(asset.purpose==='identity'&&!asset.project_id){const {canReadSupplierRecognitionAsset}=await import('./resources-recognition');if(await canReadSupplierRecognitionAsset(db,actor,asset))return asset;}
  if(['resource','photo'].includes(asset.purpose)){const {canReadResourceAsset}=await import('./resources-photo');if(await canReadResourceAsset(db,actor,asset))return asset;}
  if (asset.owner_id === actor.id || (actor.role === 'ops' && !['finance','identity','health','visa','insurance'].includes(asset.purpose))) return asset;
  if(asset.project_id&&['identity','health','visa','insurance'].includes(asset.purpose)){
    const assigned=(await db.query('SELECT 1 FROM service_cases c LEFT JOIN service_checkpoints s ON s.case_id=c.id WHERE c.project_id=$1 AND (c.owner_id=$2 OR $2=ANY(c.authorized_user_ids)) AND (c.evidence_id=$3 OR s.evidence_id=$3)',[asset.project_id,actor.id,asset.id])).rows[0];if(assigned){await projectAccess(db,actor,asset.project_id);return asset;}
  }
  if(asset.project_id&&['delivery','photo'].includes(asset.purpose)&&asset.scan_status==='ready'){const {serviceCaseAccess}=await import('./service-cases');const linked=(await db.query('SELECT DISTINCT c.id FROM service_cases c LEFT JOIN service_checkpoints s ON s.case_id=c.id WHERE c.project_id=$1 AND (c.evidence_id=$2 OR s.evidence_id=$2)',[asset.project_id,asset.id])).rows;for(const row of linked){try{await serviceCaseAccess(db,actor,row.id);return asset;}catch(error){if(!(error instanceof DomainError))throw error;}}}
  if (!asset.project_id && asset.org_id && asset.org_id === actor.org_id && asset.visibility !== 'private') return asset;
  if (asset.project_id && asset.visibility === 'project' && ['ops','client'].includes(actor.role)) { const project=await projectAccess(db,actor,asset.project_id); if(canReadProjectDetails(actor,project))return asset; }
  if(asset.project_id&&['photo','delivery'].includes(asset.purpose)){const {canReadDeliveredAsset}=await import('./activity-delivery');if(await canReadDeliveredAsset(db,actor,asset))return asset;}
  throw new DomainError(404,'NOT_FOUND','文件不存在或不可访问。');
}
