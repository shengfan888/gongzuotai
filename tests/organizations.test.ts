import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createDatabase } from '../src/lib/db';
import { projectAccess } from '../src/lib/access';
import { handleOrganizations, readOrganizations } from '../src/lib/organizations';
import type { Actor, Payload } from '../src/lib/contracts';

test('customer organization invitations require acceptance, lose access on revocation or expiry, and never grant project access',async()=>{
  const db=await createDatabase({memory:true});
  try {
    const actor=(name:string):Actor=>({id:randomUUID(),name,role:'client',org_id:null,permissions:[],is_demo:true});
    const owner=actor('组织负责人'),invited=actor('受邀管理员'),other=actor('另一位客户');
    for(const a of [owner,invited,other])await db.query("INSERT INTO users(id,name,role,phone_verified_at,is_demo) VALUES($1,$2,'client',now(),true)",[a.id,a.name]);
    const call=(a:Actor,action:string,payload:Payload)=>db.transaction(tx=>handleOrganizations(action,payload,{db:tx,actor:a,now:new Date().toISOString()}));
    let org=await call(owner,'organization.create',{name:'客户企业空间'});owner.org_id=org.id;invited.org_id=org.id;
    assert.deepEqual((await readOrganizations(db,invited)).customer_organizations,[],'org_id alone never grants membership');
    const brand=randomUUID();await db.query("INSERT INTO media_assets(id,owner_id,org_id,visibility,scan_status,rights_confirmed,purpose,original_name,storage_key,mime_type,byte_size,source_hash,is_demo) VALUES($1,$2,$3,'private','ready',true,'brand','private-brand.png',$4,'image/png',100,'test-brand-hash',true)",[brand,owner.id,org.id,`brand/${brand}.png`]);
    org=await call(owner,'organization.update',{org_id:org.id,expected_revision:org.revision,name:'客户企业品牌',brand_asset_id:brand});
    assert.equal(org.brand_asset_id,brand);assert.equal('storage_key' in org,false);
    let invitation=await call(owner,'organization.invite',{org_id:org.id,target_user_id:invited.id,role:'manager',expires_at:'2099-12-31T23:59:59Z'});
    assert.equal((await db.query('SELECT 1 FROM org_memberships WHERE org_id=$1 AND user_id=$2',[org.id,invited.id])).rows.length,0);
    assert.equal(((await readOrganizations(db,invited)).my_organization_invitations as Payload[]).length,1);
    await assert.rejects(call(other,'organization.invitation.accept',{invitation_id:invitation.id,expected_revision:invitation.revision}),/指定账号/);
    await call(invited,'organization.invitation.accept',{invitation_id:invitation.id,expected_revision:invitation.revision});
    assert.equal(((await readOrganizations(db,invited)).customer_organizations as Payload[]).length,1);
    const projectId=randomUUID();await db.query("INSERT INTO projects(id,customer_org_id,created_by,owner_id,name,business_line,scenario,target_headcount) VALUES($1,$2,$3,$3,'组织客户的独立项目','corporate_event','team',20)",[projectId,org.id,owner.id]);
    await assert.rejects(projectAccess(db,invited,projectId),/不可访问/);
    assert.equal((await db.query('SELECT 1 FROM project_members WHERE project_id=$1',[projectId])).rows.length,0);
    await assert.rejects(call(invited,'organization.invite',{org_id:org.id,target_user_id:other.id,role:'owner',expires_at:'2099-12-31T23:59:59Z'}),/管理员只能/);
    await assert.rejects(call(owner,'organization.member.revoke',{org_id:org.id,user_id:owner.id,expected_revision:1,reason:'尝试删除最后负责人'}),/最后一名/);
    const delegated=await call(invited,'organization.invite',{org_id:org.id,target_user_id:other.id,role:'member',expires_at:'2099-12-31T23:59:59Z'});
    await call(owner,'organization.member.revoke',{org_id:org.id,user_id:invited.id,expected_revision:1,reason:'组织工作交接完成'});
    assert.deepEqual((await readOrganizations(db,invited)).customer_organizations,[]);
    await assert.rejects(call(invited,'organization.update',{org_id:org.id,expected_revision:org.revision,name:'旧身份越权修改'}),/有效的负责人或管理员/);
    assert.deepEqual((await readOrganizations(db,other)).my_organization_invitations,[]);
    await assert.rejects(call(other,'organization.invitation.accept',{invitation_id:delegated.id,expected_revision:delegated.revision}),/邀请人的组织管理资格已失效/);
    invitation=await call(owner,'organization.invite',{org_id:org.id,target_user_id:invited.id,role:'manager',expires_at:'2099-12-31T23:59:59Z',member_expires_at:'2099-06-01T00:00:00Z'});
    await call(invited,'organization.invitation.accept',{invitation_id:invitation.id,expected_revision:invitation.revision});
    await db.query("UPDATE org_memberships SET expires_at='2000-01-01T00:00:00Z' WHERE org_id=$1 AND user_id=$2",[org.id,invited.id]);
    assert.deepEqual((await readOrganizations(db,invited)).customer_organizations,[]);
    await assert.rejects(call(invited,'organization.update',{org_id:org.id,expected_revision:org.revision,name:'已到期成员修改'}),/有效的负责人或管理员/);
    assert.deepEqual((await readOrganizations(db,null)).customer_organizations,[]);
  } finally {await db.close();}
});
