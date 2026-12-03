import nextEnv from '@next/env';
import {mkdir,writeFile} from 'node:fs/promises';
nextEnv.loadEnvConfig(process.cwd(),false);
const {createDatabase}=await import('../src/lib/db');
const {appMode}=await import('../src/lib/config');
const {assetScanCapability,processAssetScans}=await import('../src/lib/asset-scanning');
if(appMode()!=='demo'||process.env.DATABASE_URL)throw Error('Only the local PGlite demonstration is supported.');
let online=false;try{online=(await fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/v1/health',{signal:AbortSignal.timeout(1000)})).ok}catch{}
if(online)throw Error('Stop local web and worker before opening the same PGlite directory.');
const capability=await assetScanCapability();if(!capability.configured||!capability.available)throw Error(capability.reason);
const db=await createDatabase();
try{
 const batches=[];
 for(let n=0;n<10;n++){const result=await processAssetScans(db,10);batches.push(result);console.log(JSON.stringify({batch:n+1,processed:result.processed,infected:result.infected}));const pending=Number((await db.query("SELECT count(*) AS n FROM media_assets WHERE status='active' AND upload_completed AND malware_scan_status IN ('not_configured','pending','running')")).rows[0].n);if(!pending||!result.processed)break}
 const states=(await db.query('SELECT malware_scan_status,status,count(*)::int AS count FROM media_assets GROUP BY malware_scan_status,status')).rows;
 const jobs=(await db.query('SELECT status,count(*)::int AS count FROM asset_scan_jobs GROUP BY status')).rows;
 const migrations=Number((await db.query('SELECT count(*) AS n FROM schema_migrations')).rows[0].n);
 const result={at:new Date().toISOString(),capability,migrations,states,jobs,batches};await mkdir('artifacts',{recursive:true});await writeFile('artifacts/local-scanning.json',JSON.stringify(result,null,2));console.log(JSON.stringify({migrations,states,jobs},null,2));
 if(states.some(r=>r.status==='active'&&!['clean'].includes(r.malware_scan_status)))process.exitCode=1;
}finally{await db.close()}
