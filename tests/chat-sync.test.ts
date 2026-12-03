import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createDatabase} from '../src/lib/db';
import {type Database,type Actor} from '../src/lib/contracts';
import {linkChatState,chatSyncCommand,readChatStates,handleChatGateway} from '../src/lib/chat-bridge';
import {claimChatSync,finishChatSync} from '../src/lib/chat-sync';
import {connectionSchema,sign} from '../packages/wecom-capabilities/src/protocol';
import {Providers,HttpHostGateway} from '../packages/wecom-capabilities/src/providers';
import {synchronizeStates} from '../packages/wecom-capabilities/src/state-sync';

const saved={...process.env},secret='synthetic-state-host-secret-'.repeat(3),project=randomUUID();let db:Database;
const actor:Actor={id:randomUUID(),name:'合成同步运营',role:'ops',org_id:null,permissions:['integration.wecom.manage'],is_demo:false};
const client:Actor={id:randomUUID(),name:'合成同步客户',role:'client',org_id:null,permissions:[],is_demo:false};
const c=connectionSchema.parse({id:'state_test',tenant_id:'synthetic',channel:'wecom.state',account_id:'state-app',corp_id:'ww_synthetic',state_sync_enabled:true});
const rawRequest=async(input:unknown)=>{const raw=JSON.stringify(input);return handleChatGateway(db,raw,sign(secret,'/api/internal/chat-bridge',raw));};
before(async()=>{Object.assign(process.env,{APP_MODE:'live',CHAT_BRIDGE_SECRET:secret,CHAT_BRIDGE_CONNECTIONS_JSON:JSON.stringify([c])});db=await createDatabase({memory:true});for(const a of [actor,client])await db.query('INSERT INTO users(id,name,role,permissions,is_demo) VALUES($1,$2,$3,$4,false)',[a.id,a.name,a.role,a.permissions]);await db.query("INSERT INTO projects(id,name,business_line,scenario,target_headcount,created_by,owner_id,is_demo) VALUES($1,'合成状态项目','corporate_event','team_building',6,$2,$2,false)",[project,actor.id]);await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'client')",[project,client.id]);});
after(async()=>{await db.close();for(const k of Object.keys(process.env))if(!(k in saved))delete process.env[k];Object.assign(process.env,saved);});

test('calendar and approval worker synchronizes mapped sources without enabling archive, collection or chat commands',async()=>{
  for(const [kind,source_id] of [['calendar','cal-1'],['approval','approval-1']])await linkChatState(db,actor,{connection_id:c.id,kind,source_id,project_id:project});
  assert.equal(c.collection_enabled,false);assert.equal(c.commands_enabled,false);
  const host=new HttpHostGateway('http://127.0.0.1',secret,async(_u,init)=>{const raw=String(init?.body),h=new Headers(init?.headers);try{return Response.json({data:await handleChatGateway(db,raw,{timestamp:h.get('x-chat-timestamp')!,nonce:h.get('x-chat-nonce')!,signature:h.get('x-chat-signature')!})});}catch(e){return Response.json({error:{code:(e as any).code}},{status:(e as any).status||500});}});
  const seen:string[]=[],tokenSecrets:string[]=[];
  const provider=new Providers(()=>({state_app_secret:'synthetic-fallback',calendar_secret:'synthetic-calendar',approval_secret:'synthetic-approval',outbound_verified:false,kf_state_probe_verified:false}),async url=>{const u=new URL(String(url));seen.push(u.pathname);if(u.pathname.endsWith('gettoken')){const secret=u.searchParams.get('corpsecret')!;tokenSecrets.push(secret);return Response.json({errcode:0,access_token:secret,expires_in:7200});}if(u.pathname.endsWith('getapprovaldetail')){assert.equal(u.searchParams.get('access_token'),'synthetic-approval');return Response.json({errcode:0,info:{sp_no:'approval-1',sp_status:2}});}assert.equal(u.searchParams.get('access_token'),'synthetic-calendar');return Response.json({errcode:0,schedule_list:[{schedule_id:'cal-1',summary:'合成协调会',start_time:1800000000,end_time:1800003600,status:1,attendees:[{response_status:2},{response_status:2},{response_status:4},{status:2}]}]});});
  assert.deepEqual(await synchronizeStates(host,provider,[c]),{processed:2,failed:0});
  assert.deepEqual(tokenSecrets.sort(),['synthetic-approval','synthetic-calendar']);
  const calendar=(await readChatStates(db,actor,project)).find(r=>r.kind==='calendar')!;assert.equal(calendar.source_status,'1');assert.deepEqual(calendar.source_snapshot.participant_responses,{'2':2,'4':1,unknown:1});
  const rows=await readChatStates(db,actor,project);assert.equal(rows.length,2);assert(rows.every(r=>r.sync_status==='synced'&&r.observed_at));assert(!seen.some(p=>/msgaudit|send_msg/.test(p)));
  const visible=await readChatStates(db,client,project);assert.equal(visible.length,1);assert.equal(visible[0].kind,'calendar');
  await assert.rejects(chatSyncCommand(db,client,{connection_id:c.id,kind:'calendar',source_id:'cal-1',expected_revision:visible[0].revision,run_now:true}));
});
test('state leases fence concurrent workers, source mismatches, configuration changes and stale finish',async()=>{
  await db.query("UPDATE chat_external_states SET next_poll_at=now(),last_attempt_at=NULL WHERE source_id='cal-1'");
  const [a,b]=await Promise.all([claimChatSync(db,[c]),claimChatSync(db,[c])]);assert.equal(Number(!!a)+Number(!!b),1);const job=(a||b)!;
  await assert.rejects(finishChatSync(db,{...job,result:{connection_id:c.id,kind:'calendar',source_id:'another',source_status:'observed',observed_at:new Date().toISOString()}},[c]),/不一致/);
  const row=(await readChatStates(db,actor,project)).find(r=>r.source_id==='cal-1')!;
  await chatSyncCommand(db,actor,{connection_id:c.id,kind:'calendar',source_id:'cal-1',expected_revision:row.revision,enabled:false});
  await assert.rejects(finishChatSync(db,{...job,error_code:'WECOM_48002'},[c]),/租约/);
  await assert.rejects(chatSyncCommand(db,actor,{connection_id:c.id,kind:'calendar',source_id:'cal-1',expected_revision:row.revision,enabled:true}));
  assert.equal(await claimChatSync(db,[c]),null);
});
test('failed state reads preserve known approval status, back off and cannot imply payment or cancellation',async()=>{
  await db.query("UPDATE chat_external_states SET next_poll_at=now(),last_attempt_at=NULL WHERE source_id='approval-1'");
  const job=await rawRequest({action:'state.claim'}) as any;assert.equal(job.source_id,'approval-1');
  const before=(await readChatStates(db,actor,project)).find(r=>r.source_id==='approval-1')!;
  const result=await rawRequest({action:'state.finish',sync:{...job,error_code:'WECOM_48002'}}) as any;assert.equal(result.affects_business_payment,false);
  const after=(await readChatStates(db,actor,project)).find(r=>r.source_id==='approval-1')!;assert.equal(after.source_status,before.source_status);assert.equal(String(after.observed_at),String(before.observed_at));assert.equal(after.sync_status,'failed');assert.equal(after.last_error,'WECOM_48002');assert(Date.parse(after.next_poll_at)>Date.now()+50000);
  assert.equal(await rawRequest({action:'state.claim'}),null);assert.equal((await db.query('SELECT count(*)::int AS n FROM payments')).rows[0].n,0);
  await assert.rejects(linkChatState(db,actor,{connection_id:c.id,kind:'approval',source_id:'approval-1',project_id:project}),/已关联/);
});
