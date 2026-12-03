import {randomBytes} from 'node:crypto';
import {z} from 'zod';
import {BridgeError,ensure,sign,type Connection,type GateResult,type HostGateway,type Identity,type Message,type ToolCall,type AgentContext,type Delivery} from './protocol.js';
import type {Sender} from './engine.js';
import {clawOrigin,checkedClawOrigin,clawAppHeaders} from './claw-session.js';

export async function jsonResponse(response:Response,maximum=8*1024*1024):Promise<Record<string,any>> {
  ensure(response.ok,'REMOTE_HTTP_'+response.status,response.status>=500?502:response.status);
  const reader=response.body?.getReader();ensure(reader,'REMOTE_EMPTY_BODY',502);const chunks:Uint8Array[]=[];let bytes=0;
  while(true){const part=await reader.read();if(part.done)break;bytes+=part.value.byteLength;if(bytes>maximum){await reader.cancel();throw new BridgeError('REMOTE_RESPONSE_TOO_LARGE',502);}chunks.push(part.value);}
  try{
    // Preserve uint64 provider IDs before JavaScript rounding can destroy their identity.
    const parse=JSON.parse as (raw:string,reviver:(key:string,value:any,context?:{source?:string})=>any)=>any;
    return z.record(z.string(),z.any()).parse(parse(Buffer.concat(chunks).toString('utf8'),(_key,value,context)=>{
      if(typeof value==='number'&&Number.isInteger(value)&&!Number.isSafeInteger(value)){
        ensure(context?.source&&/^-?\d+$/.test(context.source),'PROVIDER_INTEGER_PRECISION_UNAVAILABLE',502);return context.source;
      }return value;
    }));
  }catch{throw new BridgeError('REMOTE_INVALID_JSON',502);}
}
export class HttpHostGateway implements HostGateway {
  constructor(readonly origin:string,readonly secret:string,readonly transport:typeof fetch=fetch) {
    const url=new URL(origin);ensure(url.protocol==='https:'||url.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(url.hostname),'HOST_HTTPS_REQUIRED');
    ensure(!url.username&&!url.password&&!url.search&&!url.hash&&url.pathname==='/','HOST_ORIGIN_INVALID');
  }
  async request(input:unknown) {
    const body=JSON.stringify(input),path='/api/internal/chat-bridge',h=sign(this.secret,path,body);
    let response:Response;try{response=await this.transport(new URL(path,this.origin),{method:'POST',headers:{'Content-Type':'application/json','x-chat-timestamp':h.timestamp,'x-chat-nonce':h.nonce,'x-chat-signature':h.signature},body,redirect:'error',signal:AbortSignal.timeout(10_000)});}catch{throw new BridgeError('HOST_OUTCOME_UNKNOWN',502);}
    if(!response.ok){let code='HOST_REJECTED';try{const data=await jsonResponse(new Response(response.body),32768);if(typeof data.error?.code==='string'&&/^[A-Z0-9_]{1,80}$/.test(data.error.code))code=data.error.code;}catch{}throw new BridgeError(code,response.status);}
    const result=await jsonResponse(response,32768);return result.data;
  }
  async authorize(identity:Identity,call:ToolCall):Promise<GateResult> {return z.object({actor_id:z.string().uuid(),binding_revision:z.string().min(1)}).parse(await this.request({action:'authorize',identity,call}));}
  async resolveIdentity(identity:Identity):Promise<GateResult> {return z.object({actor_id:z.string().uuid(),binding_revision:z.string().min(1)}).parse(await this.request({action:'resolve',identity}));}
  async execute(identity:Identity,call:ToolCall,intent_id:string,grant:GateResult) {return z.object({summary:z.string().max(4000),resource_id:z.string().optional()}).parse(await this.request({action:'execute',identity,call,intent_id,grant}));}
  async claimBinding(identity:Identity,code:string) {await this.request({action:'binding.claim',identity,code});}
  async agentContext(identity:Identity):Promise<AgentContext> {
    return z.object({projects:z.array(z.object({id:z.string().uuid(),name:z.string().max(300)})).max(20),tasks:z.array(z.object({id:z.string().uuid(),title:z.string().max(300),project_id:z.string().uuid()})).max(20),states:z.array(z.object({source_id:z.string(),kind:z.string(),project_id:z.string().uuid()})).max(30),tools:z.array(z.string()).max(5)}).parse(await this.request({action:'agent.context',identity}));
  }
  async publish(identity:Identity,call:ToolCall,receipt:{id:string;state:string;revision:number;grant:GateResult;summary:string;expires_at?:string;delivery?:Delivery[]}) {await this.request({action:'receipt',identity,call,receipt});}
}
export type ProviderCredential = {app_secret?:string;state_app_secret?:string;calendar_secret?:string;approval_secret?:string;bot_token?:string;plugin_version?:string;api_origin?:string;allowed_origins?:string[];outbound_verified:boolean;kf_state_probe_verified:boolean};
export class Providers implements Sender {
  private tokens=new Map<string,{token:string;expires:number;fingerprint:string}>();
  private pending=new Map<string,Promise<string>>();
  private suspended=new Map<string,number>();
  constructor(readonly credentials:(connectionId:string)=>ProviderCredential,readonly transport:typeof fetch=fetch,readonly now:()=>number=Date.now){}
  private async token(c:Connection,state:false|'calendar'|'approval'=false):Promise<string> {
    const cfg=this.credentials(c.id),secret=state?(state==='calendar'?cfg.calendar_secret:cfg.approval_secret)||cfg.state_app_secret:cfg.app_secret,key=c.id+(state?':state:'+state:':kf');
    ensure(c.corp_id&&secret,'PROVIDER_CREDENTIAL_MISSING',503);
    const fingerprint=secret;const cached=this.tokens.get(key);if(cached?.fingerprint===fingerprint&&cached.expires>this.now())return cached.token;
    const existing=this.pending.get(key);if(existing)return existing;
    const promise=(async()=>{
      const url=new URL('https://qyapi.weixin.qq.com/cgi-bin/gettoken');url.searchParams.set('corpid',c.corp_id!);url.searchParams.set('corpsecret',secret);
      let data;try{data=await jsonResponse(await this.transport(url,{redirect:'error',signal:AbortSignal.timeout(10_000)}));}catch{throw new BridgeError('TOKEN_UNAVAILABLE',503);}
      ensure(!data.errcode&&typeof data.access_token==='string'&&Number.isFinite(data.expires_in)&&data.expires_in>120,'TOKEN_REJECTED',503);
      this.tokens.set(key,{token:data.access_token,expires:this.now()+(data.expires_in-60)*1000,fingerprint});return data.access_token as string;
    })().finally(()=>this.pending.delete(key));this.pending.set(key,promise);return promise;
  }
  private async wecom(c:Connection,path:string,body:unknown,state:false|'calendar'|'approval'=false,retryRead=false):Promise<Record<string,any>> {
    const key=c.id+(state?':state:'+state:':kf');
    for(let attempt=0;attempt<2;attempt++){
      const token=await this.token(c,state),url=new URL(path,'https://qyapi.weixin.qq.com');url.searchParams.set('access_token',token);
      let data;try{data=await jsonResponse(await this.transport(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(10_000)}));}catch{throw new BridgeError('PROVIDER_OUTCOME_UNKNOWN',502);}
      if(retryRead&&attempt===0&&[40014,42001].includes(data.errcode)){this.tokens.delete(key);continue;}
      ensure(data.errcode===0,'WECOM_'+String(Number.isInteger(data.errcode)?data.errcode:'INVALID_RESPONSE'),Number.isInteger(data.errcode)?422:502);return data;
    }throw new BridgeError('TOKEN_REJECTED',503);
  }
  private async weixin(c:Connection,path:string,body:Record<string,unknown>,timeout=10_000) {
    ensure((this.suspended.get(c.id)||0)<=this.now(),'CLAWBOT_SESSION_PAUSED',401);
    const cfg=this.credentials(c.id);ensure(cfg.bot_token&&cfg.plugin_version,'CLAWBOT_CREDENTIAL_MISSING',503);
    const origin=checkedClawOrigin(cfg.api_origin||clawOrigin,cfg.allowed_origins),headers=clawAppHeaders(cfg.plugin_version);
    let data;try{data=await jsonResponse(await this.transport(new URL(path,origin),{method:'POST',headers:{'Content-Type':'application/json',AuthorizationType:'ilink_bot_token',Authorization:'Bearer '+cfg.bot_token,'X-WECHAT-UIN':Buffer.from(String(randomBytes(4).readUInt32BE())).toString('base64'),...headers},body:JSON.stringify({...body,base_info:{channel_version:cfg.plugin_version,bot_agent:'ShengfanWorkbench/0.3'}}),redirect:'error',signal:AbortSignal.timeout(timeout)}));}catch{throw new BridgeError('CLAWBOT_OUTCOME_UNKNOWN',502);}
    if(data.ret===-14||data.errcode===-14){this.suspended.set(c.id,this.now()+3600_000);throw new BridgeError('CLAWBOT_SESSION_EXPIRED',401);}
    ensure((data.ret===undefined||data.ret===0)&&(data.errcode===undefined||data.errcode===0),'CLAWBOT_'+String(data.ret||data.errcode||'INVALID_RESPONSE'),Number.isInteger(data.ret)&&data.ret!==0?422:502);return data;
  }
  async available(c:Connection,m:Message) {
    const cfg=this.credentials(c.id);if(!cfg.outbound_verified)return false;
    if(c.channel==='weixin.clawbot')return Boolean(m.context_token&&cfg.bot_token);
    if(c.channel!=='wecom.kf'||!cfg.kf_state_probe_verified)return false;
    const state=await this.wecom(c,'/cgi-bin/kf/service_state/get',{open_kfid:c.account_id,external_userid:m.author_id},false,true);
    return state.service_state===0||state.service_state===1;
  }
  async send(c:Connection,m:Message,text:string,id:string) {
    ensure(this.credentials(c.id).outbound_verified,'OUTBOUND_UNVERIFIED',503);
    if(c.channel==='wecom.kf'){
      const data=await this.wecom(c,'/cgi-bin/kf/send_msg',{open_kfid:c.account_id,touser:m.author_id,msgid:id,msgtype:'text',text:{content:text}});
      ensure(typeof data.msgid==='string'&&data.msgid.length>0,'PROVIDER_INVALID_RECEIPT',502);return {provider_id:data.msgid};
    }
    ensure(c.channel==='weixin.clawbot'&&m.context_token,'CHANNEL_NOT_REPLYABLE');
    await this.weixin(c,'/ilink/bot/sendmessage',{msg:{from_user_id:'',to_user_id:m.author_id,client_id:id,message_type:2,message_state:2,context_token:m.context_token,item_list:[{type:1,text_item:{text}}]}});
    return {provider_id:null};
  }
  async pull(c:Connection,cursor:string):Promise<{records:unknown[];cursor:string;has_more:boolean}> {
    if(c.channel==='wecom.kf'){
      const data=await this.wecom(c,'/cgi-bin/kf/sync_msg',{open_kfid:c.account_id,cursor,limit:100},false,true);
      ensure(Array.isArray(data.msg_list)&&typeof data.next_cursor==='string'&&[0,1].includes(data.has_more),'INVALID_PROVIDER_PAGE',502);
      return {records:data.msg_list,cursor:data.next_cursor,has_more:data.has_more===1};
    }
    ensure(c.channel==='weixin.clawbot','ARCHIVE_REQUIRES_SDK_COLLECTOR');
    const data=await this.weixin(c,'/ilink/bot/getupdates',{get_updates_buf:cursor},40_000);
    ensure(Array.isArray(data.msgs)&&typeof data.get_updates_buf==='string','INVALID_PROVIDER_PAGE',502);
    return {records:data.msgs,cursor:data.get_updates_buf||cursor,has_more:false};
  }
  async readState(c:Connection,kind:'calendar'|'approval',source_id:string) {
    const observed_at=new Date(this.now()).toISOString();
    if(kind==='approval'){
      const data=await this.wecom(c,'/cgi-bin/oa/getapprovaldetail',{sp_no:source_id},'approval',true);
      ensure(data.info?.sp_no===source_id&&Number.isInteger(data.info?.sp_status),'APPROVAL_RESULT_MISMATCH',502);
      return {connection_id:c.id,kind,source_id,source_status:String(data.info.sp_status),observed_at};
    }
    const data=await this.wecom(c,'/cgi-bin/oa/schedule/get',{schedule_id_list:[source_id]},'calendar',true);
    ensure(Array.isArray(data.schedule_list),'SCHEDULE_RESULT_MISMATCH',502);
    const item=data.schedule_list.find((s:any)=>s.schedule_id===source_id);ensure(item,'SCHEDULE_NOT_VISIBLE',404);
    // Missing records are not proof of cancellation. Preserve the source's returned status, otherwise "observed".
    const snapshot:{title?:string;start_at?:string;end_at?:string;participant_responses:Record<string,number>}={participant_responses:{}};
    if(typeof item.summary==='string')snapshot.title=item.summary.slice(0,128);
    if(Number.isInteger(item.start_time))snapshot.start_at=new Date(item.start_time*1000).toISOString();
    if(Number.isInteger(item.end_time))snapshot.end_at=new Date(item.end_time*1000).toISOString();
    for(const person of Array.isArray(item.attendees)?item.attendees:[]){const key=Number.isInteger(person.response_status)&&person.response_status>=0&&person.response_status<=999?String(person.response_status):'unknown';snapshot.participant_responses[key]=(snapshot.participant_responses[key]||0)+1;}
    return {connection_id:c.id,kind,source_id,source_status:Number.isInteger(item.status)?String(item.status):'observed',observed_at,snapshot};
  }
}
