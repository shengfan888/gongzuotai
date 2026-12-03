import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createDatabase } from '../src/lib/db';
import { seedDemo,DEMO } from '../src/lib/seed';
import { handleExpertCompletion,readExpertCompletion,expertAssetAccess } from '../src/lib/expert-completion';
import { handleCommerce } from '../src/lib/commerce';
import { assetAccess } from '../src/lib/access';
import type { Actor } from '../src/lib/contracts';

test('expert scopes, factual payment gates, two revision rounds, quoted add-ons and private delivery history stay linked',async()=>{
 const db=await createDatabase({memory:true});
 try{
  await seedDemo(db);const actors=Object.fromEntries((await db.query('SELECT id,name,role,org_id,permissions,is_demo FROM users ORDER BY id DESC')).rows.map(u=>[u.role,u])) as Record<string,Actor>;const {ops,client,expert,finance,supplier}=actors;
  const call=(actor:Actor,action:string,payload:Record<string,unknown>)=>db.transaction(tx=>(action.startsWith('expert.')?handleExpertCompletion:handleCommerce)(action,payload,{db:tx,actor,now:new Date().toISOString()}));
  const asset=async(owner:Actor,name:string,purpose='delivery',project=DEMO.project)=>{const id=randomUUID();await db.query("INSERT INTO media_assets(id,owner_id,org_id,project_id,visibility,scan_status,rights_confirmed,purpose,original_name,storage_key,mime_type,byte_size,source_hash,is_demo,upload_completed) VALUES($1,$2,$3,$4,'private','ready',true,$5,$6,$7,'application/pdf',100,'synthetic',true,true)",[id,owner.id,owner.org_id,project,purpose,name,'test/'+id]);return id;};
  const source=await asset(ops,'已核验项目简报.pdf'),unrelated=await asset(ops,'未授权材料.pdf');
  let o=await call(client,'expert.create',{project_id:DEMO.project,title:'董事会活动复盘报告',brief:'整理已核验项目事实、活动成果与改进事项，供内部管理汇报。'});
  const terms={expert_id:expert.id,deliverables:'PDF 与可编辑文档各一份，含事实来源和改进建议',formats:['pdf','docx'],due_at:'2099-12-31T10:00:00Z',revision_allowance:2,quoted_minor:10000,acceptance_criteria:'所有数字对应授权项目来源，章节完整且格式可打开',confidentiality_scope:'仅项目内部管理人员使用，不得公开客户原始资料',extra_scope_rules:'超出约定范围或修改轮次需独立报价并由客户接受',payment_policy:'prepaid',payment_terms:'收到足额服务款且经独立财务核验后开始制作',authorized_asset_ids:[source]};
  o=await call(ops,'expert.scope',{id:o.id,expected_revision:o.revision,...terms});const firstScope=o.pending_scope_id;
  assert.equal(o.status,'scoped');await assert.rejects(expertAssetAccess(db,expert,o.id,source),/尚未确认/);await assert.rejects(assetAccess(db,expert,source),/不可访问/);
  o=await call(client,'expert.accept',{id:o.id,expected_revision:o.revision,scope_version_id:firstScope,note:'确认交付清单、金额、修改次数与保密要求'});
  await assert.rejects(call(ops,'expert.start',{id:o.id,expected_revision:o.revision,note:'现有条件满足，计划安排开工'}),/专家尚未/);
  o=await call(expert,'expert.assignment.accept',{id:o.id,expected_revision:o.revision,scope_version_id:firstScope,note:'已核对资料范围与未来排期，可按约定交付'});
  assert.equal((await expertAssetAccess(db,expert,o.id,source)).id,source);await assert.rejects(expertAssetAccess(db,expert,o.id,unrelated));await assert.rejects(expertAssetAccess(db,supplier,o.id,source));
  await assert.rejects(call(ops,'expert.start',{id:o.id,expected_revision:o.revision,note:'准备开工，人工认为已满足条件'}),/付款或账期/);
  let payment=await call(ops,'payment.record',{project_id:DEMO.project,direction:'receivable',purpose:'expert_order',related_id:o.id,amount_minor:10000,evidence_ref:'演练：专家服务收款流水',provider_ref:'expert-initial'});
  await assert.rejects(call(ops,'expert.start',{id:o.id,expected_revision:o.revision,note:'仅登记尚未核验不能开工'}),/付款或账期/);
  payment=await call(finance,'payment.verify',{payment_id:payment.id,expected_revision:payment.revision,verification_note:'已核对实际入账主体、金额及流水一致'});assert.equal(payment.status,'succeeded');
  o=await call(ops,'expert.start',{id:o.id,expected_revision:o.revision,note:'全部独立依据齐全，安排本轮制作'});
  await assert.rejects(db.query('UPDATE expert_scope_versions SET total_minor=1 WHERE id=$1',[firstScope]),/IMMUTABLE_EXPERT_SCOPE/);
  const request=await call(expert,'expert.material.request',{id:o.id,expected_revision:o.revision,kind:'client_confirmation',title:'需要核实实际到场人数',body:'现有资料有两种数字，请需求方确认采用哪一份真实统计。'});o=(await db.query('SELECT * FROM expert_orders WHERE id=$1',[o.id])).rows[0];
  const clientMaterial=await asset(client,'需求方确认统计.pdf');let reply=await call(client,'expert.material.respond',{request_id:request.id,expected_revision:1,response_text:'已核对签到明细，采用确认后的统计文件。',asset_id:clientMaterial});reply=await call(expert,'expert.material.confirm',{request_id:request.id,expected_revision:reply.revision});assert.equal(reply.status,'confirmed');assert.equal((await expertAssetAccess(db,expert,o.id,clientMaterial)).id,clientMaterial);
  const headcount=(await db.query('SELECT target_headcount FROM projects WHERE id=$1',[DEMO.project])).rows[0].target_headcount;
  const change=await call(expert,'expert.fact_change',{id:o.id,expected_revision:o.revision,title:'报告中需要更正人数口径',body:'原计划人数和实际签到人数应分别展示，请运营确认执行口径。'});assert.ok(change.related_change_request_id);assert.equal((await db.query('SELECT target_headcount FROM projects WHERE id=$1',[DEMO.project])).rows[0].target_headcount,headcount);o=(await db.query('SELECT * FROM expert_orders WHERE id=$1',[o.id])).rows[0];
  const deliver=async()=>{const pdf=await asset(expert,'复盘交付.pdf'),docx=await asset(expert,'复盘交付.docx');o=await call(expert,'expert.deliver',{id:o.id,expected_revision:o.revision,scope_version_id:o.active_scope_id,files:[{asset_id:pdf,format:'pdf'},{asset_id:docx,format:'docx'}],notes:'本轮按约定交付两种格式，事实引用来自已授权资料。'});return pdf;};
  for(let i=0;i<2;i++){await deliver();o=await call(client,'expert.review',{id:o.id,expected_revision:o.revision,delivery_version_id:o.latest_delivery_id,decision:'request_changes',note:'请按当前范围补充具体来源和改进责任',omissions:'尚缺部分事实来源说明与改进责任人',responsible_party:'报告专家'});assert.equal(o.revisions_used,i+1);}
  const thirdPdf=await deliver();await assert.rejects(call(client,'expert.review',{id:o.id,expected_revision:o.revision,delivery_version_id:o.latest_delivery_id,decision:'request_changes',note:'追加一轮修改内容，尚未明确追加范围',omissions:'新增图表的分析说明',responsible_party:'报告专家'}),/轮次已用完/);
  o=await call(ops,'expert.scope.addon',{id:o.id,expected_revision:o.revision,...terms,revision_allowance:1,quoted_minor:5000,payment_policy:'credit',payment_terms:'新增内容约定验收后十日内支付，按已签账期协议核验'});const addon=o.pending_scope_id;
  assert.equal(Number(o.quoted_minor),10000);assert.equal((await db.query('SELECT COUNT(*) AS n FROM payments WHERE related_id=$1',[o.id])).rows[0].n,1);await assert.rejects(call(ops,'payment.record',{project_id:DEMO.project,direction:'receivable',purpose:'expert_order',related_id:o.id,amount_minor:5000,evidence_ref:'演练：追加款项',provider_ref:'expert-unaccepted'}),/超过/);
  o=await call(expert,'expert.assignment.accept',{id:o.id,expected_revision:o.revision,scope_version_id:addon,note:'追加范围与交付日已核对，可按约定承接'});o=await call(client,'expert.accept',{id:o.id,expected_revision:o.revision,scope_version_id:addon,note:'明确接受新增内容、追加报价与新增一轮修改'});assert.equal(Number(o.quoted_minor),15000);assert.equal(o.revision_limit,3);
  await assert.rejects(call(ops,'expert.start',{id:o.id,expected_revision:o.revision,note:'账期依据还未由财务核验'}),/付款或账期/);const creditEvidence=await asset(ops,'专家追加服务账期协议.pdf','finance');await assert.rejects(call(ops,'expert.payment.review',{id:o.id,expected_revision:o.revision,scope_version_id:addon,evidence_ref:creditEvidence,note:'运营不能自认付款已满足'}));o=await call(finance,'expert.payment.review',{id:o.id,expected_revision:o.revision,scope_version_id:addon,evidence_ref:creditEvidence,note:'核对已签协议主体、总价及验收后十日账期一致'});
  o=await call(ops,'expert.start',{id:o.id,expected_revision:o.revision,note:'追加范围和账期证据均已确认'});const finalPdf=await deliver();o=await call(client,'expert.review',{id:o.id,expected_revision:o.revision,delivery_version_id:o.latest_delivery_id,decision:'accept',note:'全部范围与格式符合约定，验收通过'});o=await call(ops,'expert.close',{id:o.id,expected_revision:o.revision});assert.equal(o.status,'closed');
  await assert.rejects(db.query("UPDATE expert_delivery_versions SET notes='覆盖历史' WHERE id=$1",[o.latest_delivery_id]),/IMMUTABLE_EXPERT_DELIVERY/);
  const view=await readExpertCompletion(db,client,DEMO.project);assert.equal(view.expertScopes.length,2);assert.equal(view.expertDeliveries.length,4);assert.equal(view.expertDeliveries[0].files.length,2);assert.equal(view.expertAssignments.length,2);assert.equal((await expertAssetAccess(db,client,o.id,thirdPdf)).id,thirdPdf);assert.equal((await expertAssetAccess(db,client,o.id,finalPdf)).id,finalPdf);assert.equal((await readExpertCompletion(db,expert,DEMO.project)).expertPaymentReviews.length,0);
  await db.query("UPDATE media_assets SET status='revoked' WHERE id=$1",[source]);await assert.rejects(expertAssetAccess(db,expert,o.id,source));await db.query("UPDATE project_members SET status='revoked' WHERE project_id=$1 AND user_id=$2",[DEMO.project,expert.id]);assert.equal((await readExpertCompletion(db,expert)).expertOrders.length,0);await assert.rejects(expertAssetAccess(db,expert,o.id,finalPdf));
 }finally{await db.close();}
});
