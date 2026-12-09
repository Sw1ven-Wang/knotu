let currentRun=null,runSocket=null,runAction=false;
const pausedRun=()=>currentRun?.status==='paused'?currentRun:null;
function refreshRecovery(){
 $('#recovery')?.remove();
 if(currentRun?.cleanup?.length&&!running){
  $('#toolbar').insertAdjacentHTML('beforeend','<button id="recovery" onclick="confirmRunCleanup()">我已确认残留进程已结束</button>');
  return;
 }
 if(pausedRun()&&!running)$('#toolbar').insertAdjacentHTML('beforeend','<button id=recovery onclick="resumeRun()">'+(pausedRun().interrupted.some(item=>item.cleanup_error)?'进程未停止':pausedRun().interrupted.length?'重试中断步骤':'继续运行')+'</button>');
}
function displayRecord(entry){
 if(!entry.nodeId)return entry;
 let data;
 try{data=JSON.parse(entry.output)}catch{return entry}
 if(!data||typeof data!=='object')return entry;
 if(data.cli)data.cli=cliTools[data.cli]?.title||data.cli;
 return {...entry,output:JSON.stringify(data,null,2)};
}
function applyRun(run,show=false){
 if(!show&&currentRun?.status==='running'&&currentRun.id!==run.id)return;
 if(run.workflowId!==graph.uid||currentRun?.id===run.id&&currentRun.revision>run.revision)return;
 const changed=currentRun?.id!==run.id||currentRun?.status!==run.status||currentRun?.cleanup?.length!==run.cleanup?.length;
 currentRun=run;running=run.status==='running';active=new Set(run.active);waiting=new Set(run.waiting);
 records=run.records.map(displayRecord);
 badgesDone.clear();
 for(const entry of records)if(entry.nodeId&&entry.round!==undefined)badgesDone.set(entry.nodeId,(badgesDone.get(entry.nodeId)||0)+1);
 lastResult=run.outputs.length?{items:run.outputs,goal:run.goal,material:run.material,partial:!!run.missing}:null;
 if(show){sideTab='result';mobilePane='task';panelView='run'}
 const label=running?'本机 CLI 运行 · 已完成 '+run.count+' 步'
  :run.status==='paused'?(run.reason||'运行已暂停')+' · 可恢复'
  :run.outputs.length?(run.missing?'已收到部分交付 · '+run.missing:'已达成目标 · '+run.count+' 步')
  :run.missing?'本次输入已结束 · '+run.missing:'流程已结束 · 尚未到达目标';
 view.classList.toggle('running',running);
 if(changed||show){shell();window.dispatchEvent(new Event('weave:session-refresh'))}
 report(label);draw();
 const discussion=$('#discussionHistory');
 if(discussion&&find(discussion.dataset.node)){
  paintDiscussion(find(discussion.dataset.node));
  $('#editDiscussion').disabled=running;
 }
 const steps=$('#progressSteps');if(steps)steps.innerHTML=progressView();
}
async function changeRun(path,payload){
 if(runAction)return;
 runAction=true;
 try{const run=await cliApi(path,'POST',payload);applyRun(run,true)}
 catch(error){report(error.message)}
 finally{runAction=false}
}
function stopRun(){if(running)changeRun('runs/'+currentRun.id+'/pause')}
async function confirmRunCleanup(){
 const run=currentRun,item=run?.cleanup?.[0];if(!item)return;
 if(!confirm('请先检查并终止节点「'+item.node+'」的残留进程。确认进程已经结束？'))return;
 try{
  await cliApi('dispatches/'+item.id+'/confirm-cleanup','POST',{confirmed:true});
  applyRun(await cliApi('runs/'+run.id),true);
 }catch(error){report(error.message)}
}
function resumeRun(){
 const run=pausedRun();if(!run)return;
 if(run.cleanup?.length){confirmRunCleanup();return}
 const interrupted=run.interrupted.find(item=>!item.cleanup_error)||run.interrupted[0];
 if(interrupted?.cleanup_error){report(interrupted.cleanup_error);return}
 if(interrupted&&!confirm('重试中断的 CLI 步骤会重新执行该任务。继续吗？'))return;
 changeRun('runs/'+run.id+(interrupted?'/retry/'+interrupted.id:'/continue'),{limit:graph.limit});
}
function listenRuns(){
 if(runSocket)return;
 const socket=new WebSocket(location.origin.replace(/^http/,'ws')+'/api/events',['weave','token.'+serverToken]);
 runSocket=socket;
 socket.onmessage=event=>{
  const update=JSON.parse(event.data);
  if(update.type==='run')applyRun(update.run);
  if(update.type==='dispatch'||update.type==='output')window.dispatchEvent(new CustomEvent('weave:turn-event',{detail:update}));
  if(update.type==='error'&&update.runId===currentRun?.id)report(update.message);
 };
 socket.onopen=async()=>{
  try{
   const runs=await cliApi('workflows/'+graph.uid+'/runs');
   const run=runs.find(item=>item.status==='running')||runs[0];
   if(run)applyRun(await cliApi('runs/'+run.id));
   window.dispatchEvent(new Event('weave:session-refresh'));
  }catch(error){report(error.message)}
 };
 socket.onclose=()=>{
  if(runSocket===socket)runSocket=null;
  setTimeout(listenRuns,1500);
 };
}
shell();draw();
if(webState.run)applyRun(webState.run);
requestAnimationFrame(refitViewport);
listenRuns();
$('#stepList').onclick=e=>{const item=e.target.closest('[data-node],[data-route]');if(item?.dataset.node)editNode(find(item.dataset.node));else if(item&&!running)editEdge(graph.edges.find(route=>route.id===item.dataset.route))};
document.addEventListener('keydown',e=>{if(dlg.open||!['Enter',' '].includes(e.key))return;const card=e.target.closest('.node[data-id]');if(card){e.preventDefault();editNode(find(card.dataset.id))}});
$('#quickRoles').addEventListener('click',e=>{if(e.detail===0&&!running){const chip=e.target.closest('[data-kind]');if(chip)paletteAction(chip.dataset.kind,null,chip)}});
window.addEventListener('resize',refitViewport);
