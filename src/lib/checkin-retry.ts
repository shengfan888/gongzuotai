/** Local recovery stores identifiers only. Never pass codes, reasons, names or full API payloads here. */
export type PendingCheckin={account_id:string;participation_id:string;operation_id:string;operation_type:'manual'|'onsite_code';created_at:number};
export type RetryStorage=Pick<Storage,'getItem'|'setItem'|'removeItem'|'key'|'length'>;
export const CHECKIN_RETRY_TTL=24*60*60*1000;
export const CHECKIN_RETRY_PREFIX='shengfan.checkin-retry.v1:';
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function localStore():RetryStorage|null{try{return typeof window==='undefined'?null:window.localStorage}catch{return null}}
function key(accountId:string,participationId:string){return CHECKIN_RETRY_PREFIX+accountId.toLowerCase()+':'+participationId.toLowerCase()}
function metadata(value:unknown):PendingCheckin|null{
 if(!value||typeof value!=='object')return null;const v=value as Record<string,unknown>;
 if(typeof v.account_id!=='string'||!uuid.test(v.account_id)||typeof v.participation_id!=='string'||!uuid.test(v.participation_id)||typeof v.operation_id!=='string'||!uuid.test(v.operation_id)||!['manual','onsite_code'].includes(String(v.operation_type))||typeof v.created_at!=='number'||!Number.isSafeInteger(v.created_at)||v.created_at<=0)return null;
 return {account_id:v.account_id.toLowerCase(),participation_id:v.participation_id.toLowerCase(),operation_id:v.operation_id.toLowerCase(),operation_type:v.operation_type as PendingCheckin['operation_type'],created_at:v.created_at};
}
function validAt(record:PendingCheckin,now:number){return record.created_at<=now+60_000&&now-record.created_at<CHECKIN_RETRY_TTL}

export function pruneCheckinRetries(now=Date.now(),storage:RetryStorage|null=localStore()):boolean{
 if(!storage)return false;try{const keys:string[]=[];for(let i=0;i<storage.length;i++){const name=storage.key(i);if(name?.startsWith(CHECKIN_RETRY_PREFIX))keys.push(name)}for(const name of keys){let raw:unknown;try{raw=JSON.parse(storage.getItem(name)||'null')}catch{storage.removeItem(name);continue}const record=metadata(raw);if(!record||name!==key(record.account_id,record.participation_id)||!validAt(record,now)){storage.removeItem(name);continue}const safe=JSON.stringify(record);if(safe!==JSON.stringify(raw))storage.setItem(name,safe);}return true}catch{return false}
}
export function readCheckinRetry(accountId:string,participationId:string,now=Date.now(),storage:RetryStorage|null=localStore()):{record:PendingCheckin|null;available:boolean;expired:boolean}{
 if(!storage||!uuid.test(accountId)||!uuid.test(participationId))return {record:null,available:false,expired:false};
 try{const name=key(accountId,participationId),value=storage.getItem(name);if(!value)return {record:null,available:true,expired:false};let parsed:unknown;try{parsed=JSON.parse(value)}catch{storage.removeItem(name);return {record:null,available:true,expired:false}}const record=metadata(parsed);
  if(!record||record.account_id!==accountId.toLowerCase()||record.participation_id!==participationId.toLowerCase()||!validAt(record,now)){storage.removeItem(name);return {record:null,available:true,expired:!!record&&now-record.created_at>=CHECKIN_RETRY_TTL};}
  const safe=JSON.stringify(record);if(safe!==value)storage.setItem(name,safe);return {record,available:true,expired:false};
 }catch{return {record:null,available:false,expired:false}}
}
export function saveCheckinRetry(value:PendingCheckin,storage:RetryStorage|null=localStore()):boolean{
 const record=metadata(value);if(!storage||!record)return false;try{storage.setItem(key(record.account_id,record.participation_id),JSON.stringify(record));return true}catch{return false}
}
export function clearCheckinRetry(accountId:string,participationId:string,operationId?:string,storage:RetryStorage|null=localStore()):boolean{
 if(!storage||!uuid.test(accountId)||!uuid.test(participationId))return false;try{const name=key(accountId,participationId);if(operationId){const raw=storage.getItem(name);if(raw){let value:unknown;try{value=JSON.parse(raw)}catch{storage.removeItem(name);return true}const record=metadata(value);if(record&&record.operation_id!==operationId.toLowerCase())return false;}}
 storage.removeItem(name);return true}catch{return false}
}
