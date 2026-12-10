function editNode(n){
  if(n?.type==='discussion')return openDiscussion(n);
  if(n?.type==='agent')return !running&&(canvasDraft||!currentRun&&!webState.designs.some(entry=>entry.id===graph.uid&&entry.hasRuns))?
    editCliStep(n):openNodeSession(n);
  if(running||!n)return;
  if(n.type==='pool')return editPool(n);
  if(n.type==='approval')return editApproval(n);
  const meta=appearance(n);
  let options='';
  if(n.type==='join')options=select('joinMode','何时继续',{all:'同一任务的各路结果都到齐',any:'每收到一路就继续'},n.joinMode||'all')+select('pairMode','多条数据如何配对',{task:'按同一任务配对',arrival:'按各路到达顺序'},n.pairMode||'task')+select('mergeArtifacts','合并 Git 产物',{no:'关闭',yes:'按输入顺序合并'},n.mergeArtifacts?'yes':'no');
  if(n.type==='end'){
    const sources={'auto':'自动选择交付物'};
    for(const prior of ancestors(n.id))for(const f of schema(prior))sources[prior.id+'.'+f.name]=prior.name+' · '+(f.note||f.name);
    options=select('deliver','交付内容',sources,n.deliver||'auto')+select('finish','到达后',{all:'收集全部交付',first:'获得首个合格结果即停止'},n.finish||'all')+
      select('requiredHumanApproval','Git 发布前人工审批',{'':'未配置',...Object.fromEntries(ancestors(n.id).filter(node=>node.type==='approval').map(node=>[node.id,node.name]))},n.requiredHumanApproval??'');
  }
  if(n.type==='start')options='<p>从运行面板的任务目标与原始材料开始。</p>';
  if(n.type==='loop')options=field('maxReworks','最多返工几次？',n.maxReworks??0,'number')+'<small>达到上限时保存稿件并暂停。填 0 可持续返工，直至检查通过或达到工作流总步数上限。</small>';
  if(n.type==='branch')options='<p>把同一份任务交给满足条件的后续步骤。</p>';
  const incoming=graph.edges.filter(e=>e.to===n.id).map(e=>find(e.from).name);
  const brief=modelLead(meta)+field('name','步骤名称',n.name)+options+
    '<div class="handoffSummary"><div><small>接收自</small><b>'+esc(incoming.join('、')||'运行面板')+'</b></div><div><small>交付</small><b>'+esc(meta.action)+'</b></div></div>';
  form('编辑步骤',brief+nextStepOptions(n)+'<button type=button id="nodeDetails" class="disclosure">'+I['sliders-horizontal']+'详细设置'+I['chevron-right']+'</button>',applyBasic,n.type==='start'?null:()=>{graph.nodes=graph.nodes.filter(p=>p!==n);graph.edges=graph.edges.filter(e=>e.to!==n.id&&e.from!==n.id)});
  function applyBasic(v){
    const patch={name:v.name.trim()};
    if(!patch.name){alert('请填写步骤名称');return false}
    if(n.type==='loop'){
      const limit=Number(v.maxReworks);
      if(!v.maxReworks.trim()||!Number.isSafeInteger(limit)||limit<0){alert('返工次数需为 0 或正整数');return false}
      patch.maxReworks=limit;
    }
    for(const prop of ['deliver','finish','joinMode','pairMode'])if(v[prop])patch[prop]=v[prop];
    if(n.type==='end')patch.requiredHumanApproval=v.requiredHumanApproval||undefined;
    if(n.type==='join')patch.mergeArtifacts=v.mergeArtifacts==='yes';
    Object.assign(n,patch);
    return true;
  }
  $('#nodeDetails').onclick=()=>{
    const values=Object.fromEntries(new FormData(dlg.querySelector('form')));
    if(applyBasic(values)){save();controlEditor(n)}
  };
  if($('#connectStep'))$('#connectStep').onclick=()=>{const v=Object.fromEntries(new FormData(dlg.querySelector('form')));if(applyBasic(v)){save();connectNodes(n,find(v.connectTo))}};
}
function basicEdgePreset(e){
  const a=phaseRule(e,'first'),b=phaseRule(e,'rework');
  if(a.op==='always'&&b.op==='always')return 'always';
  if(a.op==='always'&&b.op==='never')return 'first';
  if(a.op==='never'&&b.op==='always')return 'rework';
  if([a,b].every(r=>r.op==='equals'&&r.field==='approved'&&r.value===a.value))return a.value==='true'?'yes':'no';
  return 'keep';
}
const inputTitles={goal:'任务目标',material:'原始材料',handoff:'交接资料',message:'交接资料',previousDraft:'上一稿',feedback:'修改意见',draft:'待检查稿件'};
function edgeReceipt(edge){
  if(edge.fieldMap)return fieldMapReceipt(edge);
  const from=find(edge.from),to=find(edge.to),fields=schema(from);
  const sourceName=key=>{
    if(key==='var.goal')return '任务面板的目标';
    if(key==='var.material')return '任务面板的原始材料';
    if(key==='var.round')return '本次轮次';
    if(key==='var.incoming')return bindings(edge).map(p=>fields.find(f=>f.name===p.source)?.note||p.source).join('、')||'空消息';
    for(const n of [...ancestors(to.id),to])for(const f of schema(n)){
      if(n.id+'.'+f.name===key||(f.publish&&'var.'+f.publish===key))return n.name+' · '+(f.note||f.name);
    }
    return key+'（需重新绑定）';
  };
  const pairs=isTaskNode(to)?(to.inputs??[goalInput()]).map(f=>{
    const override=edge.inputMap?.[f.name];
    return [sourceName(override?from.id+'.'+override:f.source),inputTitles[f.name]||f.name];
  }):bindings(edge).map(b=>[fields.find(f=>f.name===b.source)?.note||b.source,b.target]);
  return '<details class="receipt"><summary>传递哪些内容 <small>'+pairs.length+' 项</small></summary><div class="receiptRows">'+pairs.map(([source,target])=>'<div><span>'+esc(source)+'</span>'+I['chevron-right']+'<b>'+esc(target)+'</b></div>').join('')+'</div></details>';
}
function edgeHistory(edge){
  const runs=records.filter(r=>r.nodeId===edge.from&&r.routes?.some(route=>route.id===edge.id));
  if(!runs.length)return '';
  return '<details class="receipt"><summary>本次走线记录 <small>'+runs.length+' 次判断</small></summary>'+runs.map(r=>{
    const result=r.routes.find(route=>route.id===edge.id);
    const packet=JSON.parse(r.output);
    const label='第 '+r.round+' 轮'+(packet.sequence?' · 第 '+packet.sequence+' 条':'');
    return '<details class="ruleRecord"><summary><b>'+label+'</b><span class="'+(result.taken?'taken':'skipped')+'">'+(result.taken?'已交接':'已跳过')+'</span></summary><small>当时的条件</small><p>'+esc(result.condition)+'</p><small>当时的上游输出</small><pre>'+esc(JSON.stringify(packet.produced,null,2))+'</pre></details>';
  }).join('')+'</details>';
}
function editEdge(e){
  if(running)return;
  if(matchMedia('(min-width: 801px)').matches)return editFieldMap(e);
  const from=find(e.from),to=find(e.to),preset=basicEdgePreset(e);
  const options={always:'每次完成都交接',first:'只在首轮交接',rework:'只在返工时交接'};
  if(schema(from).some(f=>f.name==='approved'&&f.type==='boolean'))Object.assign(options,{yes:'检查通过时',no:'需要修改时'});
  if(preset==='keep')options.keep='沿用当前详细条件';
  const endpoint=n=>'<span>'+roleBadge(appearance(n))+'<b>'+esc(n.name)+'</b></span>';
  const summary='<div class="edgePair">'+endpoint(from)+I['chevron-right']+endpoint(to)+'</div>';
  const rules='<div class="roundRules">'+Object.entries(phaseNames).map(([phase,name])=>'<div><small>'+name+'</small><span>'+esc(describe(phaseRule(e,phase)))+'</span></div>').join('')+'</div>';
  form('编辑交接',summary+select('when','什么时候交给下一步？',options,preset)+rules+edgeReceipt(e)+edgeHistory(e)+'<div class="edgeActions"><button type=button id="insertHere">'+I.plus+'在这里添加步骤</button><button type=button id="edgeDetails">'+I['sliders-horizontal']+'详细条件与字段</button></div>',v=>setRule(v.when),()=>graph.edges=graph.edges.filter(x=>x!==e));
  function setRule(value){
    if(value===preset||value==='keep')return;
    const always={op:'always',value:''},never={op:'never',value:''};
    if(value==='first'||value==='rework')e.phases=value==='first'?{first:always,rework:never}:{first:never,rework:always};
    else{const rule=value==='always'?always:{op:'equals',field:'approved',value:String(value==='yes')};e.phases={first:{...rule},rework:{...rule}}}
  }
  dlg.querySelector('[name=when]').onchange=event=>{
    const messages={always:['始终通过','始终通过'],first:['始终通过','不走'],rework:['不走','始终通过'],yes:['检查通过','检查通过'],no:['需要修改','需要修改']};
    const previews=messages[event.target.value]||Object.keys(phaseNames).map(p=>describe(phaseRule(e,p)));
    dlg.querySelectorAll('.roundRules span').forEach((span,i)=>span.textContent=previews[i]);
  };
  $('#insertHere').onclick=()=>{setRule(dlg.querySelector('select').value);save();cliStepLibrary(e.id)};
  $('#edgeDetails').onclick=()=>{setRule(dlg.querySelector('select').value);save();editDetailedEdge(e)};
}
function insertionEdges(){return graph.edges.filter(e=>find(e.from).type!=='loop'&&find(e.to).type!=='loop')}
function defaultInsertion(edges){return edges.find(e=>find(e.to).type==='end')||edges[0]}
function pickButton(id,meta){
  return '<button class="pickCard" data-pick="'+esc(id)+'">'+roleBadge(meta)+'<span><b>'+esc(meta.title)+'</b><small>'+esc(meta.action)+'</small></span></button>';
}
function insertSteps(previous,n){
  if(!previous)return;
  if(previous.fieldMap||Object.keys(previous.inputMap||{}).length||previous.bindings){alert('此处有专属字段映射。请先恢复默认映射并保存，或选择其他交接。');return}
  const before=structuredClone(graph);
  const out=edge(n.id,previous.to);
  previous.to=n.id;graph.nodes.push(n);graph.edges.push(out);
  const issues=graphIssues();
  if(issues.length){graph=before;alert('此位置的已有规则无法自动衔接。'+issues[0]);return}
  previousDesigns.push(before);lastResult=null;
  arrange(graph);save();dlg.close();shell();draw();refitViewport();
  return true;
}
function paletteAction(id,point,eventTarget){
  if(id.startsWith('cli:')){
    const tool=id.slice(4),hit=eventTarget?.closest('[data-edge],[data-route],[data-node],.node[data-id]');
    if(point&&view.contains(eventTarget)&&!hit){
      const n=cliStep(tool);rememberDesign();n.x=point.x-dims(n)[0]/2;n.y=point.y-dims(n)[1]/2;graph.nodes.push(n);save();shell();draw();return editCliStep(n);
    }
    const route=hit?.dataset.edge||hit?.dataset.route||insertionEdges().find(e=>e.from===(hit?.dataset.node||hit?.dataset.id))?.id;
    return cliStepLibrary(route,tool);
  }
}
function connectNodes(a,b){
  if(a===b||b.type==='start'||a.type==='end')return;
  const existing=graph.edges.find(e=>e.from===a.id&&e.to===b.id);
  if(existing){editEdge(existing);return}
  rememberDesign();const e=edge(a.id,b.id);graph.edges.push(e);save();draw();editEdge(e);
}



function openDiscussion(node){
 const rows=$('#discussionHistory');
 if(rows?.dataset.node===node.id){paintDiscussion(node);return}
 openDialog('讨论 · '+esc(node.name),'<div id="discussionHistory" data-node="'+esc(node.id)+'"></div>'+
   '<footer><button type="button" id="editDiscussion" '+(running?'disabled':'')+'>编辑讨论</button></footer>');
 $('#editDiscussion').onclick=()=>editDiscussion(node);
 paintDiscussion(node);
}
function paintDiscussion(node){
 const container=$('#discussionHistory');
 if(!container||container.dataset.node!==node.id)return;
 const runs=(currentRun?.discussions??[]).filter(item=>item.nodeId===node.id);
 if(!runs.length){container.innerHTML='<p>运行后在这里查看各轮发言。</p>';return}
 const open=new Set([...container.querySelectorAll('details[open]')].map(detail=>detail.dataset.speech));
 container.innerHTML=runs.map(item=>{
  const state=item.state, rounds=Array.from({length:state.round},(_,index)=>index+1);
  return rounds.map(round=>'<section class="discussionRound"><h3>第 '+round+' 轮</h3>'+
    state.transcript.filter(speech=>speech.round===round).map(speech=>{
     const id=item.id+':'+round+':'+speech.node;
     return '<article><b>'+esc(find(speech.node)?.name||speech.node)+'</b> <small>'+ (speech.abstained?'弃权':speech.agree?'同意':'有分歧')+
      '</small><p><strong>'+esc(speech.position)+'</strong></p>'+
      (speech.reasoning?'<details data-speech="'+esc(id)+'" '+(open.has(id)?'open':'')+'><summary>理由</summary><p>'+esc(speech.reasoning)+'</p></details>':'')+'</article>';
    }).join('')+state.briefings.filter(brief=>brief.round===round).map(brief=>'<p><b>主持人小结</b> '+esc(brief.summary)+'</p>').join('')+
    '</section>').join('')+(state.conclusion?'<h3>最终结论</h3><p>'+esc(state.conclusion)+'</p>':'');
 }).join('');
}
function editPool(node){
 const limits=WeaveCore.poolLimits;
 const workers={'':'请选择静态只读 Agent',...Object.fromEntries(graph.nodes
  .filter(item=>item.type==='agent'&&WeaveCore.validPoolWorker(item)).map(agent=>[agent.id,agent.name]))};
 const sources={'':'静态清单',...Object.fromEntries([...inputSources(node)]
  .filter(([,output])=>output.type==='array').map(([id,output])=>[id,output.label]))};
 const apply=values=>{
   let items,issue='';
   if(!values.source){
    try{items=JSON.parse(values.items);issue=WeaveCore.poolItemsIssue(items)||''}
    catch{issue='请输入有效的 JSON 清单。'}
   }
   const maxConcurrent=Number(values.maxConcurrent),maxRetries=Number(values.maxRetries);
   if(!values.name.trim()||!values.worker)issue='请填写名称并选择工人模板。';
   if(!values.maxRetries.trim()||!Number.isInteger(maxRetries)||maxRetries<0||maxRetries>limits.retries||
    !Number.isInteger(maxConcurrent)||maxConcurrent<1||maxConcurrent>limits.concurrent)issue='请检查并发与重试上限。';
   if(issue){$('#poolIssue').textContent=issue;return false}
   Object.assign(node,{name:values.name.trim(),worker:values.worker,source:values.source||undefined,items,maxConcurrent,maxRetries});
  return true;
 };
 form('编辑只读任务池',field('name','名称',node.name)+select('worker','工人模板',workers,node.worker)+
  select('source','清单来源',sources,node.source??'')+'<div id="staticPoolItems">'+
  area('items','对象清单（JSON）',JSON.stringify(node.items??[],null,2))+'</div>'+
  field('maxConcurrent','最大并发（1–'+limits.concurrent+'）',node.maxConcurrent,'number')+
  field('maxRetries','单项最多重试（0–'+limits.retries+'）',node.maxRetries,'number')+
  '<p id="poolIssue" role="alert"></p>'+nextStepOptions(node),apply,()=>{
   graph.nodes=graph.nodes.filter(other=>other!==node);
   graph.edges=graph.edges.filter(edge=>edge.from!==node.id&&edge.to!==node.id);
  });
 const source=dlg.querySelector('[name=source]');
 const toggle=()=>{$('#staticPoolItems').hidden=Boolean(source.value)};
 source.onchange=toggle;toggle();
 const connect=$('#connectStep');
 if(connect)connect.onclick=()=>{
  const values=Object.fromEntries(new FormData(dlg.querySelector('form')));
  if(apply(values)){save();connectNodes(node,find(values.connectTo))}
 };
}
function editApproval(node){
 form('编辑人工审批',field('name','名称',node.name)+area('prompt','审批说明',node.prompt??'')+
  '<p>连线可根据 approved 选择发布或返工。驳回意见可通过 comment 传给返工步骤。</p>'+inputPickerMarkup+
  nextStepOptions(node),values=>{
   const inputs=readInputs();if(!inputs||!values.name.trim()||values.prompt.length>3000)return false;
   Object.assign(node,{name:values.name.trim(),prompt:values.prompt,inputs});
  },()=>{
   graph.nodes=graph.nodes.filter(other=>other!==node);
   graph.edges=graph.edges.filter(edge=>edge.from!==node.id&&edge.to!==node.id);
  });
 const readInputs=mountInputPicker(node);
}
function editDiscussion(node){
 const agents=graph.nodes.filter(isTaskNode);
 const people=agents.map(agent=>'<label class="discussionPerson"><input type="checkbox" name="person_'+esc(agent.id)+'" '+
   (node.participants.includes(agent.id)?'checked':'')+'> '+esc(agent.name)+'</label>').join('');
 const topics={'':'直接填写议题',...Object.fromEntries([...inputSources(node)].filter(([,field])=>field.type==='string')
   .map(([source,field])=>[source,field.label]))};
 form('编辑讨论',field('name','名称',node.name)+area('topic','议题',node.topic??'')+
  select('topicSource','议题来源',topics,node.topicSource??'')+'<fieldset><legend>参与者（2–6 位）</legend>'+people+'</fieldset>'+
  select('moderator','主持人',{'':'无',...Object.fromEntries(agents.map(agent=>[agent.id,agent.name]))},node.moderator??'')+
  field('maxRounds','最多讨论轮数',node.maxRounds,'number')+
  field('keepRecentRounds','保留完整发言的轮数',node.keepRecentRounds??1,'number')+
  select('endWhen','结束条件',{consensus:'本轮全员同意',moderator:'主持人决定',maxRounds:'达到最大轮数'},node.endWhen)+
  '<details><summary>背景输入</summary>'+inputPickerMarkup+'</details><p id="discussionIssue" role="alert"></p>',
  values=>{
   const participants=agents.filter(agent=>values['person_'+agent.id]!==undefined).map(agent=>agent.id);
   const maxRounds=Number(values.maxRounds),keepRecentRounds=Number(values.keepRecentRounds);
   if(!values.name.trim()||!values.topic.trim()&&!values.topicSource||participants.length<2||participants.length>6||
     participants.includes(values.moderator)||values.endWhen==='moderator'&&!values.moderator||
     !Number.isInteger(maxRounds)||maxRounds<1||maxRounds>10||!Number.isInteger(keepRecentRounds)||keepRecentRounds<0||keepRecentRounds>10){
    $('#discussionIssue').textContent='请检查名称、议题、参与者、主持人和轮数。';return false;
   }
   const inputs=readBackground();if(!inputs)return false;
   Object.assign(node,{name:values.name.trim(),topic:values.topic.trim(),topicSource:values.topicSource||undefined,
    participants,moderator:values.moderator||undefined,maxRounds,keepRecentRounds,endWhen:values.endWhen,inputs});
  },()=>{
   graph.nodes=graph.nodes.filter(other=>other!==node);
   graph.edges=graph.edges.filter(edge=>edge.from!==node.id&&edge.to!==node.id);
  });
 const readBackground=mountInputPicker(node);
}
