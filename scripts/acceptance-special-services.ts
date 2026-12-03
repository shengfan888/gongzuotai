import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir,writeFile } from 'node:fs/promises';
import sharp from 'sharp';

const base=process.env.ACCEPTANCE_URL||'http://127.0.0.1:3000';
if(!['127.0.0.1','localhost'].includes(new URL(base).hostname))throw new Error('Only isolated local demonstration is allowed.');
const cookies=new Map<string,string>();let operations=0;
async function request(role:string,path:string,payload?:unknown){
 const res=await fetch(base+'/api/v1/'+path,{method:payload===undefined?'GET':'POST',headers:{Origin:base,'Content-Type':'application/json',Cookie:cookies.get(role)||'','Idempotency-Key':randomUUID()},...(payload===undefined?{}:{body:JSON.stringify(payload)})});
 const cookie=res.headers.get('set-cookie');if(cookie)cookies.set(role,cookie.split(';')[0]);const data=await res.json();if(!res.ok)throw new Error(res.status+':'+JSON.stringify(data.error));return data.data;
}
async function command(role:string,action:string,payload:Record<string,unknown>){operations++;return request(role,'commands',{action,payload});}
async function imageEvidence(projectId:string){
 const png=await sharp({create:{width:300,height:180,channels:3,background:'#e8e4dc'}}).png().toBuffer();
 const form=new FormData();form.set('file',new File([new Uint8Array(png)],'synthetic-handover.png',{type:'image/png'}));form.set('project_id',projectId);form.set('purpose','delivery');form.set('visibility','private');form.set('rights_confirmed','true');
 const res=await fetch(base+'/api/v1/uploads',{method:'POST',headers:{Origin:base,Cookie:cookies.get('ops')!},body:form});const body=await res.json();assert.ok(res.ok,JSON.stringify(body));const id=body.data.id;
 const deadline=Date.now()+240000;
 while(Date.now()<deadline){const scan=await request('ops','commands',{action:'asset.scan.status',payload:{id}});if(['not_configured','clean'].includes(scan.malware_scan_status))return id;if(['infected','failed','disabled'].includes(scan.malware_scan_status))throw new Error(scan.notice);await new Promise(resolve=>setTimeout(resolve,2000));}
 throw new Error('上传已保存，扫描仍未完成；请检查后台任务后继续验收。');
}
assert.equal((await request('public','health')).mode,'demo');
for(const [role,n] of [['ops',1],['client',2],['supplier',3],['outsider',7]] as const)await request(role,'auth/demo',{user_id:`10000000-0000-4000-8000-${String(n).padStart(12,'0')}`});
const family=await command('client','project.create',{contact:{phone:'19910009002'},name:'验收演练 · 家庭登记与旅拍',business_line:'private_travel',scenario:'family',target_headcount:3,requirements:{city:'北京',goals:'合成家庭与旅拍交付演练'},consent_service:true});
const adult=await command('client','participation.register',{project_id:family.id,name:'合成监护人'});
const child=await command('client','participation.register',{project_id:family.id,name:'合成同行儿童',age_band:'child',relationship:'child',guardian_consent:true});
assert.notEqual(adult.person_id,child.person_id);assert.equal(child.account_user_id,null);
let shooting=await command('ops','service_case.create',{project_id:family.id,type:'shooting',title:'演练旅拍交付',scope:'仅检查合成样片与交付，不提供真实拍摄。',provider:'合成拍摄团队',details:{hours:2,photo_count:10,delivery_days:3,revision_rounds:1,rights_scope:'仅内部演练，不对外公开'}});
shooting=await command('ops','service_case.update',{id:shooting.id,expected_revision:shooting.revision,status:'in_progress',note:'演练排班已明确，检查样片交付。'});
const familyAsset=await imageEvidence(family.id);let state=await request('ops','workspace?project_id='+family.id);
for(const step of state.serviceCheckpoints.filter((s:any)=>s.case_id===shooting.id)){
 if(!step.required){await command('client','service_case.checkpoint.review',{id:step.id,expected_revision:step.revision,decision:'waive',note:'本演练未提出样片修改要求'});continue;}
 await command('ops','service_case.checkpoint.deliver',{id:step.id,expected_revision:step.revision,...(step.evidence_required?{evidence_id:familyAsset}:{}),note:'演练已提交对应交付记录'});
 await command('client','service_case.checkpoint.review',{id:step.id,expected_revision:step.revision+1,decision:'accept',note:'客户已核对本次合成交付记录'});
}
shooting=await command('ops','service_case.update',{id:shooting.id,expected_revision:shooting.revision,status:'delivered',note:'合成样片与成品已经分别核对'});
await command('client','service_case.complete',{id:shooting.id,expected_revision:shooting.revision,evidence_id:familyAsset,result_status:'confirmed',note:'已完成约定交付的演练验收'});
const familyFile=await fetch(base+'/api/v1/assets/'+familyAsset,{headers:{Cookie:cookies.get('client')!}});assert.equal(familyFile.status,200);
const vip=await command('client','project.create',{contact:{phone:'19910009002'},name:'验收演练 · 私密接待改期',business_line:'vip_reception',scenario:'business',target_headcount:2,requirements:{city:'北京',goals:'接待授权与到达时间变化演练'},consent_service:true});
await assert.rejects(request('outsider','workspace?project_id='+vip.id),/404/);
await command('ops','project.member.add',{project_id:vip.id,user_id:'10000000-0000-4000-8000-000000000003',role:'supplier'});
let arrival=await command('ops','service_case.create',{project_id:vip.id,type:'airport',title:'演练接站安排',scope:'仅在授权团队内核对到达与接站变更。',provider:'演练礼宾联系人',details:{station:'演练站点',arrival_reference:'DEMO-ARRIVAL',arrival_at:'2099-12-12T10:00:00+08:00',meeting_point:'演练会合位置',delay_plan:'延误后重新确认车辆与接站时间'}});
assert.equal((await request('supplier','workspace?project_id='+vip.id)).serviceCases.length,0);
await command('ops','service_case.authorize',{id:arrival.id,expected_revision:arrival.revision,user_id:'10000000-0000-4000-8000-000000000002',allowed:true,reason:'明确授权客户核对接站安排与改期'});
arrival=await command('ops','service_case.update',{id:arrival.id,expected_revision:arrival.revision+1,status:'in_progress',note:'接待安排进入双方核对阶段'});
state=await request('ops','workspace?project_id='+vip.id);let step=state.serviceCheckpoints.find((s:any)=>s.case_id===arrival.id&&s.step_key==='arrival');
await command('ops','service_case.checkpoint.deliver',{id:step.id,expected_revision:step.revision,note:'已核对演练车次及预计到达时间'});
await command('client','service_case.checkpoint.review',{id:step.id,expected_revision:step.revision+1,decision:'accept',note:'确认演练到达时间及会合位置'});
await command('ops','service_case.reconfirm',{id:arrival.id,expected_revision:arrival.revision,affected_steps:['arrival','dispatch'],reason:'演练：到达时间变化，需要重新确认接送。'});
state=await request('client','workspace?project_id='+vip.id);step=state.serviceCheckpoints.find((s:any)=>s.id===step.id);assert.equal(step.status,'open');assert.ok(state.serviceCaseVersions.length>=3);
const evidence={at:new Date().toISOString(),mode:'demo',operations,family_project:family.id,vip_project:vip.id,checks:['家庭本人/儿童独立参与记录及监护关系','旅拍说明、样片、成品分别提交与客户确认','私密交付仅授权客户可下载','VIP默认隔离非受派运营','项目供应商成员不自动获得受限接站资料','到达改期重开相关确认且保留历史'],limits:['合成材料，无真实儿童或旅客资料','未进行真实拍摄、接送或供应商预订']};
await mkdir('artifacts',{recursive:true});await writeFile('artifacts/http-special-services.json',JSON.stringify(evidence,null,2));console.log(JSON.stringify(evidence,null,2));
