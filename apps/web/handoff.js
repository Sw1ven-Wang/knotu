const {phaseNames,phaseRule,describe,conditionIssue}=WeaveCore;
const graphIssues=()=>WeaveCore.validateGraph(graph,{connected:false}).map(issue=>issue.message);
const operators={custom:'自定义表达式',always:'始终通过',never:'不走这条线',equals:'字段等于',gte:'字段 ≥',lt:'字段 <',contains:'字段包含',round:'轮次 ≥'}
function guardedEdit(change,undo){
 const before=new Set(graphIssues());change()
 const introduced=graphIssues().filter(issue=>!before.has(issue))
 if(!introduced.length)return true
 undo();alert('请先调整受影响的引用：\n'+introduced.join('\n'));return false
}
function phasePanel(edge,phase,from=find(edge.from)){
 const c=phaseRule(edge,phase),fields=schema(from)
 return '<section class=phaseRule data-phase="'+phase+'"><h3>'+phaseNames[phase]+' <small>'+ (phase==='first'?'第 1 轮':'第 2 轮及以后')+'</small></h3>'+select('op_'+phase,'走线条件',operators,c.op)+select('field_'+phase,'比较上游输出',Object.fromEntries(fields.map(f=>[f.name,f.name+' · '+types[f.type]])),c.field||(c.op==='contains'?'output':'score'))+field('value_'+phase,'比较值',c.value??'')+expressionPane(from,phase,c)+'</section>'
}
function wirePhasePanels(host,from){
 for(const panel of host.querySelectorAll('.phaseRule')){
  const [op,field,value]=panel.querySelectorAll('select,input');
  wireExpression(panel,from);
  const sync=()=>{panel.querySelector('.exprBox').hidden=op.value!=='custom';field.closest('label').hidden=['custom','always','never','round'].includes(op.value);value.closest('label').hidden=['custom','always','never'].includes(op.value)};
  op.onchange=sync;sync();
 }
}
function handoffRow(edge,f){
 const from=find(edge.from),outputs=outputCatalog(from,f.type), direct=outputs.find(s=>from.id+'.'+s.name===f.source),publisher=outputs.find(s=>s.publish&&'var.'+s.publish===f.source)
 const inherited=direct?'沿用 · '+direct.name:publisher?'沿用工作流变量 · '+publisher.publish+' ← '+publisher.name:'本线不覆盖 · 使用节点配置'
 const mapping=edge.inputMap?.[f.name],valid=outputs.some(s=>s.name===mapping)
 const options=outputs.map(s=>{
  const label=[from.name,s.name];if(s.note&&s.note!==s.name)label.push(s.note);
  return '<option value="'+esc(s.name)+'" '+(s.name===mapping?'selected':'')+'>'+esc(label.join(' · '))+'</option>';
 }).join('');
 return '<label class=handoffRow><span><b>'+esc(f.name)+'</b><small>'+types[f.type]+' · '+(f.first?'首轮必填':'首轮可选')+' · '+(f.rework?'返工必填':'返工可选')+'</small></span>'+
  '<select data-input="'+esc(f.name)+'"><option value="">'+esc(inherited)+'</option>'+(mapping&&!valid?'<option selected disabled value="!invalid">旧输出已失效，请重新绑定</option>':'')+options+'</select>'+
  (mapping&&!valid?'<small>旧映射已失效，请重新选择。</small>':'')+'</label>';
}
function editDetailedEdge(edge){
 const from=find(edge.from),to=find(edge.to),agent=isTaskNode(to)
 const rows=edge.fieldMap?fieldMapReceipt(edge):agent?(to.inputs??[goalInput()]).map(f=>handoffRow(edge,f)).join('')||'<small>下游尚未声明输入。</small>':renderRoute(edge,true)
 form('连线设置','<p>'+esc(from.name)+'　→　'+esc(to.name)+'</p><section id=handoff><h3>'+ (agent?'下游输入与上游来源':'传递的消息字段')+'</h3>'+rows+'<small>'+ (agent?'指定来源仅对经过这条线的执行生效。':'勾选上游输出并填写消息字段名。')+'</small></section><div class=phaseGrid>'+Object.keys(phaseNames).map(p=>phasePanel(edge,p)).join('')+'</div>',values=>{
 const phases={}
 for(const phase of Object.keys(phaseNames)){
 const c={op:values['op_'+phase],field:values['field_'+phase],value:values['value_'+phase]}
 if(c.op==='custom')c.expr=values['expr_'+phase].trim()
 const error=conditionIssue(from,c);if(error){alert(phaseNames[phase]+'：'+error);return false}phases[phase]=c
 }
 const next={phases}
 if(agent&&!edge.fieldMap){next.inputMap=Object.fromEntries([...dlg.querySelectorAll('[data-input]')].filter(el=>el.value).map(el=>[el.dataset.input,el.value]))}
 else if(!edge.fieldMap){
 const pairs=[...dlg.querySelectorAll('[data-line]')].filter(el=>el.children[0].checked).map(el=>({source:el.dataset.source,target:el.children[3].value.trim()}))
 if(pairs.some(p=>!p.target||['__proto__','constructor','prototype'].includes(p.target))||new Set(pairs.map(p=>p.target)).size!==pairs.length){alert('接收字段名需要非空且唯一');return false}
 next.bindings=pairs
 }
 for(const [name,source] of Object.entries(next.inputMap||{})){
 const target=(to.inputs??[goalInput()]).find(f=>f.name===name)
 if(!target||!outputCatalog(from,target.type).some(f=>f.name===source)){alert('请从 '+from.name+' 的现有输出选择 '+name+' 的来源');return false}
 }
 const old={...edge}
 return guardedEdit(()=>Object.assign(edge,next),()=>{for(const k of Object.keys(next))delete edge[k];Object.assign(edge,old)})
 },()=>graph.edges=graph.edges.filter(e=>e!==edge))
 installMappingSearch(from,to)
 wirePhasePanels(dlg,from)
}
