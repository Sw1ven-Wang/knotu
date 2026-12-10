import { goalInput } from './contracts.js';
import type { AgentNode, Cli, Graph, Input } from './types.js';

export function dynamicTeamGraph(options:{
  goal:string; supervisor:Cli; reviewer?:Cli; allowedClis:Cli[]; limit:number;
  acceptance?:string; deliverable?:string; maxReworks?:number;
}):Graph {
  const {goal,supervisor,reviewer,allowedClis,limit,acceptance,deliverable,maxReworks=2}=options;
  const artifact={name:'artifact',type:'artifact' as const};
  const material:Input={name:'material',type:'string',source:'var.material',first:true,rework:true};
  const criteria='交付物：'+(deliverable??(reviewer?'通过独立审核的 Git 改动':'有依据的调研报告'))+'。验收标准：'+(acceptance??'符合任务目标且验证通过')+'。';
  const owner:AgentNode={id:'supervisor',type:'agent',name:'团队主管',cli:supervisor,permission:'read-only',
    prompt:'研判任务并通过 weave_spawn 招募适当的成员。先安排首个具体任务，必要时召集讨论或追加委托，再汇总成员结果。'+
      (reviewer?'需要编辑时请求 workspace-write。用 inputs.base_artifact 交接前序产物，需要合流时调用 weave_merge_artifacts。'+
        '返工时按 reviewFeedback 修正 previousArtifact。将拟交付的 artifact 引用原样交给审核。'+criteria:
        '成员保持只读。'+criteria),
    team:{allowedClis,maxAgents:4,maxConcurrent:2,permissionCeiling:reviewer?'workspace-write':'read-only',
      budget:{maxDispatches:reviewer?32:24,maxWallTimeSeconds:1800}},
    fields:reviewer?[{...artifact,artifactKind:'git-commit',publish:'teamArtifact'}]:[{name:'report',type:'string'}],x:154,y:60};
  const nodes:Graph['nodes']=[{id:'start',type:'start',name:'开始',x:0,y:82},owner];
  const edges:Graph['edges']=[{id:'start-supervisor',from:'start',to:'supervisor',op:'always'}];
  if(reviewer){
    owner.inputs=[goalInput(),material,
      {name:'previousArtifact',type:'artifact',source:'var.teamArtifact',first:false,rework:true},
      {name:'reviewFeedback',type:'string',source:'var.reviewReason',first:false,rework:true}];
    nodes.push({id:'review',type:'agent',cli:reviewer,name:'独立只读审核',permission:'read-only',workspace:'worktree',
      prompt:'以当前只读检出和所给 SHA 为准，按目标及验收标准独立检查。仅审核通过才提交 approved: true，驳回时提供可执行的 reason。'+criteria,
      inputs:[goalInput(),material,{...artifact,source:'supervisor.artifact',first:true,rework:true}],
      fields:[{name:'approved',type:'boolean'},{name:'reason',type:'string',publish:'reviewReason'}],x:370,y:60},
      {id:'rework',type:'loop',name:'审核返工',maxReworks,x:286,y:230});
    edges.push({id:'supervisor-review',from:'supervisor',to:'review',op:'always'},
      {id:'review-end',from:'review',to:'end',op:'equals',field:'approved',value:'true'},
      {id:'review-rework',from:'review',to:'rework',op:'equals',field:'approved',value:'false'},
      {id:'rework-supervisor',from:'rework',to:'supervisor',op:'always'});
  }else edges.push({id:'supervisor-end',from:'supervisor',to:'end',op:'always'});
  nodes.push({id:'end',type:'end',name:'交付结果',deliver:reviewer?'supervisor.artifact':'supervisor.report',x:reviewer?585:370,y:82});
  return {name:reviewer?'动态团队 · 可写编码':'动态团队 · 只读调研',goal,material:'',limit,nodes,edges};
}
