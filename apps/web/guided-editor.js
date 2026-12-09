const patterns = {
  parallel:{title:'并行分工',action:'两位 Agent 分头处理，再汇合结果。',icon:'git-branch',color:'lilac'},
  revision:{title:'检查并返工',action:'通过时继续，需要修改时退回执行者。',icon:'repeat',color:'rose'}
};
function editNode(n){
  if(running)return;
  if(n.type==='cli')return editCliStep(n);
  const isAgent=providers.includes(n.type),custom=n.role==='custom',meta=appearance(n);
  const help=isAgent?'<label>'+(custom?'职责与要求':'工作重点')+'<textarea name="focus" maxlength="3000">'+esc(n.focus??n.prompt)+'</textarea></label>':'';
  let options='';
  if(n.type==='join')options=select('joinMode','何时继续',{all:'同一任务的各路结果都到齐',any:'每收到一路就继续'},n.joinMode||'all')+select('pairMode','多条数据如何配对',{task:'按同一任务配对',arrival:'按各路到达顺序'},n.pairMode||'task');
  if(n.type==='end'){
    const sources={'auto':'自动选择交付物'};
    for(const prior of ancestors(n.id))for(const f of schema(prior))sources[prior.id+'.'+f.name]=prior.name+' · '+(f.note||f.name);
    options=select('deliver','交付内容',sources,n.deliver||'auto')+select('finish','到达后',{all:'收集全部交付',first:'获得首个合格结果即停止'},n.finish||'all');
  }
  if(n.type==='start')options='<p>从运行面板的任务目标与原始材料开始。</p>';
  if(n.type==='loop')options=field('maxReworks','最多返工几次？',n.maxReworks??0,'number')+'<small>达到上限时保存稿件并暂停。填 0 可持续返工，直至检查通过或达到工作流总步数上限。</small>';
  if(n.type==='branch')options='<p>把同一份任务交给满足条件的后续步骤。</p>';
  if(roleKey(n)==='review'){
    const checks=n.checks||['evidence','sources','actions'];
    options+='<fieldset class="reviewChecks"><legend>模型审核标准</legend>'+Object.entries(reviewCriteria).map(([k,v])=>'<label><input type="checkbox" name="check_'+k+'" '+(checks.includes(k)?'checked':'')+'>'+v+'</label>').join('')+'</fieldset>';
  }
  const incoming=graph.edges.filter(e=>e.to===n.id).map(e=>find(e.from).name);
  if(isAgent)options+=outputFieldsMarkup;
  if(custom)options+=customOptions(n);
  const brief=modelLead(meta)+field('name','步骤名称',n.name)+help+options+
    '<div class="handoffSummary"><div><small>接收自</small><b>'+esc(incoming.join('、')||'运行面板')+'</b>'+(isAgent?'<button type="button" id="nodeInputs">配置输入</button>':'')+'</div>'+(isAgent?'':'<div><small>交付</small><b>'+esc(meta.action)+'</b></div>')+'</div>';
  form(isAgent?'编辑 Agent':'编辑步骤',brief+nextStepOptions(n)+'<button type=button id="nodeDetails" class="disclosure">'+I['sliders-horizontal']+'详细设置'+I['chevron-right']+'</button>'+(isAgent?'<label class="inlineCheck"><input type="checkbox" name="reuse">将此配置保存到我的 Agent</label>':''),values=>applyBasic(values),n.type==='start'?null:()=>{graph.nodes=graph.nodes.filter(p=>p!==n);graph.edges=graph.edges.filter(e=>e.to!==n.id&&e.from!==n.id)});
  const readOutputs=isAgent?mountOutputFields(n):null;
  function applyBasic(v,saveToLibrary=true){
    const patch={name:v.name.trim()};
    if(!patch.name){alert('请填写步骤名称');return false}
    if(isAgent){
      patch.focus=v.focus.trim();patch.prompt=patch.focus;
      if(custom&&!patch.focus){alert('请填写 Agent 的职责');return false}
      patch.fields=readOutputs();if(!patch.fields)return false;
      if(custom&&!readCustomOptions(patch,v))return false;
      if(roleKey(n)==='review')patch.checks=['evidence','sources','actions','risks'].filter(k=>v['check_'+k]);
    }
    if(n.type==='loop'){
      const limit=Number(v.maxReworks);
      if(!v.maxReworks.trim()||!Number.isSafeInteger(limit)||limit<0){alert('返工次数需为 0 或正整数');return false}
      patch.maxReworks=limit;
    }
    for(const prop of ['deliver','finish','joinMode','pairMode'])if(v[prop])patch[prop]=v[prop];
    if(isAgent){
      if(!applyNodeChanges(n,patch))return false;
    }else Object.assign(n,patch);
    if(isAgent&&v.reuse&&saveToLibrary)saveAgentDefinition(n);
    return true;
  }
  const openSettings=editor=>{
    const values=Object.fromEntries(new FormData(dlg.querySelector('form')));
    if(applyBasic(values,false)){save();editor(n,!!values.reuse)}
  };
  $('#nodeDetails').onclick=()=>openSettings(editDetailedNode);
  if(isAgent)$('#nodeInputs').onclick=()=>openSettings(editNodeInputs);
  if(custom)wireCustomOptions(n);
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
  $('#insertHere').onclick=()=>{setRule(dlg.querySelector('select').value);save();stepLibrary(e.id)};
  $('#edgeDetails').onclick=()=>{setRule(dlg.querySelector('select').value);save();editDetailedEdge(e)};
}
function insertionEdges(){return graph.edges.filter(e=>find(e.from).type!=='loop'&&find(e.to).type!=='loop')}
function defaultInsertion(edges){return edges.find(e=>roleKey(find(e.to))==='write')||edges.find(e=>find(e.to).type==='end')||edges[0]}
function stepLibrary(edgeId,role){
  if(running)return;
  if(graph.engine==='cli')return cliStepLibrary(edgeId,role);
  const available=insertionEdges(),initial=available.find(e=>e.id===edgeId)||defaultInsertion(available);
  const definitions=definitionChoices();
  const personal=[...definitions].filter(([id])=>id.startsWith('saved:'));
  const personalCards=personal.map(([id,{label,agent}])=>pickButton(id,{...appearance(agent),title:label})).join('');
  const existing=role?.startsWith('node:')&&definitions.has(role)?pickButton(role,{...appearance(definitions.get(role).agent),title:definitions.get(role).label}):'';
  const extras=Object.fromEntries(['branch','join','loop','end'].map(id=>[id,controlRoles[id].title]));
  const controls='<details class="settingsDetails"><summary>单独放置控制节点</summary>'+select('controlType','节点类型',extras,'branch')+'<button type=button id="placeControl">放到画布</button></details>';
  const add='<button type="button" id="makeAgent" class="newAgentAction">'+I.plus+'创建自己的 Agent</button>';
  if(!initial){
    openDialog('添加步骤',add+controls);
  }else openDialog('添加步骤',select('insertion','插入位置',Object.fromEntries(available.map(e=>[e.id,find(e.from).name+'  →  '+find(e.to).name])),initial.id)+add+
    (personalCards||existing?'<h3>可用 Agent</h3><div class="pickGrid">'+personalCards+existing+'</div>':'')+
    '<h3>组合步骤</h3><div class="pickGrid">'+Object.entries(patterns).map(([id,meta])=>pickButton(id,meta)).join('')+'</div><div id="patternOptions"></div>'+
    '<details class="settingsDetails" id="roleExamples"><summary>使用示例角色</summary><div class="pickGrid">'+Object.keys(roles).map(id=>pickButton(id,appearance(definitions.get(id).agent))).join('')+'</div></details>'+controls+
    '<footer><span class="muted grow">自动连接前后步骤</span><button class=dark id=insertStep>添加到流程</button></footer>');
  $('#makeAgent').onclick=()=>createAgent(dlg.querySelector('[name=insertion]')?.value);
  $('#placeControl').onclick=()=>{const n=control(dlg.querySelector('[name=controlType]').value);placeSingle(n);editNode(n)};
  if(!initial)return;
  let chosen=role&&(definitions.has(role)||patterns[role])?role:personal[0]?.[0]||'';
  if(roles[chosen])$('#roleExamples').open=true;
  const insertion=dlg.querySelector('[name=insertion]');
  function configurePattern(){
    const options=Object.fromEntries([...definitions].map(([id,d])=>[id,d.label]));
    const reviewers=[...definitions].filter(([,d])=>schema(d.agent).some(f=>f.type==='boolean'));
    const reviewerOptions=Object.fromEntries(reviewers.map(([id,d])=>[id,d.label]));
    const source=find(graph.edges.find(e=>e.id===insertion.value).from);
    let content='';
    if(chosen==='parallel')content=select('left','第一路 Agent',options,personal[0]?.[0]||'read')+select('right','第二路 Agent',options,personal[1]?.[0]||'plan');
    if(chosen==='revision'){
      const workers={...options};
      if(providers.includes(source.type))workers.current='上一步的 '+source.name;
      content=select('worker','收到意见后由谁返工？',workers,workers.current?'current':personal[0]?.[0]||'write')+
        select('reviewer','谁判断是否通过？',reviewerOptions,reviewers.find(([id])=>id.startsWith('saved:'))?.[0]||'review')+'<div id="passField"></div>';
    }
    $('#patternOptions').innerHTML=content;
    if(chosen==='revision'){
      const menu=dlg.querySelector('[name=reviewer]');
      const fields=()=>{const bools=schema(definitions.get(menu.value).agent).filter(f=>f.type==='boolean');$('#passField').innerHTML=select('passField','哪个输出为真时通过？',Object.fromEntries(bools.map(f=>[f.name,f.note||f.name])),bools[0].name)};
      menu.onchange=fields;fields();
    }
  }
  const paint=()=>{for(const b of dlg.querySelectorAll('[data-pick]')){b.classList.toggle('selected',b.dataset.pick===chosen);b.setAttribute('aria-pressed',String(b.dataset.pick===chosen))}$('#insertStep').disabled=!chosen;configurePattern()};
  for(const b of dlg.querySelectorAll('[data-pick]'))b.onclick=()=>{chosen=b.dataset.pick;paint()};
  insertion.onchange=configurePattern;paint();
  $('#insertStep').onclick=()=>{
    const previous=graph.edges.find(e=>e.id===insertion.value),source=find(previous.from);
    const selected=name=>dlg.querySelector('[name="'+name+'"]')?.value;
    const get=(id,up)=>copyAgent(definitions.get(id).agent,up);
    try{
      if(chosen==='parallel')insertSteps(previous,chosen,{left:id=>get(selected('left'),id),right:id=>get(selected('right'),id)});
      else if(chosen==='revision')insertSteps(previous,chosen,{worker:selected('worker')==='current'?source:get(selected('worker'),source),reviewer:id=>get(selected('reviewer'),id),pass:selected('passField')});
      else insertSteps(previous,get(chosen,source));
    }catch(error){alert(error.message)}
  };
}
function pickButton(id,meta){
  return '<button class="pickCard" data-pick="'+esc(id)+'">'+roleBadge(meta)+'<span><b>'+esc(meta.title)+'</b><small>'+esc(meta.action)+'</small></span></button>';
}
function insertSteps(previous,choice,settings={}){
  if(!previous)return;
  if(previous.fieldMap||Object.keys(previous.inputMap||{}).length||previous.bindings){alert('此处有专属字段映射。请先恢复默认映射并保存，或选择其他交接。');return}
  const before=structuredClone(graph);
  const source=find(previous.from),target=find(previous.to),members=[],links=[];
  const add=n=>{members.push(n);return n};
  const link=(a,b)=>links.push(edge(a.id,b.id));
  let first,last;
  if(choice==='parallel'){
    const fork=add(control('branch')),reader=add(settings.left(fork)),planner=add(settings.right(fork)),join=add(control('join'));
    link(fork,reader);link(fork,planner);link(reader,join);link(planner,join);first=fork;last=join;
  }else if(choice==='revision'){
    const writer=settings.worker===source?source:add(settings.worker);
    const reviewer=add(settings.reviewer(writer)),loop=add(control('loop'));
    if(writer!==source)link(writer,reviewer);
    const fail=edge(reviewer.id,loop.id,'equals','false');fail.field=settings.pass;links.push(fail);link(loop,writer);
    first=writer===source?reviewer:writer;last=reviewer;
  }else{first=last=add(choice)}
  const out=edge(last.id,target.id);
  if(choice==='revision')Object.assign(out,{op:'equals',field:settings.pass,value:'true'});
  links.push(out);previous.to=first.id;
  graph.nodes.push(...members);graph.edges.push(...links);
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
  if(/^(role|node|saved):/.test(id)){
    const hit=eventTarget?.closest('[data-edge],[data-route],[data-node],.node[data-id]'),nodeId=hit?.dataset.node||hit?.dataset.id;
    const targetEdge=hit?.dataset.edge||hit?.dataset.route||insertionEdges().find(e=>e.from===nodeId)?.id||insertionEdges().find(e=>e.to===nodeId)?.id;
    stepLibrary(targetEdge,id.startsWith('role:')?id.slice(5):id);
  }else add(id,point);
}
function connectNodes(a,b){
  if(a===b||b.type==='start'||a.type==='end')return;
  const existing=graph.edges.find(e=>e.from===a.id&&e.to===b.id);
  if(existing){editEdge(existing);return}
  rememberDesign();const e=edge(a.id,b.id);graph.edges.push(e);save();draw();editEdge(e);
}

