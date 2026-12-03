import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { DomainError, invariant, type Database } from '../contracts';
import { archiveConfig } from './config';

const maxSequence = 18446744073709551615n;
const sequence = z.string().regex(/^(0|[1-9]\d{0,19})$/).refine(s => BigInt(s) <= maxSequence);
const record = z.object({ seq: sequence, msgid: z.string().min(1).max(1024), publickey_ver: z.number().int().positive(),
  encrypt_random_key: z.string().min(1).max(16384), encrypt_chat_msg: z.string().min(1).max(1024 * 1024) }).strict();
export type ArchiveRecord = z.infer<typeof record>;
export interface ArchiveSource { pull(seq: string, limit: number): Promise<ArchiveRecord[]> }

export function nativeArchiveSource(): ArchiveSource {
  const config = archiveConfig();
  invariant(isAbsolute(config.sdkPath), 'SDK 路径必须为官方库的绝对路径。', 'WECOM_SDK_PATH_INVALID', 503);
  return { pull: (seq, limit) => new Promise((done, reject) => {
    const child = spawn(config.python, [resolve('scripts/wecom_archive_bridge.py')], { windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks: Buffer[] = []; let size = 0, settled = false;
    const finish = (error?: DomainError, data?: ArchiveRecord[]) => { if (settled) return; settled = true; clearTimeout(timer); if (error) { child.kill(); reject(error); } else done(data!); };
    const timer = setTimeout(() => finish(new DomainError(504, 'WECOM_SDK_TIMEOUT', '存档 SDK 超时，游标未推进。')), 45_000);
    child.on('error', () => finish(new DomainError(503, 'WECOM_SDK_UNAVAILABLE', '无法启动官方存档 SDK 桥接进程。')));
    child.stdin.on('error', () => finish(new DomainError(503, 'WECOM_SDK_UNAVAILABLE', '存档 SDK 输入通道不可用。')));
    child.stderr.resume(); // SDK diagnostics may contain identifiers; never forward them to logs.
    child.stdout.on('data', (data: Buffer) => { size += data.length; if (size > 32 * 1024 * 1024) return finish(new DomainError(502, 'WECOM_SDK_RESPONSE_LIMIT', '存档批次过大，请缩小批次。')); chunks.push(data); });
    child.on('close', code => {
      if (settled) return;
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (code !== 0 || value.errcode !== 0) { const n = Number.isSafeInteger(value.errcode) ? value.errcode : -1; return finish(new DomainError(502, 'WECOM_SDK_ERROR', `存档 SDK 返回 ${n}，游标未推进。`)); }
        finish(undefined, z.array(record).max(limit).parse(value.chatdata));
      } catch { finish(new DomainError(502, 'WECOM_SDK_INVALID_RESPONSE', '存档 SDK 返回无效数据，游标未推进。')); }
    });
    child.stdin.end(JSON.stringify({ sdk_path: config.sdkPath, sdk_version: config.sdkVersion, cert_path: config.certPath, corpid: config.corpId, secret: config.secret, seq, limit }));
  }) };
}

/** Durable encrypted ingestion only. Decryption, consent-filtered reads and media are separate stages. */
export async function collectArchive(db: Database, corpId: string, source: ArchiveSource, limit = 100) {
  z.string().regex(/^[a-zA-Z0-9]{8,64}$/).parse(corpId); z.number().int().min(1).max(1000).parse(limit);
  const lease = randomUUID();
  const checkpoint = await db.transaction(async tx => {
    await tx.query('INSERT INTO wecom_archive_checkpoints(corp_id) VALUES($1) ON CONFLICT DO NOTHING', [corpId]);
    const row = (await tx.query(`UPDATE wecom_archive_checkpoints SET lease_id=$2,lease_until=now()+interval '2 minutes'
      WHERE corp_id=$1 AND (lease_until IS NULL OR lease_until<now()) RETURNING seq::text`, [corpId, lease])).rows[0];
    invariant(row, '已有存档采集任务运行，请稍后重试。', 'WECOM_ARCHIVE_BUSY', 409);
    return row.seq as string;
  });
  try {
    const records = z.array(record).max(limit).parse(await source.pull(checkpoint, limit));
    let cursor = BigInt(checkpoint); const ids = new Set<string>();
    for (const item of records) { invariant(BigInt(item.seq) > cursor && !ids.has(item.msgid), '存档序列或消息编号重复，拒绝推进游标。', 'WECOM_ARCHIVE_SEQUENCE', 502); cursor = BigInt(item.seq); ids.add(item.msgid); }
    return await db.transaction(async tx => {
      const held = (await tx.query('SELECT seq::text,lease_id,(lease_until>now()) AS valid FROM wecom_archive_checkpoints WHERE corp_id=$1 FOR UPDATE', [corpId])).rows[0];
      invariant(held?.lease_id === lease && held.valid && held.seq === checkpoint, '采集租约或游标已变化，本批次未写入。', 'WECOM_ARCHIVE_LEASE_LOST', 409);
      for (const item of records) {
        const existing = (await tx.query('SELECT seq::text,msgid FROM wecom_archive_messages WHERE corp_id=$1 AND (seq=$2 OR msgid=$3)', [corpId, item.seq, item.msgid])).rows[0];
        invariant(!existing, '历史消息与新序列冲突，需人工核对，游标未推进。', 'WECOM_ARCHIVE_CONFLICT', 409);
        await tx.query('INSERT INTO wecom_archive_messages(corp_id,seq,msgid,publickey_ver,encrypt_random_key,encrypt_chat_msg) VALUES($1,$2,$3,$4,$5,$6)', [corpId, item.seq, item.msgid, item.publickey_ver, item.encrypt_random_key, item.encrypt_chat_msg]);
      }
      await tx.query('UPDATE wecom_archive_checkpoints SET seq=$2,lease_id=NULL,lease_until=NULL,last_success_at=now(),last_error_code=NULL,updated_at=now() WHERE corp_id=$1 AND lease_id=$3', [corpId, cursor.toString(), lease]);
      return { stored: records.length, next_seq: cursor.toString(), may_have_more: records.length === limit, content_state: 'encrypted_only' };
    });
  } catch (error) {
    await db.query('UPDATE wecom_archive_checkpoints SET lease_id=NULL,lease_until=NULL,last_error_code=$3,updated_at=now() WHERE corp_id=$1 AND lease_id=$2', [corpId, lease, error instanceof DomainError ? error.code : 'WECOM_ARCHIVE_FAILED']);
    throw error instanceof DomainError ? error : new DomainError(502, 'WECOM_ARCHIVE_FAILED', '存档批次未写入，游标未推进。');
  }
}
