import {z} from 'zod';
import {BridgeError,ensure,type Connection} from './protocol.js';
import {HttpHostGateway,Providers} from './providers.js';
const jobSchema=z.object({connection_id:z.string(),kind:z.enum(['calendar','approval']),source_id:z.string().min(1),lease_id:z.string().uuid()}).strict();

export async function synchronizeStates(host:HttpHostGateway,providers:Providers,connections:Connection[],limit=10){
  ensure(Number.isInteger(limit)&&limit>=1&&limit<=20,'INVALID_BATCH_SIZE');let processed=0,failed=0;
  for(let i=0;i<limit;i++){
    const raw=await host.request({action:'state.claim'});if(!raw)break;const job=jobSchema.parse(raw);
    const c=connections.find(c=>c.id===job.connection_id);let result:unknown,error_code:string|undefined;
    try{ensure(c?.corp_id&&c.state_sync_enabled,'STATE_CONNECTION_DISABLED',409);result=await providers.readState(c,job.kind,job.source_id);}
    catch(e){error_code=e instanceof BridgeError&&/^[A-Z0-9_]{1,80}$/.test(e.code)?e.code:'STATE_READ_UNAVAILABLE';failed++;}
    // An unavailable host leaves the lease to expire. Re-reading a source is safe; no writes are sent upstream.
    await host.request({action:'state.finish',sync:{...job,...(error_code?{error_code}:{result})}});processed++;
  }return {processed,failed};
}
