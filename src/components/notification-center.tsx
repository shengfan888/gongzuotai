'use client';
import {useEffect,useState} from 'react';
import {ActionButton,ActionForm,Command,Item,Notice,Panel,Records,date} from './ui';
const names:Record<string,string>={sms:'短信',email:'邮箱',wechat:'微信'};
const states:Record<string,string>={queued:'排队中',sending:'正在请求渠道',retry:'等待重试',accepted:'渠道已受理',delivered:'渠道报告已送达',failed:'未完成',manual_required:'需要人工跟进',cancelled:'已取消',running:'正在申请验证',pending:'等待本人验证',verified:'已验证',expired:'已过期',revoked:'已解绑'};
export function NotificationCenter({command,userId}:{command:Command;userId:string}){
 const [data,setData]=useState<Item|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[cursors,setCursors]=useState<string[]>(['']),[page,setPage]=useState(0);
 async function load(cursor=cursors[page]){setBusy(true);setError('');try{const r=await fetch('/api/v1/notifications'+(cursor?'?cursor='+encodeURIComponent(cursor):''),{cache:'no-store'}),b=await r.json();if(!r.ok)throw new Error(b.error?.message||'通知记录暂不可读取。');setData(b.data)}catch(e){setError((e as Error).message)}finally{setBusy(false)}}
 useEffect(()=>{void load(cursors[page])},[userId,page]);
 const run:Command=async(a,p)=>{const r=await command(a,p);await load();return r};
 return <Panel title="通知渠道与送达记录" description="自行选择接收渠道。活动提醒还需要同意活动通知用途；渠道送达与本人确认收到分别记录。">
  {error&&<Notice tone="danger">{error}</Notice>}
  {!data?<p className="sf-muted">正在读取通知设置…</p>:<div className="sf-stack">
   {!data.configured&&<Notice>业务通知渠道尚未配置。可以保存接收偏好，当前通知由工作人员人工跟进。</Notice>}
   {Object.entries(names).map(([channel,label])=>{const pref=data.preferences.find((p:Item)=>p.channel===channel),bound=data.bindings.find((b:Item)=>b.channel===channel&&b.status==='verified');return <div key={channel} className="sf-progress-row"><div><strong>{label}</strong><p className="sf-muted">{pref?.enabled?'已开启':'已关闭'} · {channel==='sms'?(data.phone_verified?'使用已验证手机号':'请先验证账户手机号'):bound?'接收账号已验证':'接收账号待验证'}</p></div><ActionButton command={run} action="notification.preference.save" payload={{channel,enabled:!pref?.enabled,expected_revision:pref?.revision??0}}>{pref?.enabled?'关闭'+label:'开启'+label}</ActionButton></div>})}
   {data.configured&&<div className="sf-actions"><ActionForm title="验证接收邮箱" action="notification.binding.request" command={run} base={{channel:'email'}} fields={[{name:'email',label:'本人接收邮箱',type:'email',required:true}]} buttonLabel="发送验证请求"/><ActionButton command={run} action="notification.binding.request" payload={{channel:'wechat'}}>申请绑定微信</ActionButton></div>}
   {data.bindings.length>0&&<Records rows={data.bindings} columns={[{key:'channel',label:'验证渠道',render:r=>names[r.channel]},{key:'status',label:'验证状态',render:r=>states[r.status]||r.status},{key:'last_error',label:'办理提示'}]} actions={r=><>{r.verification_url&&r.status==='pending'&&<a className="btn" href={r.verification_url} target="_blank" rel="noreferrer">前往渠道验证</a>}{['queued','running','pending','verified'].includes(r.status)&&<ActionButton command={run} action="notification.binding.revoke" payload={{id:r.id}}>解除此绑定</ActionButton>}</>}/>}
   <Records rows={data.jobs} columns={[{key:'created_at',label:'提醒时间',render:r=>date(r.created_at)},{key:'channel',label:'渠道',render:r=>names[r.channel]},{key:'status',label:'送达状态',render:r=>states[r.status]||r.status},{key:'last_error',label:'处理说明'}]} actions={r=>['failed','manual_required'].includes(r.status)&&data.configured?<ActionButton command={run} action="notification.retry" payload={{id:r.id,expected_revision:r.revision}}>重新请求发送</ActionButton>:null}/>
   <div className="sf-actions"><button className="btn" disabled={busy||page===0} onClick={()=>setPage(page-1)}>上一页</button><span className="sf-muted">第 {page+1} 页</span><button className="btn" disabled={busy||!data.next_cursor} onClick={()=>{setCursors([...cursors.slice(0,page+1),data.next_cursor]);setPage(page+1)}}>下一页</button><button className="btn" disabled={busy} onClick={()=>load()}>{busy?'更新中…':'刷新送达状态'}</button></div>
  </div>}
 </Panel>
}
