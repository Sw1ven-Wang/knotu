const cliChoices=Object.fromEntries(Object.entries(cliTools).map(([id,t])=>[id,t.title+(id==='antigravity'?'（反重力）':'')]));
let cliHost=webState.status;
function enabledCliIds(){return cliHost?.enabledClis??[];}
function enabledCliEntries(){return enabledCliIds().map(cli=>[cli,cliTools[cli]]);}
function cliConnectionCard(){
  const pending=graph.nodes.filter(n=>n.type==='agent'&&!cliTools[n.cli]).length;
  return '<button class="workspaceLink '+(cliHost?'connected':'')+'">'+I['folder-open']+'<span><b>'+esc(cliHost?cliHost.workspace.split(/[\\/]/).filter(Boolean).at(-1)||cliHost.workspace:'连接本机工作区')+'</b><small>'+esc(cliHost?cliHost.workspace:pending?'有 '+pending+' 个步骤待选择 CLI':'选择保存项目的电脑目录')+'</small></span>'+I['chevron-right']+'</button>';
}
function paintCliConnection(){
  window.dispatchEvent(new Event('weave:cli-status'));
  const link=document.querySelector('.workspaceLink');
  if(link){
    link.outerHTML=cliConnectionCard();
    $('.workspaceLink').onclick=()=>cliSettings();
  }
  const badge=$('.engineLabel');
  if(badge){badge.classList.toggle('offline',!cliHost);badge.innerHTML='<i></i>'+esc(engineName())}
  if(typeof paintQuickRoles==='function')paintQuickRoles();
  if(typeof updatePlannerEngine==='function')updatePlannerEngine();
}
function editCliStep(n){
  if(running)return;
  const choices=Object.fromEntries(enabledCliIds().map(cli=>[cli,cliChoices[cli]]));
  if(n.cli&&cliChoices[n.cli]&&!choices[n.cli])choices[n.cli]=cliChoices[n.cli]+' · 已停用';
  const body='<div class="cliToolSelect"><span id="cliMark">'+roleBadge(cliBadge(n.cli))+'</span>'+select('cli','执行工具',{'':'选择 CLI',...choices},n.cli)+'</div>'+
    field('name','步骤名称',n.name)+
    select('permission','权限级别',{'read-only':'只读','workspace-write':'工作区内可写','workspace-write-no-shell':'可改工作区（无终端沙箱）',full:'完全访问'},n.permission||defaultCliPermission(n.cli))+
    select('reviewTests','审核模式',{off:'常规回合',on:'运行测试后审核'},n.reviewTests?'on':'off')+
    select('allowAskUser','运行中向人提问',{off:'关闭',on:'允许提问'},n.allowAskUser?'on':'off')+
    select('workspace','执行工作区',{auto:'按流程默认',shared:'共享项目目录',worktree:'独立 Git worktree'},n.workspace||'auto')+
    '<small id="worktreeHint"></small>'+
    '<details class="settingsDetails" '+(n.team?'open':'')+'><summary>主管团队</summary>'+
    select('team','成员权限上限',{off:'不招募成员','read-only':'只读','workspace-write':'工作区内可写'},n.team?.permissionCeiling||(n.team?'read-only':'off'))+
    '<small>主管只读，可写成员使用独立 worktree。交付 Git 产物需要下游静态只读审核节点。</small></details>'+
    '<small id="sandboxPermissionHint" class="sandboxPermissionHint" hidden></small>'+
    '<small class="fullPermissionWarning" '+(n.permission==='full'?'':'hidden')+'>完全访问允许 Agent 读写工作区外文件，并跳过 CLI 权限确认。</small>'+
    (cliHost?.turnPeerVerified===false?'<small>当前平台使用回合令牌认证，同一系统用户的其他进程可能读取令牌。</small>':'')+
    '<details class="settingsDetails"><summary>会话与模型</summary>'+
    select('sessionPolicy','会话策略',policyLabels,n.sessionPolicy||'fresh')+
    '<small id="sessionPolicyHint">每次新建会开启独立会话。运行内复用延续本次运行的上下文，跨运行复用保留该节点的会话。</small>'+
    select('resumeFailure','续接失败时',{fail:'暂停并报告失败',fresh:'会话找不到时新建会话'},n.resumeFailure||'fail')+
    select('providerProfile','提供方配置',{'':'使用 CLI 本机登录'},'')+'<small>切换提供方或模型会新建会话。</small>'+field('model','模型 ID（可选）',n.model||'')+'</details>'+'<label>本步任务<textarea name="task" maxlength="24000" required>'+esc(n.prompt)+'</textarea></label>'+
    '<details class="settingsDetails"><summary>上下文共享</summary>'+
    select('shareContext','共享方式',{none:'关闭',summary:'共享摘要'},n.shareContext||'none')+
    field('summaryLimit','摘要字数上限',n.summaryLimit??1500,'number')+'<small>摘要穿过控制节点送达下一个 Agent，或随委托结果传递，会占用接收方的上下文额度。</small></details>'+
    '<details class="settingsDetails" id="cliInputs"><summary>输入来源 · '+(n.inputs||[]).length+' 项</summary>'+inputPickerMarkup+'</details>'+outputFieldsMarkup+
    '<details class="settingsDetails"><summary>执行与交接</summary>'+
    field('timeoutSeconds','回合时限（秒，留空使用服务默认）',n.timeoutSeconds??'','number')+
    field('idleTimeoutSeconds','无输出时限（秒，0 关闭）',n.idleTimeoutSeconds??'','number')+
    select('delivery','输出方式',{single:'单次交付',stream:'逐项交付 · 每项完成即传给下游'},n.delivery||'single')+'</details>'+nextStepOptions(n)+'<p class="checkMessage" id="cliEditIssue" role="alert"></p>';
  form('编辑 CLI 步骤',body,values=>apply(values),()=>{
    if(graph.nodes.some(node=>node.type==='discussion'&&(node.participants.includes(n.id)||node.moderator===n.id))){
      report('请先从讨论中移除此 Agent。');return false;
    }
    graph.nodes=graph.nodes.filter(p=>p!==n);graph.edges=graph.edges.filter(e=>e.to!==n.id&&e.from!==n.id);
    graph.channels=(graph.channels||[]).filter(c=>c.to!==n.id&&c.from!==n.id);
  });
  const inputs=mountInputPicker(n),outputs=mountOutputFields(n),controls=dlg.querySelector('form').elements;
  const session=planButton('查看会话',()=>openNodeSession(n));
  dlg.querySelector('h2').after(session);
  function updateAgentCapabilities(provider=n.providerProfile){
    const cli=controls.cli.value, caps=cliHost?.capabilities?.[cli];
    const allow=caps?.resume===true, kind=providerKindFor(cli);
    controls.sessionPolicy.disabled=!allow;
    controls.resumeFailure.disabled=!allow;
    if(!allow){controls.sessionPolicy.value='fresh';controls.resumeFailure.value='fail'}
    controls.providerProfile.replaceChildren(new Option('使用 CLI 本机登录',''),...providerProfiles.filter(p=>p.kind===kind).map(p=>new Option(p.name,p.id)));
    controls.providerProfile.value=[...controls.providerProfile.options].some(option=>option.value===provider)?provider:'';
    controls.providerProfile.disabled=!caps?.providerOverride;
  }
  function paintPermission(){
    const claude=controls.cli.value==='claude', permission=controls.permission;
    const isolated=controls.workspace.querySelector('[value="worktree"]');
    isolated.disabled=cliHost?.gitWorkspace!==true;
    const auto=WeaveCore.worktreeDefaults({...graph,nodes:graph.nodes.map(node=>node.id===n.id?
      {...node,workspace:undefined,permission:permission.value}:node)},!isolated.disabled)
      .nodes.find(node=>node.id===n.id)?.workspace;
    $('#worktreeHint').textContent=isolated.disabled?'没有可用的 Git 基准，默认共享工作区。':
      auto==='worktree'?'按流程默认使用独立 worktree。':'按流程默认共享项目目录。';
    const fallback=permission.querySelector('[value="workspace-write-no-shell"]');
    fallback.disabled=fallback.hidden=!claude;
    if(!claude&&permission.value==='workspace-write-no-shell')permission.value='workspace-write';
    const warning=$('#sandboxPermissionHint');
    warning.textContent=permission.value==='workspace-write-no-shell'?'文件编辑由 Claude 文件工具控制，该档禁用终端工具。':
      claude&&permission.value==='workspace-write'?cliHost?.capabilities?.claude?.sandbox?.reason||'':'';
    warning.hidden=!warning.textContent;
    controls.allowAskUser.disabled=!(permission.value==='read-only'||permission.value==='workspace-write'&&controls.workspace.value==='worktree')||controls.team.value!=='off'||controls.reviewTests.value==='on';
    $('.fullPermissionWarning').hidden=permission.value!=='full';
  }
  controls.permission.onchange=controls.team.onchange=controls.reviewTests.onchange=controls.workspace.onchange=paintPermission;
  paintPermission();
  updateAgentCapabilities();
  let previousCli=controls.cli.value;
  controls.cli.onchange=()=>{
    if(controls.permission.value===defaultCliPermission(previousCli))controls.permission.value=defaultCliPermission(controls.cli.value);
    previousCli=controls.cli.value;
    updateAgentCapabilities(controls.providerProfile.value);
    paintPermission();
    $('#cliMark').innerHTML=roleBadge(cliBadge(controls.cli.value));
    if(!controls.name.value||controls.name.value===cliTools[n.cli]?.title)controls.name.value=cliTools[controls.cli.value]?.title||n.name;
  };
  function apply(v){
    if(!cliTools[v.cli]||!v.name.trim()||!v.task.trim()){$('#cliEditIssue').textContent='请选择 CLI，并填写步骤名称和本步任务。';return false}
    const declared=inputs();if(!declared){$('#cliInputs').open=true;return false}
    const fields=outputs();if(!fields)return false;
    const summaryLimit=Number(v.summaryLimit);
    if(!Number.isInteger(summaryLimit)||summaryLimit<1||summaryLimit>24000){$('#cliEditIssue').textContent='摘要字数上限须在 1–24000 之间。';return false}
    const timeoutSeconds=v.timeoutSeconds===''?undefined:Number(v.timeoutSeconds);
    const idleTimeoutSeconds=v.idleTimeoutSeconds===''?undefined:Number(v.idleTimeoutSeconds);
    if((timeoutSeconds!==undefined&&(!Number.isInteger(timeoutSeconds)||timeoutSeconds<1||timeoutSeconds>86400))||
      (idleTimeoutSeconds!==undefined&&(!Number.isInteger(idleTimeoutSeconds)||idleTimeoutSeconds<0||idleTimeoutSeconds>86400))){
      $('#cliEditIssue').textContent='回合时限须在 1–86400 秒之间，无输出时限须在 0–86400 秒之间。';return false;
    }
    const team=v.team==='off'?undefined:{...(n.team??{allowedClis:enabledCliIds(),maxConcurrent:2,maxAgents:4,
      budget:{maxDispatches:20,maxWallTimeSeconds:1800}}),permissionCeiling:v.team};
    if(team?.permissionCeiling==='workspace-write'&&team.defaultWorkspace==='shared')delete team.defaultWorkspace;
    return applyNodeChanges(n,{team,allowAskUser:!team&&(v.permission==='read-only'||v.permission==='workspace-write'&&v.workspace==='worktree')&&v.reviewTests!=='on'&&v.allowAskUser==='on'||undefined,reviewTests:v.reviewTests==='on'||undefined,timeoutSeconds,idleTimeoutSeconds,workspace:v.workspace==='auto'?undefined:v.workspace??n.workspace,shareContext:v.shareContext,summaryLimit,cli:v.cli,name:v.name.trim(),prompt:v.task.trim(),delivery:v.delivery,permission:team||v.reviewTests==='on'?'read-only':v.permission,sessionPolicy:v.reviewTests==='on'?'fresh':v.sessionPolicy||'fresh',resumeFailure:v.resumeFailure||'fail',providerProfile:v.providerProfile||'',model:v.model.trim(),inputs:declared,fields});
  }
  if($('#connectStep'))$('#connectStep').onclick=()=>{const v=Object.fromEntries(new FormData(dlg.querySelector('form')));if(apply(v)){save();connectNodes(n,find(v.connectTo))}};
}
function cliStepLibrary(edgeId,preferred){
  const edges=edgeId?graph.edges.filter(e=>e.id===edgeId||insertionEdges().includes(e)):insertionEdges();
  const initial=edges.find(e=>e.id===edgeId)||defaultInsertion(edges);
  const locations=Object.fromEntries(edges.map(e=>[e.id,find(e.from).name+' → '+find(e.to).name]));
  const picks=enabledCliEntries().map(([k,t])=>pickButton(k,{...cliBadge(k),action:t.command})).join('');
  const controls=['branch','join','loop','end','discussion','approval','pool'].map(k=>pickButton(k,controlRoles[k])).join('');
  openDialog('添加步骤','<h3>执行工具</h3><div class="pickGrid cliPicks">'+picks+'</div><details class="settingsDetails"><summary>流程控制</summary><div class="pickGrid">'+controls+'</div></details>'+
    select('insertion','放置位置',{...locations,'detached':'单独放置到画布'},initial?.id||'detached')+'<footer><span class="grow"></span><button class="dark" id="insertStep">添加到流程</button></footer>');
  let chosen=enabledCliIds().includes(preferred)?preferred:enabledCliIds()[0]??'branch';
  if(!enabledCliIds().length)dlg.querySelector('.settingsDetails').open=true;
  const menu=dlg.querySelector('[name=insertion]');
  function paint(){for(const b of dlg.querySelectorAll('[data-pick]')){b.classList.toggle('selected',b.dataset.pick===chosen);b.setAttribute('aria-pressed',String(b.dataset.pick===chosen))}}
  for(const b of dlg.querySelectorAll('[data-pick]'))b.onclick=()=>{chosen=b.dataset.pick;if(['end','loop'].includes(chosen))menu.value='detached';paint()};
  paint();
  $('#insertStep').onclick=()=>{
    if(cliTools[chosen]&&!enabledCliIds().includes(chosen)){report('该 CLI 已停用。');return;}
    const n=cliTools[chosen]?cliStep(chosen):control(chosen);
    if(chosen==='discussion'){
      const agents=graph.nodes.filter(isTaskNode);
      if(agents.length<2){report('请先在画布上添加至少两个 Agent。');return}
      n.participants=agents.slice(0,2).map(agent=>agent.id);
    }
    if(menu.value==='detached')placeSingle(n);
    else if(['end','loop'].includes(chosen)){menu.value='detached';return}
    else if(!insertSteps(graph.edges.find(e=>e.id===menu.value),n))return;
    if(n.type==='agent')editCliStep(n);else editNode(n);
  };
}
async function inspectCliHost(){
 try{cliHost=await cliApi('status');return cliHost}
 catch(error){cliHost=null;throw error}
 finally{paintCliConnection()}
}
function cliSettings(note=''){
 const status='<div class="workspaceStatus"><div><b>本机工作区</b><button type="button" id="openEnvSettings">环境检测</button></div><code>'+esc(cliHost?.workspace||'')+'</code></div>';
 openDialog('全局与工作区设置',status+'<div class="flex"><button type="button" id="providerSettings">提供方配置</button>'+
  '<button type="button" id="restartOnboarding">重新打开上手引导</button></div>'+
  '<label><input type="checkbox" id="staticIsolation" disabled> 静态受限节点外层隔离</label>'+
  '<p id="cliStatusMessage" class="checkMessage" role="status">'+esc(note)+'</p>');
 const isolation=$('#staticIsolation');
 cliApi('settings/isolation').then(state=>{
  isolation.checked=state.staticIsolation;
  isolation.disabled=false;
 }).catch(error=>{if(isolation.isConnected)$('#cliStatusMessage').textContent=error.message});
 isolation.onchange=async()=>{
  const checked=isolation.checked;
  isolation.disabled=true;
  try{await cliApi('settings/isolation','PUT',{staticIsolation:checked})}
  catch(error){
   isolation.checked=!checked;
   if(isolation.isConnected)$('#cliStatusMessage').textContent=error.message;
  }finally{isolation.disabled=false}
 };
 $('#providerSettings').onclick=configureProviders;
 $('#openEnvSettings').onclick=openEnvironment;
 $('#restartOnboarding').onclick=restartOnboarding;
}
function editWorkflowExecution(){
 if(running)return;
 form('流程执行参数',select('dispatch','步骤执行方式',{pipeline:'允许不同步骤并行执行',serial:'一次执行一个步骤'},graph.dispatch||'pipeline')+
  field('limit','每次最多执行步数（0 为不限）',graph.limit,'number')+'<p id="executionError" role="alert"></p>',v=>{
   const limit=Number(v.limit);
   if(!v.limit.trim()||!Number.isSafeInteger(limit)||limit<0){$('#executionError').textContent='请输入有效的步数上限。';return false}
   graph.dispatch=v.dispatch;graph.limit=limit;return true;
  });
}
