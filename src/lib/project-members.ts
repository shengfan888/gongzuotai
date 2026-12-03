import {ensureListContext,listQuery,listSourceIds} from './paging';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { type Sql,type Actor,type Payload,type CommandContext,invariant,requireRole,expectedRevision } from './contracts';
import { projectAccess,audit } from './access';
const uuid=z.string().uuid(),role=z.enum(['editor','client','supplier','participant','expert']);
export async function handleProjectMembers(action:string,payload:Payload,ctx:CommandContext){
 const {db,actor}=ctx;
 if(action==='project.invite'){
  requireRole(actor,['ops']);const p=z.object({project_id:uuid,user_id:uuid,role,expires_at:z.string().datetime(),member_expires_at:z.string().datetime().optional()}).strict().parse(payload);const project=await projectAccess(db,actor,p.project_id,'write');
  invariant(new Date(p.expires_at)>new Date()&&(!p.member_expires_at||new Date(p.member_expires_at)>new Date()),'邀请与成员有效期须晚于当前时间。');invariant(p.user_id!==project.created_by,'项目创建人已拥有项目权限。');
  const user=(await db.query("SELECT id,org_id FROM users WHERE id=$1 AND status='active' AND phone_verified_at IS NOT NULL",[p.user_id])).rows[0];invariant(user,'请选择已验证的有效账号。');
  const row=(await db.query('INSERT INTO project_invitations(id,project_id,target_user_id,invited_by,role,party_org_id,expires_at,member_expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',[randomUUID(),p.project_id,p.user_id,actor.id,p.role,user.org_id,p.expires_at,p.member_expires_at??null])).rows[0];await audit(db,actor,action,row.id,{project_id:p.project_id});return row;
 }
 if(action==='project.invitation.accept'||action==='project.invitation.revoke'){
  const p=z.object({id:uuid,expected_revision:z.number().int()}).strict().parse(payload);const row=(await db.query('SELECT * FROM project_invitations WHERE id=$1 FOR UPDATE',[p.id])).rows[0];invariant(row,'邀请不存在。','NOT_FOUND',404);expectedRevision(row.revision,p.expected_revision);invariant(row.status==='pending','邀请已被处理。');
  if(action.endsWith('accept')){invariant(actor.id===row.target_user_id,'邀请只能由指定账户接受。','FORBIDDEN',403);invariant(new Date(row.expires_at)>new Date()&&(!row.member_expires_at||new Date(row.member_expires_at)>new Date()),'邀请或授权已到期。');invariant((await db.query("SELECT 1 FROM users WHERE id=$1 AND role='ops' AND status='active'",[row.invited_by])).rows.length,'邀请人已失去授权资格。');await db.query("INSERT INTO project_members(project_id,user_id,party_org_id,role,expires_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT(project_id,user_id) DO UPDATE SET role=$4,party_org_id=$3,expires_at=$5,status='active',revision=project_members.revision+1",[row.project_id,actor.id,row.party_org_id,row.role,row.member_expires_at]);}
  else{requireRole(actor,['ops']);await projectAccess(db,actor,row.project_id,'write');}
  const state=action.endsWith('accept')?'accepted':'revoked';await db.query('UPDATE project_invitations SET status=$2,revision=revision+1 WHERE id=$1',[row.id,state]);await audit(db,actor,action,row.id,{project_id:row.project_id});return {id:row.id,status:state};
 }
 if(action==='project.member.expiry'){
  requireRole(actor,['ops']);const p=z.object({project_id:uuid,user_id:uuid,expected_revision:z.number().int(),expires_at:z.string().datetime().nullable(),reason:z.string().min(5).max(2000)}).strict().parse(payload);const project=await projectAccess(db,actor,p.project_id,'write');invariant(p.user_id!==project.created_by&&p.user_id!==project.owner_id,'创建人或当前负责人需先交接。');const row=(await db.query('SELECT * FROM project_members WHERE project_id=$1 AND user_id=$2 FOR UPDATE',[p.project_id,p.user_id])).rows[0];invariant(row,'成员不存在。');expectedRevision(row.revision,p.expected_revision);await db.query('UPDATE project_members SET expires_at=$3,revision=revision+1 WHERE project_id=$1 AND user_id=$2',[p.project_id,p.user_id,p.expires_at]);await audit(db,actor,action,p.project_id,{user_id:p.user_id,expires_at:p.expires_at,reason:p.reason});return {user_id:p.user_id,expires_at:p.expires_at};
 }
}
export async function readProjectMemberships(db:Sql,actor:Actor,projectId?:string){
 db=ensureListContext(db,actor);
 const invitations=(await listQuery(db,'projectInvitations',"SELECT i.*,p.name AS project_name FROM project_invitations i JOIN projects p ON p.id=i.project_id WHERE (target_user_id=$1 OR ($2::boolean AND ($3::uuid IS NULL OR i.project_id=$3))) ORDER BY i.created_at DESC LIMIT 100",[actor.id,actor.role==='ops',projectId??null])).rows;
 let members:Payload[]=[];if(projectId&&actor.role==='ops'){await projectAccess(db,actor,projectId);members=(await listQuery(db,'projectMembers',"SELECT m.*,u.name,(m.status='active' AND (m.expires_at IS NULL OR m.expires_at>now())) AS effective FROM project_members m JOIN users u ON u.id=m.user_id WHERE m.project_id=$1 ORDER BY u.name",[projectId])).rows;}
 return {projectInvitations:invitations,projectMembers:members};
}
