import { type Database } from './contracts';
import { phoneLookup } from './auth';
export const DEMO = { operatorOrg:'20000000-0000-4000-8000-000000000001',clientOrg:'20000000-0000-4000-8000-000000000002',supplierOrg:'20000000-0000-4000-8000-000000000003',project:'30000000-0000-4000-8000-000000000001' };
export async function seedDemoReviewer(db:Database){
  await db.query("UPDATE users SET permissions=ARRAY(SELECT DISTINCT p FROM unnest(permissions||ARRAY['cms.edit','cms.publish']) AS p) WHERE id='10000000-0000-4000-8000-000000000001' AND is_demo");
  await db.query("INSERT INTO org_memberships(org_id,user_id,role) VALUES($1,'10000000-0000-4000-8000-000000000002','owner') ON CONFLICT DO NOTHING",[DEMO.clientOrg]);
  await db.query("UPDATE users SET personal_org_id=COALESCE(personal_org_id,org_id) WHERE id='10000000-0000-4000-8000-000000000002'");
  await db.query("INSERT INTO users(id,name,role,org_id,permissions,phone_lookup_hash,phone_verified_at,is_demo) VALUES('10000000-0000-4000-8000-000000000007','孟晴 · 内容复核','ops',$1,ARRAY['cms.review'],$2,now(),true) ON CONFLICT(id) DO NOTHING",[DEMO.operatorOrg,phoneLookup('19900000007')]);
}
export async function seedDemo(db: Database) {
  await db.transaction(async tx=>{
    if((await tx.query("SELECT id FROM users WHERE id='10000000-0000-4000-8000-000000000001'")).rows.length)return;
    for(const [id,name,kind] of [[DEMO.operatorOrg,'晟帆演示运营空间','operator'],[DEMO.clientOrg,'知行科技（演示企业）','customer'],[DEMO.supplierOrg,'山间会客厅（演示供应商）','supplier']])await tx.query('INSERT INTO organizations(id,name,kind,is_demo) VALUES($1,$2,$3,true)',[id,name,kind]);
    const personas=[['林知夏','ops',DEMO.operatorOrg,['cms.edit','cms.publish']],['周予安','client',DEMO.clientOrg,[]],['陈远','supplier',DEMO.supplierOrg,[]],['许宁','participant',null,[]],['沈秋','finance',DEMO.operatorOrg,['project.finance','finance.cost.read','finance.cost.write']],['陆言','expert',null,[]]];
    for(let i=0;i<personas.length;i++){const [name,role,org,permissions]=personas[i];await tx.query('INSERT INTO users(id,name,role,org_id,permissions,phone_lookup_hash,phone_verified_at,is_demo) VALUES($1,$2,$3,$4,$5,$6,now(),true)',[`10000000-0000-4000-8000-${String(i+1).padStart(12,'0')}`,name,role,org,permissions,phoneLookup(`1990000000${i+1}`)]);}
    await tx.query("INSERT INTO org_memberships(org_id,user_id,role) VALUES($1,'10000000-0000-4000-8000-000000000002','owner') ON CONFLICT DO NOTHING",[DEMO.clientOrg]);
    await tx.query("UPDATE users SET personal_org_id=org_id WHERE id='10000000-0000-4000-8000-000000000002'");
    const examples=[['北京·秋日团队共创','corporate_event','team_building',30,2000000,{city:'北京',goals:'在自然中增进团队交流',notes:'隔离演示项目，资源和报价均需真实确认。'}],['北京·一家人的慢旅行','private_travel','family',4,1200000,{city:'北京',adults:2,children:2,goals:'亲子陪伴与城市文化体验'}],['北京·商务接待安排','vip_reception','business',6,3000000,{city:'北京',privacy:'restricted',goals:'接送衔接与私宴协调'}]];
    for(let i=0;i<examples.length;i++){const [name,line,scenario,headcount,budget,requirements]=examples[i];const id=`30000000-0000-4000-8000-${String(i+1).padStart(12,'0')}`;await tx.query("INSERT INTO projects(id,customer_org_id,created_by,owner_id,name,business_line,scenario,stage,start_date,end_date,target_headcount,budget_minor,requirements,is_demo,visibility) VALUES($1,$2,$3,$4,$5,$6,$7,'needs_confirmation','2026-12-12','2026-12-12',$8,$9,$10,true,$11)",[id,DEMO.clientOrg,'10000000-0000-4000-8000-000000000002','10000000-0000-4000-8000-000000000001',name,line,scenario,headcount,budget,JSON.stringify(requirements),line==='vip_reception'?'restricted':'team']);for(const n of [2,3,4,6])await tx.query('INSERT INTO project_members(project_id,user_id,party_org_id,role) VALUES($1,$2,$3,$4)',[id,`10000000-0000-4000-8000-${String(n).padStart(12,'0')}`,n===2?DEMO.clientOrg:n===3?DEMO.supplierOrg:null,n===2?'client':n===3?'supplier':n===4?'participant':'expert']);}
  });
}
