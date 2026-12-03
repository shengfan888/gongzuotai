'use client';
import {createContext,useContext,useEffect,useMemo,useState,type ReactNode} from 'react';
import {useSearchParams} from 'next/navigation';
import type {ListFilters,ListPage} from '@/lib/list-contract';

type Item=Record<string,any>;
const Context=createContext<{workspace:Item;projectId?:string}>({workspace:{}});
export function ListProvider({workspace,projectId,children}:{workspace:Item;projectId?:string;children:ReactNode}){return <Context.Provider value={useMemo(()=>({workspace,projectId}),[workspace,projectId])}>{children}</Context.Provider>}
const blankPage:ListPage={total:0,limit:20,has_more:false,next_cursor:null,start:0,end:0};
export function useEntityList(entity:string,{initialRows=[],filters={},projectId,enabled=true}:{initialRows?:Item[];filters?:ListFilters;projectId?:string|null;enabled?:boolean}={}){
 const context=useContext(Context),project=projectId===null?undefined:projectId??context.projectId;
 const filterText=JSON.stringify(Object.fromEntries(Object.entries(filters).filter(([,v])=>v!==undefined&&v!==''))),base=entity+'|'+(project||'')+'|'+filterText;
 const [navigation,setNavigation]=useState<{base:string;cursors:(string|undefined)[];limit:number}>({base,cursors:[undefined],limit:20}),[attempt,setAttempt]=useState(0);
 const current=navigation.base===base?navigation:{base,cursors:[undefined],limit:navigation.limit};const cursor=current.cursors.at(-1),key=base+'|'+current.limit+'|'+(cursor||'');
 const [result,setResult]=useState<{key:string;items:Item[];page:ListPage;busy:boolean;error:string}>({key:'',items:[],page:blankPage,busy:false,error:''});
 useEffect(()=>{
  if(!entity||!enabled)return;
  const seed=context.workspace._pagination?.[entity];
  if(!cursor&&current.limit===20&&attempt===0&&filterText==='{}'&&seed&&initialRows.length===Math.min(seed.total,seed.limit)){setResult({key,items:initialRows,page:seed,busy:false,error:''});return}
  let disposed=false,timedOut=false;const controller=new AbortController(),timer=window.setTimeout(()=>{timedOut=true;controller.abort()},45000);
  setResult(previous=>({...previous,key,items:previous.key===key?previous.items:[],page:previous.key===key?previous.page:{...blankPage,limit:current.limit},busy:true,error:''}));
  const params=new URLSearchParams({limit:String(current.limit),filters:filterText});if(project)params.set('project_id',project);if(cursor)params.set('cursor',cursor);
  fetch('/api/v1/lists/'+encodeURIComponent(entity)+'?'+params,{cache:'no-store',signal:controller.signal}).then(async response=>{const body=await response.json();if(!response.ok)throw new Error(body.error?.message||'列表暂未载入，请重试。');return body.data}).then(data=>{if(!disposed)setResult({key,items:data.items||[],page:data.page||blankPage,busy:false,error:''})}).catch(error=>{if(disposed)return;setResult(previous=>({...previous,key,busy:false,error:timedOut?'读取超时，可重试当前页。':error.message||'列表暂未载入，请重试。'}))}).finally(()=>window.clearTimeout(timer));
  return()=>{disposed=true;window.clearTimeout(timer);controller.abort()};
 },[entity,enabled,key,attempt,context.workspace]);
 const active=result.key===key?result:null;const fallback=context.workspace._pagination?.[entity];
 const initial=(!cursor&&Object.keys(filters).every(k=>filters[k]===undefined||filters[k]==='')&&fallback)?initialRows:[];
 return {items:!enabled||!entity?initialRows:active?.items??initial,page:active?.page??fallback??blankPage,busy:enabled&&!!entity&&(active?.busy??true),error:active?.error||'',canPrevious:current.cursors.length>1,limit:current.limit,
  next:()=>{if(active?.page.next_cursor)setNavigation({...current,cursors:[...current.cursors,active.page.next_cursor]})},previous:()=>setNavigation({...current,cursors:current.cursors.slice(0,-1)}),first:()=>setNavigation({...current,cursors:[undefined]}),setLimit:(limit:number)=>setNavigation({base,cursors:[undefined],limit}),reload:()=>setAttempt(a=>a+1)};
}
export type EntityList=ReturnType<typeof useEntityList>;
export function PagedWorkspace({workspace,entity,selectedParam,filters,children}:{workspace:Item;entity:string;selectedParam?:string;filters?:ListFilters;children:(workspace:Item)=>ReactNode}){const query=useSearchParams(),selected=selectedParam?query.get(selectedParam):null,list=useEntityList(entity,{initialRows:workspace[entity]||[],filters:{...filters,...(selected?{id:selected}:{})}});return <>{children({...workspace,[entity]:list.items})}<ListPager list={list}/></>}
export function ProjectSelection({selected,path}:{selected?:Item;path:string}){const [q,setQ]=useState(''),list=useEntityList('projects',{projectId:null,filters:{q}}),options=selected&&!list.items.some(p=>p.id===selected.id)?[selected,...list.items]:list.items;return <div className="sf-stack"><label className="field"><span className="label">查找授权项目</span><input className="input" value={q} onChange={e=>setQ(e.target.value)} placeholder="按项目名称或场景搜索"/></label><label className="field"><span className="label">选择要处理的项目</span><select className="select" value={selected?.id||''} onChange={e=>{if(e.target.value)window.location.href=path+'?project_id='+encodeURIComponent(e.target.value)}}><option value="">请选择授权项目</option>{options.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label><ListPager list={list}/></div>}
export function ListPager({list}:{list:EntityList}){return <div className="table-foot sf-list-pager"><span className="sf-muted" aria-live="polite">{list.busy?'正在读取授权记录…':`共 ${list.page.total} 条 · 当前 ${list.page.start}–${list.page.end} 条`}</span><div className="sf-actions"><label className="field"><span className="sr-only">每页记录数</span><select className="select" aria-label="每页记录数" value={list.limit} disabled={list.busy} onChange={e=>list.setLimit(Number(e.target.value))}>{[20,50,100].map(n=><option key={n} value={n}>每页 {n} 条</option>)}</select></label><button type="button" className="btn" disabled={list.busy||!list.canPrevious} onClick={list.previous}>上一页</button><button type="button" className="btn" disabled={list.busy||!list.page.has_more} onClick={list.next}>下一页</button></div>{list.error&&<div className="sf-stack" role="alert"><span>{list.error}</span><div className="sf-actions"><button className="btn" onClick={list.reload}>重新读取</button><button className="btn" onClick={list.first}>返回第一页</button></div></div>}</div>}
