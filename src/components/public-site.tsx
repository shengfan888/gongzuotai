'use client';
import {useEffect,useState,type ReactNode} from 'react';
import Link from 'next/link';
import {Menu} from 'lucide-react';
import {Brand} from './application';
import {PageHead,Notice,Empty,type Item,type Command} from './ui';
import {ApprovedServiceInformation} from './approved-service-information';
import {TemplateLibrary,PublicResources} from './public-catalog';
import {PublicCase} from './public-case';
import {RequirementForm} from './requirement-entry';
import {PageSections} from './page-sections';
import {PortalHome,TourismPortal,BusinessPortal,RedPortal,CompanyPortal,PartnerPortal,PartnerCaseLibrary} from './portal-pages';
import {portalNavigation} from '@/lib/portal-taxonomy';
import {PublicProgressView} from './project-progress-share';

export function PublicSite({path,workspace,user,mode,loading,error,command,onRetry,ribbon}:{path:string;workspace:Item;user:Item|null;mode:string;loading:boolean;error:string;command:Command;onRetry:()=>Promise<unknown>;ribbon:ReactNode}){
 const [menu,setMenu]=useState(false);useEffect(()=>setMenu(false),[path]);
 const section=path==='/services/private-travel'?'/tourism':['/services/corporate-events','/services/vip-reception'].includes(path)?'/business':path;
 let content:ReactNode;
 if(path==='/')content=<PortalHome/>;
 else if(section==='/tourism')content=<TourismPortal/>;
 else if(section==='/business')content=<BusinessPortal legacyActivity={path==='/services/corporate-events'}/>;
 else if(section==='/red'||path==='/services/party-building')content=<RedPortal/>;
 else if(path==='/about')content=<CompanyPortal workspace={workspace}/>;
 else if(path==='/partners')content=<PartnerPortal user={user}/>;
 else if(path==='/partners/cases')content=<PartnerCaseLibrary/>;
 else if(path.startsWith('/progress/'))content=<PublicProgressView token={path.split('/')[2]||''}/>;
 else if(path==='/requirements/new')content=<><PageHead title="填写服务需求" description="先填写必要的意向与联系信息，详细安排可以继续补充。"/><RequirementForm command={command} user={user} workspace={workspace}/></>;
 else if(path.startsWith('/templates'))content=<TemplateLibrary workspace={workspace} path={path} user={user} command={command}/>;
 else if(path==='/resources')content=<PublicResources workspace={workspace} user={user} command={command}/>;
 else if(path.startsWith('/cases/')||path.startsWith('/s/'))content=<PublicCase workspace={workspace} path={path} user={user} command={command}/>;
 else if(path==='/help')content=<Help workspace={workspace}/>;
 else content=<Empty title="这个页面暂不可访问" text="链接可能已失效，或内容尚未公开。"><Link className="btn" href="/">返回首页</Link></Empty>;
 return <div className="sf-public" data-dir="porcelain"><a href="#main" className="skip-link">跳到正文</a>{ribbon}<header className="container sf-public-header"><Brand/><nav className={'sf-public-links '+(menu?'sf-open':'')} aria-label="官网导航">{portalNavigation.map(item=><Link key={item.href} href={item.href} aria-current={section===item.href?'page':undefined}>{item.label}</Link>)}</nav><div className="sf-public-actions"><Link className="btn" href="/partners" aria-current={path.startsWith('/partners')?'page':undefined}>我是合作方</Link><Link className="btn btn-primary" href="/login">登录</Link><button className="btn sf-mobile-menu" aria-label={menu?'收起导航':'展开导航'} aria-expanded={menu} onClick={()=>setMenu(value=>!value)}><Menu size={16}/><span>导航</span></button></div></header><main id="main" className="container sf-public-main sf-portal-page"><PageSections rootSelector=".sf-portal-page"/>{content}{loading&&!path.startsWith('/progress/')&&<p className="hint" role="status">正在同步当前账户与服务资料…</p>}{error&&!path.startsWith('/progress/')&&<Notice tone="danger">{error}<button className="btn" onClick={()=>void onRetry().catch(()=>{})}>重新载入</button></Notice>}</main><footer className="container sf-public-footer"><div><Brand/><p>旅游 · 商务接待 · 红色党建</p></div><nav className="sf-actions"><Link href="/about">公司简介</Link><Link href="/partners">我是合作方</Link><Link href="/help">服务与帮助</Link><Link href="/help#privacy">隐私说明</Link><Link href="/help#complaints">投诉与售后</Link><Link href="/login">登录</Link></nav></footer></div>;
}
function Help({workspace}:{workspace:Item}){return <div className="sf-help-prose"><PageHead title="服务与帮助" description="了解定制、协作、资料权限与售后处理方式。"/><ApprovedServiceInformation configuration={workspace.configuration}/>{[{q:'怎样开始一次定制？',a:'填写业务场景、日期或时间范围、预计人数、预算和偏好。未确定的内容可以保留为待确认；正式报价将在必要条件核对后形成。'},{q:'方案里有资源，就代表已经预订了吗？',a:'资源展示、询价、接单与预订确认分别记录。项目中会显示已确认、待回复和需替换的项目，实际预订以供应方确认凭据为准。'},{q:'怎样确认方案和费用变化？',a:'每次对外发布会保存版本。影响人数、服务范围、时间或金额的变化会说明差异，并由相关方确认后切换执行安排。'},{q:'家属没有手机号，能参加吗？',a:'可以由授权联系人代登记，每位实际参加人保留自己的参与和签到记录。儿童所需信息及同意由监护人办理。'},{q:'报告有哪些服务？',a:'各阶段提供免费标准模板；已上线的优质模板可以按项目购买。专家定制按明确的范围、交期与修改轮次交付。'}].map(x=><details key={x.q}><summary>{x.q}</summary><p>{x.a}</p></details>)}{(workspace.cms_public||[]).filter((c:Item)=>["help","service_scope"].includes(c.content_type)).map((c:Item)=><section key={c.id}><h2>{c.title}</h2><p className="sf-preserve">{c.claim_text}</p>{c.is_demo&&<span className="badge badge-warn">演示说明</span>}</section>)}<section id="privacy"><h2>资料与隐私</h2><p>项目资料按成员、接收方和用途授权。参与登记、照片公开、宣传案例与营销订阅分别选择。在个人设置可以管理授权与数据请求。对组织者匿名的反馈不会向组织者展示身份关联。</p></section><section id="complaints"><h2>投诉与售后</h2><p>登录后在活动详情或项目工作台发起投诉，系统会保留工单编号、处理人、回复和进度。现场紧急事项请直接联系项目中已配置的负责人及备用联系人。</p><Link className="sf-text-link" href="/me/activities">前往我的活动</Link></section></div>}

