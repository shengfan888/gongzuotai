import {randomBytes,randomUUID} from 'node:crypto';
import {z} from 'zod';
import {type Database,type Sql,type Actor,DomainError,invariant,requireRole} from './contracts';
import {projectAccess,audit} from './access';
import {userProjection,availableContexts} from './auth';
import {executeCommand} from './dispatch';
import {configureChatSync,claimChatSync,finishChatSync,syncFinishSchema} from './chat-sync';
import {toolSchema,connectionSchema,verify,sign,digest,BridgeError,type ToolCall,type Identity,type GateResult,type SignedHeaders} from '../../packages/wecom-capabilities/src/protocol';

const identitySchema=z.object({connection_id:z.string().min(1).max(256),peer_id:z.string().min(1).max(256),author_kind:z.enum(['member','external','system'])}).strict();
const stateSnapshot=z.object({title:z.string().max(128).optional(),start_at:z.string().datetime({offset:true}).optional(),end_at:z.string().datetime({offset:true}).optional(),participant_responses:z.record(z.string().regex(/^(unknown|[0-9]{1,3})$/),z.number().int().min(0).max(10000)).optional()}).strict();
const configured=()=>z.array(connectionSchema).parse(JSON.parse(process.env.CHAT_BRIDGE_CONNECTIONS_JSON||'[]'));
function connection(id:string){const c=configured().find(c=>c.id===id);invariant(c,'聊天连接未登记。','CONNECTION_UNKNOWN',404);return c;}
function stateConnection(id:string){const c=connection(id);return c.state_connection_id?connection(c.state_connection_id):c;}
async function active(db:Sql,actor:Actor) {
  const row=(await db.query("SELECT * FROM users WHERE id=$1 AND status='active'",[actor.id])).rows[0];invariant(row,'账号不可用。','ACCESS_DENIED',403);
  const contexts=await availableContexts(db,userProjection(row));invariant(contexts.some(c=>c.role===actor.role&&c.org_id===actor.org_id),'当前工作身份已失效。','ACCESS_DENIED',403);
  return userProjection({...row,role:actor.role,org_id:actor.org_id,permissions:actor.role===row.role?row.permissions:[]});
}
async function actorFor(db:Sql,identity:Identity) {
  const c=connection(identity.connection_id);invariant(c.commands_enabled,'此连接的指令功能未启用。','COMMANDS_DISABLED',403);
  let row:Record<string,any>|undefined;
  if(c.channel==='wecom.archive'&&identity.author_kind==='member'&&c.employee_ids.includes(identity.peer_id)) {
    row=(await db.query(`SELECT u.*,i.verified_at AS binding_time FROM wecom_identities i JOIN users u ON u.id=i.user_id
      WHERE i.corp_id=$1 AND i.wecom_userid=$2 AND i.revoked_at IS NULL AND u.status='active'`,[c.corp_id,identity.peer_id])).rows[0];
    if(row)return {actor:userProjection(row),binding_revision:'wecom:'+new Date(row.binding_time).toISOString()};
  }
  row=(await db.query(`SELECT u.*,b.revision AS binding_revision FROM chat_identity_bindings b JOIN users u ON u.id=b.user_id
    WHERE b.connection_id=$1 AND b.peer_id=$2 AND b.author_kind=$3 AND b.revoked_at IS NULL AND u.status='active'`,[c.id,identity.peer_id,identity.author_kind])).rows[0];
  invariant(row,'请先在工作台完成本人聊天身份绑定。','ACTOR_UNBOUND',403);
  return {actor:userProjection(row),binding_revision:String(row.binding_revision)};
}
async function authorize(db:Sql,identity:Identity,call:ToolCall) {
  const grant=await actorFor(db,identity),actor=grant.actor,c=connection(identity.connection_id);
  // Customer-service sessions expose customer-facing summaries. Staff-only tools require archive/member or ClawBot bindings.
  if(c.channel==='wecom.kf'&&!c.internal_tools_enabled)invariant(['project.summary','task.status'].includes(call.tool),'客服入口未开放此内部工具。','ACCESS_DENIED',403);
  if(call.tool==='project.summary'||call.tool==='task.create')await projectAccess(db,actor,call.input.project_id,call.tool==='task.create'?'write':'read');
  if(call.tool==='task.create')requireRole(actor,['ops']);
  if(call.tool==='task.status'){
    const task=(await db.query('SELECT project_id,created_by,assignee_id,reviewer_id,assigned_org_id FROM tasks WHERE id=$1',[call.input.task_id])).rows[0];invariant(task,'任务不存在或不可访问。','NOT_FOUND',404);await projectAccess(db,actor,task.project_id);
    invariant(['ops','finance'].includes(actor.role)||[task.created_by,task.assignee_id,task.reviewer_id].includes(actor.id)||Boolean(task.assigned_org_id&&task.assigned_org_id===actor.org_id),'任务不存在或不可访问。','NOT_FOUND',404);
  }
  if(call.tool==='calendar.status'||call.tool==='approval.status'){
    // An opaque source number is not authority. A project-scoped mapping must already exist.
    const state=(await db.query('SELECT project_id FROM chat_external_states WHERE connection_id=$1 AND kind=$2 AND source_id=$3',[stateConnection(identity.connection_id).id,call.tool.split('.')[0],call.input.source_id])).rows[0];
    invariant(state,'外部状态未关联到可访问项目。','NOT_FOUND',404);await projectAccess(db,actor,state.project_id);
    if(call.tool==='approval.status')invariant(['ops','finance'].includes(actor.role),'审批状态仅向对应内部岗位开放。','ACCESS_DENIED',403);
  }
  return grant;
}
export async function readChatBindings(db:Sql,actor:Actor) {
  await active(db,actor);
  return {server_time:new Date().toISOString(),chat_work_identity:(await db.query('SELECT role,org_id FROM users WHERE id=$1',[actor.id])).rows[0],control_configured:Boolean(process.env.CHAT_SERVICE_ORIGIN&&process.env.CHAT_SERVICE_CONTROL_KEY_ID&&(process.env.CHAT_SERVICE_CONTROL_SECRET?.length||0)>=32),connections:configured().map(c=>({id:c.id,name:c.display_name||c.id,channel:c.channel,commands_enabled:c.commands_enabled,collection_enabled:c.collection_enabled,state_sync_enabled:c.state_sync_enabled,state_capable:Boolean(c.corp_id&&(c.channel==='wecom.state'||c.state_sync_enabled))})),bindings:(await db.query('SELECT connection_id,peer_id,author_kind,revision,verified_at,revoked_at FROM chat_identity_bindings WHERE user_id=$1',[actor.id])).rows,challenges:(await db.query("SELECT id,connection_id,status,peer_id,author_kind,expires_at FROM chat_binding_challenges WHERE user_id=$1 AND expires_at>now() ORDER BY created_at DESC LIMIT 10",[actor.id])).rows};
}
export async function chatBindingCommand(db:Database,actor:Actor,action:string,input:unknown) {
  const user=await active(db,actor);invariant(!user.is_demo,'演示身份不能绑定真实渠道。','ACCESS_DENIED',403);
  if(action==='start'){
    const p=z.object({connection_id:z.string()}).strict().parse(input);const c=connection(p.connection_id);
    invariant(c.channel!=='wecom.state'&&c.collection_enabled&&c.commands_enabled,'请先启用此聊天连接的采集与指令入口。','CONNECTION_UNAVAILABLE',409);
    const id=randomUUID(),code=randomBytes(32).toString('base64url');
    await db.transaction(async tx=>{
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))',['chat.binding.'+actor.id]);
      const count=(await tx.query("SELECT count(*)::int AS n FROM chat_binding_challenges WHERE user_id=$1 AND created_at>now()-interval '10 minutes'",[actor.id])).rows[0].n;
      invariant(count<5,'绑定请求过于频繁。','RATE_LIMITED',429);
      await tx.query("INSERT INTO chat_binding_challenges(id,user_id,connection_id,code_hash,status,expires_at) VALUES($1,$2,$3,$4,'pending',now()+interval '10 minutes')",[id,actor.id,p.connection_id,digest(code)]);
      await audit(tx,actor,'chat.binding.started',id,{connection_id:p.connection_id});
    });const primary=(await db.query('SELECT role,org_id FROM users WHERE id=$1',[actor.id])).rows[0];return {id,command:'/工作台 绑定 '+code,expires_in:600,chat_work_identity:primary,next:'聊天绑定使用账号主工作身份；在本人聊天发送后，回工作台核对账号与工作身份并确认'};
  }
  if(action==='cancel'){
    const p=z.object({id:z.string().uuid()}).strict().parse(input);
    await db.query("UPDATE chat_binding_challenges SET status='revoked' WHERE id=$1 AND user_id=$2 AND status IN ('pending','claimed')",[p.id,actor.id]);return {cancelled:true};
  }
  if(action==='confirm'){
    const p=z.object({id:z.string().uuid(),expected_peer_id:z.string().min(1).max(256)}).strict().parse(input);
    return db.transaction(async tx=>{
      const challenge=(await tx.query("SELECT * FROM chat_binding_challenges WHERE id=$1 AND user_id=$2 AND expires_at>now() FOR UPDATE",[p.id,actor.id])).rows[0];
      invariant(challenge?.status==='claimed'&&challenge.peer_id===p.expected_peer_id,'绑定对象改变或验证已过期。','BINDING_INVALID',409);
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`chat.peer.${challenge.connection_id}.${challenge.peer_id}.${challenge.author_kind}`]);
      const old=(await tx.query('SELECT user_id,revoked_at FROM chat_identity_bindings WHERE connection_id=$1 AND peer_id=$2 AND author_kind=$3',[challenge.connection_id,challenge.peer_id,challenge.author_kind])).rows[0];
      invariant(!old||old.revoked_at||old.user_id===actor.id,'此聊天身份已绑定其他账户。','BINDING_CONFLICT',409);
      await tx.query(`INSERT INTO chat_identity_bindings(connection_id,peer_id,author_kind,user_id,revision) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(connection_id,peer_id,author_kind) DO UPDATE SET user_id=$4,revision=$5,verified_at=now(),revoked_at=NULL`,[challenge.connection_id,challenge.peer_id,challenge.author_kind,actor.id,randomUUID()]);
      await tx.query("UPDATE chat_binding_challenges SET status='confirmed' WHERE id=$1",[p.id]);await audit(tx,actor,'chat.binding.confirmed',p.id);return {bound:true};
    });
  }
  const p=z.object({connection_id:z.string(),peer_id:z.string(),author_kind:z.enum(['member','external'])}).strict().parse(input);
  invariant(action==='revoke','操作未登记。','INVALID_INPUT',400);
  return db.transaction(async tx=>{await tx.query('UPDATE chat_identity_bindings SET revoked_at=now(),revision=$4 WHERE connection_id=$1 AND peer_id=$2 AND author_kind=$3 AND user_id=$5',[p.connection_id,p.peer_id,p.author_kind,randomUUID(),actor.id]);await tx.query("UPDATE chat_binding_challenges SET status='revoked' WHERE user_id=$1 AND connection_id=$2 AND status IN ('pending','claimed')",[actor.id,p.connection_id]);await audit(tx,actor,'chat.binding.revoked',actor.id,{connection_id:p.connection_id});return {revoked:true};});
}
export async function linkChatState(db:Database,actor:Actor,input:unknown) {
  const user=await active(db,actor);requireRole(user,['ops']);invariant(user.permissions.includes('integration.wecom.manage'),'需要企微集成管理权限。','ACCESS_DENIED',403);
  invariant(!user.is_demo,'演示身份不能关联真实企微来源。','ACCESS_DENIED',403);
  const p=z.object({connection_id:z.string(),kind:z.enum(['calendar','approval']),source_id:z.string().min(1).max(256),project_id:z.string().uuid(),interval_seconds:z.number().int().min(60).max(86400).default(300)}).strict().parse(input);
  const c=connection(p.connection_id);invariant(c.corp_id,'此连接没有登记企业身份。','CONNECTION_UNAVAILABLE',409);
  return db.transaction(async tx=>{await projectAccess(tx,user,p.project_id,'write');const inserted=await tx.query('INSERT INTO chat_external_states(connection_id,kind,source_id,project_id,linked_by,interval_seconds) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING source_id',[p.connection_id,p.kind,p.source_id,p.project_id,user.id,p.interval_seconds]);invariant(inserted.rows.length,'此来源已关联，请在已有记录中调整同步。','STATE_ALREADY_LINKED',409);await audit(tx,user,'chat.state.linked',p.project_id,{kind:p.kind,source_id:p.source_id});return {linked:true,synchronized:false};});
}
export async function chatSyncCommand(db:Database,actor:Actor,input:unknown){return configureChatSync(db,await active(db,actor),input,configured());}
export async function readChatStates(db:Sql,actor:Actor,projectId:string) {
  const user=await active(db,actor);await projectAccess(db,user,z.string().uuid().parse(projectId));
  return (await db.query('SELECT connection_id,kind,source_id,source_status,source_snapshot,observed_at,revision,sync_enabled,interval_seconds,sync_status,last_attempt_at,last_error,next_poll_at FROM chat_external_states WHERE project_id=$1 AND (kind<>\'approval\' OR $2::boolean) ORDER BY kind,source_id',[projectId,['ops','finance'].includes(user.role)])).rows;
}
export async function readChatOperations(db:Sql,actor:Actor) {
  const current=await active(db,actor);const rows=(await db.query('SELECT * FROM chat_operations WHERE user_id=$1 ORDER BY updated_at DESC,id LIMIT 100',[actor.id])).rows;
  const visible=[];for(const row of rows){try{const source=await authorize(db,{connection_id:row.connection_id,peer_id:row.peer_id,author_kind:row.author_kind},toolSchema.parse(row.call));if(source.actor.role!==current.role||source.actor.org_id!==current.org_id)continue;visible.push({id:row.id,call:row.call,state:row.state,revision:row.revision,summary:row.summary,updated_at:row.updated_at,expires_at:row.expires_at,delivery:row.delivery,connection_id:row.connection_id});}catch(e){if(!(e instanceof DomainError)&&!(e instanceof z.ZodError))throw e;}}
  return visible;
}
export async function controlChatOperation(db:Sql,actor:Actor,input:unknown) {
  const current=await active(db,actor);const p=z.object({id:z.string().uuid(),action:z.enum(['confirm','cancel']),expected_revision:z.number().int().positive()}).strict().parse(input);
  const row=(await db.query('SELECT * FROM chat_operations WHERE id=$1 AND user_id=$2',[p.id,actor.id])).rows[0];invariant(row&&row.revision===p.expected_revision,'指令已变化，请重新查看后确认。','VERSION_CONFLICT',409);
  const source=await authorize(db,{connection_id:row.connection_id,peer_id:row.peer_id,author_kind:row.author_kind},toolSchema.parse(row.call));invariant(source.actor.role===current.role&&source.actor.org_id===current.org_id,'请切换到此聊天绑定的主工作身份后确认。','WORKSPACE_CONTEXT_REQUIRED',403);
  await chatServiceRequest('/bridge/v1/workbench-control',{intent_id:p.id,actor_id:actor.id,action:p.action});
  return {requested:true,id:p.id,next:'等待独立服务同步最新状态'};
}
async function chatServiceRequest(path:string,input:unknown){
  const origin=process.env.CHAT_SERVICE_ORIGIN,secret=process.env.CHAT_SERVICE_CONTROL_SECRET,key=process.env.CHAT_SERVICE_CONTROL_KEY_ID;
  invariant(origin&&secret&&secret.length>=32&&key,'独立聊天服务尚未配置。','CHAT_SERVICE_UNAVAILABLE',503);
  const url=new URL(path,origin);invariant(!url.username&&!url.password&&(url.protocol==='https:'||url.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(url.hostname)),'聊天服务地址无效。');
  const raw=JSON.stringify(input),h=sign(secret,url.pathname,raw,Date.now(),key);
  let res:Response;try{res=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json','x-chat-key':key,'x-chat-timestamp':h.timestamp,'x-chat-nonce':h.nonce,'x-chat-signature':h.signature},body:raw,redirect:'error',signal:AbortSignal.timeout(10000)});}catch{throw new DomainError(503,'CHAT_CONTROL_UNKNOWN','请求结果待核对，请刷新指令状态。');}
  invariant(res.ok,'指令未获确认，请刷新状态后重试。','CHAT_CONTROL_REJECTED',409);
  const reader=res.body?.getReader(),chunks:Uint8Array[]=[];let size=0;if(reader)while(true){const part=await reader.read();if(part.done)break;size+=part.value.byteLength;if(size>65536){await reader.cancel();throw new DomainError(502,'CHAT_RESPONSE_INVALID','服务返回过大，请检查连接。');}chunks.push(part.value);}
  return JSON.parse(Buffer.concat(chunks).toString('utf8')).data;
}
export async function readChatAgentStatus(db:Sql,actor:Actor){
  await active(db,actor);const bindings=(await db.query('SELECT connection_id,peer_id FROM chat_identity_bindings WHERE user_id=$1 AND revoked_at IS NULL ORDER BY verified_at DESC LIMIT 30',[actor.id])).rows;
  if(!process.env.CHAT_SERVICE_ORIGIN||!process.env.CHAT_SERVICE_CONTROL_SECRET||!process.env.CHAT_SERVICE_CONTROL_KEY_ID)return {reachable:false,reason:'独立聊天服务未配置',agents:[]};
  try{return {reachable:true,agents:await chatServiceRequest('/bridge/v1/workbench-status',{bindings})};}catch{return {reachable:false,reason:'独立聊天服务暂不可达，请检查后端进程与连接配置',agents:[]};}
}
export async function handleChatGateway(db:Database,raw:string,headers:SignedHeaders,now=Date.now()) {
  try{verify(process.env.CHAT_BRIDGE_SECRET||'','/api/internal/chat-bridge',raw,headers,now);}catch(e){if(e instanceof BridgeError)throw new DomainError(e.status,e.code,'聊天服务身份验证未通过。');throw e;}
  await db.transaction(async tx=>{await tx.query('DELETE FROM chat_bridge_nonces WHERE expires_at<now()');const nonce=await tx.query("INSERT INTO chat_bridge_nonces(nonce,expires_at) VALUES($1,now()+interval '2 minutes') ON CONFLICT DO NOTHING RETURNING nonce",[headers.nonce]);invariant(nonce.rows.length,'请求已处理，请重新签名。','REPLAY_DENIED',409);});
  const body=z.object({action:z.enum(['authorize','resolve','agent.context','execute','binding.claim','state.sync','state.claim','state.finish','receipt']),identity:identitySchema.optional(),call:toolSchema.optional(),intent_id:z.string().uuid().optional(),grant:z.object({actor_id:z.string().uuid(),binding_revision:z.string()}).strict().optional(),code:z.string().optional(),sync:syncFinishSchema.optional(),receipt:z.object({id:z.string().uuid(),state:z.enum(['awaiting_confirmation','queued','running','succeeded','failed','unknown','cancelled']),revision:z.number().int().positive(),grant:z.object({actor_id:z.string().uuid(),binding_revision:z.string()}).strict(),summary:z.string().max(4000),expires_at:z.string().datetime({offset:true}).optional(),delivery:z.array(z.object({phase:z.string().max(100),state:z.enum(['pending','sending','provider_accepted','failed','unknown','waiting_user','blocked','workbench_only']),error_code:z.string().max(100).nullable()}).strict()).max(20).optional()}).strict().optional(),state:z.object({connection_id:z.string(),kind:z.enum(['calendar','approval']),source_id:z.string(),source_status:z.string().min(1).max(100),observed_at:z.string().datetime({offset:true}),snapshot:stateSnapshot.optional()}).strict().optional()}).strict().parse(JSON.parse(raw));
  if(body.action==='state.claim')return claimChatSync(db,configured(),now);
  if(body.action==='state.finish')return finishChatSync(db,body.sync,configured(),now);
  if(body.action==='state.sync'){
    invariant(body.state,'缺少状态。');const s=body.state,c=connection(s.connection_id);invariant(c.corp_id,'缺少企微企业身份。');
    invariant(Date.parse(s.observed_at)<=now+30_000&&Date.parse(s.observed_at)>=now-5*60_000,'仅接收当前上游回读的状态。','STALE_STATE',409);
    const updated=await db.query(`UPDATE chat_external_states SET source_status=$4,observed_at=$5,source_snapshot=$6,revision=revision+1 WHERE connection_id=$1 AND kind=$2 AND source_id=$3 AND (observed_at IS NULL OR observed_at<$5) RETURNING source_id`,[s.connection_id,s.kind,s.source_id,s.source_status,s.observed_at,JSON.stringify(s.snapshot||{})]);
    return {updated:updated.rows.length>0,affects_business_payment:false};
  }
  invariant(body.identity,'缺少来源身份。');const ident=body.identity;connection(ident.connection_id);
  if(body.action==='resolve'){const resolved=await actorFor(db,ident);return {actor_id:resolved.actor.id,binding_revision:resolved.binding_revision};}
  if(body.action==='agent.context')return agentContext(db,ident);
  if(body.action==='binding.claim'){
    const code=z.string().regex(/^[A-Za-z0-9_-]{43}$/).parse(body.code);invariant(ident.author_kind!=='system','系统消息不能绑定。','ACCESS_DENIED',403);
    return db.transaction(async tx=>{const current=(await tx.query('SELECT * FROM chat_binding_challenges WHERE code_hash=$1 AND connection_id=$2 AND expires_at>now() FOR UPDATE',[digest(code),ident.connection_id])).rows[0];
      invariant(current&&(current.status==='pending'||(current.status==='claimed'&&current.peer_id===ident.peer_id&&current.author_kind===ident.author_kind)),'验证码不可用。','BINDING_INVALID',409);
      await tx.query("UPDATE chat_binding_challenges SET status='claimed',peer_id=$2,author_kind=$3 WHERE id=$1",[current.id,ident.peer_id,ident.author_kind]);return {state:'awaiting_web_confirmation'};});
  }
  invariant(body.call,'缺少工具。');const call=body.call,grant=await authorize(db,ident,call);
  if(body.action==='authorize')return {actor_id:grant.actor.id,binding_revision:grant.binding_revision} satisfies GateResult;
  if(body.action==='receipt'){
    const r=body.receipt;invariant(r&&r.grant.actor_id===grant.actor.id&&r.grant.binding_revision===grant.binding_revision,'身份绑定已改变。','GRANT_CHANGED',403);
    const existing=(await db.query('SELECT user_id,connection_id,peer_id FROM chat_operations WHERE id=$1',[r.id])).rows[0];invariant(!existing||existing.user_id===grant.actor.id&&existing.connection_id===ident.connection_id&&existing.peer_id===ident.peer_id,'指令标识冲突。','INTENT_CONFLICT',409);
    await db.query(`INSERT INTO chat_operations(id,user_id,connection_id,peer_id,author_kind,call,state,revision,summary,expires_at,delivery) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
      ON CONFLICT(id) DO UPDATE SET state=$7,revision=$8,summary=$9,expires_at=$10,delivery=$11,updated_at=now() WHERE chat_operations.revision<$8`,[r.id,grant.actor.id,ident.connection_id,ident.peer_id,ident.author_kind,JSON.stringify(call),r.state,r.revision,r.summary,r.expires_at||null,JSON.stringify(r.delivery||[])]);return {saved:true};
  }
  invariant(body.intent_id&&body.grant&&body.grant.actor_id===grant.actor.id&&body.grant.binding_revision===grant.binding_revision,'绑定或当前授权已改变。','GRANT_CHANGED',403);
  const actor=grant.actor;
  if(call.tool==='task.create') {
    const task=await executeCommand(db,actor,{action:'task.create',payload:call.input},'chat_'+body.intent_id.replaceAll('-',''));
    return {summary:`已创建待办 ${task.id}，状态 ${task.status}；尚未完成或验收。`,resource_id:task.id};
  }
  if(call.tool==='project.summary'){const p=await projectAccess(db,actor,call.input.project_id);return {summary:`项目 ${p.name}；阶段 ${p.stage}；版本 ${p.revision}。`,resource_id:p.id};}
  if(call.tool==='task.status'){const t=(await db.query('SELECT id,title,status,revision FROM tasks WHERE id=$1',[call.input.task_id])).rows[0];return {summary:`任务 ${t.title}；状态 ${t.status}；版本 ${t.revision}。`,resource_id:t.id};}
  const state=(await db.query('SELECT source_status,observed_at FROM chat_external_states WHERE connection_id=$1 AND kind=$2 AND source_id=$3',[stateConnection(ident.connection_id).id,call.tool.split('.')[0],call.input.source_id])).rows[0];
  return {summary:state.observed_at?`企微${call.tool==='calendar.status'?'日程':'审批'}源状态 ${state.source_status}；同步时间 ${new Date(state.observed_at).toISOString()}。`:'此项已关联，尚未从企微同步状态。'};
}

async function agentContext(db:Sql,identity:Identity){
  const {actor}=await actorFor(db,identity);
  const rows=(await db.query(`SELECT DISTINCT p.id,p.name,p.updated_at FROM projects p LEFT JOIN project_members m ON m.project_id=p.id AND m.user_id=$1 AND m.status='active' AND (m.expires_at IS NULL OR m.expires_at>now())
    WHERE ($2::boolean OR m.user_id IS NOT NULL OR p.created_by=$1) AND (p.visibility<>'restricted' OR p.created_by=$1 OR p.owner_id=$1 OR m.user_id IS NOT NULL OR $3::boolean) ORDER BY p.updated_at DESC LIMIT 20`,[actor.id,actor.role==='ops'||actor.role==='finance'&&actor.permissions.includes('project.finance'),actor.permissions.includes('project.restricted.read')||actor.role==='finance'&&actor.permissions.includes('project.finance')])).rows;
  const projects=rows.map(p=>({id:p.id,name:p.name})),ids=projects.map(p=>p.id);
  const tasks=(await db.query(`SELECT id,title,project_id FROM tasks WHERE project_id=ANY($1::uuid[]) AND ($2::boolean OR created_by=$3 OR assignee_id=$3 OR reviewer_id=$3 OR assigned_org_id=$4) ORDER BY created_at DESC LIMIT 20`,[ids,['ops','finance'].includes(actor.role),actor.id,actor.org_id])).rows;
  const states=(await db.query("SELECT source_id,kind,project_id FROM chat_external_states WHERE connection_id=$1 AND project_id=ANY($2::uuid[]) AND (kind<>'approval' OR $3::boolean) ORDER BY kind,source_id LIMIT 30",[stateConnection(identity.connection_id).id,ids,['ops','finance'].includes(actor.role)])).rows;
  return {projects,tasks,states,tools:['project.summary','task.status','calendar.status',...(['ops','finance'].includes(actor.role)?['approval.status']:[]),...(actor.role==='ops'?['task.create']:[])]};
}
