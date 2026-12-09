const baseFields = [
 {name:'output',type:'string',note:'任务成果或待处理内容'},
 {name:'score',type:'number',note:'目标完成度，0–100'},
 {name:'round',type:'number',note:'当前循环轮次，由运行器维护'}
]
const types = {string:'文本',number:'数字',boolean:'布尔',object:'对象',array:'数组'}
function bindings(e) {
 return e.bindings ?? schema(find(e.from)).map(f=>({source:f.name,target:f.name}))
}
function envelope(e,data) {
 if(e.fieldMap)return {from:e.from,fromName:find(e.from).name,to:e.to,edge:e.id,fields:mappedMessage(e,data)};
 const fields=Object.create(null)
 for(const {source,target} of bindings(e)){
  if(!Object.hasOwn(data,source)) throw Error(find(e.from).name+' → '+find(e.to).name+' 缺少约定字段 '+source)
  fields[target]=data[source]
 }
 return {from:e.from,fromName:find(e.from).name,to:e.to,edge:e.id,fields}
}
function matchesFieldType(type,value){
 if(type==='array')return Array.isArray(value);
 if(type==='object')return value!==null&&typeof value==='object'&&!Array.isArray(value);
 if(type==='number')return Number.isFinite(value);
 return typeof value===type;
}
function protocolError(n,result) {
 for(const f of schema(n)){
  if(!Object.hasOwn(result,f.name)||!matchesFieldType(f.type,result[f.name]))return n.name+' 的 '+f.name+' 必须为'+types[f.type]
 }
 return ''
}
function example(f,input){
 switch(f.type){case 'number':return input.score;case 'boolean':return true;case 'array':return ['演示条目'];case 'object':return {example:'示例'};default:return '演示 · '+(f.note||f.name)}
}
function agentMessageNames(edge,field){
 const receiver=find(edge.to),stored=bindings(edge).find(p=>p.source===field.name);
 const inputs=(receiver.inputs??[goalInput()]).filter(f=>f.type===field.type);
 return new Set([field.name,...inputs.map(f=>f.name),...(stored?[stored.target]:[])]);
}
function renderRoute(e,incoming){
 const remote=find(incoming?e.from:e.to)
 if(e.fieldMap)return '<details class="route"><summary>'+esc(remote.name)+' <small> · '+e.fieldMap.links.length+' 条字段映射</small></summary>'+fieldMapReceipt(e)+'</details>';
 const fields=schema(find(e.from))
 const receiver=find(e.to),agent=isTaskNode(receiver);
 return '<details class="route"><summary>'+esc(remote.name)+' <small> · '+esc(rule(e))+' · '+bindings(e).length+' 个字段</small></summary><div class="mapping">'+fields.map(f=>{
 const b=bindings(e).find(pair=>pair.source===f.name)
 const target=b?.target??f.name;
 const destination=agent?'<select aria-label="选择消息接收字段">'+[...agentMessageNames(e,f)].map(k=>'<option value="'+esc(k)+'" '+(k===target?'selected':'')+'>'+esc(k)+'</option>').join('')+'</select>':'<input aria-label="接收字段名" value="'+esc(target)+'">';
 return '<label data-line="'+e.id+'" data-source="'+esc(f.name)+'"><input type="checkbox" '+(b?'checked':'')+'><span><code>'+esc(f.name)+'</code><small>'+esc(types[f.type])+' · '+esc(f.note)+'</small></span><i>→</i>'+destination+'</label>'
 }).join('')+'</div></details>'
}
function portsSection(n,side,title){
 const incoming=side==='to',edges=graph.edges.filter(e=>e[side]===n.id)
 return '<h3>'+title+'</h3>'+(edges.length?edges.map(e=>renderRoute(e,incoming)).join(''):'<p class=muted>'+ (incoming?'当前无上游连接。':'当前无下游连接。')+'</p>')
}
function fieldRow(f={name:'',type:'string',note:''}){
 return '<div class="customField deliveryField"><label>字段名<input class="fieldName" placeholder="例如 产品类别" value="'+esc(f.name)+'"></label>'+
   '<label>类型<select class="fieldType" aria-label="字段类型">'+Object.entries(types).map(([k,v])=>'<option value="'+k+'" '+(f.type===k?'selected':'')+'>'+v+'</option>').join('')+'</select></label>'+
   '<button type="button" class="round removeField" aria-label="移除字段" title="移除字段">×</button>'+
   '<label class="fieldPurpose">用途（可选）<input class="fieldNote" aria-label="字段用途" placeholder="字段用途" value="'+esc(f.note)+'"></label></div>';
}
function controlEditor(n){
 const agent=isTaskNode(n)
 const info=field('name','节点名称',n.name)+(agent?select('type','AI 提供商',Object.fromEntries(providers.map(p=>[p,p])),n.type)+field('model','模型 ID',n.model)+area('prompt','角色与指令',n.prompt):'')
 const required=schema(n).filter(f=>!(agent&&n.fields?.some(x=>x.name===f.name)))
 const contract=portsSection(n,'to','接收上游消息')+'<h3>本节点输出</h3><div class="required">'+required.map(f=>'<div><code>'+esc(f.name)+'</code><small>'+types[f.type]+' · '+f.note+'</small></div>').join('')+'</div>'+(agent?'<div id="customFields">'+(n.fields||[]).map(fieldRow).join('')+'</div><button type=button id=addField>＋ 添加必填输出字段</button>':'')+portsSection(n,'from','发送给下游')+'<p class=muted>勾选要传递的字段，右侧可修改接收名称。目标和轮次作为运行上下文提供给 Agent。</p>'
 form(agent?'编辑 Agent':'编辑节点','<div class=switcher><button type=button data-tab=contract class=dark>通信协议</button><button type=button data-tab=config>节点配置</button></div><section id=contract>'+(n.type==='join'?select('joinMode','汇合策略',{all:'等待全部入边',any:'任一到达即继续'},n.joinMode||'all'):'')+contract+'</section><section id=config hidden>'+info+'</section>',v=>{
 const fields=[...dlg.querySelectorAll('.customField')].map(el=>({name:el.querySelector('.fieldName').value.trim(),type:el.querySelector('.fieldType').value,note:el.querySelector('.fieldNote').value.trim()}))
 if(fields.some(f=>!validFieldName(f.name))||new Set([...required,...fields].map(f=>f.name)).size!==required.length+fields.length){alert('请填写有效且唯一的输出字段名。');return false}
 const changes=[]
 for(const e of graph.edges.filter(e=>e.from===n.id||e.to===n.id)){
  if(e.fieldMap)continue;
  const original=schema(find(e.from)), selected=[...dlg.querySelectorAll('.route')].map(route=>[...route.querySelectorAll('[data-line]')].filter(el=>el.dataset.line===e.id)).find(rows=>rows.length)||[]
  const pairs=selected.filter(el=>el.children[0].checked).map(el=>({source:el.dataset.source,target:el.children[3].value.trim()}))
  const next=original.filter(f=>e.from!==n.id||[...required,...fields].some(s=>s.name===f.name))
  const retained=pairs.filter(pair=>next.some(f=>f.name===pair.source))
  if(isTaskNode(find(e.to))&&retained.some(p=>!agentMessageNames(e,next.find(f=>f.name===p.source)).has(p.target))){alert('请从可选项中选择消息接收字段');return false}
  const automatic=e.bindings==null&&pairs.length===original.length&&pairs.every(p=>p.target===p.source)
  if(retained.some(p=>!validFieldName(p.target))||new Set(retained.map(p=>p.target)).size!==retained.length){alert('同一消息内的接收字段名必须有效且唯一。');return false}
  changes.push([e,automatic?null:retained])
 }
 Object.assign(n,v);if(agent)n.fields=fields
 for(const [e,pairs] of changes)e.bindings=pairs
 },n.type==='start'?null:()=>{graph.nodes=graph.nodes.filter(a=>a!==n);graph.edges=graph.edges.filter(e=>e.from!==n.id&&e.to!==n.id)})
 for(const button of dlg.querySelectorAll('[data-tab]'))button.onclick=()=>{for(const tab of ['contract','config'])$('#'+tab).hidden=tab!==button.dataset.tab;dlg.querySelectorAll('[data-tab]').forEach(b=>b.classList.toggle('dark',b===button))}
 if(agent){
  $('#addField').onclick=()=>$('#customFields').insertAdjacentHTML('beforeend',fieldRow());
  $('#customFields').onclick=event=>event.target.closest('.removeField')?.closest('.customField').remove();
 }
}
