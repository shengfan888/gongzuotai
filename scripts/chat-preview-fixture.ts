/** Local integration fixture. Synthetic upstreams; never load .env or connect to a production DB. */
import {createServer,type Server} from 'node:http';
import {spawn,type ChildProcess} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdir,writeFile,access} from 'node:fs/promises';
import {createWriteStream} from 'node:fs';
import {resolve,join,relative} from 'node:path';
import {PGlite} from '@electric-sql/pglite';
import {createDatabase} from '../src/lib/db';
import {newSession} from '../src/lib/auth';
import {ChatEngine} from '../packages/wecom-capabilities/src/engine';
import {migrate,Vault,type Database,type Sql} from '../packages/wecom-capabilities/src/store';
import {Providers,HttpHostGateway} from '../packages/wecom-capabilities/src/providers';
import {handler} from '../packages/wecom-capabilities/src/server';
import {connectionSchema,sign} from '../packages/wecom-capabilities/src/protocol';
import {synchronizeStates} from '../packages/wecom-capabilities/src/state-sync';

if(process.env.CHAT_LOCAL_FIXTURE!=='true'||process.env.DATABASE_URL)throw Error('Explicit local fixture mode and no DATABASE_URL required');
const root=resolve('.'),base=resolve('.data/chat-stage2-2026-11-28'),directory=join(base,'preview-'+Date.now()),build=join(base,'build');
if(!directory.startsWith(root+'\\.data\\')&&!directory.startsWith(root+'/.data/'))throw Error('Fixture path escaped workspace');
await mkdir(directory,{recursive:true});Object.assign(process.env,{APP_MODE:'demo',APP_ENV:'development',DATA_DIR:join(directory,'workbench-data'),APP_SECRET:'isolated-chat-preview-application-secret-'.repeat(2),WECOM_ENABLED:'false'});
const user=randomUUID(),client=randomUUID(),project=randomUUID(),bridgeSecret=randomBytes(32).toString('hex'),controlSecret=randomBytes(32).toString('hex'),agentSecret=randomBytes(32).toString('hex'),collectorSecret=randomBytes(32).toString('hex'),fixtureSecret=randomBytes(32).toString('hex');
const db=await createDatabase();
await db.query("INSERT INTO users(id,name,role,permissions,is_demo) VALUES($1,'林知夏（隔离联调）','ops',ARRAY['integration.wecom.manage'],false),($2,'陈砚秋（隔离客户）','client',ARRAY[]::text[],false)",[user,client]);
await db.query("INSERT INTO projects(id,name,business_line,scenario,target_headcount,created_by,owner_id,is_demo) VALUES($1,'海边团建（合成联调）','corporate_event','team_building',12,$2,$2,false)",[project,user]);
await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'client')",[project,client]);
const userToken=await newSession(db,user),clientToken=await newSession(db,client);await db.close();
const children:ChildProcess[]=[],servers:Server[]=[],timers:NodeJS.Timeout[]=[];const listen=(s:Server)=>new Promise<number>(r=>{servers.push(s);s.listen(0,'127.0.0.1',()=>r((s.address() as any).port));});
const portServer=createServer();const rootPort=await new Promise<number>(r=>portServer.listen(0,'127.0.0.1',()=>{const p=(portServer.address() as any).port;portServer.close(()=>r(p));})),origin='http://127.0.0.1:'+rootPort;
const connections=[connectionSchema.parse({id:'claw_fixture',display_name:'微信 Agent（合成渠道）',tenant_id:'fixture',channel:'weixin.clawbot',account_id:'fixture-bot',collection_enabled:true,commands_enabled:true,state_connection_id:'state_fixture'}),connectionSchema.parse({id:'state_fixture',display_name:'企微状态（合成渠道）',tenant_id:'fixture',channel:'wecom.state',account_id:'state-app',corp_id:'ww_fixture',state_sync_enabled:true}),connectionSchema.parse({id:'archive_reserved',display_name:'会话存档（预留）',tenant_id:'fixture',channel:'wecom.archive',account_id:'unavailable-seat',corp_id:'ww_fixture'})];
const pg=new PGlite('memory://');await pg.waitReady;const adapt=(c:any):Sql=>({query:async(s,p)=>!p&&s.includes(';')?{rows:(await c.exec(s)).at(-1)?.rows||[]}:c.query(s,p)});
const core:Database={...adapt(pg),transaction:fn=>pg.transaction(tx=>fn(adapt(tx))),close:()=>pg.close()};await migrate(core);
const outbound:{text:string;synthetic:true}[]=[],upstream:string[]=[];
const provider=new Providers(()=>({bot_token:'synthetic-bot-token',plugin_version:'2.4.10',state_app_secret:'synthetic-state-secret',outbound_verified:true,kf_state_probe_verified:false}),async(url,init)=>{
  const u=new URL(String(url));upstream.push(u.pathname);const body=init?.body?JSON.parse(String(init.body)):{};
  if(u.hostname==='ilinkai.weixin.qq.com'&&u.pathname.endsWith('sendmessage')){outbound.push({text:body.msg.item_list[0].text_item.text,synthetic:true});return Response.json({ret:0});}
  if(u.hostname!=='qyapi.weixin.qq.com')throw Error('Fixture forbids an unexpected external target');
  if(u.pathname.endsWith('gettoken'))return Response.json({errcode:0,access_token:'synthetic-state-token',expires_in:7200});
  if(u.pathname.endsWith('getapprovaldetail'))return Response.json({errcode:0,info:{sp_no:body.sp_no,sp_status:2}});
  if(u.pathname.endsWith('schedule/get'))return Response.json({errcode:0,schedule_list:body.schedule_id_list.includes('not-visible')?[]:body.schedule_id_list.map((id:string)=>({schedule_id:id,summary:'协调会议（合成状态）',start_time:Math.floor(Date.now()/1000)+3600,end_time:Math.floor(Date.now()/1000)+7200,status:id==='cancelled-calendar'?1:0,attendees:[{response_status:2},{response_status:0}]}))});
  throw Error('Fixture forbids an unimplemented upstream route');
});
const host=new HttpHostGateway(origin,bridgeSecret),engine=new ChatEngine(core,new Vault('e'.repeat(64)),connections,host,provider);
const servicePort=await listen(createServer(handler(engine,provider,host,[{id:'agent',role:'agent',connection_id:'claw_fixture',peer_id:'fixture-peer',secret_env:'FIXTURE_AGENT',secret:agentSecret},{id:'collector',role:'collector',connection_id:'claw_fixture',secret_env:'FIXTURE_COLLECTOR',secret:collectorSecret},{id:'workbench',role:'workbench',secret_env:'FIXTURE_CONTROL',secret:controlSecret}])));
const serviceOrigin='http://127.0.0.1:'+servicePort;let modelFail=false,modelCalls=0;
const modelPort=await listen(createServer(async(req,res)=>{let raw='';for await(const p of req)raw+=p;modelCalls++;if(modelFail){res.writeHead(503);res.end('{}');return;}const body=JSON.parse(raw),data=JSON.parse(body.messages[1].content),target=data.context.projects.find((p:any)=>p.id===project);const decision=data.message.includes('新建任务')?{kind:'proposal',call:{tool:'task.create',input:{project_id:target.id,title:'核对接送名单（合成待办）',description:'来自隔离 ClawBot 联调',acceptance_criteria:'人数及联系人已核对'}}}:{kind:'proposal',call:{tool:'project.summary',input:{project_id:target.id}}};res.setHeader('Content-Type','application/json');res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:JSON.stringify(decision)}}]}));}));
const baseEnv:NodeJS.ProcessEnv={NODE_ENV:'production'};for(const k of ['SystemRoot','WINDIR','PATH','TEMP','TMP','USERPROFILE','APPDATA','LOCALAPPDATA','COMSPEC'])if(process.env[k])baseEnv[k]=process.env[k];
const standalone=join(build,'.next/standalone',relative(root,build)),serverFile=join(standalone,'server.js');await access(serverFile);
const launch=(entry:string,cwd:string,env:Partial<NodeJS.ProcessEnv>,name:string)=>{const child=spawn(process.execPath,[entry],{cwd,env:{...baseEnv,...env},windowsHide:true,stdio:['ignore','pipe','pipe']});children.push(child);const log=createWriteStream(join(directory,name+'.log'));child.stdout?.pipe(log);child.stderr?.pipe(log);return child;};
launch(serverFile,standalone,{APP_MODE:'demo',APP_ENV:'development',APP_SECRET:process.env.APP_SECRET,DATA_DIR:process.env.DATA_DIR,NODE_ENV:'production',HOSTNAME:'127.0.0.1',PORT:String(rootPort),CHAT_BRIDGE_SECRET:bridgeSecret,CHAT_BRIDGE_CONNECTIONS_JSON:JSON.stringify(connections),CHAT_SERVICE_ORIGIN:serviceOrigin,CHAT_SERVICE_CONTROL_KEY_ID:'workbench',CHAT_SERVICE_CONTROL_SECRET:controlSecret,WECOM_ENABLED:'false'},'workbench');
let ready=false;for(let n=0;n<40;n++){try{const r=await fetch(origin+'/api/v1/session',{signal:AbortSignal.timeout(10000)});if(r.ok){ready=true;break;}}catch{}await new Promise(r=>setTimeout(r,300));}if(!ready)throw Error('Preview did not start');
let ticking=false,syncing=false;timers.push(setInterval(async()=>{if(ticking)return;ticking=true;try{await engine.tick();}catch{}finally{ticking=false;}},500));timers.push(setInterval(async()=>{if(syncing)return;syncing=true;try{await synchronizeStates(host,provider,connections,3);}catch{}finally{syncing=false;}},2000));
launch(join(root,'packages/wecom-capabilities/dist/agent.js'),root,{CHAT_AGENT_SERVICE_ORIGIN:serviceOrigin,CHAT_AGENT_KEY_ID:'agent',CHAT_AGENT_SECRET:agentSecret,CHAT_AGENT_MODE:'chat_completions',CHAT_AGENT_MODEL_ENDPOINT:'http://127.0.0.1:'+modelPort+'/v1/chat/completions',CHAT_AGENT_MODEL:'synthetic-model',CHAT_AGENT_MODEL_KEY:'synthetic-model-key'},'agent');
const controlPort=await listen(createServer(async(req,res)=>{try{if(req.headers.authorization!=='Bearer '+fixtureSecret){res.writeHead(401);res.end('{}');return;}let raw='';for await(const p of req)raw+=p;const body=raw?JSON.parse(raw):{};let result:unknown;
  if(req.url==='/input'){
    const path='/bridge/v1/events',payload=JSON.stringify({record:{message_id:randomUUID(),from_user_id:'fixture-peer',message_type:1,message_state:2,create_time_ms:Date.now(),context_token:'synthetic-context',item_list:[{type:1,text_item:{text:String(body.text)}}]}}),h=sign(collectorSecret,path,payload,Date.now(),'collector');const r=await fetch(serviceOrigin+path,{method:'POST',headers:{'Content-Type':'application/json','x-chat-key':'collector','x-chat-timestamp':h.timestamp,'x-chat-nonce':h.nonce,'x-chat-signature':h.signature},body:payload});result=await r.json();
  }else if(req.url==='/model-failure'){modelFail=body.enabled===true;result={modelFail};}
  else if(req.url==='/snapshot')result={synthetic:true,modelCalls,outbound,upstream,intents:(await core.query('SELECT id,state,tool FROM cc_intents')).rows};
  else {res.writeHead(404);res.end('{}');return;}res.setHeader('Content-Type','application/json');res.end(JSON.stringify(result));
}catch{res.writeHead(500);res.end('{"error":"FIXTURE_ERROR"}');}}));
const accessData={origin,project,user,client,userToken,clientToken,controlOrigin:'http://127.0.0.1:'+controlPort,fixtureSecret,directory,synthetic:true};await writeFile(join(base,'preview-access.json'),JSON.stringify(accessData,null,2)+'\n',{mode:0o600});
console.info(JSON.stringify({event:'chat_preview_ready',origin,project,directory,all_upstreams_synthetic:true}));
const stop=async()=>{for(const timer of timers)clearInterval(timer);for(const child of children)child.kill();for(const server of servers){server.closeAllConnections();server.close();}await core.close();process.exit(0);};process.once('SIGINT',()=>void stop());process.once('SIGTERM',()=>void stop());
