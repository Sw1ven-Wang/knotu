const {compileCondition}=KnotuCore;
function expressionPane(from,phase,condition){
 const fields=outputCatalog(from),round=phase==='first'?1:2
 const placeholder=fields.find(f=>f.type==='boolean')
 const suggestion=placeholder?'out.'+placeholder.name+' && round >= '+round:'round >= '+round
 const sample=Object.fromEntries(fields.map(f=>[f.name,({string:'示例文本',boolean:true,number:85,object:{},array:['示例']})[f.type]]))
 return '<div class=exprBox hidden>'+area('expr_'+phase,'自定义表达式',condition.expr??suggestion)+'<p class=exprHint aria-live=polite></p><input class=exprSearch type=search placeholder="检索本节点输出或字段用途" aria-label="检索条件字段"><div class=tokens></div><small>round 为运行器轮次。支持 &amp;&amp;、||、!、括号、比较、contains() 和 length()。文本用双引号。</small><details><summary>用样例试算</summary>'+area('sample_'+phase,'上游输出 JSON',JSON.stringify(sample,null,2))+field('testRound_'+phase,'轮次',round,'number')+'<button type=button class=tryExpr>试算条件</button><p aria-live=polite></p></details></div>'
}
function wireExpression(panel,from){
 const expr=panel.querySelector('textarea'),phase=panel.dataset.phase
 installConditionSearch(panel,from,expr)
 const sample=panel.querySelector('[name^=sample_]'),roundInput=panel.querySelector('[name^=testRound_]')
 const run=records.findLast(r=>r.nodeId===from.id&&(phase==='first'?r.round===1:r.round>1))
 if(run){
  const button=document.createElement('button');button.type='button';button.className='useRunOutput'
  button.textContent='使用实际输出（第 '+run.round+' 轮）'
  sample.closest('label').before(button)
  button.onclick=()=>{sample.value=JSON.stringify(JSON.parse(run.output).produced,null,2);roundInput.value=run.round;panel.querySelector('.tryExpr').click()}
 }
 panel.querySelector('.tryExpr').onclick=()=>{
  const result=panel.querySelector('details p')
  try{const read=compileCondition(expr.value,schema(from)),round=Number(panel.querySelector('[name^=testRound_]').value)
   if(!Number.isSafeInteger(round)||(phase==='first'?round!==1:round<2))throw Error('轮次不属于本阶段')
   const output=JSON.parse(panel.querySelector('[name^=sample_]').value)
   if(!output||typeof output!=='object'||Array.isArray(output))throw Error('样例需要是 JSON 对象')
   result.textContent=read({round,output})?'通过 · 会走这条线':'未通过 · 跳过这条线'
  }catch(error){result.textContent=error.message}
 }
}
