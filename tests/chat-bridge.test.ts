import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createDatabase} from '../src/lib/db';
import type {Database,Actor} from '../src/lib/contracts';
import {handleChatGateway,chatBindingCommand,readChatBindings,readChatOperations,linkChatState,readChatStates} from '../src/lib/chat-bridge';
import {connectionSchema,sign} from '../packages/wecom-capabilities/src/protocol';

const saved={...process.env},secret='synthetic-chat-host-secret-'.repeat(3);
const ops:Actor={id:randomUUID(),name:'合成运营',role:'ops',org_id:null,permissions:['integration.wecom.manage'],is_demo:false};
const client:Actor={id:randomUUID(),name:'合成客户',role:'client',org_id:null,permissions:[],is_demo:false};
const stranger:Actor={...ops,id:randomUUID(),name:'无授权合成运营'};
const project=randomUUID(),restricted=randomUUID();let db:Database;
const connections=[connectionSchema.parse({id:'archive_test',tenant_id:'tenant_test',channel:'wecom.archive',account_id:'seat',corp_id:'ww_test',employee_ids:['operator'],commands_enabled:true,collection_enabled:true}),connectionSchema.parse({id:'claw_test',tenant_id:'tenant_test',channel:'weixin.clawbot',account_id:'bot',state_connection_id:'archive_test',commands_enabled:true,collection_enabled:true}),connectionSchema.parse({id:'kf_test',tenant_id:'tenant_test',channel:'wecom.kf',account_id:'kf',commands_enabled:true,collection_enabled:true})];
const identity={connection_id:'archive_test',peer_id:'operator',author_kind:'member'};
const call={tool:'project.summary',input:{project_id:project}};
const request=async(body:unknown)=>{const raw=JSON.stringify(body);return handleChatGateway(db,raw,sign(secret,'/api/internal/chat-bridge',raw));};
before(async()=>{
  Object.assign(process.env,{APP_MODE:'live',CHAT_BRIDGE_SECRET:secret,CHAT_BRIDGE_CONNECTIONS_JSON:JSON.stringify(connections)});db=await createDatabase({memory:true});
  for(const a of [ops,client,stranger])await db.query('INSERT INTO users(id,name,role,permissions,is_demo) VALUES($1,$2,$3,$4,false)',[a.id,a.name,a.role,a.permissions]);
  for(const [id,owner,visibility] of [[project,ops.id,'team'],[restricted,stranger.id,'restricted']])await db.query("INSERT INTO projects(id,name,business_line,scenario,target_headcount,created_by,owner_id,visibility,is_demo) VALUES($1,'合成聊天联调项目','corporate_event','team_building',5,$2,$2,$3,false)",[id,owner,visibility]);
  await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'client')",[project,client.id]);
  await db.query('INSERT INTO wecom_identities(user_id,corp_id,wecom_userid) VALUES($1,$2,$3)',[ops.id,'ww_test','operator']);
});
after(async()=>{await db.close();for(const key of Object.keys(process.env))if(!(key in saved))delete process.env[key];Object.assign(process.env,saved);});
test('signed host gateway rejects invalid authentication and replays before trusting source identity',async()=>{
  const raw=JSON.stringify({action:'authorize',identity,call}),headers=sign(secret,'/api/internal/chat-bridge',raw);
  await assert.rejects(handleChatGateway(db,raw,{...headers,signature:'0'.repeat(64)}),/身份验证/);
  assert.equal((await handleChatGateway(db,raw,headers) as any).actor_id,ops.id);
  await assert.rejects(handleChatGateway(db,raw,headers),/重新签名/);
  await assert.rejects(request({action:'authorize',identity:{...identity,peer_id:'customer_in_group',author_kind:'external'},call}),/本人聊天身份绑定/);
  await assert.rejects(request({action:'authorize',identity,call,role:'ops'}));
});
test('workbench gateway retains project scope, uses the speaker identity, and exposes only registered tools',async()=>{
  await assert.rejects(request({action:'authorize',identity,call:{tool:'project.summary',input:{project_id:restricted}}}),/不可访问/);
  await assert.rejects(request({action:'execute',identity,call:{tool:'payment.confirm',input:{}}}));
  const grant=await request({action:'authorize',identity,call});const result=await request({action:'execute',identity,call,intent_id:randomUUID(),grant});
  assert.match((result as any).summary,/合成聊天联调项目/);assert.equal(JSON.stringify(result).includes('requirements'),false);
});
test('one-time channel binding requires a second confirmation in the logged-in workbench, then revokes immediately',async()=>{
  const start=await chatBindingCommand(db,client,'start',{connection_id:'claw_test'}) as any,peer={connection_id:'claw_test',peer_id:'synthetic_client_peer',author_kind:'external'};
  await assert.rejects(request({action:'authorize',identity:peer,call}),/本人聊天身份绑定/);
  await request({action:'binding.claim',identity:peer,code:start.command.split(' ').at(-1)});
  await assert.rejects(request({action:'authorize',identity:peer,call}),/本人聊天身份绑定/);
  await assert.rejects(chatBindingCommand(db,client,'confirm',{id:start.id,expected_peer_id:'wrong_peer'}));
  await chatBindingCommand(db,client,'confirm',{id:start.id,expected_peer_id:peer.peer_id});
  assert.equal((await request({action:'authorize',identity:peer,call}) as any).actor_id,client.id);
  assert.equal(JSON.stringify(await readChatBindings(db,client)).includes(start.command.split(' ').at(-1)),false);
  await assert.rejects(request({action:'authorize',identity:peer,call:{tool:'task.create',input:{project_id:project,title:'合成任务',acceptance_criteria:'验证完成'}}}),/权限/);
  await chatBindingCommand(db,client,'revoke',{connection_id:peer.connection_id,peer_id:peer.peer_id,author_kind:'external'});
  await assert.rejects(request({action:'authorize',identity:peer,call}),/本人聊天身份绑定/);
});
test('confirmed task command uses the existing business dispatcher and remains idempotent across process retries',async()=>{
  const taskCall={tool:'task.create',input:{project_id:project,title:'由聊天确认的合成任务',description:'合成资料',acceptance_criteria:'提供合成清单'}};
  const grant=await request({action:'authorize',identity,call:taskCall}),id=randomUUID();
  const first=await request({action:'execute',identity,call:taskCall,grant,intent_id:id}),second=await request({action:'execute',identity,call:taskCall,grant,intent_id:id});assert.deepEqual(first,second);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM tasks WHERE title=$1',[taskCall.input.title])).rows[0].n,1);
  assert.equal((await db.query('SELECT status FROM tasks WHERE id=$1',[(first as any).resource_id])).rows[0].status,'open');
  assert.equal((await db.query("SELECT count(*)::int AS n FROM audit_events WHERE action='task.create'")).rows[0].n,1);
});
test('receipts are visible in workbench, preserve monotonic state, and disappear when the source identity is revoked',async()=>{
  const grant=await request({action:'authorize',identity,call}),id=randomUUID();
  await request({action:'receipt',identity,call,receipt:{id,state:'succeeded',revision:3,grant,summary:'已查询合成项目'}});
  await request({action:'receipt',identity,call,receipt:{id,state:'queued',revision:1,grant,summary:'旧状态'}});
  const result=await readChatOperations(db,ops);assert.equal(result.find(r=>r.id===id)?.state,'succeeded');assert.equal((await readChatOperations(db,client)).length,0);
  await db.query('UPDATE wecom_identities SET revoked_at=now() WHERE user_id=$1',[ops.id]);assert.equal((await readChatOperations(db,ops)).length,0);
  await db.query('UPDATE wecom_identities SET revoked_at=NULL WHERE user_id=$1',[ops.id]);
});
test('approval/calendar status synchronizes only explicit project mappings, refuses stale updates and never invents payment',async()=>{
  await linkChatState(db,ops,{connection_id:'archive_test',kind:'approval',source_id:'synthetic_sp',project_id:project});
  const now=Date.now();await request({action:'state.sync',state:{connection_id:'archive_test',kind:'approval',source_id:'synthetic_sp',source_status:'2',observed_at:new Date(now).toISOString()}});
  await request({action:'state.sync',state:{connection_id:'archive_test',kind:'approval',source_id:'synthetic_sp',source_status:'1',observed_at:new Date(now-1000).toISOString()}});
  const result=await readChatStates(db,ops,project);assert.equal(result[0].source_status,'2');assert.equal((await readChatStates(db,client,project)).length,0);
  assert.equal((await db.query('SELECT stage FROM projects WHERE id=$1',[project])).rows[0].stage,'needs_confirmation');
  const unknown=await request({action:'state.sync',state:{connection_id:'archive_test',kind:'approval',source_id:'unmapped',source_status:'2',observed_at:new Date(now).toISOString()}});assert.equal((unknown as any).updated,false);
});
test('workbench endpoints retain the selected workspace role instead of silently restoring the primary operator role',async()=>{
  const customerContext:Actor={...ops,role:'client',permissions:[]};
  await assert.rejects(linkChatState(db,customerContext,{connection_id:'archive_test',kind:'calendar',source_id:'no_context_upgrade',project_id:project}),/权限/);
  assert.equal((await readChatStates(db,customerContext,project)).length,0);
  assert.equal((await readChatOperations(db,customerContext)).length,0);
});
