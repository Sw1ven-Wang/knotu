const checkpointKey='relay.checkpoint.v1.'+graph.uid
const lastRunKey='relay.lastRun.'+graph.uid
let snapshot=null
try{snapshot=JSON.parse(localStorage.getItem(checkpointKey))}catch{}
function recoverySignature(config){
 const {goal,edges,nodes}=config;
 const shape={goal,edges,nodes:nodes.map(({x,y,prompt,focus,model,cli,useOwnModel,ownModel,name,maxReworks,...rest})=>rest)};
 if(Object.hasOwn(config,'material'))shape.material=config.material;
 return JSON.stringify(shape);
}
function signature(){
 return recoverySignature(graph)
}
function modelCheckpoint(){return snapshot?.mode==='cli'||snapshot?.mode==='live'}
function refreshRecovery(){
 $('#recovery')?.remove()
 if(modelCheckpoint()&&!running){document.getElementById('toolbar').insertAdjacentHTML('beforeend','<button id=recovery onclick="resumeRun()">恢复运行</button>')}
}
function persist(){
 if(!snapshot)return
 snapshot.records=records
 localStorage.setItem(checkpointKey,JSON.stringify(snapshot))
}
async function resumeRun(){
 if(running||!snapshot)return
 if(!modelCheckpoint()){report('此断点来自旧版的本地执行。请从任务页开始新的模型运行。');return}
 const issues=graphIssues();if(issues.length){record('配置校验',issues.join('\n'));report(issues[0]);logs();return}
 const saved=JSON.parse(snapshot.signature),current={...graph};
 if(!Object.hasOwn(saved,'material'))delete current.material;
 if(recoverySignature(current)!==recoverySignature(saved)){report('工作流结构已更改，恢复原配置后可继续，或开始新运行');return}
 if(snapshot.mode==='live'&&missingConnection()){report('恢复运行前请补全模型连接');mode='live';settings();return}
 if(snapshot.mode==='cli'&&!(await cliReady(true)))return
 mode=snapshot.mode;run(true)
}
function enqueue(target,token,checkpoint){
 if(target.type!=='join'){checkpoint.queue.push(token);return}
 let parts=[token]
 if(target.joinMode!=='any'){
  const oldGroup=target.id+'@'+token.round
  const group=target.pairMode==='arrival'||checkpoint.waiting[oldGroup]?oldGroup:oldGroup+'@'+(token.taskId||'root')
  const inbox=checkpoint.waiting[group]??={}
  ;(inbox[token.message.edge]??=[]).push(token)
  const incoming=graph.edges.filter(e=>e.to===target.id)
  if(!incoming.every(e=>inbox[e.id]?.length))return
  parts=incoming.map(e=>inbox[e.id].shift())
  if(Object.values(inbox).every(q=>!q.length))delete checkpoint.waiting[group]
 }
 const messages=parts.map(p=>p.message)
 checkpoint.queue.push({...token,...combine(parts),parts:messages,message:{fields:{messages}},score:Math.min(...parts.map(p=>p.score??0))})
}
function commitResult(token,result){
 const {n,data,round,received,state,version,continuation,loopCounts}=result
 const lineage=token.taskId||'root';
 const taskId=n.delivery==='stream'?lineage+'.'+n.id+'.'+(token.sequence??1):lineage;
 const stamp=snapshot.revision+1
 for(const f of schema(n))for(const k of [n.id+'.'+f.name,...(f.publish?['var.'+f.publish]:[])]){state[k]=data[f.name];version[k]=stamp}
 const routes=graph.edges.filter(e=>e.from===n.id).map(edge=>({edge,taken:routeMatches(edge,data,round)}))
 const outgoing=routes.filter(r=>r.taken).map(({edge})=>({edge,message:envelope(edge,{round,...data})}))
 snapshot.revision=stamp;snapshot.count++
 snapshot.queue=snapshot.queue.filter(t=>t.uid!==token.uid);badgesDone.set(n.id,(badgesDone.get(n.id)||0)+1)
 record('第 '+round+' 轮 · '+n.name,JSON.stringify({task:taskId,...(n.type==='cli'?{cli:cliTools[n.cli].title}:{}),received,produced:data,...(token.sequence||n.delivery==='stream'?{sequence:token.sequence??1}:{})},null,2),{
  nodeId:n.id,round,routes:routes.map(({edge,taken})=>({id:edge.id,taken,condition:describe(phaseRule(edge,round===1?'first':'rework'))}))
 })
 if(n.type==='end'){snapshot.ends++;snapshot.lastOutput=data.output;(snapshot.outputs??=[]).push(data.output);if(n.finish==='first')snapshot.goalReached=true}
 for(const {edge,message} of outgoing){
  const target=find(edge.to)
  record(n.name+' → '+target.name,JSON.stringify(message,null,2))
  enqueue(target,{uid:key(),taskId,id:target.id,round,state,version,loopCounts,message,score:data.score},snapshot)
 }
 if(continuation)snapshot.queue.unshift({...continuation,uid:key(),cliAttempt:undefined})
}
async function run(resume=false){
 if(running)return
 if(!resume){
  badgesDone.clear();lastResult=null;records=[];snapshot={signature:signature(),mode,count:0,revision:0,ends:0,waiting:{},queue:[{uid:key(),id:graph.nodes.find(n=>n.type==='start').id,round:1,taskId:'root',state:{'var.goal':graph.goal,'var.material':graph.material||''},version:{},message:{fields:{}}}]}
  if(mode==='cli')snapshot.workspace=cliHost.workspace;
 }else records=snapshot.records||[]
 delete snapshot.failure;delete snapshot.failedNode
 sideTab='result';mobilePane='task';if(graph.engine==='cli')panelView='run';running=true;controller=new AbortController()
 const signal=controller.signal,inflight=new Map(),busy=new Set()
 shell();view.classList.add('running')
 try{
  persist()
  while(true){
   if(!snapshot.failure&&!signal.aborted){
    for(const token of snapshot.queue){
     if(graph.dispatch==='serial'&&inflight.size)break
     if(busy.has(token.id))continue
     if(graph.limit&&snapshot.count+inflight.size>=graph.limit)break
     busy.add(token.id)
     const promise=processMessage(token,signal).then(result=>({token,result}),error=>({token,error}))
     inflight.set(token.uid,promise)
    }
   }
   active=new Set(busy);draw();if($('#progressSteps'))$('#progressSteps').innerHTML=progressView()
   if(!inflight.size)break
   report((snapshot.failure?'正在保存其余在途结果':mode==='cli'?'本机 CLI 运行':'模型运行')+' · '+busy.size+' 个节点处理中 · 已完成 '+snapshot.count+' 步')
   const {token,result,error}=await Promise.race(inflight.values())
   inflight.delete(token.uid);busy.delete(token.id)
   try{
    if(error)throw error
    commitResult(token,result)
    if(snapshot.goalReached){controller.abort();await Promise.all(inflight.values());inflight.clear();busy.clear();snapshot.queue=[];snapshot.waiting={};break}
   }catch(failure){
    if(!signal.aborted){
     const reason=find(token.id).name+' · '+failure.message
     if(!snapshot.failure){snapshot.failure=reason;snapshot.failedNode=token.id}
     record('失败节点 · '+find(token.id).name,JSON.stringify({reason,round:token.round,message:token.message,state:token.state,cursor:token.cursor},null,2))
    }
   }
   persist()
  }
  const blocked=Object.keys(snapshot.waiting)
  if(!snapshot.goalReached&&(snapshot.failure||signal.aborted||snapshot.queue.length)){
   const reason=snapshot.failure||(signal.aborted?'运行已暂停':'已到执行上限，请调整上限')
   snapshot.failure=reason;persist();report(reason+' · 可恢复');return
  }
  const missing=blocked.map(group=>{const [id]=group.split('@');return find(id).name+' 正在等待 '+graph.edges.filter(e=>e.to===id&&!snapshot.waiting[group][e.id]?.length).map(e=>find(e.from).name).join('、')}).join('；')
  if(missing)record('汇合等待',missing)
  if(snapshot.ends){
   lastResult={items:snapshot.outputs||[snapshot.lastOutput],goal:graph.goal,material:graph.material,partial:!!missing};
   record('最终输出',snapshot.lastOutput);report(missing?'已收到部分交付 · '+missing:'已达成目标 · '+snapshot.count+' 步')
  }else report(missing?'本次输入已结束 · '+missing:'流程已结束 · 尚未到达目标')
  localStorage.setItem(lastRunKey,JSON.stringify({records,message,result:lastResult}));localStorage.removeItem(checkpointKey);snapshot=null
 }catch(error){controller.abort();await Promise.all(inflight.values());report('运行中断 · '+error.message+'（可尝试恢复）')}
 finally{running=false;active.clear();view.classList.remove('running');shell();draw()}
}
if(!snapshot){try{const last=JSON.parse(localStorage.getItem(lastRunKey));if(last){records=last.records;message=last.message;lastResult=last.result||(last.records?.at(-1)?.title==='最终输出'?{items:[last.records.at(-1).output]}:null)}}catch{}}
if(snapshot){records=snapshot.records||[];message=snapshot.failure||'发现未完成运行';if(modelCheckpoint()){mode=snapshot.mode;message+=' · 可恢复'}else message+=' · 旧版执行记录'}
shell();draw();requestAnimationFrame(refitViewport);
$('#stepList').onclick=e=>{if(running)return;const item=e.target.closest('[data-node],[data-route]');if(item?.dataset.node)editNode(find(item.dataset.node));else if(item)editEdge(graph.edges.find(route=>route.id===item.dataset.route))};
document.addEventListener('keydown',e=>{if(running||dlg.open||!['Enter',' '].includes(e.key))return;const card=e.target.closest('.node[data-id]');if(card){e.preventDefault();editNode(find(card.dataset.id))}});
$('#quickRoles').addEventListener('click',e=>{if(e.detail===0&&!running){const chip=e.target.closest('[data-kind]');if(chip)paletteAction(chip.dataset.kind,null,chip)}});
window.addEventListener('resize',refitViewport)


