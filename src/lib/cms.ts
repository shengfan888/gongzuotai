import {createListContext,ensureListContext,listQuery} from './paging';
import type {ListPage,ListRequest} from './list-contract';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { assetAccess, audit } from './access';
import { appMode } from './config';
import {configurationTypes,validateConfiguration} from './cms-configuration';
import { type Actor, type CommandContext, type Payload, type Sql, DomainError, expectedRevision, invariant, requireRole } from './contracts';

const uuid=z.string().uuid();
const shortText=z.string().trim().min(1).max(200);
const bodyText=z.string().trim().min(1).max(16000);
const revision=z.number().int().positive();
export const portalContentTypes=['service_claim','help','service_scope','home_notice'] as const;
const contentType=z.enum([...portalContentTypes,...configurationTypes]);
const audienceSchema=z.enum(['all','customer','supplier']);
export type PortalAudience='customer'|'supplier';
export type PortalContentRequest=Pick<ListRequest,'limit'|'cursor'|'filters'>;
const isoDate=z.string().datetime({offset:true});
const identity={id:uuid,revision_id:uuid,expected_revision:revision};

type Row=Record<string,any>;

function audienceAllowed(type:string,audience:string) {
  invariant(audience==='all'||portalContentTypes.some(value=>value===type),'全局配置必须面向全部受众，不能仅对客户或供应商生效。','INVALID_AUDIENCE');
}

function publicCopy(title:string,claim:string) {
  const value=`${title}\n${claim}`;
  invariant(!/(?:\+?86[\s-]?)?1[3-9]\d{9}/.test(value),'公开内容包含疑似完整手机号，请使用已批准的服务联系入口。');
  invariant(!/(身份证号|银行账号|内部成本|采购底价|病历详情|证件号码|匿名反馈原文)/.test(value),'公开内容包含受限资料标识，请核对并移除。');
}

function quantified(type:string,title:string,claim:string,declared:boolean) {
  const value=`${title}\n${claim}`;
  // The caller cannot turn a detected numerical promise off by setting the checkbox false.
  return declared || (type==='service_claim'&&/[\d０-９零〇一二三四五六七八九十百千万亿两]/.test(value))
    || /[\d０-９零〇一二三四五六七八九十百千万亿两]+(?:[.,，．]\d+)?\s*(?:%|％|小时|分钟|秒钟?|年经验|年服务|倍|家客户|人次|场活动|次活动|元起|折|个城市|座城市)/.test(value)
    || /百分之[\d零一二三四五六七八九十百]+/.test(value);
}

async function entry(db:Sql,id:string) {
  const row=(await db.query('SELECT * FROM cms_entries WHERE id=$1 FOR UPDATE',[id])).rows[0];
  invariant(row,'运营内容不存在。','NOT_FOUND',404);return row;
}
async function version(db:Sql,entryId:string,revisionId:string) {
  const row=(await db.query('SELECT * FROM cms_revisions WHERE entry_id=$1 AND id=$2 FOR UPDATE',[entryId,revisionId])).rows[0];
  invariant(row,'内容修订不存在或不属于此条目。','NOT_FOUND',404);return row;
}
async function reviewerAccess(db:Sql,id:string,authorId:string) {
  invariant(id!==authorId,'作者不能审核自己的运营内容。','SELF_REVIEW_FORBIDDEN',403);
  const row=(await db.query("SELECT id FROM users WHERE id=$1 AND role='ops' AND status='active' AND 'cms.review'=ANY(permissions)",[id])).rows[0];
  invariant(row,'请选择已获 cms.review 权限的有效运营审核人。','REVIEWER_REQUIRED');
}
function current(r:Row,now:string) {
  invariant(Date.parse(r.review_due)>Date.parse(now),'内容已到复审期限，请保存新修订并重新审核。','REVIEW_EXPIRED');
}
async function evidence(db:Sql,actor:Actor,r:Row) {
  const live=appMode()==='live';
  invariant(!live||!r.requires_evidence||r.evidence_ref,'含数值承诺的真实宣传需要已批准的真实证据文件。','CLAIM_EVIDENCE_REQUIRED');
  if(!r.evidence_ref)return;
  const asset=await assetAccess(db,actor,r.evidence_ref);
  invariant(asset.upload_completed!==false&&asset.status==='active'&&asset.scan_status==='ready'&&asset.review_state==='approved'&&asset.rights_confirmed,'声明凭据尚未完成检查、审核及授权。','CLAIM_EVIDENCE_INVALID');
  invariant(!live||(!asset.is_demo&&Number(asset.byte_size)>0&&asset.source_hash),'演示资料不能作为真实宣传承诺的证据。','CLAIM_EVIDENCE_INVALID');
}
async function result(db:Sql,id:string) {
  const item=(await db.query('SELECT * FROM cms_entries WHERE id=$1',[id])).rows[0];
  const versions=(await db.query('SELECT * FROM cms_revisions WHERE entry_id=$1 ORDER BY version_no DESC',[id])).rows;
  return {...item,versions};
}

/** Commands are executed inside the root command transaction; no nested transaction or arbitrary status setter. */
export async function handleCms(action:string,payload:Payload,ctx:CommandContext):Promise<any|undefined> {
  if(!action.startsWith('cms.'))return undefined;
  const {db,actor,now}=ctx;requireRole(actor,['ops']);
  const capability=['cms.save','cms.submit'].includes(action)?'cms.edit':['cms.publish','cms.rollback','cms.withdraw'].includes(action)?'cms.publish':'cms.review';
  invariant(actor.permissions.includes(capability),`当前运营身份没有 ${capability} 权限。`,'FORBIDDEN',403);
  if(action==='cms.save') {
    const d=z.object({id:uuid.optional(),expected_revision:revision.optional(),slug:z.string().regex(/^[a-z][a-z0-9-]{1,79}$/),content_type:contentType,audience:audienceSchema.optional(),title:shortText,claim_text:bodyText,evidence_ref:uuid.nullable().optional(),reviewer:uuid.nullable().optional(),review_due:isoDate,quantified_claim:z.boolean().default(false),structured_data:z.unknown().optional()}).strict().parse(payload);
    current(d,now);publicCopy(d.title,d.claim_text);const structured=validateConfiguration(d.content_type,d.structured_data,d.slug);
    if(d.reviewer)await reviewerAccess(db,d.reviewer,actor.id);
    if(d.evidence_ref)await assetAccess(db,actor,d.evidence_ref);
    let item:Row;let audience=d.audience;
    if(d.id){item=await entry(db,d.id);expectedRevision(item.revision,d.expected_revision);invariant(item.slug===d.slug&&item.content_type===d.content_type,'已有条目的类型与标识不可修改，请另建内容。');if(audience===undefined&&item.latest_revision_id){const latest=await version(db,item.id,item.latest_revision_id);audience=latest.audience;}}
    else {const id=randomUUID();item=(await db.query('INSERT INTO cms_entries(id,slug,content_type,created_by,is_demo) VALUES($1,$2,$3,$4,$5) RETURNING *',[id,d.slug,d.content_type,actor.id,actor.is_demo||appMode()!=='live'])).rows[0];}
    audience??='all';audienceAllowed(d.content_type,audience);
    const next=Number((await db.query('SELECT COALESCE(MAX(version_no),0)+1 AS n FROM cms_revisions WHERE entry_id=$1',[item.id])).rows[0].n);
    const id=randomUUID();await db.query('INSERT INTO cms_revisions(id,entry_id,version_no,title,claim_text,evidence_ref,reviewer,review_due,requires_evidence,author_id,structured_data,audience) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',[id,item.id,next,d.title,d.claim_text,d.evidence_ref??null,d.reviewer??null,d.review_due,quantified(d.content_type,d.title,d.claim_text,d.quantified_claim),actor.id,JSON.stringify(structured),audience]);
    await db.query('UPDATE cms_entries SET latest_revision_id=$2,revision=revision+1,updated_at=now() WHERE id=$1',[item.id,id]);
    await audit(db,actor,action,item.id,{revision_id:id,version_no:next});return result(db,item.id);
  }
  if(['cms.submit','cms.review','cms.publish','cms.rollback'].includes(action)) {
    const d=z.object({...identity,decision:z.enum(['approved','rejected']).optional(),note:z.string().trim().min(1).max(4000).optional(),reason:z.string().trim().min(1).max(4000).optional()}).strict().parse(payload);
    const item=await entry(db,d.id);expectedRevision(item.revision,d.expected_revision);const r=await version(db,item.id,d.revision_id);
    if(action!=='cms.rollback')invariant(item.latest_revision_id===r.id,'已有更新的草稿，请查看最新修订。','VERSION_CONFLICT',409);
    if(action==='cms.submit') {
      invariant(r.status==='draft'&&r.reviewer,'草稿需指定独立审核人后才能提交。');current(r,now);await reviewerAccess(db,r.reviewer,r.author_id);await evidence(db,actor,r);
      await db.query("UPDATE cms_revisions SET status='submitted' WHERE id=$1",[r.id]);
    }
    if(action==='cms.review') {
      invariant(actor.permissions.includes('cms.review'),'当前运营身份没有 cms.review 审核权限。','FORBIDDEN',403);
      invariant(actor.id===r.reviewer&&actor.id!==r.author_id,'仅指定的独立审核人可以审核此版本。','SELF_REVIEW_FORBIDDEN',403);
      invariant(r.status==='submitted'&&d.decision&&d.note,'请审核待审版本并填写明确意见。');
      await reviewerAccess(db,actor.id,r.author_id);
      if(d.decision==='approved'){current(r,now);await evidence(db,actor,r);}
      await db.query('UPDATE cms_revisions SET status=$2,reviewed_by=$3,review_note=$4,reviewed_at=$5 WHERE id=$1',[r.id,d.decision,actor.id,d.note,now]);
    }
    if(action==='cms.publish'||action==='cms.rollback') {
      invariant(r.status==='approved'&&r.reviewed_by&&r.reviewed_by!==r.author_id,'只能发布已由独立审核人批准的版本。');current(r,now);await evidence(db,actor,r);
      invariant(appMode()!=='live'||!item.is_demo,'演示内容不能在正式环境发布。','DEMO_CONTENT_FORBIDDEN');
      publicCopy(r.title,r.claim_text);validateConfiguration(item.content_type,r.structured_data,item.slug);audienceAllowed(item.content_type,r.audience);
      if(action==='cms.rollback'){
        invariant(d.reason,'请记录回滚原因。');
        invariant((await db.query("SELECT 1 FROM cms_publication_events WHERE entry_id=$1 AND revision_id=$2 AND action IN ('publish','rollback') LIMIT 1",[item.id,r.id])).rows.length,'只能回滚到曾实际发布过的版本。');
      }
      invariant(item.publication_state!=='published'||item.published_revision_id!==r.id,'此版本当前已经公开。');
      await db.query("UPDATE cms_entries SET published_revision_id=$2,publication_state='published',published_at=$3 WHERE id=$1",[item.id,r.id,now]);
      await db.query('INSERT INTO cms_publication_events(id,entry_id,revision_id,previous_revision_id,action,actor_id,reason) VALUES($1,$2,$3,$4,$5,$6,$7)',[randomUUID(),item.id,r.id,item.published_revision_id,action==='cms.publish'?'publish':'rollback',actor.id,d.reason??null]);
    }
    await db.query('UPDATE cms_entries SET revision=revision+1,updated_at=now() WHERE id=$1',[item.id]);
    await audit(db,actor,action,item.id,{revision_id:r.id,decision:d.decision,reason:d.reason});return result(db,item.id);
  }
  if(action==='cms.withdraw') {
    const d=z.object({id:uuid,expected_revision:revision,reason:z.string().trim().min(1).max(4000)}).strict().parse(payload);const item=await entry(db,d.id);expectedRevision(item.revision,d.expected_revision);
    invariant(item.publication_state==='published'&&item.published_revision_id,'此内容当前未公开。');
    await db.query("UPDATE cms_entries SET publication_state='withdrawn',revision=revision+1,updated_at=now() WHERE id=$1",[item.id]);
    await db.query("INSERT INTO cms_publication_events(id,entry_id,revision_id,previous_revision_id,action,actor_id,reason) VALUES($1,$2,$3,$3,'withdraw',$4,$5)",[randomUUID(),item.id,item.published_revision_id,actor.id,d.reason]);
    await audit(db,actor,action,item.id,{reason:d.reason});return result(db,item.id);
  }
  throw new DomainError(400,'UNKNOWN_COMMAND','未识别的运营内容操作。');
}

/** Shared effective-public relation: both readers apply audience before counting or paginating. */
function effectivePublicCms(audience:PortalAudience,types:readonly string[]|null=null):{sql:string;params:any[]} {
  return {sql:`SELECT e.id,e.slug,e.content_type,r.id AS revision_id,r.audience,r.title,r.claim_text,r.version_no,e.published_at,r.review_due,e.is_demo,r.structured_data
    FROM cms_entries e JOIN cms_revisions r ON r.id=e.published_revision_id AND r.entry_id=e.id
    LEFT JOIN media_assets a ON a.id=r.evidence_ref
    WHERE e.publication_state='published' AND e.content_type<>'duty_contacts' AND r.status='approved' AND r.review_due>now()
      AND r.audience IN ('all',$2::text) AND ($3::text[] IS NULL OR e.content_type=ANY($3::text[]))
      AND (NOT $1::boolean OR NOT e.is_demo)
      AND (NOT $1::boolean OR NOT r.requires_evidence OR (a.upload_completed AND a.status='active' AND a.scan_status='ready' AND a.review_state='approved' AND a.rights_confirmed AND NOT a.is_demo AND a.byte_size>0 AND a.source_hash IS NOT NULL))
    ORDER BY e.published_at DESC`,params:[appMode()==='live',audience,types]};
}

/** The legacy workspace/public-list reader defaults to customer content; management keeps all audiences. */
export async function readCms(db:Sql,actor:Actor|null):Promise<Record<string,unknown>> {
 db=ensureListContext(db,actor);
  const source=effectivePublicCms('customer');
  const cms_public=(await listQuery(db,'cms_public',source.sql,source.params)).rows;
  if(actor?.role!=='ops')return {cms_public,cms_entries:[],cms_review_queue:[],cms_reviewers:[]};
  const entries=(await listQuery(db,'cms_entries','SELECT * FROM cms_entries ORDER BY updated_at DESC LIMIT 100')).rows;
  const revisions=entries.length?(await db.query('SELECT * FROM cms_revisions WHERE entry_id=ANY($1::uuid[]) ORDER BY version_no DESC',[entries.map(e=>e.id)])).rows:[];
  const cms_entries=entries.map(e=>({...e,versions:revisions.filter(r=>r.entry_id===e.id)}));
  const cms_review_queue=(await listQuery(db,'cms_review_queue',"SELECT r.*,e.slug,e.content_type,e.revision AS entry_revision FROM cms_entries e JOIN cms_revisions r ON r.id=e.latest_revision_id WHERE r.status='submitted'")).rows;
  const cms_versions=(await listQuery(db,'cms_versions','SELECT * FROM cms_revisions ORDER BY created_at DESC')).rows;
  const cms_reviewers=(await db.query("SELECT id,name FROM users WHERE role='ops' AND status='active' AND 'cms.review'=ANY(permissions) ORDER BY name")).rows;
  return {cms_public,cms_entries,cms_review_queue,cms_reviewers,cms_versions};
}

/** Public presentation content only: audience selects a view, never an account role or private data scope. */
export async function readPortalContent(db:Sql,audience:PortalAudience,request:PortalContentRequest={}):Promise<{audience:PortalAudience;items:Row[];page:ListPage}> {
  invariant(audience==='customer'||audience==='supplier','请选择客户或供应商内容入口。','INVALID_AUDIENCE',400);
  const parsed=z.object({limit:z.number().int().min(1).max(100).default(20),cursor:z.string().min(1).max(2500).optional(),filters:z.object({q:z.string().max(200).optional(),id:uuid.optional(),slug:z.string().regex(/^[a-z][a-z0-9-]{1,79}$/).optional(),content_type:z.enum(portalContentTypes).optional()}).strict().default({})}).strict().parse(request);
  const {content_type,slug,...filters}=parsed.filters;
  const context=createListContext(db,null,{entity:'cms_public',limit:parsed.limit,cursor:parsed.cursor,filters});
  const source=effectivePublicCms(audience,content_type?[content_type]:portalContentTypes);
  if(slug){source.params.push(slug);source.sql=`SELECT * FROM (${source.sql}) portal WHERE portal.slug=$${source.params.length}`;}
  const result=await listQuery(context.db,'cms_public',source.sql,source.params);
  return {audience,items:result.rows,page:result.page};
}
