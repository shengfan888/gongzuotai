import { randomUUID, randomBytes, randomInt, createHash, createHmac, createCipheriv, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { type Actor, type Database, type Sql, DomainError, invariant } from './contracts';
import { appSecret, appMode, capabilities } from './config';
export const hashToken = (value: string) => createHash('sha256').update(value).digest('hex');
export function phoneLookup(phone: string) { return createHmac('sha256',appSecret()).update(phone.replace(/[\s-]/g,'')).digest('hex'); }
const codeHash = (id: string, code: string) => createHmac('sha256',appSecret()).update(`${id}:${code}`).digest('hex');
function encryptPhone(phone: string) { const iv=randomBytes(12);const cipher=createCipheriv('aes-256-gcm',createHash('sha256').update(appSecret()).digest(),iv);return [iv.toString('hex'),Buffer.concat([cipher.update(phone,'utf8'),cipher.final()]).toString('hex'),cipher.getAuthTag().toString('hex')].join('.'); }
export function userProjection(row: Record<string,any>): Actor { return {id:row.id,name:row.name,role:row.role,org_id:row.org_id,permissions:row.permissions || [],is_demo:row.is_demo}; }
export async function sessionActor(db: Sql, token?: string | null): Promise<Actor|null> {
  if (!token) return null;
  const user = (await db.query(`SELECT u.*,s.active_role,s.active_org_id FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now() AND u.status='active'`,[hashToken(token)])).rows[0];
  if(!user)return null;
  const allowed=await availableContexts(db,userProjection(user));
  const role=user.active_role||user.role,org=user.active_role?user.active_org_id:user.org_id;
  const selected=allowed.find(c=>c.role===role&&c.org_id===org);
  if(!selected)return null;
  return userProjection({...user,role:selected.role,org_id:selected.org_id,permissions:selected.role===user.role?user.permissions:[]});
}
export async function availableContexts(db:Sql,actor:Actor){
  const user=(await db.query('SELECT id,role,org_id,personal_org_id FROM users WHERE id=$1',[actor.id])).rows[0];
  const customers=(await db.query("SELECT o.id,o.name FROM org_memberships m JOIN organizations o ON o.id=m.org_id WHERE m.user_id=$1 AND m.status='active' AND (m.expires_at IS NULL OR m.expires_at>now()) AND o.kind='customer' ORDER BY o.created_at,o.id",[actor.id])).rows;
  const personal=customers.find(o=>o.id===user.personal_org_id);
  const contexts:{role:Actor['role'];org_id:string|null;label:string}[]=[{role:'client',org_id:personal?.id||null,label:'我的定制项目'},{role:'participant',org_id:null,label:'我的参与活动'}];
  for(const org of customers)if(org.id!==personal?.id)contexts.push({role:'client',org_id:org.id,label:`企业 · ${org.name}`});
  if(['ops','finance','expert'].includes(user.role))contexts.push({role:user.role,org_id:user.org_id,label:user.role==='ops'?'项目运营':user.role==='finance'?'财务工作台':'专家服务'});
  const suppliers=(await db.query("SELECT o.id,o.name FROM supplier_members m JOIN organizations o ON o.id=m.supplier_id WHERE m.user_id=$1 AND m.status='active'",[actor.id])).rows;
  for(const org of suppliers)contexts.push({role:'supplier',org_id:org.id,label:`供应商 · ${org.name}`});
  return contexts;
}
export async function switchContext(db:Database,actor:Actor,token:string,payload:unknown){
  const p=z.object({role:z.enum(['ops','finance','client','supplier','participant','expert']),org_id:z.string().uuid().nullable().optional()}).strict().parse(payload);
  const allowed=await availableContexts(db,actor);const context=allowed.find(c=>c.role===p.role&&(p.org_id===undefined||p.org_id===null||c.org_id===p.org_id));invariant(context,'此账户没有该工作空间的权限。','FORBIDDEN',403);
  await db.transaction(async tx=>{
    if(context.role==='client'&&!context.org_id){await tx.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[actor.id]);const current=(await tx.query("SELECT u.personal_org_id FROM users u JOIN org_memberships m ON m.org_id=u.personal_org_id AND m.user_id=u.id AND m.status='active' AND (m.expires_at IS NULL OR m.expires_at>now()) WHERE u.id=$1",[actor.id])).rows[0];if(current?.personal_org_id)context.org_id=current.personal_org_id;else{const id=randomUUID();await tx.query("INSERT INTO organizations(id,name,kind,is_demo) VALUES($1,$2,'customer',$3)",[id,`${actor.name}的个人空间`,actor.is_demo]);await tx.query("INSERT INTO org_memberships(org_id,user_id,role) VALUES($1,$2,'owner')",[id,actor.id]);await tx.query('UPDATE users SET personal_org_id=$2 WHERE id=$1',[actor.id,id]);context.org_id=id;}}
    await tx.query('UPDATE sessions SET active_role=$2,active_org_id=$3 WHERE token_hash=$1 AND user_id=$4',[hashToken(token),context.role,context.org_id,actor.id]);
  });const original=(await db.query('SELECT role,permissions FROM users WHERE id=$1',[actor.id])).rows[0];return {...actor,role:context.role,org_id:context.org_id,permissions:context.role===original.role?original.permissions:[]};
}
export async function newSession(db: Sql, userId: string) { const token=randomBytes(32).toString('base64url');await db.query('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,$3)',[hashToken(token),userId,new Date(Date.now()+8*3600_000).toISOString()]);return token; }
export async function demoLogin(db: Database, payload: unknown) {
  if (appMode() !== 'demo' || process.env.APP_ENV === 'production') throw new DomainError(404,'NOT_FOUND','此入口不可用。');
  const {user_id} = z.object({user_id:z.string().uuid()}).strict().parse(payload);
  const user=(await db.query('SELECT * FROM users WHERE id=$1 AND is_demo=true AND status=\'active\'',[user_id])).rows[0];
  invariant(user,'演示身份不存在。','NOT_FOUND',404);
  return {user:userProjection(user),token:await newSession(db,user.id)};
}
export async function createChallenge(db: Database, payload: unknown, actor?: Actor|null) {
  const {phone,purpose}=z.object({phone:z.string().regex(/^\+?[0-9]{7,15}$/,'请输入有效联系电话。'),purpose:z.enum(['login','register','change_phone','supplier_invite']).default('login')}).strict().parse(payload);
  if (capabilities().sms === 'disabled') throw new DomainError(503,'SMS_UNAVAILABLE','短信验证尚未开通，请联系服务人员。');
  if(purpose==='change_phone')invariant(actor,'请先登录再更换联系电话。','UNAUTHENTICATED',401);
  const lookup=phoneLookup(phone),id=randomUUID(),code=String(randomInt(100000,1000000));
  await db.transaction(async tx=>{
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))',[lookup]);
    const recent=await tx.query("SELECT created_at FROM phone_challenges WHERE phone_lookup_hash=$1 AND created_at>now()-interval '1 hour' ORDER BY created_at DESC",[lookup]);
    invariant(recent.rows.length<10 && (!recent.rows[0] || Date.now()-new Date(recent.rows[0].created_at).getTime()>=60_000),'验证码请求过于频繁，请稍后再试。','RATE_LIMIT',429);
    await tx.query('INSERT INTO phone_challenges(id,phone_lookup_hash,phone_cipher,code_hash,purpose,expires_at,bound_user_id) VALUES($1,$2,$3,$4,$5,$6,$7)',[id,lookup,encryptPhone(phone),codeHash(id,code),purpose,new Date(Date.now()+300_000).toISOString(),purpose==='change_phone'?actor!.id:null]);
  });
  if (capabilities().sms === 'live') {
    try { const response=await fetch(process.env.SMS_WEBHOOK_URL!,{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${process.env.SMS_WEBHOOK_TOKEN || ''}`},body:JSON.stringify({phone,code,purpose,challenge_id:id}),signal:AbortSignal.timeout(10000)});if(!response.ok)throw new Error('SMS provider rejected request'); }
    catch {await db.query("UPDATE phone_challenges SET status='send_failed' WHERE id=$1",[id]);throw new DomainError(503,'SMS_SEND_FAILED','验证码暂时无法发送，请稍后重试。');}
  }
  return {challenge_id:id,retry_after:60,...(appMode()==='demo'?{demo_code:code,notice:'仅用于隔离演示，未发送短信。'}:{})};
}
export async function verifyChallenge(db: Database,payload: unknown,actor?:Actor|null) {
  const {challenge_id,code}=z.object({challenge_id:z.string().uuid(),code:z.string().regex(/^\d{6}$/)}).strict().parse(payload);
  const result=await db.transaction(async tx=>{
    const challenge=(await tx.query('SELECT * FROM phone_challenges WHERE id=$1 FOR UPDATE',[challenge_id])).rows[0];
    if(!challenge || challenge.status!=='pending' || challenge.attempts>=5 || new Date(challenge.expires_at).getTime()<Date.now())return {error:true};
    const expected=Buffer.from(challenge.code_hash,'hex'),got=Buffer.from(codeHash(challenge_id,code),'hex');
    if(!timingSafeEqual(expected,got)){await tx.query('UPDATE phone_challenges SET attempts=attempts+1 WHERE id=$1',[challenge_id]);return {error:true};}
    await tx.query("UPDATE phone_challenges SET status='consumed' WHERE id=$1",[challenge_id]);
    let user=(await tx.query('SELECT * FROM users WHERE phone_lookup_hash=$1 FOR UPDATE',[challenge.phone_lookup_hash])).rows[0];
    const isNewAccount=!user&&challenge.purpose!=='change_phone';
    if(challenge.purpose==='change_phone'){
      invariant(actor&&actor.id===challenge.bound_user_id,'请在发起换号的已登录会话中完成验证。','FORBIDDEN',403);
      invariant(!user||user.id===actor.id,'该号码已绑定其他账户，请通过账户恢复流程处理。','PHONE_CONFLICT',409);
      const previous=(await tx.query('SELECT phone_lookup_hash FROM users WHERE id=$1 FOR UPDATE',[actor.id])).rows[0];
      if(previous.phone_lookup_hash)await tx.query('INSERT INTO phone_identity_history(id,user_id,lookup_hash) VALUES($1,$2,$3)',[randomUUID(),actor.id,previous.phone_lookup_hash]);
      user=(await tx.query('UPDATE users SET phone_lookup_hash=$2,phone_cipher=$3,phone_verified_at=now() WHERE id=$1 RETURNING *',[actor.id,challenge.phone_lookup_hash,challenge.phone_cipher])).rows[0];await tx.query('DELETE FROM sessions WHERE user_id=$1',[actor.id]);
    }
    if(!user){const org=randomUUID();await tx.query("INSERT INTO organizations(id,name,kind,is_demo) VALUES($1,'个人客户空间','customer',$2)",[org,appMode()==='demo']);user=(await tx.query("INSERT INTO users(id,name,role,org_id,phone_lookup_hash,phone_cipher,phone_verified_at,is_demo) VALUES($1,'新客户','client',$2,$3,$4,now(),$5) RETURNING *",[randomUUID(),org,challenge.phone_lookup_hash,challenge.phone_cipher,appMode()==='demo'])).rows[0];}
    if(user.role==='client'&&user.org_id){await tx.query('UPDATE users SET personal_org_id=COALESCE(personal_org_id,org_id) WHERE id=$1',[user.id]);await tx.query("INSERT INTO org_memberships(org_id,user_id,role) VALUES($1,$2,'owner') ON CONFLICT DO NOTHING",[user.org_id,user.id]);}
    invariant(user.status==='active','账户暂不可用，请联系服务人员。','ACCOUNT_UNAVAILABLE',403);
    return {user:userProjection(user),token:await newSession(tx,user.id),isNewAccount};
  });
  if ('error' in result) throw new DomainError(422,'INVALID_CODE','验证码错误、过期或已使用，请重新获取。');
  return result;
}
