import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomUUID } from 'node:crypto';
import { createDatabase } from '../src/lib/db';
import type { Actor, Database } from '../src/lib/contracts';
import { WecomClient } from '../src/lib/wecom/client';
import { wecomReadiness, archiveConfig } from '../src/lib/wecom/config';
import { decryptCallback, envelopeCiphertext, receiveCallback } from '../src/lib/wecom/callback';
import { completeBinding, probeWecom, readWecom, revokeBinding, startBinding } from '../src/lib/wecom/service';
import { collectArchive, type ArchiveRecord } from '../src/lib/wecom/archive';

const env = { ...process.env };
const corp = 'wwSyntheticTestOnly', secret = 'synthetic-test-secret-not-a-real-credential';
const actor: Actor = { id: randomUUID(), name: '合成企微联调员', role: 'ops', org_id: null, permissions: ['integration.wecom.manage'], is_demo: false };
const second: Actor = { ...actor, id: randomUUID(), name: '合成普通账号', role: 'client', permissions: [] };
let db: Database;
before(async () => {
  Object.assign(process.env, { APP_MODE: 'live', APP_SECRET: 'wecom-contract-test-only-'.repeat(3), WECOM_ENABLED: 'true', WECOM_CORP_ID: corp,
    WECOM_AGENT_ID: '1000001', WECOM_APP_SECRET: secret, WECOM_OAUTH_REDIRECT_URI: 'https://workbench.example.invalid/account/wecom', WECOM_ARCHIVE_ENABLED: 'false' });
  db = await createDatabase({ memory: true });
  for (const user of [actor, second]) await db.query('INSERT INTO users(id,name,role,permissions,is_demo) VALUES($1,$2,$3,$4,false)', [user.id, user.name, user.role, user.permissions]);
});
after(async () => { await db.close(); for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key]; Object.assign(process.env, env); });

test('read client coalesces tokens, refreshes once, rejects provider errors and has no arbitrary/write routes', async () => {
  let tokens = 0, calls = 0, expired = false, fail = false;
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input)); assert.equal(url.origin, 'https://qyapi.weixin.qq.com'); assert.equal(init?.redirect, 'error');
    if (url.pathname.endsWith('/gettoken')) { tokens++; return Response.json({ errcode: 0, access_token: 'synthetic-token-' + tokens, expires_in: 7200 }); }
    calls++;
    if (fail) return Response.json({ errcode: 45009, errmsg: 'should-never-be-shown-' + secret });
    if (expired) { expired = false; return Response.json({ errcode: 42001 }); }
    return Response.json({ errcode: 0, agentid: 1000001 });
  };
  const client = new WecomClient({ corpId: corp, secret, agentId: 1000001 }, transport);
  await Promise.all(Array.from({ length: 12 }, () => client.read('app.get'))); assert.equal(tokens, 1);
  expired = true; await client.read('app.get'); assert.equal(tokens, 2);
  fail = true; await assert.rejects(client.read('app.get'), error => { assert.match(String(error), /45009/); assert.equal(String(error).includes(secret), false); return true; });
  const before = calls; await assert.rejects(client.read('message.send' as never)); await assert.rejects(client.read('app.get', { arbitrary_url: 'https://elsewhere.invalid' })); assert.equal(calls, before);
  const broken = new WecomClient({ corpId: corp, secret }, async () => { throw new Error('network URL with ' + secret); });
  await assert.rejects(broken.read('app.get'), error => { assert.equal(String(error).includes(secret), false); return true; });
});

// Published official interoperability vector, not a live account credential.
// https://developer.work.weixin.qq.com/document/path/90968
const official = { corpId: 'wx5823bf96d3bd56c7', token: 'QDG6eK', aesKey: 'jWmYm7qr5nMoAUwZRjGtBxmz3KA1tkAj3ykkR6q2B2C' };
const cipher = 'RypEvHKD8QQKFhvQ6QleEB4J58tiPdvo+rtK1I9qca6aM/wvqnLSV5zEPeusUiX5L5X/0lWfrf0QADHHhGd3QczcdCUpj911L3vg3W/sYYvuJTs3TUUkSUXxaccAS0qhxchrRYt66wiSpGLYL42aM6A8dTT+6k4aSknmPj48kzJs8qLjvd4Xgpue06DOdnLxAUHzM6+kDZ+HMZfJYuR+LtwGc2hgf5gsijff0ekUNXZiqATP7PF5mZxZ3Izoun1s4zG4LUMnvw2r+KqCKIw+3IQH03v+BCA9nMELNqbSf6tiWSrXJB3LAVGUcallcrw8V2t9EL4EhzJWrQUax5wLVMNS0+rUPA3k22Ncx4XXZS9o0MBH27Bo6BpNelZpS+/uh9KsNlY6bHCmJU9p8g7m3fVKn28H3KDYA5Pl/T8Z1ptDAVe0lXdQ2YoyyH2uyPIGHBZZIs2pDBS8R07+qN+E7Q==';
const query = { signature: '477715d11cdb4164915debcba66cb864d751f3e6', timestamp: '1409659813', nonce: '1372623149' };
const envelope = `<xml><Encrypt><![CDATA[${cipher}]]></Encrypt><AgentID>218</AgentID></xml>`;

test('callback interoperates with official vector, checks receiver/time/signature, durably deduplicates encrypted-at-rest inbox', async () => {
  const now = Number(query.timestamp) * 1000;
  const plaintext = decryptCallback(cipher, query, official, now); assert.match(plaintext, /<Content><!\[CDATA\[hello\]\]><\/Content>/);
  assert.throws(() => decryptCallback(cipher, { ...query, nonce: 'changed' }, official, now));
  assert.throws(() => decryptCallback(cipher, query, { ...official, corpId: 'other-enterprise' }, now));
  assert.throws(() => decryptCallback(cipher, query, official, now + 301_000));
  assert.throws(() => envelopeCiphertext('<!DOCTYPE xml SYSTEM "file:///etc/passwd">' + envelope));
  assert.throws(() => envelopeCiphertext(envelope.replace('</xml>', `<Encrypt>${cipher}</Encrypt></xml>`)));
  assert.equal((await receiveCallback(db, envelope, query, official, now)).duplicate, false);
  assert.equal((await receiveCallback(db, envelope, query, official, now)).duplicate, true);
  const rows = (await db.query('SELECT * FROM wecom_callback_inbox WHERE corp_id=$1', [official.corpId])).rows;
  assert.equal(rows.length, 1); assert.equal(rows[0].status, 'received_unprocessed'); assert.equal(JSON.stringify(rows).includes('hello'), false);
});

const memberTransport: typeof fetch = async (input) => {
  const url = new URL(String(input));
  if (url.pathname.endsWith('/gettoken')) return Response.json({ errcode: 0, access_token: 'synthetic-token', expires_in: 7200 });
  if (url.pathname.endsWith('/getuserinfo')) return Response.json({ errcode: 0, userid: 'SyntheticMember' });
  if (url.pathname.endsWith('/user/get')) return Response.json({ errcode: 0, userid: 'SyntheticMember', status: 1 });
  return Response.json({ errcode: 0, follow_user: ['SyntheticMember'], errmsg: secret });
};

test('binding state belongs to logged-in actor, is one-use, enforces uniqueness and never grants roles', async () => {
  const client = new WecomClient({ corpId: corp, secret }, memberTransport);
  const start = await startBinding(db, actor); assert.equal(new URL(start.authorization_url).searchParams.get('scope'), 'snsapi_base');
  await assert.rejects(completeBinding(db, second, { state: start.state, code: 'synthetic-code' }, client), /不属于当前账号/);
  const bound = await completeBinding(db, actor, { state: start.state, code: 'synthetic-code' }, client); assert.equal(bound.bound, true);
  await assert.rejects(completeBinding(db, actor, { state: start.state, code: 'synthetic-code' }, client));
  const other = await startBinding(db, second); await assert.rejects(completeBinding(db, second, { state: other.state, code: 'synthetic-code-2' }, client), /已绑定其他账户/);
  assert.deepEqual((await db.query('SELECT role,permissions FROM users WHERE id=$1', [second.id])).rows[0], { role: 'client', permissions: [] });
  await revokeBinding(db, actor); assert.equal((await db.query('SELECT count(*)::int AS n FROM wecom_identities WHERE revoked_at IS NULL')).rows[0].n, 0);
});

test('revocation during OAuth exchange prevents a delayed response restoring a binding', async () => {
  const start = await startBinding(db, actor), client = new WecomClient({ corpId: corp, secret }, memberTransport);
  let release!: (s: string) => void, entered!: () => void;
  const reached = new Promise<void>(r => { entered = r; });
  client.resolveMember = async () => { entered(); return new Promise<string>(r => { release = r; }); };
  const completing = completeBinding(db, actor, { state: start.state, code: 'synthetic-code' }, client);
  const rejection = assert.rejects(completing, /已撤销/);
  await reached; await revokeBinding(db, actor); release('SyntheticMember'); await rejection;
  assert.equal((await db.query('SELECT count(*)::int AS n FROM wecom_identities WHERE revoked_at IS NULL')).rows[0].n, 0);
});

test('read probes require current explicit permission and store counts without provider content', async () => {
  const client = new WecomClient({ corpId: corp, secret, agentId: 1000001 }, memberTransport);
  await assert.rejects(probeWecom(db, second, { operation: 'customer.followers' }, client), /管理权限/);
  const result = await probeWecom(db, actor, { operation: 'customer.followers' }, client); assert.equal(result.status, 'passed');
  assert.equal(JSON.stringify(result).includes('SyntheticMember'), false); assert.equal(JSON.stringify(result).includes(secret), false);
  const readiness = await readWecom(db, actor); assert.equal(readiness.recent_checks.length, 1);
  await db.query('UPDATE users SET permissions=$2 WHERE id=$1', [actor.id, []]);
  await assert.rejects(readWecom(db, actor), /管理权限/);
  await db.query('UPDATE users SET permissions=$2 WHERE id=$1', [actor.id, actor.permissions]);
});

const encrypted = (seq: string, msgid: string): ArchiveRecord => ({ seq, msgid, publickey_ver: 1, encrypt_random_key: 'synthetic-encrypted-key', encrypt_chat_msg: 'synthetic-encrypted-body' });
test('archive keeps Uint64 precision, atomically advances cursor, rolls back conflicts and respects leases', async () => {
  const a = 'wwArchiveSynthetic'; const high = '10000000000000000';
  const one = await collectArchive(db, a, { pull: async seq => { assert.equal(seq, '0'); return [encrypted(high, 'message-1')]; } });
  assert.equal(one.next_seq, high); assert.equal(one.content_state, 'encrypted_only');
  await assert.rejects(collectArchive(db, a, { pull: async () => { throw new Error('transport with secret'); } }));
  assert.equal((await db.query('SELECT seq::text FROM wecom_archive_checkpoints WHERE corp_id=$1', [a])).rows[0].seq, high);
  await assert.rejects(collectArchive(db, a, { pull: async () => [encrypted('10000000000000001', 'new-message'), encrypted('10000000000000002', 'message-1')] }), /冲突/);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM wecom_archive_messages WHERE corp_id=$1', [a])).rows[0].n, 1);
  await assert.rejects(collectArchive(db, a, { pull: async () => [encrypted('9007199254740999', 'old-sequence')] }), /序列/);
  const next = await collectArchive(db, a, { pull: async seq => { assert.equal(seq, high); return [encrypted('10000000000000001', 'message-2')]; } });
  assert.equal(next.stored, 1);
  await db.query("UPDATE wecom_archive_checkpoints SET lease_id=$2,lease_until=now()+interval '2 minutes' WHERE corp_id=$1", [a, randomUUID()]);
  await assert.rejects(collectArchive(db, a, { pull: async () => { assert.fail('busy collector must not call SDK'); } }), /已有/);
});

test('archive never activates solely because application credentials exist; demo mode disables real integration', () => {
  assert.equal(wecomReadiness().state, 'configured_unverified'); assert.equal(wecomReadiness().archive, 'disabled'); assert.throws(archiveConfig, /保持关闭/);
  process.env.APP_MODE = 'demo'; assert.equal(wecomReadiness().state, 'disabled'); process.env.APP_MODE = 'live';
});

test('HTTP verification returns exact plaintext; POST persists before acknowledgement; user endpoints reject anonymous/originless access', async () => {
  const { NextRequest } = await import('next/server');
  const { GET, POST } = await import('../src/app/api/[...path]/route');
  globalThis.shengfanDatabase = Promise.resolve(db);
  Object.assign(process.env, { WECOM_CALLBACK_TOKEN: official.token, WECOM_CALLBACK_AES_KEY: official.aesKey, WECOM_CORP_ID: official.corpId });
  try {
    const bytes = Buffer.from('synthetic-echo'), length = Buffer.alloc(4); length.writeUInt32BE(bytes.length);
    const plain = Buffer.concat([Buffer.alloc(16, 7), length, bytes, Buffer.from(official.corpId)]), pad = 32 - plain.length % 32;
    const key = Buffer.from(official.aesKey + '=', 'base64'), enc = createCipheriv('aes-256-cbc', key, key.subarray(0, 16)); enc.setAutoPadding(false);
    const ciphertext = Buffer.concat([enc.update(Buffer.concat([plain, Buffer.alloc(pad, pad)])), enc.final()]).toString('base64');
    const timestamp = String(Math.floor(Date.now() / 1000)), nonce = 'syntheticNonce';
    const signature = createHash('sha1').update([official.token, timestamp, nonce, ciphertext].sort().join('')).digest('hex');
    const params = new URLSearchParams({ msg_signature: signature, timestamp, nonce, echostr: ciphertext });
    const ctx = { params: Promise.resolve({ path: ['integrations', 'wecom', 'events'] }) };
    const verified = await GET(new NextRequest('https://local.invalid/api/integrations/wecom/events?' + params), ctx);
    assert.equal(verified.status, 200); assert.equal(await verified.text(), 'synthetic-echo');
    const received = await POST(new NextRequest('https://local.invalid/api/integrations/wecom/events?' + params, { method: 'POST', body: `<xml><Encrypt>${ciphertext}</Encrypt></xml>` }), ctx);
    assert.equal(received.status, 200); assert.equal(await received.text(), '');
    const denied = await GET(new NextRequest('https://local.invalid/api/v1/wecom'), { params: Promise.resolve({ path: ['v1', 'wecom'] }) }); assert.equal(denied.status, 401);
    const cross = await POST(new NextRequest('https://local.invalid/api/v1/wecom/probe', { method: 'POST', body: '{}' }), { params: Promise.resolve({ path: ['v1', 'wecom', 'probe'] }) }); assert.equal(cross.status, 403);
  } finally { process.env.WECOM_CORP_ID = corp; globalThis.shengfanDatabase = undefined; }
});
