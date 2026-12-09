function compileCondition(source, fields) {
 const pattern=/\s+|"(?:\\.|[^"\\])*"|-?(?:0|[1-9]\d*)(?:\.\d+)?|[\p{ID_Start}_]\p{ID_Continue}*|&&|\|\||==|!=|>=|<=|[><!(),.]/gyu
 const tokens=[]
 if(source.length>1600)throw Error('表达式最长 1600 个字符')
 while(pattern.lastIndex<source.length){
  const pos=pattern.lastIndex,match=pattern.exec(source)
  if(!match)throw Error('第 '+(pos+1)+' 个字符无法识别')
  if(match[0].trim())tokens.push(match[0])
 }
 if(tokens.length>320)throw Error('表达式过长')
 let cursor=0
 function take(token){if(tokens[cursor]!==token)return false;cursor++;return true}
 function expect(token){if(!take(token))throw Error('此处需要 '+token)}
 const constant=(type,value)=>({type,read:()=>value})
 function requireType(node,...types){if(!types.includes(node.type))throw Error('此处需要 '+types.join(' / ')+'，实际为 '+node.type)}
 function atom(){
  if(take('!')){const operand=atom();requireType(operand,'boolean');return {type:'boolean',read:c=>!operand.read(c)}}
  if(take('(')){const inside=parse(0);expect(')');return inside}
  const name=tokens[cursor++]
  if(!name)throw Error('请补全表达式')
  if(name==='true'||name==='false')return constant('boolean',name==='true')
  if(name.startsWith('"'))return constant('string',JSON.parse(name))
  if(/^-?\d/.test(name)){const number=Number(name);if(!Number.isFinite(number))throw Error('数字超出范围');return constant('number',number)}
  if(name==='round')return {type:'number',read:c=>c.round}
  if(name==='out'){
   expect('.');const key=tokens[cursor++],field=fields.find(f=>f.name===key)
   if(!field)throw Error('上游没有输出字段 '+(key||'（空）'))
   return {type:field.type,read:c=>{const value=c.output[key],type=Array.isArray(value)?'array':typeof value;if(!Object.hasOwn(c.output,key)||value===null||type!==field.type)throw Error('样例或输出缺少有效的 '+key);return value}}
  }
  if(name==='contains'||name==='length'){
   expect('(');const left=parse(0);requireType(left,'string','array')
   if(name==='length'){expect(')');return {type:'number',read:c=>left.read(c).length}}
   expect(',');const right=parse(0);expect(')')
   if(left.type==='string')requireType(right,'string')
   return {type:'boolean',read:c=>left.read(c).includes(right.read(c))}
  }
  throw Error('未知名称 '+name+'，字段请用 out.字段名')
 }
 const priority=new Map([['||',1],['&&',2],['==',3],['!=',3],['>',4],['>=',4],['<',4],['<=',4]])
 const compare={'==':(a,b)=>a===b,'!=':(a,b)=>a!==b,'>':(a,b)=>a>b,'>=':(a,b)=>a>=b,'<':(a,b)=>a<b,'<=':(a,b)=>a<=b}
 function parse(min){
  let left=atom()
  while(priority.has(tokens[cursor])&&priority.get(tokens[cursor])>=min){
   const op=tokens[cursor++],a=left,b=parse(priority.get(op)+1)
   if(op==='&&'||op==='||'){requireType(a,'boolean');requireType(b,'boolean');left={type:'boolean',read:c=>op==='&&'?a.read(c)&&b.read(c):a.read(c)||b.read(c)}}
   else{if(a.type!==b.type)throw Error('比较两侧的类型必须一致')
    if(op==='=='||op==='!=')requireType(a,'string','number','boolean');else requireType(a,'number')
    left={type:'boolean',read:c=>compare[op](a.read(c),b.read(c))}
   }
  }
  return left
 }
 const tree=parse(0);if(cursor!==tokens.length)throw Error('多余的内容 '+tokens[cursor]);requireType(tree,'boolean')
 return tree.read
}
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
