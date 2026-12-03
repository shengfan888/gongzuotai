import type { Metadata } from 'next';
import { Application } from '@/components/application';
import { appMode } from '@/lib/config';
export const dynamic = 'force-dynamic';
type Props = {params: Promise<{path?: string[]}>};
const publicPages:Record<string,{title:string;description:string}>={
  '/':{title:'每一程，都有好安排',description:'私人定制旅行、企业活动与商务接待，从需求整理、方案比较到服务交付，把每一程安排清楚。'},
  '/services/private-travel':{title:'私人定制旅行',description:'围绕家庭、亲子、朋友和个人出行，按成员需求、时间与预算定制旅行安排。'},
  '/services/corporate-events':{title:'企业活动定制',description:'从参访研学、团建到沙龙与庆典，明确活动目标、方案费用与现场执行安排。'},
  '/services/vip-reception':{title:'企业商务接待',description:'协调接送、酒店、商务私宴与文旅体验，逐项确认接待要求、资源与服务衔接。'},
  '/templates':{title:'方案灵感与定制模板',description:'查看可编辑的旅行与活动方案结构，按你的日期、人数与需求重新核对。'},
  '/resources':{title:'旅行与活动资源',description:'浏览公开的场地、住宿、餐饮和服务资料，实际档期、规格与费用由顾问核对。'},
  '/help':{title:'服务与帮助',description:'了解定制流程、项目协作、资料授权、活动报名和投诉处理方式。'},
};
const templateTitles:Record<string,string>={'beijing-team':'在山野间，重新认识彼此','beijing-family':'把一天，留给一家人','beijing-vip':'每一次抵达，都有安排'};
export async function generateMetadata({params}:Props):Promise<Metadata>{
  const {path:parts=[]}=await params;
  const path='/'+parts.join('/');
  const entry=publicPages[path];
  const live=appMode()==='live';
  if(entry)return {...entry,robots:{index:live,follow:live}};
  if(parts[0]==='templates'&&parts.length===2&&templateTitles[parts[1]])return {title:templateTitles[parts[1]]+' · 方案结构',description:'演示方案结构，复制后按真实日期、人数、资源与价格重新核对。',robots:{index:false,follow:live}};
  if((parts[0]==='cases'||parts[0]==='s')&&parts.length===2){
    try{
      const [{getDatabase},{readContent,readSharedPublication}]=await Promise.all([import('@/lib/db'),import('@/lib/content')]);
      const db=await getDatabase();
      const publication=parts[0]==='s'?await readSharedPublication(db,parts[1]):((await readContent(db,null)).publications as Array<{id:string;title:string;summary:string;is_demo:boolean}>).find(p=>p.id===parts[1]);
      if(publication)return {title:publication.title,description:publication.summary,robots:{index:live&&parts[0]==='cases'&&!publication.is_demo,follow:live}};
    }catch{/* Invalid, revoked, or temporarily unavailable content stays unindexed. */}
    return {title:'分享暂不可访问',robots:{index:false,follow:false}};
  }
  const title=path==='/login'?'账户登录':path==='/requirements/new'?'开始定制':path.startsWith('/supplier/')?'合作伙伴工作台':path.startsWith('/me/')?'我的活动':path.startsWith('/join/')?'活动报名':path.startsWith('/collab/')?'项目协作':'项目工作台';
  return {title,robots:{index:false,follow:false}};
}
export default async function Page({params}:Props) {
  const {path = []} = await params;
  return <Application path={'/' + path.join('/')} />;
}
