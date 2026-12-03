import {createHash,createHmac,randomBytes,randomUUID,scryptSync,timingSafeEqual} from 'node:crypto';
import {z} from 'zod';
import {appSecret} from './config';
import {assetAccess,assertAssetAvailable,audit,projectAccess} from './access';
import {availableContexts,userProjection} from './auth';
import {type Actor,type Sql,type Payload,type CommandContext,DomainError,expectedRevision,invariant} from './contracts';

const uuid=z.string().uuid();
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
const tokenFor=(row:Payload)=>createHmac('sha256',appSecret()).update(`project-progress:v1:${row.id}:${row.project_id}:${row.token_version}`).digest('base64url');
const passcode=z.string().trim().min(6,'访问码至少 6 个字符。').max(40);
const shareFields={
 title:z.string().trim().min(2).max(120),
 customer_note:z.string().trim().max(2000).default(''),
 customer_tasks:z.array(z.string().trim().min(1).max(200)).max(20).default([]),
 include_financial:z.boolean().default(false),
 asset_ids:z.array(uuid).max(30).default([]),
 expires_at:z.string().datetime({offset:true}),
 access_code:passcode.optional(),
 acknowledged_external_sharing:z.literal(true),
};
function passcodeHash(value:string){const salt=randomBytes(16).toString('hex');return `${salt}:${scryptSync(value,salt,32).toString('hex')}`;}
function matchesPasscode(value:string,stored:string){const [salt,digest]=stored.split(':');const got=scryptSync(value,salt,32),expected=Buffer.from(digest,'hex');return got.length===expected.length&&timingSafeEqual(got,expected);}
function canManage(actor:Actor,project:Payload){
 return ['ops','client'].includes(actor.role)&&(project.created_by===actor.id||project.owner_id===actor.id||(actor.role==='client'&&actor.org_id===project.customer_org_id&&['owner','client'].includes(project.member_role))||actor.permissions.includes('project.share.manage'));
}
async function manager(db:Sql,actor:Actor,projectId:string,write=false){const project=await projectAccess(db,actor,projectId,write?'write':'read');invariant(canManage(actor,project),'只有项目发起人、当前负责人或明确授权人员可以管理客户进度分享。','FORBIDDEN',403);return project;}
function safeRecord(row:Payload){return {id:row.id,project_id:row.project_id,title:row.title,customer_note:row.customer_note,customer_tasks:row.customer_tasks,include_financial:row.include_financial,asset_ids:row.asset_ids,has_access_code:!!row.passcode_hash,expires_at:row.expires_at,status:row.status==='active'&&new Date(row.expires_at).getTime()<=Date.now()?'expired':row.status,revision:row.revision,created_at:row.created_at,updated_at:row.updated_at};}
async function validateAssets(db:Sql,actor:Actor,projectId:string,ids:string[]){
 invariant(new Set(ids).size===ids.length,'请勿重复选择附件。');
 for(const id of ids){const asset=await assetAccess(db,actor,id);invariant(asset.project_id===projectId&&['photo','delivery'].includes(asset.purpose)&&asset.review_state==='approved'&&asset.scan_status==='ready'&&asset.rights_confirmed,'分享附件须是本项目已核准且授权清楚的照片或交付资料，证件、合同与财务凭据不能通过此入口开放。','SHARE_ASSET_DENIED',403);}
}

export async function handleProjectProgressShares(action:string,payload:Payload,ctx:CommandContext){
 if(!action.startsWith('project.share.'))return undefined;
 const {db,actor}=ctx;
 if(action==='project.share.create'){
  const p=z.object({project_id:uuid,...shareFields}).strict().parse(payload);
  await manager(db,actor,p.project_id,true);validateExpiry(p.expires_at);
  invariant(!p.include_financial||p.access_code,'分享收款摘要时请设置访问码。','SHARE_ACCESS_CODE_REQUIRED',422);
  await validateAssets(db,actor,p.project_id,p.asset_ids);
  const active=Number((await db.query("SELECT count(*)::int AS n FROM project_progress_shares WHERE project_id=$1 AND status='active' AND expires_at>now()",[p.project_id])).rows[0].n);
  invariant(active<20,'此项目已有 20 个有效分享，请先撤回不再使用的链接。');
  const row={id:randomUUID(),project_id:p.project_id,token_version:1};
  const saved=(await db.query(`INSERT INTO project_progress_shares(id,project_id,token_hash,title,customer_note,customer_tasks,include_financial,asset_ids,passcode_hash,expires_at,created_by,created_role,created_org_id)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,[row.id,row.project_id,hash(tokenFor(row)),p.title,p.customer_note,JSON.stringify(p.customer_tasks),p.include_financial,p.asset_ids,p.access_code?passcodeHash(p.access_code):null,p.expires_at,actor.id,actor.role,actor.org_id])).rows[0];
  await audit(db,actor,action,row.id,{project_id:row.project_id,include_financial:p.include_financial,asset_count:p.asset_ids.length});
  // Command receipts persist this DTO. Obtain the bearer link only through the authorized no-store GET.
  return safeRecord(saved);
 }
 if(action==='project.share.update'){
  const p=z.object({id:uuid,expected_revision:z.number().int(),...shareFields}).strict().parse(payload);
  const reference=(await db.query('SELECT project_id FROM project_progress_shares WHERE id=$1',[p.id])).rows[0];invariant(reference,'分享不存在。','NOT_FOUND',404);
  await manager(db,actor,reference.project_id,true);
  const old=(await db.query('SELECT * FROM project_progress_shares WHERE id=$1 FOR UPDATE',[p.id])).rows[0];expectedRevision(old.revision,p.expected_revision);invariant(old.status==='active','此分享已撤回，请建立新链接。');validateExpiry(p.expires_at);
  invariant(!p.include_financial||p.access_code||old.passcode_hash,'分享收款摘要时请设置访问码。','SHARE_ACCESS_CODE_REQUIRED',422);
  await validateAssets(db,actor,old.project_id,p.asset_ids);
  const row=(await db.query(`UPDATE project_progress_shares SET title=$2,customer_note=$3,customer_tasks=$4,include_financial=$5,asset_ids=$6,passcode_hash=$7,expires_at=$8,failed_attempts=0,blocked_until=NULL,revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *`,[old.id,p.title,p.customer_note,JSON.stringify(p.customer_tasks),p.include_financial,p.asset_ids,p.access_code?passcodeHash(p.access_code):old.passcode_hash,p.expires_at])).rows[0];
  await audit(db,actor,action,row.id,{include_financial:p.include_financial,asset_count:p.asset_ids.length});return safeRecord(row);
 }
 if(action==='project.share.revoke'||action==='project.share.rotate'){
  const p=z.object({id:uuid,expected_revision:z.number().int()}).strict().parse(payload);
  const reference=(await db.query('SELECT project_id FROM project_progress_shares WHERE id=$1',[p.id])).rows[0];invariant(reference,'分享不存在。','NOT_FOUND',404);await manager(db,actor,reference.project_id,true);
  const old=(await db.query('SELECT * FROM project_progress_shares WHERE id=$1 FOR UPDATE',[p.id])).rows[0];expectedRevision(old.revision,p.expected_revision);
  invariant(old.status==='active','此分享已撤回。');
  const row=action.endsWith('.revoke')?(await db.query("UPDATE project_progress_shares SET status='revoked',revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *",[p.id])).rows[0]:(await db.query('UPDATE project_progress_shares SET token_version=token_version+1,token_hash=$2,failed_attempts=0,blocked_until=NULL,revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *',[p.id,hash(tokenFor({...old,token_version:old.token_version+1}))])).rows[0];
  await audit(db,actor,action,row.id);return safeRecord(row);
 }
 return undefined;
}
function validateExpiry(value:string){const delta=Date.parse(value)-Date.now();invariant(delta>0&&delta<=90*86400000,'有效期须在未来 90 天以内。','INVALID_EXPIRY',422);}

export async function readProjectProgressShares(db:Sql,actor:Actor,projectId:string,offset=0){
 const project=await manager(db,actor,projectId);
 invariant(Number.isInteger(offset)&&offset>=0&&offset<=100000,'分页位置无效。');
 const rows=(await db.query('SELECT * FROM project_progress_shares WHERE project_id=$1 ORDER BY created_at DESC,id DESC LIMIT 21 OFFSET $2',[projectId,offset])).rows;
 const assets=(await db.query("SELECT id,original_name,mime_type,count(*) OVER()::int AS total FROM media_assets WHERE project_id=$1 AND status='active' AND upload_completed AND purpose IN ('photo','delivery') AND review_state='approved' AND scan_status='ready' AND rights_confirmed ORDER BY created_at DESC LIMIT 100",[projectId])).rows;
 const visibleAssets:Payload[]=[];for(const asset of assets){try{await assetAccess(db,actor,asset.id);visibleAssets.push({id:asset.id,name:asset.original_name,mime_type:asset.mime_type});}catch(error){if(!(error instanceof DomainError))throw error;}}
 return {project_id:project.id,items:rows.slice(0,20).map(row=>({...safeRecord(row),...(row.status==='active'&&new Date(row.expires_at).getTime()>Date.now()?{path:`/progress/${tokenFor(row)}`}:{})})),page:{offset,has_more:rows.length>20},available_assets:visibleAssets,assets_truncated:Number(assets[0]?.total||0)>100};
}

async function sourceManagerStillAllowed(db:Sql,row:Payload){
 const user=(await db.query("SELECT * FROM users WHERE id=$1 AND status='active'",[row.created_by])).rows[0];invariant(user,'分享链接不可用或已到期。','NOT_FOUND',404);
 const contexts=await availableContexts(db,userProjection(user));
 invariant(contexts.some(context=>context.role===row.created_role&&(context.org_id??null)===(row.created_org_id??null)),'分享链接不可用或已到期。','NOT_FOUND',404);
 const actor:Actor={...userProjection(user),role:row.created_role,org_id:row.created_org_id,permissions:user.role===row.created_role?user.permissions||[]:[]};
 try{return {actor,project:await manager(db,actor,row.project_id)};}catch(error){if(error instanceof DomainError)throw new DomainError(404,'NOT_FOUND','分享链接不可用或已到期。');throw error;}
}
async function publicAccess(db:Sql,token:string,code?:string){
 invariant(/^[A-Za-z0-9_-]{43}$/.test(token),'分享链接不可用或已到期。','NOT_FOUND',404);
 const row=(await db.query("SELECT * FROM project_progress_shares WHERE token_hash=$1 AND status='active' AND expires_at>now()",[hash(token)])).rows[0];invariant(row,'分享链接不可用或已到期。','NOT_FOUND',404);
 invariant(hash(tokenFor(row))===row.token_hash,'分享链接不可用，请联系项目负责人更新链接。','NOT_FOUND',404);
 const source=await sourceManagerStillAllowed(db,row);
 if(row.passcode_hash){
  if(!code)return {row,source,locked:true};
  invariant(!row.blocked_until||new Date(row.blocked_until).getTime()<=Date.now(),'访问码尝试过多，请 15 分钟后重试或联系项目负责人更换链接。','SHARE_RATE_LIMITED',429);
  const parsed=passcode.safeParse(code);
  if(!parsed.success||!matchesPasscode(parsed.data,row.passcode_hash)){
   // This read service is intentionally not wrapped in a transaction: failed attempts must survive the error response.
   await db.query(`UPDATE project_progress_shares SET failed_attempts=CASE WHEN failed_window_at IS NULL OR failed_window_at<now()-interval '15 minutes' THEN 1 ELSE failed_attempts+1 END,
    blocked_until=CASE WHEN failed_window_at>now()-interval '15 minutes' AND failed_attempts>=7 THEN now()+interval '15 minutes' ELSE blocked_until END,
    failed_window_at=CASE WHEN failed_window_at IS NULL OR failed_window_at<now()-interval '15 minutes' THEN now() ELSE failed_window_at END WHERE id=$1`,[row.id]);
   throw new DomainError(403,'SHARE_CODE_INVALID','访问码不正确，请向项目负责人核对。');
  }
  await db.query('UPDATE project_progress_shares SET failed_attempts=0,blocked_until=NULL,failed_window_at=NULL WHERE id=$1',[row.id]);
 }
 return {row,source,locked:false};
}
const stagePresentation:Record<string,[string,string]>={needs_confirmation:['需求确认','核对需求与服务范围'],planning:['方案定制','整理并核对方案安排'],pricing:['费用沟通','核对报价及包含事项'],contracting:['签约安排','完成双方合同手续'],preparing:['服务筹备','逐项落实服务安排'],delivering:['服务进行中','按确认安排提供服务'],reviewing:['交付与回顾','核对成果与后续事项'],closed:['项目已结束','已进入历史记录'],on_hold:['项目暂停','与项目负责人确认后续安排'],cancelled:['项目已取消','与项目负责人核对后续处理']};
const normalStages=['needs_confirmation','planning','pricing','contracting','preparing','delivering','reviewing','closed'];
async function financeSummary(db:Sql,project:Payload){
 const orders=(await db.query("SELECT id,total_minor,currency FROM sales_orders WHERE project_id=$1 AND customer_org_id=$2 AND status<>'cancelled'",[project.id,project.customer_org_id])).rows;
 const ids=orders.map(order=>order.id),currencies=[...new Set(orders.map(order=>order.currency))];
 invariant(currencies.length<=1,'此项目存在不同币种，暂不能合并分享金额摘要。','SHARE_CURRENCY_UNSUPPORTED',422);
 const payments=ids.length?(await db.query(`SELECT p.status,p.amount_minor,COALESCE((SELECT SUM(r.amount_minor) FROM refunds r WHERE r.payment_id=p.id AND r.status='succeeded'),0) AS refunded_minor FROM payments p WHERE p.project_id=$1 AND p.purpose='sales_order' AND p.related_id=ANY($2::uuid[]) AND p.status IN ('pending','processing','succeeded')`,[project.id,ids])).rows:[];
 const total=orders.reduce((n,row)=>n+Number(row.total_minor),0),paid=payments.filter(row=>row.status==='succeeded').reduce((n,row)=>n+Number(row.amount_minor)-Number(row.refunded_minor),0),pending=payments.filter(row=>row.status!=='succeeded').reduce((n,row)=>n+Number(row.amount_minor),0);
 return {currency:currencies[0]||'CNY',agreed_minor:total,verified_net_minor:paid,pending_minor:pending,outstanding_minor:total-paid,has_confirmed_order:orders.length>0};
}
export async function readSharedProjectProgress(db:Sql,token:string,accessCode?:string){
 const {row,source,locked}=await publicAccess(db,token,accessCode);if(locked)return {requires_access_code:true};
 const project=source.project,stage=stagePresentation[project.stage]??['进度待确认','联系项目负责人核对'];
 const index=normalStages.indexOf(project.stage==='on_hold'?project.previous_stage:project.stage);
 const milestones=normalStages.map((value,i)=>({label:stagePresentation[value][0],state:project.stage==='cancelled'?'not_applicable':i<index?'completed':i===index?'current':'upcoming'}));
 const attachments:Payload[]=[];
 for(const id of row.asset_ids){try{const asset=await assetAccess(db,source.actor,id);if(asset.project_id===project.id&&['photo','delivery'].includes(asset.purpose)&&asset.review_state==='approved'&&asset.scan_status==='ready'&&asset.rights_confirmed)attachments.push({id:asset.id,name:asset.original_name,mime_type:asset.mime_type});}catch(error){if(!(error instanceof DomainError))throw error;}}
 return {requires_access_code:false,title:row.title,is_demo:project.is_demo,stage:stage[0],next_step:stage[1],milestones,customer_note:row.customer_note,customer_tasks:row.customer_tasks,attachments,updated_at:new Date(Math.max(new Date(project.updated_at).getTime(),new Date(row.updated_at).getTime())).toISOString(),read_at:new Date().toISOString(),expires_at:row.expires_at,...(row.include_financial?{financial:await financeSummary(db,project)}:{}),notice:'此页面仅供查看进度。浏览不代表接受报价、签署合同、确认付款或同意变更。'};
}
export async function readSharedProgressAsset(db:Sql,token:string,assetId:string,accessCode?:string){
 uuid.parse(assetId);const {row,source,locked}=await publicAccess(db,token,accessCode);invariant(!locked,'请输入访问码后下载资料。','SHARE_CODE_REQUIRED',403);invariant(row.asset_ids.includes(assetId),'文件不在此分享范围内。','NOT_FOUND',404);
 const asset=await assetAccess(db,source.actor,assetId);await assertAssetAvailable(db,asset);
 invariant(asset.project_id===row.project_id&&['photo','delivery'].includes(asset.purpose)&&asset.review_state==='approved'&&asset.scan_status==='ready'&&asset.rights_confirmed,'文件已撤回或不可分享。','NOT_FOUND',404);return asset;
}
