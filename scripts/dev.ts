import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import nextEnv from '@next/env';
nextEnv.loadEnvConfig(process.cwd(),true);
const web=spawn(process.execPath,[resolve('node_modules/next/dist/bin/next'),'dev','--hostname','127.0.0.1','--port',process.env.PORT||'3000'],{stdio:'inherit',windowsHide:true});
const worker=spawn(process.execPath,['--import','tsx',resolve('scripts/worker.ts')],{stdio:'inherit',windowsHide:true});
function stop(){worker.kill();web.kill();}
process.on('SIGINT',stop);process.on('SIGTERM',stop);web.on('exit',code=>{worker.kill();process.exit(code||0);});
