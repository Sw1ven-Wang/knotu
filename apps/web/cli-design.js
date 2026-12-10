const cliTools={
  codex:{title:'Codex CLI',command:'codex',logo:'openai',color:'neutral',docs:'https://developers.openai.com/codex/cli/'},
  antigravity:{title:'Antigravity CLI',command:'agy',logo:'antigravity-color',color:'lilac',docs:'https://antigravity.google/docs/cli/tutorial/'},
  claude:{title:'Claude Code',command:'claude',logo:'claude-color',color:'peach',docs:'https://code.claude.com/docs/en/quickstart'}
};
const cliStarters={
  'dynamic-read':{title:'动态团队 · 只读调研',description:'主管按发现招募和召集只读成员，最后汇总。',icon:'workflow',color:'lilac'},
  'dynamic-write':{title:'动态团队 · 可写编码',description:'隔离修改代码，独立只读审核同一个提交后发布。',icon:'git-branch',color:'blue'},
  discussion:{title:'多 Agent 讨论',description:'Codex 主持，Claude Code 和 Antigravity 讨论设计方案。',icon:'workflow',color:'lilac'},
  leader:{title:'指导者委托',description:'Codex 分别委托给 Claude Code 和 Antigravity，再汇总交付。',icon:'git-branch',color:'lilac'},
  'code-review':{title:'代码改动与审核',description:'在独立工作区改代码，通过只读审核后发布 Git 产物。',icon:'git-branch',color:'blue'},
  'code-parallel':{title:'并行编码后发布',description:'两路隔离编码，汇合 Git 产物后审核发布。',icon:'git-branch',color:'lilac'},
  blank:{title:'空白工作流',description:'描述你的目标，或在画布上添加步骤。',icon:'plus',color:'mint'},
  'question-review':{title:'双 Codex 出题与审核',workflowName:'试题生成与审核',description:'退回时修改原题，通过后发布题面。',icon:'book-open',color:'mint',
    request:'让一个 Codex 出题并给出参考答案，另一个 Codex 独立审核。两者都要对照本次任务输入中的要求。审核未通过，把原题、答案和具体意见送回出题者修改，直到通过。通过后只发布本轮题面。'},
  knowledge:{title:'知识点抽取',workflowName:'知识点抽取',description:'从材料中提取知识点，核对出处并去重。',icon:'file-text',color:'blue',
    request:'用 Codex 从我提供的材料中提取知识点，为每条保留原文出处。让另一个 Agent 核对出处、合并重复项，最后按主题交付知识点清单。'},
  'exam-batch':{title:'试卷批量生成',workflowName:'试卷批量生成',description:'按组卷要求生成多套试卷，检查题目与答案。',icon:'clipboard-list',color:'lilac',
    request:'根据我给出的考点、难度、套数和题量，编排多个 Agent 批量生成试卷。每套题目和答案交给独立审核者，发现重复或错误就退回该套修改，通过后分别交付试卷和答案。'},
  parallel:{title:'并行分析后汇总',description:'分头评估成本和风险，再汇总结果。',icon:'git-branch',color:'lilac',
    request:'让 Codex 分析成本、Antigravity 评估风险，两路并行，最后由 Claude Code 收集两边的结论并汇总。'},
  revision:{title:'检查并返工',description:'提交初稿，按复核意见修订。',icon:'repeat',color:'rose',
    request:'请让 Codex 完成任务，Claude Code 独立复核。不通过时把本轮原稿和意见返回给 Codex，通过后交付已复核的成果。'},
  weave:{title:'三步 CLI 协作',description:'拆解任务、按计划执行并核对成果。',icon:'workflow',color:'blue',
    request:'用 Codex 拆解任务、Antigravity 执行计划、Claude Code 核对并交付成果。请设计各自所需的输入和输出。'}
};
function cliBadge(id){
  const tool=cliTools[id];
  return tool?{...tool,modelLabel:tool.title}:{title:'选择 CLI',modelLabel:'待选择 CLI',color:'neutral',icon:'workflow'};
}
function defaultCliPermission(cli){
  return cli==='claude'&&(typeof cliHost==='undefined'?webState.status:cliHost)?.capabilities?.claude?.sandbox?.available===false
    ?'workspace-write-no-shell':'workspace-write';
}
function cliStep(cli,name,task){
  const permission=defaultCliPermission(cli);
  return {id:key(),type:'agent',cli,name:name||cliTools[cli].title,prompt:task||'根据收到的输入完成本步任务。',x:0,y:0,
    inputs:[goalInput(),input('handoff','object','var.incoming')],fields:[def('result','string','本步结果')],delivery:'single',
    ...(permission==='workspace-write-no-shell'?{permission}:{})};
}
function createCliDesign(){
  const start=control('start','start'),end=control('end','end');
  const flow={uid:key(),template:'cli-blank',name:'新协作流程',goal:'',material:'',
    limit:60,dispatch:'pipeline',nodes:[start,end],edges:[edge(start.id,end.id)]};
  arrange(flow);return flow;
}

function createLeaderDesign(){
 const flow=createCliDesign(), [start,end]=flow.nodes;
 const lead=cliStep('codex','指导者','分别调用 weave_delegate 委托两个子任务。Claude Code 给出建议，Antigravity 给出简短核对结果。等两项结果返回后，用 weave_submit 提交汇总。');
 const claude=cliStep('claude','Claude Code 子任务','完成委托并提交一个简短建议。');
 const agy=cliStep('antigravity','Antigravity 子任务','完成委托并交付简短核对结果。');
 Object.assign(flow,{name:'指导者委托',goal:'收集建议和核对结果，交付简短汇总。',template:'cli-leader',
  nodes:[start,lead,claude,agy,end],edges:[edge(start.id,lead.id),edge(lead.id,end.id)],
  channels:[claude,agy].map(node=>({id:key(),from:lead.id,to:node.id,kinds:['delegate'],maxCalls:3}))});
 arrange(flow);
 return flow;
}

function createDiscussionDesign(){
 const flow=createCliDesign(), [start,end]=flow.nodes;
 const host=cliStep('codex','Codex 主持人','归纳分歧及共识，并为交付撰写简明结论。');
 const claude=cliStep('claude','Claude Code','从实现成本角度评估设计。');
 const agy=cliStep('antigravity','Antigravity','从维护与用户体验角度评估设计。');
 claude.permission='read-only';
 const talk=Object.assign(control('discussion','discussion'),{topic:'本地任务记录应存入 SQLite 还是文本文件？',
  participants:[claude.id,agy.id],moderator:host.id,maxRounds:2});
 const split=control('end','disagreement');
 end.name='交付共识';end.deliver='discussion.conclusion';split.name='交付分歧';split.deliver='discussion.conclusion';
 const yes={...edge(talk.id,end.id,'equals','true'),field:'consensus'};
 const no={...edge(talk.id,split.id,'equals','false'),field:'consensus'};
 Object.assign(flow,{name:'多 Agent 讨论',goal:'比较本地任务记录的存储方案，汇总共识或分歧。',
  nodes:[start,talk,host,claude,agy,end,split],edges:[edge(start.id,talk.id),yes,no]});
 arrange(flow);
 return flow;
}

function createCodeReviewDesign(parallel){
 const flow=createCliDesign(),[start,end]=flow.nodes;
 const artifact=def('artifact','artifact','本回合 Git 改动');
 const makeWriter=(name,task)=>Object.assign(cliStep('codex',name,task),{
  workspace:'worktree',inputs:[goalInput(),input('material','string','var.material')],fields:[artifact]
 });
 const first=makeWriter(parallel?'实现主要改动':'实现改动',
  '按任务目标和材料实现主要代码改动。提交 artifact:null，Weave 会将本次 Git 改动填入该字段。');
 const producers=[first],edges=[edge(start.id,first.id)];
 let source=first;
 if(parallel){
  const second=makeWriter('补充独立测试','根据任务材料补充测试，修改与实现节点不同的文件。提交 artifact:null，由 Weave 填入 Git 改动。');
  source=Object.assign(control('join','combine'),{mergeArtifacts:true});
  producers.push(second,source);
  edges.push(edge(start.id,second.id),edge(first.id,source.id),edge(second.id,source.id));
 }
 const review=Object.assign(cliStep('codex','审核改动','检查输入产物的差异是否满足任务目标，提交批准结果与意见。'),{
  permission:'read-only',inputs:[goalInput(),input('artifact','artifact',source.id+'.artifact')],
  fields:[def('approved','boolean','是否通过'),def('feedback','string','审核意见')]
 });
 end.deliver=source.id+'.artifact';
 const approved={...edge(review.id,end.id,'equals','true'),field:'approved'};
 const rejected=control('end','rejected');
 rejected.name='交付审核意见';rejected.deliver=review.id+'.feedback';
 const reject={...edge(review.id,rejected.id,'equals','false'),field:'approved'};
 Object.assign(flow,{name:parallel?'并行编码后发布':'代码改动与审核',
  goal:'按任务材料实现并审核 Git 改动，将通过审核的产物发布到结果分支。',
  nodes:[start,...producers,review,end,rejected],edges:[...edges,edge(source.id,review.id),approved,reject]});
 arrange(flow);
 return flow;
}
