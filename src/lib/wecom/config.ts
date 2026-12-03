import { appMode } from '../config';
import { DomainError } from '../contracts';

export function wecomReadiness() {
  const env = process.env;
  const missing = ['WECOM_CORP_ID', 'WECOM_AGENT_ID', 'WECOM_APP_SECRET'].filter(k => !env[k]);
  if (env.WECOM_CORP_ID && !/^[a-zA-Z0-9]{8,64}$/.test(env.WECOM_CORP_ID)) missing.push('WECOM_CORP_ID_INVALID');
  if (env.WECOM_AGENT_ID && !/^[1-9]\d{0,9}$/.test(env.WECOM_AGENT_ID)) missing.push('WECOM_AGENT_ID_INVALID');
  const enabled = env.WECOM_ENABLED === 'true' && appMode() === 'live';
  const callbackMissing = ['WECOM_CALLBACK_TOKEN', 'WECOM_CALLBACK_AES_KEY'].filter(k => !env[k]);
  if (env.WECOM_CALLBACK_TOKEN && !/^[a-zA-Z0-9]{1,32}$/.test(env.WECOM_CALLBACK_TOKEN)) callbackMissing.push('WECOM_CALLBACK_TOKEN_INVALID');
  if (env.WECOM_CALLBACK_AES_KEY && !/^[a-zA-Z0-9]{43}$/.test(env.WECOM_CALLBACK_AES_KEY)) callbackMissing.push('WECOM_CALLBACK_AES_KEY_INVALID');
  let redirectReady = false;
  try { const u = new URL(env.WECOM_OAUTH_REDIRECT_URI || ''); redirectReady = u.protocol === 'https:' && !u.username && !u.password && !u.search && !u.hash; } catch { /* Missing configuration. */ }
  const archiveMissing = ['WECOM_CORP_ID', 'WECOM_ARCHIVE_SECRET', 'WECOM_ARCHIVE_SDK_PATH'].filter(k => !env[k]);
  if (missing.includes('WECOM_CORP_ID_INVALID')) archiveMissing.push('WECOM_CORP_ID_INVALID');
  if (!['3', '4'].includes(env.WECOM_ARCHIVE_SDK_VERSION || '')) archiveMissing.push('WECOM_ARCHIVE_SDK_VERSION');
  return {
    state: enabled ? missing.length ? 'incomplete' : 'configured_unverified' : 'disabled',
    missing, callback: enabled && !missing.length && !callbackMissing.length ? 'configured_unverified' : 'disabled',
    callback_missing: callbackMissing, identity_binding: enabled && !missing.length && redirectReady ? 'configured_unverified' : 'disabled',
    archive: enabled && env.WECOM_ARCHIVE_ENABLED === 'true' && env.WECOM_ARCHIVE_APPROVAL_CONFIRMED === 'true' && !archiveMissing.length ? 'configured_unverified' : 'disabled',
    archive_missing: archiveMissing, archive_approval_confirmed: env.WECOM_ARCHIVE_APPROVAL_CONFIRMED === 'true',
    verification: '配置存在不代表企业授权、可信 IP、席位或真实调用已通过。',
  };
}

export function applicationConfig() {
  if (wecomReadiness().state !== 'configured_unverified') throw new DomainError(503, 'WECOM_UNAVAILABLE', '企微应用接入尚未启用或配置不完整。');
  return { corpId: process.env.WECOM_CORP_ID!, agentId: Number(process.env.WECOM_AGENT_ID), secret: process.env.WECOM_APP_SECRET! };
}

export function callbackConfig() {
  const config = applicationConfig();
  if (wecomReadiness().callback !== 'configured_unverified') throw new DomainError(503, 'WECOM_CALLBACK_UNAVAILABLE', '企微回调尚未配置。');
  return { corpId: config.corpId, token: process.env.WECOM_CALLBACK_TOKEN!, aesKey: process.env.WECOM_CALLBACK_AES_KEY! };
}

export function archiveConfig() {
  if (wecomReadiness().archive !== 'configured_unverified') throw new DomainError(503, 'WECOM_ARCHIVE_UNAVAILABLE', '存档备案、权益或 SDK 配置尚未确认，采集保持关闭。');
  return { corpId: process.env.WECOM_CORP_ID!, secret: process.env.WECOM_ARCHIVE_SECRET!, sdkPath: process.env.WECOM_ARCHIVE_SDK_PATH!,
    sdkVersion: Number(process.env.WECOM_ARCHIVE_SDK_VERSION), certPath: process.env.WECOM_ARCHIVE_CERT_PATH || '', python: process.env.WECOM_ARCHIVE_PYTHON || 'python' };
}
