'use client';
import {useEffect,useState} from 'react';
import {useEntityList} from './list-pagination';
import Link from 'next/link';
import {type Item,type Command,PageHead,Empty,Notice,ActionButton} from './ui';
import {DiscussionView,ContentReportForm} from './content-community';
import {PublicDetails} from './public-details';
import {PublicationPhotos,ShareTools} from './content-sharing';
export function PublicCase({workspace,path,user,command}:{workspace:Item;path:string;user:Item|null;command:Command}){
 const id=path.split('/')[2],shared=path.startsWith('/s/'),[share,setShare]=useState<Item|null>(null),[loading,setLoading]=useState(shared),[error,setError]=useState('');
 useEffect(()=>{const referral=new URLSearchParams(window.location.search).get('ref');if(!referral)return;fetch('/api/v1/referrals/visit',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({referral_id:referral})}).catch(()=>{});},[path]);
 useEffect(()=>{if(!shared)return;let active=true;setLoading(!share);fetch('/api/v1/share/'+encodeURIComponent(id),{cache:'no-store'}).then(async r=>{const body=await r.json();if(!r.ok)throw new Error(body.error?.message||'这份分享暂不可访问。');if(active){setShare(body.data);setError('')}}).catch(e=>{if(active){setShare(null);setError(e.message)}}).finally(()=>{if(active)setLoading(false)});return()=>{active=false}},[shared,id,workspace.publications]);
 const detail=useEntityList('publications',{projectId:null,filters:{id,view:'public'},enabled:!shared}),publication=shared?share:detail.items[0];
 if(loading||!shared&&detail.busy)return <div className="skeleton sf-skeleton-block"/>;
 if(!publication)return <Empty title="这份分享暂不可访问" text={error||detail.error||'内容可能尚未公开、授权已撤回，或链接已经失效。'}><Link className="btn" href="/templates">浏览公开方案</Link></Empty>;
 const reactions=(workspace.favorites||[]).filter((f:Item)=>f.publication_id===publication.id),favorite=reactions.some((f:Item)=>f.kind==='favorite'),liked=reactions.some((f:Item)=>f.kind==='like');
 const freshest=(workspace.publications||[]).find((p:Item)=>p.id===publication.id)||publication;
 return <div className="sf-stack"><PageHead title={publication.title} description={publication.summary}/>{publication.is_demo&&<Notice>此为演示案例，用于体验分享流程，不代表真实履约记录。</Notice>}<PublicDetails item={publication}/><PublicationPhotos publication={publication}/><article className="sf-report-paper">{(publication.body||[]).map((s:Item,i:number)=><section key={i}><h3>{s.heading}</h3><p className="sf-preserve">{s.body}</p></section>)}</article><div className="sf-actions"><span className="sf-muted">{freshest.like_count||0} 次喜欢 · {freshest.favorite_count||0} 次收藏</span>{user?<><ActionButton action="publication.favorite" payload={{id:publication.id,active:!favorite}} command={command}>{favorite?'取消收藏':'收藏案例'}</ActionButton><ActionButton action="publication.reaction" payload={{id:publication.id,active:!liked}} command={command}>{liked?'取消喜欢':'喜欢这个安排'}</ActionButton><ContentReportForm type="publication" id={publication.id} command={command}/></>:<Link className="btn" href={'/login?return_to='+encodeURIComponent(path)}>登录后收藏或提问</Link>}<Link className="btn btn-primary" href={'/requirements/new?publication_id='+publication.id+'&business_line='+publication.business_line}>开始类似定制</Link></div><ShareTools key={publication.id} publication={publication} user={user} command={command}/><DiscussionView workspace={workspace} user={user} command={command} publicationId={publication.id}/></div>;
}
