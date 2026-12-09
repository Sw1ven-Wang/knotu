function routeMatches(e,data,round){
 const from=find(e.from)
 e=phaseRule(e,round===1?'first':'rework')
 if(e.op==='custom')return compileCondition(e.expr,schema(from))({round,output:data})
 const value=data[e.field||(e.op==='contains'?'output':'score')]
 switch(e.op){case 'always':return true;case 'equals':return String(value)===e.value;case 'gte':return typeof value==='number'&&value>=Number(e.value);case 'lt':return typeof value==='number'&&value<Number(e.value);case 'contains':return typeof value==='string'&&value.includes(e.value);case 'round':return round>=Number(e.value);default:return false}
}
function plainValue(value){
  if(typeof value==='string')return value;
  if(Array.isArray(value))return value.map(plainValue).join('\n');
  if(!value||typeof value!=='object')return value==null?'':String(value);
  for(const k of ['draft','result','facts','recommendations','output','received','fields'])if(value[k]!=null)return plainValue(value[k]);
  return Object.entries(value).map(([k,v])=>k+'　'+plainValue(v)).join('\n');
}
function combine(tokens){
 const state={},version={},loopCounts={}
 for(const token of tokens)for(const [k,v] of Object.entries(token.state)){
 if(!(k in version)||(token.version[k]??0)>=version[k]){state[k]=v;version[k]=token.version[k]??0}}
 for(const token of tokens)for(const [id,count] of Object.entries(token.loopCounts||{}))loopCounts[id]=Math.max(loopCounts[id]||0,count)
 return {state,version,loopCounts}
}
async function processMessage(t,signal){
 let continuation=null
 const n=find(t.id),round=t.round+(n.type==='loop'?1:0),incoming=t.message.fields
 const perform=n.type==='cli'?(node,req,abort)=>invokeCli(node,req,abort,t):invoke;
 const loopCounts={...t.loopCounts}
 if(n.type==='loop'){
  const count=loopCounts[n.id]||0
  if(n.maxReworks>0&&count>=n.maxReworks)throw Error('已返工 '+count+' 次仍未通过，已保存现场。可调整此节点的返工上限后继续。')
  loopCounts[n.id]=count+1
 }
 const state={...t.state,'var.incoming':incoming,'var.round':round},version={...t.version}
 let data,received=incoming
 if(isTaskNode(n)){
 received=readInputs(n,{state,round,edge:graph.edges.find(edge=>edge.id===t.message.edge)})
 const request={round,inputs:received}
 if(n.delivery==='stream'){
  request.sequence=t.sequence??1;request.cursor=t.cursor??''
  const packet=await perform(n,request,signal)
  if(typeof packet.done!=='boolean'||typeof packet.cursor!=='string'||(!packet.done&&(!packet.cursor||packet.cursor===request.cursor)))throw Error('连续输出需要新的续传标记')
  data=packet.item
  if(!packet.done)continuation={...t,sequence:request.sequence+1,cursor:packet.cursor}
 }else data=await perform(n,request,signal)
 }else{
 data={output:incoming.output??JSON.stringify(incoming),score:t.score??0,round}
 if(n.type==='start')data.output=(graph.template&&graph.material)||graph.goal
 else if(n.type==='join'){data.messages=t.parts;data.output=t.parts.map(m=>m.fields.output??JSON.stringify(m.fields)).join('\n')}
 else data.received=incoming
 if(n.type==='end'){
    if(n.deliver&&n.deliver!=='auto'){
      if(!Object.hasOwn(state,n.deliver))throw Error('本条任务尚未产生选定的交付物 '+n.deliver)
      const chosen=state[n.deliver];data.output=typeof chosen==='string'?chosen:JSON.stringify(chosen,null,2);
    }else if(t.message.from&&(find(t.message.from)?.role==='custom'||find(t.message.from)?.type==='cli')){
      const values=Object.values(incoming),chosen=values.length===1?values[0]:incoming;
      data.output=typeof chosen==='string'?chosen:JSON.stringify(chosen,null,2);
    }else data.output=plainValue(incoming.draft??state['var.latestDraft']??incoming)
   }
 }
 const failure=protocolError(n,data);if(failure)throw Error(failure)
 signal.throwIfAborted()
 return {n,data,state,version,round,received,continuation,loopCounts}
}
