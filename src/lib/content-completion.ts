import {resourceProjectScope} from './resources-project-scope';
import {ensureListContext,listQuery,listSourceIds} from './paging';
import {createHash,randomUUID} from 'node:crypto';
import {z} from 'zod';
import {audit,projectAccess} from './access';
import {Actor,CommandContext,DomainError,expectedRevision,invariant,Payload,requireRole,Sql} from './contracts';
import {publicTemplates} from './project';
import {readEffectiveConfiguration} from './cms-configuration';

const uuid=z.string().uuid();
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
async function published(db:Sql,id:string){const row=(await db.query("SELECT * FROM publications WHERE id=$1 AND status='published'",[id])).rows[0];invariant(row,'公开内容已撤回或不可访问。','NOT_FOUND',404);return row;}
async function reportScope(db:Sql,actor:Actor,row:Payload){if(row.target_type!=='message')return;const thread=(await db.query('SELECT t.project_id FROM discussion_messages m JOIN discussion_threads t ON t.id=m.thread_id WHERE m.id=$1',[row.target_id])).rows[0];if(thread?.project_id)await projectAccess(db,actor,thread.project_id);}
async function reportableMessage(db:Sql,actor:Actor,id:string){
 const row=(await db.query('SELECT m.*,t.scope,t.project_id,t.publication_id FROM discussion_messages m JOIN discussion_threads t ON t.id=m.thread_id WHERE m.id=$1',[id])).rows[0];
 invariant(row&&row.moderation_state==='visible','这条讨论暂不可访问。','NOT_FOUND',404);
 if(row.scope==='public')await published(db,row.publication_id);else{const p=await projectAccess(db,actor,row.project_id);if(actor.role!=='ops'&&p.created_by!==actor.id&&!(actor.role==='client'&&p.customer_org_id===actor.org_id&&['owner','editor','client','approver'].includes(p.member_role)))invariant((await db.query("SELECT 1 FROM participations WHERE project_id=$1 AND registration_state='confirmed' AND (account_user_id=$2 OR registered_by=$2)",[p.id,actor.id])).rows.length,'仅活动参与者可访问该讨论。','FORBIDDEN',403);}
 return row;
}
export async function handleContentCompletion(action:string,payload:Payload,ctx:CommandContext):Promise<any|undefined>{
 const {db,actor}=ctx;
 if(action==='collection.save'){
  const p=z.object({kind:z.enum(['template','resource']),id:z.string().min(1).max(100),active:z.boolean()}).strict().parse(payload);
  if(p.active){if(p.kind==='template')invariant([...((await readEffectiveConfiguration(db)).templates),...publicTemplates].some(t=>t.id===p.id),'模板已不可用。','NOT_FOUND',404);else{uuid.parse(p.id);invariant((await db.query("SELECT r.id FROM resources r JOIN resource_revisions rr ON rr.id=r.published_revision_id WHERE r.id=$1 AND r.status='published' AND rr.status='approved'",[p.id])).rows.length,'资源已下架或尚未公开。','NOT_FOUND',404);}}
  return (await db.query('INSERT INTO saved_content(user_id,kind,target_id,active) VALUES($1,$2,$3,$4) ON CONFLICT(user_id,kind,target_id) DO UPDATE SET active=EXCLUDED.active RETURNING kind,target_id,active',[actor.id,p.kind,p.id,p.active])).rows[0];
 }
 if(action==='profile.save'){
  const p=z.object({name:z.string().trim().min(1).max(80),city:z.string().trim().max(80).default(''),preferences:z.string().trim().max(1500).default(''),expected_revision:z.number().int().min(0)}).strict().parse(payload);
  await db.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[actor.id]);const old=(await db.query('SELECT revision FROM account_profiles WHERE user_id=$1',[actor.id])).rows[0];expectedRevision(old?.revision??0,p.expected_revision);
  await db.query('UPDATE users SET name=$2 WHERE id=$1',[actor.id,p.name]);const row=(await db.query('INSERT INTO account_profiles(user_id,city,preferences) VALUES($1,$2,$3) ON CONFLICT(user_id) DO UPDATE SET city=EXCLUDED.city,preferences=EXCLUDED.preferences,revision=account_profiles.revision+1,updated_at=now() RETURNING city,preferences,revision',[actor.id,p.city,p.preferences])).rows[0];await audit(db,actor,action,actor.id,{fields:['name','city','preferences']});return {name:p.name,...row};
 }
 if(action==='content.report'){
  const p=z.object({target_type:z.enum(['publication','message']),target_id:uuid,reason:z.string().trim().min(5).max(2000)}).strict().parse(payload);
  const target=p.target_type==='publication'?await published(db,p.target_id):await reportableMessage(db,actor,p.target_id);
  const snapshot=p.target_type==='publication'?{title:target.title,summary:target.summary,body:target.body}:{body:target.body,thread_id:target.thread_id};
  const row=(await db.query("INSERT INTO content_reports(id,reporter_id,target_type,target_id,reason,evidence_snapshot) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(reporter_id,target_type,target_id) DO UPDATE SET reason=EXCLUDED.reason,status='open',revision=content_reports.revision+1 RETURNING id,status,revision",[randomUUID(),actor.id,p.target_type,p.target_id,p.reason,JSON.stringify(snapshot)])).rows[0];await audit(db,actor,action,row.id,{target_type:p.target_type,target_id:p.target_id});return row;
 }
 if(action==='content.report.resolve'){
  requireRole(actor,['ops']);const p=z.object({id:uuid,expected_revision:z.number().int(),decision:z.enum(['dismiss','hide_message','revoke_publication']),resolution:z.string().trim().min(10).max(3000)}).strict().parse(payload);
  const row=(await db.query('SELECT * FROM content_reports WHERE id=$1 FOR UPDATE',[p.id])).rows[0];invariant(row,'举报不存在。','NOT_FOUND',404);await reportScope(db,actor,row);expectedRevision(row.revision,p.expected_revision);invariant(row.status==='open','该举报已经处理。');
  if(p.decision==='hide_message'){invariant(row.target_type==='message','该举报不是讨论消息。');await db.query("UPDATE discussion_messages SET moderation_state='hidden',moderation_reason=$2 WHERE id=$1 AND moderation_state<>'withdrawn'",[row.target_id,p.resolution]);}
  if(p.decision==='revoke_publication'){invariant(row.target_type==='publication','该举报不是公开案例。');await db.query("UPDATE publications SET status='revoked',revision=revision+1 WHERE id=$1",[row.target_id]);}
  await db.query('UPDATE content_reports SET status=$2,resolution=$3,resolved_by=$4,resolved_at=now(),revision=revision+1 WHERE id=$1',[row.id,p.decision==='dismiss'?'dismissed':'actioned',p.resolution,actor.id]);await audit(db,actor,action,row.id,{decision:p.decision,resolution:p.resolution});return {id:row.id,status:p.decision==='dismiss'?'dismissed':'actioned',revision:row.revision+1};
 }
 if(action==='referral.create'){
  const p=z.object({publication_id:uuid}).strict().parse(payload);await published(db,p.publication_id);
  const row=(await db.query('INSERT INTO referral_links(id,publication_id,owner_id) VALUES($1,$2,$3) ON CONFLICT(publication_id,owner_id) DO UPDATE SET owner_id=EXCLUDED.owner_id RETURNING id,publication_id',[randomUUID(),p.publication_id,actor.id])).rows[0];return {...row,path:`/cases/${row.publication_id}?ref=${row.id}`};
 }
 return undefined;
}

/** Only call with an opaque server-issued visitor cookie. No IP or fingerprint is retained. */
export async function recordReferralVisit(db:Sql,referralId:string,visitorToken:string,actor:Actor|null){
 uuid.parse(referralId);invariant(visitorToken.length>=32&&visitorToken.length<=160,'访问标识无效。');
 const link=(await db.query("SELECT r.* FROM referral_links r JOIN publications p ON p.id=r.publication_id WHERE r.id=$1 AND p.status='published'",[referralId])).rows[0];invariant(link,'分享链接已失效。','NOT_FOUND',404);
 await db.query("INSERT INTO referral_events(id,referral_id,stage,subject_key,user_id,is_self) VALUES($1,$2,'visit',$3,$4,$5) ON CONFLICT(referral_id,stage,subject_key) DO NOTHING",[randomUUID(),link.id,hash(visitorToken),actor?.id??null,actor?.id===link.owner_id]);
 if(actor)await attributeReferral(db,referralId,visitorToken,actor,false);
 return {recorded:true,publication_id:link.publication_id};
}
/** Login integration calls this only after verified authentication; isNewAccount is server-derived. */
export async function attributeReferral(db:Sql,referralId:string,visitorToken:string,actor:Actor,isNewAccount:boolean){
 uuid.parse(referralId);invariant(visitorToken.length>=32&&visitorToken.length<=160,'访问标识无效。');
 const link=(await db.query("SELECT r.* FROM referral_links r JOIN publications p ON p.id=r.publication_id WHERE r.id=$1 AND p.status='published'",[referralId])).rows[0];if(!link)return;
 const visit=(await db.query("SELECT 1 FROM referral_events WHERE referral_id=$1 AND stage='visit' AND subject_key=$2",[referralId,hash(visitorToken)])).rows[0];if(!visit)return;
 // On login, consolidate anonymous/device visits into one account visit for this link.
 await db.query("INSERT INTO referral_events(id,referral_id,stage,subject_key,user_id,is_self) VALUES($1,$2,'visit',$3,$4,$5) ON CONFLICT(referral_id,stage,subject_key) DO UPDATE SET is_self=(referral_events.is_self OR EXCLUDED.is_self)",[randomUUID(),referralId,hash('account:'+actor.id),actor.id,actor.id===link.owner_id]);
 await db.query("DELETE FROM referral_events WHERE referral_id=$1 AND stage='visit' AND subject_key=$2",[referralId,hash(visitorToken)]);
 await db.query('INSERT INTO referral_attributions(user_id,referral_id,visitor_hash) VALUES($1,$2,$3) ON CONFLICT(user_id) DO NOTHING',[actor.id,referralId,hash(visitorToken)]);
 const chosen=(await db.query('SELECT referral_id FROM referral_attributions WHERE user_id=$1',[actor.id])).rows[0];
 if(isNewAccount&&chosen?.referral_id===referralId)await db.query("INSERT INTO referral_events(id,referral_id,stage,subject_key,user_id,is_self) VALUES($1,$2,'registration',$3,$4,$5) ON CONFLICT(referral_id,stage,subject_key) DO NOTHING",[randomUUID(),referralId,actor.id,actor.id,actor.id===link.owner_id]);
}
async function referralMetrics(db:Sql,actor:Actor){
 const links=(await listQuery(db,'referralLinks',"SELECT r.id,r.publication_id,r.created_at,p.title,p.status FROM referral_links r JOIN publications p ON p.id=r.publication_id WHERE r.owner_id=$1 ORDER BY r.created_at DESC",[actor.id])).rows;
 for(const link of links){
  // Conversion evidence is derived from actual authorized business states, never a browser success event.
  await db.query(`INSERT INTO referral_events(id,referral_id,stage,subject_key,user_id,is_self)
   SELECT gen_random_uuid(),a.referral_id,s.stage,s.subject_key,a.user_id,(a.user_id=$2) FROM referral_attributions a CROSS JOIN LATERAL (
    SELECT 'enrollment' AS stage,id::text AS subject_key FROM participations WHERE COALESCE(account_user_id,registered_by)=a.user_id AND registration_state='confirmed' AND created_at>=a.created_at
    UNION ALL SELECT 'attendance',id::text FROM participations WHERE COALESCE(account_user_id,registered_by)=a.user_id AND attendance_state='checked_in' AND checked_in_at>=a.created_at
    UNION ALL SELECT 'inquiry',id::text FROM projects WHERE created_by=a.user_id AND owner_accepted_at IS NOT NULL AND created_at>=a.created_at
    UNION ALL SELECT 'sale',o.id::text FROM sales_orders o JOIN projects p ON p.id=o.project_id WHERE p.created_by=a.user_id AND o.status IN ('confirmed','fulfilling','fulfilled') AND o.created_at>=a.created_at
   ) s WHERE a.referral_id=$1 ON CONFLICT(referral_id,stage,subject_key) DO NOTHING`,[link.id,actor.id]);
  const rows=(await db.query('SELECT stage,is_self,count(*) AS count FROM referral_events WHERE referral_id=$1 GROUP BY stage,is_self',[link.id])).rows;
  link.counts=Object.fromEntries(['visit','registration','enrollment','attendance','inquiry','sale'].map(stage=>[stage,{valid:Number(rows.find(r=>r.stage===stage&&!r.is_self)?.count??0),self:Number(rows.find(r=>r.stage===stage&&r.is_self)?.count??0)}]));
  link.path=link.status==='published'?`/cases/${link.publication_id}?ref=${link.id}`:null;
 }
 return links;
}
export async function readContentCompletion(db:Sql,actor:Actor|null){
 db=ensureListContext(db,actor);
 if(!actor)return {savedItems:[],accountProfile:null,contentReports:[],referralLinks:[]};
 const configured=(await readEffectiveConfiguration(db)).templates,templates=[...configured,...publicTemplates.filter(t=>!configured.some(c=>c.id===t.id))];
 const savedKeys=(await db.query('SELECT kind,target_id FROM saved_content WHERE user_id=$1 AND active ORDER BY created_at DESC',[actor.id])).rows;
 const savedItems=(await listQuery(db,'savedItems',`SELECT s.kind,s.target_id,s.created_at,CASE WHEN s.kind='template' THEN COALESCE(t.value->>'title','模板已不可用') WHEN r.status='published' AND rr.status='approved' AND (rr.evidence_valid_until IS NULL OR rr.evidence_valid_until>now()) THEN rr.name ELSE '资源已不可用' END AS title,CASE WHEN s.kind='template' THEN t.value IS NOT NULL ELSE COALESCE(r.status='published' AND rr.status='approved' AND (rr.evidence_valid_until IS NULL OR rr.evidence_valid_until>now()),false) END AS available,CASE WHEN s.kind='template' AND t.value IS NOT NULL THEN '/templates/'||s.target_id WHEN s.kind='resource' AND r.status='published' AND rr.status='approved' AND (rr.evidence_valid_until IS NULL OR rr.evidence_valid_until>now()) THEN '/resources?resource='||s.target_id ELSE NULL END AS path,CASE WHEN r.status='published' AND rr.status='approved' THEN rr.city ELSE NULL END AS city FROM saved_content s LEFT JOIN jsonb_array_elements($2::jsonb) t(value) ON s.kind='template' AND t.value->>'id'=s.target_id LEFT JOIN resources r ON s.kind='resource' AND r.id::text=s.target_id LEFT JOIN resource_revisions rr ON rr.id=r.published_revision_id WHERE s.user_id=$1 AND s.active UNION ALL SELECT 'publication',p.id::text,p.created_at,CASE WHEN p.status='published' THEN p.title ELSE '案例已撤回' END,p.status='published',CASE WHEN p.status='published' THEN '/cases/'||p.id::text ELSE NULL END,NULL::text FROM content_reactions reaction JOIN publications p ON p.id=reaction.publication_id WHERE reaction.user_id=$1 AND reaction.kind='favorite' AND reaction.active`,[actor.id,JSON.stringify(templates)])).rows;
 const accountProfile=(await db.query('SELECT u.name,COALESCE(p.city,\'\') city,COALESCE(p.preferences,\'\') preferences,COALESCE(p.revision,0) revision FROM users u LEFT JOIN account_profiles p ON p.user_id=u.id WHERE u.id=$1',[actor.id])).rows[0];
 const reports=(await listQuery(db,'contentReports',`SELECT cr.* FROM content_reports cr WHERE cr.reporter_id=$1 OR ($2::boolean AND NOT EXISTS(SELECT 1 FROM discussion_messages m JOIN discussion_threads t ON t.id=m.thread_id JOIN projects p ON p.id=t.project_id WHERE cr.target_type='message' AND m.id=cr.target_id AND NOT ${resourceProjectScope(actor,'p','$1')})) ORDER BY cr.created_at DESC`,[actor.id,actor.role==='ops'])).rows;
 const contentReports:Payload[]=[];for(const r of reports){if(actor.role==='ops'){try{await reportScope(db,actor,r);contentReports.push(r)}catch(e){if(!(e instanceof DomainError)||![403,404].includes(e.status))throw e}}else contentReports.push({id:r.id,target_type:r.target_type,reason:r.reason,status:r.status,resolution:r.resolution,created_at:r.created_at});}
 return {savedItems,savedKeys,accountProfile,contentReports,referralLinks:await referralMetrics(db,actor)};
}
