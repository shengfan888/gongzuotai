'use client';
import {useEffect,useRef,useState,type FormEvent} from 'react';
import {PageHead,Panel,Notice,Empty,Records,roleNames,type Item} from './ui';
import {ProjectSelection} from './list-pagination';
import './chat-collaboration.css';

const channels:Record<string,string>={'weixin.clawbot':'微信 ClawBot','wecom.kf':'微信客服','wecom.archive':'会话存档','wecom.state':'企微日程与审批'};
const tools:Record<string,string>={'project.summary':'查看项目摘要','task.status':'查看任务状态','task.create':'创建待办','calendar.status':'查看日程状态','approval.status':'查看审批状态'};
const states:Record<string,string>={awaiting_confirmation:'等待本人确认',queued:'已排队',running:'正在执行',succeeded:'工作台已执行',failed:'执行失败',unknown:'结果待核对',cancelled:'已取消'};
const delivery:Record<string,string>={pending:'等待发送',sending:'正在请求平台',provider_accepted:'平台已受理，未验证送达',failed:'发送失败',unknown:'发送结果未知，已停止自动重发',waiting_user:'等待用户再次查询',blocked:'暂不能发送',workbench_only:'结果保留在工作台'};
const fields:Record<string,string>={project_id:'项目编号',task_id:'任务编号',source_id:'企微来源编号',title:'任务标题',description:'任务说明',acceptance_criteria:'验收要求'};
const timestamp=(value:unknown)=>value?new Date(typeof value==='number'?value:String(value)).toLocaleString('zh-CN',{hour12:false}):'尚无记录';
async function api(path:string,body?:unknown,signal?:AbortSignal){
  const r=await fetch('/api/v1/'+path,{method:body===undefined?'GET':'POST',headers:body===undefined?undefined:{'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),cache:'no-store',signal:signal||AbortSignal.timeout(15000)});
  const b=await r.json();if(!r.ok)throw new Error(b.error?.message||'暂未完成，请刷新后重试。');return b.data;
}
function useRemote(path:string|null,version:number){
  const [value,setValue]=useState<{path:string|null;data:any;error:string;loading:boolean}>({path,data:null,error:'',loading:!!path});
  useEffect(()=>{
    if(!path){setValue({path,data:null,error:'',loading:false});return;}
    let active=true,busy=false;let request:AbortController|null=null;
    setValue(v=>v.path===path?{...v,loading:v.data===null}:{path,data:null,error:'',loading:true});
    const load=async()=>{if(busy||!active)return;busy=true;request=new AbortController();const timeout=setTimeout(()=>request?.abort(),15000);
      try{const data=await api(path,undefined,request.signal);if(active)setValue({path,data,error:'',loading:false});}
      catch(e){if(active)setValue(v=>({...v,error:(e as Error).message,loading:false}));}finally{busy=false;clearTimeout(timeout);}
    };
    void load();const timer=setInterval(()=>{if(document.visibilityState==='visible')void load();},8000);
    return()=>{active=false;clearInterval(timer);request?.abort();};
  },[path,version]);return value.path===path?value:{path,data:null,error:'',loading:!!path};
}
function ReadState({remote}:{remote:{data:any;error:string;loading:boolean}}){return <>{remote.loading&&<p role="status">正在读取…</p>}{remote.error&&<Notice tone="danger">{remote.error} {remote.data&&'下方保留上次读取的记录，可能尚未更新。'}请点击“刷新聊天状态”重试。</Notice>}</>;}

export function ChatCollaboration({user,project}:{user:Item;project?:Item}){
  const [version,setVersion]=useState(0),[busy,setBusy]=useState(''),[error,setError]=useState(''),[feedback,setFeedback]=useState(''),[noticeSection,setNoticeSection]=useState('');
  const busyRef=useRef(false),[connection,setConnection]=useState(''),[challenge,setChallenge]=useState<Item|null>(null),[copied,setCopied]=useState(false);
  const [reviewed,setReviewed]=useState<Record<string,boolean>>({}),[filter,setFilter]=useState('all');
  const [sourceConnection,setSourceConnection]=useState(''),[kind,setKind]=useState('calendar'),[sourceId,setSourceId]=useState(''),[interval,setIntervalValue]=useState('300');
  const [oauth,setOauth]=useState<{code:string;state:string}|null>(null);
  const bindings=useRemote('chat-bindings',version),operations=useRemote('chat-operations',version),wecom=useRemote('wecom/binding',version),health=useRemote('chat-agent-status',version);
  const external=useRemote(project?'chat-states?project_id='+encodeURIComponent(project.id):null,version);
  const data=bindings.data||{},connections:Item[]=data.connections||[],chatConnections=connections.filter(c=>c.channel!=='wecom.state');
  const selected=chatConnections.find(c=>c.id===connection),canManage=!user.is_demo&&user.role==='ops'&&user.permissions?.includes('integration.wecom.manage');
  useEffect(()=>{const q=new URLSearchParams(location.search),code=q.get('code'),state=q.get('state');if(code&&state)setOauth({code,state});},[]);
  async function run(key:string,fn:()=>Promise<void>){if(busyRef.current)return;busyRef.current=true;setNoticeSection(document.activeElement?.closest('[data-section-title]')?.id||'');setBusy(key);setError('');setFeedback('');try{await fn();setVersion(v=>v+1);}catch(e){setError((e as Error).message);}finally{busyRef.current=false;setBusy('');}}
  const feedbackFor=(section:string)=>noticeSection===section?<>{error&&<Notice tone="danger">{error} 输入内容已保留；如结果待核对，请先刷新状态。</Notice>}{feedback&&<Notice tone="ok">{feedback}</Notice>}</>:null;
  const buttonText=(key:string,label:string)=>busy===key?'处理中…':label;
  const commandDisabled=!!busy||user.is_demo||!selected?.commands_enabled||!selected?.collection_enabled;
  const sourceName=(id:string)=>connections.find(c=>c.id===id)?.name||id;
  async function start(e:FormEvent){e.preventDefault();await run('binding-start',async()=>{const result=await api('chat-bindings/start',{connection_id:connection});setChallenge({...result,expires_at:Date.now()+result.expires_in*1000});setCopied(false);setFeedback('绑定口令已生成。请在本人聊天中发送，再回此页核对并确认。');});}
  async function link(e:FormEvent){e.preventDefault();await run('state-link',async()=>{await api('chat-states/link',{connection_id:sourceConnection,kind,source_id:sourceId.trim(),project_id:project!.id,interval_seconds:Number(interval)});setSourceId('');setFeedback('来源已关联并进入同步队列；读取成功后显示企微状态。');});}
  async function configure(row:Item,change:Item){await run('sync-'+row.source_id,async()=>{await api('chat-states/configure',{connection_id:row.connection_id,kind:row.kind,source_id:row.source_id,expected_revision:row.revision,...change});setFeedback(change.enabled===false?'已暂停此项同步，保留上次记录。':'已进入同步队列，请等待企微回读结果。');});}
  const rows:Item[]=(operations.data||[]).filter((r:Item)=>filter==='all'||filter==='review'&&r.state==='awaiting_confirmation'||filter==='attention'&&['failed','unknown'].includes(r.state));
  return <div className="sf-stack sf-chat-page">
    <PageHead title="聊天协作" description="绑定本人聊天身份，核对指令，查看工作台执行与企微同步状态。"><button className="btn" disabled={!!busy} onClick={()=>setVersion(v=>v+1)}>刷新聊天状态</button></PageHead>
    {feedbackFor('')}
    <Panel id="chat-connections" title="连接状态" description="配置、进程运行、上游受理和实际送达分别显示。">
      <ReadState remote={bindings}/><ReadState remote={health}/>
      {bindings.data&&!connections.length?<Empty title="还没有登记连接" text="请由管理员配置 ClawBot、客服及企微状态来源。存档备案完成前可保持存档关闭。"/>:<Records rows={connections} columns={[{key:'name',label:'连接'},{key:'channel',label:'用途',render:r=>channels[r.channel]||r.channel},{key:'enabled',label:'当前开放',render:r=>r.channel==='wecom.state'?(r.state_sync_enabled?'允许状态同步':'状态同步未启用'):(r.collection_enabled?'采集已配置':'采集未启用')+'；'+(r.commands_enabled?'指令已配置':'指令未启用')}]} empty="正在读取连接"/>}
      {health.data&&!health.data.reachable&&<Notice tone="warn">{health.data.reason}。工作台仍保留已同步的操作记录。</Notice>}
      {health.data?.reachable&&<p className="sf-muted">独立聊天服务可达。{!health.data.agents?.length&&'本人绑定尚无 Agent 运行记录。'}</p>}
      {(health.data?.agents||[]).map((a:Item)=><p key={a.connection_id+':'+a.peer_id} className="sf-chat-text">{sourceName(a.connection_id)} · {a.mode==='rules'?'规则指令模式':'模型规划模式'} · {Date.now()-Date.parse(a.last_seen_at)>60000?'运行心跳已过期':a.status==='degraded'?'运行异常':a.status==='working'?'正在规划':'正在等待指令'} · 最近心跳 {timestamp(a.last_seen_at)}{a.error_code?'（'+a.error_code+'）':''}</p>)}
    </Panel>
    <Panel id="chat-binding" title="本人聊天绑定" description="先在聊天发送一次性口令，再回工作台确认实际聊天账号。绑定不会增加业务权限。">
      {feedbackFor('chat-binding')}
      {user.is_demo&&<Notice tone="warn">演示身份不能绑定真实聊天账号。请使用本人正式账户。</Notice>}
      <p>聊天使用账号主工作身份：<strong>{roleNames[data.chat_work_identity?.role]||'读取中'}</strong>。当前页面身份：{roleNames[user.role]||user.role}。</p>
      {data.chat_work_identity?.role&&data.chat_work_identity.role!==user.role&&<Notice tone="warn">查看或确认聊天操作时，请先切换到上述主工作身份。</Notice>}
      <form className="sf-form" onSubmit={start} onKeyDown={e=>{if(e.key==='Enter'&&e.nativeEvent.isComposing)e.preventDefault();}}>
        <label className="field"><span className="label">绑定入口</span><select className="select" value={connection} onChange={e=>setConnection(e.target.value)} required><option value="">请选择聊天连接</option>{chatConnections.map(c=><option key={c.id} value={c.id}>{c.name} · {channels[c.channel]}</option>)}</select></label>
        {selected&&(!selected.commands_enabled||!selected.collection_enabled)&&<p className="hint">此入口尚未同时开放采集和指令，暂不能发起绑定。</p>}
        <button className="btn btn-primary" disabled={commandDisabled}>{buttonText('binding-start','生成绑定口令')}</button>
      </form>
      {challenge&&Date.now()<challenge.expires_at&&<div className="sf-stack"><label className="field"><span className="label">在本人聊天中发送以下完整口令</span><textarea className="textarea sf-chat-text" aria-label="绑定口令" readOnly value={challenge.command} rows={3}/></label><div className="sf-actions"><button className="btn" onClick={async()=>{try{await navigator.clipboard.writeText(challenge.command);setCopied(true);}catch{setNoticeSection('chat-binding');setFeedback('');setError('未能自动复制，请选中上方完整口令手动复制。');}}}>{copied?'口令已复制':'复制绑定口令'}</button><span className="sf-muted">到期时间 {timestamp(challenge.expires_at)}；不要转发给他人。</span></div></div>}
      {(data.challenges||[]).filter((c:Item)=>['pending','claimed'].includes(c.status)).map((c:Item)=><div className="sf-chat-record" key={c.id}><h3>{sourceName(c.connection_id)} · {c.status==='claimed'?'等待工作台确认':'等待聊天回传'}</h3><p>到期时间 {timestamp(c.expires_at)}</p>{c.status==='claimed'&&<><p className="sf-chat-text">实际聊天账号：<strong>{c.peer_id}</strong></p><label className="sf-actions"><input type="checkbox" className="check" checked={!!reviewed[c.id+':'+c.peer_id]} onChange={e=>setReviewed(v=>({...v,[c.id+':'+c.peer_id]:e.target.checked}))}/><span>已核对，这是本人聊天账号，并使用上方主工作身份。</span></label><button className="btn btn-primary" disabled={!!busy||!reviewed[c.id+':'+c.peer_id]||user.is_demo} onClick={()=>run(c.id,async()=>{await api('chat-bindings/confirm',{id:c.id,expected_peer_id:c.peer_id});setChallenge(null);setFeedback('本人聊天身份已绑定，可在该会话发起授权范围内的指令。');})}>{buttonText(c.id,'确认本人绑定')}</button></>}<button className="btn" disabled={!!busy||user.is_demo} onClick={()=>run('cancel-'+c.id,async()=>{await api('chat-bindings/cancel',{id:c.id});if(challenge?.id===c.id)setChallenge(null);setFeedback('本次绑定口令已作废。');})}>作废此次口令</button></div>)}
      <Records rows={data.bindings||[]} columns={[{key:'connection_id',label:'聊天入口',render:r=>sourceName(r.connection_id)},{key:'peer_id',label:'本人聊天账号',render:r=><span className="sf-chat-text">{r.peer_id}</span>},{key:'status',label:'绑定状态',render:r=>r.revoked_at?'已解除':'已绑定'},{key:'verified_at',label:'验证时间',render:r=>timestamp(r.verified_at)}]} empty="尚未绑定聊天账号" actions={r=><button className="btn" disabled={!!busy||!!r.revoked_at||user.is_demo} onClick={()=>run('revoke-'+r.peer_id,async()=>{await api('chat-bindings/revoke',{connection_id:r.connection_id,peer_id:r.peer_id,author_kind:r.author_kind});setFeedback('绑定已解除，尚未执行的指令不能再沿用该授权。');})}>解除绑定</button>}/>
    </Panel>
    <Panel id="wecom-identity" title="企微成员身份" description="用于核实企业成员身份。企微身份与个人微信绑定分别管理。">
      {feedbackFor('wecom-identity')}
      <ReadState remote={wecom}/>
      {wecom.data?.configured!=='configured_unverified'&&<Notice tone="warn">企微身份授权尚未配置。请由管理员登记应用和回跳地址，再从企业微信内打开本页。</Notice>}
      <button className="btn" disabled={!!busy||user.is_demo||wecom.data?.configured!=='configured_unverified'} onClick={()=>run('wecom-start',async()=>{const result=await api('wecom/binding/start',{});const u=new URL(result.authorization_url);if(u.origin!=='https://open.weixin.qq.com')throw Error('授权地址无法核验。');location.assign(u.toString());})}>{buttonText('wecom-start','前往企微验证身份')}</button>
      {oauth&&<button className="btn btn-primary" disabled={!!busy||user.is_demo} onClick={()=>run('wecom-complete',async()=>{await api('wecom/binding/complete',oauth);const u=new URL(location.href);u.searchParams.delete('code');u.searchParams.delete('state');history.replaceState(null,'',u);setOauth(null);setFeedback('企微成员身份已验证。');})}>{buttonText('wecom-complete','完成企微身份验证')}</button>}
      <Records rows={wecom.data?.identities||[]} columns={[{key:'corp_id',label:'企业标识'},{key:'wecom_userid',label:'成员标识'},{key:'verified_at',label:'验证时间',render:r=>timestamp(r.verified_at)}]} empty="尚无已验证的企微成员身份" actions={r=><span className="sf-action-wrap"><button className="btn" disabled={!!busy||user.is_demo||r.corp_id!==wecom.data?.current_corp_id} onClick={()=>run('wecom-revoke',async()=>{await api('wecom/binding/revoke',{});setFeedback('当前企微应用的身份绑定已解除。');})}>解除企微绑定</button>{r.corp_id!==wecom.data?.current_corp_id&&<span className="hint">此企业不属于当前配置的企微应用。</span>}</span>}/>
    </Panel>
    <Panel id="chat-operations" title="聊天指令" description="先核对目标、参数和验收要求，再确认执行。显示本人当前工作身份可访问的最近 100 条操作。">
      {feedbackFor('chat-operations')}
      <ReadState remote={operations}/>
      <label className="field"><span className="label">筛选操作</span><select className="select" value={filter} onChange={e=>setFilter(e.target.value)}><option value="all">全部操作</option><option value="review">等待本人确认</option><option value="attention">失败或结果待核对</option></select></label>
      {!rows.length&&!operations.loading&&<Empty title="当前没有符合条件的指令" text="绑定后，在 ClawBot 中说明项目和所需操作，或发送明确的 /工作台 指令。符合权限的草稿会显示在这里。"/>}
      {rows.map(r=>{const expired=r.expires_at&&Date.parse(r.expires_at)<=Date.now(),reviewKey=r.id+':'+r.revision;return <article className="sf-chat-record" key={r.id} aria-label={(tools[r.call.tool]||r.call.tool)+' '+r.id}>
        <div className="sf-actions"><h3>{tools[r.call.tool]||r.call.tool}</h3><span className="badge">{states[r.state]||r.state}{expired&&r.state==='awaiting_confirmation'?' · 已过期':''}</span></div>
        <p className="sf-muted">来源 {sourceName(r.connection_id)} · 最近更新 {timestamp(r.updated_at)}</p>
        <dl className="sf-detail-list">{Object.entries(r.call.input).map(([key,value])=><div className="sf-chat-field" key={key}><dt>{fields[key]||key}</dt><dd className="sf-chat-text">{String(value||'无')}</dd></div>)}</dl>
        <p className="sf-chat-text">{r.summary===r.state?(states[r.state]||r.state):r.summary}</p>
        {(r.delivery||[]).map((d:Item,i:number)=><p key={i} className="sf-chat-text">{d.phase==='draft'?'草稿回复':d.phase==='result'?'执行结果回复':'状态回复'}：{delivery[d.state]||d.state}{d.error_code?'（'+d.error_code+'）':''}</p>)}
        {r.state==='unknown'&&<Notice tone="warn">不能确认远端是否已执行。请核对工作台业务记录后由管理员处理，勿重复创建同一事项。</Notice>}
        {r.state==='awaiting_confirmation'&&<><p>确认有效期至 {timestamp(r.expires_at)}。{expired?'已过期，请从聊天重新发起。':'请核对上述完整参数。'}</p><label className="sf-actions"><input className="check" type="checkbox" checked={!!reviewed[reviewKey]} onChange={e=>setReviewed(v=>({...v,[reviewKey]:e.target.checked}))} disabled={!!expired}/><span>已核对本条操作的目标、参数及验收要求。</span></label><button className="btn btn-primary" disabled={!!busy||!!expired||!reviewed[reviewKey]||!data.control_configured} onClick={()=>run(r.id,async()=>{await api('chat-operations/control',{id:r.id,action:'confirm',expected_revision:r.revision});setFeedback('确认请求已受理；实际执行结果以本条操作更新为准。');})}>{buttonText(r.id,'确认并执行此操作')}</button>{!data.control_configured&&<p className="hint">独立聊天服务尚未配置，暂不能确认或取消操作。</p>}</>}
        {['awaiting_confirmation','queued'].includes(r.state)&&<button className="btn" disabled={!!busy||!data.control_configured} onClick={()=>run('cancel-'+r.id,async()=>{await api('chat-operations/control',{id:r.id,action:'cancel',expected_revision:r.revision});setFeedback('已请求取消，请以操作状态更新为准。');})}>取消此操作</button>}
        <details><summary>查看操作编号与聊天指令</summary><p className="sf-chat-text">{r.id}</p><p className="sf-chat-text">/工作台 进度 {r.id}</p></details>
      </article>;})}
    </Panel>
    <Panel id="chat-states" title="日程与审批同步" description="关联企微来源后定期读取状态；失败保留上次结果。审批状态不会自动改变付款、合同或项目阶段。">
      {feedbackFor('chat-states')}
      <ProjectSelection selected={project} path="/work/chat"/>
      {!project?<Empty title="先选择授权项目" text="日程和审批按项目关联与授权，选择后查看同步记录。"/>:<>
        <p>当前项目：<strong>{project.name}</strong></p><ReadState remote={external}/>
        {canManage?<form className="sf-form" onSubmit={link} onKeyDown={e=>{if(e.key==='Enter'&&e.nativeEvent.isComposing)e.preventDefault();}}><h3>关联企微来源</h3><label className="field"><span className="label">企微状态连接</span><select className="select" required value={sourceConnection} onChange={e=>setSourceConnection(e.target.value)}><option value="">请选择状态来源</option>{connections.filter(c=>c.state_capable).map(c=><option key={c.id} value={c.id}>{c.name}</option>)}</select></label><label className="field"><span className="label">来源类型</span><select className="select" value={kind} onChange={e=>setKind(e.target.value)}><option value="calendar">日程</option><option value="approval">审批</option></select></label><label className="field"><span className="label">{kind==='calendar'?'企微日程 ID':'企微审批单号'}</span><input className="input" required maxLength={256} value={sourceId} onChange={e=>setSourceId(e.target.value)}/></label><label className="field"><span className="label">回读间隔（秒）</span><input className="input" type="number" min={60} max={86400} required value={interval} onChange={e=>setIntervalValue(e.target.value)}/><span className="hint">默认 300 秒；允许 60 至 86400 秒。失败时自动延长等待时间。</span></label><button className="btn btn-primary" disabled={!!busy||!sourceConnection}>{buttonText('state-link','关联并加入同步')}</button></form>:<p className="sf-muted">当前身份可查看授权状态；新增、暂停及重试由有企微集成权限的运营处理。</p>}
        {external.data&&!external.data.length&&<Empty title="此项目还没有关联来源" text="关联已授权的日程 ID 或审批单号后开始回读，不会自动导入企业全部记录。"/>}
        {(external.data||[]).map((r:Item)=>{const enabled=connections.find(c=>c.id===r.connection_id)?.state_sync_enabled;return <article className="sf-chat-record" key={r.connection_id+r.kind+r.source_id}><h3>{r.kind==='calendar'?'日程':'审批'} · {r.source_snapshot?.title||r.source_id}</h3><p className="sf-chat-text">{sourceName(r.connection_id)} · {r.source_id}</p><p>企微源状态：{r.source_status===null?'尚未读取':r.kind==='approval'?({'1':'审批中','2':'已通过','3':'已驳回','4':'已撤销'} as Record<string,string>)[r.source_status]||'状态 '+r.source_status:r.source_status==='observed'?'已读取日程（上游未返回整体状态）':({'0':'正常','1':'已取消'} as Record<string,string>)[r.source_status]||'状态 '+r.source_status}</p>{r.source_snapshot?.start_at&&<p>日程时间：{timestamp(r.source_snapshot.start_at)} — {timestamp(r.source_snapshot.end_at)}</p>}<p>最近成功读取：{timestamp(r.observed_at)}；最近尝试：{timestamp(r.last_attempt_at)}</p><p>同步：{!r.sync_enabled?'已暂停':!enabled?'连接尚未开放状态同步':r.sync_status==='syncing'?'正在读取':r.sync_status==='failed'?'读取失败，等待重试':r.sync_status==='synced'?'已同步，等待下次回读':'等待首次或再次回读'} · 间隔 {r.interval_seconds} 秒</p>{r.last_error&&<Notice tone="warn">{r.last_error}。上次状态保留；请检查来源权限和应用配置。记录查询不到不等于日程已取消或审批已删除。</Notice>}{r.observed_at&&Date.now()-Date.parse(r.observed_at)>r.interval_seconds*2000&&<Notice tone="warn">上次成功读取已超过两个同步周期，此状态可能已变化。</Notice>}{canManage&&<div className="sf-actions"><button className="btn" disabled={!!busy||!r.sync_enabled||!enabled} onClick={()=>configure(r,{run_now:true})}>立即同步</button><button className="btn" disabled={!!busy} onClick={()=>configure(r,{enabled:!r.sync_enabled})}>{r.sync_enabled?'暂停同步':'恢复同步'}</button></div>}</article>;})}
      </>}
    </Panel>
    <Panel id="chat-archive-reserved" title="会话存档接入口" description="备案及席位生效后接入同一套来源记录、发言人授权和执行回执。"><p>当前保留解密后记录接入口。可接收授权群聊和私聊记录；原群回复能力不由存档提供。日程、审批和 ClawBot 不依赖此入口启用。</p></Panel>
  </div>;
}
