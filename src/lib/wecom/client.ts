import { createHash } from 'node:crypto';
import { z } from 'zod';
import { DomainError } from '../contracts';
import { applicationConfig } from './config';

const id = z.string().min(1).max(256);
const empty = z.object({}).strict();
export const readOperations = {
  'app.get': { path: '/cgi-bin/agent/get', method: 'GET', schema: empty, source: 90227 },
  'department.list': { path: '/cgi-bin/department/list', method: 'GET', schema: z.object({ id: z.number().int().positive().optional() }).strict(), source: 90208 },
  'member.get': { path: '/cgi-bin/user/get', method: 'GET', schema: z.object({ userid: id }).strict(), source: 90196 },
  'customer.followers': { path: '/cgi-bin/externalcontact/get_follow_user_list', method: 'GET', schema: empty, source: 92571 },
  'customer.list': { path: '/cgi-bin/externalcontact/list', method: 'GET', schema: z.object({ userid: id }).strict(), source: 92113 },
  'customer.groups': { path: '/cgi-bin/externalcontact/groupchat/list', method: 'POST', schema: z.object({ limit: z.number().int().min(1).max(100).default(1), cursor: z.string().max(1024).optional() }).strict(), source: 92120 },
  'approval.template': { path: '/cgi-bin/oa/gettemplatedetail', method: 'POST', schema: z.object({ template_id: id }).strict(), source: 91982 },
  'document.info': { path: '/cgi-bin/wedoc/get_doc_base_info', method: 'POST', schema: z.object({ docid: id }).strict(), source: 97734 },
  'drive.files': { path: '/cgi-bin/wedrive/file_list', method: 'POST', schema: z.object({ spaceid: id, fatherid: id, sort_type: z.literal(1).default(1), start: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(100).default(1) }).strict(), source: 93657 },
  'mail.ids': { path: '/cgi-bin/exmail/app/get_mail_list', method: 'POST', schema: z.object({ begin_time: z.number().int().nonnegative(), end_time: z.number().int().positive(), cursor: z.string().max(1024).optional(), limit: z.number().int().min(1).max(100).default(1) }).strict().refine(p => p.end_time > p.begin_time && p.end_time - p.begin_time <= 86400, '联调时间窗限定为一天。'), source: 97369 },
} as const;
export type ReadOperation = keyof typeof readOperations;
type Json = Record<string, unknown>;
type Credentials = { corpId: string; secret: string; agentId?: number };

/** Only official HTTPS origin; transport injection is for isolated contract tests. */
export class WecomClient {
  private cached?: { value: string; expires: number };
  private pending?: Promise<string>;
  constructor(private credentials: Credentials, private transport: typeof fetch = fetch, private clock = Date.now) {}

  private async json(url: URL, body?: Json): Promise<Json> {
    try {
      const response = await this.transport(url, { method: body ? 'POST' : 'GET', redirect: 'error', cache: 'no-store',
        headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new DomainError(502, 'WECOM_HTTP_ERROR', `企微接口 HTTP ${response.status}，未确认业务成功。`);
      const reader = response.body?.getReader();
      if (!reader) throw new Error('Empty body');
      const chunks: Uint8Array[] = []; let size = 0;
      while (true) { const part = await reader.read(); if (part.done) break; size += part.value.length;
        if (size > 2 * 1024 * 1024) { await reader.cancel(); throw new Error('Response too large'); } chunks.push(part.value); }
      const result: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!result || typeof result !== 'object' || Array.isArray(result) || typeof (result as Json).errcode !== 'number') throw new Error('Invalid envelope');
      return result as Json;
    } catch (error) {
      if (error instanceof DomainError) throw error;
      // Never expose fetch errors: their URLs may contain a Token or Secret.
      throw new DomainError(502, 'WECOM_TRANSPORT_ERROR', '企微请求未取得有效响应，请检查网络和配置。');
    }
  }

  private async token(): Promise<string> {
    if (this.cached && this.cached.expires > this.clock()) return this.cached.value;
    if (!this.pending) this.pending = (async () => {
      const url = new URL('https://qyapi.weixin.qq.com/cgi-bin/gettoken');
      url.searchParams.set('corpid', this.credentials.corpId); url.searchParams.set('corpsecret', this.credentials.secret);
      const result = await this.json(url); this.check(result);
      if (typeof result.access_token !== 'string' || !result.access_token || result.access_token.length > 4096 || typeof result.expires_in !== 'number' || result.expires_in <= 0) throw new DomainError(502, 'WECOM_INVALID_RESPONSE', '企微凭证响应无效。');
      this.cached = { value: result.access_token, expires: this.clock() + Math.max(1, result.expires_in - Math.min(60, result.expires_in / 10)) * 1000 };
      return result.access_token;
    })().finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private check(result: Json) {
    if (result.errcode !== 0) throw new DomainError(502, 'WECOM_API_ERROR', `企微接口返回 ${Number(result.errcode)}；请核对官方错误码、应用范围和授权。`);
  }

  private async request(path: string, method: string, data: Json): Promise<Json> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.token(), url = new URL(path, 'https://qyapi.weixin.qq.com');
      url.searchParams.set('access_token', token);
      if (method === 'GET') for (const [key, value] of Object.entries(data)) if (value !== undefined) url.searchParams.set(key, String(value));
      const result = await this.json(url, method === 'POST' ? data : undefined);
      if (attempt === 0 && [40014, 42001].includes(Number(result.errcode))) { if (this.cached?.value === token) this.cached = undefined; continue; }
      this.check(result); return result;
    }
    throw new DomainError(502, 'WECOM_API_ERROR', '企微凭证刷新后仍未通过。');
  }

  async read(operation: ReadOperation, input: unknown = {}) {
    if (!Object.hasOwn(readOperations, operation)) throw new DomainError(400, 'WECOM_OPERATION_DENIED', '只支持登记的只读企微接口。');
    const op = readOperations[operation], data = op.schema.parse(input) as Json;
    if (operation === 'app.get') data.agentid = this.credentials.agentId;
    return this.request(op.path, op.method, data);
  }

  async resolveMember(code: string) {
    z.string().min(1).max(512).parse(code);
    const identity = await this.request('/cgi-bin/auth/getuserinfo', 'GET', { code });
    const userid = identity.userid ?? identity.UserId;
    if (typeof userid !== 'string' || !/^[^/\s]{1,64}$/.test(userid)) throw new DomainError(403, 'WECOM_MEMBER_REQUIRED', '仅支持当前企业成员绑定，外部联系人或上下游身份需独立流程。');
    // OAuth can identify members outside application visibility; verify directory access too.
    const member = await this.read('member.get', { userid });
    if (member.userid !== userid || (member.status !== undefined && member.status !== 1)) throw new DomainError(403, 'WECOM_MEMBER_UNAVAILABLE', '成员不在可用应用范围内或尚未激活。');
    return userid;
  }
}

let shared: { fingerprint: string; client: WecomClient } | undefined;
export function configuredClient() {
  const config = applicationConfig();
  const fingerprint = createHash('sha256').update(JSON.stringify(config)).digest('hex');
  if (shared?.fingerprint !== fingerprint) shared = { fingerprint, client: new WecomClient(config) };
  return shared.client;
}
