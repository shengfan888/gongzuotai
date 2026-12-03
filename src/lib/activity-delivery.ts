import {ensureListContext,listQuery,listSourceIds} from './paging';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { audit,assertAssetAvailable,assetLineageAvailableSql,projectAccess } from './access';
import { resourceProjectScope } from './resources-project-scope';
import { Actor,CommandContext,DomainError,expectedRevision,invariant,Payload,Sql } from './contracts';

const uuid=z.string().uuid(),text=z.string().trim().min(1).max(5000);
const date=z.string().datetime();
const restrictedAsset=(a:Payload)=>a.status==='active'&&a.upload_completed!==false&&a.scan_status==='ready'&&a.rights_confirmed&&['photo','delivery'].includes(a.purpose)&&['private','project'].includes(a.visibility)&&!!a.project_id;
const ownParticipant=(alias='p',person='s',user='$1')=>`(${alias}.account_user_id=${user} OR (${alias}.registered_by=${user} AND ${person}.owner_user_id=${user})) AND (${person}.age_band<>'child' OR ${person}.guardian_consent)`;

async function organizer(db:Sql,actor:Actor,projectId:string) {
  const p=await projectAccess(db,actor,projectId);
  invariant(p&&(actor.role==='ops'||(actor.role==='client'&&(p.created_by===actor.id||['owner','editor'].includes(p.member_role)))),'发布活动通知和资料需要项目负责人或编辑权限。','FORBIDDEN',403);return p;
}
async function delivery(db:Sql,id:string,lock=false) {const row=(await db.query(`SELECT * FROM activity_deliveries WHERE id=$1${lock?' FOR UPDATE':''}`,[id])).rows[0];invariant(row,'活动资料不存在或不可访问。','NOT_FOUND',404);return row;}
async function assertAvailable(db:Sql,item:Payload) {
  invariant(item.status==='published'&&(!item.expires_at||new Date(item.expires_at)>new Date()),'活动通知或资料已撤回或到期。','NOT_FOUND',404);
  if(item.kind==='material'){const asset=(await db.query('SELECT * FROM media_assets WHERE id=$1',[item.asset_id])).rows[0];invariant(asset&&asset.project_id===item.project_id&&restrictedAsset(asset),'这份活动资料已停止提供。','NOT_FOUND',404);await assertAssetAvailable(db,asset);}
}

/** Recheck current file and grant state, rather than trusting a cached workspace entry. */
export async function canReadDeliveredAsset(db:Sql,actor:Actor|null,asset:Payload):Promise<boolean> {
  if(!actor||!asset?.id||!restrictedAsset(asset))return false;try{await assertAssetAvailable(db,asset);}catch(error){if(error instanceof DomainError)return false;throw error;}
  const row=(await db.query(`SELECT 1 FROM media_assets a JOIN activity_deliveries d ON d.asset_id=a.id AND d.project_id=a.project_id
    JOIN activity_delivery_recipients r ON r.delivery_id=d.id JOIN participations p ON p.id=r.participation_id AND p.project_id=d.project_id
    JOIN person_profiles s ON s.id=p.person_id JOIN project_members m ON m.project_id=d.project_id AND m.user_id=$2 AND m.status='active' AND (m.expires_at IS NULL OR m.expires_at>now())
    JOIN users u ON u.id=$2 AND u.status='active'
    WHERE a.id=$1 AND a.status='active' AND a.upload_completed=true AND a.scan_status='ready' AND a.rights_confirmed AND a.purpose IN ('photo','delivery') AND a.visibility IN ('private','project')
      AND d.kind='material' AND d.status='published' AND (d.expires_at IS NULL OR d.expires_at>now()) AND p.registration_state='confirmed'
      AND ${ownParticipant('p','s','$2')} LIMIT 1`,[asset.id,actor.id])).rows[0];
  return !!row;
}

export async function handleActivityDelivery(action:string,payload:Payload,ctx:CommandContext):Promise<any|undefined> {
  const {db,actor}=ctx;
  if(action==='activity.delivery.publish') {
    const p=z.object({project_id:uuid,kind:z.enum(['notice','material']),title:z.string().trim().min(1).max(200),body:z.string().trim().max(5000).default(''),asset_id:uuid.optional(),audience:z.enum(['confirmed','selected']).default('confirmed'),participation_ids:z.array(uuid).min(1).max(500).optional(),manual_notification:z.boolean().default(false),notify_subscribers:z.boolean().default(false),expires_at:date.optional()}).strict().parse(payload);
    await organizer(db,actor,p.project_id);await db.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE',[p.project_id]);invariant(!p.expires_at||new Date(p.expires_at)>new Date(),'资料授权期限需要晚于当前时间。');
    invariant(p.audience==='selected'?!!p.participation_ids:!p.participation_ids,'指定接收人时请选择 selected；全体确认参与人不接受额外名单。');
    if(p.kind==='material') {
      invariant(p.asset_id,'请选择已检查的项目照片或交付资料。');const asset=(await db.query('SELECT * FROM media_assets WHERE id=$1 FOR SHARE',[p.asset_id])).rows[0];
      invariant(asset&&asset.project_id===p.project_id&&restrictedAsset(asset),'只能发布同项目、已检查并授权的受限照片或交付资料。','ASSET_NOT_DELIVERABLE',422);await assertAssetAvailable(db,asset);
      invariant(asset.owner_id===actor.id||actor.role==='ops'||asset.visibility==='project','无权扩大他人私有文件的接收范围。','FORBIDDEN',403);
    }else {invariant(!p.asset_id,'通知不能附带未授权文件，请使用资料发布。');invariant(p.body,'请填写通知内容。');}
    const ids=p.participation_ids?[...new Set(p.participation_ids)]:null;const recipients=(await db.query("SELECT id FROM participations WHERE project_id=$1 AND registration_state='confirmed' AND ($2::uuid[] IS NULL OR id=ANY($2::uuid[])) ORDER BY created_at,id FOR SHARE",[p.project_id,ids])).rows;
    invariant(recipients.length,'当前范围内没有已确认的参与者。');if(ids)invariant(recipients.length===ids.length,'指定名单包含其他项目、已取消或尚未确认的人员。');
    const id=randomUUID();const result=(await db.query('INSERT INTO activity_deliveries(id,project_id,kind,title,body,asset_id,audience,expires_at,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *',[id,p.project_id,p.kind,p.title,p.body,p.asset_id??null,p.audience,p.expires_at??null,actor.id])).rows[0];
    for(const recipient of recipients)await db.query('INSERT INTO activity_delivery_recipients(delivery_id,participation_id,notification_state) VALUES($1,$2,$3)',[id,recipient.id,p.manual_notification?'manual_pending':'not_requested']);
    if(p.manual_notification)await db.query("INSERT INTO outbox_events(id,event_type,object_id,payload,status) VALUES($1,'activity.delivery.manual_notification',$2,$3,'manual_required')",[randomUUID(),id,JSON.stringify({project_id:p.project_id,delivery_id:id,recipient_count:recipients.length,delivery:'manual_required'})]);
    if(p.notify_subscribers)await db.query("INSERT INTO outbox_events(id,event_type,object_id,payload,status) VALUES($1,'activity.delivery.notification',$2,$3,'pending')",[randomUUID(),id,JSON.stringify({project_id:p.project_id,delivery_id:id})]);
    await audit(db,actor,action,id,{project_id:p.project_id,kind:p.kind,recipient_count:recipients.length});return {...result,recipient_count:recipients.length,notice:'内容已在活动页可见；手工渠道状态与参加者确认收到分别记录。'};
  }
  if(action==='activity.delivery.revoke') {
    const p=z.object({id:uuid,expected_revision:z.number().int(),reason:text}).strict().parse(payload);const item=await delivery(db,p.id,true);await organizer(db,actor,item.project_id);expectedRevision(item.revision,p.expected_revision);invariant(item.status==='published','此活动通知或资料已经撤回。');
    const result=(await db.query("UPDATE activity_deliveries SET status='revoked',revoked_by=$2,revoked_at=now(),revoke_reason=$3,revision=revision+1 WHERE id=$1 RETURNING *",[item.id,actor.id,p.reason])).rows[0];await audit(db,actor,action,item.id,{reason:p.reason});return result;
  }
  if(action==='activity.delivery.ack') {
    const p=z.object({id:uuid,participation_id:uuid}).strict().parse(payload);const item=await delivery(db,p.id,true);await assertAvailable(db,item);
    const recipient=(await db.query(`SELECT r.* FROM activity_delivery_recipients r JOIN participations p ON p.id=r.participation_id AND p.project_id=$3 JOIN person_profiles s ON s.id=p.person_id JOIN project_members m ON m.project_id=p.project_id AND m.user_id=$4 AND m.status='active' AND (m.expires_at IS NULL OR m.expires_at>now())
      WHERE r.delivery_id=$1 AND r.participation_id=$2 AND p.registration_state='confirmed' AND ${ownParticipant('p','s','$4')} FOR UPDATE OF r`,[p.id,p.participation_id,item.project_id,actor.id])).rows[0];
    invariant(recipient,'只能确认本人或获授权同行人的活动内容。','FORBIDDEN',403);if(recipient.received_at)return {delivery_id:p.id,participation_id:p.participation_id,received_at:recipient.received_at,revision:recipient.revision};
    const result=(await db.query('UPDATE activity_delivery_recipients SET received_at=now(),received_by=$3,revision=revision+1 WHERE delivery_id=$1 AND participation_id=$2 RETURNING delivery_id,participation_id,received_at,revision',[p.id,p.participation_id,actor.id])).rows[0];await audit(db,actor,action,p.id,{participation_id:p.participation_id,meaning:'received_only'});return {...result,notice:'仅记录收到，不表示同意变更、签约或购买报告。'};
  }
  if(action==='activity.delivery.notification') {
    const p=z.object({id:uuid,participation_id:uuid,expected_revision:z.number().int(),state:z.enum(['manual_pending','manual_reported_delivered','manual_failed']),note:text}).strict().parse(payload);const item=await delivery(db,p.id,true);await organizer(db,actor,item.project_id);await assertAvailable(db,item);
    const recipient=(await db.query('SELECT * FROM activity_delivery_recipients WHERE delivery_id=$1 AND participation_id=$2 FOR UPDATE',[p.id,p.participation_id])).rows[0];invariant(recipient,'接收记录不存在。','NOT_FOUND',404);expectedRevision(recipient.revision,p.expected_revision);
    const result=(await db.query('UPDATE activity_delivery_recipients SET notification_state=$3,notification_note=$4,notification_updated_by=$5,notification_updated_at=now(),revision=revision+1 WHERE delivery_id=$1 AND participation_id=$2 RETURNING *',[p.id,p.participation_id,p.state,p.note,actor.id])).rows[0];await audit(db,actor,action,p.id,{participation_id:p.participation_id,state:p.state,note:p.note});return result;
  }
  return undefined;
}

export async function readActivityDelivery(db:Sql,actor:Actor,projectId?:string):Promise<Record<string,unknown>> {
 db=ensureListContext(db,actor);
  const managerSql="($2::boolean OR ($4::boolean AND (pr.created_by=$3 OR pm.role IN ('owner','editor'))))";
  const ownSql=`EXISTS(SELECT 1 FROM activity_delivery_recipients ar JOIN participations p ON p.id=ar.participation_id AND p.project_id=d.project_id JOIN person_profiles s ON s.id=p.person_id WHERE ar.delivery_id=d.id AND p.registration_state='confirmed' AND ${ownParticipant('p','s','$3')})`;
  const assetsSql=`(d.kind='notice' OR (a.id IS NOT NULL AND a.project_id=d.project_id AND a.status='active' AND a.upload_completed=true AND a.scan_status='ready' AND a.rights_confirmed AND a.purpose IN ('photo','delivery') AND a.visibility IN ('private','project') AND ${assetLineageAvailableSql('a')}))`;
  const args=[projectId??null,actor.role==='ops',actor.id,actor.role==='client'];
  const rows=(await listQuery(db,'activityDeliveries',`SELECT d.*,a.original_name AS asset_name,a.mime_type AS asset_mime_type,${managerSql} AS can_manage,
      ${assetsSql} AND d.status='published' AND (d.expires_at IS NULL OR d.expires_at>now()) AS available
    FROM activity_deliveries d JOIN projects pr ON pr.id=d.project_id LEFT JOIN project_members pm ON pm.project_id=pr.id AND pm.user_id=$3 AND pm.status='active' AND (pm.expires_at IS NULL OR pm.expires_at>now()) LEFT JOIN media_assets a ON a.id=d.asset_id
    WHERE ${resourceProjectScope(actor,'pr','$3')} AND ($1::uuid IS NULL OR d.project_id=$1) AND (${managerSql} OR (pm.user_id IS NOT NULL AND d.status='published' AND (d.expires_at IS NULL OR d.expires_at>now()) AND ${assetsSql} AND ${ownSql})) ORDER BY d.created_at DESC LIMIT 100`,args)).rows;
  for(let index=rows.length-1;index>=0;index--){const item=rows[index];if(item.kind!=='material')continue;const asset=(await db.query('SELECT * FROM media_assets WHERE id=$1',[item.asset_id])).rows[0];try{await assertAssetAvailable(db,asset);}catch(error){if(!(error instanceof DomainError))throw error;if(item.can_manage)item.available=false;else rows.splice(index,1);}}
  const activityDeliveries=rows.map(row=>row.can_manage?row:{id:row.id,project_id:row.project_id,kind:row.kind,title:row.title,body:row.body,asset_id:row.asset_id,asset_name:row.asset_name,asset_mime_type:row.asset_mime_type,status:row.status,expires_at:row.expires_at,created_at:row.created_at,revision:row.revision,can_manage:false,available:row.available});
  const managed=await listSourceIds(db,'activityDeliveries','id','can_manage'),ids=await listSourceIds(db,'activityDeliveries');
  const activityDeliveryRecipients=ids.length?(await listQuery(db,'activityDeliveryRecipients',`SELECT r.delivery_id,r.participation_id,s.name,r.notification_state,r.notification_note,r.notification_updated_at,r.received_at,r.revision,
    (p.registration_state='confirmed' AND ${ownParticipant('p','s','$3')}) AS can_ack
    FROM activity_delivery_recipients r JOIN participations p ON p.id=r.participation_id JOIN person_profiles s ON s.id=p.person_id
    WHERE r.delivery_id=ANY($1::uuid[]) AND (r.delivery_id=ANY($2::uuid[]) OR (p.registration_state='confirmed' AND ${ownParticipant('p','s','$3')})) ORDER BY r.created_at`,[ids,managed,actor.id])).rows:[];
  return {activityDeliveries,activityDeliveryRecipients};
}
