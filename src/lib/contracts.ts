export type Role = 'ops' | 'finance' | 'client' | 'supplier' | 'participant' | 'expert';
export interface Actor { id: string; name: string; role: Role; org_id: string | null; permissions: string[]; is_demo: boolean }
export interface Sql { query<T = Record<string, any>>(sql: string, params?: any[]): Promise<{ rows: T[] }> }
export interface Database extends Sql { transaction<T>(fn: (tx: Sql) => Promise<T>): Promise<T>; close(): Promise<void> }
export interface CommandContext { db: Sql; actor: Actor; now: string }
export type Payload = Record<string, any>;
export type CommandHandler = (action: string, payload: Payload, ctx: CommandContext) => Promise<any | undefined>;
export class DomainError extends Error {
  constructor(public status: number, public code: string, message: string, public fields?: Record<string,string>) { super(message); }
}
export function invariant(condition: unknown, message: string, code = 'INVALID_STATE', status = 422): asserts condition {
  if (!condition) throw new DomainError(status, code, message);
}
export function requireRole(actor: Actor, roles: Role[]) {
  if (!roles.includes(actor.role)) throw new DomainError(403, 'FORBIDDEN', '当前身份没有这项操作权限。');
}
export function expectedRevision(current: number, expected: unknown) {
  if (current !== expected) throw new DomainError(409, 'VERSION_CONFLICT', '内容已被更新，请重新载入后比较再保存。');
}
