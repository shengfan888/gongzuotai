import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile, readdir, stat } from 'node:fs/promises';
import { resolve, relative, dirname, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from 'pg';
import { PGlite } from '@electric-sql/pglite';
import { getFile } from '../src/lib/storage';
import { dataDir } from '../src/lib/config';

const exec=promisify(execFile);
export type BackupManifest={format:1;engine:'postgresql'|'pglite';created_at:string;application_version:string;database_file:string;database_sha256:string;files:{key:string;sha256:string;bytes:number}[];tables:Record<string,number>;source_storage:'local'|'s3';restore_worker_policy:'paused_until_verified'};
type Query={query:(sql:string,values?:any[])=>Promise<{rows:Record<string,any>[]}>};
export function sha(bytes:Uint8Array){return createHash('sha256').update(bytes).digest('hex');}
export function safeChild(root:string,key:string){
  if(!key||isAbsolute(key)||key.includes('\\')||key.split('/').includes('..'))throw new Error('Invalid backup-relative path.');
  const parent=resolve(root),child=resolve(parent,key),rel=relative(parent,child);
  if(!rel||rel.startsWith('..'+sep)||rel==='..'||isAbsolute(rel))throw new Error('Backup path escapes its root.');
  return child;
}
export async function requireEmpty(path:string){
  const target=resolve(path);await mkdir(target,{recursive:true,mode:0o700});
  if((await readdir(target)).length)throw new Error('Destination must be empty; existing files will not be overwritten.');return target;
}
export function postgresEnvironment(connectionString:string){
  const uri=new URL(connectionString);
  if(!['postgres:','postgresql:'].includes(uri.protocol))throw new Error('Expected a PostgreSQL connection URL.');
  return {...process.env,PGHOST:uri.hostname,PGPORT:uri.port||'5432',PGUSER:decodeURIComponent(uri.username),PGPASSWORD:decodeURIComponent(uri.password),PGDATABASE:decodeURIComponent(uri.pathname.slice(1)),...(uri.searchParams.get('sslmode')?{PGSSLMODE:uri.searchParams.get('sslmode')!}:{})};
}
export async function tableCounts(db:Query){
  const tables=(await db.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows;
  const counts:Record<string,number>={};
  for(const t of tables){if(!/^[a-z_][a-z0-9_]*$/.test(t.tablename))throw new Error('Unexpected table identifier.');counts[t.tablename]=Number((await db.query(`SELECT COUNT(*) AS count FROM "${t.tablename}"`)).rows[0].count);}
  return counts;
}
async function mediaKeys(db:Query){
  const modern=(await db.query("SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='media_assets' AND column_name='upload_completed'")).rows.length>0;
  const filter=modern?' AND upload_completed=true':'';
  return [...new Set((await db.query(`SELECT storage_key FROM media_assets WHERE storage_key IS NOT NULL${filter} UNION SELECT original_storage_key AS storage_key FROM media_assets WHERE original_storage_key IS NOT NULL${filter} UNION SELECT thumbnail_storage_key AS storage_key FROM media_assets WHERE thumbnail_storage_key IS NOT NULL${filter} UNION SELECT storage_key FROM report_exports WHERE storage_key IS NOT NULL`)).rows.map(r=>String(r.storage_key)))].sort();
}
async function assertLocalOffline(){
  const base=process.env.WORKER_URL||`http://127.0.0.1:${process.env.PORT||3000}`;
  let reachable=false;try {await fetch(base,{signal:AbortSignal.timeout(1500)});reachable=true;}catch{}
  if(reachable)throw new Error('A local web server is reachable. Stop web and worker before a PGlite cold backup.');
}
export async function createBackup(output:string,offline=false){
  const out=await requireEmpty(output);const databaseUrl=process.env.DATABASE_URL;
  let db:Query;let pg:Client|undefined;let local:PGlite|undefined;let databaseFile:string;let files:string[]=[];let tables:Record<string,number>={};
  try {
    if(databaseUrl){
      pg=new Client({connectionString:databaseUrl});await pg.connect();await pg.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const snapshot=(await pg.query('SELECT pg_export_snapshot() AS snapshot')).rows[0].snapshot;
      db=pg;files=await mediaKeys(db);tables=await tableCounts(db);databaseFile='database.dump';
      await exec(process.env.PG_DUMP_PATH||'pg_dump',['--format=custom','--no-owner','--no-acl',`--snapshot=${snapshot}`,`--file=${safeChild(out,databaseFile)}`],{env:postgresEnvironment(databaseUrl),windowsHide:true,maxBuffer:1024*1024});
      await pg.query('COMMIT');
    } else {
      if(!offline)throw new Error('PGlite backup requires --offline after stopping web and worker.');
      await assertLocalOffline();const source=resolve(dataDir(),'postgres');
      if(!(await stat(source).catch(()=>null))?.isDirectory())throw new Error('No existing local PostgreSQL data directory was found.');
      local=new PGlite(source);await local.waitReady;db=local as unknown as Query;files=await mediaKeys(db);tables=await tableCounts(db);
      databaseFile='database.tar.gz';const archive=await local.dumpDataDir('gzip');await writeFile(safeChild(out,databaseFile),Buffer.from(await archive.arrayBuffer()),{flag:'wx',mode:0o600});
    }
    const manifest:BackupManifest={format:1,engine:databaseUrl?'postgresql':'pglite',created_at:new Date().toISOString(),application_version:JSON.parse(await readFile(resolve('package.json'),'utf8')).version,database_file:databaseFile,database_sha256:sha(await readFile(safeChild(out,databaseFile))),files:[],tables,source_storage:process.env.S3_BUCKET?'s3':'local',restore_worker_policy:'paused_until_verified'};
    for(const key of files){const bytes=await getFile(key);const target=safeChild(resolve(out,'files'),key);await mkdir(dirname(target),{recursive:true,mode:0o700});await writeFile(target,bytes,{flag:'wx',mode:0o600});manifest.files.push({key,bytes:bytes.length,sha256:sha(bytes)});}
    await writeFile(resolve(out,'manifest.json'),JSON.stringify(manifest,null,2),{flag:'wx',mode:0o600});
    return {directory:out,engine:manifest.engine,tables:Object.keys(tables).length,files:manifest.files.length};
  } finally {if(pg){await pg.query('ROLLBACK').catch(()=>{});await pg.end();}if(local)await local.close();}
}
function argument(name:string){const i=process.argv.indexOf(name);return i>=0?process.argv[i+1]:undefined;}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try{const out=argument('--out');if(!out)throw new Error('Usage: node --import tsx scripts/backup.ts --out <new-empty-directory> [--offline]');console.log(JSON.stringify(await createBackup(out,process.argv.includes('--offline')),null,2));}
  catch(error){console.error(error instanceof Error?error.message:'Backup failed.');process.exitCode=1;}
}
