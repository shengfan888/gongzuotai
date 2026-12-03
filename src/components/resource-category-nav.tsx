'use client';
import {useEffect,useState} from 'react';
import {type Item,Notice} from './ui';

export function ResourceCategoryNav({view,filters={},value,onChange,locked=false}:{view:'public'|'management';filters?:Record<string,string|number|boolean|undefined>;value:string;onChange:(value:string)=>void;locked?:boolean}){
 const [data,setData]=useState<Item|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[retry,setRetry]=useState(0);
 const query=JSON.stringify({...filters,view,category:value||undefined});
 useEffect(()=>{const abort=new AbortController();setBusy(true);setError('');fetch('/api/v1/resources/catalog?'+new URLSearchParams({filters:query}),{signal:abort.signal,cache:'no-store'}).then(async response=>{const result=await response.json();if(!response.ok)throw Error(result.error?.message||'分类暂不可用。');if(!abort.signal.aborted)setData(result.data)}).catch(e=>{if(!abort.signal.aborted){setError(e.message);setData(null)}}).finally(()=>{if(!abort.signal.aborted)setBusy(false)});return()=>abort.abort()},[query,retry]);
 return <div className="sf-stack"><nav className="sf-actions" aria-label="资源分类快速选择" aria-busy={busy}><button type="button" className={'btn '+(!value?'btn-primary':'')} aria-pressed={!value} disabled={locked} onClick={()=>onChange('')}>全部类别</button>{data?.categories?.map((category:Item)=><button type="button" className={'btn '+(value===category.code?'btn-primary':'')} key={category.code} aria-pressed={value===category.code} disabled={locked&&value!==category.code} onClick={()=>onChange(category.code)}>{category.label}（{category.count}）</button>)}</nav>{busy&&<p role="status" className="sf-muted">正在更新授权范围内的分类数量…</p>}{locked&&<p className="sf-muted">替换时固定为原资源类别；退出替换后可选择其他类别。</p>}{error&&<Notice tone="danger">{error} <button type="button" className="btn" onClick={()=>setRetry(v=>v+1)}>重新读取分类</button></Notice>}</div>;
}
