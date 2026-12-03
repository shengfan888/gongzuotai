import {ensureListContext,listQuery,listSourceIds} from './paging';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { audit } from './access';
import { appMode } from './config';
import { type Actor, type CommandContext, type Payload, type Sql, DomainError, expectedRevision, invariant, requireRole } from './contracts';

const uuid=z.string().uuid();
const revision=z.number().int().positive();
const role=z.enum(['owner','manager','member']);
const date=z.string().datetime({offset:true});
const name=z.string().trim().min(1).max(120);
const reason=z.string().trim().min(1).max(2000);
type Row=Record<string,any>;

async function organization(db:Sql,id:string) {
  const row=(await db.query("SELECT id,name,brand_asset_id,revision,is_demo FROM organizations WHERE id=$1 AND kind='customer' FOR UPDATE",[id])).rows[0];
  invariant(row,'客户组织不存在或不可管理。','NOT_FOUND',404);return row;
}
async function membership(db:Sql,orgId:string,userId:string) {
  return (await db.query("SELECT m.* FROM org_memberships m JOIN users u ON u.id=m.user_id WHERE m.org_id=$1 AND m.user_id=$2 AND m.status='active' AND (m.expires_at IS NULL OR m.expires_at>now()) AND u.status='active'",[orgId,userId])).rows[0];
}
async function manager(db:Sql,actor:Actor,orgId:string) {
  requireRole(actor,['client']);
  const item=await organization(db,orgId),member=await membership(db,orgId,actor.id);
  invariant(member&&['owner','manager'].includes(member.role),'需要此组织当前有效的负责人或管理员资格。','FORBIDDEN',403);
  return {item,member};
}
function canGrant(member:Row,targetRole:string) {
  invariant(member.role==='owner'||(member.role==='manager'&&targetRole==='member'),'管理员只能管理普通成员，负责人管理组织岗位。','FORBIDDEN',403);
}
async function verified(db:Sql,userId:string) {
  const row=(await db.query("SELECT id FROM users WHERE id=$1 AND status='active' AND phone_verified_at IS NOT NULL",[userId])).rows[0];
  invariant(row,'请使用对方主动提供的已注册、已验证账户编号。','VERIFIED_ACCOUNT_REQUIRED');
}
function future(value:string|undefined|null,now:string) {
  if(value)invariant(Date.parse(value)>Date.parse(now),'邀请及成员到期时间必须晚于当前时间。');
}
async function keepOwner(db:Sql,orgId:string,target:Row,newRole:string,newExpiry:string|null,revoking=false) {
  if(target.role!=='owner'||(!revoking&&newRole==='owner'&&!newExpiry))return;
  const other=(await db.query("SELECT 1 FROM org_memberships m JOIN users u ON u.id=m.user_id WHERE m.org_id=$1 AND m.user_id<>$2 AND m.role='owner' AND m.status='active' AND m.expires_at IS NULL AND u.status='active' LIMIT 1",[orgId,target.user_id])).rows[0];
  invariant(other,'必须先由另一名成员接受负责人岗位，不能剥夺最后一名有效负责人。','LAST_OWNER');
}
function summary(item:Row,member:Row) {
  return {id:item.id,name:item.name,brand_asset_id:item.brand_asset_id,revision:item.revision,is_demo:item.is_demo,my_role:member.role,membership_revision:member.revision,membership_expires_at:member.expires_at};
}
function inviteDto(row:Row) {
  return {id:row.id,org_id:row.org_id,target_user_id:row.target_user_id,role:row.role,status:row.status,expires_at:row.expires_at,member_expires_at:row.member_expires_at,revision:row.revision,created_at:row.created_at};
}
async function memberDto(db:Sql,orgId:string,userId:string) {
  return (await db.query('SELECT m.org_id,m.user_id,u.name,m.role,m.status,m.expires_at,m.revision,m.joined_at FROM org_memberships m JOIN users u ON u.id=m.user_id WHERE m.org_id=$1 AND m.user_id=$2',[orgId,userId])).rows[0];
}
async function privateBrand(db:Sql,actor:Actor,orgId:string,assetId:string) {
  const asset=(await db.query('SELECT org_id,project_id,purpose,visibility,scan_status,rights_confirmed,mime_type,status,is_demo FROM media_assets WHERE id=$1',[assetId])).rows[0];
  invariant(asset&&asset.org_id===orgId&&!asset.project_id&&asset.purpose==='brand'&&asset.visibility==='private','请选择当前组织的私有品牌图片，不能引用公开或其它项目的原件。','BRAND_ASSET_INVALID');
  invariant(asset.status==='active'&&asset.scan_status==='ready'&&asset.rights_confirmed&&/^image\/(png|jpeg|webp|gif|avif)$/.test(asset.mime_type),'品牌图片尚未通过文件检查或使用权确认。','BRAND_ASSET_INVALID');
  invariant(appMode()!=='live'||(!asset.is_demo&&!actor.is_demo),'正式组织不能使用演示品牌素材。','BRAND_ASSET_INVALID');
}

/** Root dispatch owns the transaction. No command grants project membership or discloses phone lookup data. */
export async function handleOrganizations(action:string,payload:Payload,ctx:CommandContext):Promise<any|undefined> {
  if(!action.startsWith('organization.'))return undefined;
  const {db,actor,now}=ctx;
  if(action==='organization.create') {
    requireRole(actor,['client']);await verified(db,actor.id);const d=z.object({name}).strict().parse(payload);
    const id=randomUUID();const item=(await db.query("INSERT INTO organizations(id,name,kind,is_demo) VALUES($1,$2,'customer',$3) RETURNING id,name,brand_asset_id,revision,is_demo",[id,d.name,actor.is_demo||appMode()!=='live'])).rows[0];
    const member=(await db.query("INSERT INTO org_memberships(org_id,user_id,role) VALUES($1,$2,'owner') RETURNING *",[id,actor.id])).rows[0];
    await audit(db,actor,action,id,{});return summary(item,member);
  }
  if(action==='organization.update') {
    const d=z.object({org_id:uuid,expected_revision:revision,name,brand_asset_id:uuid.nullable().optional()}).strict().parse(payload);const {item,member}=await manager(db,actor,d.org_id);expectedRevision(item.revision,d.expected_revision);
    const brand=d.brand_asset_id===undefined?item.brand_asset_id:d.brand_asset_id;
    if(brand)await privateBrand(db,actor,item.id,brand);
    const updated=(await db.query('UPDATE organizations SET name=$2,brand_asset_id=$3,revision=revision+1 WHERE id=$1 RETURNING id,name,brand_asset_id,revision,is_demo',[item.id,d.name,brand])).rows[0];
    await audit(db,actor,action,item.id,{brand_asset_id:brand});return summary(updated,member);
  }
  if(action==='organization.invite') {
    const d=z.object({org_id:uuid,target_user_id:uuid,role,expires_at:date,member_expires_at:date.nullable().optional()}).strict().parse(payload);const {item,member}=await manager(db,actor,d.org_id);canGrant(member,d.role);future(d.expires_at,now);future(d.member_expires_at,now);
    invariant(d.target_user_id!==actor.id,'不能邀请自己，请由另一名负责人调整岗位。');invariant(d.role!=='owner'||!d.member_expires_at,'负责人岗位不设到期日，请通过交接后撤销处理。');
    await verified(db,d.target_user_id);
    invariant(!(await membership(db,item.id,d.target_user_id)),'此账号已是当前有效成员，请使用成员岗位管理。','ALREADY_MEMBER',409);
    await db.query("UPDATE customer_org_invitations SET status='expired',revision=revision+1 WHERE org_id=$1 AND target_user_id=$2 AND status='pending' AND expires_at<=now()",[item.id,d.target_user_id]);
    invariant(!(await db.query("SELECT 1 FROM customer_org_invitations WHERE org_id=$1 AND target_user_id=$2 AND status='pending'",[item.id,d.target_user_id])).rows.length,'此账号已有待接受邀请，请先撤回原邀请。','INVITATION_PENDING',409);
    const invitation=(await db.query('INSERT INTO customer_org_invitations(id,org_id,target_user_id,role,expires_at,member_expires_at,created_by) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *',[randomUUID(),item.id,d.target_user_id,d.role,d.expires_at,d.member_expires_at??null,actor.id])).rows[0];
    await audit(db,actor,action,invitation.id,{org_id:item.id,role:d.role});return inviteDto(invitation);
  }
  if(['organization.invitation.accept','organization.invitation.reject','organization.invitation.revoke'].includes(action)) {
    const d=z.object({invitation_id:uuid,expected_revision:revision,reason:reason.optional()}).strict().parse(payload);
    // Lock the organization first everywhere so owner transfers and simultaneous invitation acceptance serialize.
    const candidate=(await db.query('SELECT org_id FROM customer_org_invitations WHERE id=$1',[d.invitation_id])).rows[0];invariant(candidate,'组织邀请不存在。','NOT_FOUND',404);
    await organization(db,candidate.org_id);
    const invitation=(await db.query('SELECT * FROM customer_org_invitations WHERE id=$1 FOR UPDATE',[d.invitation_id])).rows[0];expectedRevision(invitation.revision,d.expected_revision);
    invariant(invitation.status==='pending','邀请已处理，请重新载入。','INVITATION_CLOSED',409);
    if(action==='organization.invitation.revoke') {
      const {member}=await manager(db,actor,invitation.org_id);canGrant(member,invitation.role);invariant(d.reason,'请记录撤回邀请的原因。');
    } else {
      invariant(invitation.target_user_id===actor.id,'只有指定账号可以接受或拒绝此邀请。','FORBIDDEN',403);
      if(action==='organization.invitation.accept') {
        await verified(db,actor.id);future(invitation.expires_at,now);future(invitation.member_expires_at,now);
        const inviter=await membership(db,invitation.org_id,invitation.created_by);invariant(inviter&&['owner','manager'].includes(inviter.role),'邀请人的组织管理资格已失效，请联系当前负责人重新邀请。','INVITER_REVOKED',403);canGrant(inviter,invitation.role);
        invariant(!(await membership(db,invitation.org_id,actor.id)),'当前账号已经是有效成员。','ALREADY_MEMBER',409);
        await db.query("INSERT INTO org_memberships(org_id,user_id,role,status,expires_at) VALUES($1,$2,$3,'active',$4) ON CONFLICT(org_id,user_id) DO UPDATE SET role=EXCLUDED.role,status='active',expires_at=EXCLUDED.expires_at,joined_at=now(),revision=org_memberships.revision+1",[invitation.org_id,actor.id,invitation.role,invitation.member_expires_at]);
      }
    }
    const status=action.endsWith('accept')?'accepted':action.endsWith('reject')?'rejected':'revoked';
    const updated=(await db.query('UPDATE customer_org_invitations SET status=$2,decided_at=$3,decision_reason=$4,revision=revision+1 WHERE id=$1 RETURNING *',[invitation.id,status,now,d.reason??null])).rows[0];
    await audit(db,actor,action,invitation.id,{org_id:invitation.org_id,status});return inviteDto(updated);
  }
  if(action==='organization.member.update'||action==='organization.member.revoke') {
    const d=z.object({org_id:uuid,user_id:uuid,expected_revision:revision,role:role.optional(),expires_at:date.nullable().optional(),reason:reason.optional()}).strict().parse(payload);const {item,member}=await manager(db,actor,d.org_id);
    const target=(await db.query("SELECT * FROM org_memberships WHERE org_id=$1 AND user_id=$2 AND status='active' AND (expires_at IS NULL OR expires_at>now()) FOR UPDATE",[item.id,d.user_id])).rows[0];
    invariant(target,'当前有效成员不存在，请重新邀请已到期或已撤销账号。','NOT_FOUND',404);expectedRevision(target.revision,d.expected_revision);canGrant(member,target.role);
    if(action==='organization.member.revoke') {
      invariant(d.reason,'请记录撤销原因。');await keepOwner(db,item.id,target,target.role,target.expires_at,true);
      await db.query("UPDATE org_memberships SET status='revoked',revision=revision+1 WHERE org_id=$1 AND user_id=$2",[item.id,d.user_id]);
    } else {
      invariant(d.role,'请选择成员岗位。');canGrant(member,d.role);const expiry=d.expires_at===undefined?target.expires_at:d.expires_at;future(expiry,now);
      invariant(d.role!=='owner'||!expiry,'负责人岗位不设到期日。');await keepOwner(db,item.id,target,d.role,expiry);
      await db.query('UPDATE org_memberships SET role=$3,expires_at=$4,revision=revision+1 WHERE org_id=$1 AND user_id=$2',[item.id,d.user_id,d.role,expiry]);
    }
    await audit(db,actor,action,item.id,{user_id:d.user_id,role:d.role,reason:d.reason});return memberDto(db,item.id,d.user_id);
  }
  throw new DomainError(400,'UNKNOWN_COMMAND','未识别的客户组织操作。');
}

/** Active organization membership gates metadata; project access remains entirely separate. */
export async function readOrganizations(db:Sql,actor:Actor|null):Promise<Record<string,unknown>> {
 db=ensureListContext(db,actor);
  const empty={customer_organizations:[],organization_members:[],organization_invitations:[],my_organization_invitations:[]};if(!actor)return empty;
  const customer_organizations=(await listQuery(db,'customer_organizations',`SELECT o.id,o.name,
    CASE WHEN a.status='active' AND a.visibility='private' AND a.purpose='brand' AND a.scan_status='ready' AND a.rights_confirmed THEN a.id ELSE NULL END AS brand_asset_id,
    o.revision,o.is_demo,m.role AS my_role,m.revision AS membership_revision,m.expires_at AS membership_expires_at
    FROM organizations o JOIN org_memberships m ON m.org_id=o.id JOIN users u ON u.id=m.user_id LEFT JOIN media_assets a ON a.id=o.brand_asset_id AND a.org_id=o.id
    WHERE o.kind='customer' AND m.user_id=$1 AND m.status='active' AND (m.expires_at IS NULL OR m.expires_at>now()) AND u.status='active'
    ORDER BY o.name`,[actor.id])).rows;
  const managed=(await db.query("SELECT m.org_id FROM org_memberships m JOIN users u ON u.id=m.user_id WHERE m.user_id=$1 AND m.role IN ('owner','manager') AND m.status='active' AND (m.expires_at IS NULL OR m.expires_at>now()) AND u.status='active' ORDER BY m.org_id",[actor.id])).rows.map(m=>m.org_id);
  const organization_members=managed.length?(await listQuery(db,'organization_members',"SELECT m.org_id,m.user_id,u.name,m.role,m.status,m.expires_at,m.revision,m.joined_at FROM org_memberships m JOIN users u ON u.id=m.user_id WHERE m.org_id=ANY($1::uuid[]) AND m.status='active' AND (m.expires_at IS NULL OR m.expires_at>now()) AND u.status='active' ORDER BY m.joined_at",[managed])).rows:[];
  const organization_invitations=managed.length?(await listQuery(db,'organization_invitations','SELECT id,org_id,target_user_id,role,status,expires_at,member_expires_at,revision,created_at FROM customer_org_invitations WHERE org_id=ANY($1::uuid[]) ORDER BY created_at DESC LIMIT 100',[managed])).rows:[];
  const my_organization_invitations=(await listQuery(db,'my_organization_invitations',`SELECT i.id,i.org_id,o.name AS organization_name,i.role,i.expires_at,i.member_expires_at,i.revision
    FROM customer_org_invitations i JOIN organizations o ON o.id=i.org_id JOIN users u ON u.id=i.target_user_id
    JOIN org_memberships inviter ON inviter.org_id=i.org_id AND inviter.user_id=i.created_by
    JOIN users inviter_user ON inviter_user.id=inviter.user_id
    WHERE i.target_user_id=$1 AND i.status='pending' AND i.expires_at>now() AND (i.member_expires_at IS NULL OR i.member_expires_at>now())
      AND u.status='active' AND inviter_user.status='active' AND inviter.status='active' AND (inviter.expires_at IS NULL OR inviter.expires_at>now())
      AND (inviter.role='owner' OR (inviter.role='manager' AND i.role='member')) ORDER BY i.created_at DESC`,[actor.id])).rows;
  return {customer_organizations,organization_members,organization_invitations,my_organization_invitations};
}
