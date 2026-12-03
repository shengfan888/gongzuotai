import { randomUUID } from 'node:crypto';
import { getDatabase } from '../src/lib/db';
import { appMode } from '../src/lib/config';

const args=process.argv.slice(2);
const value=(key:string)=>args[args.indexOf(key)+1];
const userId=args.includes('--user-id')?value('--user-id'):'';
const role=args.includes('--role')?value('--role'):'ops';
if(!/^[0-9a-f-]{36}$/i.test(userId)||!['ops','finance','expert'].includes(role))throw new Error('用法：npm run operator:grant -- --user-id 已验证用户UUID [--role ops|finance|expert]');
const db=await getDatabase();
try{
  await db.transaction(async tx=>{
    const user=(await tx.query('SELECT * FROM users WHERE id=$1 FOR UPDATE',[userId])).rows[0];
    if(!user||user.status!=='active'||!user.phone_verified_at)throw new Error('只可授予已完成手机号验证的有效账户。');
    if(appMode()==='live'&&user.is_demo)throw new Error('正式环境不能授权演示账户。');
    let org=(await tx.query("SELECT id FROM organizations WHERE kind='operator' AND is_demo=$1 ORDER BY created_at LIMIT 1",[user.is_demo])).rows[0];
    if(!org){org={id:randomUUID()};await tx.query("INSERT INTO organizations(id,name,kind,is_demo) VALUES($1,'晟帆国旅运营','operator',$2)",[org.id,user.is_demo]);}
    const permissions=role==='finance'?['project.finance','finance.cost.read','finance.cost.write']:role==='ops'?[...(args.includes('--cms-edit')?['cms.edit']:[]),...(args.includes('--cms-publish')?['cms.publish']:[]),...(args.includes('--cms-review')?['cms.review']:[]),...(args.includes('--sensitive-review')?['asset.sensitive.review','service.sensitive.read']:[]),...(args.includes('--restricted-review')?['project.restricted.read']:[]),...(args.includes('--private-requirements')?['project.private_requirements']:[]),...(args.includes('--anonymous-review')?['feedback.identity.read']:[])]:[];
    if(role==='ops'&&args.includes('--wecom-manage'))permissions.push('integration.wecom.manage');
    if(role==='ops'&&(args.includes('--project-contact-read')||args.includes('--project-contact-write')))permissions.push('project.contact.read');
    if(role==='ops'&&args.includes('--project-contact-write'))permissions.push('project.contact.write');
    await tx.query('UPDATE users SET role=$2,org_id=$3,permissions=$4,personal_org_id=COALESCE(personal_org_id,CASE WHEN role=\'client\' THEN org_id ELSE NULL END) WHERE id=$1',[userId,role,org.id,permissions]);
    await tx.query("INSERT INTO org_memberships(org_id,user_id,role) VALUES($1,$2,$3) ON CONFLICT(org_id,user_id) DO UPDATE SET role=$3,status='active'",[org.id,userId,role]);
    await tx.query('DELETE FROM sessions WHERE user_id=$1',[userId]);
    await tx.query('INSERT INTO audit_events(id,actor_id,action,object_id,details) VALUES($1,NULL,$2,$3,$4)',[randomUUID(),'operator.cli.grant',userId,JSON.stringify({role,via:'trusted_server_console'})]);
  });
  console.log(`岗位已授予：${role}。原会话已撤销，请重新验证登录。`);
}finally{await db.close();}
