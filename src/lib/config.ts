import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
export const dataDir = () => resolve(/* turbopackIgnore: true */ process.env.DATA_DIR || '.data');
export const appMode = () => process.env.APP_MODE === 'live' || process.env.APP_ENV === 'production' || (process.env.NODE_ENV === 'production' && process.env.APP_MODE !== 'demo') ? 'live' : 'demo';
export function appSecret(): string {
  if (process.env.APP_SECRET && process.env.APP_SECRET.length >= 32) return process.env.APP_SECRET;
  if (appMode() === 'live' || process.env.APP_ENV === 'production') throw new Error('APP_SECRET must be configured with at least 32 characters.');
  mkdirSync(dataDir(), { recursive: true });
  const file = resolve(dataDir(), 'development.secret');
  if (!existsSync(file)) writeFileSync(file, randomBytes(48).toString('hex'), { mode: 0o600, flag: 'wx' });
  return readFileSync(file, 'utf8').trim();
}
export function capabilities() {
  return {
    sms: process.env.SMS_MODE === 'http' && process.env.SMS_WEBHOOK_URL ? 'live' : (appMode() === 'demo' ? 'mock' : 'disabled'),
    payment_callback: (process.env.PAYMENT_GATEWAY_WEBHOOK_SECRET?.length||0)>=32&&process.env.PAYMENT_GATEWAY_MERCHANT_ID?'configured':'disabled',
    notifications: process.env.NOTIFICATION_GATEWAY_URL&&(process.env.NOTIFICATION_GATEWAY_SECRET?.length||0)>=32?'configured':'manual',
    payment_outbound: process.env.PAYMENT_GATEWAY_API_URL&&(process.env.PAYMENT_GATEWAY_API_SECRET?.length||0)>=32?'configured':'disabled',
    asset_scanning: (process.env.ASSET_SCAN_MODE||'disabled')==='disabled'?'disabled':'configured',
    map: process.env.OSRM_URL?'configured':'manual', payment: 'manual', signature: 'manual', inventory: 'manual',
    ai: process.env.AI_GATEWAY_URL && process.env.AI_API_KEY ? 'live' : 'disabled',
    storage: process.env.S3_BUCKET ? 'live' : 'local',
  };
}
