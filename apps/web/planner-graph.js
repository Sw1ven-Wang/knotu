// The planner describes changes to Weave's graph. It never supplies executable code.
function planObject(value,label){
  if(!value||typeof value!=='object'||Array.isArray(value))throw Error(label+'需要是一个对象');
  return value;
}
function planList(value,label,max){
  if(!Array.isArray(value)||value.length>max)throw Error(label+'格式或数量无效');
  return value;
}
function planKeys(object,allowed,label){
  for(const k of Object.keys(object))if(!allowed.includes(k))throw Error(label+'中未识别的属性 '+k);
}
function planText(value,label,max=2000){
  if(typeof value!=='string'||!value.trim()||value.length>max)throw Error('请提供有效的'+label);
  return value.trim();
}
function planChoice(value,choices,label){
  if(!choices.includes(value))throw Error(label+'无效，可选 '+choices.join('、'));
  return value;
}
function planCount(value,label){
  if(!Number.isSafeInteger(value)||value<0)throw Error(label+'必须为非负整数');
  return value;
}
function planId(value){
  if(typeof value!=='string'||!/^[a-zA-Z0-9_-]{1,80}$/.test(value)||['var','__proto__','prototype','constructor'].includes(value))throw Error('节点或连线 ID 无效');
  return value;
}
function planField(value){
  if(!validFieldName(value))throw Error('无效的字段名 '+String(value).slice(0,70));
  return value;
}
function planFlag(value,fallback){
  if(value===undefined)return fallback;
  if(typeof value!=='boolean')throw Error('首轮和返工轮必填项须为布尔值');
  return value;
}
function planFields(raw,inputs=false){
  const seen=new Set();
  const fields=planList(raw,inputs?'输入':'交付字段',128).map(item=>{
    const f=planObject(item,'字段'),name=planField(f.name),type=planChoice(f.type,Object.keys(types),'字段类型');
    if(seen.has(name))throw Error('字段名重复 '+name);
    seen.add(name);
    if(inputs)return input(name,type,planText(f.source,'输入来源',160),planFlag(f.first,true),planFlag(f.rework,true));
    return def(name,type,f.note?planText(f.note,'字段用途',1000):'',f.publish?planField(f.publish):'');
  });
  if(!inputs&&!fields.length)throw Error('CLI 步骤至少需要一个交付字段');
  return fields;
}
function planRule(raw){
  const r=planObject(raw,'走线条件'),op=planChoice(r.op,Object.keys(operators),'走线条件');
  if(op==='always'||op==='never')return {op,value:''};
  if(op==='custom')return {op,expr:planText(r.expr,'条件表达式',1600)};
  if(!['number','boolean','string'].includes(typeof r.value))throw Error('走线条件缺少比较值');
  const result={op,value:String(r.value)};
  if(op!=='round')result.field=planField(r.field);
  return result;
}
function changePlanNode(flow,raw){
  const p=planObject(raw,'节点'),id=planId(p.id);
  planKeys(p,['id','type','cli','name','prompt','inputs','fields','delivery','maxReworks','joinMode','pairMode','mergeArtifacts','finish','deliver','permission','sessionPolicy','shareContext','summaryLimit','providerProfile','workspace','topic','topicSource','participants','moderator','maxRounds','endWhen','keepRecentRounds'],'节点');
  let n=flow.nodes.find(n=>n.id===id);
  const kind=planChoice(p.type??n?.type,['agent','start','end','branch','join','loop','discussion'],'节点类型');
  if(n&&n.type!==kind)throw Error('已有节点 '+id+' 的类型不同，请使用新 ID');
  if(!n){
    if(kind==='agent'){
      for(const attr of ['name','cli','prompt','inputs','fields'])if(p[attr]===undefined)throw Error('新 CLI 节点 '+id+' 缺少 '+attr);
      n={id,type:'agent',x:0,y:0,delivery:'single'};
    }else{n=control(kind,id)}
    flow.nodes.push(n);
  }
  if(p.name!==undefined)n.name=planText(p.name,'步骤名称',100);
  if(kind==='agent'){
    if(p.cli!==undefined&&p.cli!==n.cli)n.cli=planChoice(p.cli,Object.keys(cliTools).filter(cli=>typeof enabledCliIds==='undefined'||enabledCliIds().includes(cli)),'执行工具');
    if(p.prompt!==undefined)n.prompt=planText(p.prompt,'本步任务',24000);
    if(p.fields!==undefined)n.fields=planFields(p.fields);
    if(p.inputs!==undefined)n.inputs=planFields(p.inputs,true);
    if(p.delivery!==undefined)n.delivery=planChoice(p.delivery,['single','stream'],'输出方式');
    if(p.permission!==undefined)n.permission=planChoice(p.permission,
      ['read-only','workspace-write',...(n.cli==='claude'?['workspace-write-no-shell']:[]),...(n.permission==='full'?['full']:[])],'节点权限');
    if(p.workspace!==undefined)n.workspace=planChoice(p.workspace,['shared','worktree'],'工作区');
    if(p.sessionPolicy!==undefined)n.sessionPolicy=planChoice(p.sessionPolicy,['fresh','run','persistent'],'会话策略');
    if(p.shareContext!==undefined)n.shareContext=planChoice(p.shareContext,['none','summary'],'上下文共享');
    if(p.summaryLimit!==undefined)n.summaryLimit=planCount(p.summaryLimit,'摘要长度');
    if(n.summaryLimit!==undefined&&(!n.summaryLimit||n.summaryLimit>24000))throw Error('摘要长度须在 1–24000 字之间');
    if(p.providerProfile!==undefined){
      if(p.providerProfile!==''&&!providerProfiles.some(profile=>profile.id===p.providerProfile&&profile.kind===providerKindFor(n.cli)))throw Error('提供方配置不存在或与节点 CLI 不匹配');
      n.providerProfile=p.providerProfile;
    }
  }
  if(kind==='discussion'){
    if(p.topic!==undefined)n.topic=planText(p.topic,'议题',24000);
    if(p.topicSource!==undefined)n.topicSource=planText(p.topicSource,'议题来源',220);
    if(p.inputs!==undefined)n.inputs=planFields(p.inputs,true);
    if(p.participants!==undefined)n.participants=planList(p.participants,'参与者',6).map(planId);
    if(p.moderator!==undefined)n.moderator=p.moderator?planId(p.moderator):undefined;
    if(p.maxRounds!==undefined)n.maxRounds=planCount(p.maxRounds,'轮数');
    if(p.keepRecentRounds!==undefined)n.keepRecentRounds=planCount(p.keepRecentRounds,'保留完整发言轮数');
    if(p.endWhen!==undefined)n.endWhen=planChoice(p.endWhen,['consensus','moderator','maxRounds'],'结束条件');
  }
  if(kind==='loop'&&p.maxReworks!==undefined)n.maxReworks=planCount(p.maxReworks,'返工上限');
  if(kind==='join'&&p.joinMode!==undefined)n.joinMode=planChoice(p.joinMode,['all','any'],'汇合条件');
  if(kind==='join'&&p.mergeArtifacts!==undefined)n.mergeArtifacts=planFlag(p.mergeArtifacts,false);
  if(kind==='join'&&p.pairMode!==undefined)n.pairMode=planChoice(p.pairMode,['task','arrival'],'汇合配对方式');
  if(kind==='end'&&p.finish!==undefined)n.finish=planChoice(p.finish,['all','first'],'交付方式');
  if(kind==='end'&&p.deliver!==undefined)n.deliver=planText(p.deliver,'最终交付字段',160);
}
function changePlanEdge(flow,raw){
  const p=planObject(raw,'连线'),from=planId(p.from),to=planId(p.to);
  planKeys(p,['from','to','when','first','rework','inputMap','bindings','fieldMap'],'连线');
  let e=flow.edges.find(e=>e.from===from&&e.to===to);
  if(!e){e=edge(from,to);flow.edges.push(e)}
  if(p.when!==undefined){const r=planRule(p.when);e.phases={first:r,rework:{...r}}}
  if(p.first!==undefined||p.rework!==undefined){
    const first=p.first===undefined?phaseRule(e,'first'):planRule(p.first);
    const rework=p.rework===undefined?phaseRule(e,'rework'):planRule(p.rework);
    const copyRule=r=>r.op==='custom'?{op:r.op,expr:r.expr}:{op:r.op,field:r.field,value:r.value??''};
    e.phases={first:copyRule(first),rework:copyRule(rework)};
  }
  if(p.fieldMap!==undefined){
    if(p.fieldMap===null)delete e.fieldMap;
    else{
      const map=planObject(p.fieldMap,'气泡映射');
      planKeys(map,['outputs','inputs','links','messageFields','reducers'],'气泡映射');
      for(const k of ['outputs','inputs','links'])planList(map[k],k,k==='links'?16384:128);
      e.fieldMap=structuredClone(map);delete e.inputMap;delete e.bindings;
    }
  }
  if(e.fieldMap&&(p.inputMap!==undefined||p.bindings!==undefined))throw Error('请在此连线的 fieldMap 中修改字段关系');
  if(p.inputMap!==undefined)e.inputMap=Object.fromEntries(Object.entries(planObject(p.inputMap,'字段映射')).map(([k,v])=>[planField(k),planField(v)]));
  if(p.bindings!==undefined)e.bindings=p.bindings===null?null:planList(p.bindings,'消息字段',128).map(b=>({source:planField(b.source),target:planField(b.target)}));
}
function architectureView(flow){
  const {name,goal,dispatch,limit}=flow;
  return {name,goal,dispatch,limit,nodes:flow.nodes.map(({x,y,model,...n})=>n),edges:flow.edges,channels:flow.channels??[]};
}
function architectureStamp(flow){return JSON.stringify(architectureView(flow))}
function validatePlan(flow,original){
  if(flow.nodes.length>180||flow.edges.length>550)throw Error('画布超过可处理的节点或连线数量');
  const byId=new Map(flow.nodes.map(n=>[n.id,n])),start=flow.nodes.filter(n=>n.type==='start'),ends=flow.nodes.filter(n=>n.type==='end');
  if(start.length!==1||!ends.length)throw Error('流程需要一个开始节点和至少一个交付节点');
  const links=new Set();
  for(const e of flow.edges){
    const a=byId.get(e.from),b=byId.get(e.to),pair=e.from+'>'+e.to;
    if(!a||!b||a===b||a.type==='end'||b.type==='start'||links.has(pair))throw Error('连线端点或方向无效 '+pair);
    links.add(pair);
    if(e.bindings&&new Set(e.bindings.map(b=>b.target)).size!==e.bindings.length)throw Error('同一条消息中接收字段重复');
  }
  const visiting=new Set(),done=new Set();
  function visit(n){
    if(n.type==='loop'||done.has(n.id))return;
    if(visiting.has(n.id))throw Error('循环回路必须经过返工节点');
    visiting.add(n.id);for(const e of flow.edges)if(e.from===n.id)visit(byId.get(e.to));
    visiting.delete(n.id);done.add(n.id);
  }
  flow.nodes.forEach(visit);
  const issues=WeaveCore.validateGraph(flow);
  if(issues.length)throw Error(issues.slice(0,4).map(issue=>issue.message).join('。'));
  const published=new Set(['goal','round','incoming','material']);
  for(const n of flow.nodes.filter(n=>n.type==='agent')){
    for(const f of schema(n))if(f.publish){if(published.has(f.publish))throw Error('重复的工作流变量 '+f.publish);published.add(f.publish)}
    const old=original?.nodes.find(p=>p.id===n.id),catalog=WeaveCore.inputSources(flow,n);
    for(const f of n.inputs||[]){
      const source=catalog.get(f.source);
      if(source?.earlier&&!old?.inputs?.some(o=>o.name===f.name&&o.type===f.type&&o.source===f.source))throw Error(n.name+' 的 '+f.name+' 需要绑定直接上游或工作流变量');
    }
  }
  for(const e of flow.edges){
    if(e.fieldMap||!isTaskNode(byId.get(e.to)))continue;
    for(const b of e.bindings||[]){
      const f=schema(byId.get(e.from)).find(f=>f.name===b.source);
      if(b.target!==b.source&&!byId.get(e.to).inputs?.some(i=>i.name===b.target&&i.type===f.type))throw Error('未声明消息的接收字段 '+b.target);
    }
  }
}
function compilePlan(base,change){
  const p=planObject(change,'流程变更'),allowed=['reset','name','goal','dispatch','limit','nodes','edges','removeNodes','removeEdges','channels','removeChannels'];
  planKeys(p,allowed,'流程');
  const reset=planFlag(p.reset,false),next=structuredClone(base);
  if(reset){next.nodes=[];next.edges=[];next.channels=[];next.material='';next.name='新协作流程';next.goal='完成流程并交付结果。';next.limit=60;next.dispatch='pipeline';next.template='cli-chat'}
  if(p.name!==undefined)next.name=planText(p.name,'工作流名称',140);
  if(p.goal!==undefined)next.goal=planText(p.goal,'工作流目标',3000);
  if(p.dispatch!==undefined)next.dispatch=planChoice(p.dispatch,['pipeline','serial'],'执行方式');
  if(p.limit!==undefined)next.limit=planCount(p.limit,'总步数上限');
  for(const id of planList(p.removeNodes??[],'移除节点',180)){
    if(!next.nodes.some(n=>n.id===planId(id)))throw Error('要移除的节点不存在 '+id);
    next.nodes=next.nodes.filter(n=>n.id!==id);
    if(next.channels)next.channels=next.channels.filter(c=>c.from!==id&&c.to!==id);
    next.edges=next.edges.filter(e=>e.from!==id&&e.to!==id);
  }
  for(const ref of planList(p.removeEdges??[],'移除连线',550)){
    const from=planId(ref.from),to=planId(ref.to);
    if(!base.edges.some(e=>e.from===from&&e.to===to))throw Error('要移除的连线不存在');
    next.edges=next.edges.filter(e=>e.from!==from||e.to!==to);
  }
  const ns=planList(p.nodes??[],'步骤',180),es=planList(p.edges??[],'连线',550);
  if(new Set(ns.map(n=>n.id)).size!==ns.length||new Set(es.map(e=>e.from+'>'+e.to)).size!==es.length)throw Error('一次修改中出现重复节点或连线');
  ns.forEach(n=>changePlanNode(next,n));es.forEach(e=>changePlanEdge(next,e));
  next.channels??=[];
  for(const id of planList(p.removeChannels??[],'移除通道',550).map(planId))
    next.channels=next.channels.filter(channel=>channel.id!==id);
  for(const raw of planList(p.channels??[],'通道',550)){
    const channel=planObject(raw,'通道');
    planKeys(channel,['id','from','to','kinds','maxCalls'],'通道');
    const id=planId(channel.id), old=next.channels.find(item=>item.id===id), values={...old,...channel};
    Object.assign(old??(next.channels[next.channels.length]={}),{
      id,from:planId(values.from),to:planId(values.to),kinds:planList(values.kinds,'通道类型',2).map(kind=>planChoice(kind,['delegate','message'],'通道类型')),
      maxCalls:planCount(values.maxCalls,'通道调用上限'),
    });
  }
  next.nodes=WeaveCore.worktreeDefaults(next,webState.status?.gitWorkspace===true).nodes;
  validatePlan(next,reset?null:base);
  const structure=g=>JSON.stringify([g.nodes.map(n=>n.id),g.edges.map(e=>[e.from,e.to])]);
  if(reset||structure(base)!==structure(next))arrange(next);
  return next;
}
