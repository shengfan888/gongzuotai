import { NextRequest,NextResponse } from 'next/server';
import { randomUUID,randomBytes,timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { getDatabase } from '@/lib/db';
import { sessionActor,demoLogin,createChallenge,verifyChallenge,hashToken,availableContexts,switchContext } from '@/lib/auth';
import { appMode,capabilities } from '@/lib/config';
import { DomainError,type Actor,invariant } from '@/lib/contracts';
import { executeCommand } from '@/lib/dispatch';
import { readProjects,publicTemplates } from '@/lib/project';
import { readResources } from '@/lib/resources';
import {readResourceCatalog} from '@/lib/resource-catalog';
import {readProjectContact} from '@/lib/project-contacts';
import {readProjectProgressShares,readSharedProjectProgress,readSharedProgressAsset} from '@/lib/project-progress-shares';
import {readSourcing} from '@/lib/sourcing';
import {readSupplierBusinessContact} from '@/lib/supplier-registration';
import {readFinanceLedger} from '@/lib/finance-ledger';
import { readParticipation } from '@/lib/participation';
import { readCommerce,releaseAssetAccess,handlePaymentGatewayWebhook } from '@/lib/commerce';
import { readReports,reportAccess } from '@/lib/reports';
import { readContent,readSharedPublication,recordReferralVisit,attributeReferral } from '@/lib/content';
import { readServiceCases } from '@/lib/service-cases';
import { readCms,readPortalContent } from '@/lib/cms';
import { readEffectiveConfiguration } from '@/lib/cms-configuration';
import { readOperations } from '@/lib/operations';
import { readReadiness } from '@/lib/operations-readiness';
import { readActivityDelivery } from '@/lib/activity-delivery';
import { readOrganizations } from '@/lib/organizations';
import { readProjectMemberships } from '@/lib/project-members';
import { uploadAsset } from '@/lib/uploads';
import { createUploadIntent,readUploadIntent,completeUploadIntent } from '@/lib/upload-protocol';
import { assetAccess,projectAccess } from '@/lib/access';
import { expertAssetAccess } from '@/lib/expert-completion';
import { getFile } from '@/lib/storage';
import { workerToken,runPendingJobs } from '@/lib/worker';
import { handleNotificationReceipt,readNotifications } from '@/lib/notifications';
import {checkRoute,readRouteChecks} from '@/lib/routes';
import {createListContext,parseListRequest} from '@/lib/paging';
import {readList,readAuxiliaryLists} from '@/lib/lists';
import {assetScanCapability} from '@/lib/asset-scanning';
import {callbackConfig} from '@/lib/wecom/config';
import {decryptCallback,receiveCallback} from '@/lib/wecom/callback';
import {readWecom,probeWecom,readBinding,startBinding,completeBinding,revokeBinding} from '@/lib/wecom/service';
import {readChatBindings,chatBindingCommand,linkChatState,readChatStates,readChatOperations,controlChatOperation,chatSyncCommand,readChatAgentStatus} from '@/lib/chat-bridge';
export const runtime='nodejs';
export const dynamic='force-dynamic';
const cookie='shengfan_session';
function response(data:unknown,requestId:string,status=200){return NextResponse.json({data,meta:{request_id:requestId}},{status,headers:{'Cache-Control':'no-store'}});}
function requireUser(actor:Actor|null):asserts actor is Actor{if(!actor)throw new DomainError(401,'UNAUTHENTICATED','请先登录后继续。');}
function sameOrigin(req:NextRequest){const origin=req.headers.get('origin');if(!origin||new URL(origin).host!==req.headers.get('host'))throw new DomainError(403,'ORIGIN_DENIED','请求来源无法验证，请从本站页面操作。');}
async function boundedBody(req:NextRequest,maximum:number){const reader=req.body?.getReader();if(!reader)return Buffer.alloc(0);const chunks:Uint8Array[]=[];let length=0;while(true){const part=await reader.read();if(part.done)break;length+=part.value.byteLength;if(length>maximum){await reader.cancel();throw new DomainError(413,'REQUEST_TOO_LARGE','请求内容过大，请分批保存。');}chunks.push(part.value);}return Buffer.concat(chunks);}
async function json(req:NextRequest){const text=(await boundedBody(req,1048576)).toString('utf8');try{return JSON.parse(text);}catch{throw new DomainError(400,'INVALID_JSON','请求格式无效。');}}
async function uploadForm(req:NextRequest){return new Response(await boundedBody(req,22*1024*1024),{headers:{'Content-Type':req.headers.get('content-type')||''}}).formData();}

async function route(req:NextRequest,{params}:{params:Promise<{path:string[]}>},requestId:string){
  try{
    const parts=(await params).path;const path=parts.join('/');
    if(path==='integrations/wecom/events'){
      const config=callbackConfig();const q=req.nextUrl.searchParams;
      const query={signature:q.get('msg_signature')||'',timestamp:q.get('timestamp')||'',nonce:q.get('nonce')||''};
      if(req.method==='GET')return new NextResponse(decryptCallback(q.get('echostr')||'',query,config),{headers:{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'}});
      if(req.method==='POST'){const raw=(await boundedBody(req,256*1024)).toString('utf8');await receiveCallback(await getDatabase(),raw,query,config);return new NextResponse('',{headers:{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'}});}
    }
    const db=await getDatabase();
    if(path==='integrations/notifications'&&req.method==='POST'){const raw=(await boundedBody(req,16384)).toString('utf8');return response(await db.transaction(tx=>handleNotificationReceipt(tx,raw,{timestamp:req.headers.get('x-sf-timestamp'),signature:req.headers.get('x-sf-signature')})),requestId);}
    if(path==='integrations/payment-gateway'&&req.method==='POST'){const raw=(await boundedBody(req,16384)).toString('utf8');return response(await db.transaction(tx=>handlePaymentGatewayWebhook(tx,raw,{timestamp:req.headers.get('x-sf-timestamp'),signature:req.headers.get('x-sf-signature')})),requestId);}
    if(path==='internal/worker'&&req.method==='POST'){
      const got=req.headers.get('authorization')?.replace(/^Bearer /,'')||'';const expected=workerToken();
      if(got.length!==expected.length||!timingSafeEqual(Buffer.from(got),Buffer.from(expected)))throw new DomainError(403,'FORBIDDEN','任务调用未获授权。');
      return response(await runPendingJobs(db),requestId);
    }
    const actor=await sessionActor(db,req.cookies.get(cookie)?.value);
    if(req.method==='GET'){
      if(path==='v1/finance-ledger'){requireUser(actor);invariant(actor.role==='ops'||(actor.role==='finance'&&actor.permissions.includes('project.finance')),'当前身份没有统一流水台账权限。','FORBIDDEN',403);const selected=req.nextUrl.searchParams.get('project_id')||undefined;if(selected)z.string().uuid().parse(selected);const context=createListContext(db,actor);return response({...await readFinanceLedger(context.db,actor,selected),_pagination:context.pages},requestId);}
      if(path==='v1/sourcing'){requireUser(actor);return response(await readSourcing(db,actor,req.nextUrl.searchParams.get('project_id')||undefined,{offset:Number(req.nextUrl.searchParams.get('offset')||0),demand_id:req.nextUrl.searchParams.get('demand_id')||undefined,recipient_offset:Number(req.nextUrl.searchParams.get('recipient_offset')||0)}),requestId);}
      if(parts[0]==='v1'&&parts[1]==='suppliers'&&parts[3]==='contact'&&parts.length===4){requireUser(actor);const res=response(await readSupplierBusinessContact(db,actor,parts[2]),requestId);res.headers.set('Cache-Control','private, no-store');return res;}
      if(parts[0]==='v1'&&parts[1]==='progress'&&parts.length===3){const res=response(await readSharedProjectProgress(db,parts[2]),requestId);res.headers.set('Cache-Control','private, no-store');res.headers.set('Referrer-Policy','no-referrer');res.headers.set('X-Robots-Tag','noindex, nofollow, noarchive');return res;}
      if(parts[0]==='v1'&&parts[1]==='projects'&&parts[3]==='progress-shares'&&parts.length===4){requireUser(actor);z.string().uuid().parse(parts[2]);const res=response(await readProjectProgressShares(db,actor,parts[2],Number(req.nextUrl.searchParams.get('offset')||0)),requestId);res.headers.set('Cache-Control','private, no-store');return res;}
      if(path==='v1/resources/catalog')return response(await readResourceCatalog(db,actor,parseListRequest(req.nextUrl.searchParams).filters||{}),requestId);
      if(path==='v1/portal/content'){
        const audience=z.enum(['customer','supplier']).parse(req.nextUrl.searchParams.get('audience')||'customer');
        const {limit,cursor,filters={}}=parseListRequest(req.nextUrl.searchParams);
        if(req.nextUrl.searchParams.has('content_type'))filters.content_type=req.nextUrl.searchParams.get('content_type')!;
        return response(await readPortalContent(db,audience,{limit,cursor,filters}),requestId);
      }
      if(parts[0]==='v1'&&parts[1]==='projects'&&parts[3]==='contact'&&parts.length===4){
        requireUser(actor);z.string().uuid().parse(parts[2]);
        const res=response(await db.transaction(tx=>readProjectContact(tx,actor,parts[2])),requestId);
        res.headers.set('Cache-Control','private, no-store');return res;
      }
      if(path==='v1/chat-bindings'){requireUser(actor);return response(await readChatBindings(db,actor),requestId);}
      if(path==='v1/chat-agent-status'){requireUser(actor);return response(await readChatAgentStatus(db,actor),requestId);}
      if(path==='v1/chat-operations'){requireUser(actor);return response(await readChatOperations(db,actor),requestId);}
      if(path==='v1/chat-states'){requireUser(actor);return response(await readChatStates(db,actor,req.nextUrl.searchParams.get('project_id')||''),requestId);}
      if(path==='v1/wecom'){requireUser(actor);return response(await readWecom(db,actor),requestId);}
      if(path==='v1/wecom/binding'){requireUser(actor);return response(await readBinding(db,actor),requestId);}
      if(parts[0]==='v1'&&parts[1]==='lists'&&parts.length===3)return response(await readList(db,actor,parts[2],parseListRequest(req.nextUrl.searchParams)),requestId);
      if(path==='v1/routes'){requireUser(actor);return response(await readRouteChecks(db,actor,z.string().uuid().parse(req.nextUrl.searchParams.get('plan_id'))),requestId);}
      if(path==='v1/notifications'){requireUser(actor);return response(await readNotifications(db,actor,req.nextUrl.searchParams.get('cursor')||undefined),requestId);}
      if(parts[0]==='v1'&&parts[1]==='upload-intents'&&parts.length===3){requireUser(actor);return response(await readUploadIntent(db,actor,parts[2]),requestId);}
      if(path==='v1/health')return response({status:'ok',mode:appMode(),database:'connected',capabilities:capabilities(),asset_scanner:await assetScanCapability()},requestId);
      if(path==='v1/session')return response({user:actor,mode:appMode(),contexts:actor?await availableContexts(db,actor):[],personas:appMode()==='demo'?(await db.query("SELECT id,name,role FROM users WHERE is_demo=true AND status='active' AND id::text LIKE '10000000-0000-4000-8000-%' ORDER BY id LIMIT 12")).rows:[]},requestId);
      if(path==='v1/workspace'){
        const selected=req.nextUrl.searchParams.get('project_id')||undefined;if(selected)z.string().uuid().parse(selected);
        const configuration=await readEffectiveConfiguration(db,{includePrivate:actor?.role==='ops'});const templates=[...configuration.templates,...publicTemplates.filter(t=>!configuration.templates.some(v=>v.id===t.id))];const base={user:actor,mode:appMode(),capabilities:capabilities(),templates,configuration};
        const listContext=createListContext(db,actor),listDb=listContext.db;
        if(!actor)return response({...base,projects:[],...(await readResources(listDb,null)),...(await readContent(listDb,null)),...(await readCms(listDb,null)),_pagination:listContext.pages},requestId);
        const projects=await readProjects(listDb,actor,selected);const projectId=selected||projects.projects[0]?.id;
        const domainResults=await Promise.all([readResources(listDb,actor),readFinanceLedger(listDb,actor,selected),readParticipation(listDb,actor,projectId),readCommerce(listDb,actor,projectId),readReports(listDb,actor,projectId),readContent(listDb,actor,projectId),readServiceCases(listDb,actor,projectId),readCms(listDb,actor),readOperations(listDb,actor),readActivityDelivery(listDb,actor,projectId),readOrganizations(listDb,actor),readProjectMemberships(listDb,actor,projectId),readReadiness(listDb,actor,projectId)]);
        return response(Object.assign({...base,...projects,...await readAuxiliaryLists(listDb,actor)},...domainResults,{templates,_pagination:listContext.pages}),requestId);
      }
      if(parts[0]==='v1'&&parts[1]==='share'&&parts.length===3)return response(await readSharedPublication(db,parts[2]),requestId);
      if(parts[0]==='v1'&&parts[1]==='assets'&&parts.length===3){z.string().uuid().parse(parts[2]);const releaseId=req.nextUrl.searchParams.get('release_id');const expertId=req.nextUrl.searchParams.get('expert_order_id');const asset=expertId?await expertAssetAccess(db,actor,z.string().uuid().parse(expertId),parts[2]):releaseId?await releaseAssetAccess(db,actor,z.string().uuid().parse(releaseId),parts[2]):await assetAccess(db,actor,parts[2]);const variant=req.nextUrl.searchParams.get('variant');if(variant==='original'){requireUser(actor);invariant(asset.owner_id===actor.id||(actor.role==='ops'&&!['finance','identity','health','visa','insurance'].includes(asset.purpose)),'原件仅向上传者或获授权审核人员开放。','FORBIDDEN',403);invariant(asset.original_storage_key,'此历史文件没有单独保存的原件。','NOT_FOUND',404);const bytes=await getFile(asset.original_storage_key);return new NextResponse(new Uint8Array(bytes),{headers:{'Content-Type':asset.original_mime_type||'application/octet-stream','Cache-Control':'private, no-store','Content-Disposition':`attachment; filename*=UTF-8''${encodeURIComponent(asset.original_name)}`,'Content-Security-Policy':"sandbox; default-src 'none'"}});}const bytes=await getFile(variant==='thumbnail'&&asset.thumbnail_storage_key?asset.thumbnail_storage_key:asset.storage_key);return new NextResponse(new Uint8Array(bytes),{headers:{'Content-Type':asset.mime_type,'Cache-Control':'private, no-store','Content-Disposition':`${asset.mime_type.startsWith('image/')?'inline':'attachment'}; filename*=UTF-8''${encodeURIComponent(asset.original_name)}`,'Content-Security-Policy':"sandbox; default-src 'none'"}});}
      if(parts[0]==='v1'&&parts[1]==='report-exports'&&parts.length===3){requireUser(actor);z.string().uuid().parse(parts[2]);const ex=(await db.query('SELECT * FROM report_exports WHERE id=$1 AND requested_by=$2',[parts[2],actor.id])).rows[0];invariant(ex,'导出文件不存在或不可访问。','NOT_FOUND',404);await reportAccess(db,actor,ex.report_id);if(ex.status!=='ready')return response({id:ex.id,status:ex.status,error:ex.error},requestId,ex.status==='failed'?422:202);const bytes=await getFile(ex.storage_key);return new NextResponse(new Uint8Array(bytes),{headers:{'Content-Type':ex.format==='pdf'?'application/pdf':'text/html; charset=utf-8','Content-Disposition':`attachment; filename="shengfan-report.${ex.format}"`,'Cache-Control':'private, no-store','Content-Security-Policy':"sandbox; default-src 'none'; style-src 'unsafe-inline'"}});}
    }
    if(req.method==='POST'){
      sameOrigin(req);
      if(parts[0]==='v1'&&parts[1]==='progress'&&(parts.length===3||(parts[3]==='assets'&&parts.length===5))){
        const input=z.object({access_code:z.string().max(40).optional()}).strict().parse(await json(req));
        const headers={'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer','X-Robots-Tag':'noindex, nofollow, noarchive'};
        if(parts.length===5){const asset=await readSharedProgressAsset(db,parts[2],parts[4],input.access_code);const bytes=await getFile(asset.storage_key);return new NextResponse(new Uint8Array(bytes),{headers:{...headers,'Content-Type':asset.mime_type,'Content-Disposition':`attachment; filename*=UTF-8''${encodeURIComponent(asset.original_name)}`,'Content-Security-Policy':"sandbox; default-src 'none'"}});}
        const res=response(await readSharedProjectProgress(db,parts[2],input.access_code),requestId);for(const [name,value]of Object.entries(headers))res.headers.set(name,value);return res;
      }
      if(path==='v1/referrals/visit'){
        const input=z.object({referral_id:z.string().min(20).max(100)}).strict().parse(await json(req));const existing=req.cookies.get('shengfan_visitor')?.value;const visitor=existing&&/^[a-zA-Z0-9_-]{32,100}$/.test(existing)?existing:randomBytes(32).toString('base64url');
        const result=await recordReferralVisit(db,input.referral_id,visitor,actor);const res=response(result,requestId);const options={httpOnly:true,sameSite:'lax' as const,secure:req.nextUrl.protocol==='https:',path:'/',maxAge:30*86400};res.cookies.set('shengfan_visitor',visitor,options);if(!req.cookies.get('shengfan_referral'))res.cookies.set('shengfan_referral',input.referral_id,options);return res;
      }
      if(path==='v1/auth/demo'||path==='v1/auth/phone/verify'){
        const result=path.endsWith('/demo')?await demoLogin(db,await json(req)):await verifyChallenge(db,await json(req),actor);const referral=req.cookies.get('shengfan_referral')?.value,visitor=req.cookies.get('shengfan_visitor')?.value;if(path.endsWith('/verify')&&referral&&visitor)await attributeReferral(db,referral,visitor,result.user,('isNewAccount' in result)&&result.isNewAccount===true);const res=response({user:result.user},requestId);res.cookies.set(cookie,result.token,{httpOnly:true,sameSite:'strict',secure:req.nextUrl.protocol==='https:',path:'/',maxAge:8*3600});return res;
      }
      if(path==='v1/auth/phone/challenges')return response(await createChallenge(db,await json(req),actor),requestId);
      if(path==='v1/auth/logout'){const token=req.cookies.get(cookie)?.value;if(token)await db.query('DELETE FROM sessions WHERE token_hash=$1',[hashToken(token)]);const res=response({logged_out:true},requestId);res.cookies.delete(cookie);return res;}
      requireUser(actor);
      if(path==='v1/chat-operations/control')return response(await controlChatOperation(db,actor,await json(req)),requestId);
      if(['v1/chat-bindings/start','v1/chat-bindings/confirm','v1/chat-bindings/revoke','v1/chat-bindings/cancel'].includes(path))return response(await chatBindingCommand(db,actor,parts[2],await json(req)),requestId);
      if(path==='v1/chat-states/link')return response(await linkChatState(db,actor,await json(req)),requestId);
      if(path==='v1/chat-states/configure')return response(await chatSyncCommand(db,actor,await json(req)),requestId);
      if(path==='v1/wecom/probe')return response(await probeWecom(db,actor,await json(req)),requestId);
      if(path==='v1/wecom/binding/start')return response(await startBinding(db,actor),requestId);
      if(path==='v1/wecom/binding/complete')return response(await completeBinding(db,actor,await json(req)),requestId);
      if(path==='v1/wecom/binding/revoke')return response(await revokeBinding(db,actor),requestId);
      if(path==='v1/routes/check')return response(await checkRoute(db,actor,await json(req)),requestId);
      if(path==='v1/upload-intents')return response(await createUploadIntent(db,actor,await json(req),req.headers.get('idempotency-key')||''),requestId,201);
      if(parts[0]==='v1'&&parts[1]==='upload-intents'&&parts[3]==='complete'&&parts.length===4)return response(await completeUploadIntent(db,actor,parts[2]),requestId);
      if(path==='v1/auth/context')return response({user:await switchContext(db,actor,req.cookies.get(cookie)!.value,await json(req))},requestId);
      if(path==='v1/commands')return response(await executeCommand(db,actor,await json(req),req.headers.get('idempotency-key')||''),requestId);
      if(path==='v1/uploads'){if(Number(req.headers.get('content-length'))>22*1024*1024)throw new DomainError(413,'REQUEST_TOO_LARGE','上传文件过大。');return response(await uploadAsset(db,actor,await uploadForm(req)),requestId,201);}
    }
    throw new DomainError(404,'NOT_FOUND','接口不存在。');
  }catch(error){
    let status=500,code='INTERNAL_ERROR',message='处理暂未完成，请稍后重试。',field_errors:Record<string,string>|undefined;
    if(error instanceof DomainError){status=error.status;code=error.code;message=error.message;field_errors=error.fields;}
    else if(error instanceof z.ZodError){status=422;code='VALIDATION_ERROR';message='请检查填写内容。';field_errors=Object.fromEntries(error.issues.map(i=>[i.path.join('.'),i.message]));}
    else if((error as any)?.code==='23505'){status=409;code='DUPLICATE_RECORD';message='记录已存在，请刷新后继续。';}
    else if(['23503','23514'].includes((error as any)?.code)){status=422;code='CONSTRAINT_VIOLATION';message='资料关联或状态不满足条件，请核对后重试。';}
    else console.error('request failed',{requestId,name:(error as Error)?.name,code:(error as any)?.code});
    return NextResponse.json({error:{code,message,field_errors},request_id:requestId},{status,headers:{'Cache-Control':'no-store'}});
  }
}
async function observedRoute(req:NextRequest,ctx:{params:Promise<{path:string[]}>}){
  const requestId=randomUUID(),started=Date.now();const res=await route(req,ctx,requestId);res.headers.set('X-Request-Id',requestId);
  const path=req.nextUrl.pathname,category=path.includes('/integrations/payment-gateway')?'payment_callback':path.includes('/auth/')?'authentication':path.includes('upload')?'upload':path.includes('report')?'report':path.includes('/internal/')?'worker':path.includes('/commands')?'command':'read';
  console.info(JSON.stringify({event:'request',request_id:requestId,category,method:req.method,status:res.status,duration_ms:Date.now()-started}));
  if(res.status>=400){let code='HTTP_ERROR';try{code=(await res.clone().json()).error?.code||code;}catch{}try{const db=await getDatabase();await db.query('INSERT INTO operational_events(id,request_id,category,code,http_status) VALUES($1,$2,$3,$4,$5)',[randomUUID(),requestId,category,code,res.status]);}catch{console.error(JSON.stringify({event:'observability_unavailable',request_id:requestId}));}}
  return res;
}
export const GET=observedRoute;export const POST=observedRoute;
