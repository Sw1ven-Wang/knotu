const agentLibraryKey='relay.agents.v1';
const reviewCriteria={evidence:'内容有材料依据',sources:'要点注明出处',actions:'保留已有行动项',risks:'单独列出已有风险'};
function modelCriteria(n){
  const lines=[];
  if(n.localMode==='classify'&&n.categories?.length)lines.push('可用类别',...n.categories.map(c=>c.name+(c.terms?'（'+c.terms+'）':'')));
  if(roleKey(n)==='review'){
    const checks=(n.checks??['evidence','sources','actions']).map(k=>reviewCriteria[k]).filter(Boolean);
    if(checks.length)lines.push('审核标准',...checks);
  }
  for(const f of schema(n))if(f.type==='boolean'&&f.terms)lines.push(f.name+' 的判定依据：'+f.terms);
  return lines.length?'\n'+lines.join('\n'):'';
}
function savedAgents(){
  try{return JSON.parse(localStorage.getItem(agentLibraryKey)||'[]')}catch{return []}
}
function customAgent(name,prompt,note){
  const n=node(key(),'OpenAI',name,0,0,prompt);
  n.role='custom';n.localMode='extract';
  n.inputs=[goalInput(),input('material','string','var.material',false,false),input('handoff','object','var.incoming')];
  n.fields=[def('result','string',note||'工作成果')];
  return n;
}
function agentCardAction(n){
  // Up to nine full-width characters, or a similarly short Latin phrase.
  const fits=text=>text.length>0&&text.length<=18&&text.replace(/[^\x00-\x7f]|[A-Zmw@%]/gu,'xx').length<=18;
  const duty=(n.focus||n.prompt||'').trim().replace(/^(?:你的职责是|你的任务是|你负责|请你|请|负责)\s*/u,'');
  const sentence=duty.split(/[。！？；;!?\n]|\.(?=\s|$)/u,1)[0].trim().replace(/\s+/gu,' ');
  if(fits(sentence))return sentence;
  // Recast an instruction about incoming material as an action on its subject.
  const handoff=sentence.match(/^(?:通过|根据|基于|依据|接收|收到)([^，,]+?)[，,]?\s*对其(?:进行|开展|执行)([\p{Script=Han}]{2,6})$/u);
  if(handoff){
    const verb=handoff[2];
    const subject=handoff[1].replace(/^.*(?:传来|传入|传递|提供|收到|给出)的/u,'').trim();
    const action=subject.startsWith(verb)&&subject!==verb?'按'+subject.slice(verb.length)+verb:verb+subject;
    if(subject&&fits(action))return action;
  }
  const [first,second]=sentence.split(/[，,]/u,2).map(part=>part.trim());
  const startsWithContext=/^(?:根据|基于|依据|通过|收到|接收|按|给定|作为|你是|given\b|using\b|based on\b|as a\b)/iu;
  const clause=second&&startsWithContext.test(first)?second:first;
  if(fits(clause))return clause;

  const fields=schema(n);
  if(fields.length===1){
    const note=(fields[0].note||'').trim().replace(/\s+/gu,' ').replace(/[。.!！]$/u,'');
    const label='交付'+(/^[a-z\d]/iu.test(note)?' ':'')+note;
    if(note&&fits(label))return label;
    if(fits(note))return note;
  }
  return fields.length>1?'交付 '+fields.length+' 项结果':'按职责处理输入';
}
function saveAgentDefinition(n){
  const id=n.definitionId||key(),definition=structuredClone(n);
  definition.definitionId=id;
  delete definition.id;delete definition.x;delete definition.y;
  for(const f of definition.inputs||[]){
    if(['var.goal','var.material','var.round','var.incoming'].includes(f.source))continue;
    const upstream=graph.nodes.flatMap(s=>schema(s).map(field=>({s,field}))).find(({s,field})=>s.id+'.'+field.name===f.source||(field.publish&&'var.'+field.publish===f.source));
    f.sourceName=upstream?.field.name||f.name;delete f.source;
  }
  for(const f of definition.fields||[])delete f.publish;
  const list=savedAgents().filter(a=>a.definitionId!==id);
  localStorage.setItem(agentLibraryKey,JSON.stringify([definition,...list]));n.definitionId=id;
}
function copyAgent(definition,upstream){
  const n=structuredClone(definition);n.id=key();n.x=0;n.y=0;
  const available=upstream?schema(upstream):[];
  for(const f of n.inputs||[]){
    if(['var.goal','var.material','var.round','var.incoming'].includes(f.source))continue;
    const name=f.sourceName||String(f.source||'').split('.').at(-1)||f.name;
    const match=available.find(o=>o.name===name&&o.type===f.type);
    if(!match)throw Error('「'+n.name+'」需要 '+name+'（'+types[f.type]+'），所选上游没有这个输出。请选择其他插入位置。');
    f.source=upstream.id+'.'+match.name;delete f.sourceName;
  }
  for(const f of n.fields||[])delete f.publish;
  return n;
}
function definitionChoices(){
  const options=new Map();
  for(const a of savedAgents())options.set('saved:'+a.definitionId,{label:a.name,agent:a});
  for(const n of graph.nodes.filter(n=>providers.includes(n.type))){
    if(n.definitionId&&options.has('saved:'+n.definitionId))continue;
    options.set('node:'+n.id,{label:n.name,agent:n});
  }
  for(const [id,role] of Object.entries(roles))options.set(id,{label:role.person,agent:makeRole(id)});
  return options;
}
