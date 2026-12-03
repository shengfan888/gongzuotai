import {createHash,createCipheriv,createDecipheriv,randomBytes} from 'node:crypto';
import {z} from 'zod';
import {appMode,appSecret} from './config';
import {projectAccess,audit} from './access';
import {type Actor,type Sql,type Payload,type CommandContext,invariant,expectedRevision,DomainError} from './contracts';

const phoneSchema=z.string().trim().transform(value=>value.replace(/[\s()-]/g,'')).refine(value=>/^1[3-9]\d{9}$/.test(value)||/^\+[1-9]\d{7,14}$/.test(value),'请输入有效手机号；境外号码需包含 +国家区号。');
export const projectContactInputSchema=z.object({phone:phoneSchema.optional(),use_registered_phone:z.literal(true).optional()}).strict().refine(value=>Number(!!value.phone)+Number(!!value.use_registered_phone)===1,'请填写联系手机号，或明确使用本人的已登记号码。');
type ContactInput=z.infer<typeof projectContactInputSchema>;
type ContactValue={phone:string;source:'provided'|'registered_account';source_user_id:string|null;verification_status:'unverified'|'account_verified';verified_at:string|null;is_demo:boolean};
type ContactSaveRow={project_id:string;revision:number;source:ContactValue['source'];verification_status:ContactValue['verification_status'];verified_at:string|Date|null;is_demo:boolean};
const cipherKey=()=>createHash('sha256').update(`${appSecret()}:project-contact:v1`).digest();
function encryptContact(projectId:string,phone:string){const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',cipherKey(),iv);cipher.setAAD(Buffer.from(projectId));return [iv.toString('hex'),Buffer.concat([cipher.update(phone,'utf8'),cipher.final()]).toString('hex'),cipher.getAuthTag().toString('hex')].join('.');}
function decryptValue(value:string,key:Buffer,aad?:string){const [iv,data,tag]=value.split('.');const cipher=createDecipheriv('aes-256-gcm',key,Buffer.from(iv,'hex'));if(aad)cipher.setAAD(Buffer.from(aad));cipher.setAuthTag(Buffer.from(tag,'hex'));return Buffer.concat([cipher.update(Buffer.from(data,'hex')),cipher.final()]).toString('utf8');}
function decryptContact(projectId:string,value:string){try{return phoneSchema.parse(decryptValue(value,cipherKey(),projectId));}catch{throw new DomainError(422,'CONTACT_UNAVAILABLE','联系号码暂不可用，请由获授权人员重新采集保存。');}}

export async function resolveProjectContact(db:Sql,actor:Actor,input?:ContactInput):Promise<ContactValue>{
 const isDemo=actor.is_demo||appMode()==='demo';
 if(input?.phone)return {phone:phoneSchema.parse(input.phone),source:'provided',source_user_id:null,verification_status:'unverified',verified_at:null,is_demo:isDemo};
 invariant(actor.role==='client','运营代建需求须明确填写客户联系手机号，不能使用操作员本人号码。','CUSTOMER_CONTACT_REQUIRED',422);
 const user=(await db.query("SELECT phone_cipher,phone_verified_at,is_demo FROM users WHERE id=$1 AND status='active'",[actor.id])).rows[0];
 invariant(user?.phone_cipher&&user.phone_verified_at,'请补充联系手机号；当前账号没有可复用的已登记号码。','PROJECT_CONTACT_REQUIRED',422);
 let phone:string;try{phone=phoneSchema.parse(decryptValue(user.phone_cipher,createHash('sha256').update(appSecret()).digest()));}catch{throw new DomainError(422,'PROJECT_CONTACT_REQUIRED','当前登记号码不可用，请重新填写本次需求的联系手机号。');}
 const verified=!isDemo&&!user.is_demo;
 return {phone,source:'registered_account',source_user_id:actor.id,verification_status:verified?'account_verified':'unverified',verified_at:verified?new Date(user.phone_verified_at).toISOString():null,is_demo:isDemo||!!user.is_demo};
}

export async function storeProjectContact(db:Sql,actor:Actor,projectId:string,value:ContactValue):Promise<ContactSaveRow&{contact_present:true}>{
 const row=(await db.query<ContactSaveRow>(`INSERT INTO project_contacts(project_id,tenant_id,phone_cipher,source,source_user_id,verification_status,verified_at,is_demo,created_by,updated_by)
 SELECT p.id,p.tenant_id,$2,$3,$4,$5,$6,$7,$8,$8 FROM projects p WHERE p.id=$1
 ON CONFLICT(project_id) DO UPDATE SET phone_cipher=EXCLUDED.phone_cipher,source=EXCLUDED.source,source_user_id=EXCLUDED.source_user_id,verification_status=EXCLUDED.verification_status,verified_at=EXCLUDED.verified_at,is_demo=EXCLUDED.is_demo,updated_by=EXCLUDED.updated_by,revision=project_contacts.revision+1,updated_at=now()
 RETURNING project_id,revision,source,verification_status,verified_at,is_demo`,[projectId,encryptContact(projectId,value.phone),value.source,value.source_user_id,value.verification_status,value.verified_at,value.is_demo,actor.id])).rows[0];
 return {...row,contact_present:true};
}

function contactAllowed(actor:Actor,project:Payload,mode:'read'|'write'){
 return ['ops','client'].includes(actor.role)&&(project.created_by===actor.id||project.owner_id===actor.id||(actor.role==='client'&&actor.org_id===project.customer_org_id&&['owner','client'].includes(project.member_role))||actor.permissions.includes(`project.contact.${mode}`));
}
async function contactAccess(db:Sql,actor:Actor,projectId:string,mode:'read'|'write'){
 const project=await projectAccess(db,actor,projectId,mode);
 invariant(contactAllowed(actor,project,mode),'此联系信息仅供项目发起人、当前负责人及明确获授权的客户管理人员使用。','FORBIDDEN',403);
 return project;
}
export async function requireProjectContact(db:Sql,projectId:string){
 const row=(await db.query('SELECT phone_cipher FROM project_contacts WHERE project_id=$1',[projectId])).rows[0];
 invariant(row,'请先通过独立联系信息入口补充手机号，再确认或推进需求。','PROJECT_CONTACT_REQUIRED',422);
 decryptContact(projectId,row.phone_cipher);
}
/** Dedicated no-store GET only. Do not route through executeCommand or workspace/list DTOs. */
export async function readProjectContact(db:Sql,actor:Actor,projectId:string){
 const project=await contactAccess(db,actor,projectId,'read');
 const row=(await db.query('SELECT * FROM project_contacts WHERE project_id=$1',[projectId])).rows[0];
 if(!row)return {project_id:projectId,contact:null,required:true,can_update:contactAllowed(actor,project,'write')};
 const phone=decryptContact(projectId,row.phone_cipher);
 await audit(db,actor,'project.contact.read',projectId,{contact_revision:row.revision});
 return {project_id:projectId,required:false,can_update:contactAllowed(actor,project,'write'),contact:{phone,source:row.source,verification_status:row.verification_status,verified_at:row.verified_at,is_demo:row.is_demo,revision:row.revision,updated_at:row.updated_at}};
}
export async function handleProjectContacts(action:string,payload:Payload,ctx:CommandContext){
 if(action!=='project.contact.save')return undefined;
 const p=z.object({project_id:z.string().uuid(),expected_revision:z.number().int().min(0),contact:projectContactInputSchema}).strict().parse(payload);
 await contactAccess(ctx.db,ctx.actor,p.project_id,'write');
 const old=(await ctx.db.query('SELECT revision FROM project_contacts WHERE project_id=$1 FOR UPDATE',[p.project_id])).rows[0];expectedRevision(old?.revision??0,p.expected_revision);
 const saved=await storeProjectContact(ctx.db,ctx.actor,p.project_id,await resolveProjectContact(ctx.db,ctx.actor,p.contact));
 await audit(ctx.db,ctx.actor,action,p.project_id,{contact_revision:saved.revision,source:saved.source,verification_status:saved.verification_status});
 return saved;
}
