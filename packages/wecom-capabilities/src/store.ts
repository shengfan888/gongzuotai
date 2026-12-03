import { createCipheriv,createDecipheriv,randomBytes,createHash } from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';
import type {Pool} from 'pg';
export interface Sql {query<T=Record<string,any>>(sql:string,params?:any[]):Promise<{rows:T[]}>}
export interface Database extends Sql {transaction<T>(fn:(tx:Sql)=>Promise<T>):Promise<T>;close():Promise<void>}
export async function postgres(url:string):Promise<Database> {
  const {Pool:PoolClass}=await import('pg');const pool:Pool=new PoolClass({connectionString:url,max:6});
  return {query:async(s,p)=>({rows:(await pool.query(s,p)).rows}),transaction:async fn=>{const c=await pool.connect();try{await c.query('BEGIN');const result=await fn({query:async(s,p)=>({rows:(await c.query(s,p)).rows})});await c.query('COMMIT');return result;}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}},close:()=>pool.end()};
}
export async function migrate(db:Database) {
  await db.transaction(async tx=>{
    await tx.query("SELECT pg_advisory_xact_lock(hashtext('wecom-capabilities.migrate'))");
    await tx.query('CREATE TABLE IF NOT EXISTS cc_schema_migrations(name text PRIMARY KEY,sha256 text NOT NULL,applied_at timestamptz NOT NULL DEFAULT now())');
    const directory=new URL('../migrations/',import.meta.url);
    for(const name of (await readdir(directory)).filter(n=>/^\d+_.*\.sql$/.test(n)).sort()){
      const sql=await readFile(new URL(name,directory),'utf8'),hash=createHash('sha256').update(sql).digest('hex');
      const old=(await tx.query('SELECT sha256 FROM cc_schema_migrations WHERE name=$1',[name])).rows[0];
      if(old){if(old.sha256!==hash)throw Error('MIGRATION_CHECKSUM_MISMATCH');continue;}
      await tx.query(sql);await tx.query('INSERT INTO cc_schema_migrations(name,sha256) VALUES($1,$2)',[name,hash]);
    }
  });
}
export class Vault {
  private key:Buffer;
  constructor(hex:string) {if(!/^[a-f0-9]{64}$/.test(hex))throw Error('CHAT_STORAGE_KEY must be an independent 32-byte hex key');this.key=Buffer.from(hex,'hex');}
  seal(value:unknown,scope:string) {const iv=randomBytes(12),c=createCipheriv('aes-256-gcm',this.key,iv);c.setAAD(Buffer.from(scope));const bytes=Buffer.concat([c.update(JSON.stringify(value),'utf8'),c.final()]);return ['v1',iv.toString('base64url'),c.getAuthTag().toString('base64url'),bytes.toString('base64url')].join('.');}
  open<T>(value:string,scope:string):T {const [version,iv,tag,body]=value.split('.');if(version!=='v1')throw Error('Unsupported storage key version');const d=createDecipheriv('aes-256-gcm',this.key,Buffer.from(iv,'base64url'));d.setAAD(Buffer.from(scope));d.setAuthTag(Buffer.from(tag,'base64url'));return JSON.parse(Buffer.concat([d.update(Buffer.from(body,'base64url')),d.final()]).toString('utf8'));}
}
