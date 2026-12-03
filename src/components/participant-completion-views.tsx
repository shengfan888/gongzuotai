'use client';
import { useEffect,useRef,useState,type FormEvent } from 'react';
import { type Command,type Item,ActionForm,Notice,Panel,Records,Badge,date } from './ui';
import { CHECKIN_RETRY_TTL,clearCheckinRetry,pruneCheckinRetries,readCheckinRetry,saveCheckinRetry,type PendingCheckin } from '../lib/checkin-retry';

export function CheckinWithRetry(props:{userId:string;participation:Item;organizer:boolean;command:Command}) {
 // Remount on account/context changes so another operator never receives the previous input.
 return <CheckinRetryForm key={props.userId+':'+props.participation.id+':'+props.organizer} {...props}/>;
}

function CheckinRetryForm({userId,participation:p,organizer,command}:{userId:string;participation:Item;organizer:boolean;command:Command}) {
 const [open,setOpen]=useState(false),[busy,setBusy]=useState(false),[pending,setPending]=useState<PendingCheckin|null>(null),[error,setError]=useState(''),[evidence,setEvidence]=useState(''),[ready,setReady]=useState(false),[localAvailable,setLocalAvailable]=useState(true),[recovered,setRecovered]=useState(false);
 const mounted=useRef(false),sending=useRef(false);
 useEffect(()=>{
  mounted.current=true;
  const restored=readCheckinRetry(userId,p.id);
  setPending(restored.record);setLocalAvailable(restored.available);setRecovered(!!restored.record);setOpen(!!restored.record||restored.expired);setReady(true);
  if(restored.expired)setError('本地待同步记录已超过 24 小时并清理。请先刷新核对当前签到状态，仍未签到时再办理。');
  pruneCheckinRetries();
  return ()=>{mounted.current=false};
 },[userId,p.id]);
 useEffect(()=>{
  if(!pending)return;
  const expire=()=>{
   if(Date.now()-pending.created_at<CHECKIN_RETRY_TTL)return;
   clearCheckinRetry(userId,p.id,pending.operation_id);setPending(null);setEvidence('');setRecovered(false);
   setError('本地待同步记录已超过 24 小时并清理。请先刷新核对当前签到状态，仍未签到时再办理。');
  };
  const timer=window.setTimeout(expire,Math.max(0,pending.created_at+CHECKIN_RETRY_TTL-Date.now()));
  window.addEventListener('focus',expire);
  return ()=>{window.clearTimeout(timer);window.removeEventListener('focus',expire)};
 },[pending,userId,p.id]);
 async function submit(e:FormEvent<HTMLFormElement>){
  e.preventDefault();if(sending.current||!ready)return;
  const value=evidence.trim();if(!value||!organizer&&!/^\d{6}$/.test(value)){setError(organizer?'请填写现场核对说明。':'请输入现场当前有效的六位签到码。');return}
  const now=Date.now(),stored=readCheckinRetry(userId,p.id,now);
  const previous=stored.record||(pending&&now-pending.created_at<CHECKIN_RETRY_TTL?pending:null);
  const operation:PendingCheckin={account_id:userId,participation_id:p.id,operation_id:previous?.operation_id||crypto.randomUUID(),operation_type:organizer?'manual':'onsite_code',created_at:previous?.created_at||now};
  setLocalAvailable(saveCheckinRetry(operation));setPending(operation);setRecovered(false);setError('');
  if(!navigator.onLine){if(!organizer)setEvidence('');setError('网络尚未连接，本次签到未发送。恢复网络后请主动重试；现场码需重新填写当前有效的码。');return}
  sending.current=true;setBusy(true);
  try{
   // Evidence exists only in this request and component memory; local recovery contains identifiers only.
   await command('participation.checkin',{id:p.id,operation_id:operation.operation_id,...(organizer?{manual_reason:value}:{code:value})});
   const cleared=clearCheckinRetry(userId,p.id,operation.operation_id);
   if(mounted.current){setPending(null);setEvidence('');setOpen(false);setError(cleared?'':'签到已确认，但浏览器未能清理本地重试记录。下次打开时会依据签到状态再次清理。')}
  }catch(error){if(mounted.current){if(!organizer)setEvidence('');setError('签到结果尚未确认：'+(error as Error).message+'。可刷新核对当前状态，或补充所需信息后使用原操作重试。')}}
  finally{sending.current=false;if(mounted.current)setBusy(false)}
 }
 return <div className="sf-stack">
  <button className="btn" disabled={!ready||busy} onClick={()=>{if(open)setEvidence('');setOpen(!open)}} aria-expanded={open}>{open?'收起签到':pending?'继续待同步签到':'办理签到'}</button>
  {pending&&<Notice tone="warn">{recovered?'已恢复本账户的待同步记录。':'此操作正在等待签到确认。'}首次操作时间：{new Date(pending.created_at).toLocaleString('zh-CN')}。{localAvailable?'本地仅保存操作编号等必要标识，保留 24 小时。':'浏览器未允许保存重试记录，刷新或关闭页面后可能无法恢复原操作编号。'}{recovered?(organizer?'请重新填写现场核对说明，再使用原操作重试。':'请重新获取并填写当前有效的现场码，再使用原操作重试。'):'网络恢复后不会自动补发。'}</Notice>}
  {open&&<form className="sf-form" onSubmit={submit} autoComplete="off" onKeyDown={e=>{if(e.key==='Enter'&&e.nativeEvent.isComposing)e.preventDefault()}}>
   <label className="field"><span className="label">{organizer?'现场核对说明':'现场六位签到码'}</span><input className="input" name={organizer?'manual_reason':'code'} value={evidence} onChange={e=>setEvidence(e.target.value)} required disabled={busy} autoComplete="off" inputMode={organizer?'text':'numeric'} pattern={organizer?undefined:'[0-9]{6}'} maxLength={organizer?1000:6}/><span className="sf-muted">{organizer?'核对说明仅在当前页面暂存，关闭表单或刷新后需重新填写。':'现场码五分钟内有效；刷新或重试时请向现场人员确认当前有效码。'}</span></label>
   <button className="btn btn-primary" disabled={busy||!ready}>{busy?'正在同步…':pending?'使用原操作重试同步':'核验并登记签到'}</button>
  </form>}
  {error&&<Notice tone="warn">{error}</Notice>}
 </div>;
}

function BillingBasis({workspace:w,project:p,command}:{workspace:Item;project:Item;command:Command}) {
 const quotes=(w.quotes||[]).filter((q:Item)=>q.project_id===p.id&&q.quote_type==='customer_sales').flatMap((q:Item)=>[{...q,id:q.current_revision_id},...(q.history||[]).filter((h:Item)=>h.id!==q.current_revision_id).map((h:Item)=>({...h,title:q.title+' · 版本 '+h.version_no}))]).filter((q:Item)=>q.status==='accepted');const [quoteId,setQuoteId]=useState(quotes[0]?.id||''),[lines,setLines]=useState<string[]>([]),[busy,setBusy]=useState(false),[error,setError]=useState(''),[saved,setSaved]=useState(false);const quote=quotes.find((q:Item)=>q.id===quoteId),available=(quote?.lines||[]).filter((l:Item)=>['person','人','pax'].includes(String(l.unit).toLowerCase()));
 async function save(){setBusy(true);setError('');try{await command('participation.billing.confirm',{project_id:p.id,quote_revision_id:quoteId,line_ids:lines});setSaved(true)}catch(e){setError((e as Error).message)}finally{setBusy(false)}}
 return <details><summary>根据已接受报价核对计费人数</summary><div className="sf-form"><p className="sf-muted">选择代表不同计费人群的按人报价行。同一批人的餐饮、交通等重复计价行不能重复计入人数。</p><label className="field"><span className="label">已接受的客户报价</span><select className="select" value={quoteId} onChange={e=>{setQuoteId(e.target.value);setLines([])}}><option value="">请选择已接受报价</option>{quotes.map((q:Item)=><option key={q.id} value={q.id}>{q.title}</option>)}</select></label>{available.map((l:Item)=><label className="sf-actions" key={l.id}><input className="check" type="checkbox" checked={lines.includes(l.id)} onChange={e=>setLines(e.target.checked?[...lines,l.id]:lines.filter(id=>id!==l.id))}/><span>{l.label} · {l.quantity} 人</span></label>)}{!available.length&&<Notice>所选报价尚无可核对的按人计价行。</Notice>}<button className="btn btn-primary" disabled={busy||!lines.length} onClick={save}>{busy?'记录中…':'保存计费人数依据'}</button>{saved&&<Notice tone="ok">已保存独立计费口径，报名和到场人数保持各自记录。</Notice>}{error&&<Notice tone="danger">{error}</Notice>}</div></details>;
}

export function ParticipantFollowup({workspace:w,project:p,user,command}:{workspace:Item;project:Item;user:Item;command:Command}) {
 const manager=user.role==='ops'||user.role==='client'&&(p.created_by===user.id||['owner','editor','client','approver'].includes(p.member_role));const own=(w.participations||[]).filter((r:Item)=>r.project_id===p.id&&(r.account_user_id===user.id||r.registered_by===user.id)&&r.registration_state!=='cancelled');const feedback=(w.feedback||[]).filter((f:Item)=>f.project_id===p.id);const [exportError,setExportError]=useState('');
 useEffect(()=>{pruneCheckinRetries();for(const record of w.participations||[])if(record.attendance_state==='checked_in')clearCheckinRetry(user.id,record.id)},[user.id,w.participations]);
 async function exportFeedback(){try{const file=await command('feedback.export',{project_id:p.id,format:'csv'}),url=URL.createObjectURL(new Blob([file.content],{type:file.mime_type})),link=document.createElement('a');link.href=url;link.download=file.filename;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);setExportError('')}catch(e){setExportError((e as Error).message)}}
 return <><Panel title="参与资料与退改核对">{own.map((r:Item)=><ActionForm key={r.id+r.revision} title={'补充 '+r.name+' 的服务偏好'} action="participation.preferences.save" command={command} base={{id:r.id,expected_revision:r.revision}} fields={[{name:'meal_preference',label:'用餐偏好',type:'select',defaultValue:r.preferences?.meal_preference,options:[{value:'standard',label:'常规餐食'},{value:'vegetarian',label:'素食'},{value:'no_pork',label:'不含猪肉'},{value:'confirm_individually',label:'希望工作人员单独确认'}]},{name:'transport_preference',label:'交通安排',type:'select',defaultValue:r.preferences?.transport_preference,options:[{value:'group',label:'团队接送'},{value:'self',label:'自行到达'}]},{name:'pickup_note',label:'集合位置说明',defaultValue:r.preferences?.pickup_note},{name:'service_note',label:'必要的服务说明',type:'textarea',defaultValue:r.preferences?.service_note,hint:'只填写本次服务必需的信息，证件或病历请走受限资料渠道。'}]} transform={v=>({preferences:v})}/>)}{['ops','finance'].includes(user.role)&&<BillingBasis workspace={w} project={p} command={command}/>}<Records collection="cancellationReviews" rows={(w.cancellationReviews||[]).filter((r:Item)=>r.project_id===p.id)} columns={[{key:'reason',label:'取消说明'},{key:'status',label:'退改核对',render:r=><Badge value={r.status}/>},{key:'resolution',label:'处理结果'}]} actions={r=>user.role==='ops'&&r.status==='open'?<ActionForm title="记录采购退改核对结果" action="participation.cancellation.review" command={command} base={{id:r.id,expected_revision:r.revision}} fields={[{name:'resolution',label:'实际适用规则、费用与后续处理',type:'textarea',required:true},{name:'change_request_id',label:'关联执行变更（适用时）',type:'select',options:(w.change_requests||[]).filter((c:Item)=>c.project_id===p.id).map((c:Item)=>({value:c.id,label:c.title||c.reason||'本项目变更'}))}]} description="此处记录核对结论；实际退改、退款与执行变更仍按对应工作流完成。"/>:null}/></Panel><Panel title="反馈改进与处理结果">{(w.feedbackSummary||[]).filter((s:Item)=>s.project_id===p.id).map((s:Item)=><Notice key={s.type}>{s.type==='internal_survey'?'内部调查':'服务评价'}共 {s.count} 条。{s.breakdown_suppressed?'样本不足五条，不显示评分细分。':'平均评分 '+s.average_rating+' / 5。'}</Notice>)}{manager&&<><button className="btn" onClick={exportFeedback}>导出不含身份关联的反馈</button>{exportError&&<Notice tone="danger">{exportError}</Notice>}<ActionForm title="将反馈转成改进任务" action="feedback.improvement.create" command={command} fields={[{name:'feedback_id',label:'需要跟进的反馈',type:'select',required:true,options:feedback.map((f:Item)=>({value:f.id,label:(f.visibility_mode==='organizer_anonymous'?'匿名反馈':f.display_name||'反馈')+' · '+f.rating+'分 · '+f.body.slice(0,32)}))},{name:'title',label:'明确的改进事项',required:true},{name:'owner_id',label:'改进负责人',type:'select',required:true,options:(w.available_users||[]).filter((u:Item)=>['ops','client'].includes(u.role)||u.id===p.created_by).map((u:Item)=>({value:u.id,label:u.name}))},{name:'due_at',label:'完成期限',type:'date',required:true}]} transform={v=>({...v,due_at:new Date(v.due_at+'T23:59:59+08:00').toISOString()})}/></>}<Records collection="feedbackImprovements" rows={(w.feedbackImprovements||[]).filter((t:Item)=>t.project_id===p.id)} columns={[{key:'title',label:'改进事项'},{key:'owner_id',label:'负责人',render:t=>(w.available_users||[]).find((u:Item)=>u.id===t.owner_id)?.name||'已指派负责人'},{key:'due_at',label:'期限',render:t=>date(t.due_at)},{key:'status',label:'进度',render:t=><Badge value={t.status}/>},{key:'result',label:'改进结果'}]} actions={t=>manager||t.owner_id===user.id?<ActionForm title="更新改进结果" action="feedback.improvement.update" command={command} base={{id:t.id,expected_revision:t.revision}} fields={[{name:'status',label:'当前进度',type:'select',required:true,defaultValue:t.status,options:[{value:'open',label:'待处理'},{value:'in_progress',label:'正在落实'},{value:'done',label:'已完成改进'}]},{name:'result',label:'实际措施与结果',type:'textarea',required:true}]}/>:null}/></Panel><Panel title="投诉处理轨迹">{(w.complaints||[]).filter((c:Item)=>c.project_id===p.id).map((c:Item)=><article className="sf-feedback sf-stack" key={c.id}><strong>{c.ticket_number} · {c.subject}</strong><p className="sf-muted">负责人：{(w.available_users||[]).find((u:Item)=>u.id===c.owner_id)?.name||'项目服务负责人'}</p>{user.role==='ops'&&c.status!=='resolved'&&<ActionForm title="分派或转交处理" action="complaint.assign" command={command} base={{id:c.id,expected_revision:c.revision}} fields={[{name:'owner_id',label:'负责运营',type:'select',required:true,options:(w.available_users||[]).filter((u:Item)=>u.role==='ops').map((u:Item)=>({value:u.id,label:u.name}))},{name:'response',label:'交接说明和处理要求',type:'textarea',required:true}]}/>}<ol>{(w.complaintEvents||[]).filter((e:Item)=>e.complaint_id===c.id).map((e:Item)=><li key={e.id}><span className="sf-muted">{date(e.created_at)} · </span>{e.body}</li>)}</ol></article>)}</Panel></>;
}
