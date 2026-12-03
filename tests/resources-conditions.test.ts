import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createDatabase} from '../src/lib/db';
import {seedDemo} from '../src/lib/seed';
import {handleResources,seedResources} from '../src/lib/resources';
import {handleCms} from '../src/lib/cms';
import {validateConfiguration} from '../src/lib/cms-configuration';
import {effectiveResourceCategories} from '../src/lib/resources-schema';
import {resourceFieldStates} from '../src/lib/resources-field-rules';
import {type Actor,type Payload,DomainError} from '../src/lib/contracts';

test('approved category conditions gate submission and review intervals apply only on the next confirmation',async()=>{
 const previousMode=process.env.APP_MODE;process.env.APP_MODE='demo';const db=await createDatabase({memory:true});
 try {
  await seedDemo(db);await db.transaction(seedResources);const users=(await db.query('SELECT id,name,role,org_id,permissions,is_demo FROM users')).rows as Actor[],supplier=users.find(user=>user.role==='supplier')!,author=users.find(user=>user.role==='ops')!;
  const reviewer:Actor={id:randomUUID(),name:'分类规则审核人',role:'ops',org_id:null,permissions:['cms.review'],is_demo:true};await db.query('INSERT INTO users(id,name,role,permissions,is_demo) VALUES($1,$2,$3,$4,true)',[reviewer.id,reviewer.name,reviewer.role,reviewer.permissions]);
  const run=(actor:Actor,action:string,payload:Payload)=>db.transaction(tx=>(action.startsWith('cms.')?handleCms:handleResources)(action,payload,{db:tx,actor,now:new Date().toISOString()}));
  const definition={code:'conditional_service',label:'条件服务测试',required_fields:['service_mode','capacity_detail'],photo_slots:[],review_interval_days:14,is_special:false,form_schema:[
   {key:'service_mode',label:'服务类型',type:'select',required:true,options:[{value:'standard',label:'普通服务'},{value:'special',label:'专项服务'}]},
   {key:'options_text',label:'服务要求',type:'text',required:false},
   {key:'certificate_note',label:'资格说明',type:'textarea',required:false,visible_when:{field:'service_mode',operator:'eq',value:'special'},required_when:{field:'options_text',operator:'includes',value:'licensed'}},
   {key:'capacity_detail',label:'专项容量',type:'number',required:true,min:1,visible_when:{field:'service_mode',operator:'eq',value:'special'}},
  ]};
  const slug='resource-category-conditional-service',base={slug,content_type:'resource_category',title:'条件资料与复核规则',claim_text:'资料依据适用服务条件填写并由供应商确认。',reviewer:reviewer.id,review_due:'2099-01-01T00:00:00Z'};
  assert.throws(()=>validateConfiguration('resource_category',{...definition,form_schema:[{key:'loop_field',label:'循环字段',type:'text',required:false,visible_when:{field:'loop_field',operator:'eq',value:'yes'}}],required_fields:[]},slug),/自己|循环/);
  assert.throws(()=>validateConfiguration('requirement_schema',{business_line:'corporate_event',fields:[definition.form_schema[2]]},'requirement-schema-corporate-event'),/Unrecognized/);
  assert.equal((await effectiveResourceCategories(db)).find(category=>category.code==='venue')!.review_interval_days,90);
  let entry=await run(author,'cms.save',{...base,structured_data:definition});assert.equal((await effectiveResourceCategories(db)).some(category=>category.code===definition.code),false);
  const publish=async(item:Payload)=>{item=await run(author,'cms.submit',{id:item.id,revision_id:item.latest_revision_id,expected_revision:item.revision});item=await run(reviewer,'cms.review',{id:item.id,revision_id:item.latest_revision_id,expected_revision:item.revision,decision:'approved',note:'已核对条件引用、适用字段与复核周期。'});return run(author,'cms.publish',{id:item.id,revision_id:item.latest_revision_id,expected_revision:item.revision});};entry=await publish(entry);
  const current=(await effectiveResourceCategories(db)).find(category=>category.code===definition.code)!;
  const standard={service_mode:'standard',options_text:'licensed',certificate_note:'保留旧草稿',capacity_detail:'原类别保留内容'};
  assert.deepEqual(resourceFieldStates(current.form_schema,standard).capacity_detail,{visible:false,required:false});
  let first=await run(supplier,'resource.save',{name:'普通服务资源',category:definition.code,city:'北京',attributes:standard});await run(supplier,'resource.sku.save',{resource_id:first.id,name:'普通场次',unit:'event'});first=(await db.query('SELECT * FROM resources WHERE id=$1',[first.id])).rows[0];first=await run(supplier,'resource.confirm',{id:first.id,expected_revision:first.revision});assert.equal(Math.round((new Date(first.next_review_at).getTime()-new Date(first.last_supplier_confirmed_at).getTime())/86400000),14);first=await run(supplier,'resource.submit',{id:first.id,expected_revision:first.revision});
  const initialDue=new Date(first.next_review_at).getTime();let conditional=await run(supplier,'resource.save',{name:'专项服务资源',category:definition.code,city:'北京',attributes:{service_mode:'special',options_text:'licensed'}});await run(supplier,'resource.sku.save',{resource_id:conditional.id,name:'专项场次',unit:'event'});conditional=(await db.query('SELECT * FROM resources WHERE id=$1',[conditional.id])).rows[0];conditional=await run(supplier,'resource.confirm',{id:conditional.id,expected_revision:conditional.revision});
  await assert.rejects(run(supplier,'resource.submit',{id:conditional.id,expected_revision:conditional.revision}),error=>error instanceof DomainError&&!!error.fields?.certificate_note&&!!error.fields?.capacity_detail);
  const gate=resourceFieldStates(current.form_schema,{service_mode:'special',options_text:'licensed'});assert.equal(gate.certificate_note.required,true);assert.equal(gate.capacity_detail.required,true);
  conditional=await run(supplier,'resource.save',{id:conditional.id,expected_revision:conditional.revision,name:'专项服务资源',category:definition.code,city:'北京',attributes:{service_mode:'special',options_text:'licensed',certificate_note:'提供方与材料已经核对',capacity_detail:12}});conditional=await run(supplier,'resource.confirm',{id:conditional.id,expected_revision:conditional.revision});await run(supplier,'resource.submit',{id:conditional.id,expected_revision:conditional.revision});
  entry=await run(author,'cms.save',{...base,id:entry.id,expected_revision:entry.revision,structured_data:{...definition,review_interval_days:30}});assert.equal((await effectiveResourceCategories(db)).find(category=>category.code===definition.code)!.review_interval_days,14);assert.equal(new Date((await db.query('SELECT next_review_at FROM resources WHERE id=$1',[first.id])).rows[0].next_review_at).getTime(),initialDue);
  entry=await publish(entry);assert.equal(new Date((await db.query('SELECT next_review_at FROM resources WHERE id=$1',[first.id])).rows[0].next_review_at).getTime(),initialDue);const renewed=await run(supplier,'resource.reconfirm',{id:first.id,expected_revision:first.revision,note:'按当前类别规则重新核实真实服务情况。'});assert.equal(Math.round((new Date(renewed.next_review_at).getTime()-new Date(renewed.last_supplier_confirmed_at).getTime())/86400000),30);
  assert.equal(new Date((await db.query('SELECT next_review_at FROM resources WHERE id=$1',[conditional.id])).rows[0].next_review_at).getTime(),new Date(conditional.next_review_at).getTime());
 }finally{await db.close();if(previousMode===undefined)delete process.env.APP_MODE;else process.env.APP_MODE=previousMode;}
});
