import { workerToken } from '../src/lib/worker';
let running=true;process.on('SIGINT',()=>{running=false;});process.on('SIGTERM',()=>{running=false;});
console.log('Background worker started.');
while(running){try{const response=await fetch(`${process.env.WORKER_URL||'http://127.0.0.1:3000'}/api/internal/worker`,{method:'POST',headers:{Authorization:`Bearer ${workerToken()}`},signal:AbortSignal.timeout(180000)});if(response.ok){const result=await response.json();if(result.data?.completed||result.data?.failed)console.log('Worker completed:',result.data);}}catch{}await new Promise(resolve=>setTimeout(resolve,3000));}
