import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { audit } from '../access';
import { DomainError, invariant, type Actor, type Database, type Sql } from '../contracts';
import { applicationConfig, wecomReadiness } from './config';
import { configuredClient, readOperations, type ReadOperation, type WecomClient } from './client';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
async function activeUser(db: Sql, actor: Actor) {
  const row = (await db.query('SELECT id,status,is_demo,role,permissions FROM users WHERE id=$1', [actor.id])).rows[0];
  invariant(row?.status === 'active', '账号不可用。', 'FORBIDDEN', 403);
  return row;
}
async function admin(db: Sql, actor: Actor) {
  const user = await activeUser(db, actor);
  invariant(actor.role === 'ops' && actor.permissions.includes('integration.wecom.manage') && user.role === 'ops' && user.permissions.includes('integration.wecom.manage'), '需要企微集成管理权限。', 'FORBIDDEN', 403);
}

export async function readWecom(db: Sql, actor: Actor) {
  await admin(db, actor);
  const corp = process.env.WECOM_CORP_ID || '';
  const [checks, inbox, archive] = await Promise.all([
    db.query('SELECT operation,status,summary,checked_at FROM wecom_probe_results WHERE corp_id=$1 ORDER BY checked_at DESC,id DESC LIMIT 20', [corp]),
    db.query('SELECT status,count(*)::int AS count FROM wecom_callback_inbox WHERE corp_id=$1 GROUP BY status', [corp]),
    db.query('SELECT seq::text,last_success_at,last_error_code,lease_until FROM wecom_archive_checkpoints WHERE corp_id=$1', [corp]),
  ]);
  return { readiness: wecomReadiness(), operations: Object.entries(readOperations).map(([name, op]) => ({ name, source: `https://developer.work.weixin.qq.com/document/path/${op.source}` })),
    recent_checks: checks.rows, inbox: inbox.rows, archive: archive.rows[0] || null, archive_content_state: 'encrypted_only', business_event_handlers: 'not_connected' };
}

export async function probeWecom(db: Database, actor: Actor, input: unknown, client?: WecomClient) {
  await admin(db, actor);
  const config = applicationConfig();
  invariant(!actor.is_demo && !(await activeUser(db, actor)).is_demo, '演示账户不能访问真实企微数据。', 'FORBIDDEN', 403);
  const p = z.object({ operation: z.enum(Object.keys(readOperations) as [ReadOperation, ...ReadOperation[]]), params: z.record(z.string(), z.unknown()).default({}) }).strict().parse(input);
  readOperations[p.operation].schema.parse(p.params);
  // Human diagnostic probes are bounded independently of the provider's much larger quotas.
  await db.transaction(async tx => {
    await admin(tx, actor); await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['wecom.probe.' + config.corpId]);
    const recent = (await tx.query("SELECT count(*)::int AS count FROM audit_events WHERE actor_id=$1 AND action='wecom.probe.requested' AND created_at>now()-interval '1 minute'", [actor.id])).rows[0];
    invariant(recent.count < 10, '只读联调每账号每分钟最多 10 次，请稍后再试。', 'RATE_LIMIT', 429);
    await audit(tx, actor, 'wecom.probe.requested', actor.id, { operation: p.operation });
  });
  let summary: Record<string, unknown>, failed: DomainError | undefined;
  try {
    const result = await (client || configuredClient()).read(p.operation, p.params);
    const counts = Object.fromEntries(Object.entries(result).filter(([, v]) => Array.isArray(v)).map(([k, v]) => [k, (v as unknown[]).length]));
    summary = { errcode: 0, returned_array_counts: counts, has_more: result.has_more ?? null, scope: '本次小样本请求；不代表全量同步或写权限' };
  } catch (error) {
    failed = error instanceof DomainError ? error : new DomainError(502, 'WECOM_PROBE_FAILED', '企微只读联调未完成。');
    summary = { code: failed.code, message: failed.message };
  }
  await db.transaction(async tx => {
    await admin(tx, actor);
    await tx.query('INSERT INTO wecom_probe_results(id,actor_id,corp_id,operation,status,summary) VALUES($1,$2,$3,$4,$5,$6)', [randomUUID(), actor.id, config.corpId, p.operation, failed ? 'failed' : 'passed', JSON.stringify(summary)]);
  });
  if (failed) throw failed;
  return { operation: p.operation, status: 'passed', summary };
}

export async function readBinding(db: Sql, actor: Actor) {
  await activeUser(db, actor);
  const rows = (await db.query('SELECT corp_id,wecom_userid,verified_at FROM wecom_identities WHERE user_id=$1 AND revoked_at IS NULL', [actor.id])).rows;
  return { identities: rows, current_corp_id:process.env.WECOM_CORP_ID||null, configured: wecomReadiness().identity_binding, grants_platform_roles: false };
}

export async function startBinding(db: Database, actor: Actor) {
  const config = applicationConfig();
  invariant(wecomReadiness().identity_binding === 'configured_unverified', '企微授权回跳地址尚未配置。', 'WECOM_OAUTH_UNAVAILABLE', 503);
  const state = randomBytes(32).toString('hex');
  await db.transaction(async tx => {
    const user = await activeUser(tx, actor);
    invariant(!actor.is_demo && !user.is_demo, '演示账户不能绑定真实企微身份。', 'FORBIDDEN', 403);
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['wecom.oauth.' + actor.id]);
    const recent = (await tx.query("SELECT count(*)::int AS count FROM wecom_oauth_states WHERE user_id=$1 AND created_at>now()-interval '10 minutes'", [actor.id])).rows[0];
    invariant(recent.count < 5, '授权请求过于频繁，请稍后再试。', 'RATE_LIMIT', 429);
    await tx.query("UPDATE wecom_oauth_states SET status='failed' WHERE user_id=$1 AND corp_id=$2 AND status IN ('pending','consumed')", [actor.id, config.corpId]);
    await tx.query("INSERT INTO wecom_oauth_states(state_hash,user_id,corp_id,expires_at) VALUES($1,$2,$3,now()+interval '10 minutes')", [hash(state), actor.id, config.corpId]);
    await audit(tx, actor, 'wecom.binding.started', actor.id);
  });
  const url = new URL('https://open.weixin.qq.com/connect/oauth2/authorize');
  for (const [k, v] of Object.entries({ appid: config.corpId, agentid: String(config.agentId), redirect_uri: process.env.WECOM_OAUTH_REDIRECT_URI!, response_type: 'code', scope: 'snsapi_base', state })) url.searchParams.set(k, v);
  url.hash = 'wechat_redirect';
  return { authorization_url: url.toString(), expires_in: 600, state };
}

export async function completeBinding(db: Database, actor: Actor, input: unknown, client?: WecomClient) {
  const config = applicationConfig();
  const p = z.object({ code: z.string().min(1).max(512), state: z.string().regex(/^[a-f0-9]{64}$/) }).strict().parse(input);
  await db.transaction(async tx => {
    const user = await activeUser(tx, actor);
    invariant(!actor.is_demo && !user.is_demo, '演示账户不能绑定真实企微身份。', 'FORBIDDEN', 403);
    const consumed = (await tx.query("UPDATE wecom_oauth_states SET status='consumed' WHERE state_hash=$1 AND user_id=$2 AND corp_id=$3 AND status='pending' AND expires_at>now() RETURNING state_hash", [hash(p.state), actor.id, config.corpId])).rows[0];
    invariant(consumed, '授权状态过期、已使用或不属于当前账号，请重新开始绑定。', 'WECOM_STATE_INVALID', 409);
  });
  try {
    const userid = await (client || configuredClient()).resolveMember(p.code);
    return await db.transaction(async tx => {
      const state = (await tx.query('SELECT status FROM wecom_oauth_states WHERE state_hash=$1 FOR UPDATE', [hash(p.state)])).rows[0];
      invariant(state?.status === 'consumed', '授权在验证期间已撤销，请重新开始绑定。', 'WECOM_STATE_INVALID', 409);
      const user = await activeUser(tx, actor);
      invariant(!user.is_demo, '账号不可用于真实绑定。', 'FORBIDDEN', 403);
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['wecom.identity.' + config.corpId]);
      const conflict = (await tx.query('SELECT user_id FROM wecom_identities WHERE corp_id=$1 AND wecom_userid=$2 AND revoked_at IS NULL AND user_id<>$3', [config.corpId, userid, actor.id])).rows[0];
      invariant(!conflict, '该企微身份已绑定其他账户，请先处理原绑定。', 'WECOM_IDENTITY_CONFLICT', 409);
      await tx.query(`INSERT INTO wecom_identities(user_id,corp_id,wecom_userid) VALUES($1,$2,$3)
        ON CONFLICT(user_id,corp_id) DO UPDATE SET wecom_userid=$3,verified_at=now(),revoked_at=NULL`, [actor.id, config.corpId, userid]);
      await tx.query("UPDATE wecom_oauth_states SET status='completed' WHERE state_hash=$1", [hash(p.state)]);
      await audit(tx, actor, 'wecom.binding.verified', actor.id, { corp_id: config.corpId });
      return { bound: true, corp_id: config.corpId, wecom_userid: userid, grants_platform_roles: false };
    });
  } catch (error) {
    await db.query("UPDATE wecom_oauth_states SET status='failed' WHERE state_hash=$1 AND status='consumed'", [hash(p.state)]);
    throw error;
  }
}

export async function revokeBinding(db: Database, actor: Actor) {
  const corp = process.env.WECOM_CORP_ID || '';
  return db.transaction(async tx => {
    await activeUser(tx, actor);
    await tx.query("UPDATE wecom_oauth_states SET status='failed' WHERE user_id=$1 AND corp_id=$2 AND status IN ('pending','consumed')", [actor.id, corp]);
    await tx.query('UPDATE wecom_identities SET revoked_at=now() WHERE user_id=$1 AND corp_id=$2 AND revoked_at IS NULL', [actor.id, corp]);
    await audit(tx, actor, 'wecom.binding.revoked', actor.id, { corp_id: corp });
    return { revoked: true };
  });
}
