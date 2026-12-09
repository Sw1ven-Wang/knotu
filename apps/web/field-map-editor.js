function editFieldMap(edge){
 if(running||!edge)return;
 const from=find(edge.from),to=find(edge.to),task=isTaskNode(to),phases=Object.keys(phaseNames);
 const upstream={...from,fields:structuredClone(schema(from))};
 const downstream={...to,inputs:structuredClone(to.inputs??[goalInput()])};
 const baseline=JSON.stringify([edge,schema(from),to.inputs]);
 let map=structuredClone(edge.fieldMap??defaultFieldMap(edge)),mapEdited=false,reset=false,rulesEdited=false;
 let sourceEdited=false,targetEdited=false,ruleDraft=Object.fromEntries(phases.map(p=>[p,phaseRule(edge,p)]));
 const lifetime=new AbortController(),signal=lifetime.signal;
 const endHead=(node,label,side)=>'<div class="mapEndHead">'+roleBadge(appearance(node))+'<div><small>'+label+'</small><strong title="'+esc(node.name)+'">'+esc(node.name)+'</strong></div><button type="button" class="mapAdd" data-add="'+side+'">'+I.plus+'添加'+(side==='outputs'?'输出':'输入')+'</button></div>';
 dlg.innerHTML='<form class="mapEditor"><header class="mapTitle"><div class="mapTitleIcon">'+I.workflow+'</div><div><small>'+esc(graph.name||'协作流程')+'</small><h2>编辑交接</h2></div><button type="button" class="mapClose" aria-label="关闭">'+I.x+'</button></header>'+
  '<div class="mapSwitchRow"><nav class="mapTabs" aria-label="交接设置"><button type="button" aria-pressed="true" id="mappingTab">字段映射</button><button type="button" aria-pressed="false" id="edgeDetails">走线条件</button></nav><div class="mapRuleSummary"></div></div>'+
  '<section class="mapMain"><div class="mapHeadings">'+endHead(upstream,'上游输出','outputs')+endHead(downstream,'下游输入','inputs')+'</div>'+
  '<div class="mapWindow"><div class="mapStage"><span aria-hidden="true" class="flowDirection ingress">'+I['arrow-right']+'</span>'+
  '<svg class="mapWires" role="group" aria-label="字段连线"></svg><div class="mapLane mapOutputs"></div><div class="mapLane mapInputs"></div>'+
  '<span aria-hidden="true" class="flowDirection egress">'+I['arrow-right']+'</span></div></div>'+
  '<div class="mapGuidance"><span class="mapCount"></span><span class="mapInstruction">拖动圆点连接字段，点选连线可断开。</span><button type="button" class="mapDisconnect" hidden>断开所选连线</button></div></section>'+
  '<section class="mapConditions" hidden><div class="mapPhases phaseGrid"></div>'+edgeHistory(edge)+'</section>'+
  '<aside class="mapPicker" hidden aria-label="选择字段"></aside><div class="mapFeedback" role="status" aria-live="polite"></div>'+
  '<footer class="mapFooter"><details class="mapMore"><summary>更多操作</summary><div><button type="button" id="resetMap">恢复默认映射</button><button type="button" id="insertHere">在这里添加步骤</button><button type="button" id="deleteMapEdge">删除整条交接</button></div></details><span class="grow"></span><button type="button" class="mapCancel">取消</button><button type="submit" class="dark">保存</button></footer></form>';
 const form=dlg.querySelector('.mapEditor'),get=s=>form.querySelector(s),picker=get('.mapPicker'),phaseHost=get('.mapPhases');
 const catalog=side=>side==='outputs'?schema(upstream):edgeInputFields(edge,map,downstream,upstream);
 const inputs=()=>catalog('inputs');
 let feedbackTimer;
 const notify=(message='',error=false)=>{
  clearTimeout(feedbackTimer);
  const box=get('.mapFeedback');box.textContent=message;box.classList.toggle('invalid',error);
  if(message&&!error)feedbackTimer=setTimeout(()=>{box.textContent=''},2600);
 };
 signal.addEventListener('abort',()=>clearTimeout(feedbackTimer),{once:true});
 const closePicker=()=>{picker.hidden=true;picker.replaceChildren()};
 function inputNote(f,links){
  if(!f)return '请移除或重新选择';
  if(links.length>1)return ({string:'按左侧顺序分段拼接',array:'按左侧顺序合并',object:'按字段名收集',number:'合并数值',boolean:'合并判断'})[f.type];
  if(links[0]?.key)return '接收为 '+links[0].key;
  if(!links.length&&task){
   if(!localFieldInput(f,upstream))return '默认来源 · '+(inputSources(to).get(f.source)?.label||f.source);
   if(f.first||f.rework)return (f.first&&f.rework?'两轮必填':f.first?'首轮必填':'返工必填')+' · 待连线';
  }
  return f.note||(!links.length?'待连线':f.first&&f.rework?'两轮必填':'');
 }
 function changed(){
  reset=false;mapEdited=true;canvas.render();updateCount();
 }
 function updateCount(){
  get('.mapCount').textContent=map.links.length+' 条连线';
  const connected=new Set(map.links.map(l=>l.target));
  const missing=task&&(mapEdited||edge.fieldMap&&!reset)&&inputs().find(f=>localFieldInput(f,upstream)&&!connected.has(f.name)&&phases.some(p=>f[p]&&ruleDraft[p].op!=='never'));
  get('.mapInstruction').textContent=missing?'「'+missing.name+'」为必填输入，请为它连线。':'拖动圆点连接字段，点选连线可断开。';
 }
 function showRuleSummary(rules){
  const first=describe(rules.first),rework=describe(rules.rework);
  const groups=first===rework?[['首轮 / 返工轮',first]]:[['首轮',first],['返工轮',rework]];
  get('.mapRuleSummary').innerHTML=groups.map(([phase,text])=>'<span title="'+esc(phase+' · '+text)+'"><small>'+phase+'</small> '+esc(text)+'</span>').join('');
 }
 function attach(source,target){
  const s=catalog('outputs').find(f=>f.name===source),t=inputs().find(f=>f.name===target);
  if(!s||!t||!acceptsOutput(s,t)){notify('只能连接已声明且类型兼容的字段',true);return false}
  const link={source,target};
  if(t.source==='var.incoming')link.key=source;
  map.links.push(link);
  const issue=fieldMapIssue(edge,map,upstream,downstream);
  if(issue){map.links.pop();notify(issue,true);return false}
  return true;
 }
 function remove(side,name){
  const attr=side==='outputs'?'source':'target';
  map[side]=map[side].filter(n=>n!==name);map.links=map.links.filter(l=>l[attr]!==name);
  if(side==='inputs'&&map.reducers)delete map.reducers[name];
  changed();notify('已移除这条交接中的「'+name+'」');
 }
 const canvas=mountFieldCanvas(get('.mapStage'),{
  mapping:()=>map,catalog,connect:attach,changed,notify,signal,remove,inputNote,add:showPicker,
  onSelect:link=>{get('.mapDisconnect').hidden=!link},
  focusDisconnect:()=>get('.mapDisconnect').focus()
 });
 function showPicker(side){
  const left=side==='outputs',label=left?'输出':'输入',all=catalog(side),available=all.filter(f=>!map[side].includes(f.name));
  notify();picker.hidden=false;picker.dataset.side=side;
  picker.innerHTML='<div class="pickerTitle"><strong>添加'+label+'气泡</strong><button type="button" aria-label="关闭字段选择">'+I.x+'</button></div>'+
   '<input type="search" class="pickerSearch" aria-label="搜索可选'+label+'" placeholder="搜索已声明的'+label+'"><div class="pickerOptions"></div>'+
   ((left?isTaskNode(from):true)?'<button type="button" class="declareField">'+I.plus+(left?'在上游声明新输出':task?'从上游输出创建输入':'从上游输出创建接收字段')+'</button>':'');
  const search=picker.querySelector('input'),list=picker.querySelector('.pickerOptions');
  function filter(){
   list.replaceChildren();const fields=available.filter(f=>fieldMatches(f,search.value));
   for(const f of fields){
    const b=document.createElement('button');b.type='button';b.dataset.field=f.name;b.innerHTML='<b>'+esc(f.name)+'</b><small>'+esc(types[f.type])+'</small>';
    if(f.note)b.title=f.note;
    b.onclick=()=>{map[side].push(f.name);closePicker();changed();notify('已添加「'+f.name+'」，可拖动圆点连线')};list.append(b);
   }
   if(!fields.length){const p=document.createElement('p');p.textContent=search.value?'没有匹配的字段':'已显示全部已声明的'+label;list.append(p)}
  }
  picker.querySelector('.pickerTitle button').onclick=closePicker;
  if(picker.querySelector('.declareField'))picker.querySelector('.declareField').onclick=()=>declareField(left);
  search.oninput=filter;filter();search.focus();
 }
 function declareField(left){
  const sourceChoices=Object.fromEntries(schema(upstream).map(f=>[f.name,f.name+' · '+types[f.type]]));
  const title=left?'在上游声明新输出':task?'从上游输出创建输入':'创建接收字段';
  picker.innerHTML='<div class="pickerTitle"><strong>'+title+'</strong><button type="button" aria-label="关闭字段选择">'+I.x+'</button></div>'+
   (left?field('newOutputName','输出字段名','')+select('newOutputType','类型',types,'string')+field('newOutputNote','用途（可选）',''):
    select('sourceChoice','选择上游已声明的输出',sourceChoices,Object.keys(sourceChoices)[0])+
    (task?'<div class="checks"><label><input type="checkbox" name="newFirst"> 首轮必填</label><label><input type="checkbox" name="newRework"> 返工轮必填</label></div>':''))+
   '<p class="pickerIssue" role="alert"></p><button type="button" class="confirmField">'+(left?'加入输出':'创建并连线')+'</button>';
  picker.querySelector('.pickerTitle button').onclick=closePicker;
  const issue=picker.querySelector('.pickerIssue');
  picker.querySelector('.confirmField').onclick=()=>{
   if(left){
    const name=form.elements.newOutputName.value.trim();
    if(!validFieldName(name)||schema(upstream).some(f=>f.name===name)){issue.textContent='请填写有效且唯一的输出字段名';return}
    const type=form.elements.newOutputType.value;
    if(!Object.hasOwn(types,type)){issue.textContent='请选择有效的输出类型';return}
    upstream.fields.push(def(name,type,form.elements.newOutputNote.value.trim()));
    sourceEdited=true;map.outputs.push(name);
   }else{
    const f=schema(upstream).find(f=>f.name===form.elements.sourceChoice.value);
    if(!f){issue.textContent='请选择上游实际存在的输出';return}
    const name=availableName(f.name,new Set(inputs().map(i=>i.name)));
    if(task){
     downstream.inputs.push(input(name,f.type,from.id+'.'+f.name,form.elements.newFirst.checked,form.elements.newRework.checked));
     targetEdited=true;
    }else map.messageFields.push({name,type:f.type});
    map.inputs.push(name);if(!map.outputs.includes(f.name))map.outputs.push(f.name);
    map.links.push({source:f.name,target:name});
   }
   closePicker();changed();notify(left?'新输出将在保存时写入上游节点':'新接收字段已连线，将随本次保存生效');
  };
  picker.querySelector('input,select')?.focus();
 }
 function collectRules(){
  const result={};
  for(const phase of phases){
   const op=form.elements['op_'+phase].value,c={op};
   if(op==='custom')c.expr=form.elements['expr_'+phase].value.trim();
   else if(!['always','never'].includes(op)){
    c.value=form.elements['value_'+phase].value;if(op!=='round')c.field=form.elements['field_'+phase].value;
   }
   result[phase]=c;
  }
  return result;
 }
 function tab(conditions){
  closePicker();notify();
  if(phaseHost.childElementCount&&rulesEdited)ruleDraft=collectRules();
  showRuleSummary(ruleDraft);updateCount();
  get('.mapMain').hidden=conditions;get('.mapConditions').hidden=!conditions;
  get('#mappingTab').setAttribute('aria-pressed',String(!conditions));get('#edgeDetails').setAttribute('aria-pressed',String(conditions));
  if(conditions){
   const draft={...edge,phases:ruleDraft};
   phaseHost.innerHTML=phases.map(p=>phasePanel(draft,p,upstream)).join('');wirePhasePanels(phaseHost,upstream);
  }else canvas.schedule();
 }
 function saveChanges(){
  if(running||!graph.edges.includes(edge)||find(from.id)!==from||find(to.id)!==to||JSON.stringify([edge,schema(from),to.inputs])!==baseline){
   notify('工作流已经更新，请重新打开这条连线',true);return false;
  }
  if(!mapEdited&&!reset&&!rulesEdited&&!sourceEdited&&!targetEdited){
   const issue=fieldMapIssue(edge,map,upstream,downstream);
   if(issue){notify(issue,true);return false}
   return true;
  }
  if(rulesEdited)ruleDraft=collectRules();
  for(const phase of phases){
   const err=conditionIssue(upstream,ruleDraft[phase]);
   if(err){tab(true);notify(phaseNames[phase]+' · '+err,true);return false}
  }
  if(mapEdited||edge.fieldMap&&!reset){
   const err=fieldMapIssue(edge,map,upstream,downstream);if(err){tab(false);notify(err,true);return false}
  }
  const before=structuredClone(graph),previousIssues=new Set(graphIssues()),savedEdge={...edge};
  const oldFields=from.fields,oldRole=from.role,oldInputs=to.inputs;
  if(sourceEdited)Object.assign(from,preserveNodeRole(from,{fields:upstream.fields}));
  if(targetEdited)to.inputs=downstream.inputs;
  if(reset||mapEdited){delete edge.inputMap;delete edge.bindings;if(reset)delete edge.fieldMap;else edge.fieldMap=map}
  if(rulesEdited)edge.phases=ruleDraft;
  const issue=graphIssues().find(issue=>!previousIssues.has(issue));
  if(issue){
   for(const name of ['fieldMap','phases','inputMap','bindings'])delete edge[name];
   Object.assign(edge,savedEdge);
   if(sourceEdited){
    if(oldFields===undefined)delete from.fields;else from.fields=oldFields;
    if(oldRole===undefined)delete from.role;else from.role=oldRole;
   }
   if(targetEdited){if(oldInputs===undefined)delete to.inputs;else to.inputs=oldInputs}
   notify(issue,true);return false;
  }
  previousDesigns.push(before);save();shell();draw();return true;
 }
 form.onsubmit=e=>{e.preventDefault();if(!picker.hidden){picker.querySelector('.confirmField')?.click();return}if(saveChanges())dlg.close()};
 form.querySelectorAll('.mapClose,.mapCancel').forEach(b=>b.onclick=()=>dlg.close());
 get('#mappingTab').onclick=()=>tab(false);get('#edgeDetails').onclick=()=>tab(true);
 const ruleChanged=()=>{rulesEdited=true;showRuleSummary(collectRules())};
 const editRule=event=>{if(/^(op|field|value|expr)_(first|rework)$/.test(event.target.name))ruleChanged()};
 phaseHost.addEventListener('input',editRule);phaseHost.addEventListener('change',editRule);
 // Expression tokens insert text programmatically.
 phaseHost.addEventListener('click',e=>{if(e.target.closest('.tokens button'))ruleChanged()});
 form.querySelectorAll('[data-add]').forEach(b=>b.onclick=()=>showPicker(b.dataset.add));
 form.addEventListener('pointerdown',e=>{if(!picker.hidden&&!picker.contains(e.target)&&!e.target.closest('[data-add]'))closePicker()});
 form.addEventListener('keydown',e=>{if(e.key==='Escape'&&!picker.hidden){e.preventDefault();closePicker();get('[data-add="'+picker.dataset.side+'"]').focus()}});
 get('.mapDisconnect').onclick=()=>canvas.breakLink();
 get('#resetMap').onclick=()=>{
  map=defaultFieldMap({...edge,inputMap:null,bindings:null},upstream,downstream);mapEdited=false;reset=true;
  get('.mapMore').open=false;tab(false);canvas.render();updateCount();notify('已恢复节点默认来源，保存后生效');
 };
 get('#insertHere').onclick=()=>{if(saveChanges()){dlg.close();stepLibrary(edge.id)}};
 get('#deleteMapEdge').onclick=()=>{
  const previous=graph.edges,before=structuredClone(graph);
  if(guardedEdit(()=>graph.edges=previous.filter(e=>e!==edge),()=>graph.edges=previous)){
   previousDesigns.push(before);dlg.close();save();shell();draw();
  }
 };
 dlg.addEventListener('close',()=>{if(!dlg.open||!dlg.contains(form))lifetime.abort()},{signal});
 if(!dlg.open)dlg.showModal();dlg.scrollTop=0;canvas.render();updateCount();showRuleSummary(ruleDraft);get('#mappingTab').focus({preventScroll:true});
}
