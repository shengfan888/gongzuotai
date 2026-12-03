import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';

const origin=process.env.BACKEND_ACCEPTANCE_URL||'http://127.0.0.1:3101';
assert.equal(new URL(origin).hostname,'127.0.0.1');
assert.notEqual(new URL(origin).port,'3000','Do not run these new-backend writes against the user preview.');
const checks:Record<string,unknown>[]=[],cookies=new Map<string,string>();
async function request(role:string,path:string,body?:unknown,status=200){
 const response=await fetch(origin+'/api/'+path,{method:body===undefined?'GET':'POST',headers:{Origin:origin,'Content-Type':'application/json',Cookie:cookies.get(role)||'','Idempotency-Key':randomUUID()},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(30000)});
 const data=await response.json();assert.equal(response.status,status,JSON.stringify({path,status:response.status,error:data.error}));
 const cookie=response.headers.get('set-cookie');if(cookie)cookies.set(role,cookie.split(';')[0]);return {data:data.data,error:data.error,headers:response.headers};
}
const health=(await request('public','v1/health')).data;assert.equal(health.mode,'demo');
for(const [role,n]of [['client',2],['ops',1],['supplier',3]]as const)await request(role,'v1/auth/demo',{user_id:`10000000-0000-4000-8000-${String(n).padStart(12,'0')}`});
const payload={name:'后端隔离联调 · 联系方式',business_line:'corporate_event',scenario:'team_building',target_headcount:5,requirements:{city:'北京',goals:'合成资料验证，无真实客户或发送'},consent_service:true};
const missing=await request('client','v1/commands',{action:'project.create',payload},422);assert.equal(missing.error.code,'PROJECT_CONTACT_REQUIRED');
const phone='19910009002';const created=(await request('client','v1/commands',{action:'project.create',payload:{...payload,contact:{phone}}})).data;
assert.ok(created.id);assert.ok(!JSON.stringify(created).includes(phone));checks.push({check:'phone_required_and_private_write_receipt',passed:true});
const contact=await request('client',`v1/projects/${created.id}/contact`);assert.equal(contact.data.contact.phone,phone);assert.equal(contact.data.contact.verification_status,'unverified');assert.equal(contact.headers.get('cache-control'),'private, no-store');
await request('public',`v1/projects/${created.id}/contact`,undefined,401);await request('supplier',`v1/projects/${created.id}/contact`,undefined,404);checks.push({check:'restricted_no_store_contact_read',passed:true});
const workspace=(await request('client','v1/workspace?project_id='+created.id)).data;assert.ok(!JSON.stringify(workspace).includes(phone));checks.push({check:'workspace_contains_no_contact_number',passed:true});
const catalog=(await request('public','v1/resources/catalog?view=public')).data;assert.ok(Array.isArray(catalog.categories));assert.ok(Array.isArray(catalog.cities));assert.ok(Number.isInteger(catalog.total));
await request('public','v1/resources/catalog?view=management',undefined,401);
const management=(await request('supplier','v1/resources/catalog?view=management')).data;assert.equal(management.view,'management');checks.push({check:'public_and_management_catalog_routing',total:catalog.total,passed:true});
for(const audience of ['customer','supplier']){const portal=(await request('public','v1/portal/content?audience='+audience)).data;assert.equal(portal.audience,audience);assert.ok(Array.isArray(portal.items));assert.ok(portal.page)}
await request('public','v1/portal/content?audience=unknown',undefined,422);checks.push({check:'portal_audience_routing',passed:true});
const frozen=JSON.parse(await readFile(resolve('.data/preview-baseline-2026-12-02/manifest.json'),'utf8'));
const frontend=frozen.files.filter((item:{path:string})=>item.path.startsWith('src/components/')||item.path.startsWith('public/')||item.path.startsWith('src/app/')&&!item.path.startsWith('src/app/api/'));
for(const item of frontend){const hash=createHash('sha256').update(await readFile(item.path)).digest('hex');assert.equal(hash,item.sha256,'Deferred frontend changed: '+item.path)}
const baseline=await fetch('http://127.0.0.1:3000/api/v1/health');assert.equal(baseline.status,200);checks.push({check:'frozen_preview_stays_healthy_and_frontend_unchanged',port:3000,frontend_files_unchanged:frontend.length,frozen_runtime:resolve('.data/preview-baseline-2026-12-02/runtime'),passed:true});
const result={at:new Date().toISOString(),origin,checks,boundary:'Isolated test data; no worker, real notification, payment, or deployment. User preview stayed frozen.'};await mkdir('artifacts',{recursive:true});await writeFile('artifacts/backend-dec02.json',JSON.stringify(result,null,2));console.log(JSON.stringify(result,null,2));
