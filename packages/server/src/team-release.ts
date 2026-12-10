import { ancestors, artifactDeliverySources, gitDeliveryProducers, gitDeliverySources, phaseRule, schema, worktreeDefaults } from '@weave/core';
import type { Graph } from '@weave/core';
import { memberIsolationCommand, memberIsolationIssue } from './member-isolation.js';

export function teamReleaseIssues(graph:Graph,hasBase:boolean){
  const issues:{nodeId:string;summary:string;kind?:'artifact-review'}[]=[];
  const producers=gitDeliveryProducers(graph);
  if(hasBase&&producers.size)for(const node of worktreeDefaults(graph,true).nodes){
    if(node.type!=='agent'||!producers.has(node.id)||(node.permission??(node.team?'read-only':'workspace-write'))==='read-only')continue;
    if(node.workspace!=='worktree')issues.push({nodeId:node.id,summary:node.name+'：Git 交付链路中的可写节点必须使用独立 worktree。'});
  }
  const reachable={...graph,edges:graph.edges.filter(edge=>edge.phases?
    edge.phases.first.op!=='never'||edge.phases.rework.op!=='never':edge.op!=='never')};
  const fields=(node:Graph['nodes'][number])=>schema(node).filter(field=>field.type==='artifact')
    .flatMap(field=>[node.id+'.'+field.name,...(field.publish?['var.'+field.publish]:[])]);
  const isUpstream=(source:string,target:string)=>ancestors(reachable,target).some(node=>node.id===source);
  for(const end of graph.nodes){
    if(end.type!=='end'||!end.deliver||end.deliver==='auto')continue;
    for(const source of gitDeliverySources(graph,end.id)){
      const candidate=schema(source).find(field=>field.type==='artifact'&&
        (end.deliver===source.id+'.'+field.name||field.publish&&end.deliver==='var.'+field.publish));
      if(!candidate)continue;
      const keys=[source.id+'.'+candidate.name,...(candidate.publish?['var.'+candidate.publish]:[])];
      if(!ancestors(reachable,end.id).some(node=>node.type==='agent'&&node.permission==='read-only'&&!node.team&&
        schema(node).some(field=>field.type==='boolean'&&field.name==='approved')&&
        isUpstream(source.id,node.id)&&node.inputs?.some(input=>input.type==='artifact'&&keys.includes(input.source))))
        issues.push({nodeId:end.id,kind:'artifact-review',summary:end.name+'：Git 产物缺少检查同一候选的静态只读审核。'});
    }
  }
  const reaches=(from:string,target:string,blocked:Set<string>,review?:{id:string;approved:boolean})=>{
    const pending=new Set([from]);
    for(const current of pending){
      if(blocked.has(current)||graph.nodes.find(node=>node.id===current)?.type==='loop')continue;
      if(current===target)return true;
      for(const edge of reachable.edges)if(edge.from===current&&(['first','rework'] as const).some(phase=>{
        const rule=phaseRule(edge,phase);
        return rule.op!=='never'&&(review?.id!==current||rule.op!=='equals'||rule.field!=='approved'||rule.value===String(review.approved));
      }))pending.add(edge.to);
    }
    return false;
  };
  for(const owner of graph.nodes){
    if(owner.type!=='agent'||!owner.team)continue;
    const writableMembers=owner.team.permissionCeiling==='workspace-write';
    if(!writableMembers)continue;
    const add=(summary:string)=>issues.push({nodeId:owner.id,summary});
    if(!hasBase)add('可写团队需要有提交的 Git 基线，请先提交项目或选择只读团队。');
    if(writableMembers&&!memberIsolationCommand())add(memberIsolationIssue);
    const references=new Map([[owner.id,fields(owner)]]);
    // A deterministic artifact join is another possible source for the reviewed and delivered SHA.
    let grew=true;
    while(grew){
      grew=false;
      for(const node of graph.nodes){
        if(node.type!=='join'||!node.mergeArtifacts||references.has(node.id))continue;
        if([...references].some(([source,keys])=>keys.length&&isUpstream(source,node.id))){
          references.set(node.id,fields(node));
          grew=true;
        }
      }
    }
    let unsafe=false, route=false;
    for(const end of graph.nodes){
      if(end.type!=='end')continue;
      const delivered=new Set(artifactDeliverySources(graph,end.id).map(node=>node.id));
      for(const [source,keys] of references){
        if(!keys.length||!delivered.has(source)||!reaches(source,end.id,new Set()))continue;
        const reviews=ancestors(reachable,end.id).filter(node=>node.type==='agent'&&!node.team&&node.permission==='read-only'&&
        schema(node).some(field=>field.name==='approved'&&field.type==='boolean')&&isUpstream(source,node.id)&&
        (node.inputs??[]).some(input=>input.type==='artifact'&&input.first&&keys.includes(input.source)));
        const guarded=reviews.filter(review=>reaches(review.id,end.id,new Set(),{id:review.id,approved:true})&&
        !reaches(review.id,end.id,new Set(),{id:review.id,approved:false}));
        if(guarded.length)route=true;
        if(!guarded.length||reaches(source,end.id,new Set(guarded.map(review=>review.id))))unsafe=true;
      }
    }
    if(!route)add('可写主管需要声明 Git 产物，并通过接收同一产物、输出 approved 的独立静态只读审核节点交付。');
    if(unsafe)add('审核驳回仍能到达 Git 交付。请仅在 approved 为 true 时发布，并为驳回配置返工或意见交付。');
  }
  return issues;
}
