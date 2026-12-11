let currentRun=null,runSocket=null,runAction=false;
const pinnedRunKey=()=> 'knotu.pendingRun.'+graph.uid;
function pinnedRun(){return sessionStorage.getItem(pinnedRunKey());}
async function openPendingRequest(runId,requestId){
 const workflowId=graph.uid,run=await cliApi('runs/'+runId);
 if(graph.uid!==workflowId||run.workflowId!==workflowId)return;
 sessionStorage.setItem(pinnedRunKey(),runId);
 dlg.close();applyRun(run,true);
 const card=[...document.querySelectorAll('[data-human-request]')].find(item=>item.dataset.humanRequest===requestId);
 card?.scrollIntoView?.({block:'nearest'});
 card?.focus();
}
let editCanvas,canvasRunVersion,frozenRun=webState.frozenRun,frozenRequest;
function alignRunCanvas(run){
 if(run.status!=='running'){
  if(editCanvas){
   ({graph,canvasDraft}=editCanvas);editCanvas=undefined;canvasRunVersion=undefined;
   queueMicrotask(()=>{if(!running){planningDeferred=false;updatePlanningSession(planningSession);}});
  }
  return true;
 }
 if(!editCanvas){
  if(drag){
   if(drag.n&&drag.origin)Object.assign(drag.n,drag.origin);
   clearDrag();
  }
  void flushWorkflow().catch(()=>{});
  editCanvas={graph,canvasDraft};canvasDraft=null;
  if(dlg.open&&dlg.querySelector('.workflowEdit'))dlg.close();
 }
 const version=run.versionId??webState.workflow.versionId;
 const snapshot=version===webState.workflow.versionId?webState.workflow.graph:
  frozenRun?.versionId===version?frozenRun.graph:undefined;
 if(snapshot){
  if(canvasRunVersion!==version){graph=structuredClone(snapshot);canvasRunVersion=version;}
  return true;
 }
 if(frozenRequest!==run.id){
  frozenRequest=run.id;
  cliApi('runs/'+run.id+'/graph').then(value=>{
   if(currentRun?.id!==run.id||!running||currentRun.versionId!==value.versionId)return;
   frozenRun=value;applyRun(currentRun);
  }).catch(error=>{if(currentRun?.id===run.id)report(error.message);})
   .finally(()=>{if(frozenRequest===run.id)frozenRequest=undefined;});
 }
 return false;
}
const pausedRun=()=>currentRun?.status==='paused'?currentRun:null;
function refreshRecovery(){
 $('#recovery')?.remove();
 $('#runDiagnosis')?.remove();
 $('#terminateRun')?.remove();
 if(currentRun?.cleanup?.length&&!running){
  $('#toolbar').insertAdjacentHTML('beforeend','<button id="recovery">我已确认残留进程已结束</button>');
  $('#recovery').onclick=confirmRunCleanup;
  return;
 }
 if(pausedRun()&&!running){
  const terminate=planButton('终止运行',terminateRun);terminate.id='terminateRun';$('#toolbar').append(terminate);
  if(pausedRun().reworkExhausted&&!pausedRun().publicationPending){$('#toolbar').append(planButton('以审核未通过结束',finishRejectedRun));return}
  if(/CLI 认证失败|CLI 无法连接提供方/.test(currentRun.reason||'')){
  $('#toolbar').insertAdjacentHTML('beforeend','<button id="runDiagnosis">检查登录与连接</button>');
   $('#runDiagnosis').onclick=openEnvironment;
  }
  $('#toolbar').insertAdjacentHTML('beforeend','<button id=recovery>'+(pausedRun().publicationPending?'重试发布':pausedRun().interrupted.some(item=>item.cleanup_error)?'进程未停止':pausedRun().interrupted.length?'重试中断步骤':'继续运行')+'</button>');
  $('#recovery').onclick=()=>resumeRun();
 }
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
 if(!show&&pinnedRun()&&run.id!==pinnedRun())return;
 if(!show&&currentRun?.status==='running'&&currentRun.id!==run.id)return;
 if(run.workflowId!==graph.uid||currentRun?.id===run.id&&currentRun.revision>run.revision)return;
 const changed=JSON.stringify(currentRun?.conflict)!==JSON.stringify(run.conflict)||JSON.stringify(currentRun?.release)!==JSON.stringify(run.release)||
  JSON.stringify(currentRun?.waitReasons)!==JSON.stringify(run.waitReasons)||
  JSON.stringify(currentRun?.pools)!==JSON.stringify(run.pools)||
  JSON.stringify(currentRun?.consultations)!==JSON.stringify(run.consultations)||
  JSON.stringify(currentRun?.interactions)!==JSON.stringify(run.interactions)||
  JSON.stringify(currentRun?.meetings)!==JSON.stringify(run.meetings)||JSON.stringify(currentRun?.files)!==JSON.stringify(run.files)||
  currentRun?.teamMerge!==run.teamMerge||currentRun?.rejectedReview!==run.rejectedReview||
  currentRun?.autoResumeAt!==run.autoResumeAt||currentRun?.projectConfigWarning!==run.projectConfigWarning||
  currentRun?.id!==run.id||currentRun?.status!==run.status||currentRun?.cleanup?.length!==run.cleanup?.length;
 if(currentRun?.id!==run.id){
  runProgress.clear();
  if(detailLoad?.id!==run.id){detailLoad=null;desiredStreamRun=run.id;}
 }
 const rosterChanged=(currentRun?.members?.length??0)!==(run.members?.length??0);
 currentRun=run;running=run.status==='running';
 syncRunSubscription();
 const previousCanvasVersion=canvasRunVersion, aligned=alignRunCanvas(run);
 active=new Set(aligned?run.active:[]);waiting=new Set(aligned?run.waiting:[]);
 records=run.records.map(displayRecord);
 badgesDone.clear();
 if(aligned)for(const entry of records)if(entry.nodeId&&entry.round!==undefined&&Array.isArray(entry.routes))badgesDone.set(entry.nodeId,(badgesDone.get(entry.nodeId)||0)+1);
 lastResult=run.outputs.length?{items:run.outputs,goal:run.goal,material:run.material,partial:!!run.missing}:null;
 if(show){sideTab='result';mobilePane='task'}
 const label=running?(run.waitingSharedWorkspace?'等待共享工作区 · ':run.interactions?.some(item=>item.status==='open')?waitLabel(run)+' · ':run.startWarning?run.startWarning+' · ':'流程运行中 · ')+'已完成 '+run.count+' 步'
  :run.status==='paused'?(run.reason||'运行已暂停')+' · 可恢复'
  :run.terminatedAt||run.reviewRejected?run.reason:run.outputs.length?(run.missing?'已收到部分交付 · '+run.missing:'已达成目标 · '+run.count+' 步')
  :run.missing?'本次输入已结束 · '+run.missing:'流程已结束 · 尚未到达目标';
 view.classList.toggle('running',running);
 if(changed||show||previousCanvasVersion!==canvasRunVersion){shell();window.dispatchEvent(new Event('knotu:session-refresh'))}
 report(run.projectConfigWarning?[label,run.projectConfigWarning].join(' · '):label);renderAutoResumeStatus();draw();if(rosterChanged&&run.members?.length&&canvasMode==='map')fit();paintPlannerRun();updatePlannerControls();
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
 try{
  const run=await cliApi(path,'POST',payload);
  if(path.startsWith('workflows/'))sessionStorage.removeItem(pinnedRunKey());
  applyRun(run,true);
 }
 catch(error){if(error.data?.blocked)showPreflight(error.data);report(error.message)}
 finally{runAction=false}
}
function stopRun(){if(running)changeRun('runs/'+currentRun.id+'/pause')}
function confirmRunCleanup(){
 const item=currentRun?.cleanup?.[0];
 if(item)openEnvironment({focusCheck:'host.cleanup.'+item.id});
}
function terminateRun(){
 const run=pausedRun();
 if(run&&confirm('终止此次运行并保留历史记录？'))changeRun('runs/'+run.id+'/terminate');
}
function finishRejectedRun(){
 const run=pausedRun();
 if(run?.reworkExhausted&&confirm('以审核未通过结束此次运行并保留候选提交？'))changeRun('runs/'+run.id+'/finish-rejected');
}
function resumeRun(teamBudget){
 const run=pausedRun();if(!run)return;
 if(run.cleanup?.length){confirmRunCleanup();return}
 const interrupted=run.publicationPending?undefined:run.interrupted.find(item=>!item.cleanup_error)||run.interrupted[0];
 if(interrupted?.cleanup_error){report(interrupted.cleanup_error);return}
 if(run.manualReplay&&!run.publicationPending&&!confirm('此运行已有写入或其他副作用。确认检查现场后再执行任务？'))return;
 if(interrupted&&!run.manualReplay&&!confirm('重试中断的 CLI 步骤会重新执行该任务。继续吗？'))return;
 changeRun('runs/'+run.id+(interrupted?'/retry/'+interrupted.id:'/continue'),teamBudget?.ownerNode?{teamBudget}:{});
}
function autoResumeText(at){
 const seconds=Math.max(0,Math.ceil((at-Date.now())/1000));
 if(!seconds)return '等待续跑';
 const minutes=Math.floor(seconds/60),hours=Math.floor(minutes/60);
 return (hours?hours+' 小时 ':'')+(minutes%60?minutes%60+' 分 ':'')+(seconds%60||!minutes?seconds%60+' 秒':'');
}
function updateAutoResumeTime(){
 for(const item of document.querySelectorAll('[data-auto-resume-at]')){
  item.textContent=autoResumeText(Number(item.dataset.autoResumeAt));
 }
}
setInterval(updateAutoResumeTime,1000);
function autoResumeCountdown(at){
 const value=document.createElement('span');
 value.dataset.autoResumeAt=String(at);
 value.textContent=autoResumeText(at);
 return value;
}
function renderAutoResumeStatus(){
 const line=$('#toolbar');
 if(!line)return;
 line.querySelector('.autoResumeStatus')?.remove();
 if(currentRun?.status!=='paused'||!currentRun.autoResumeAt)return;
 const status=document.createElement('span');
 status.className='autoResumeStatus';
 const id=currentRun.id;
 status.append(currentRun.quotaPaused?'额度暂停 · ':'','自动继续剩余 ',autoResumeCountdown(currentRun.autoResumeAt),
  planButton('取消自动继续',()=>changeRun('runs/'+id+'/auto-resume',{at:null})));
 line.append(status);
}
function autoResumeCard(run){
 if(run.status!=='paused'||!run.autoResumeAt&&!run.quotaPaused)return;
 const section=document.createElement('section');
 section.className='artifactPanel autoResumeCard';
 const title=document.createElement('h3');
 title.textContent=run.quotaPaused?'提供方额度耗尽':'计划继续运行';
 section.append(title);
 if(run.autoResumeAt){
  const countdown=document.createElement('p');
  countdown.append('自动继续剩余 ',autoResumeCountdown(run.autoResumeAt));
  const time=document.createElement('p');
  time.textContent='计划继续时间 '+new Date(run.autoResumeAt).toLocaleString('zh-CN');
  section.append(countdown,time,planButton('取消自动继续',()=>changeRun('runs/'+run.id+'/auto-resume',{at:null})));
 }else{
  for(const [minutes,label] of [[30,'30 分钟后自动继续'],[120,'2 小时后自动继续']]){
   section.append(planButton(label,()=>changeRun('runs/'+run.id+'/auto-resume',{at:Date.now()+minutes*60000})));
  }
 }
 return section;
}
function renderArtifactConflict(body,run){
 const conflict=run.conflict;
 const box=document.createElement('section');box.className='artifactPanel';
 box.innerHTML='<h3>产物合并冲突</h3><pre>'+esc(conflict.path)+'</pre>'+
 (conflict.files.length?'<ul>'+conflict.files.map(path=>'<li>'+esc(path)+'</li>').join('')+'</ul>':'<p>冲突已清除，可以继续运行。</p>');
 if(conflict.agent){box.insertAdjacentHTML('beforeend','<p>Agent 正在处理冲突。</p>')}
 else if(conflict.files.length){
  const choices=(canvasDraft?webState.workflow.graph:graph).nodes.filter(node=>node.type==='agent'&&node.permission!=='read-only');
  box.insertAdjacentHTML('beforeend','<p>可在此目录手动解决并暂存冲突，也可交给 Agent。</p>'+
    (choices.length?select('resolver','解决冲突的 Agent',Object.fromEntries(choices.map(node=>[node.id,node.name])),choices[0].id)+'<button type="button" id="resolveArtifact">交给 Agent</button>':''));
  const button=box.querySelector('#resolveArtifact');
  if(button)button.onclick=()=>changeRun('runs/'+run.id+'/resolve-conflict',{node:box.querySelector('select').value});
 }
 body.prepend(box);
}
function renderPublishedArtifact(body,run){
 const release=run.release;
 const box=document.createElement('section');box.className='artifactPanel';
 box.innerHTML='<h3>已审核的 Git 产物</h3><code>'+esc(release.sha)+'</code><p>'+esc(release.branch)+'</p>'+
  '<pre class="artifactStat" aria-live="polite"></pre><button type="button" id="artifactDiff">查看 diff</button>'+
  (run.status==='done'?select('mergeMode','合并方式',{ff:'仅快进',merge:'创建合并提交'},'ff')+'<button type="button" id="mergeArtifact">合并到当前分支</button>':'')+
  (release.merged_sha?'<p>已合并到 '+esc(release.merged_sha)+'</p>':'');
 body.prepend(box);
 const result=()=>cliApi('runs/'+run.id+'/result');
 result().then(data=>box.querySelector('.artifactStat').textContent=data.stat).catch(error=>box.querySelector('.artifactStat').textContent=error.message);
 box.querySelector('#artifactDiff').onclick=async()=>{
  try{const data=await result();openDialog('产物 diff','<pre class="artifactDiff">'+esc(data.diff)+'</pre>')}
  catch(error){report(error.message)}
 };
 const merge=box.querySelector('#mergeArtifact');
 if(merge)merge.onclick=async()=>{
  if(!confirm('将已审核的提交 '+release.sha.slice(0,12)+' 合并到项目当前分支？'))return;
  merge.disabled=true;
  try{
   await cliApi('runs/'+run.id+'/merge-result','POST',{mode:box.querySelector('select').value});
   applyRun(await cliApi('runs/'+run.id),true);
  }catch(error){report(error.message)}
  finally{merge.disabled=false}
 };
}
function renderTeamMerge(body,run){
 const result=JSON.parse(run.teamMerge);
 if(result.status!=='conflict')return;
 const box=document.createElement('section');
 box.className='artifactPanel';
 box.innerHTML='<h3>团队产物合并冲突</h3><p>'+
  (run.release?'下列文件的冲突已解决，结果已通过审核。':'下列文件需要在成员工作区解决。')+'</p><ul>'+
  result.conflictFiles.map(path=>'<li>'+esc(path)+'</li>').join('')+'</ul>';
 body.append(box);
}
function renderReviewRework(body,run){
 const review=JSON.parse(run.rejectedReview);
 const box=document.createElement('section');
 box.className='artifactPanel';
 const title=run.release?'返工后已通过审核':run.status==='running'?'审核驳回 · 正在返工':'审核驳回';
 box.innerHTML='<h3>'+esc(title)+'</h3><code>'+esc(review.sha.slice(0,12))+'</code>'+
  (review.reason?'<p>'+esc(review.reason)+'</p>':'');
 body.append(box);
}
function renderFiles(body,run){
 const box=document.createElement('section');
 box.className='artifactPanel';
 box.innerHTML='<h3>文件产物</h3>';
 for(const artifact of run.files){
  const row=document.createElement('div');
  const name=artifact.path.split(/[\\/]/).at(-1);
  row.innerHTML='<p><b>'+esc(name)+'</b> · '+esc(artifact.bytes)+' 字节</p>'+
   '<button type="button">查看文件</button> <button type="button">下载文件</button>';
  const [preview,download]=row.querySelectorAll('button');
  async function load(save){
   try{
    const path='/api/runs/'+encodeURIComponent(run.id)+'/artifacts/'+encodeURIComponent(artifact.id)+'/content';
    const response=await managementFetch(path+(save?'?download=1':''),{headers:managementHeaders()});
    if(!response.ok)throw Error((await response.json()).error||'无法读取文件产物。');
    if(save){
     const url=URL.createObjectURL(await response.blob());
     const anchor=document.createElement('a');
     anchor.href=url;anchor.download=name;anchor.click();
     setTimeout(()=>URL.revokeObjectURL(url),1000);
    }else{
     const content=await response.text();
     openDialog(name,'<pre class="artifactDiff">'+esc(content.slice(0,200000))+'</pre>'+
      (content.length>200000?'<p>预览已截断。下载文件可查看完整内容。</p>':''));
    }
   }catch(error){report(error.message)}
  }
  preview.onclick=()=>load(false);
  download.onclick=()=>load(true);
  box.append(row);
 }
 body.append(box);
}
let desiredStreamRun=null,detailLoad=null;
function queueStreamDetail(id,workflowId){
 if(document.hidden||graph.uid!==workflowId||pinnedRun()&&pinnedRun()!==id)return;
 desiredStreamRun=id;
 if(detailLoad?.id===id&&detailLoad.workflowId===workflowId){detailLoad.pending=true;return}
 const request={id,workflowId,pending:false};
 detailLoad=request;
 cliApi('runs/'+encodeURIComponent(id)).then(run=>{
  if(!document.hidden&&detailLoad===request&&graph.uid===workflowId&&desiredStreamRun===id&&(!pinnedRun()||pinnedRun()===id))applyRun(run);
 }).catch(error=>{if(!document.hidden&&detailLoad===request&&graph.uid===workflowId)report(error.message);})
  .finally(()=>{
   if(detailLoad!==request)return;
   detailLoad=null;
   if(request.pending&&desiredStreamRun===id)queueStreamDetail(id,workflowId);
  });
}
const runFeed=createRunFeed(id=>cliApi('run-stream/'+encodeURIComponent(id)),{
 activity:entry=>updateWorkflowActivity(entry.id,entry.activeRunStatus,{
  waitingApprovals:entry.waitingApprovals,waitingAnswers:entry.waitingAnswers
 },entry.hasRuns??true),
 summary:run=>{
  if(!document.hidden&&run.workflowId===graph.uid&&!pinnedRun()&&run.status==='running'&&currentRun?.status!=='running')
   queueStreamDetail(run.id,run.workflowId);
 },
 snapshot:(runs,scope)=>{
  if(graph.uid!==scope.workflowId)return;
  const pinned=runs.find(item=>item.id===pinnedRun());
  if(!pinned)sessionStorage.removeItem(pinnedRunKey());
  const selected=pinned||runs.find(item=>item.status==='running')||runs[0];
  if(!document.hidden){
   if(selected)queueStreamDetail(selected.id,scope.workflowId);
   window.dispatchEvent(new Event('knotu:session-refresh'));
   window.dispatchEvent(new Event('knotu:session-catchup'));
  }
 },
 invalidate:queueStreamDetail,
 error:error=>report(error.message),
});
function syncRunSubscription(){
 if(webState.status?.runStreamVersion!==1)return;
 const panel=sessionPanel?.root.isConnected&&dlg.open&&sessionPanel.workflowId===graph.uid?sessionPanel:null;
 const scope={
  workflowId:graph.uid,
  runId:!document.hidden&&currentRun?.workflowId===graph.uid?currentRun.id:undefined,
  dispatchIds:!document.hidden&&panel?[...panel.rows].filter(([,row])=>row.card.open).map(([id])=>id).slice(0,8):[],
  sessions:!document.hidden&&Boolean(panel),planning:!document.hidden,
 };
 runFeed.subscribe({scope,key:JSON.stringify(scope)});
}
window.addEventListener('knotu:workspace-render',syncRunSubscription);
window.addEventListener('knotu:stream-scope',syncRunSubscription);
document.addEventListener('visibilitychange',syncRunSubscription);
dlg.addEventListener('close',syncRunSubscription);
new MutationObserver(syncRunSubscription).observe(dlg,{childList:true});
let runReconnectDelay=1500;
function listenRuns(){
 if(runSocket||sessionExpired())return;
 const streaming=webState.status?.runStreamVersion===1;
 const socket=new WebSocket(location.origin.replace(/^http/,'ws')+'/api/events'+(streaming?'?stream=1':''),['knotu','session.'+managementKey()]);
 runSocket=socket;
 socket.onmessage=event=>{
  if(runSocket!==socket)return;
  const update=JSON.parse(event.data);
  if(streaming&&runFeed.receive(update)){
   if(update.type==='subscribed')runReconnectDelay=1500;
   return;
  }
  if(update.type==='run'){
   updateWorkflowActivity(update.run.workflowId,Object.hasOwn(update,'workflowActiveRunStatus')?update.workflowActiveRunStatus:
    ['paused','running'].includes(update.run.status)?update.run.status:null,update.workflowHumanWaiting);
   applyRun(update.run);
  }
  if(update.type==='planning'&&update.workflowId===graph.uid)syncPlanning();
  if(update.type==='output'||update.type==='runProgress')receivePlanningOutput(update);
  if(update.type==='dispatch'||update.type==='output'){
   const runId=update.runId??update.dispatch?.run_id;
   if(update.workflowId?update.workflowId===graph.uid:!runId||runId===currentRun?.id)
    window.dispatchEvent(new CustomEvent('knotu:turn-event',{detail:update}));
  }
  if(update.type==='error'&&update.runId===currentRun?.id)report(update.message);
 };
 socket.onopen=async()=>{
  try{
   if(streaming){
    runFeed.open(socket);
    syncRunSubscription();
    await Promise.all([syncPlanning(),refreshDesigns()]);
    return;
   }
   await Promise.all([syncPlanning(),refreshDesigns()]);
   const runs=await cliApi('workflows/'+graph.uid+'/runs');
   const pinned=runs.find(item=>item.id===pinnedRun());
   if(!pinned)sessionStorage.removeItem(pinnedRunKey());
   const run=pinned||runs.find(item=>item.status==='running')||runs[0];
   if(run)applyRun(await cliApi('runs/'+run.id));
   runReconnectDelay=1500;
   window.dispatchEvent(new Event('knotu:session-refresh'));
  }catch(error){report(error.message)}
 };
 socket.onclose=event=>{
  if(runSocket!==socket)return;
  if(streaming){runFeed.close(socket);detailLoad=null;}
  runSocket=null;
  if(event?.code===1008){showSessionExpired();return;}
  const delay=runReconnectDelay;
  runReconnectDelay=Math.min(30000,delay*2);
  setTimeout(async()=>{
   if(sessionExpired())return;
   // A restart can reject authentication before an upgraded socket has a close code.
   if(event?.code===1006){
    try{await cliApi('status');}catch{if(sessionExpired())return;}
   }
   listenRuns();
  },delay);
 };
}
shell();draw();
if(webState.run)applyRun(webState.run);
requestAnimationFrame(refitViewport);
listenRuns();
$('#stepList').onclick=e=>{
 const item=e.target.closest('[data-node],[data-route],[data-member]');
 if(item?.dataset.member){
  const member=runMemberLayout().find(node=>node.id===item.dataset.member);
  if(member)openNodeSession(member);
 }else if(item?.dataset.node)editNode(find(item.dataset.node));
 else if(item&&!running)editEdge(graph.edges.find(route=>route.id===item.dataset.route));
};
document.addEventListener('keydown',e=>{if(dlg.open||!['Enter',' '].includes(e.key))return;const card=e.target.closest('.node[data-id]');if(card){e.preventDefault();editNode(find(card.dataset.id))}});
$('#quickRoles').addEventListener('click',e=>{if(e.detail===0&&!running){const chip=e.target.closest('[data-kind]');if(chip)paletteAction(chip.dataset.kind,null,chip)}});
window.addEventListener('resize',refitViewport);
