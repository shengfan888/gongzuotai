import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {openSync,closeSync,existsSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import nextEnv from '@next/env';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const frozen=resolve(root,'.data',process.argv.includes('--review')?'preview-review-2026-12-02':'preview-baseline-2026-12-02');
const manifest=JSON.parse(await readFile(resolve(frozen,'manifest.json'),'utf8'));
if(!existsSync(resolve(manifest.runtime,'server.js')))throw Error('Frozen preview is missing; freeze a completed build first.');
nextEnv.loadEnvConfig(root,false);
const token=randomBytes(32).toString('hex');
const port=String(manifest.port),origin=`http://127.0.0.1:${port}`;
const env={...process.env,APP_MODE:'demo',NODE_ENV:'production',HOSTNAME:'127.0.0.1',PORT:port,DATA_DIR:manifest.data,WORKER_TOKEN:token};
delete env.DATABASE_URL;delete env.APP_ENV;delete env.MIGRATIONS_MODE;
const log=openSync(resolve(frozen,'runtime.log'),'a');
const web=spawn(process.execPath,[resolve(manifest.runtime,'server.js')],{cwd:manifest.runtime,env,stdio:['ignore',log,log],windowsHide:true});
let stopped=false;
function stop(){stopped=true;web.kill()}
process.on('SIGINT',stop);process.on('SIGTERM',stop);
web.on('exit',code=>{stopped=true;closeSync(log);process.exit(code||0)});
console.log(`Frozen preview: ${origin} · source and migrations isolated from new development.`);
while(!stopped){try{await fetch(`${origin}/api/internal/worker`,{method:'POST',headers:{Authorization:`Bearer ${token}`},signal:AbortSignal.timeout(180000)})}catch{}if(!stopped)await new Promise(r=>setTimeout(r,3000))}
