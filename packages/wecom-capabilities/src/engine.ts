import {randomUUID} from 'node:crypto';
import {type Database,type Sql,Vault} from './store.js';
import {BridgeError,canonical,digest,ensure,messageSchema,parseCommand,toolSchema,type Connection,type Message,type HostGateway,type Identity,type ToolCall} from './protocol.js';

export interface Sender {
  // Checked immediately before reserving a send; provider remains the final authority.
  available(connection:Connection,message:Message):Promise<boolean>;
  send(connection:Connection,message:Message,text:string,id:string):Promise<{provider_id:string|null}>;
}
const errorCode=(e:unknown)=>e instanceof BridgeError?e.code:'OUTCOME_UNKNOWN';
const scope=(c:Connection,id:string)=>`${c.tenant_id}/${c.id}/${id}`;
const identity=(c:Connection,m:Message):Identity=>({connection_id:c.id,peer_id:m.author_id,author_kind:m.author_kind});
export class ChatEngine {
  constructor(readonly db:Database,readonly vault:Vault,readonly connections:Connection[],readonly host:HostGateway,readonly sender:Sender,readonly now:()=>number=Date.now) {
    ensure(new Set(connections.map(c=>c.id)).size===connections.length,'DUPLICATE_CONNECTION');
  }
  connection(id:string) {const c=this.connections.find(c=>c.id===id);ensure(c,'CONNECTION_UNKNOWN',404);return c;}
  private async message(tx:Sql,c:Connection,id:string) {
    const row=(await tx.query('SELECT * FROM cc_messages WHERE id=$1 AND tenant_id=$2 AND connection_id=$3',[id,c.tenant_id,c.id])).rows[0];
    ensure(row,'MESSAGE_NOT_FOUND',404);return {row,value:this.vault.open<Message>(row.payload_cipher,scope(c,id))};
  }
  async ingest(connectionId:string,input:unknown) {
    const c=this.connection(connectionId),m=messageSchema.parse(input),hash=digest(canonical(m));
    ensure(c.collection_enabled&&m.collection_allowed,'COLLECTION_NOT_AUTHORIZED',403);
    ensure(Date.parse(m.occurred_at)<=this.now()+30_000,'MESSAGE_FROM_FUTURE');
    return this.db.transaction(async tx=>{
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))',[scope(c,m.message_id)]);
      const old=(await tx.query('SELECT id,payload_hash FROM cc_messages WHERE tenant_id=$1 AND connection_id=$2 AND provider_id=$3',[c.tenant_id,c.id,m.message_id])).rows[0];
      if(old){ensure(old.payload_hash===hash,'SOURCE_MESSAGE_CONFLICT',409);return {id:old.id as string,duplicate:true};}
      const id=randomUUID();await tx.query('INSERT INTO cc_messages(id,tenant_id,connection_id,provider_id,peer_id,conversation_id,occurred_at,payload_cipher,payload_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',[id,c.tenant_id,c.id,m.message_id,m.author_id,m.conversation_id,m.occurred_at,this.vault.seal(m,scope(c,id)),hash]);
      if(c.channel==='wecom.kf'&&m.origin==='human')await tx.query(`INSERT INTO cc_reply_windows(tenant_id,connection_id,conversation_id,latest_user_at,remaining) VALUES($1,$2,$3,$4,5)
        ON CONFLICT(tenant_id,connection_id,conversation_id) DO UPDATE SET latest_user_at=EXCLUDED.latest_user_at,remaining=5
        WHERE cc_reply_windows.latest_user_at<EXCLUDED.latest_user_at`,[c.tenant_id,c.id,m.conversation_id,m.occurred_at]);
      if(c.channel==='wecom.kf'&&m.raw.event&&typeof m.raw.event==='object'){
        const event=m.raw.event as Record<string,unknown>;
        if(event.event_type==='msg_send_fail'&&typeof event.fail_msgid==='string')await tx.query("UPDATE cc_outbox SET state='failed',error_code='PROVIDER_SEND_FAILED' WHERE tenant_id=$1 AND connection_id=$2 AND conversation_id=$3 AND (provider_id=$4 OR replace(id::text,'-','')=$4) AND state IN ('sending','provider_accepted','unknown')",[c.tenant_id,c.id,m.conversation_id,event.fail_msgid]);
        if(event.event_type==='session_status_change')await tx.query("UPDATE cc_outbox SET state='waiting_user',error_code='HUMAN_SESSION_CHANGED' WHERE tenant_id=$1 AND connection_id=$2 AND conversation_id=$3 AND state='pending'",[c.tenant_id,c.id,m.conversation_id]);
      }
      return {id,duplicate:false};
    });
  }
  private mayCommand(c:Connection,m:Message) {
    ensure(c.commands_enabled,'COMMANDS_DISABLED',403);
    ensure(m.origin==='human'&&m.kind==='text','NOT_A_HUMAN_TEXT_COMMAND',403);
    ensure(!m.is_group||c.allowed_groups.includes(m.conversation_id),'GROUP_NOT_ENABLED',403);
    ensure(this.now()-Date.parse(m.occurred_at)<=300_000,'HISTORICAL_MESSAGE_NOT_EXECUTABLE',409);
  }
  private async outbox(tx:Sql,c:Connection,intent:Record<string,any>,sourceId:string,m:Message,phase:string,text:string,forceWorkbench=false) {
    const id=randomUUID();
    const state=c.channel==='wecom.archive'||m.is_group||forceWorkbench?'workbench_only':'pending';
    await tx.query(`INSERT INTO cc_outbox(id,intent_id,message_id,tenant_id,connection_id,peer_id,conversation_id,phase,payload_cipher,state)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(intent_id,phase) DO NOTHING`,[id,intent.id,sourceId,c.tenant_id,c.id,m.author_id,m.conversation_id,phase,this.vault.seal({text},scope(c,id)),state]);
  }
  async process(connectionId:string,messageId:string) {
    const c=this.connection(connectionId),{row,value:m}=await this.message(this.db,c,messageId);
    if(row.state!=='received')return {state:row.state};
    try {
      if(m.origin!=='human'||m.kind!=='text'){await this.db.query("UPDATE cc_messages SET state='collected' WHERE id=$1 AND state='received'",[messageId]);return {state:'collected'};}
      const command=parseCommand(m.text);
      if(command.kind==='none'){await this.db.query("UPDATE cc_messages SET state='collected' WHERE id=$1 AND state='received'",[messageId]);return {state:'collected',agent_candidate:c.channel!=='wecom.archive'};}
      this.mayCommand(c,m);
      if(command.kind==='plan'){
        ensure(!m.is_group&&c.channel!=='wecom.archive','AGENT_PROPOSAL_DIRECT_ONLY',403);
        await this.db.query("UPDATE cc_messages SET state='agent_requested' WHERE id=$1 AND state='received'",[messageId]);return {state:'agent_requested'};
      }
      if(command.kind==='bind'){
        ensure(!m.is_group,'BIND_IN_DIRECT_CHAT_ONLY',403);await this.host.claimBinding(identity(c,m),command.code);
        await this.db.query("UPDATE cc_messages SET state='binding_pending_web_confirmation' WHERE id=$1",[messageId]);return {state:'binding_pending_web_confirmation'};
      }
      if(command.kind==='tool')return await this.createIntent(c,messageId,m,command.call,false);
      return await this.control(c,messageId,m,command);
    }catch(e){
      const code=e instanceof BridgeError?e.code:e instanceof Error&&e.name==='ZodError'?'COMMAND_SYNTAX':'AUTHORIZATION_UNAVAILABLE';
      await this.db.query("UPDATE cc_messages SET state=$2 WHERE id=$1 AND state='received'",[messageId,code]);
      return {state:code};
    }
  }
  async propose(connectionId:string,messageId:string,input:unknown,agentLease?:string) {
    const c=this.connection(connectionId),{value:m}=await this.message(this.db,c,messageId);
    this.mayCommand(c,m);
    // Group/archive discussion is evidence only until the actual author explicitly invokes the tool.
    ensure(!m.is_group&&c.channel!=='wecom.archive','AGENT_PROPOSAL_DIRECT_ONLY',403);
    return this.createIntent(c,messageId,m,toolSchema.parse(input),true,agentLease);
  }
  private async createIntent(c:Connection,messageId:string,m:Message,call:ToolCall,agent:boolean,agentLease?:string) {
    const grant=await this.host.authorize(identity(c,m),call);
    return this.db.transaction(async tx=>{
      await tx.query('SELECT id FROM cc_messages WHERE id=$1 FOR UPDATE',[messageId]);
      if(agentLease)await this.requireAgentLease(tx,messageId,agentLease);
      const old=(await tx.query('SELECT * FROM cc_intents WHERE message_id=$1',[messageId])).rows[0];
      if(old){ensure(canonical(this.vault.open(old.payload_cipher,scope(c,old.id)))===canonical(call),'INTENT_CONFLICT',409);return {id:old.id,state:old.state};}
      ensure(!(await tx.query('SELECT 1 FROM cc_agent_replies WHERE message_id=$1',[messageId])).rows.length,'AGENT_REPLY_CONFLICT',409);
      const id=randomUUID(),state=agent||call.tool==='task.create'?'awaiting_confirmation':'queued';
      await tx.query(`INSERT INTO cc_intents(id,tenant_id,connection_id,message_id,peer_id,conversation_id,tool,payload_cipher,state,actor_id,binding_revision,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,[id,c.tenant_id,c.id,messageId,m.author_id,m.conversation_id,call.tool,this.vault.seal(call,scope(c,id)),state,grant.actor_id,grant.binding_revision,new Date(this.now()+600_000).toISOString()]);
      await tx.query("UPDATE cc_messages SET state='intent_created' WHERE id=$1",[messageId]);
      if(state==='awaiting_confirmation'){
        const details=call.tool==='task.create'?`项目 ${call.input.project_id}；任务 ${call.input.title}；说明 ${call.input.description||'无'}；验收 ${call.input.acceptance_criteria}`:`${call.tool} ${canonical(call.input)}`;
        const content=`待确认 ${id}\n${details}\n确认后执行：/工作台 确认 ${id}`;
        // A model proposal by itself grants neither execution nor an unsolicited outbound message.
        await this.outbox(tx,c,{id},messageId,m,'draft',content,agent&&c.channel!=='weixin.clawbot'&&parseCommand(m.text).kind!=='plan');
      }
      return {id,state};
    });
  }
  private async control(c:Connection,sourceId:string,m:Message,command:{kind:'confirm'|'cancel'|'progress';intent_id:string}) {
    const intent=(await this.db.query('SELECT * FROM cc_intents WHERE id=$1 AND tenant_id=$2 AND connection_id=$3 AND peer_id=$4 AND conversation_id=$5',[command.intent_id,c.tenant_id,c.id,m.author_id,m.conversation_id])).rows[0];
    ensure(intent,'INTENT_NOT_FOUND',404);
    const call=this.vault.open<ToolCall>(intent.payload_cipher,scope(c,intent.id));
    const grant=await this.host.authorize(identity(c,m),call);
    ensure(grant.actor_id===intent.actor_id&&grant.binding_revision===intent.binding_revision,'GRANT_CHANGED',403);
    return this.db.transaction(async tx=>{
      const current=(await tx.query('SELECT * FROM cc_intents WHERE id=$1 FOR UPDATE',[intent.id])).rows[0];
      if(command.kind==='confirm'){
        ensure(Date.parse(current.expires_at)>this.now(),'CONFIRMATION_EXPIRED',409);
        if(current.state==='awaiting_confirmation')await tx.query("UPDATE cc_intents SET state='queued',confirmation_message_id=$2,revision=revision+1 WHERE id=$1",[intent.id,sourceId]);
        else ensure(['queued','running','succeeded'].includes(current.state),'NOT_CONFIRMABLE',409);
        await tx.query("UPDATE cc_outbox SET state='failed',error_code='DRAFT_ALREADY_CONFIRMED' WHERE intent_id=$1 AND phase='draft' AND state='pending'",[intent.id]);
      }else if(command.kind==='cancel'){
        ensure(['awaiting_confirmation','queued','cancelled'].includes(current.state),'ALREADY_SUBMITTED',409);
        await tx.query("UPDATE cc_intents SET state='cancelled',revision=revision+1 WHERE id=$1",[intent.id]);
        await tx.query("UPDATE cc_outbox SET state='failed',error_code='CANCELLED' WHERE intent_id=$1 AND state='pending'",[intent.id]);
      }else{
        const result=current.result_cipher?this.vault.open<{summary:string}>(current.result_cipher,scope(c,intent.id)+':result'):null;
        await this.outbox(tx,c,intent,sourceId,m,'progress:'+sourceId,`操作 ${intent.id}：${current.state}${result?'\n'+result.summary:''}`);
      }
      await tx.query("UPDATE cc_messages SET state='control_processed' WHERE id=$1",[sourceId]);
      return {id:intent.id,state:command.kind==='confirm'&&current.state==='awaiting_confirmation'?'queued':command.kind==='cancel'?'cancelled':current.state};
    });
  }
  async runOne() {
    const lease=randomUUID();
    const intent=await this.db.transaction(async tx=>{
      const item=(await tx.query("SELECT * FROM cc_intents WHERE state='queued' ORDER BY created_at,id FOR UPDATE SKIP LOCKED LIMIT 1")).rows[0];
      if(!item)return null;
      await tx.query("UPDATE cc_intents SET state='running',lease_id=$2,lease_until=$3,revision=revision+1 WHERE id=$1",[item.id,lease,new Date(this.now()+30_000).toISOString()]);return item;
    });
    if(!intent)return null;
    const c=this.connection(intent.connection_id),sourceId=intent.confirmation_message_id||intent.message_id,{value:m}=await this.message(this.db,c,sourceId);
    const call=this.vault.open<ToolCall>(intent.payload_cipher,scope(c,intent.id));
    let result:{summary:string;resource_id?:string}|null=null,error:string|null=null,state='succeeded',submitted=false;
    try{
      ensure(c.commands_enabled,'COMMANDS_DISABLED',403);
      ensure(Date.parse(intent.expires_at)>this.now(),'COMMAND_EXPIRED',409);
      const grant=await this.host.authorize(identity(c,m),call);
      ensure(grant.actor_id===intent.actor_id&&grant.binding_revision===intent.binding_revision,'GRANT_CHANGED',403);
      submitted=true;result=await this.host.execute(identity(c,m),call,intent.id,grant);
      ensure(typeof result.summary==='string'&&result.summary.length<=4000,'INVALID_HOST_RESULT',502);
    }catch(e){error=errorCode(e);state=submitted&&(!(e instanceof BridgeError)||e.status>=500)?'unknown':'failed';}
    await this.db.transaction(async tx=>{
      const updated=(await tx.query(`UPDATE cc_intents SET state=$3,result_cipher=$4,error_code=$5,lease_id=NULL,lease_until=NULL,revision=revision+1 WHERE id=$1 AND lease_id=$2 AND state='running' AND lease_until>$6 RETURNING id`,[intent.id,lease,state,result?this.vault.seal(result,scope(c,intent.id)+':result'):null,error,new Date(this.now()).toISOString()])).rows[0];
      ensure(updated,'LEASE_LOST',409);
      await this.outbox(tx,c,intent,sourceId,m,'result',`操作 ${intent.id}：${state}${result?'\n'+result.summary:error?'\n'+error:''}`);
    });
    return {id:intent.id,state};
  }
  async sendOne() {
    const row=(await this.db.query("SELECT * FROM cc_outbox WHERE state='pending' ORDER BY created_at,id LIMIT 1")).rows[0];if(!row)return null;
    const c=this.connection(row.connection_id),{value:m}=await this.message(this.db,c,row.message_id);
    const intent=row.intent_id?(await this.db.query('SELECT * FROM cc_intents WHERE id=$1',[row.intent_id])).rows[0]:null;
    const agentReply=row.agent_reply_id?(await this.db.query('SELECT * FROM cc_agent_replies WHERE id=$1',[row.agent_reply_id])).rows[0]:null;
    const call=intent?this.vault.open<ToolCall>(intent.payload_cipher,scope(c,intent.id)):null;
    let lease:string|null=null,submitted=false;
    try{
      ensure(c.channel!=='wecom.archive'&&!m.is_group,'NO_GROUP_SEND_CAPABILITY',403);
      // The immutable source message is the user's explicit request; a new message does not renew an old request's consent.
      ensure(parseCommand(m.text).kind!=='none'||c.channel==='weixin.clawbot'&&m.origin==='human'&&m.kind==='text','USER_REPLY_INSTRUCTION_REQUIRED',403);
      if(agentReply)ensure(this.now()-Date.parse(m.occurred_at)<=300_000,'AGENT_REPLY_EXPIRED',409);
      ensure(c.commands_enabled,'COMMANDS_DISABLED',403);
      const grant=call?await this.host.authorize(identity(c,m),call):await this.host.resolveIdentity?.(identity(c,m));
      const owner=intent||agentReply;ensure(owner&&grant&&grant.actor_id===owner.actor_id&&grant.binding_revision===owner.binding_revision,'GRANT_CHANGED',403);
      ensure(await this.sender.available(c,m),'CHANNEL_NOT_REPLYABLE',409);
      lease=await this.db.transaction(async tx=>{
        await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))',[scope(c,m.conversation_id)+':send']);
        const current=(await tx.query('SELECT state FROM cc_outbox WHERE id=$1 FOR UPDATE',[row.id])).rows[0];if(current.state!=='pending')return null;
        ensure(!(await tx.query("SELECT 1 FROM cc_outbox WHERE tenant_id=$1 AND connection_id=$2 AND conversation_id=$3 AND state IN ('sending','unknown') LIMIT 1",[c.tenant_id,c.id,m.conversation_id])).rows.length,'CONVERSATION_FROZEN',409);
        if(c.channel==='wecom.kf'){
          const window=(await tx.query('SELECT * FROM cc_reply_windows WHERE tenant_id=$1 AND connection_id=$2 AND conversation_id=$3 FOR UPDATE',[c.tenant_id,c.id,m.conversation_id])).rows[0];
          ensure(window&&!window.frozen&&window.remaining>0&&this.now()-Date.parse(window.latest_user_at)<48*3600_000&&this.now()-Date.parse(m.occurred_at)<48*3600_000,'KF_USER_WINDOW_REQUIRED',409);
          await tx.query('UPDATE cc_reply_windows SET remaining=remaining-1 WHERE tenant_id=$1 AND connection_id=$2 AND conversation_id=$3',[c.tenant_id,c.id,m.conversation_id]);
        }
        const token=randomUUID();await tx.query("UPDATE cc_outbox SET state='sending',lease_id=$2,lease_until=$3 WHERE id=$1",[row.id,token,new Date(this.now()+30_000).toISOString()]);return token;
      });
      if(!lease)return null;
      const {text}=this.vault.open<{text:string}>(row.payload_cipher,scope(c,row.id));
      // Never split silently: one reply is one reservation and one request.
      ensure(Buffer.byteLength(text,'utf8')<=2048,'REPLY_REQUIRES_WORKBENCH_VIEW');
      submitted=true;const result=await this.sender.send(c,m,text,row.id.replaceAll('-',''));
      const saved=await this.db.query("UPDATE cc_outbox SET state='provider_accepted',provider_id=$3,lease_id=NULL,lease_until=NULL WHERE id=$1 AND lease_id=$2 AND state='sending' AND lease_until>$4 RETURNING id",[row.id,lease,result.provider_id,new Date(this.now()).toISOString()]);
      ensure(saved.rows.length,'LEASE_LOST',409);
      return {id:row.id,state:'provider_accepted'};
    }catch(e){
      const code=errorCode(e),uncertain=submitted&&(!(e instanceof BridgeError)||e.status>=500),state=lease?(uncertain?'unknown':'failed'):['GRANT_CHANGED','ACCESS_DENIED','ACTOR_UNBOUND'].includes(code)?'failed':code==='KF_USER_WINDOW_REQUIRED'?'waiting_user':'blocked';
      await this.db.transaction(async tx=>{
        const saved=await tx.query(`UPDATE cc_outbox SET state=$2,error_code=$3,lease_id=NULL,lease_until=NULL WHERE id=$1 AND ${lease?"lease_id=$4 AND state='sending'":"state='pending'"} RETURNING id`,lease?[row.id,state,code,lease]:[row.id,state,code]);
        if(saved.rows.length&&state==='unknown'&&c.channel==='wecom.kf')await tx.query('UPDATE cc_reply_windows SET frozen=true WHERE tenant_id=$1 AND connection_id=$2 AND conversation_id=$3',[c.tenant_id,c.id,m.conversation_id]);
      });return {id:row.id,state:(await this.db.query('SELECT state FROM cc_outbox WHERE id=$1',[row.id])).rows[0].state};
    }
  }
  async recoverExpired() {
    const now=new Date(this.now()).toISOString();
    // A killed process may already have performed a remote action. No automatic resend.
    await this.db.query("UPDATE cc_intents SET state='unknown',error_code='LEASE_EXPIRED',revision=revision+1 WHERE state='running' AND lease_until<=$1",[now]);
    await this.db.query("UPDATE cc_outbox SET state='unknown',error_code='LEASE_EXPIRED' WHERE state='sending' AND lease_until<=$1",[now]);
  }
  async tick(limit=20) {
    ensure(Number.isInteger(limit)&&limit>=1&&limit<=100,'INVALID_BATCH_SIZE');await this.recoverExpired();
    const messages=(await this.db.query("SELECT id,connection_id FROM cc_messages WHERE state='received' ORDER BY created_at,id LIMIT $1",[limit])).rows;
    for(const m of messages)await this.process(m.connection_id,m.id);
    let executed=0,sent=0;for(let i=0;i<limit;i++){if(!await this.runOne())break;executed++;}for(let i=0;i<limit;i++){if(!await this.sendOne())break;sent++;}
    const published=await this.publish(limit);return {processed:messages.length,executed,outbound_attempts:sent,published};
  }
  async getIntent(connectionId:string,intentId:string,peer:string) {
    const c=this.connection(connectionId),intent=(await this.db.query('SELECT * FROM cc_intents WHERE id=$1 AND tenant_id=$2 AND connection_id=$3 AND peer_id=$4',[intentId,c.tenant_id,c.id,peer])).rows[0];
    ensure(intent,'INTENT_NOT_FOUND',404);const {value:m}=await this.message(this.db,c,intent.message_id),call=this.vault.open<ToolCall>(intent.payload_cipher,scope(c,intent.id));
    const grant=await this.host.authorize(identity(c,m),call);ensure(grant.actor_id===intent.actor_id&&grant.binding_revision===intent.binding_revision,'GRANT_CHANGED',403);
    return {id:intent.id,state:intent.state,call,result:intent.result_cipher?this.vault.open(intent.result_cipher,scope(c,intent.id)+':result'):null};
  }
  async agentInbox(connectionId:string,peer:string) {
    const c=this.connection(connectionId);ensure(c.channel!=='wecom.archive'&&c.commands_enabled,'AGENT_PROPOSAL_DIRECT_ONLY',403);
    ensure(this.host.resolveIdentity,'HOST_IDENTITY_UNAVAILABLE',503);
    await this.host.resolveIdentity({connection_id:c.id,peer_id:peer,author_kind:'external'});
    const rows=(await this.db.query(`SELECT * FROM cc_messages m WHERE tenant_id=$1 AND connection_id=$2 AND peer_id=$3 AND state IN ('collected','agent_requested') AND occurred_at>$4
      AND NOT EXISTS(SELECT 1 FROM cc_agent_jobs j WHERE j.message_id=m.id AND (j.status IN ('completed','failed') OR j.status='running' AND j.lease_until>$5 OR j.retry_at>$5))
      ORDER BY occurred_at,id LIMIT 20`,[c.tenant_id,c.id,peer,new Date(this.now()-300_000).toISOString(),new Date(this.now()).toISOString()])).rows;
    return rows.map(row=>({row,value:this.vault.open<Message>(row.payload_cipher,scope(c,row.id))})).filter(({value})=>value.origin==='human'&&value.kind==='text'&&!value.is_group).map(({row,value})=>({message_id:row.id,text:value.text,occurred_at:value.occurred_at,explicit_planning_request:row.state==='agent_requested'}));
  }
  async acknowledgeAgentMessage(connectionId:string,peer:string,messageId:string,agentLease?:string) {
    const c=this.connection(connectionId);ensure(c.channel!=='wecom.archive'&&this.host.resolveIdentity,'AGENT_PROPOSAL_DIRECT_ONLY',403);
    await this.host.resolveIdentity({connection_id:c.id,peer_id:peer,author_kind:'external'});
    const row=await this.db.transaction(async tx=>{await tx.query('SELECT id FROM cc_messages WHERE id=$1 FOR UPDATE',[messageId]);if(agentLease)await this.requireAgentLease(tx,messageId,agentLease);return tx.query("UPDATE cc_messages SET state='agent_reviewed' WHERE id=$1 AND tenant_id=$2 AND connection_id=$3 AND peer_id=$4 AND state IN ('collected','agent_requested','agent_reviewed') RETURNING id",[messageId,c.tenant_id,c.id,peer]);});
    ensure(row.rows.length,'MESSAGE_NOT_FOUND',404);return {acknowledged:true};
  }
  async webControl(intentId:string,actorId:string,action:'confirm'|'cancel') {
    const row=(await this.db.query('SELECT * FROM cc_intents WHERE id=$1 AND actor_id=$2',[intentId,actorId])).rows[0];ensure(row,'INTENT_NOT_FOUND',404);
    const c=this.connection(row.connection_id),{value:m}=await this.message(this.db,c,row.message_id);
    return this.control(c,row.message_id,m,{kind:action,intent_id:intentId});
  }
  private async requireAgentLease(tx:Sql,messageId:string,lease:string){
    const row=(await tx.query("SELECT 1 FROM cc_agent_jobs WHERE message_id=$1 AND lease_id=$2 AND status='running' AND lease_until>$3 FOR UPDATE",[messageId,lease,new Date(this.now()).toISOString()])).rows[0];ensure(row,'AGENT_LEASE_LOST',409);
  }
  async replyToAgentMessage(connectionId:string,peer:string,messageId:string,text:string,agentLease?:string) {
    const c=this.connection(connectionId),{value:m}=await this.message(this.db,c,messageId);
    this.mayCommand(c,m);ensure(!m.is_group&&m.author_id===peer&&c.channel==='weixin.clawbot','AGENT_REPLY_NOT_ALLOWED',403);
    ensure(this.host.resolveIdentity,'HOST_IDENTITY_UNAVAILABLE',503);const grant=await this.host.resolveIdentity(identity(c,m));
    const content='Agent 建议（未执行业务操作）\n'+text;ensure(text.length>0&&text.length<=600&&Buffer.byteLength(content,'utf8')<=2048,'REPLY_REQUIRES_WORKBENCH_VIEW');
    return this.db.transaction(async tx=>{
      await tx.query('SELECT id FROM cc_messages WHERE id=$1 FOR UPDATE',[messageId]);
      if(agentLease)await this.requireAgentLease(tx,messageId,agentLease);
      const old=(await tx.query('SELECT * FROM cc_agent_replies WHERE message_id=$1',[messageId])).rows[0];
      if(old){ensure(old.payload_hash===digest(content),'AGENT_REPLY_CONFLICT',409);return {id:old.id};}
      ensure(!(await tx.query('SELECT 1 FROM cc_intents WHERE message_id=$1',[messageId])).rows.length,'INTENT_CONFLICT',409);
      const id=randomUUID(),outgoing=randomUUID();
      await tx.query('INSERT INTO cc_agent_replies(id,message_id,actor_id,binding_revision,payload_hash) VALUES($1,$2,$3,$4,$5)',[id,messageId,grant.actor_id,grant.binding_revision,digest(content)]);
      await tx.query(`INSERT INTO cc_outbox(id,agent_reply_id,message_id,tenant_id,connection_id,peer_id,conversation_id,phase,payload_cipher,state)
        VALUES($1,$2,$3,$4,$5,$6,$7,'agent_reply',$8,'pending')`,[outgoing,id,messageId,c.tenant_id,c.id,peer,m.conversation_id,this.vault.seal({text:content},scope(c,outgoing))]);
      await tx.query("UPDATE cc_messages SET state='agent_answered' WHERE id=$1",[messageId]);return {id};
    });
  }
  async publish(limit=20) {
    if(!this.host.publish)return 0;
    const rows=(await this.db.query('SELECT * FROM cc_intents WHERE revision>published_revision ORDER BY created_at,id LIMIT $1',[limit])).rows;let count=0;
    for(const intent of rows){
      const c=this.connection(intent.connection_id),{value:m}=await this.message(this.db,c,intent.message_id),call=this.vault.open<ToolCall>(intent.payload_cipher,scope(c,intent.id));
      const result=intent.result_cipher?this.vault.open<{summary:string}>(intent.result_cipher,scope(c,intent.id)+':result'):null;
      try{
        const delivery=(await this.db.query('SELECT phase,state,error_code FROM cc_outbox WHERE intent_id=$1 ORDER BY created_at,id LIMIT 20',[intent.id])).rows as {phase:string;state:string;error_code:string|null}[];
        await this.host.publish(identity(c,m),call,{id:intent.id,state:intent.state,revision:intent.revision,grant:{actor_id:intent.actor_id,binding_revision:intent.binding_revision},summary:result?.summary||intent.error_code||intent.state,expires_at:new Date(intent.expires_at).toISOString(),delivery});
        await this.db.query('UPDATE cc_intents SET published_revision=GREATEST(published_revision,$2) WHERE id=$1',[intent.id,intent.revision]);count++;
      }catch{/* Persisted revision remains pending. A publisher outage must not cause command replay. */}
    }return count;
  }
}
