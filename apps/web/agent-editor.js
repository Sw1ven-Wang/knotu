function categoryRow(category={}){
  const row=document.createElement('div');row.className='categoryRow';
  row.innerHTML='<input aria-label="分类名称" placeholder="分类名称"><input aria-label="识别词" placeholder="识别词，用逗号分隔"><button type="button" aria-label="移除分类">×</button>';
  row.children[0].value=category.name||'';row.children[1].value=category.terms||'';
  row.lastElementChild.onclick=()=>row.remove();return row;
}
function customOptions(n){
  return '<details class="settingsDetails" id="customOptions"><summary>模型分类选项</summary>'+
    select('localMode','分类要求',{extract:'按节点职责处理',classify:'从指定类别中选择'},n.localMode||'extract')+
    '<div id="categoryEditor"><small>模型结合上下文和各类别的说明作出判断。</small><div id="categories"></div><button type="button" id="addCategory">＋ 添加分类</button></div></details>';
}
function wireCustomOptions(n){
  const host=$('#categories');if(!host)return;
  for(const c of n.categories?.length?n.categories:[{},{}])host.append(categoryRow(c));
  $('#addCategory').onclick=()=>host.append(categoryRow());
  const mode=dlg.querySelector('[name=localMode]'),sync=()=>$('#categoryEditor').hidden=mode.value!=='classify';
  mode.onchange=sync;sync();
}
function readCustomOptions(n,v){
  const categories=[...dlg.querySelectorAll('.categoryRow')].map(r=>({name:r.children[0].value.trim(),terms:r.children[1].value.trim()})).filter(c=>c.name||c.terms);
  if(v.localMode==='classify'&&(categories.length<2||categories.some(c=>!c.name||!c.terms)||new Set(categories.map(c=>c.name)).size!==categories.length)){
    $('#customOptions').open=true;alert('每个分类都需要名称和识别词，请填写至少两个不同的分类。');return false;
  }
  Object.assign(n,{localMode:v.localMode,categories});return true;
}
function createAgent(edgeId){
  if(running)return;
  const edges=insertionEdges(),origin=edges.find(e=>e.id===edgeId)||defaultInsertion(edges);
  const n=customAgent('','','');
  const where=edges.length?select('edgeId','放到哪里',Object.fromEntries(edges.map(e=>[e.id,find(e.from).name+' → '+find(e.to).name])),origin.id):'<p class="muted">创建后可用「连接现有步骤」接入流程。</p>';
  form('创建自己的 Agent',modelLead(appearance(n))+field('name','Agent 名称','')+area('responsibility','它负责什么？','')+outputFieldsMarkup+
    where+customOptions(n)+'<label class="inlineCheck"><input type="checkbox" name="reuse" checked>保存到我的 Agent，供其他工作流使用</label>',v=>{
    if(!v.name.trim()||!v.responsibility.trim()){alert('请填好 Agent 名称和职责');return false}
    const fields=readOutputs();if(!fields)return false;
    if(!readCustomOptions(n,v))return false;
    n.name=v.name.trim();n.prompt=v.responsibility.trim();n.fields=fields;
    if(v.edgeId){
      if(!insertSteps(graph.edges.find(e=>e.id===v.edgeId),n))return false;
    }else placeSingle(n);
    if(v.reuse)saveAgentDefinition(n);
  });
  const readOutputs=mountOutputFields(n,[def('result','string','')]);
  const formEl=dlg.querySelector('form');
  formEl.elements.name.placeholder='例如　售后分诊员、课堂练习设计师';
  formEl.elements.responsibility.placeholder='用自己的话说明它要做什么，以及什么样的结果算完成';
  formEl.elements.name.maxLength=70;formEl.elements.responsibility.maxLength=3000;
  formEl.querySelector('button.dark').textContent='创建并加入流程';
  wireCustomOptions(n);
}
function placeSingle(n){
  rememberDesign();
  n.x=Math.max(0,...graph.nodes.map(node=>node.x));n.y=Math.max(0,...graph.nodes.map(node=>node.y))+140;
  graph.nodes.push(n);save();shell();draw();refitViewport();
}
function nextStepOptions(n){
  if(n.type==='end')return '';
  const choices=graph.nodes.filter(other=>other!==n&&other.type!=='start');
  if(!choices.length)return '';
  return '<details class="settingsDetails"><summary>连接现有步骤</summary>'+select('connectTo','下一步',Object.fromEntries(choices.map(other=>[other.id,other.name])),'')+
    '<button type="button" id="connectStep">编辑这条连线</button></details>';
}
