import { dynamicTeamGraph } from '@weave/core';
import type { AgentNode, Cli, Graph } from '@weave/core';
import { HttpError } from './store.js';
import type { Store } from './store.js';
import type { Intent, Restatement } from './planning-protocol.js';

export function inspectTeam(store:Store,runId:string,enabled:readonly Cli[]){
  const run=store.run(runId);
  if(run.status!=='done')throw new HttpError(409,'团队运行结束后才能提取模板。');
  const members=store.db.prepare('SELECT node_json FROM run_members WHERE run_id=? ORDER BY rowid').all(runId);
  if(!members.length||!enabled.length)throw new HttpError(422,'此运行没有可提取的团队，或当前没有可用 CLI。');
  const source=store.graphForRun(run).nodes.find(node=>node.type==='agent'&&node.team) as AgentNode|undefined;
  const roles:Restatement['roles']=[{id:'instructor',name:'指导者',cli:source&&enabled.includes(source.cli)?source.cli:enabled[0],
    permission:'read-only',responsibility:'将任务委托给固定成员，分别核对并汇总结果。'}];
  for(const row of members){
    const member=JSON.parse(String(row.node_json)) as AgentNode;
    const idx=roles.length;
    roles.push({id:'helper-'+idx,name:'成员 '+idx,cli:enabled.includes(member.cli)?member.cli:enabled[0],
      permission:'read-only',responsibility:member.permission==='workspace-write'?
        '原角色可写。请补全职责，按需重新授权写入并审核交付。':'请补全该固定成员的任务与验收规则。'});
  }
  const assumptions=['补写业务目标、成员职责和验收准则。','讨论议题、轮次、动态退组及历史委托不会自动重放。',
    '成员按历史招募顺序转成固定角色。写入、提供方和工作区选择需要重新确认。'];
  return {goal:'用固定团队处理一项新任务',deliverable:'各成员结果及指导者汇总',acceptance:'按明确的目标逐项核对交付',
    scope:'read-only',assumptions,roles,bounds:{limit:60}} satisfies Restatement;
}

export function staticTeamDraft(intent:Intent):Graph{
  const {roles,scope,goal,bounds,acceptance,deliverable}=intent.restatement;
  const leader=roles.find(role=>role.id==='instructor');
  if(!leader||leader.permission!=='read-only'||roles.length<2||
    roles.some(role=>role.id!=='instructor'&&!/^helper-\d+$/.test(role.id)))throw new HttpError(422,'模板需要只读指导者及固定成员。');
  const writable=roles.some(role=>role.permission!=='read-only');
  if(writable&&scope!=='result-branch')throw new HttpError(422,'提取模板中可写成员的 Git 交付需要授权发布结果分支。');
  const graph=dynamicTeamGraph({goal,supervisor:leader.cli,reviewer:writable?leader.cli:undefined,
    allowedClis:[leader.cli],limit:bounds.limit,acceptance,deliverable});
  const owner=graph.nodes.find(node=>node.id==='supervisor') as AgentNode;
  delete owner.team;
  if(writable){
    owner.inputs=owner.inputs?.filter(input=>input.first);
    graph.nodes=graph.nodes.filter(node=>node.id!=='rework');
    graph.edges=graph.edges.filter(edge=>edge.from!=='rework');
    graph.edges.find(edge=>edge.to==='rework')!.to='rejected';
    graph.nodes.push({id:'rejected',type:'end',name:'审核未通过',deliver:'review.reason',x:580,y:240});
  }
  owner.id=leader.id;
  owner.name='指导者';
  owner.y=175;
  const targets=roles.filter(role=>role.id!==leader.id);
  owner.prompt='用 weave_delegate 分别向固定成员 '+targets.map(role=>role.id).join('、')+
    ' 委托具体任务。等结果返回后，用 weave_submit 汇总。'+(writable?'原样转交拟发布的 artifact 引用，供独立静态审核。':'');
  const members:AgentNode[]=targets.map((role,i)=>({
    id:role.id,name:role.name,type:'agent',cli:role.cli,permission:role.permission,
    prompt:role.responsibility,sessionPolicy:'run',workspace:role.permission==='read-only'?'shared':'worktree',
    fields:[{name:'summary',type:'string'},...(role.permission==='read-only'?[]:[{name:'artifact',type:'artifact' as const}])],
    x:155+i%4*195,y:310+Math.floor(i/4)*125,
  }));
  for(const edge of graph.edges){
    if(edge.from==='supervisor')edge.from=owner.id;
    if(edge.to==='supervisor')edge.to=owner.id;
    edge.id=edge.from+'-'+edge.to;
  }
  for(const node of graph.nodes){
    if(node.type==='agent'&&node.id==='review')node.inputs!.find(input=>input.type==='artifact')!.source='instructor.artifact';
    if(node.type==='end'&&node.id==='end')node.deliver=writable?'instructor.artifact':'instructor.report';
  }
  graph.name='提取的固定团队';
  graph.nodes.push(...members);
  graph.channels=members.map(member=>({id:'delegate-'+member.id,from:owner.id,to:member.id,kinds:['delegate'],maxCalls:3}));
  return graph;
}
