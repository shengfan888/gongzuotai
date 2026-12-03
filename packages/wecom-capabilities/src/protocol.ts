import { createHash, createHmac, timingSafeEqual, randomUUID } from 'node:crypto';
import { z } from 'zod';

export class BridgeError extends Error {
  constructor(public code: string, public status = 422) { super(code); }
}
export function ensure(ok: unknown, code: string, status = 422): asserts ok { if (!ok) throw new BridgeError(code, status); }
export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>JSON.stringify(k)+':'+canonical(v)).join(',') + '}';
  return JSON.stringify(value);
};
const id = z.string().min(1).max(256).refine(v=>!/[\u0000-\u001f]/.test(v));
export const channelSchema = z.enum(['wecom.archive', 'wecom.kf', 'weixin.clawbot', 'wecom.state']);
export type Channel = z.infer<typeof channelSchema>;
export const connectionSchema = z.object({
  id, tenant_id: id, channel: channelSchema, account_id: id, corp_id: id.optional(),
  commands_enabled: z.boolean().default(false), allowed_groups: z.array(id).default([]),
  employee_ids: z.array(id).default([]),
  collection_enabled:z.boolean().default(false),internal_tools_enabled:z.boolean().default(false),state_connection_id:id.optional(),
  display_name:z.string().min(1).max(80).optional(),state_sync_enabled:z.boolean().default(false),
}).strict();
export type Connection = z.infer<typeof connectionSchema>;
export const messageSchema = z.object({
  message_id: id, author_id: id, author_kind: z.enum(['member','external','system']),
  conversation_id: id, is_group: z.boolean(), origin: z.enum(['human','staff','bot','event']),
  kind: id, text: z.string().max(65536).nullable(), occurred_at: z.string().datetime({offset:true}),
  context_token: z.string().max(8192).optional(),
  collection_allowed: z.boolean(), raw: z.record(z.string(),z.unknown()),
}).strict();
export type Message = z.infer<typeof messageSchema>;
export const toolSchema = z.discriminatedUnion('tool', [
  z.object({tool:z.literal('project.summary'),input:z.object({project_id:z.string().uuid()}).strict()}).strict(),
  z.object({tool:z.literal('task.status'),input:z.object({task_id:z.string().uuid()}).strict()}).strict(),
  z.object({tool:z.literal('task.create'),input:z.object({project_id:z.string().uuid(),title:z.string().min(1).max(200),description:z.string().max(4000).default(''),acceptance_criteria:z.string().min(1).max(2000)}).strict()}).strict(),
  z.object({tool:z.enum(['calendar.status','approval.status']),input:z.object({source_id:id}).strict()}).strict(),
]);
export type ToolCall = z.infer<typeof toolSchema>;
export type Identity = {connection_id:string; peer_id:string; author_kind:Message['author_kind']};
export type GateResult = {actor_id:string; binding_revision:string};
export type Delivery = {phase:string;state:string;error_code:string|null};
export type AgentContext = {projects:{id:string;name:string}[];tasks:{id:string;title:string;project_id:string}[];states:{source_id:string;kind:string;project_id:string}[];tools:string[]};
export interface HostGateway {
  authorize(identity:Identity, call:ToolCall):Promise<GateResult>;
  execute(identity:Identity, call:ToolCall, intentId:string, grant:GateResult):Promise<{summary:string; resource_id?:string}>;
  claimBinding(identity:Identity, code:string):Promise<void>;
  resolveIdentity?(identity:Identity):Promise<GateResult>;
  agentContext?(identity:Identity):Promise<AgentContext>;
  publish?(identity:Identity,call:ToolCall,receipt:{id:string;state:string;revision:number;grant:GateResult;summary:string;expires_at?:string;delivery?:Delivery[]}):Promise<void>;
}
export type ParsedCommand = {kind:'tool';call:ToolCall}|{kind:'confirm'|'cancel'|'progress';intent_id:string}|{kind:'bind';code:string}|{kind:'plan'}|{kind:'none'};
// Only top-level explicit commands are automatic. Natural language plans require a separate confirmed proposal.
export function parseCommand(text:string|null):ParsedCommand {
  if (!text?.startsWith('/工作台 ')) return {kind:'none'};
  if(/^\/工作台 规划 [\s\S]{1,4000}$/.test(text))return {kind:'plan'};
  let m = /^\/工作台 (确认|取消|进度) ([0-9a-f-]{36})$/i.exec(text);
  if (m) return {kind:m[1]==='确认'?'confirm':m[1]==='取消'?'cancel':'progress',intent_id:z.string().uuid().parse(m[2])};
  m=/^\/工作台 绑定 ([A-Za-z0-9_-]{43})$/.exec(text);if(m)return {kind:'bind',code:m[1]};
  m=/^\/工作台 (项目|任务|日程|审批) ([^\s]{1,256})$/.exec(text);
  if(m) {
    const tool={'项目':'project.summary','任务':'task.status','日程':'calendar.status','审批':'approval.status'}[m[1]]!;
    return {kind:'tool',call:toolSchema.parse({tool,input:{[m[1]==='项目'?'project_id':m[1]==='任务'?'task_id':'source_id']:m[2]}})};
  }
  m=/^\/工作台 新建任务 ([0-9a-f-]{36})\s*\|\s*([^|\r\n]+)\s*\|\s*([^|\r\n]+)$/i.exec(text);
  if(m)return {kind:'tool',call:toolSchema.parse({tool:'task.create',input:{project_id:m[1],title:m[2].trim(),acceptance_criteria:m[3].trim()}})};
  throw new BridgeError('COMMAND_SYNTAX');
}
export type SignedHeaders = {timestamp:string;nonce:string;signature:string};
export function sign(secret:string,path:string,body:string,now=Date.now(),keyId=''):SignedHeaders {
  const timestamp=String(Math.floor(now/1000)),nonce=randomUUID();
  return {timestamp,nonce,signature:createHmac('sha256',secret).update(`POST\n${path}\n${keyId}\n${timestamp}\n${nonce}\n${digest(body)}`).digest('hex')};
}
export function verify(secret:string,path:string,body:string,h:SignedHeaders,now=Date.now(),keyId='') {
  ensure(secret.length>=32,'SERVICE_NOT_CONFIGURED',503);
  ensure(/^\d{10}$/.test(h.timestamp)&&/^[0-9a-f-]{36}$/.test(h.nonce)&&/^[0-9a-f]{64}$/.test(h.signature),'SIGNATURE_INVALID',401);
  ensure(Math.abs(now-Number(h.timestamp)*1000)<=60_000,'SIGNATURE_EXPIRED',401);
  const expected=createHmac('sha256',secret).update(`POST\n${path}\n${keyId}\n${h.timestamp}\n${h.nonce}\n${digest(body)}`).digest();
  ensure(timingSafeEqual(expected,Buffer.from(h.signature,'hex')),'SIGNATURE_INVALID',401);
}
