import type { AgentNode, Cli, Graph } from './types.js';

export function dynamicTeamGraph(options:{
  goal:string; supervisor:Cli; reviewer?:Cli; allowedClis:Cli[]; limit:number;
}):Graph {
  const {goal,supervisor,reviewer,allowedClis,limit}=options;
  const artifact={name:'artifact',type:'artifact' as const};
  const owner:AgentNode={id:'supervisor',type:'agent',name:'团队主管',cli:supervisor,permission:'read-only',
    prompt:'研判任务并通过 weave_spawn 招募适当的成员。先安排首个具体任务，必要时召集讨论或追加委托，再汇总成员结果。'+
      (reviewer?'需要编辑时，为成员请求 workspace-write。选定一个可复核的 Git 产物，将 artifact 引用原样交给下游审核。':
        '成员保持只读。交付有依据的调研报告。'),
    team:{allowedClis,maxAgents:4,maxConcurrent:2,permissionCeiling:reviewer?'workspace-write':'read-only',
      budget:{maxDispatches:24,maxWallTimeSeconds:1800}},
    fields:reviewer?[artifact]:[{name:'report',type:'string'}],x:154,y:60};
  const nodes:Graph['nodes']=[{id:'start',type:'start',name:'开始',x:0,y:82},owner];
  if(reviewer)nodes.push({id:'review',type:'agent',cli:reviewer,name:'独立只读审核',permission:'read-only',
    prompt:'根据提供的提交 SHA 与差异独立审核改动是否符合目标，只有审核通过才提交 approved: true。可在理由中指出风险。',
    inputs:[{...artifact,source:'supervisor.artifact',first:true,rework:true}],
    fields:[{name:'approved',type:'boolean'},{name:'reason',type:'string'}],x:370,y:60});
  nodes.push({id:'end',type:'end',name:'交付结果',deliver:reviewer?'supervisor.artifact':'supervisor.report',x:reviewer?585:370,y:82});
  return {name:reviewer?'动态团队 · 可写编码':'动态团队 · 只读调研',goal,material:'',limit,nodes,
    edges:nodes.slice(1).map((node,index)=>({id:nodes[index].id+'-'+node.id,from:nodes[index].id,to:node.id,op:'always'}))};
}
