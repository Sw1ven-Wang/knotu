const checkpointKey='weave.checkpoint.v2.'+graph.uid;
const lastRunKey='weave.lastRun.'+graph.uid;
let snapshot=null;
try{snapshot=JSON.parse(localStorage.getItem(checkpointKey))}catch{}

function signature(){
 const {goal,edges,nodes,material}=graph;
 return JSON.stringify({goal,edges,nodes:nodes.map(({x,y,prompt,cli,name,maxReworks,...rest})=>rest),material});
}
function refreshRecovery(){
 $('#recovery')?.remove();
 if(snapshot&&!running)$('#toolbar').insertAdjacentHTML('beforeend','<button id=recovery onclick="resumeRun()">恢复运行</button>');
}
function persist(){
 if(!snapshot)return;
 snapshot.records=records;
 localStorage.setItem(checkpointKey,JSON.stringify(snapshot));
}
async function resumeRun(){
 if(running||!snapshot)return;
 const issues=graphIssues();if(issues.length){record('配置校验',issues.join('\n'));report(issues[0]);logs();return}
 if(signature()!==snapshot.signature){report('工作流结构已更改，恢复原配置后可继续，或开始新运行');return}
 if(!(await cliReady(true)))return;
 run(true);
}
async function executeToken(token,signal){
 const step=WeaveCore.prepare(graph,snapshot.state,token);
 let output;
 if(step.kind==='agent'){
  // The core token ID is local to the run. The connector requires a UUID.
  const attempt=snapshot.attempts[token.uid]??={uid:key()};
  persist();
  output=await invokeCli(step.node,step.request,signal,attempt);
 }
 signal.throwIfAborted();
 return output;
}
function appendRunLog(entry){
 const {title,output,nodeId,...details}=entry;
 if(!nodeId){record(title,output);return}
 const packet=JSON.parse(output);
 if(packet.cli)packet.cli=cliTools[packet.cli].title;
 record(title,JSON.stringify(packet,null,2),{nodeId,...details});
}
async function run(resume=false){
 if(running)return;
 if(!resume){
  badgesDone.clear();lastResult=null;records=[];
  snapshot={signature:signature(),state:WeaveCore.createRun(graph),workspace:cliHost.workspace,attempts:{}};
 }else{
  records=snapshot.records||[];
  snapshot.state=WeaveCore.resume(snapshot.state);
  delete snapshot.pauseReason;
 }
 sideTab='result';mobilePane='task';panelView='run';running=true;controller=new AbortController();
 const signal=controller.signal,inflight=new Map();
 shell();view.classList.add('running');
 try{
  persist();
  while(true){
   if(!signal.aborted){
    const batch=WeaveCore.reserveDispatches(graph,snapshot.state);
    snapshot.state=batch.state;
    for(const token of batch.tokens){
     const promise=executeToken(token,signal).then(output=>({token,output}),error=>({token,error}));
     inflight.set(token.uid,promise);
    }
   }
   active=new Set(snapshot.state.queue.filter(token=>inflight.has(token.uid)).map(token=>token.id));
   draw();if($('#progressSteps'))$('#progressSteps').innerHTML=progressView();
   if(!inflight.size)break;
   report((snapshot.state.failure?'正在保存其余在途结果':'本机 CLI 运行')+' · '+active.size+' 个节点处理中 · 已完成 '+snapshot.state.count+' 步');
   const {token,output,error}=await Promise.race(inflight.values());
   inflight.delete(token.uid);
   try{
    if(error)throw error;
    const update=WeaveCore.commit(graph,snapshot.state,token,output);
    snapshot.state=update.state;
    delete snapshot.attempts[token.uid];
    badgesDone.set(token.id,(badgesDone.get(token.id)||0)+1);
    update.log.forEach(appendRunLog);
    if(snapshot.state.goalReached){controller.abort();await Promise.all(inflight.values());break}
   }catch(failure){
    if(!signal.aborted){
     const update=WeaveCore.fail(graph,snapshot.state,token,failure.message);
     snapshot.state=update.state;update.log.forEach(appendRunLog);
    }
   }
   persist();
  }
  const {outputs,missing,pending,goalReached}=WeaveCore.summarize(graph,snapshot.state);
  if(!goalReached&&(snapshot.state.failure||signal.aborted||pending)){
   const reason=snapshot.state.failure||(signal.aborted?'运行已暂停':'已到执行上限，请调整上限');
   snapshot.pauseReason=reason;persist();report(reason+' · 可恢复');return;
  }
  if(missing)record('汇合等待',missing);
  if(outputs.length){
   lastResult={items:outputs,goal:graph.goal,material:graph.material,partial:!!missing};
   record('最终输出',outputs.at(-1));report(missing?'已收到部分交付 · '+missing:'已达成目标 · '+snapshot.state.count+' 步');
  }else report(missing?'本次输入已结束 · '+missing:'流程已结束 · 尚未到达目标');
  localStorage.setItem(lastRunKey,JSON.stringify({records,message,result:lastResult}));
  localStorage.removeItem(checkpointKey);snapshot=null;
 }catch(error){controller.abort();await Promise.all(inflight.values());report('运行中断 · '+error.message+'（可尝试恢复）')}
 finally{running=false;active.clear();view.classList.remove('running');shell();draw()}
}
if(!snapshot){try{const last=JSON.parse(localStorage.getItem(lastRunKey));if(last){records=last.records;message=last.message;lastResult=last.result}}catch{}}
if(snapshot){records=snapshot.records||[];message=(snapshot.state.failure||snapshot.pauseReason||'发现未完成运行')+' · 可恢复'}
shell();draw();requestAnimationFrame(refitViewport);
$('#stepList').onclick=e=>{if(running)return;const item=e.target.closest('[data-node],[data-route]');if(item?.dataset.node)editNode(find(item.dataset.node));else if(item)editEdge(graph.edges.find(route=>route.id===item.dataset.route))};
document.addEventListener('keydown',e=>{if(running||dlg.open||!['Enter',' '].includes(e.key))return;const card=e.target.closest('.node[data-id]');if(card){e.preventDefault();editNode(find(card.dataset.id))}});
$('#quickRoles').addEventListener('click',e=>{if(e.detail===0&&!running){const chip=e.target.closest('[data-kind]');if(chip)paletteAction(chip.dataset.kind,null,chip)}});
window.addEventListener('resize',refitViewport);
