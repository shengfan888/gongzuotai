import { z } from 'zod';
import {messageSchema,ensure,digest,type Connection,type Message} from './protocol.js';
const text=(x:unknown)=>typeof x==='string'?x:null;
const safeId=(x:unknown)=>{if(typeof x==='number')ensure(Number.isSafeInteger(x),'UNSAFE_PROVIDER_ID');ensure(typeof x==='string'||typeof x==='number','MISSING_PROVIDER_ID');return String(x);};
export function normalize(connection:Connection,value:unknown):Message {
  const raw=z.record(z.string(),z.any()).parse(value);
  if(connection.channel==='wecom.archive'){
    // This boundary accepts SDK-decrypted records from an authenticated collector, never ciphertext as plaintext.
    ensure(raw.msgid,'ARCHIVE_RECORD_INVALID');
    if(raw.action==='send'){ensure(raw.from&&Array.isArray(raw.tolist),'ARCHIVE_RECORD_INVALID');ensure(raw.from===connection.account_id||raw.tolist.includes(connection.account_id),'ARCHIVE_SEAT_NOT_PARTICIPATING',403);}
    const author=safeId(raw.from||'system'),group=typeof raw.roomid==='string'&&raw.roomid.length>0;
    const peers=[author,...(Array.isArray(raw.tolist)?raw.tolist.map(safeId):[])].sort();
    return messageSchema.parse({message_id:safeId(raw.msgid),author_id:author,author_kind:connection.employee_ids.includes(author)?'member':author==='system'?'system':'external',conversation_id:group?raw.roomid:'direct:'+digest(JSON.stringify(peers)),is_group:group,origin:raw.action==='send'?'human':'event',kind:raw.msgtype||raw.action||'unknown',text:raw.action==='send'&&raw.msgtype==='text'?text(raw.text?.content):null,occurred_at:new Date(z.number().int().parse(raw.msgtime)).toISOString(),collection_allowed:true,raw});
  }
  if(connection.channel==='wecom.kf'){
    ensure((raw.open_kfid||raw.event?.open_kfid)===connection.account_id,'ACCOUNT_MISMATCH',403);
    const peer=safeId(raw.external_userid||raw.event?.external_userid||'system');
    return messageSchema.parse({message_id:safeId(raw.msgid),author_id:raw.origin===5?safeId(raw.servicer_userid):peer,author_kind:raw.origin===3?'external':raw.origin===5?'member':'system',conversation_id:peer,is_group:false,origin:raw.origin===3?'human':raw.origin===5?'staff':raw.msgtype==='event'?'event':'bot',kind:raw.msgtype||'unknown',text:raw.msgtype==='text'?text(raw.text?.content):null,occurred_at:new Date(z.number().int().parse(raw.send_time)*1000).toISOString(),collection_allowed:true,raw});
  }
  ensure(connection.channel==='weixin.clawbot','STATE_CONNECTION_HAS_NO_CHAT_INBOX',403);
  const peer=safeId(raw.from_user_id||'system');
  // Public plugin support for a group-shaped field is not proof of actual group availability.
  ensure(!raw.group_id,'CLAWBOT_GROUP_UNVERIFIED');
  const parts=Array.isArray(raw.item_list)?raw.item_list:[];
  const onlyText=parts.length>0&&parts.every((p:any)=>p.type===1&&typeof p.text_item?.text==='string');
  return messageSchema.parse({message_id:safeId(raw.message_id??raw.client_id),author_id:peer,author_kind:raw.message_type===1?'external':'system',conversation_id:peer,is_group:false,origin:raw.message_type===1&&raw.message_state===2?'human':'bot',kind:onlyText?'text':'multimedia',text:onlyText?parts.map((p:any)=>p.text_item.text).join('\n'):null,occurred_at:new Date(z.number().int().parse(raw.create_time_ms)).toISOString(),context_token:typeof raw.context_token==='string'?raw.context_token:undefined,collection_allowed:true,raw});
}
