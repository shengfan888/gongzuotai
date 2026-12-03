import { z } from 'zod';
import { type CommandContext, type Payload } from './contracts';
import { projectAccess } from './access';
import {readResourceCandidates} from './resource-catalog';
import { estimateRule, pricingRuleSchema } from './pricing';

export function rankResources(project:Payload,resources:Payload[],category?:string){
  const city=String(project.requirements?.city||'').replace(/市$/,'');
  const preferences=String(project.requirements?.goals||'');
  const accepted:Payload[]=[],excluded:Payload[]=[];
  for(const resource of resources){
    if(category&&resource.category!==category)continue;
    const reasons:string[]=[],pending=['服务价格与实际档期待供应商确认'];
    const rejected:string[]=[];
    let score=0;
    if(city&&resource.city&&String(resource.city).replace(/市$/,'')!==city)rejected.push('不在当前要求的城市');
    else if(city&&resource.city){score+=40;reasons.push('城市符合项目需求');}else pending.push('服务城市待核对');
    if(resource.category==='venue'&&resource.capacity!=null&&resource.capacity<project.target_headcount)rejected.push(`场地容量 ${resource.capacity} 小于计划人数 ${project.target_headcount}`);
    else if(resource.category==='venue'&&resource.capacity!=null){score+=20;reasons.push(`场地容量可覆盖计划 ${project.target_headcount} 人`);}else if(resource.capacity==null)pending.push('容量待核对');
    const tokens=preferences.split(/[，、,。\s]+/).filter(t=>t.length>=2&&t.length<=12);
    const matched=tokens.filter(t=>String(resource.description||'').includes(t));
    if(matched.length){score+=Math.min(20,matched.length*5);reasons.push(`资源描述包含偏好：${matched.join('、')}`);}
    if(project.requirements?.wheelchair_required&&!resource.attributes?.accessibility_notes)pending.push('无障碍条件待核实');
    if(project.requirements?.children)pending.push('儿童年龄、身高及监护要求待核实');
    if(rejected.length)excluded.push({resource_id:resource.id,name:resource.name,reasons:rejected});
    else accepted.push({resource_id:resource.id,name:resource.name,score,reasons:reasons.length?reasons:['已发布资源，可作为待核对备选'],unconfirmed:pending,source_revision:resource.revision,source_revision_id:resource.published_revision_id});
  }
  return {recommendations:accepted.sort((a,b)=>b.score-a.score||a.name.localeCompare(b.name,'zh-CN')),excluded,mode:'rules',note:'按当前公开资源事实筛选；推荐不代表报价、预订或服务承诺。'};
}

export async function handlePlanningRules(action:string,payload:Payload,ctx:CommandContext){
  if(action==='planning.estimate'){
    const p=z.object({project_id:z.string().uuid(),rule:pricingRuleSchema}).strict().parse(payload);
    await projectAccess(ctx.db,ctx.actor,p.project_id,'write');return estimateRule(p.rule);
  }
  if(action==='planning.recommend'){
    const p=z.object({project_id:z.string().uuid(),category:z.string().optional()}).strict().parse(payload);
    const project=await projectAccess(ctx.db,ctx.actor,p.project_id,'write');
    const candidates=await readResourceCandidates(ctx.db,{category:p.category,city:project.requirements?.city,headcount:project.target_headcount});
    return {...rankResources(project,candidates.resources,p.category),candidate_scope:candidates.candidate_scope,note:'先按生效公开资源、类别和项目城市筛选，最多比较 '+candidates.candidate_scope.limit+' 项候选；'+(candidates.candidate_scope.truncated?'当前候选范围已截断，可进一步筛选。':'当前筛选范围已全部纳入。')+'推荐不代表报价、预订或服务承诺。'};
  }
}
