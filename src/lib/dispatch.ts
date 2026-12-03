import { privateProjectProjection } from './project-privacy';
import { createHash,createHmac,randomUUID } from 'node:crypto';
import { z } from 'zod';
import { type Database,type Actor,type Payload,type CommandContext,DomainError,invariant,requireRole } from './contracts';
import { handleProject } from './project';
import {handleProjectContacts} from './project-contacts';
import {handleProjectProgressShares} from './project-progress-shares';
import { handleProjectMembers } from './project-members';
import { handleResources } from './resources';
import { handleParticipation } from './participation';
import { handleCommerce } from './commerce';
import {handleFinanceLedger} from './finance-ledger';
import { handleReports } from './reports';
import { handleContent } from './content';
import { handleServiceCases } from './service-cases';
import { handlePlanningRules } from './planning-rules';
import { handleCms } from './cms';
import { handleOperations } from './operations';
import { handleReadiness } from './operations-readiness';
import { handleActivityDelivery } from './activity-delivery';
import { handleOrganizations } from './organizations';
import { handleNotifications } from './notifications';
import {handleAssetScanning,assertAssetScanReviewAllowed} from './asset-scanning';
import { assetAccess,audit,projectAccess } from './access';
import {appSecret} from './config';
async function handleAsset(action:string,payload:Payload,ctx:CommandContext){
  if(action==='asset.review'){
    const p=z.object({id:z.string().uuid(),decision:z.enum(['approved','rejected']),note:z.string().min(10).max(2000)}).strict().parse(payload);const asset=await assetAccess(ctx.db,ctx.actor,p.id);requireRole(ctx.actor,['ops','finance']);
    invariant(asset.purpose!=='finance'||ctx.actor.role==='finance','财务资料须由财务岗位审核。','FORBIDDEN',403);
    invariant(!['identity','health','visa','insurance'].includes(asset.purpose)||ctx.actor.permissions.includes('asset.sensitive.review'),'此资料需要专项审核权限。','FORBIDDEN',403);
    if(p.decision==='approved')await assertAssetScanReviewAllowed(ctx.db,asset);
    await ctx.db.query('UPDATE media_assets SET review_state=$2,scan_status=$3 WHERE id=$1',[p.id,p.decision,p.decision==='approved'?'ready':'rejected']);await audit(ctx.db,ctx.actor,action,p.id,{decision:p.decision,note:p.note});return {id:p.id,review_state:p.decision};
  }
  if(action==='asset.revoke'){
    const p=z.object({id:z.string().uuid()}).strict().parse(payload);const asset=(await ctx.db.query('SELECT * FROM media_assets WHERE id=$1 FOR UPDATE',[p.id])).rows[0];invariant(asset?.upload_completed,'文件不存在或尚未完成。','NOT_FOUND',404);if(asset.project_id)await projectAccess(ctx.db,ctx.actor,asset.project_id);
    const special=['identity','health','visa','insurance'].includes(asset.purpose);invariant(asset.owner_id===ctx.actor.id||(ctx.actor.role==='ops'&&asset.purpose!=='finance'&&(!special||ctx.actor.permissions.includes('asset.sensitive.review'))),'没有撤回此文件的权限。','FORBIDDEN',403);await ctx.db.query("UPDATE media_assets SET status='revoked' WHERE id=$1",[p.id]);await audit(ctx.db,ctx.actor,action,p.id);return {id:p.id,status:'revoked'};
  }
  if(action==='account.recovery'){
    const p=z.object({reason:z.string().min(10).max(2000)}).strict().parse(payload);const id=randomUUID();await ctx.db.query('INSERT INTO account_recovery_requests(id,created_by,reason) VALUES($1,$2,$3)',[id,ctx.actor.id,p.reason]);return {id,status:'open'};
  }
}
export async function executeCommand(db:Database,actor:Actor,input:unknown,key:string){
  const {action,payload}=z.object({action:z.string().min(3).max(100),payload:z.record(z.string(),z.unknown())}).strict().parse(input);
  invariant(/^[a-zA-Z0-9_-]{8,128}$/.test(key),'缺少有效的请求编号，请刷新后重试。','IDEMPOTENCY_KEY_REQUIRED',400);
  const request=JSON.stringify({action,payload});
  const hash=Object.hasOwn(payload,'contact')||action==='project.contact.save'?`contact-v1:${createHmac('sha256',appSecret()).update('project-contact-command:v1\0').update(request).digest('hex')}`:action.startsWith('project.share.')||action.startsWith('supplier.registration.')||action.startsWith('supplier.contact.')||action==='supplier.invite'||action.startsWith('finance.')?`private-v1:${createHmac('sha256',appSecret()).update('private-command:v1\0').update(request).digest('hex')}`:createHash('sha256').update(request).digest('hex');
  return db.transaction(async tx=>{
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`${actor.id}:${key}`]);
    const authorizationFingerprint=async()=>{const grants=await Promise.all([
      tx.query('SELECT project_id,role,status,expires_at,(expires_at IS NULL OR expires_at>now()) AS current FROM project_members WHERE user_id=$1 ORDER BY project_id',[actor.id]),
      tx.query('SELECT supplier_id,role,status FROM supplier_members WHERE user_id=$1 ORDER BY supplier_id',[actor.id]),
      tx.query('SELECT org_id,role,status,expires_at,(expires_at IS NULL OR expires_at>now()) AS current FROM org_memberships WHERE user_id=$1 ORDER BY org_id',[actor.id]),
      tx.query("SELECT p.id,p.owner_id,p.created_by,p.visibility FROM projects p WHERE p.owner_id=$1 OR p.created_by=$1 OR EXISTS(SELECT 1 FROM project_members m WHERE m.project_id=p.id AND m.user_id=$1 AND m.status='active') ORDER BY p.id",[actor.id]),
      tx.query('SELECT id,owner_id,authorized_user_ids FROM service_cases WHERE owner_id=$1 OR $1=ANY(authorized_user_ids) ORDER BY id',[actor.id]),
      tx.query('SELECT id,expert_id,customer_user_id FROM expert_orders WHERE expert_id=$1 OR customer_user_id=$1 ORDER BY id',[actor.id]),
      tx.query('SELECT id,status FROM report_entitlements WHERE owner_user_id=$1 OR owner_org_id=$2 ORDER BY id',[actor.id,actor.org_id]),
    ]);
    return createHash('sha256').update(JSON.stringify({actor,grants:grants.map(g=>g.rows)})).digest('hex');};
    const authorizationHash=await authorizationFingerprint();
    const saved=(await tx.query('SELECT request_hash,authorization_hash,result FROM command_receipts WHERE actor_id=$1 AND route=$2 AND idempotency_key=$3 FOR UPDATE',[actor.id,'commands',key])).rows[0];
    if(saved){invariant(saved.request_hash===hash,'同一请求编号不能用于不同内容。','IDEMPOTENCY_CONFLICT',409);invariant(saved.authorization_hash===authorizationHash,'权限或工作身份已变化，请重新载入后继续。','AUTHORIZATION_CHANGED',409);return saved.result;}
    const ctx:CommandContext={db:tx,actor,now:new Date().toISOString()};
    let result:any;
    for(const handler of [handleProject,handleProjectContacts,handleProjectProgressShares,handleProjectMembers,handleResources,handleParticipation,handleFinanceLedger,handleCommerce,handleReports,handleContent,handleServiceCases,handlePlanningRules,handleCms,handleOperations,handleReadiness,handleActivityDelivery,handleOrganizations,handleNotifications,handleAssetScanning,handleAsset]){result=await handler(action,payload,ctx);if(result!==undefined)break;}
    if(result===undefined)throw new DomainError(400,'UNKNOWN_COMMAND','不支持的操作。');
    const serialized=JSON.parse(JSON.stringify(result,(_k,v)=>typeof v==='bigint'?Number(v):v&&typeof v==='object'&&v.requirements&&v.created_by?privateProjectProjection(actor,v):v));
    await tx.query('INSERT INTO command_receipts(actor_id,route,idempotency_key,request_hash,result,authorization_hash) VALUES($1,$2,$3,$4,$5,$6)',[actor.id,'commands',key,hash,JSON.stringify(serialized),await authorizationFingerprint()]);return serialized;
  });
}
