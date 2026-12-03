import { execFile } from 'node:child_process';
import { mkdir,readFile,writeFile } from 'node:fs/promises';
import { dirname,resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from 'pg';
import { PGlite } from '@electric-sql/pglite';
import { type BackupManifest,postgresEnvironment,requireEmpty,safeChild,sha,tableCounts } from './backup';

const exec=promisify(execFile);
export async function verifyBackup(directory:string):Promise<BackupManifest>{
  const root=resolve(directory);const manifest=JSON.parse(await readFile(resolve(root,'manifest.json'),'utf8')) as BackupManifest;
  if(manifest.format!==1||!['postgresql','pglite'].includes(manifest.engine)||!Array.isArray(manifest.files)||!manifest.tables)throw new Error('Unsupported or incomplete backup manifest.');
  if(sha(await readFile(safeChild(root,manifest.database_file)))!==manifest.database_sha256)throw new Error('Database archive checksum mismatch.');
  for(const item of manifest.files){const bytes=await readFile(safeChild(resolve(root,'files'),item.key));if(bytes.length!==item.bytes||sha(bytes)!==item.sha256)throw new Error(`Asset checksum mismatch: ${item.key}`);}
  return manifest;
}
export async function restoreBackup(directory:string,targetDataDir:string){
  const root=resolve(directory),manifest=await verifyBackup(root),target=resolve(targetDataDir);
  if(target===root||target===resolve(process.env.DATA_DIR||'.data')||root.startsWith(target+'/')||root.startsWith(target+'\\'))throw new Error('Restore must use a new isolated data directory, separate from live data and backup.');
  const connection=process.env.RESTORE_DATABASE_URL;
  if(manifest.engine==='postgresql'&&(!connection||connection===process.env.DATABASE_URL))throw new Error('Set RESTORE_DATABASE_URL to a separate empty database.');
  if(manifest.engine==='pglite'&&connection)throw new Error('PGlite archives restore to a local PGlite directory; omit RESTORE_DATABASE_URL.');
  await requireEmpty(target);
  let pg:Client|undefined;let local:PGlite|undefined;
  try{
    let counts:Record<string,number>;
    if(manifest.engine==='postgresql'){
      pg=new Client({connectionString:connection});await pg.connect();
      if(Object.keys(await tableCounts(pg)).length)throw new Error('Restore database is not empty; overwrite is not supported.');
      const env=postgresEnvironment(connection!);
      await exec(process.env.PG_RESTORE_PATH||'pg_restore',['--exit-on-error','--single-transaction','--no-owner','--no-acl','--dbname',env.PGDATABASE,safeChild(root,manifest.database_file)],{env,windowsHide:true,maxBuffer:1024*1024});
      counts=await tableCounts(pg);
    }else{
      const archive=await readFile(safeChild(root,manifest.database_file));
      local=new PGlite(resolve(target,'postgres'),{loadDataDir:new Blob([new Uint8Array(archive)])});await local.waitReady;counts=await tableCounts(local as any);
    }
    for(const [table,expected] of Object.entries(manifest.tables))if(counts[table]!==expected)throw new Error(`Restored row count does not match snapshot: ${table}`);
    for(const item of manifest.files){const destination=safeChild(resolve(target,'storage'),item.key);await mkdir(dirname(destination),{recursive:true,mode:0o700});await writeFile(destination,await readFile(safeChild(resolve(root,'files'),item.key)),{flag:'wx',mode:0o600});}
    const restored=(pg||local) as any;
    const hasIntents=(await restored.query("SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='upload_intents'")).rows.length>0;
    if(hasIntents){await restored.query("UPDATE upload_intents SET status='expired' WHERE status IN ('pending','uploaded')");await restored.query("UPDATE media_assets SET status='revoked' WHERE upload_completed=false");}
    const receipt={incomplete_uploads:'expired; unconfirmed files are not part of the durable backup',restored_at:new Date().toISOString(),engine:manifest.engine,table_count:Object.keys(counts).length,file_count:manifest.files.length,checks:'database row counts and every attachment checksum verified',workers:'NOT started; review before reconnecting channels'};
    await writeFile(resolve(target,'restore-receipt.json'),JSON.stringify(receipt,null,2),{flag:'wx',mode:0o600});return receipt;
  }finally{if(pg)await pg.end();if(local)await local.close();}
}
function arg(name:string){const i=process.argv.indexOf(name);return i>=0?process.argv[i+1]:undefined;}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  try{
    const backup=arg('--backup');if(!backup)throw new Error('Usage: node --import tsx scripts/restore.ts --backup <directory> [--apply --data-dir <new-isolated-directory>]');
    if(process.argv.includes('--apply')){const target=arg('--data-dir');if(!target)throw new Error('--apply requires --data-dir.');console.log(JSON.stringify(await restoreBackup(backup,target),null,2));}
    else{const m=await verifyBackup(backup);console.log(JSON.stringify({verified:true,engine:m.engine,tables:Object.keys(m.tables).length,files:m.files.length,restored:false},null,2));}
  }catch(error){console.error(error instanceof Error?error.message:'Restore failed.');process.exitCode=1;}
}
