const def=(name,type,note,publish='')=>({name,type,note,publish})
const input=(name,type,source,first=true,rework=true)=>({name,type,source,first,rework})
const goalInput=()=>input('goal','string','var.goal')
const roleOutputs={
 a:[def('facts','array','可核实的事实'),def('sources','array','事实的来源')],
 b:[def('recommendations','array','可执行的建议')],
 w:[def('draft','string','完整简报','latestDraft')],
 r:[def('approved','boolean','简报是否达到目标'),def('feedback','string','需要修改的内容','reviewFeedback')]
}
const roleInputs={
 a:[goalInput()],b:[goalInput()],
 w:[goalInput(),input('evidence','array','a.facts'),input('sources','array','a.sources'),input('suggestions','array','b.recommendations'),input('previousDraft','string','var.latestDraft',false,true),input('feedback','string','var.reviewFeedback',false,true)],
 r:[goalInput(),input('draft','string','w.draft')]
}
function schema(n){
 if(isTaskNode(n))return n.fields??[def('result','string','节点的工作成果')]
 return baseFields.concat(n.type==='join'?[def('messages','array','汇合的上游消息')]:n.type==='start'?[]:[def('received','object','收到的消息')])
}
function migrate(){
 if(graph.contractVersion===2)return
 const pristine=graph.nodes.length===sample.nodes.length&&graph.edges.length===sample.edges.length&&graph.nodes.every(n=>{let original=sample.nodes.find(x=>x.id===n.id);return original&&n.prompt===original.prompt&&n.name===original.name&&!n.fields?.length})&&graph.edges.every(e=>!e.bindings&&sample.edges.some(s=>s.from===e.from&&s.to===e.to&&s.op===e.op&&s.value===e.value))
 for(const n of graph.nodes.filter(n=>providers.includes(n.type))){
  if(pristine&&roleInputs[n.id]){n.fields=structuredClone(roleOutputs[n.id]);n.inputs=structuredClone(roleInputs[n.id])}
  else {n.fields=[...baseFields.slice(0,2),...(n.fields||[])];n.inputs=[goalInput(),input('message','object','var.incoming')]}
 }
 if(pristine){find('r').prompt='检查简报是否满足目标。给出是否通过的决定和具体修改意见。'
 for(const e of graph.edges.filter(e=>e.from==='r'))Object.assign(e,{op:'equals',field:'approved',value:e.to==='e'?'true':'false'})}
 graph.contractVersion=2;save()
}
function ancestors(id){
 const seen=new Set([id]),list=[]
 for(const queue=[id];queue.length;){const current=queue.shift()
 for(const e of graph.edges.filter(e=>e.to===current)){if(seen.has(e.from))continue;seen.add(e.from);queue.push(e.from);list.push(find(e.from))}}
 return list
}
const validFieldName=name=>typeof name==='string'&&/^[\p{ID_Start}_]\p{ID_Continue}{0,63}$/u.test(name)&&!['__proto__','constructor','prototype'].includes(name);
function inputSources(n){
 const result=new Map(),upstream=ancestors(n.id).filter(Boolean);
 const direct=new Set(graph.edges.filter(e=>e.to===n.id).map(e=>e.from));
 const add=(source,name,type,group,label,earlier=false)=>result.set(source,{source,name,type,group,label,earlier});
 for(const prior of upstream){
  const earlier=!direct.has(prior.id),group=(earlier?'已绑定的前序节点 · ':'直接上游 · ')+prior.name;
  for(const f of schema(prior))add(prior.id+'.'+f.name,f.name,f.type,group,f.note||f.name,earlier);
 }
 const variables='工作流变量';
 add('var.goal','goal','string',variables,'任务目标');
 add('var.material','material','string',variables,'原始材料');
 add('var.incoming','handoff','object',variables,'本次连线收到的消息');
 add('var.round','round','number',variables,'当前轮次');
 const earlier=new Set(upstream.map(p=>p.id));
 const inLoop=graph.edges.some(e=>e.from===n.id&&(e.to===n.id||earlier.has(e.to)));
 for(const p of inLoop?[...upstream,n]:upstream)for(const f of schema(p)){
  if(f.publish)add('var.'+f.publish,f.publish,f.type,variables,p.name+' 发布的 '+f.publish);
 }
 return result;
}
function hasInputSource(catalog,f){
 const entry=catalog.get(f.source);
 return !!entry&&entry.type===f.type;
}
function availableName(base,taken){
 let name=base;
 for(let i=2;taken.has(name);i++){
  const suffix='_'+i;name=Array.from(base).slice(0,64-suffix.length).join('')+suffix;
 }
 return name;
}
const inputPickerMarkup='<p class="muted inputHelp">新增输入时，从直接上游输出或工作流变量带入字段名和类型。已有输入可改选同类型来源。</p><div id=inputList></div><button type=button id=addInput>＋ 添加输入</button><p id=inputIssue class=checkMessage role=alert></p>';
function mountInputPicker(n){
 const list=$('#inputList'),rows=new Map();
 if(!graph.edges.some(e=>e.to===n.id))dlg.querySelector('.inputHelp').textContent='当前可选择工作流变量。连接一个上游节点后，这里会列出它的输出。';
 function selectable(entry,original){
  return !!entry&&(!original||entry.type===original.type)&&(!entry.earlier||entry.source===original?.source);
 }
 function options(menu,catalog,original,selected){
  menu.replaceChildren(new Option('选择输入来源',''));
  const groups=new Map();
  for(const entry of catalog.values()){
   if(!selectable(entry,original))continue;
   if(!groups.has(entry.group)){
    const group=document.createElement('optgroup');group.label=entry.group;groups.set(entry.group,group);menu.append(group);
   }
   groups.get(entry.group).append(new Option(entry.label+' · '+entry.name+' · '+types[entry.type],entry.source));
  }
  menu.value=selected;
  if(!menu.value){
   menu.value='';
   if(selected)menu.options[0].text='原来源已失效，请重新选择';
  }
 }
 function selections(catalog){
  const taken=new Set([...rows.values()].map(r=>r.original?.name).filter(Boolean)),inputs=[];
  for(const [row,r] of rows){
   const entry=catalog.get(r.menu.value);
   const valid=selectable(entry,r.original);
   const name=r.original?.name||(valid?availableName(entry.name,taken):'');
   row.querySelector('.iname').textContent=name;
   row.querySelector('.originName').textContent=valid?entry.group+' · ':'';
   row.querySelector('.inputMeta').hidden=!name;
   row.querySelector('.itype').textContent=types[valid?entry.type:r.original?.type]||'';
   if(valid){taken.add(name);inputs.push(input(name,entry.type,entry.source,row.querySelector('.first').checked,row.querySelector('.rework').checked))}
  }
  return inputs;
 }
 function refresh(){
  selections(inputSources(n));
  const picked=new Set([...rows.values()].map(r=>r.menu.value).filter(Boolean));
  for(const {menu} of rows.values())for(const opt of menu.options)opt.disabled=opt.value!==menu.value&&picked.has(opt.value);
 }
 function add(original){
  const row=document.createElement('div');row.className='inputRow';
  row.innerHTML='<div class=inputHead><select class=source aria-label="输入来源"></select><button type=button class=round aria-label="移除输入">×</button></div><small class=inputMeta><span class=originName></span>接收为 <code class=iname></code> · <span class=itype></span></small><div class=checks><label><input type=checkbox class=first> 首轮必填</label><label><input type=checkbox class=rework> 返工轮必填</label></div>';
  const menu=row.querySelector('.source');rows.set(row,{original,menu});list.append(row);
  options(menu,inputSources(n),original,original?.source||'');
  menu.onchange=()=>{$('#inputIssue').textContent='';refresh()};
  row.querySelector('.first').checked=original?.first??true;
  row.querySelector('.rework').checked=original?.rework??true;
  row.querySelector('button').onclick=()=>{rows.delete(row);row.remove();$('#inputIssue').textContent='';refresh()};
  return menu;
 }
 for(const f of n.inputs??[goalInput()])add(f);
 refresh();
 $('#addInput').onclick=()=>{const menu=add(null);refresh();menu.focus()};
 return function read(){
  const catalog=inputSources(n),inputs=selections(catalog);
  for(const {original,menu} of rows.values()){
   const current=catalog.get(menu.value);
   if(!selectable(current,original)){
    options(menu,catalog,original,menu.value);
    $('#inputIssue').textContent='请选择当前仍存在且类型匹配的输入来源，或移除这一项。';
    dlg.querySelector('[data-tab=contract]')?.click();menu.focus();return null;
   }
  }
  const names=inputs.map(f=>f.name);
  if(!names.every(validFieldName)||new Set(names).size!==names.length){
   $('#inputIssue').textContent='旧输入名称无效或重复，请移除该项后重新选择来源。';return null;
  }
  return inputs;
 };
}
function editNodeInputs(n,updateDefinition=false){
 form('配置输入',inputPickerMarkup,()=>{
  const inputs=read();if(!inputs)return false;
  const previous=n.inputs,ok=guardedEdit(()=>{n.inputs=inputs},()=>{n.inputs=previous});
  if(ok&&updateDefinition)saveAgentDefinition(n);
  return ok;
 });
 const read=mountInputPicker(n);
}
const outputFieldsMarkup='<section class="deliveryFields" aria-labelledby="deliveryHeading"><div class="outputTools"><div class="outputHeading"><h3 id="deliveryHeading">交付内容</h3><button type="button" id="addField">'+I.plus+'添加字段</button></div>'+
 '<p class="checkMessage" id="outputIssue" role="alert"></p></div><p class="muted">后续步骤可以分别选择这些字段作为输入。</p><div id="outputList"></div></section>';
function mountOutputFields(n,fields=schema(n)){
 const list=$('#outputList'),issue=$('#outputIssue'),addButton=$('#addField'),originals=new WeakMap();
 function add(f){
  list.insertAdjacentHTML('beforeend',fieldRow(f));
  const row=list.lastElementChild;originals.set(row,f);
  row.insertAdjacentHTML('beforeend','<label class="termLabel" hidden>供模型判断的依据<input class="matchTerms" placeholder="什么情况下应当为真" value="'+esc(f.terms||'')+'"></label>'+
   '<details class="outputExtra"><summary>更多设置</summary><label>写入工作流变量<input class="publish" placeholder="变量名（可选）" value="'+esc(f.publish||'')+'"></label></details>');
  const name=row.querySelector('.fieldName'),type=row.querySelector('.fieldType');
  const sync=()=>{
   const nativeCheck=roleKey(n)==='review'&&name.value.trim()==='approved';
   row.querySelector('.termLabel').hidden=n.type==='cli'||type.value!=='boolean'||nativeCheck;
  };
  name.oninput=sync;type.onchange=sync;sync();
  row.querySelector('.removeField').onclick=()=>{row.remove();issue.textContent='';addButton.focus()};
  return name;
 }
 fields.forEach(add);
 addButton.onclick=()=>{issue.textContent='';add(def('','string','')).focus()};
 list.oninput=event=>{issue.textContent='';event.target.removeAttribute('aria-invalid')};
 function invalid(message,control){
  issue.textContent=message;dlg.querySelector('[data-tab=contract]')?.click();
  const extra=control.closest('details');if(extra)extra.open=true;
  if(control!==addButton)control.setAttribute('aria-invalid','true');
  control.focus();return null;
 }
 return function read(){
  if(!list.childElementCount)return invalid('请至少添加一个交付字段。',addButton);
  const used=new Set(),variables=new Set(['goal','round','incoming','material']);
  for(const other of graph.nodes)if(other!==n)for(const f of schema(other))if(f.publish)variables.add(f.publish);
  const result=[];
  for(const row of list.children){
   const key=row.querySelector('.fieldName'),menu=row.querySelector('.fieldType'),variable=row.querySelector('.publish');
   const name=key.value.trim(),type=menu.value,publish=variable.value.trim();
   if(!validFieldName(name))return invalid('字段名可用中文、字母、数字和下划线，最多 64 个字符，以文字或下划线开头。',key);
   if(used.has(name))return invalid('字段名「'+name+'」重复，请换一个名称。',key);
   if(!Object.hasOwn(types,type))return invalid('请选择有效的字段类型。',menu);
   if(publish&&(!validFieldName(publish)||variables.has(publish)))return invalid('工作流变量名无效或已被占用，请换一个名称。',variable);
   used.add(name);if(publish)variables.add(publish);
   const field={...originals.get(row),name,type},note=row.querySelector('.fieldNote').value.trim(),terms=row.querySelector('.matchTerms').value.trim();
   if(note||Object.hasOwn(field,'note'))field.note=note;
   if(publish||Object.hasOwn(field,'publish'))field.publish=publish;
   if(type==='boolean'&&(terms||Object.hasOwn(field,'terms')))field.terms=terms;
   else delete field.terms;
   result.push(field);
  }
  return result;
 };
}
function preserveNodeRole(n,patch){
 // Some older Agents infer their role from output names. Editing their contract
 // should keep the executor they were using before the edit.
 if(!n.role&&patch.fields){
  const role=roleKey(n);
  if(roleKey({...n,...patch})!==role)patch={...patch,role};
 }
 return patch;
}
function applyNodeChanges(n,patch){
 patch=preserveNodeRole(n,patch);
 const previous={...n};
 return guardedEdit(()=>Object.assign(n,patch),()=>{
  for(const key of Object.keys(patch)){
   if(Object.hasOwn(previous,key))n[key]=previous[key];else delete n[key];
  }
 });
}
function editDetailedNode(n,updateDefinition=false){
 if(!providers.includes(n.type))return controlEditor(n)
 const shared=graph.connection?.shared!==false;
 const allocation='<div'+(shared?'':' hidden')+'>'+select('ownModel','模型来源',{team:'跟随团队连接',own:'单独指定提供商和模型'},n.useOwnModel?'own':'team')+'</div>';
 const team='<div id="inheritedModel">'+modelLead(agentBrand({...n,useOwnModel:false}))+'</div>';
 const own='<div id="nodeModelFields">'+select('type','AI 提供商',Object.fromEntries(providers.map(p=>[p,p])),n.type)+field('model','单独使用的模型 ID',n.model)+'</div>';
 const info=field('name','节点名称',n.name)+allocation+team+own+area('prompt','角色与指令',n.prompt)+select('delivery','输出方式',{single:'单次输出',stream:'连续输出 · 每次生成一条，直到完成'},n.delivery||'single')+'<small>连续输出每条调用一次模型，下一条依据续传标记生成。</small>';
 form('编辑 Agent','<div class=switcher><button type=button data-tab=contract class=dark>输入与输出</button><button type=button data-tab=config>节点配置</button></div><section id=contract><h3>输入来源</h3>'+inputPickerMarkup+outputFieldsMarkup+'</section><section id=config hidden>'+info+'</section>',v=>{
 const inputs=readInputsForm();if(!inputs)return false;
 const fields=readOutputs();if(!fields)return false;
 const ok=applyNodeChanges(n,{...v,fields,inputs,useOwnModel:v.ownModel==='own',focus:v.prompt});
 if(ok&&updateDefinition)saveAgentDefinition(n);
 return ok;
 },()=>{graph.nodes=graph.nodes.filter(p=>p!==n);graph.edges=graph.edges.filter(e=>e.from!==n.id&&e.to!==n.id)})
 const readInputsForm=mountInputPicker(n),readOutputs=mountOutputFields(n);
 const controls=dlg.querySelector('form').elements;
 mountProviderMark(controls.type,controls.model);
 const syncModelSource=()=>{
   const inherits=shared&&controls.ownModel.value==='team';
   $('#nodeModelFields').hidden=inherits;$('#inheritedModel').hidden=!inherits;
 };
 controls.ownModel.onchange=syncModelSource;syncModelSource();
 for(const tab of dlg.querySelectorAll('[data-tab]'))tab.onclick=()=>{for(const name of ['contract','config'])$('#'+name).hidden=name!==tab.dataset.tab;dlg.querySelectorAll('[data-tab]').forEach(b=>b.classList.toggle('dark',b===tab))}
}
function readInputs(n,token){
 const result=Object.create(null),catalog=inputSources(n)
 const edge=token.edge,map=edge?.fieldMap;
 if(map){const issue=fieldMapIssue(edge);if(issue)throw Error(n.name+' · '+issue)}
 const mapped=map&&new Set(map.links.map(p=>p.target));
 for(const f of n.inputs??[goalInput()]){
  if(!hasInputSource(catalog,f))throw Error(n.name+' · '+f.name+' 的来源已失效，请重新绑定')
  const override=!map?edge?.inputMap?.[f.name]:undefined
  if(override!==undefined&&!schema(find(token.edge.from)).some(field=>field.name===override&&field.type===f.type)){
   throw Error(n.name+' · '+f.name+' 的连线来源已失效，请重新选择上游输出')
  }
  let value;
  if(mapped?.has(f.name))value=token.state['var.incoming']?.[f.name];
  else if(!map||!localFieldInput(f,find(edge.from)))value=override?token.state[edge.from+'.'+override]:token.state[f.source];
  if(value==null){
   if(token.round===1?f.first:f.rework){
    const hint=map&&localFieldInput(f,find(edge.from))?'，请在这条交接中连接该输入':'（'+f.source+'）';
    throw Error(n.name+' · 第 '+token.round+' 轮缺少必填输入 '+f.name+hint);
   }
   continue;
  }
  if(map&&!matchesFieldType(f.type,value))throw Error(n.name+' · '+f.name+' 收到的类型不匹配');
  result[f.name]=value
 }
 return result
}
migrate()

