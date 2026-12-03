import {createServer,type IncomingMessage,type ServerResponse} from 'node:http';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {z} from 'zod';
import {ChatEngine} from './engine.js';
import {postgres,migrate,Vault} from './store.js';
import {Providers,HttpHostGateway,type ProviderCredential} from './providers.js';
import {normalize} from './normalizers.js';
import {poll} from './poller.js';
import {AgentJobs,decisionSchema} from './agent-jobs.js';
import {synchronizeStates} from './state-sync.js';
import {loadClawSession,clawOrigin,type ClawSession} from './claw-session.js';
import {BridgeError,ensure,verify,connectionSchema,toolSchema} from './protocol.js';
const keySchema=z.object({id:z.string().min(1),role:z.enum(['collector','agent','worker','workbench']),connection_id:z.string().optional(),peer_id:z.string().optional(),secret_env:z.string().regex(/^[A-Z][A-Z0-9_]+$/)}).strict().refine(k=>!['collector','agent'].includes(k.role)||!!k.connection_id).refine(k=>k.role!=='agent'||!!k.peer_id);
export type ServiceKey=z.infer<typeof keySchema>&{secret:string};
export function handler(engine:ChatEngine,providers:Providers,host:HttpHostGateway,keys:ServiceKey[]) {
  const jobs=new AgentJobs(engine);
  return async(req:IncomingMessage,res:ServerResponse)=>{
    const reply=(status:number,data:unknown)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(data));};
    try{
      const path=req.url||'';
      if(path==='/health/live'&&req.method==='GET'){reply(200,{status:'ok',business_readiness:'unverified'});return;}
      ensure(req.method==='POST'&&path.startsWith('/bridge/v1/')&&!path.includes('?'),'NOT_FOUND',404);
      const key=keys.find(k=>k.id===req.headers['x-chat-key']);ensure(key,'SERVICE_AUTH_REQUIRED',401);
      const chunks:Buffer[]=[];let length=0;for await(const chunk of req){const bytes=Buffer.from(chunk);length+=bytes.length;ensure(length<=1024*1024,'BODY_TOO_LARGE',413);chunks.push(bytes);}const raw=Buffer.concat(chunks).toString('utf8');
      verify(key.secret,path,raw,{timestamp:String(req.headers['x-chat-timestamp']||''),nonce:String(req.headers['x-chat-nonce']||''),signature:String(req.headers['x-chat-signature']||'')},Date.now(),key.id);
      await engine.db.transaction(async tx=>{await tx.query('DELETE FROM cc_nonces WHERE expires_at<now()');const inserted=await tx.query("INSERT INTO cc_nonces(key_id,nonce,expires_at) VALUES($1,$2,now()+interval '2 minutes') ON CONFLICT DO NOTHING RETURNING nonce",[key.id,req.headers['x-chat-nonce']]);ensure(inserted.rows.length,'REPLAY_DENIED',409);});
      const body=JSON.parse(raw);let result:unknown;
      if(path==='/bridge/v1/agent-jobs/claim'){
        ensure(key.role==='agent','ROLE_DENIED',403);z.object({}).strict().parse(body);result=await jobs.claim(key.connection_id!,key.peer_id!);
      }else if(path==='/bridge/v1/agent-jobs/complete'){
        ensure(key.role==='agent','ROLE_DENIED',403);const input=z.object({message_id:z.string().uuid(),lease_id:z.string().uuid(),decision:decisionSchema}).strict().parse(body);
        result=await jobs.complete(key.connection_id!,key.peer_id!,input.message_id,input.lease_id,input.decision);await engine.publish();
      }else if(path==='/bridge/v1/agent-jobs/fail'){
        ensure(key.role==='agent','ROLE_DENIED',403);const input=z.object({message_id:z.string().uuid(),lease_id:z.string().uuid(),error_code:z.string().regex(/^[A-Z0-9_]{1,80}$/)}).strict().parse(body);
        result=await jobs.fail(key.connection_id!,key.peer_id!,input.message_id,input.lease_id,input.error_code);
      }else if(path==='/bridge/v1/agent-health'){
        ensure(key.role==='agent','ROLE_DENIED',403);const input=z.object({mode:z.enum(['rules','chat_completions']),status:z.enum(['ready','working','degraded']),error_code:z.string().regex(/^[A-Z0-9_]{1,80}$/).nullable().default(null)}).strict().parse(body);
        await jobs.health(key.connection_id!,key.peer_id!,input.mode,input.status,input.error_code);result={recorded:true};
      }else if(path==='/bridge/v1/workbench-status'){
        ensure(key.role==='workbench','ROLE_DENIED',403);const input=z.object({bindings:z.array(z.object({connection_id:z.string(),peer_id:z.string()}).strict()).max(30)}).strict().parse(body);
        const rows=[];for(const b of input.bindings){const row=(await engine.db.query('SELECT connection_id,peer_id,mode,status,last_seen_at,error_code FROM cc_agent_health WHERE connection_id=$1 AND peer_id=$2',[b.connection_id,b.peer_id])).rows[0];if(row)rows.push(row);}result=rows;
      }else if(path==='/bridge/v1/events'){
        ensure(key.role==='collector','ROLE_DENIED',403);const input=z.object({record:z.record(z.string(),z.unknown())}).strict().parse(body);const c=engine.connection(key.connection_id!);
        result=await engine.ingest(c.id,normalize(c,input.record));
      }else if(path==='/bridge/v1/agent-inbox'){
        ensure(key.role==='agent','ROLE_DENIED',403);z.object({}).strict().parse(body);result=await engine.agentInbox(key.connection_id!,key.peer_id!);
      }else if(path==='/bridge/v1/agent-inbox/ack'){
        ensure(key.role==='agent','ROLE_DENIED',403);const input=z.object({message_id:z.string().uuid()}).strict().parse(body);result=await engine.acknowledgeAgentMessage(key.connection_id!,key.peer_id!,input.message_id);
      }else if(path==='/bridge/v1/proposals'){
        ensure(key.role==='agent','ROLE_DENIED',403);const input=z.object({message_id:z.string().uuid(),call:toolSchema}).strict().parse(body);
        const c=engine.connection(key.connection_id!);const message=(await engine.db.query('SELECT peer_id FROM cc_messages WHERE id=$1 AND tenant_id=$2 AND connection_id=$3',[input.message_id,c.tenant_id,c.id])).rows[0];ensure(message?.peer_id===key.peer_id,'MESSAGE_NOT_FOUND',404);
        result=await engine.propose(c.id,input.message_id,input.call);
      }else if(path==='/bridge/v1/intents/get'){
        ensure(key.role==='agent','ROLE_DENIED',403);const input=z.object({intent_id:z.string().uuid()}).strict().parse(body);result=await engine.getIntent(key.connection_id!,input.intent_id,key.peer_id!);
      }else if(path==='/bridge/v1/workbench-control'){
        ensure(key.role==='workbench','ROLE_DENIED',403);const input=z.object({intent_id:z.string().uuid(),actor_id:z.string().uuid(),action:z.enum(['confirm','cancel'])}).strict().parse(body);
        result=await engine.webControl(input.intent_id,input.actor_id,input.action);await engine.publish();
      }else if(path==='/bridge/v1/tick'){
        ensure(key.role==='worker','ROLE_DENIED',403);const input=z.object({limit:z.number().int().min(1).max(100).default(20)}).strict().parse(body);result=await engine.tick(input.limit);
      }else if(path==='/bridge/v1/poll'){
        ensure(key.role==='worker','ROLE_DENIED',403);const input=z.object({connection_id:z.string(),max_pages:z.number().int().min(1).max(10).default(5)}).strict().parse(body);result=await poll(engine,providers,input.connection_id,input.max_pages);
      }else if(path==='/bridge/v1/states/sync'){
        ensure(key.role==='worker','ROLE_DENIED',403);const input=z.object({connection_id:z.string(),kind:z.enum(['calendar','approval']),source_id:z.string().min(1).max(256)}).strict().parse(body);
        const state=await providers.readState(engine.connection(input.connection_id),input.kind,input.source_id);result=await host.request({action:'state.sync',state});
      }else if(path==='/bridge/v1/states/tick'){
        ensure(key.role==='worker','ROLE_DENIED',403);const input=z.object({limit:z.number().int().min(1).max(20).default(10)}).strict().parse(body);result=await synchronizeStates(host,providers,engine.connections,input.limit);
      }else throw new BridgeError('NOT_FOUND',404);
      reply(200,{data:result});
    }catch(error){reply(error instanceof BridgeError?error.status:error instanceof z.ZodError||error instanceof SyntaxError?422:500,{error:{code:error instanceof BridgeError?error.code:error instanceof z.ZodError||error instanceof SyntaxError?'INVALID_INPUT':'SERVICE_UNAVAILABLE'}});}
  };
}
async function main() {
  ensure(process.env.CHAT_DATABASE_URL&&process.env.CHAT_STORAGE_KEY&&process.env.CHAT_HOST_ORIGIN&&process.env.CHAT_HOST_SECRET,'SERVICE_NOT_CONFIGURED');
  const connections=z.array(connectionSchema).min(1).parse(JSON.parse(process.env.CHAT_CONNECTIONS_JSON||'[]'));
  const definitions=z.array(keySchema).min(1).parse(JSON.parse(process.env.CHAT_SERVICE_KEYS_JSON||'[]'));
  ensure(new Set(definitions.map(k=>k.id)).size===definitions.length,'DUPLICATE_SERVICE_KEY');
  const keys=definitions.map(k=>{const secret=process.env[k.secret_env]||'';ensure(secret.length>=32,'SERVICE_KEY_MISSING');if(k.connection_id)ensure(connections.some(c=>c.id===k.connection_id),'KEY_CONNECTION_MISSING');return {...k,secret};});
  const cfg=z.array(z.object({connection_id:z.string(),app_secret_env:z.string().optional(),state_app_secret_env:z.string().optional(),calendar_secret_env:z.string().optional(),approval_secret_env:z.string().optional(),bot_token_env:z.string().optional(),bot_session_file_env:z.string().optional(),allowed_origins:z.array(z.string().url()).max(5).optional(),plugin_version:z.string().optional(),outbound_verified:z.boolean().default(false),kf_state_probe_verified:z.boolean().default(false)}).strict()).parse(JSON.parse(process.env.CHAT_PROVIDER_CREDENTIALS_JSON||'[]'));
  const sessions=new Map<string,ClawSession>();
  for(const entry of cfg)if(entry.bot_session_file_env){const file=process.env[entry.bot_session_file_env];ensure(file,'CLAWBOT_SESSION_PATH_MISSING');const session=await loadClawSession(file,process.env.CHAT_STORAGE_KEY!,entry.allowed_origins||[clawOrigin]);ensure(connections.find(c=>c.id===entry.connection_id)?.account_id===session.ilink_bot_id,'CLAWBOT_SESSION_ACCOUNT_MISMATCH');sessions.set(entry.connection_id,session);}
  const credentials=(id:string):ProviderCredential=>{const entry=cfg.find(c=>c.connection_id===id),session=sessions.get(id);return {app_secret:entry?.app_secret_env?process.env[entry.app_secret_env]:undefined,state_app_secret:entry?.state_app_secret_env?process.env[entry.state_app_secret_env]:undefined,calendar_secret:entry?.calendar_secret_env?process.env[entry.calendar_secret_env]:undefined,approval_secret:entry?.approval_secret_env?process.env[entry.approval_secret_env]:undefined,bot_token:session?.bot_token||(entry?.bot_token_env?process.env[entry.bot_token_env]:undefined),plugin_version:session?.plugin_version||entry?.plugin_version,api_origin:session?.baseurl,allowed_origins:entry?.allowed_origins,outbound_verified:entry?.outbound_verified||false,kf_state_probe_verified:entry?.kf_state_probe_verified||false};};
  const db=await postgres(process.env.CHAT_DATABASE_URL!),host=new HttpHostGateway(process.env.CHAT_HOST_ORIGIN!,process.env.CHAT_HOST_SECRET!),providers=new Providers(credentials);
  await migrate(db);const engine=new ChatEngine(db,new Vault(process.env.CHAT_STORAGE_KEY!),connections,host,providers);
  const server=createServer(handler(engine,providers,host,keys));server.requestTimeout=15_000;server.headersTimeout=10_000;
  const port=z.coerce.number().int().min(1024).max(65535).parse(process.env.CHAT_PORT||18791);server.listen(port,'127.0.0.1',()=>console.info(JSON.stringify({event:'chat_service_started',port,external_sends:'require_verified_connection'})));
  // Collection is opt-in per connection; only explicit enablement starts this loop. No fabricated heartbeat receipts.
  let busy=false;const collecting=new Set<string>();const timer=setInterval(async()=>{if(busy||process.env.CHAT_WORKER_ENABLED!=='true')return;busy=true;try{
    await engine.tick();
  }catch(e){console.error(JSON.stringify({event:'chat_worker_failed',code:e instanceof BridgeError?e.code:'WORKER_FAILED'}));}finally{busy=false;}},1000);
  const collectionTimer=setInterval(()=>{if(process.env.CHAT_WORKER_ENABLED!=='true')return;
    for(const c of connections)if(c.collection_enabled&&['wecom.kf','weixin.clawbot'].includes(c.channel)&&!collecting.has(c.id)){
      collecting.add(c.id);void poll(engine,providers,c.id,3).catch(e=>console.error(JSON.stringify({event:'chat_collection_failed',connection_id:c.id,code:e instanceof BridgeError?e.code:'COLLECTION_FAILED'}))).finally(()=>collecting.delete(c.id));
    }
  },30_000);
  let syncing=false;const syncTimer=setInterval(async()=>{if(syncing||process.env.CHAT_WORKER_ENABLED!=='true'||process.env.CHAT_STATE_SYNC_ENABLED!=='true')return;syncing=true;try{await synchronizeStates(host,providers,connections);}catch(e){console.error(JSON.stringify({event:'chat_state_sync_failed',code:e instanceof BridgeError?e.code:'SYNC_UNAVAILABLE'}));}finally{syncing=false;}},10_000);
  const shutdown=()=>{clearInterval(timer);clearInterval(collectionTimer);clearInterval(syncTimer);server.close(()=>void db.close());};process.once('SIGINT',shutdown);process.once('SIGTERM',shutdown);
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)main().catch(e=>{console.error(e instanceof BridgeError?e.code:'CHAT_START_FAILED');process.exitCode=1;});
