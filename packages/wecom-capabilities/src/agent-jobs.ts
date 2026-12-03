import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {ChatEngine} from './engine.js';
import {ensure,toolSchema,BridgeError,type AgentContext} from './protocol.js';

export const decisionSchema=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('proposal'),call:toolSchema}).strict(),
  z.object({kind:z.literal('message'),text:z.string().min(1).max(600)}).strict(),
  z.object({kind:z.literal('skip')}).strict(),
]);
export type AgentDecision=z.infer<typeof decisionSchema>;
export type AgentJob={message_id:string;text:string;lease_id:string;context:AgentContext};

/** The model process owns no database credentials and cannot manufacture incoming messages. */
export class AgentJobs {
  constructor(readonly engine:ChatEngine){}
  async health(connection_id:string,peer_id:string,mode:string,status:string,error_code:string|null=null){
    this.engine.connection(connection_id);
    await this.engine.db.query(`INSERT INTO cc_agent_health(connection_id,peer_id,mode,status,error_code) VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(connection_id,peer_id) DO UPDATE SET mode=$3,status=$4,error_code=$5,last_seen_at=now()`,[connection_id,peer_id,mode,status,error_code]);
  }
  async claim(connectionId:string,peer:string):Promise<AgentJob|null>{
    const c=this.engine.connection(connectionId);ensure(c.channel==='weixin.clawbot','AGENT_CHANNEL_UNSUPPORTED',403);
    await this.engine.db.query("UPDATE cc_agent_jobs SET status='failed',error_code='AGENT_LEASE_EXHAUSTED' WHERE status='running' AND attempts>=3 AND lease_until<=$1",[new Date(this.engine.now()).toISOString()]);
    const inbox=await this.engine.agentInbox(connectionId,peer);if(!inbox.length)return null;
    ensure(this.engine.host.agentContext,'AGENT_CONTEXT_UNAVAILABLE',503);
    const context=await this.engine.host.agentContext({connection_id:connectionId,peer_id:peer,author_kind:'external'});
    for(const message of inbox){
      const now=new Date(this.engine.now()).toISOString(),lease_id=randomUUID();
      const claimed=await this.engine.db.transaction(async tx=>{
        const row=(await tx.query('SELECT state FROM cc_messages WHERE id=$1 FOR UPDATE',[message.message_id])).rows[0];
        if(!['collected','agent_requested'].includes(row.state))return false;
        const result=await tx.query(`INSERT INTO cc_agent_jobs(message_id,status,lease_id,lease_until) VALUES($1,'running',$2,$3)
          ON CONFLICT(message_id) DO UPDATE SET status='running',lease_id=$2,lease_until=$3,attempts=cc_agent_jobs.attempts+1,updated_at=$4
          WHERE cc_agent_jobs.status IN ('running','retry') AND cc_agent_jobs.retry_at<=$4 AND (cc_agent_jobs.lease_until IS NULL OR cc_agent_jobs.lease_until<=$4) AND cc_agent_jobs.attempts<3 RETURNING message_id`,[message.message_id,lease_id,new Date(this.engine.now()+90_000).toISOString(),now]);
        return result.rows.length>0;
      });
      if(claimed)return {message_id:message.message_id,text:message.text||'',lease_id,context};
    }return null;
  }
  private async owned(connectionId:string,peer:string,id:string,lease:string){
    const c=this.engine.connection(connectionId);
    const row=(await this.engine.db.query(`SELECT j.* FROM cc_agent_jobs j JOIN cc_messages m ON m.id=j.message_id
      WHERE j.message_id=$1 AND j.lease_id=$2 AND j.status='running' AND j.lease_until>$3 AND m.tenant_id=$4 AND m.connection_id=$5 AND m.peer_id=$6`,[id,lease,new Date(this.engine.now()).toISOString(),c.tenant_id,c.id,peer])).rows[0];
    ensure(row,'AGENT_LEASE_LOST',409);return row;
  }
  async complete(connectionId:string,peer:string,id:string,lease:string,input:unknown){
    await this.owned(connectionId,peer,id,lease);const decision=decisionSchema.parse(input);
    // All decisions still pass the source-author, freshness, project and binding gates in the engine.
    let result:unknown;
    if(decision.kind==='proposal')result=await this.engine.propose(connectionId,id,decision.call,lease);
    else if(decision.kind==='message')result=await this.engine.replyToAgentMessage(connectionId,peer,id,decision.text,lease);
    else result=await this.engine.acknowledgeAgentMessage(connectionId,peer,id,lease);
    await this.engine.db.query("UPDATE cc_agent_jobs SET status='completed',lease_id=NULL,lease_until=NULL,updated_at=now() WHERE message_id=$1 AND lease_id=$2",[id,lease]);
    return result;
  }
  async fail(connectionId:string,peer:string,id:string,lease:string,code:string){
    const row=await this.owned(connectionId,peer,id,lease);
    ensure(/^[A-Z0-9_]{1,80}$/.test(code),'INVALID_ERROR_CODE');
    await this.engine.db.query(`UPDATE cc_agent_jobs SET status=$3,error_code=$4,lease_id=NULL,lease_until=NULL,retry_at=$5,updated_at=now() WHERE message_id=$1 AND lease_id=$2`,[id,lease,row.attempts>=3?'failed':'retry',code,new Date(this.engine.now()+Math.min(120,15*2**row.attempts)*1000).toISOString()]);
    return {retry_scheduled:row.attempts<3};
  }
}
