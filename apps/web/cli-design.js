const cliTools={
  codex:{title:'Codex CLI',command:'codex',logo:'openai',color:'neutral',docs:'https://developers.openai.com/codex/cli/'},
  antigravity:{title:'Antigravity CLI',command:'agy',logo:'antigravity-color',color:'lilac',docs:'https://antigravity.google/docs/cli/tutorial/'},
  claude:{title:'Claude Code',command:'claude',logo:'claude-color',color:'peach',docs:'https://code.claude.com/docs/en/quickstart'}
};
const cliStarters={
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
  relay:{title:'三步 CLI 协作',description:'拆解任务、按计划执行并核对成果。',icon:'workflow',color:'blue',
    request:'用 Codex 拆解任务、Antigravity 执行计划、Claude Code 核对并交付成果。请设计各自所需的输入和输出。'}
};
function cliBadge(id){
  const tool=cliTools[id];
  return tool?{...tool,modelLabel:tool.title}:{title:'选择 CLI',modelLabel:'待选择 CLI',color:'neutral',icon:'workflow'};
}
function cliStep(cli,name,task){
  return {id:key(),type:'cli',cli,name:name||cliTools[cli].title,prompt:task||'根据收到的输入完成本步任务。',x:0,y:0,
    inputs:[goalInput(),input('handoff','object','var.incoming')],fields:[def('result','string','本步结果')],delivery:'single'};
}
function createCliDesign(){
  const start=control('start','start'),end=control('end','end');
  const flow={uid:key(),contractVersion:2,engine:'cli',template:'cli-blank',name:'新协作流程',goal:'',material:'',
    limit:60,dispatch:'pipeline',nodes:[start,end],edges:[edge(start.id,end.id)]};
  arrange(flow);return flow;
}
function cliCopy(old){
  const copy=structuredClone(old);
  copy.uid=key();copy.name=old.name+' · CLI';copy.engine='cli';delete copy.connection;
  for(const n of copy.nodes.filter(n=>providers.includes(n.type))){
    n.fields??=structuredClone(schema(n));n.prompt=(n.focus||n.prompt||'根据收到的输入完成本步任务。')+modelCriteria(n);
    n.type='cli';n.cli='';
    for(const k of ['role','focus','definitionId','localMode','categories','checks','model','useOwnModel','ownModel'])delete n[k];
  }
  return copy;
}
