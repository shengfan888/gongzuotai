import {createHash,createHmac,createCipheriv,createDecipheriv,randomBytes,randomUUID} from 'node:crypto';
import {z} from 'zod';
import {appSecret,appMode} from './config';
import {audit} from './access';
import {assertSupplierPermission,supplierMemberships} from './resources-access';
import {effectiveResourceCategories} from './resources-schema';
import {type Actor,type Sql,type Payload,type CommandContext,invariant,expectedRevision,DomainError} from './contracts';

const uuid=z.string().uuid();
const phone=z.string().trim().transform(v=>v.replace(/[\s()-]/g,'')).refine(v=>/^1[3-9]\d{9}$/.test(v)||/^\+[1-9]\d{7,14}$/.test(v),'请输入有效手机号；境外号码需包含国家区号。');
const contactSchema=z.object({phone:phone.optional(),use_registered_phone:z.literal(true).optional()}).strict().refine(v=>Number(!!v.phone)+Number(!!v.use_registered_phone)===1,'填写业务联系号，或明确复用本人登记号。');
const contactKey=()=>createHash('sha256').update(appSecret()+':supplier-business-contact:v1').digest();
function decrypt(value:string,key:Buffer,aad?:string){const [iv,data,tag]=value.split('.'),cipher=createDecipheriv('aes-256-gcm',key,Buffer.from(iv,'hex'));if(aad)cipher.setAAD(Buffer.from(aad));cipher.setAuthTag(Buffer.from(tag,'hex'));return Buffer.concat([cipher.update(Buffer.from(data,'hex')),cipher.final()]).toString('utf8');}
function encrypt(supplierId:string,value:string){const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',contactKey(),iv);cipher.setAAD(Buffer.from(supplierId));return [iv.toString('hex'),Buffer.concat([cipher.update(value,'utf8'),cipher.final()]).toString('hex'),cipher.getAuthTag().toString('hex')].join('.');}
async function contactValue(db:Sql,actor:Actor,input:z.infer<typeof contactSchema>){
 if(input.phone)return {phone:input.phone,source:'provided',source_user_id:null,verification_status:'unverified',verified_at:null};
 invariant(actor.role!=='ops','工作人员代录请填写对方业务联系号，不使用操作员本人号码。');
 const user=(await db.query("SELECT phone_cipher,phone_verified_at,is_demo FROM users WHERE id=$1 AND status='active'",[actor.id])).rows[0];
 invariant(user?.phone_cipher&&user.phone_verified_at,'当前账号没有可复用的已登记号码，请填写业务联系号。','CONTACT_REQUIRED');
 let value:string;try{value=phone.parse(decrypt(user.phone_cipher,createHash('sha256').update(appSecret()).digest()));}catch{throw new DomainError(422,'CONTACT_UNAVAILABLE','账号登记号码暂不可用，请填写业务联系号。');}
 const verified=appMode()!=='demo'&&!actor.is_demo&&!user.is_demo;
 return {phone:value,source:'registered_account',source_user_id:actor.id,verification_status:verified?'account_verified':'unverified',verified_at:verified?user.phone_verified_at:null};
}

/** Plain contact details are deliberately absent from workspace and command receipts. */
export async function readSupplierBusinessContact(db:Sql,actor:Actor,supplierId:string){
 uuid.parse(supplierId);await assertSupplierPermission(db,actor,supplierId,'manage');
 const row=(await db.query('SELECT * FROM supplier_business_contacts WHERE supplier_id=$1',[supplierId])).rows[0];
 if(!row)return {supplier_id:supplierId,contact:null};
 let value:string;try{value=phone.parse(decrypt(row.phone_cipher,contactKey(),supplierId));}catch{throw new DomainError(422,'CONTACT_UNAVAILABLE','联系信息暂不可用，请重新采集保存。');}
 await audit(db,actor,'supplier.business_contact.read',supplierId,{revision:row.revision});
 return {supplier_id:supplierId,contact:{phone:value,source:row.source,verification_status:row.verification_status,verified_at:row.verified_at,revision:row.revision,updated_at:row.updated_at}};
}

export async function handleSupplierRegistration(action:string,payload:Payload,{db,actor}:CommandContext):Promise<any|undefined>{
 if(action!=='supplier.registration.save'&&action!=='supplier.registration.confirm')return undefined;
 if(action==='supplier.registration.confirm'){
  const p=z.object({supplier_id:uuid,expected_revision:z.number().int()}).strict().parse(payload);await assertSupplierPermission(db,actor,p.supplier_id,'manage');invariant(actor.role!=='ops','请由合作方本人确认登记资料。');
  const app=(await db.query('SELECT * FROM supplier_applications WHERE supplier_id=$1 FOR UPDATE',[p.supplier_id])).rows[0];invariant(app,'登记不存在。','NOT_FOUND',404);expectedRevision(app.revision,p.expected_revision);
  const row=(await db.query('UPDATE supplier_applications SET pending_self_confirmation=false,revision=revision+1,updated_at=now() WHERE id=$1 RETURNING *',[app.id])).rows[0];await audit(db,actor,action,app.id);return row;
 }
 const p=z.object({supplier_id:uuid.optional(),expected_revision:z.number().int().optional(),display_name:z.string().trim().max(200),introduction:z.string().trim().max(2000),business_categories:z.array(z.string().min(1).max(100)).max(40),service_regions:z.array(z.string().trim().min(1).max(200)).max(40).default([]),contact:contactSchema.optional(),submit:z.boolean().default(true),source_note:z.string().trim().max(1000).optional()}).strict().parse(payload);
 await db.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[actor.id]);
 const categories=await effectiveResourceCategories(db);invariant(p.business_categories.every(code=>categories.some(c=>c.code===code)),'请选择当前可用的服务行业。');
 let supplierId=p.supplier_id;
 if(!supplierId&&actor.role!=='ops'){
  const owned=(await supplierMemberships(db,actor)).filter(m=>m.capabilities.includes('manage'));
  invariant(owned.length<2,'已有多个合作主体，请选定要更新的主体。');supplierId=owned[0]?.supplier_id;
 }
 let existing:Payload|undefined;
 if(supplierId){await assertSupplierPermission(db,actor,supplierId,'manage');existing=(await db.query('SELECT * FROM supplier_applications WHERE supplier_id=$1 FOR UPDATE',[supplierId])).rows[0];if(existing)expectedRevision(existing.revision,p.expected_revision);}
 const value=p.contact?await contactValue(db,actor,p.contact):null;
 const savedContact=supplierId?(await db.query('SELECT supplier_id FROM supplier_business_contacts WHERE supplier_id=$1',[supplierId])).rows[0]:null;
 if(p.submit){const missing:Record<string,string>={};if(!p.display_name)missing.display_name='请填写名称。';if(!p.introduction)missing.introduction='请用一句话介绍服务。';if(!p.business_categories.length)missing.business_categories='请至少选择一个服务行业。';if(!value&&!savedContact)missing.contact='请填写业务联系方式。';if(Object.keys(missing).length)throw new DomainError(422,'BASIC_REGISTRATION_INCOMPLETE','请补齐名称、联系方式、服务行业和介绍。',missing);}
 if(!supplierId){
  invariant(p.display_name,'先填写名称再保存。');
  await db.query('SELECT pg_advisory_xact_lock(hashtext($1))',['supplier-registration:'+p.display_name.trim().toLowerCase()]);
  invariant(!(await db.query("SELECT 1 FROM organizations WHERE kind='supplier' AND lower(trim(name))=lower(trim($1))",[p.display_name])).rows.length,'同名合作主体已存在，请申请加入已有主体，或由工作人员核对后邀请认领。','DUPLICATE_ENTITY',409);
  supplierId=randomUUID();await db.query("INSERT INTO organizations(id,name,kind,is_demo) VALUES($1,$2,'supplier',$3)",[supplierId,p.display_name,actor.is_demo]);
  if(actor.role!=='ops')await db.query("INSERT INTO supplier_members(supplier_id,user_id,role) VALUES($1,$2,'owner')",[supplierId,actor.id]);
 }
 if(value)await db.query(`INSERT INTO supplier_business_contacts(supplier_id,phone_cipher,phone_hash,source,source_user_id,verification_status,verified_at,created_by,updated_by)
  VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8) ON CONFLICT(supplier_id) DO UPDATE SET phone_cipher=EXCLUDED.phone_cipher,phone_hash=EXCLUDED.phone_hash,source=EXCLUDED.source,source_user_id=EXCLUDED.source_user_id,verification_status=EXCLUDED.verification_status,verified_at=EXCLUDED.verified_at,updated_by=EXCLUDED.updated_by,revision=supplier_business_contacts.revision+1,updated_at=now()`,[supplierId,encrypt(supplierId,value.phone),createHmac('sha256',appSecret()).update('supplier-contact|'+value.phone).digest('hex'),value.source,value.source_user_id,value.verification_status,value.verified_at,actor.id]);
 if(!existing)await db.query('INSERT INTO supplier_applications(id,supplier_id,created_by,is_demo) VALUES($1,$2,$3,$4)',[randomUUID(),supplierId,actor.id,actor.is_demo]);
 const row=(await db.query(`UPDATE supplier_applications SET display_name=$2,introduction=$3,business_categories=$4,service_regions=$5,
  registration_status=CASE WHEN $6 THEN 'registered' WHEN length($2)=0 OR length($3)=0 OR cardinality($4::text[])=0 THEN 'draft' ELSE registration_status END,registered_at=CASE WHEN $6 THEN COALESCE(registered_at,now()) ELSE registered_at END,
  registration_source=$7,pending_self_confirmation=$8,revision=revision+1,updated_at=now() WHERE supplier_id=$1 RETURNING *`,[supplierId,p.display_name,p.introduction,[...new Set(p.business_categories)],p.service_regions,p.submit,actor.role==='ops'?'assisted':'self',actor.role==='ops'])).rows[0];
 if(p.display_name)await db.query('UPDATE organizations SET name=$2 WHERE id=$1',[supplierId,p.display_name]);
 await audit(db,actor,action,row.id,{supplier_id:supplierId,submitted:p.submit,source:row.registration_source,source_note:p.source_note??'',contact_changed:!!value});
 return {...row,contact_present:!!value||!!savedContact,notice:p.submit?'基础登记已保存，可接洽。正式发布、采购和结算仍按业务核验。':'草稿已保存，可稍后补充。'};
}
