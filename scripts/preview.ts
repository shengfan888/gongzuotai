import { cp,access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { spawn } from 'node:child_process';
import nextEnv from '@next/env';

const root=process.cwd(),standalone=resolve(root,'.next/standalone');
nextEnv.loadEnvConfig(root,false);
await access(resolve(standalone,'server.js'));
for(const [from,to] of [['public','public'],['assets/ocr','assets/ocr'],['migrations','migrations'],['.next/static','.next/static']])await cp(resolve(root,from),resolve(standalone,to),{recursive:true});
const env={...process.env,APP_MODE:process.env.APP_MODE||'demo',DATA_DIR:resolve(process.env.DATA_DIR||'.data'),HOSTNAME:'127.0.0.1',PORT:process.env.PORT||'3000'};
const web=spawn(process.execPath,[resolve(standalone,'server.js')],{cwd:root,env,stdio:'inherit',windowsHide:true});
const worker=spawn(process.execPath,['--import','tsx',resolve(root,'scripts/worker.ts')],{cwd:root,env,stdio:'inherit',windowsHide:true});
function stop(){worker.kill();web.kill();}
process.on('SIGINT',stop);process.on('SIGTERM',stop);web.on('exit',code=>{worker.kill();process.exit(code||0);});
