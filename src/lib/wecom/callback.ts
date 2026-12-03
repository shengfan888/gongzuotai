import { createHash, createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto';
import { appSecret } from '../config';
import { DomainError, type Database } from '../contracts';
import { callbackConfig } from './config';

export type CallbackConfig = { corpId: string; token: string; aesKey: string };
export type CallbackQuery = { signature: string; timestamp: string; nonce: string };
const rejected = () => new DomainError(401, 'WECOM_CALLBACK_REJECTED', '企微回调签名、时效或接收企业校验失败。');

export function decryptCallback(ciphertext: string, query: CallbackQuery, config: CallbackConfig, now = Date.now()) {
  if (!/^\d{10}$/.test(query.timestamp) || Math.abs(now / 1000 - Number(query.timestamp)) > 300 || !/^[\w-]{1,128}$/.test(query.nonce) || !/^[a-f0-9]{40}$/i.test(query.signature) || !/^[a-zA-Z0-9+/]+={0,2}$/.test(ciphertext) || ciphertext.length > 256 * 1024) throw rejected();
  const signature = createHash('sha1').update([config.token, query.timestamp, query.nonce, ciphertext].sort().join('')).digest();
  if (!timingSafeEqual(signature, Buffer.from(query.signature, 'hex'))) throw rejected();
  try {
    const key = Buffer.from(config.aesKey + '=', 'base64'), encrypted = Buffer.from(ciphertext, 'base64');
    if (key.length !== 32 || !encrypted.length || encrypted.length % 16 || encrypted.toString('base64') !== ciphertext) throw rejected();
    const cipher = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16)); cipher.setAutoPadding(false);
    const padded = Buffer.concat([cipher.update(encrypted), cipher.final()]), pad = padded.at(-1)!;
    if (pad < 1 || pad > 32 || !padded.subarray(-pad).every(b => b === pad)) throw rejected();
    const payload = padded.subarray(0, -pad);
    if (payload.length < 20) throw rejected();
    const length = payload.readUInt32BE(16);
    if (length > payload.length - 20 || payload.subarray(20 + length).toString('utf8') !== config.corpId) throw rejected();
    return payload.subarray(20, 20 + length).toString('utf8');
  } catch { throw rejected(); }
}

export function envelopeCiphertext(raw: string) {
  if (Buffer.byteLength(raw) > 256 * 1024 || /<!DOCTYPE|<!ENTITY|<\?/i.test(raw) || !/^\s*<xml>[\s\S]*<\/xml>\s*$/.test(raw)) throw new DomainError(400, 'WECOM_INVALID_ENVELOPE', '企微回调外层 XML 无效。');
  // We extract only the signed ciphertext. No XML entities, templates or external resources are evaluated.
  const matches = [...raw.matchAll(/<Encrypt>(?:<!\[CDATA\[([A-Za-z0-9+/=]+)\]\]>|([A-Za-z0-9+/=]+))<\/Encrypt>/g)];
  if (matches.length !== 1 || (raw.match(/<Encrypt\b/g) || []).length !== 1) throw new DomainError(400, 'WECOM_INVALID_ENVELOPE', '企微回调密文不唯一或缺失。');
  return matches[0][1] || matches[0][2];
}

function sealPayload(value: string) {
  const key = createHash('sha256').update('wecom.callback.v1\0' + appSecret()).digest();
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
  return ['v1', iv.toString('hex'), Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]).toString('hex'), cipher.getAuthTag().toString('hex')].join('.');
}

export async function receiveCallback(db: Database, raw: string, query: CallbackQuery, config = callbackConfig(), now = Date.now()) {
  const plaintext = decryptCallback(envelopeCiphertext(raw), query, config, now);
  const hash = createHash('sha256').update(config.corpId + '\0' + plaintext).digest('hex');
  return db.transaction(async tx => {
    const inserted = (await tx.query(`INSERT INTO wecom_callback_inbox(corp_id,payload_hash,payload_cipher)
      VALUES($1,$2,$3) ON CONFLICT(corp_id,payload_hash) DO NOTHING RETURNING payload_hash`, [config.corpId, hash, sealPayload(plaintext)])).rows.length;
    // Ack only after durable commit. This inbox does not execute chat text or claim business completion.
    return { accepted: true, duplicate: !inserted, status: 'received_unprocessed' };
  });
}
