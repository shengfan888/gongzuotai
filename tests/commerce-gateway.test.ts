import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac,randomUUID } from 'node:crypto';
import { createDatabase } from '../src/lib/db';
import { seedDemo,DEMO } from '../src/lib/seed';
import { handleCommerce,handlePaymentGatewayWebhook } from '../src/lib/commerce';
import { readPaymentGateway } from '../src/lib/commerce-gateway';
import type { Actor } from '../src/lib/contracts';

test('configured gateway authenticates exact bytes, quarantines mismatches and credits each transaction once',async()=>{
 const prior={secret:process.env.PAYMENT_GATEWAY_WEBHOOK_SECRET,merchant:process.env.PAYMENT_GATEWAY_MERCHANT_ID,provider:process.env.PAYMENT_GATEWAY_ID};const db=await createDatabase({memory:true});
 try{
  delete process.env.PAYMENT_GATEWAY_WEBHOOK_SECRET;await assert.rejects(handlePaymentGatewayWebhook(db,'{}',{timestamp:null,signature:null}),/尚未配置/);
  const secret='gateway-test-only-secret-with-more-than-32-chars';process.env.PAYMENT_GATEWAY_WEBHOOK_SECRET=secret;process.env.PAYMENT_GATEWAY_MERCHANT_ID='test-merchant';process.env.PAYMENT_GATEWAY_ID='test_gateway';await seedDemo(db);
  const actors=Object.fromEntries((await db.query('SELECT id,name,role,org_id,permissions,is_demo FROM users ORDER BY id DESC')).rows.map(u=>[u.role,u])) as Record<string,Actor>;const {ops,finance,client}=actors;
  await db.query("INSERT INTO report_templates(id,title,tier,report_types,layout,price_minor) VALUES('gateway-test','网关定向测试','paid',ARRAY['need_brief'],'standard',10000)");
  const orderId=randomUUID(),secondId=randomUUID();for(const id of [orderId,secondId])await db.query("INSERT INTO report_purchases(id,project_id,buyer_user_id,buyer_org_id,template_id,total_minor,currency) VALUES($1,$2,$3,$4,'gateway-test',10000,'CNY')",[id,DEMO.project,client.id,client.org_id]);
  const call=(actor:Actor,action:string,payload:Record<string,unknown>)=>db.transaction(tx=>handleCommerce(action,payload,{db:tx,actor,now:new Date().toISOString()}));
  const prepare=(merchant_reference:string,related_id=orderId)=>call(ops,'payment.gateway.intent.create',{project_id:DEMO.project,purpose:'report_purchase',related_id,expected_order_revision:1,amount_minor:5000,merchant_reference});
  const intent=await prepare('merchant-order-001');assert.equal((await db.query('SELECT COUNT(*) AS n FROM payments')).rows[0].n,0);
  await assert.rejects(call(ops,'payment.record',{project_id:DEMO.project,direction:'receivable',purpose:'report_purchase',related_id:orderId,amount_minor:10000,evidence_ref:'演练：人工付款需要避让有效网关预留',provider_ref:'manual-overlap'}),/超过/);
  const body={event_id:'event-first',event_type:'payment.succeeded',merchant_id:'test-merchant',merchant_reference:intent.merchant_reference,intent_id:intent.id,project_id:DEMO.project,order_type:'report_purchase',order_id:orderId,transaction_id:'txn-001',amount_minor:5000,currency:'CNY',occurred_at:new Date().toISOString()};
  const receive=(data:Record<string,unknown>,offset=0)=>{const raw=JSON.stringify(data),timestamp=String(Math.floor(Date.now()/1000)+offset),signature=createHmac('sha256',secret).update(timestamp+'.'+raw).digest('hex');return db.transaction(tx=>handlePaymentGatewayWebhook(tx,raw,{timestamp,signature}));};
  await assert.rejects(db.transaction(tx=>handlePaymentGatewayWebhook(tx,JSON.stringify(body),{timestamp:String(Math.floor(Date.now()/1000)),signature:'0'.repeat(64)})),/签名无效/);
  await assert.rejects(receive(body,-301),/时间戳/);
  const mismatch=await receive({...body,event_id:'event-mismatch',amount_minor:6000});assert.equal(mismatch.status,'exception');assert.equal((await db.query('SELECT COUNT(*) AS n FROM payments')).rows[0].n,0);
  const invalidTarget=await receive({...body,event_id:'event-target',order_id:secondId});assert.equal(invalidTarget.status,'exception');
  const applied=await receive(body);assert.equal(applied.status,'applied');assert.ok('payment_id' in applied);const repeat=await receive(body);assert.equal(repeat.duplicate,true);assert.ok('payment_id' in repeat);assert.equal(repeat.payment_id,applied.payment_id);assert.equal((await db.query('SELECT COUNT(*) AS n FROM payments')).rows[0].n,1);
  const conflict=await receive({...body,amount_minor:4999});assert.equal(conflict.status,'exception');assert.equal((await db.query('SELECT amount_minor FROM payments WHERE id=$1',[applied.payment_id])).rows[0].amount_minor,5000);
  const another=await prepare('merchant-order-002',secondId);const reused=await receive({...body,event_id:'event-reuse',intent_id:another.id,merchant_reference:another.merchant_reference,order_id:secondId});assert.equal(reused.status,'exception');
  const remaining=await prepare('merchant-order-003');const paid=await receive({...body,event_id:'event-rest',intent_id:remaining.id,merchant_reference:remaining.merchant_reference,transaction_id:'txn-002'});assert.equal(paid.status,'applied');assert.equal((await db.query('SELECT status FROM report_purchases WHERE id=$1',[orderId])).rows[0].status,'paid');assert.equal((await db.query('SELECT COUNT(*) AS n FROM report_entitlements WHERE purchase_id=$1',[orderId])).rows[0].n,1);
  assert.equal((await readPaymentGateway(db,client,[DEMO.project])).gateway_events.length,0);const view=await readPaymentGateway(db,finance,[DEMO.project]);assert.equal(view.gateway_exceptions.length,4);assert.equal(view.gateway_events.filter(e=>e.status==='applied').length,2);
  const e=view.gateway_exceptions.find(e=>e.code==='AMOUNT_MISMATCH')!,assetId=randomUUID();await db.query("INSERT INTO media_assets(id,owner_id,org_id,project_id,visibility,scan_status,rights_confirmed,purpose,original_name,storage_key,mime_type,byte_size,source_hash,is_demo) VALUES($1,$2,$3,$4,'private','ready',true,'finance','渠道核对凭据.pdf',$5,'application/pdf',100,'test-only',true)",[assetId,finance.id,finance.org_id,DEMO.project,'test/'+assetId]);await call(finance,'payment.gateway.exception.resolve',{id:e.id,expected_revision:e.revision,evidence_ref:assetId,note:'已联系渠道更正错误金额事件，新事件已核验入账，原异常保留审计'});assert.equal((await db.query('SELECT COUNT(*) AS n FROM payments')).rows[0].n,2);
 }finally{for(const [key,value] of [['PAYMENT_GATEWAY_WEBHOOK_SECRET',prior.secret],['PAYMENT_GATEWAY_MERCHANT_ID',prior.merchant],['PAYMENT_GATEWAY_ID',prior.provider]]){if(value===undefined)delete process.env[key!];else process.env[key!]=value;}await db.close();}
});
