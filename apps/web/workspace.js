const compactScreen=()=>matchMedia('(max-width: 800px)').matches;
const viewKey='knotu.workspaceView.'+graph.uid+(compactScreen()?'.mobile':'.desktop');
let savedView={};
if(openingDesign?.resumeView&&openingDesign.id===graph.uid){
  try{savedView=JSON.parse(sessionStorage.getItem(viewKey))||{}}catch{}
}
let canvasMode=['map','list'].includes(savedView.canvasMode)?savedView.canvasMode:compactScreen()?'list':'map';
let mobilePane=['design','task'].includes(savedView.mobilePane)?savedView.mobilePane:!graph.nodes.some(isTaskNode)?'task':'design';
let sideTab=savedView.sideTab==='result'?'result':'task',lastResult=null;
window.addEventListener('pagehide',()=>sessionStorage.setItem(viewKey,JSON.stringify({canvasMode,mobilePane,sideTab})));
const badgesDone=new Map();
const previousDesigns=[];
function rememberDesign(){previousDesigns.push(structuredClone(graph));if(previousDesigns.length>16)previousDesigns.shift()}
function undoDesign(){
  if(!previousDesigns.length||running)return;
  graph=previousDesigns.pop();save();shell();draw();refitViewport();
}
function openDialog(title,body){
  dlg.innerHTML='<div class="dialogTitle"><h2>'+esc(title)+'</h2><button type="button" class="round" aria-label="关闭" data-close-dialog>'+I.x+'</button></div>'+body;
  dlg.querySelector('[data-close-dialog]').onclick=()=>dlg.close();
  if(!dlg.open)dlg.showModal();dlg.scrollTop=0;
}
function engineName(){
  return cliHost?'本机 CLI':'待连接 CLI';
}
function nodeSub(n){
  const isolation=currentRun?.nodeProgress?.find(node=>node.id===n.id)?.isolationWarning;
  if(isolation)return '外层隔离未启用';
  if(waiting.has(n.id))return waitLabel(currentRun,n.id);
 if(active.has(n.id))return '正在处理';
  const meta=appearance(n);
  if(badgesDone.has(n.id))return '已完成 '+badgesDone.get(n.id)+' 次';
  if(n.type==='agent'&&n.permission==='read-only'&&n.inputs?.some(field=>field.type==='artifact')&&
    schema(n).some(field=>field.name==='approved'&&field.type==='boolean'))return n.reviewTests?'在隔离检出中运行测试':'普通只读审核';
  if(n.type==='pool'){
    const pool=currentRun?.pools?.findLast(pool=>pool.nodeId===n.id);
    if(pool?.status==='active')return '任务池运行中';
  }
  if(n.type==='join')return n.joinMode==='any'?'收到一路即继续':'等各路结果到齐';
  if(n.type==='end')return n.finish==='first'?'收到合格结果即停止':'收集本次交付';
  return meta.action;
}
function friendlyRule(e){
  if(e.phases){
    const {first,rework}=e.phases;
    if(describe(first)!==describe(rework))return '分轮判断';
    if(first.op==='always')return '交接';
    if(first.op==='custom')return '自定义条件';
    if(first.field==='approved'&&first.op==='equals')return first.value==='true'?'通过':'需修改';
    return describe(first);
  }
  if(e.field==='approved'&&e.op==='equals')return e.value==='true'?'通过':'需修改';
  if(find(e.from)?.type==='loop')return '再做一轮';
  return e.op==='always'?'交接':rule(e);
}
function paintQuickRoles(){
  if(!$('#quickRoles'))return;
  $('#quickRoles').innerHTML='<small>执行工具</small>'+enabledCliEntries().map(([id,t])=>'<button class="paletteRole cliChip" data-kind="cli:'+id+'" title="拖动或添加 '+t.title+'" '+(running?'disabled':'')+'>'+roleBadge(cliBadge(id))+'<span>'+t.title+'</span></button>').join('');
}
function renderWorkspace(){
  $('.logo').innerHTML='<span class="appMark">'+I.layers+'</span><span>Knotu</span>';
  $('#tabs').innerHTML='<button class="navTab current" id="workspaceTab">'+I.workflow+'工作台</button><button class="navTab" data-view-logs>'+I.history+'运行记录</button>';
  $('#headerTools').innerHTML='<button class="quiet" aria-label="我的工作流" id="workspaceLibrary">'+I['folder-open']+'<span>我的工作流</span></button><button class="quiet" aria-label="设置" id="workspaceSettings">'+I['sliders-horizontal']+'<span>设置</span></button>';
  const team=graph.nodes.filter(isTaskNode);
  $('#toolbar').innerHTML='<div class="crumb">工作空间 <span>/</span> 编码 Agent 编排</div><div class="teamStrip">'+team.slice(0,4).map(n=>roleBadge(appearance(n))).join('')+'<span>'+team.length+' 个 CLI 步骤'+'</span></div><button type="button" class="outline" id="workspacePreflight">运行前检查</button><button id="newFlow" class="outline">'+I.plus+'新建工作流</button>';
  const toggle='<div class="segmented"><button aria-label="流程画布" class="'+(canvasMode==='map'?'on':'')+'" id="canvasMap">'+I.workflow+'</button><button aria-label="步骤清单" class="'+(canvasMode==='list'?'on':'')+'" id="canvasList">'+I['layout-list']+'</button></div>';
  const name=esc(graph.name||'未命名工作流');
  const title='<h1 class="workflowTitle" aria-labelledby="workflowName"><button type="button" class="titleBtn" id="renameWorkflow" title="'+name+'" aria-label="重命名工作流，'+name+'" '+(running?'disabled':'')+'><span id="workflowName" dir="auto">'+name+'</span>'+I['pencil-line']+'</button></h1>';
  palette.innerHTML='<div class="canvasHeading"><div class="paneHeading">'+I.workflow+'协作流程</div>'+title+'</div><div class="canvasActions">'+toggle+(running?'<button class="outline" id="copyWorkflow">复制为新工作流编辑</button>':'<button class="outline" id="workflowExecution">执行参数</button>')+'<button class="addStep" id="workspaceAddStep" '+(running?'disabled':'')+'>'+I.plus+'添加步骤</button></div>';
  bottom.innerHTML='<button class="undo" title="撤销最近一次结构修改" aria-label="撤销最近一次结构修改" id="workspaceUndo" '+(!previousDesigns.length||running?'disabled':'')+'>'+I['undo-2']+'</button><span class="footHint">'+(running?'本次运行使用冻结版本，结束后可编辑。':canvasMode==='map'?'拖空白处平移，点节点或连线编辑':'按步骤查看输入、交付和走向')+'</span><span class=grow></span><div class="zoomTools">'+btn('缩小','minus','round')+'<span id=percent></span>'+btn('放大','plus','round')+'<button class="fitView" aria-label="适应画布" title="显示完整工作流" id="workspaceFit">'+I.maximize+'<span>全图</span></button>'+'</div>';
  view.hidden=canvasMode!=='map';$('#stepList').hidden=canvasMode!=='list';$('.zoomTools').hidden=canvasMode!=='map';
  paintQuickRoles();
  $('#statusLine').innerHTML='<button id=status data-view-logs>'+I['circle-dot']+esc(message)+'</button>';
  $('#workspaceTab').onclick=closeAndDesign;
  $('#workspaceLibrary').onclick=()=>library();
  $('#workspaceSettings').onclick=()=>cliSettings();
  $('#workspacePreflight').onclick=openPreflight;
  $('#newFlow').onclick=()=>templates();
  $('#canvasMap').onclick=()=>switchCanvas('map');
  $('#canvasList').onclick=()=>switchCanvas('list');
  $('#renameWorkflow').onclick=projectInfo;
  $('#workspaceAddStep').onclick=cliStepLibrary;
  const copy=$('#copyWorkflow'),execution=$('#workflowExecution');
  if(copy)copy.onclick=copyWorkflowForEditing;
  if(execution)execution.onclick=editWorkflowExecution;
  $('#workspaceUndo').onclick=undoDesign;
  $('#workspaceFit').onclick=fit;
  const [zoomOut,zoomIn]=$('.zoomTools').querySelectorAll('.round');
  zoomOut.onclick=()=>scaleBy(.85);zoomIn.onclick=()=>scaleBy(1.18);
  $('#tabs [data-view-logs]').onclick=()=>logs();
  $('#status').onclick=()=>logs();
  renderAutoResumeStatus();
  if(typeof refreshRecovery==='function')refreshRecovery();
  paintPlanningBanner();transform();renderRunner();updateMobile();
  window.dispatchEvent(new Event('knotu:workspace-render'));
}
function closeAndDesign(){if(dlg.open)dlg.close();mobilePane='design';updateMobile()}
function switchCanvas(next){canvasMode=next;renderWorkspace();draw();requestAnimationFrame(refitViewport)}
function updateMobile(){
  document.body.dataset.pane=mobilePane;
  const right=panelView==='chat'?'编排对话':'试运行';
  $('#mobileTabs').innerHTML='<button class="'+(mobilePane==='design'?'on':'')+'" id="mobileDesign">协作流程</button><button class="'+(mobilePane==='task'?'on':'')+'" id="mobileTask">'+right+'</button>';
  $('#mobileDesign').onclick=()=>{mobilePane='design';updateMobile();requestAnimationFrame(refitViewport)};
  $('#mobileTask').onclick=()=>{mobilePane='task';updateMobile()};
}
function renderStepList(){
  if(canvasMode!=='list')return;
  const members=runMemberLayout();
  const sorted=[...graph.nodes].sort((a,b)=>a.x-b.x||a.y-b.y);
  $('#stepList').innerHTML=sorted.map(n=>{
    const targets=graph.edges.filter(e=>e.from===n.id);
    return '<div class="listStep"><button class="listNode '+planningMark('nodes',n.id)+'" data-node="'+n.id+'">'+roleBadge(appearance(n))+'<span><b>'+esc(n.name)+'</b><small>'+esc(nodeSub(n))+'</small></span>'+I['chevron-right']+'</button><div class="listLinks">'+targets.map(e=>'<button class="'+planningMark('edges',e.id)+'" data-route="'+e.id+'">'+esc(friendlyRule(e))+' · '+esc(find(e.to).name)+'</button>').join('')+'</div>'+
      members.filter(member=>member.ownerId===n.id).map(member=>'<button class="listNode dynamicMember '+(member.status==='dismissed'?'dismissed':'')+
        '" data-member="'+esc(member.id)+'">'+roleBadge(cliBadge(member.cli))+'<span><b>'+esc(member.name)+'</b><small>动态 · '+
        (member.status==='dismissed'?'已解散':active.has(member.id)?'执行中':'查看会话')+'</small></span>'+I['chevron-right']+'</button>').join('')+'</div>';
  }).join('');
}
function progressView(){
  const list=graph.nodes.filter(node=>isTaskNode(node)||node.type==='approval'||node.type==='pool');
  return '<div class="progressList">'+list.map(n=>'<div class="'+(active.has(n.id)?'working':badgesDone.has(n.id)?'finished':'')+'">'+roleBadge(appearance(n))+'<b>'+esc(n.name)+'</b><small>'+ (waiting.has(n.id)?waitLabel(currentRun,n.id):active.has(n.id)?'处理中':badgesDone.has(n.id)?'已完成':'等待交接')+'</small></div>').join('')+'</div>';
}
function reportMarkup(value){
  const field=(data,depth=0)=>{
    if(data===null)return '<span class="deliveryEmpty">空值</span>';
    if(typeof data!=='object')return '<span>'+esc(data)+'</span>';
    if(depth>=12)return '<span>请复制交付以查看完整内容。</span>';
    if(Array.isArray(data))return data.length?'<ol>'+data.map(item=>'<li>'+field(item,depth+1)+'</li>').join('')+'</ol>':'<span class="deliveryEmpty">空列表</span>';
    const entries=Object.entries(data);
    return entries.length?'<dl class="deliveryFields">'+entries.map(([name,item])=>
      '<dt>'+esc(name)+'</dt><dd>'+field(item,depth+1)+'</dd>').join('')+'</dl>':'<span class="deliveryEmpty">无字段</span>';
  };
  if(typeof value!=='string')return field(value);
  const trimmed=value.trim();
  const fenced=/^```json\s*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  const candidate=fenced?.[1]??trimmed;
  if(candidate.startsWith('{')||candidate.startsWith('[')){
    try{
      const parsed=JSON.parse(candidate);
      if(parsed&&typeof parsed==='object')return field(parsed);
    }catch{/* Plain text remains a valid delivery. */}
  }
  return value.split(/\r?\n/).map(line=>{
    if(line.startsWith('## '))return '<h4>'+esc(line.slice(3))+'</h4>';
    if(line.startsWith('# '))return '<h3>'+esc(line.slice(2))+'</h3>';
    if(line.startsWith('- '))return '<div class="bulletLine"><i></i><span>'+esc(line.slice(2))+'</span></div>';
    return line.trim()?'<p>'+esc(line)+'</p>':'';
  }).join('');
}
function renderRunner(){
  const panel=$('#runner');
  if(panelView==='chat')return renderPlannerPanel();
  panel.classList.remove('chatPanel');panel.setAttribute('aria-label','任务与结果');
  const ready=!!lastResult, paused=pausedRun();
  panel.innerHTML='<div class="runnerHead"><span class="paneHeading">'+I['clipboard-list']+'运行面板</span><button class="engineLabel"><i></i>'+esc(engineName())+'</button></div><div class="runnerTabs"><button data-pane="task" class="'+(sideTab==='task'?'on':'')+'">任务</button><button data-pane="result" class="'+(sideTab==='result'?'on':'')+'">结果'+(ready?' <i></i>':'')+'</button></div><div class="runnerBody" id="runnerBody"></div><div class="runnerFoot" id="runnerFoot"></div>';
  for(const tab of panel.querySelectorAll('[data-pane]'))tab.onclick=()=>{sideTab=tab.dataset.pane;renderRunner()};
  const head=panel.querySelector('.runnerHead .paneHeading');
  head.innerHTML='<button id="returnChat" class="tryFlow">'+I['chevron-right']+'编排对话</button><span class="runCrumb">/</span>试运行';
  $('#returnChat').onclick=()=>openPanel('chat');
  panel.querySelector('.engineLabel').onclick=()=>cliSettings();
  const body=$('#runnerBody'),foot=$('#runnerFoot');
  if(sideTab==='task'){
    body.innerHTML=cliConnectionCard()+'<label for="taskGoal">希望完成什么？</label><textarea id="taskGoal" maxlength="3000" '+(running?'readonly':'')+'></textarea><div class="materialLabel"><label for="taskMaterial">任务输入</label><small id="charCount"></small></div><textarea id="taskMaterial" maxlength="24000" placeholder="填入这次要处理的任务内容" '+(running?'readonly':'')+'></textarea><div class="privacy">'+I['arrow-right']+'使用项目电脑上各 CLI 的登录与权限。可在运行期间查看其他工作流。'+'</div>';
    body.querySelector('.workspaceLink').onclick=()=>cliSettings();
    $('#taskGoal').value=graph.goal;$('#taskMaterial').value=graph.material??'';
    const sync=()=>{
      graph.goal=$('#taskGoal').value;graph.material=$('#taskMaterial').value;
      $('#charCount').textContent=graph.material.length+' 字';queueTaskSave();
    };
    $('#taskGoal').oninput=sync;$('#taskMaterial').oninput=sync;$('#charCount').textContent=(graph.material||'').length+' 字';
  }else if(running){
    body.innerHTML='<h3>团队正在协作</h3><div id="progressSteps">'+progressView()+'</div>';
  }else if(ready&&!paused){
    const outputs=lastResult.items??[lastResult.output];
    const older=lastResult.goal!==undefined&&(lastResult.goal!==graph.goal||lastResult.material!==graph.material);
    body.innerHTML='<div class="resultTop"><span class="success">'+I['circle-check']+(older?'上次任务的交付':lastResult.partial?'已收到部分交付':'已交付')+'</span><button class="quiet" id="copyOutput">'+I.copy+'复制</button></div>'+(outputs.length>1?'<label>交付结果<select id="deliverySelect">'+outputs.map((_,i)=>'<option value="'+i+'">第 '+(i+1)+' 份</option>').join('')+'</select></label>':'')+'<article class="report" id="report"></article><button class="traceLink" data-view-logs>'+I.activity+'查看工作过程</button>';
    body.querySelector('[data-view-logs]').onclick=()=>logs();
    let current=0;
    function paint(){ $('#report').innerHTML=reportMarkup(outputs[current]) }
    paint();if($('#deliverySelect'))$('#deliverySelect').onchange=e=>{current=Number(e.target.value);paint()};
    $('#copyOutput').onclick=async()=>{try{await navigator.clipboard.writeText(String(outputs[current]));$('#copyOutput').textContent='已复制'}catch{openDialog('复制交付结果','<textarea readonly>'+esc(outputs[current])+'</textarea>')}};
  }else{
    body.innerHTML='<div class="emptyResult">'+I[paused?'octagon-pause':'file-text']+'<h3>'+ (paused?'运行已暂停':'这里接收团队的交付')+'</h3><p>'+esc(paused?.reason||(message==='就绪'?'在任务页填入输入，运行后可在这里查看结果。':message))+'</p>'+(paused?'<button id="resultResume">'+(paused.publicationPending?'重试发布':paused.reworkExhausted?'以审核未通过结束':paused.interrupted.length?'重试中断步骤':'继续运行')+'</button>'+(find(paused.failedNode)?'<button id="viewPausedNode">查看暂停的步骤</button>':''):'<button id="showRunnerTask">查看任务</button>')+'</div>';
    if($('#resultResume'))$('#resultResume').onclick=paused?.reworkExhausted&&!paused.publicationPending?finishRejectedRun:()=>resumeRun();
    if($('#viewPausedNode'))$('#viewPausedNode').onclick=()=>editNode(find(paused.failedNode));
    if($('#showRunnerTask'))$('#showRunnerTask').onclick=()=>{sideTab='task';renderRunner()};
  }
  if(currentRun&&(sideTab==='result'||currentRun.pools?.some(pool=>pool.status==='active')||
    currentRun.interactions?.some(request=>request.status==='open')))
    body.prepend(...questionCards(currentRun),...approvalCards(currentRun),...consultationCards(currentRun),...poolCards(currentRun));
  const config=currentRun&&projectConfigCard(currentRun);
  if(config)body.prepend(config);
  if(currentRun?.conflict)renderArtifactConflict(body,currentRun);
  if(sideTab==='result'&&currentRun?.release)renderPublishedArtifact(body,currentRun);
  if(sideTab==='result'&&currentRun){
    const scheduled=autoResumeCard(currentRun);
    if(scheduled)body.prepend(scheduled);
    if(currentRun.files?.length)renderFiles(body,currentRun);
    if(currentRun.teamMerge)renderTeamMerge(body,currentRun);
    if(currentRun.rejectedReview)renderReviewRework(body,currentRun);
    for(const meeting of currentRun.meetings??[])body.append(teamMeetingCard(currentRun,meeting));
    for(const team of currentRun.teams??[])body.append(teamBudgetPanel(currentRun,team));
    if(currentRun.status==='done'&&currentRun.members?.length)body.append(planButton('提取团队模板',()=>extractTeamTemplate(currentRun)));
  }
  foot.innerHTML=running?btn('暂停运行','square','dark primary'):btn(ready?'再次运行':'运行工作流','play','dark primary');
  foot.querySelector('button').onclick=running?stopRun:launch;
  $('.engineLabel').classList.toggle('offline',!cliHost);
}
function projectInfo(){
 if(running)return;
 form('工作流名称',field('name','名称',graph.name),v=>{if(!v.name.trim())return false;graph.name=v.name.trim()});
}
function library(recent=false){
 const entries=readDesigns().map(d=>'<button data-design="'+esc(d.id)+'">'+I[recent?'history':'folder-open']+'<b>'+esc(d.name||'未命名工作流')+'</b><small>'+esc(humanWaitingLabel(d)||(d.id===graph.uid?'当前':'继续'))+'</small></button>').join('');
 const footer=recent?'':'<footer><button id="libraryNew">'+I.plus+'新建工作流</button><button id="deleteWorkflow" '+(running?'disabled':'')+'>删除当前工作流</button></footer>';
 const collect=!recent&&cliHost?.gitWorkspace&&!running?'<button type="button" id="collectHistory">清理本工作流的历史运行引用</button>':'';
 openDialog(recent?'最近使用':'我的工作流','<div class="libraryList">'+entries+'</div>'+collect+footer);
 for(const b of dlg.querySelectorAll('[data-design]'))b.onclick=()=>openSavedDesign(b.dataset.design);
 if($('#libraryNew'))$('#libraryNew').onclick=()=>templates();
 if($('#deleteWorkflow'))$('#deleteWorkflow').onclick=()=>deleteWorkflow(graph.uid);
 if($('#collectHistory'))$('#collectHistory').onclick=()=>{
   openDialog('清理本工作流的历史运行引用',
     '<p>清理已结束运行的内部 Git 引用。运行记录会保留，超过保留期的文件产物会回收。</p>'+
     '<label><input type="checkbox" id="includeResultRefs"> 同时删除结果分支</label>'+
     '<footer><button type="button" class="dark" id="confirmCollectRefs">清理引用</button></footer>');
   $('#confirmCollectRefs').onclick=async()=>{
     const id=graph.uid, run=currentRun;
     const button=$('#confirmCollectRefs'), includeResults=$('#includeResultRefs').checked;
     button.disabled=true;
     try{
       const result=await cliApi('workflows/'+id+'/collect-history','POST',{includeResults});
       dlg.close();
       if(includeResults&&run?.workflowId===id)applyRun(await cliApi('runs/'+run.id));
       report('已清理 '+result.removed.length+' 项 Git 引用，跳过 '+result.skipped.length+' 项。');
     }catch(error){report(error.message)}
     finally{button.disabled=false}
   };
 };
}

function openTemplate(id){
 if(!['blank',...Object.keys(cliStarters).filter(key=>cliStarters[key].category==='more')].includes(id)&&!readyTemplateClis().length){
  openEnvironment();return;
 }
 return activateDesign(newPlannerWorkspace(id));
}
function templates(title='编码 Agent 模板'){
 const ready=readyTemplateClis(),all=Object.entries(cliStarters);
 const button=([id,t])=>'<button class="templateCard" data-template="'+id+'">'+roleBadge(t)+'<span><b>'+esc(t.title)+
  '</b><small>'+esc(t.description)+'</small></span>'+I['chevron-right']+'</button>';
 const current=all.filter(([id])=>codingExamples.includes(id)).sort(([a],[b])=>codingExamples.indexOf(a)-codingExamples.indexOf(b));
 const others=all.filter(([id,t])=>!codingExamples.includes(id)&&!t.category);
 const more=all.filter(([,t])=>t.category==='more');
 const claudeLimited=ready.length===1&&defaultCliPermission(ready[0])==='workspace-write-no-shell';
 openDialog(title,'<p class="templateCliSummary">'+(ready.length?'可用 CLI · '+ready.map(id=>esc(cliTools[id].title)).join('、'):
  '请先在环境检测中启用至少一款已安装的 CLI。')+'</p><div class="templateMenu">'+current.map(button).join('')+
  others.map(button).join('')+'</div><details class="settingsDetails templateMore"><summary>更多示例</summary><div class="templateMenu">'+more.map(button).join('')+'</div></details>'+
  '<small>代码发布需要 Git。可写动态团队需要 Linux 外层隔离。'+
  (claudeLimited?'当前 Claude 缺少终端沙箱，静态写入步骤会使用无终端档。可写动态团队需要另一个支持的写入 CLI。':'运行前检查会显示权限或隔离限制。')+'</small>');
 for(const b of dlg.querySelectorAll('[data-template]'))b.onclick=()=>{
  openTemplate(b.dataset.template);
 };
}
async function presentLogs(){
 openDialog('运行记录','<label>历史运行<select id="runHistory"><option value="">当前运行</option></select></label>'+
  '<div class="flex"><button type="button" id="workflowUsage">工作流用量</button><button type="button" id="historyDelete" hidden>删除运行</button></div>'+
  '<div id="historyPending"></div><div id="historyUsage"></div><div id="entries"></div>');drawLogs();
 const select=$('#runHistory');
 const usage=$('#historyUsage'), remove=$('#historyDelete');
 remove.hidden=currentRun?.status!=='done';
 if(currentRun?.usage)usage.append(usageCard(currentRun.usage));
 $('#workflowUsage').onclick=async()=>{
  try{const stats=await cliApi('workflows/'+graph.uid+'/usage');if(usage.isConnected)usage.replaceChildren(usageCard(stats));}
  catch(error){usage.textContent=error.message}
 };
 try{
  const runs=await cliApi('workflows/'+graph.uid+'/runs');
  if(!select.isConnected)return;
  const pending=$('#historyPending'),waiting=runs.flatMap(run=>(run.waitingRequests??[]).map(request=>({run,request})));
  if(waiting.length){
   const heading=document.createElement('h3');heading.textContent='待办';pending.append(heading);
   const items=document.createElement('ul');
   for(const {run,request} of waiting){
    const item=document.createElement('li');
    const label=[request.kind==='approval'?'待审批':'待回答',request.title,
      run.status==='paused'?'已暂停':null,new Date(run.started_at).toLocaleString()].filter(Boolean).join(' · ');
    const button=planButton(label,()=>openPendingRequest(run.id,request.requestId).catch(error=>report(error.message)));
    button.dataset.runId=run.id;button.dataset.requestId=request.requestId;
    item.append(button);items.append(item);
   }
   pending.append(items);
  }
  for(const run of runs)if(run.id!==currentRun?.id)select.add(new Option(new Date(run.started_at).toLocaleString()+' · '+
    (humanWaitingLabel(run)||({running:'运行中',paused:'已暂停',done:'已结束'})[run.status]),run.id));
  select.onchange=async()=>{
   const id=select.value;
   remove.hidden=true;usage.replaceChildren();
   if(!id){
    remove.hidden=currentRun?.status!=='done';
    if(currentRun?.usage)usage.append(usageCard(currentRun.usage));
    drawLogs();return;
   }
   try{
    const [logs,run]=await Promise.all([cliApi('runs/'+id+'/logs'),cliApi('runs/'+id)]);
    if(select.isConnected&&select.value===id){
     renderLogEntries(logs.map(displayRecord),'历史运行');
     if(run.usage)usage.append(usageCard(run.usage));
     remove.hidden=run.status!=='done';
    }
   }catch(error){if(select.isConnected&&select.value===id)$('#entries').textContent=error.message}
  };
  remove.onclick=async()=>{
   const id=select.value||currentRun?.id;
   if(!id||!confirm('删除这次运行的记录与会话事件？结果分支将继续保留。'))return;
   remove.disabled=true;
   try{
    await cliApi('runs/'+id,'DELETE');
    if(select.isConnected){if(currentRun?.id===id)location.reload();else await presentLogs();}
   }
   catch(error){usage.textContent=error.message;}
   finally{remove.disabled=false;}
  };
 }catch(error){if(select.isConnected)$('#entries').textContent=error.message}
}
function renderLogEntries(history, status=message){
 const entries=$('#entries');if(!entries||!history&&$('#runHistory')?.value)return;
 const lines=history||records;
 const steps=lines.filter(r=>!r.title.includes(' → ')).slice(-100).reverse();
 entries.innerHTML='<p class="logStatus">'+esc(status)+'</p>'+ (steps.length?steps.map(r=>{
  let parsed;try{parsed=JSON.parse(r.output)}catch{}
  const details=parsed?.produced?'<h4>收到</h4><pre>'+esc(JSON.stringify(parsed.received,null,2))+'</pre><h4>交付</h4><pre>'+esc(JSON.stringify(parsed.produced,null,2))+'</pre>':'<pre>'+esc(r.output)+'</pre>';
  return '<details class="traceRow"><summary>'+esc(r.title)+'</summary>'+details+'</details>';
 }).join(''):'<p class="muted">运行一次工作流后，这里会记录每一步的输入和交付。</p>')+
 (lines.some(r=>r.title.includes(' → '))?'<details class="traceRow"><summary>逐条消息</summary>'+lines.filter(r=>r.title.includes(' → ')).map(r=>'<details><summary>'+esc(r.title)+'</summary><pre>'+esc(r.output)+'</pre></details>').join('')+'</details>':'');
}

