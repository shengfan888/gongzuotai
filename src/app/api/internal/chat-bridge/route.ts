import {NextRequest,NextResponse} from 'next/server';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {getDatabase} from '@/lib/db';
import {DomainError} from '@/lib/contracts';
import {handleChatGateway} from '@/lib/chat-bridge';
export const runtime='nodejs';
export const dynamic='force-dynamic';
export async function POST(request:NextRequest) {
  const trace=randomUUID();
  try{
    const reader=request.body?.getReader();const chunks:Uint8Array[]=[];let size=0;
    if(reader)while(true){const item=await reader.read();if(item.done)break;size+=item.value.byteLength;if(size>32768){await reader.cancel();throw new DomainError(413,'BODY_TOO_LARGE','请求过大。');}chunks.push(item.value);}
    const result=await handleChatGateway(await getDatabase(),Buffer.concat(chunks).toString('utf8'),{timestamp:request.headers.get('x-chat-timestamp')||'',nonce:request.headers.get('x-chat-nonce')||'',signature:request.headers.get('x-chat-signature')||''});
    return NextResponse.json({data:result,trace_id:trace},{headers:{'Cache-Control':'no-store'}});
  }catch(error){
    const status=error instanceof DomainError?error.status:error instanceof z.ZodError||error instanceof SyntaxError?422:500;
    const code=error instanceof DomainError?error.code:status===422?'INVALID_INPUT':'HOST_UNAVAILABLE';
    return NextResponse.json({error:{code},trace_id:trace},{status,headers:{'Cache-Control':'no-store'}});
  }
}
