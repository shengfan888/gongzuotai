import assert from 'node:assert/strict';
import {after,before,test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {createDatabase} from '../src/lib/db';
import {seedDemo} from '../src/lib/seed';
import {seedResources} from '../src/lib/resources';
import {seedParticipation} from '../src/lib/participation';
import {seedReportTemplates} from '../src/lib/reports';
import {handleContent,readContent,readSharedPublication,recordReferralVisit,attributeReferral} from '../src/lib/content';
import {changeDraft,copyDay,initialHistory,reflowTimeline,redoDraft,replaceResource,undoDraft,compareDrafts} from '../src/lib/planner-state';
import type {Actor,Database,Payload} from '../src/lib/contracts';

let db:Database,ops:Actor,client:Actor,participant:Actor;
const project='30000000-0000-4000-8000-000000000001';
before(async()=>{db=await createDatabase({memory:true});await seedDemo(db);await db.transaction(async tx=>{await seedResources(tx);await seedParticipation(tx);await seedReportTemplates(tx)});const actors=(await db.query('SELECT id,name,role,org_id,permissions,is_demo FROM users')).rows as Actor[];ops=actors.find(a=>a.role==='ops')!;client=actors.find(a=>a.role==='client')!;participant=actors.find(a=>a.role==='participant')!});
after(async()=>db?.close());
const run=(actor:Actor,action:string,payload:Payload)=>db.transaction(tx=>handleContent(action,payload,{db:tx,actor,now:new Date().toISOString()}));

test('a day copy is independent, replacement preserves discussion identity, undo/redo and semantic comparison include assumptions',()=>{
 const original={title:'原方案',items:[{id:'stable',name:'原资源',resource_id:'before',day:1,start_time:'09:00',duration_minutes:60,quantity:'2',unit:'场',unit_price_minor:100,pricing_rule:{method:'per_person',billable_headcount:2},notes:'保留说明',track:'A',locked:false,confirmed:true}]};
 const replaced=replaceResource(original.items[0],{id:'after',name:'新资源'},{id:'sku',unit:'person'});assert.equal(replaced.id,'stable');assert.equal(replaced.start_time,'09:00');assert.equal(replaced.unit_price_minor,null);assert.equal(replaced.pricing_rule,undefined);assert.equal(replaced.confirmed,false);
 const copy=copyDay(original.items,1,2,()=>randomUUID());assert.notEqual(copy[1].id,copy[0].id);copy[1].pricing_rule.billable_headcount=5;assert.equal(copy[0].pricing_rule.billable_headcount,2);
 const state=changeDraft(initialHistory(original),{title:'新名称',items:[replaced]});assert.deepEqual(undoDraft(state).present,original);assert.deepEqual(redoDraft(undoDraft(state)).present,state.present);assert.equal(compareDrafts(original,state.present).titleChanged,true);assert.ok(compareDrafts(original,state.present).rows[0].fields.some(f=>f.key==='pricing_rule'));assert.equal(changeDraft(undoDraft(state),{...original,title:'另一方向'}).future.length,0);
 const reordered=reflowTimeline([{id:'second',day:1,track:'A',name:'后移到首位',start_time:'09:30',duration_minutes:30},{id:'first',day:1,track:'A',name:'原首位',start_time:'09:00',duration_minutes:30},{id:'parallel',day:1,track:'B',name:'并行组',start_time:'10:00',duration_minutes:30}]);assert.deepEqual(reordered.map(i=>i.start_time),['09:00','09:30','10:00']);assert.throws(()=>reflowTimeline([{...original.items[0],duration_minutes:60},{...original.items[0],id:'anchor',start_time:'09:30',locked:true}]),/锁定安排/);
});

test('collections persist without exposing withdrawn content, profile revisions and moderated reports are enforced',async()=>{
 await run(client,'collection.save',{kind:'template',id:'beijing-team',active:true});await run(client,'collection.save',{kind:'template',id:'beijing-team',active:true});assert.equal(((await readContent(db,client)).savedItems as any[]).filter(r=>r.kind==='template').length,1);
 const profile=await run(client,'profile.save',{name:'新的昵称',city:'杭州',preferences:'轻松节奏',expected_revision:0});assert.equal(profile.revision,1);await assert.rejects(run(client,'profile.save',{name:'过期保存',expected_revision:0}),/已被更新/);assert.equal((await readContent(db,null)).accountProfile,null);
 const report=randomUUID();await db.query(`INSERT INTO reports(id,project_id,created_by,audience,title,report_type,tier,template_id,template_version,source_snapshot_at,source_bundle,sections,status,job_state) VALUES($1,$2,$3,'public','公开记录','publicity','free','standard',1,now(),'{}',$4,'approved','draft_ready')`,[report,project,ops.id,JSON.stringify([{heading:'已核准记录',body:'本记录用于隔离演示。'}])]);
 const publication=await run(ops,'publication.create',{report_id:report,title:'需单独审核的案例',summary:'公开摘要',authorization_note:'演示文字与公开范围已核对。',public_details:{region:'北京',audience:'团队交流',themes:['自然体验'],days:1,headcount:30,budget_basis:'per_person',budget_reference_minor:20000,price_note:'仅演示估算，不含交通；具体资源待确认。',verified_on:'2026-01-01'}});
 await assert.rejects(run(ops,'publication.publish',{id:publication.id,expected_revision:1}),/公开审核/);
 await run(ops,'publication.review',{id:publication.id,expected_revision:1,decision:'approved',note:'已核对独立案例的事实、摘要与授权范围。'});await run(ops,'publication.publish',{id:publication.id,expected_revision:2});
 assert.equal((await readSharedPublication(db,publication.token)).public_details.budget_basis,'per_person');
 await run(client,'publication.favorite',{id:publication.id,active:true});await run(client,'publication.reaction',{id:publication.id,active:true});await run(client,'publication.reaction',{id:publication.id,active:false});assert.equal(((await readContent(db,client)).favorites as any[]).some(r=>r.kind==='like'),false);
 const discussion=await run(client,'discussion.create',{scope:'public',publication_id:publication.id,title:'一个具体问题',body:'请问是否支持相同安排？'});await run(ops,'discussion.moderate',{id:discussion.message_id,state:'visible',reason:'与服务相关且没有受限信息。'});
 const own:any=await readContent(db,client);assert.equal(own.discussionMessages.find((m:any)=>m.id===discussion.message_id).can_withdraw,true);
 const complaint=await run(participant,'content.report',{target_type:'message',target_id:discussion.message_id,reason:'这项内容有误，请核对事实来源。'});await assert.rejects(run(client,'content.report.resolve',{id:complaint.id,expected_revision:1,decision:'hide_message',resolution:'不应由普通用户处理他人的举报。'}),/没有这项操作权限/);
 await run(ops,'content.report.resolve',{id:complaint.id,expected_revision:1,decision:'hide_message',resolution:'经核对内容尚不能证实，隐藏并通知作者修改。'});assert.equal(((await readContent(db,null)).discussionMessages as any[]).length,0);await run(client,'discussion.withdraw',{id:discussion.message_id});assert.equal(((await readContent(db,ops)).discussionMessages as any[]).some(r=>r.id===discussion.message_id),false);
 const link=await run(client,'referral.create',{publication_id:publication.id}),visitor=randomUUID();await recordReferralVisit(db,link.id,visitor,null);await recordReferralVisit(db,link.id,visitor,null);await attributeReferral(db,link.id,visitor,client,false);await recordReferralVisit(db,link.id,randomUUID(),participant);await recordReferralVisit(db,link.id,randomUUID(),participant);
 const stats=(await readContent(db,client)).referralLinks as any[];assert.deepEqual(stats[0].counts.visit,{valid:1,self:1});assert.equal(stats[0].counts.registration.valid,0);
 const savedBeforeRevoke=((await readContent(db,client)).savedItems as any[]).find(r=>r.kind==='publication');assert.ok(Number.isFinite(new Date(savedBeforeRevoke.created_at).getTime()));
 await run(ops,'publication.revoke',{id:publication.id,expected_revision:3,reason:'公开授权已撤回'});await assert.rejects(readSharedPublication(db,publication.token),/暂不可访问/);
 const saved=(await readContent(db,client)).savedItems as any[];assert.deepEqual(saved.find(r=>r.kind==='publication'),{kind:'publication',target_id:publication.id,created_at:savedBeforeRevoke.created_at,title:'案例已撤回',available:false,path:null,city:null});await run(client,'publication.favorite',{id:publication.id,active:false});
});

test('an unrelated operations account cannot read restricted discussion, draft cases, polls or report evidence',async()=>{
 const other:Actor={id:randomUUID(),name:'另一位运营',role:'ops',org_id:ops.org_id,permissions:[],is_demo:true};await db.query('INSERT INTO users(id,name,role,org_id,is_demo) VALUES($1,$2,$3,$4,true)',[other.id,other.name,other.role,other.org_id]);
 const restricted='30000000-0000-4000-8000-000000000003';await db.query("UPDATE projects SET visibility='restricted' WHERE id=$1",[restricted]);
 const discussion=await run(ops,'discussion.create',{scope:'project',project_id:restricted,title:'受限安排问题',body:'仅授权人员可以讨论的安排。'});await run(client,'content.report',{target_type:'message',target_id:discussion.message_id,reason:'请核对该受限安排中的具体描述。'});
 const poll=await run(ops,'poll.create',{project_id:restricted,title:'受限偏好选择',options:['选项甲','选项乙'],closes_at:new Date(Date.now()+600000).toISOString()});
 const read:any=await readContent(db,other);assert.equal(read.discussionThreads.some((t:any)=>t.id===discussion.id),false);assert.equal(read.polls.some((p:any)=>p.id===poll.id),false);assert.equal(read.contentReports.some((r:any)=>r.target_id===discussion.message_id),false);
});

test('expiry isolates community reads and late votes are refused without changing choices',async()=>{
 const poll=await run(client,'poll.create',{project_id:project,title:'晚间安排',options:['散步','休息'],closes_at:new Date(Date.now()+600000).toISOString(),result_visibility:'organizers'});
 await run(participant,'poll.vote',{id:poll.id,participation_id:'61000000-0000-4000-8000-000000000001',option_index:0});const data:any=await readContent(db,participant);assert.equal(data.polls.find((p:any)=>p.id===poll.id).results,null);assert.equal(data.polls.find((p:any)=>p.id===poll.id).my_votes[0].option_index,0);
 await db.query("UPDATE polls SET closes_at=now()-interval '1 minute' WHERE id=$1",[poll.id]);await assert.rejects(run(participant,'poll.vote',{id:poll.id,participation_id:'61000000-0000-4000-8000-000000000001',option_index:1}),/已经截止/);
 await db.query("UPDATE project_members SET expires_at=now()-interval '1 minute' WHERE project_id=$1 AND user_id=$2",[project,participant.id]);assert.equal(((await readContent(db,participant)).polls as any[]).some(p=>p.id===poll.id),false);
});
