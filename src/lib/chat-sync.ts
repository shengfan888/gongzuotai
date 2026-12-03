import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {type Actor,type Database,type Sql,invariant,requireRole,expectedRevision} from './contracts';
import {audit,projectAccess} from './access';
import type {Connection} from '../../packages/wecom-capabilities/src/protocol';

export const stateSnapshotSchema=z.object({title:z.string().max(128).optional(),start_at:z.string().datetime({offset:true}).optional(),end_at:z.string().datetime({offset:true}).optional(),participant_responses:z.record(z.string().regex(/^(unknown|[0-9]{1,3})$/),z.number().int().min(0).max(10000)).optional()}).strict();
const keySchema=z.object({connection_id:z.string().min(1).max(256),kind:z.enum(['calendar','approval']),source_id:z.string().min(1).max(256)}).strict();
export const stateResultSchema=keySchema.extend({source_status:z.string().min(1).max(100),observed_at:z.string().datetime({offset:true}),snapshot:stateSnapshotSchema.optional()}).strict();
export const syncFinishSchema=keySchema.extend({lease_id:z.string().uuid(),result:stateResultSchema.optional(),error_code:z.string().regex(/^[A-Z0-9_]{1,80}$/).optional()}).strict().refine(x=>Number(!!x.result)+Number(!!x.error_code)===1);

export async function configureChatSync(db:Database,actor:Actor,input:unknown,connections:Connection[]){
  requireRole(actor,['ops']);invariant(actor.permissions.includes('integration.wecom.manage'),'需要企微集成管理权限。','ACCESS_DENIED',403);
  invariant(!actor.is_demo,'演示身份不能调度真实企微同步。','ACCESS_DENIED',403);
  const p=keySchema.extend({expected_revision:z.number().int().positive(),enabled:z.boolean().optional(),interval_seconds:z.number().int().min(60).max(86400).optional(),run_now:z.boolean().default(false)}).strict().parse(input);
  invariant(connections.some(c=>c.id===p.connection_id&&c.corp_id),'企微状态连接未登记。','CONNECTION_UNAVAILABLE',409);
  return db.transaction(async tx=>{
    const row=(await tx.query('SELECT * FROM chat_external_states WHERE connection_id=$1 AND kind=$2 AND source_id=$3 FOR UPDATE',[p.connection_id,p.kind,p.source_id])).rows[0];
    invariant(row,'状态来源不存在。','NOT_FOUND',404);await projectAccess(tx,actor,row.project_id,'write');expectedRevision(row.revision,p.expected_revision);
    const enabled=p.enabled??row.sync_enabled;
    invariant(!p.run_now||enabled,'请先恢复同步，再立即同步。','SYNC_PAUSED',409);
    if(p.run_now)invariant(!row.last_attempt_at||Date.now()-Date.parse(row.last_attempt_at)>=15_000,'刚刚已尝试读取，请稍后再同步。','RATE_LIMITED',429);
    await tx.query(`UPDATE chat_external_states SET sync_enabled=$4,interval_seconds=$5,next_poll_at=now(),sync_status=$6,
      sync_lease_id=NULL,sync_lease_until=NULL,revision=revision+1 WHERE connection_id=$1 AND kind=$2 AND source_id=$3`,[p.connection_id,p.kind,p.source_id,enabled,p.interval_seconds??row.interval_seconds,enabled?'pending':'paused']);
    await audit(tx,actor,'chat.state.sync_configured',row.project_id,{kind:p.kind,source_id:p.source_id,enabled,run_now:p.run_now});
    return {queued:enabled,synchronized:false};
  });
}

/** Claim one source at a time: long lists never make leases expire before network I/O starts. */
export async function claimChatSync(db:Database,connections:Connection[],now=Date.now()){
  const allowed=connections.filter(c=>c.corp_id&&c.state_sync_enabled).map(c=>c.id);if(!allowed.length)return null;
  return db.transaction(async tx=>{
    const row=(await tx.query(`SELECT * FROM chat_external_states WHERE connection_id=ANY($1::text[]) AND sync_enabled AND next_poll_at<=$2
      AND (sync_lease_until IS NULL OR sync_lease_until<=$2) ORDER BY next_poll_at,connection_id,kind,source_id FOR UPDATE SKIP LOCKED LIMIT 1`,[allowed,new Date(now).toISOString()])).rows[0];
    if(!row)return null;const lease=randomUUID();
    await tx.query(`UPDATE chat_external_states SET sync_lease_id=$4,sync_lease_until=$5,last_attempt_at=$6,sync_status='syncing'
      WHERE connection_id=$1 AND kind=$2 AND source_id=$3`,[row.connection_id,row.kind,row.source_id,lease,new Date(now+90_000).toISOString(),new Date(now).toISOString()]);
    return {connection_id:row.connection_id,kind:row.kind,source_id:row.source_id,lease_id:lease};
  });
}
export async function finishChatSync(db:Database,input:unknown,connections:Connection[],now=Date.now()){
  const p=syncFinishSchema.parse(input);
  invariant(connections.some(c=>c.id===p.connection_id&&c.corp_id&&c.state_sync_enabled),'状态同步连接已关闭。','CONNECTION_UNAVAILABLE',409);
  if(p.result){const s=p.result;invariant(s.connection_id===p.connection_id&&s.kind===p.kind&&s.source_id===p.source_id,'返回状态与领取来源不一致。','STATE_SOURCE_MISMATCH',409);invariant(Date.parse(s.observed_at)<=now+30_000&&Date.parse(s.observed_at)>=now-300_000,'状态回读已过期。','STALE_STATE',409);}
  return db.transaction(async tx=>{
    const row=(await tx.query('SELECT * FROM chat_external_states WHERE connection_id=$1 AND kind=$2 AND source_id=$3 FOR UPDATE',[p.connection_id,p.kind,p.source_id])).rows[0];
    invariant(row?.sync_enabled&&row.sync_lease_id===p.lease_id&&Date.parse(row.sync_lease_until)>now,'同步租约已变化，请等待新一轮读取。','SYNC_LEASE_LOST',409);
    const fresh=p.result&&(!row.observed_at||Date.parse(p.result.observed_at)>Date.parse(row.observed_at));
    const failures=p.error_code?row.failures+1:0,delay=p.error_code?Math.min(3600,30*2**Math.min(failures,7)):row.interval_seconds;
    await tx.query(`UPDATE chat_external_states SET sync_lease_id=NULL,sync_lease_until=NULL,sync_status=$4,last_error=$5,failures=$6,next_poll_at=$7,
      source_status=$8,source_snapshot=$9,observed_at=$10,revision=revision+1 WHERE connection_id=$1 AND kind=$2 AND source_id=$3`,[p.connection_id,p.kind,p.source_id,p.error_code?'failed':'synced',p.error_code||null,failures,new Date(now+delay*1000).toISOString(),fresh?p.result!.source_status:row.source_status,JSON.stringify(fresh?p.result!.snapshot||{}:row.source_snapshot),fresh?p.result!.observed_at:row.observed_at]);
    return {updated:Boolean(fresh),sync_status:p.error_code?'failed':'synced',affects_business_payment:false};
  });
}
