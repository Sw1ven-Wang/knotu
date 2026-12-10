import { ancestors, gitDeliveryProducers, schema, worktreeDefaults } from '@weave/core';
import type { Graph } from '@weave/core';
import { memberIsolationCommand, memberIsolationIssue } from './member-isolation.js';

export function teamReleaseIssues(graph:Graph,hasBase:boolean){
  const issues:{nodeId:string;summary:string}[]=[];
  const producers=gitDeliveryProducers(graph);
  if(hasBase&&producers.size)for(const node of worktreeDefaults(graph,true).nodes){
    if(node.type!=='agent'||!producers.has(node.id)||(node.permission??(node.team?'read-only':'workspace-write'))==='read-only')continue;
    if(node.workspace!=='worktree')issues.push({nodeId:node.id,summary:node.name+'：Git 交付链路中的可写节点必须使用独立 worktree。'});
    else if(!memberIsolationCommand())issues.push({nodeId:node.id,summary:'Git 交付链路需要可用的仓库只读挂载。'});
  }
  const reachable={...graph,edges:graph.edges.filter(edge=>edge.phases?
    edge.phases.first.op!=='never'||edge.phases.rework.op!=='never':edge.op!=='never')};
  const fields=(node:Graph['nodes'][number])=>schema(node).filter(field=>field.type==='artifact')
    .flatMap(field=>[node.id+'.'+field.name,...(field.publish?['var.'+field.publish]:[])]);
  const isUpstream=(source:string,target:string)=>ancestors(reachable,target).some(node=>node.id===source);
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
    const route=graph.nodes.some(end=>end.type==='end'&&[...references].some(([source,keys])=>{
      if(!keys.length||!isUpstream(source,end.id))return false;
      const reviews=ancestors(reachable,end.id).filter(node=>node.type==='agent'&&!node.team&&node.permission==='read-only'&&
        schema(node).some(field=>field.name==='approved'&&field.type==='boolean')&&isUpstream(source,node.id)&&
        (node.inputs??[]).some(input=>input.type==='artifact'&&input.first&&keys.includes(input.source)));
      return reviews.some(review=>keys.includes(end.deliver??'')||(!end.deliver||end.deliver==='auto')&&
        graph.nodes.some(node=>node.id===source&&schema(node).length===1)&&
        graph.edges.some(edge=>edge.from===source&&edge.to===end.id)&&isUpstream(review.id,end.id));
    }));
    if(!route)add('可写主管需要声明 Git 产物，并通过接收同一产物、输出 approved 的独立静态只读审核节点交付。');
  }
  return issues;
}
