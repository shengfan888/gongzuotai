import {ensureListContext,listQuery,listSourceIds} from './paging';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { type Actor,type Sql,type Payload,type CommandContext,invariant,requireRole,expectedRevision } from './contracts';
import { audit,projectAccess } from './access';
import { reportTypes,bundleFor,renderSections } from './reports';
const shape=z.object({title:z.string().min(2).max(100),tier:z.enum(['free','paid']),report_types:z.array(z.enum(['need_brief','option_compare','budget_request','execution_brief','progress_change','closeout_internal','publicity'])).min(1).max(7),price_minor:z.number().int().nonnegative().max(10000000),formats:z.array(z.enum(['html','pdf'])).min(1),layout:z.enum(['standard','executive','comparison','operations','analysis','editorial','journey'])}).strict();
export async function handleReportCatalog(action:string,payload:Payload,ctx:CommandContext){
 const {db,actor}=ctx;
 if(action==='report.preview'){
  const p=z.object({project_id:z.string().uuid(),template_id:z.string(),report_type:z.string()}).strict().parse(payload);await projectAccess(db,actor,p.project_id);const template=(await db.query("SELECT * FROM report_templates WHERE id=$1 AND status='active'",[p.template_id])).rows[0];invariant(template&&template.report_types.includes(p.report_type),'模板不支持此报告类型。');const bundle=await bundleFor(db,actor,p.project_id,'customer');bundle.project.name='本项目版式示例';const sections=renderSections(bundle,p.report_type).slice(0,3).map(s=>({...s,body:s.body.slice(0,200)}));return {title:template.title,layout:template.layout,sections,notice:'依据当前有权查看的项目资料生成的截断预览，不作为正式交付。'};
 }
 if(action==='report_template.save'){
  invariant(actor.permissions.includes('cms.edit'),'需要模板编辑权限。','FORBIDDEN',403);
  requireRole(actor,['ops']);const p=z.object({template_id:z.string().regex(/^[a-z][a-z0-9-]{1,60}$/),expected_version:z.number().int().nonnegative(),...shape.shape}).strict().parse(payload);if(p.tier==='free')invariant(p.price_minor===0,'免费模板价格必须为零。');await db.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`report-template:${p.template_id}`]);let current=(await db.query('SELECT * FROM report_templates WHERE id=$1 FOR UPDATE',[p.template_id])).rows[0];expectedRevision(current?.version??0,p.expected_version);
  invariant(!current||current.version===0||current.tier===p.tier,'已有模板的收费类型不能改变，请新建独立模板包。');const snapshot=shape.parse({title:p.title,tier:p.tier,report_types:p.report_types,price_minor:p.price_minor,formats:p.formats,layout:p.layout});
  if(!current){current=(await db.query("INSERT INTO report_templates(id,title,tier,report_types,price_minor,formats,version,layout,status) VALUES($1,$2,$3,$4,$5,$6,0,$7,'inactive') RETURNING *",[p.template_id,p.title,p.tier,p.report_types,p.price_minor,p.formats,p.layout])).rows[0];}
  const version=Math.max(current.version,Number((await db.query('SELECT COALESCE(MAX(version),0) AS v FROM report_template_editions WHERE template_id=$1',[p.template_id])).rows[0].v))+1;
  const row=(await db.query('INSERT INTO report_template_editions(id,template_id,version,snapshot,created_by) VALUES($1,$2,$3,$4,$5) RETURNING *',[randomUUID(),p.template_id,version,JSON.stringify(snapshot),actor.id])).rows[0];await audit(db,actor,action,row.id,{template_id:p.template_id,version});return row;
 }
 if(action==='report_template.review'||action==='report_template.publish'){
  if(action.endsWith('publish'))invariant(actor.permissions.includes('cms.publish'),'需要模板发布权限。','FORBIDDEN',403);
  requireRole(actor,['ops']);const p=z.object({id:z.string().uuid(),expected_revision:z.number().int(),decision:z.enum(['approved','rejected']).optional(),note:z.string().min(10).max(2000).optional()}).strict().parse(payload);const row=(await db.query('SELECT * FROM report_template_editions WHERE id=$1 FOR UPDATE',[p.id])).rows[0];invariant(row,'模板修订不存在。');expectedRevision(row.revision,p.expected_revision);
  if(action.endsWith('review')){invariant(actor.permissions.includes('cms.review')&&row.created_by!==actor.id,'请由独立审核人员核对模板。','FORBIDDEN',403);invariant(row.status==='draft'&&p.decision&&p.note,'请提供待审版本、结果和说明。');await db.query('UPDATE report_template_editions SET status=$2,reviewed_by=$3,review_note=$4,revision=revision+1 WHERE id=$1',[row.id,p.decision,actor.id,p.note]);}
  else{invariant(row.status==='approved','模板须经独立审核后发布。');const current=(await db.query('SELECT * FROM report_templates WHERE id=$1 FOR UPDATE',[row.template_id])).rows[0];invariant(row.version>current.version,'已有更新版本，旧稿不能覆盖当前版本。');const s=shape.parse(row.snapshot);await db.query("UPDATE report_templates SET title=$2,tier=$3,report_types=$4,price_minor=$5,formats=$6,layout=$7,version=$8,status='active' WHERE id=$1",[row.template_id,s.title,s.tier,s.report_types,s.price_minor,s.formats,s.layout,row.version]);await db.query("UPDATE report_template_editions SET status='published',revision=revision+1 WHERE id=$1",[row.id]);}
  await audit(db,actor,action,row.id,{version:row.version});return {id:row.id,status:action.endsWith('publish')?'published':p.decision};
 }
 if(action==='report_template.disable'){
  invariant(actor.permissions.includes('cms.publish'),'需要模板发布权限。','FORBIDDEN',403);
  requireRole(actor,['ops']);const p=z.object({template_id:z.string(),expected_version:z.number().int(),reason:z.string().min(5)}).strict().parse(payload);invariant(p.template_id!=='standard','标准免费模板保留为可用基础。');const row=(await db.query('SELECT * FROM report_templates WHERE id=$1 FOR UPDATE',[p.template_id])).rows[0];invariant(row,'模板不存在。');expectedRevision(row.version,p.expected_version);await db.query("UPDATE report_templates SET status='inactive' WHERE id=$1",[p.template_id]);await audit(db,actor,action,p.template_id,{reason:p.reason});return {status:'inactive'};
 }
}
export async function readReportCatalog(db:Sql,actor:Actor){
 db=ensureListContext(db,actor);return actor.role==='ops'?{reportCatalog:(await listQuery(db,'reportCatalog','SELECT * FROM report_templates ORDER BY title')).rows,reportTemplateEditions:(await listQuery(db,'reportTemplateEditions','SELECT * FROM report_template_editions ORDER BY created_at DESC LIMIT 100')).rows}:{};}
