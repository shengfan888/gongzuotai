import {randomBytes} from 'node:crypto';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createInterface} from 'node:readline/promises';
import {z} from 'zod';
import {BridgeError,ensure} from './protocol.js';
import {jsonResponse} from './providers.js';
import {clawOrigin,checkedClawOrigin,clawAppHeaders,saveClawSession,type ClawSession} from './claw-session.js';

type LoginOptions={version:string;allowedOrigins?:string[];transport?:typeof fetch;onQr:(content:string)=>Promise<void>;readPin:()=>Promise<string>;now?:()=>number;sleep?:(ms:number)=>Promise<void>};
/** Official self-binding flow only. PIN is supplied by the operator, never generated or bypassed. */
export async function loginSelf(options:LoginOptions):Promise<ClawSession>{
  const transport=options.transport||fetch,now=options.now||Date.now,sleep=options.sleep||((ms:number)=>new Promise(r=>setTimeout(r,ms))),allowed=options.allowedOrigins||[clawOrigin];
  const app=clawAppHeaders(options.version),started=now();let rounds=0,redirects=0,origin=clawOrigin,qrcode='',pin:string|undefined;
  while(now()-started<480_000){
    if(!qrcode){
      ensure(++rounds<=3,'CLAWBOT_LOGIN_REFRESH_LIMIT');origin=clawOrigin;pin=undefined;
      const raw=await jsonResponse(await transport(clawOrigin+'/ilink/bot/get_bot_qrcode?bot_type=3',{method:'POST',headers:{...app,'Content-Type':'application/json',AuthorizationType:'ilink_bot_token','X-WECHAT-UIN':Buffer.from(String(randomBytes(4).readUInt32BE())).toString('base64')},body:JSON.stringify({local_token_list:[]}),redirect:'error',signal:AbortSignal.timeout(10000)}),32768);
      const qr=z.object({qrcode:z.string().min(1).max(8192),qrcode_img_content:z.string().min(1).max(8192)}).parse(raw);qrcode=qr.qrcode;await options.onQr(qr.qrcode_img_content);
    }
    const url=new URL('/ilink/bot/get_qrcode_status',checkedClawOrigin(origin,allowed));url.searchParams.set('qrcode',qrcode);if(pin)url.searchParams.set('verify_code',pin);
    let data:Record<string,any>;try{data=await jsonResponse(await transport(url,{headers:app,redirect:'error',signal:AbortSignal.timeout(35000)}),32768);}catch{await sleep(1000);continue;}
    const status=typeof data.status==='string'?data.status:'';
    if(status.includes('need_verifycode')){pin=(await options.readPin()).trim();ensure(/^\d{1,32}$/.test(pin),'CLAWBOT_PIN_FORMAT_INVALID');continue;}
    if(status==='scaned'){pin=undefined;await sleep(500);continue;}
    if(status==='confirmed'){
      const session=z.object({bot_token:z.string().min(1),ilink_bot_id:z.string().min(1),ilink_user_id:z.string().min(1),baseurl:z.string().url()}).parse(data);
      checkedClawOrigin(session.baseurl,allowed);return {...session,plugin_version:options.version};
    }
    if(status==='expired'||status==='verify_code_blocked'){qrcode='';pin=undefined;continue;}
    if(status==='scaned_but_redirect'){
      ensure(typeof data.redirect_host==='string'&&++redirects<=4,'CLAWBOT_LOGIN_REDIRECT_INVALID');origin=checkedClawOrigin('https://'+data.redirect_host,allowed);continue;
    }
    ensure(status!=='binded_redirect','CLAWBOT_ALREADY_BOUND_USE_EXISTING_SESSION');
    ensure(status==='wait','CLAWBOT_LOGIN_UNKNOWN_STATUS');await sleep(700);
  }throw new BridgeError('CLAWBOT_LOGIN_EXPIRED');
}
async function main(){
  ensure(process.env.CLAW_LOGIN_FILE&&process.env.CHAT_STORAGE_KEY&&process.env.CLAW_PLUGIN_VERSION,'CLAWBOT_LOGIN_NOT_CONFIGURED');
  ensure(/^[a-f0-9]{64}$/.test(process.env.CHAT_STORAGE_KEY),'STORAGE_KEY_INVALID');
  const allowed=z.array(z.string().url()).max(5).parse(JSON.parse(process.env.CLAW_ALLOWED_ORIGINS_JSON||JSON.stringify([clawOrigin])));
  const rl=createInterface({input:process.stdin,output:process.stdout});
  try{
    console.info('仅绑定本人微信账号。请使用本人手机扫描终端二维码；不要向任何聊天发送凭证。');
    const qr=(await import('qrcode-terminal')).default;
    const session=await loginSelf({version:process.env.CLAW_PLUGIN_VERSION,allowedOrigins:allowed,onQr:async content=>{qr.generate(content,{small:true});},readPin:()=>rl.question('请输入本人手机页面显示的配对数字：')});
    await saveClawSession(process.env.CLAW_LOGIN_FILE,process.env.CHAT_STORAGE_KEY,session,allowed);
    console.info(JSON.stringify({event:'clawbot_session_saved',account_id:session.ilink_bot_id,peer_id:session.ilink_user_id,file:resolve(process.env.CLAW_LOGIN_FILE),token_logged:false}));
  }finally{rl.close();}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)main().catch(e=>{console.error(e instanceof BridgeError?e.code:(e as NodeJS.ErrnoException).code==='EEXIST'?'SESSION_FILE_EXISTS_USE_NEW_PATH':'CLAWBOT_LOGIN_FAILED');process.exitCode=1;});
