import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createDatabase} from '../src/lib/db';
import {handleCms,readCms,readPortalContent,type PortalAudience} from '../src/lib/cms';
import {createListContext} from '../src/lib/paging';
import type {Actor,Payload} from '../src/lib/contracts';

test('CMS audiences stay versioned, independently approved and isolated before public pagination',async()=>{
  const previousMode=process.env.APP_MODE,previousMigrations=process.env.MIGRATIONS_MODE;
  process.env.APP_MODE='live';process.env.MIGRATIONS_MODE='auto';
  const db=await createDatabase({memory:true});
  try {
    const author:Actor={id:randomUUID(),name:'门户内容编辑',role:'ops',org_id:null,permissions:['cms.edit','cms.publish','cms.review'],is_demo:false};
    const reviewer:Actor={id:randomUUID(),name:'门户独立复核',role:'ops',org_id:null,permissions:['cms.review'],is_demo:false};
    const client:Actor={id:randomUUID(),name:'客户账户',role:'client',org_id:null,permissions:[],is_demo:false};
    for(const actor of [author,reviewer,client])await db.query('INSERT INTO users(id,name,role,permissions,is_demo) VALUES($1,$2,$3,$4,false)',[actor.id,actor.name,actor.role,actor.permissions]);
    const call=(actor:Actor,action:string,payload:Payload,now=new Date().toISOString())=>db.transaction(tx=>handleCms(action,payload,{db:tx,actor,now}));
    const base={content_type:'home_notice',title:'共享办理提示',claim_text:'具体安排以确认的服务范围和版本为准。',reviewer:reviewer.id,review_due:'2099-12-31T23:59:59Z'};
    const approvePublish=async(item:Payload,now?:string)=>{
      const revision_id=item.latest_revision_id;
      item=await call(author,'cms.submit',{id:item.id,revision_id,expected_revision:item.revision},now);
      await assert.rejects(call(author,'cms.review',{id:item.id,revision_id,expected_revision:item.revision,decision:'approved',note:'不允许作者自行审核'},now),/独立审核人/);
      item=await call(reviewer,'cms.review',{id:item.id,revision_id,expected_revision:item.revision,decision:'approved',note:'已核对受众、文案与实际服务边界'},now);
      return call(author,'cms.publish',{id:item.id,revision_id,expected_revision:item.revision},now);
    };
    const publish=async(overrides:Payload,now?:string)=>approvePublish(await call(author,'cms.save',{...base,...overrides},now),now);
    const shared=await publish({slug:'shared-home'});
    let supplier=await publish({slug:'supplier-home',audience:'supplier',title:'供应商合作说明'});
    const originalSupplierRevision=supplier.latest_revision_id;
    const customer=await publish({slug:'customer-scope',content_type:'service_scope',audience:'customer',title:'客户服务范围'});
    const help=await publish({slug:'supplier-help',content_type:'help',audience:'supplier',title:'供应商登记帮助'});
    const claim=await publish({slug:'customer-claim',content_type:'service_claim',audience:'customer',title:'客户服务说明'});

    assert.equal(shared.versions[0].audience,'all');
    const ids=(rows:Payload[])=>new Set(rows.map(row=>row.id));
    assert.deepEqual(ids((await readPortalContent(db,'customer')).items),new Set([shared.id,customer.id,claim.id]));
    assert.deepEqual(ids((await readPortalContent(db,'supplier')).items),new Set([shared.id,supplier.id,help.id]));
    const anonymous=await readCms(db,null);
    assert.deepEqual(ids(anonymous.cms_public as Payload[]),new Set([shared.id,customer.id,claim.id]));
    assert.deepEqual((await readCms(db,client)).cms_entries,[]);
    const management=(await readCms(db,author)).cms_entries as Payload[];
    assert.equal(management.find(row=>row.id===supplier.id)?.versions[0].audience,'supplier');
    for(const row of (await readPortalContent(db,'supplier')).items)for(const key of ['evidence_ref','author_id','reviewer','review_note','reviewed_by'])assert.equal(key in row,false);
    await assert.rejects(call(client,'cms.save',{...base,slug:'client-escalation',audience:'supplier'}),/权限/);

    const first=await readPortalContent(db,'customer',{limit:1});
    assert.equal(first.page.total,3);assert.equal(first.items.length,1);assert.ok(first.page.next_cursor);
    const seen=first.items.map(row=>row.id);let cursor:string|null=first.page.next_cursor;
    while(cursor){const page=await readPortalContent(db,'customer',{limit:1,cursor});assert.equal(page.page.total,3);seen.push(...page.items.map(row=>row.id));cursor=page.page.next_cursor;}
    assert.equal(seen.length,new Set(seen).size);assert.deepEqual(new Set(seen),new Set([shared.id,customer.id,claim.id]));
    await assert.rejects(readPortalContent(db,'supplier',{limit:1,cursor:first.page.next_cursor!}),(error:unknown)=>(error as {code:string}).code==='INVALID_CURSOR');
    assert.equal((await readPortalContent(db,'customer',{filters:{content_type:'home_notice'}})).page.total,1);
    assert.equal((await readPortalContent(db,'supplier',{filters:{q:'供应商'}})).page.total,2);
    assert.equal((await readPortalContent(db,'customer',{filters:{id:supplier.id}})).page.total,0);
    const defaultList=createListContext(db,null,{entity:'cms_public',filters:{id:supplier.id}});
    assert.deepEqual((await readCms(defaultList.db,null)).cms_public,[]);
    await assert.rejects(readPortalContent(db,'all' as PortalAudience),/客户或供应商/);
    await assert.rejects(readPortalContent(db,'customer',{limit:101}));
    await assert.rejects(readPortalContent(db,'customer',{filters:{content_type:'service_hours'}}));
    await assert.rejects(readPortalContent(db,'customer',{filters:{audience:'supplier'}}));

    // Omission inherits the latest revision, including an unpublished audience change.
    supplier=await call(author,'cms.save',{...base,slug:supplier.slug,id:supplier.id,expected_revision:supplier.revision});
    assert.equal(supplier.versions[0].audience,'supplier');
    supplier=await call(author,'cms.save',{...base,slug:supplier.slug,id:supplier.id,expected_revision:supplier.revision,audience:'customer'});
    supplier=await call(author,'cms.save',{...base,slug:supplier.slug,id:supplier.id,expected_revision:supplier.revision});
    assert.equal(supplier.versions[0].audience,'customer');
    assert.equal((await readPortalContent(db,'supplier',{filters:{id:supplier.id}})).items[0].revision_id,originalSupplierRevision);
    assert.equal((await readPortalContent(db,'customer',{filters:{id:supplier.id}})).page.total,0);
    supplier=await approvePublish(supplier);
    assert.equal((await readPortalContent(db,'supplier',{filters:{id:supplier.id}})).page.total,0);
    assert.equal((await readPortalContent(db,'customer',{filters:{id:supplier.id}})).items[0].audience,'customer');
    await assert.rejects(db.query("UPDATE cms_revisions SET audience='all' WHERE id=$1",[supplier.latest_revision_id]),/immutable/);
    supplier=await call(author,'cms.rollback',{id:supplier.id,revision_id:originalSupplierRevision,expected_revision:supplier.revision,reason:'恢复仍适用的供应商版本'});
    assert.equal((await readPortalContent(db,'supplier',{filters:{id:supplier.id}})).items[0].audience,'supplier');
    assert.equal((await readPortalContent(db,'customer',{filters:{id:supplier.id}})).page.total,0);
    await call(author,'cms.withdraw',{id:supplier.id,expected_revision:supplier.revision,reason:'暂停门户合作说明'});
    assert.equal((await readPortalContent(db,'supplier',{filters:{id:supplier.id}})).page.total,0);

    const globalSource={...base,slug:'service-hours',content_type:'service_hours',structured_data:{timezone:'Asia/Shanghai',schedule:[{days:[1,2,3,4,5],start:'09:00',end:'18:00'}],note:'以公开服务安排为准。'}};
    await assert.rejects(call(author,'cms.save',{...globalSource,audience:'supplier'}),/全局配置/);
    const global=await publish(globalSource);
    assert.equal(global.versions[0].audience,'all');
    await assert.rejects(db.query("INSERT INTO cms_revisions(id,entry_id,version_no,title,claim_text,review_due,author_id,audience) VALUES($1,$2,2,'配置','配置','2099-01-01',$3,'customer')",[randomUUID(),global.id,author.id]),/Global CMS configuration/);
    assert.equal(((await readCms(db,null)).cms_public as Payload[]).some(row=>row.id===global.id),true);
    assert.equal((await readPortalContent(db,'customer')).items.some(row=>row.id===global.id),false);
    assert.equal((await readPortalContent(db,'supplier')).items.some(row=>row.id===global.id),false);

    const unproved=await call(author,'cms.save',{...base,slug:'supplier-unproved',content_type:'service_claim',audience:'supplier',title:'24小时响应',claim_text:'所有合作请求均承诺24小时响应。'});
    await assert.rejects(call(author,'cms.submit',{id:unproved.id,revision_id:unproved.latest_revision_id,expected_revision:unproved.revision}),/真实证据/);
    assert.equal((await readPortalContent(db,'supplier',{filters:{id:unproved.id}})).page.total,0);
    const expired=await publish({slug:'supplier-expired',audience:'supplier',review_due:'2020-02-01T00:00:00Z'},'2020-01-01T00:00:00Z');
    assert.equal((await readPortalContent(db,'supplier',{filters:{id:expired.id}})).page.total,0);
    await assert.rejects(call(author,'cms.rollback',{id:expired.id,revision_id:expired.latest_revision_id,expected_revision:expired.revision,reason:'过期版本不能恢复公开'}),/复审期限/);
    process.env.APP_MODE='demo';
    const demo=await publish({slug:'supplier-demo',audience:'supplier'});
    assert.equal((await readPortalContent(db,'supplier',{filters:{id:demo.id}})).items[0].is_demo,true);
    process.env.APP_MODE='live';
    assert.equal((await readPortalContent(db,'supplier',{filters:{id:demo.id}})).page.total,0);
  } finally {
    await db.close();
    if(previousMode===undefined)delete process.env.APP_MODE;else process.env.APP_MODE=previousMode;
    if(previousMigrations===undefined)delete process.env.MIGRATIONS_MODE;else process.env.MIGRATIONS_MODE=previousMigrations;
  }
});
