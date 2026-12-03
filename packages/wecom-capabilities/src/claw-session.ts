import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {dirname,resolve} from 'node:path';
import {z} from 'zod';
import {Vault} from './store.js';
import {ensure} from './protocol.js';
export const clawOrigin='https://ilinkai.weixin.qq.com';
export const clawSessionSchema=z.object({bot_token:z.string().min(1).max(8192),ilink_bot_id:z.string().min(1).max(256),ilink_user_id:z.string().min(1).max(256),baseurl:z.string().url(),plugin_version:z.string().min(1).max(100)}).strict();
export type ClawSession=z.infer<typeof clawSessionSchema>;
export function checkedClawOrigin(value:string,allowed:string[]=[clawOrigin]){
  const u=new URL(value);ensure(u.protocol==='https:'&&!u.username&&!u.password&&!u.search&&!u.hash&&(u.pathname==='/'||u.pathname==='')&&allowed.includes(u.origin),'CLAWBOT_ORIGIN_NOT_ALLOWED');return u.origin;
}
export function clawAppHeaders(version:string){
  const m=/^[vV]?(\d+)\.(\d+)\.(\d+)/.exec(version);ensure(m,'CLAWBOT_VERSION_INVALID');const n=m.slice(1).map(Number);ensure(n.every(v=>v>=0&&v<=255),'CLAWBOT_VERSION_INVALID');
  return {'iLink-App-Id':'bot','iLink-App-ClientVersion':String((n[0]<<16)|(n[1]<<8)|n[2])};
}
export async function saveClawSession(file:string,key:string,input:ClawSession,allowed:string[]=[clawOrigin]){
  const session=clawSessionSchema.parse(input);checkedClawOrigin(session.baseurl,allowed);clawAppHeaders(session.plugin_version);
  const payload=new Vault(key).seal(session,'claw-session:'+session.ilink_bot_id),path=resolve(file);await mkdir(dirname(path),{recursive:true});
  await writeFile(path,JSON.stringify({version:1,account_id:session.ilink_bot_id,payload})+'\n',{encoding:'utf8',mode:0o600,flag:'wx'});
}
export async function loadClawSession(file:string,key:string,allowed:string[]=[clawOrigin]){
  const raw=z.object({version:z.literal(1),account_id:z.string().min(1).max(256),payload:z.string().max(20000)}).strict().parse(JSON.parse(await readFile(file,'utf8')));
  const session=clawSessionSchema.parse(new Vault(key).open(raw.payload,'claw-session:'+raw.account_id));
  ensure(session.ilink_bot_id===raw.account_id,'CLAWBOT_SESSION_ACCOUNT_MISMATCH');checkedClawOrigin(session.baseurl,allowed);clawAppHeaders(session.plugin_version);return session;
}
