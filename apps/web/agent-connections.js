const environmentStates={
 ok:['✓','通过'],warn:['▲','注意'],fail:['×','不可用'],skip:['–','未检查'],na:['–','不适用'],pending:['…','检测中']
};
const envBadge=(status,label)=>'<span class="envBadge" data-state="'+status+'"><b aria-hidden="true">'+
 environmentStates[status][0]+'</b> '+esc(label??environmentStates[status][1])+'</span>';
function envCheck(check,locate=false){
 const state=check.status??'pending',summary=check.summary??'正在检查…';
 return '<details class="envCheck" '+(['warn','fail'].includes(state)?'open':'')+'><summary>'+
  envBadge(state)+'<strong>'+esc(check.label)+'</strong><span>'+esc(summary)+'</span>'+
  (check.autoRepair?envBadge(check.autoRepair.outcome.status==='done'?'ok':'warn',check.autoRepair.outcome.status==='done'?'已自动修复':'自动修复失败'):'')+'</summary>'+
  (check.remedies?.length?check.remedies.map(remedy=>envRemedyMarkup(check,remedy)).join(''):
   check.fix?'<p>'+esc(check.fix.text)+'</p>'+envCommandMarkup(check.fix.command):'')+
  (check.detail?'<details class="envEvidence"><summary>检测依据 · '+check.durationMs+' ms</summary><pre>'+esc(check.detail)+'</pre></details>':'')+
  (locate&&check.nodeId?'<button type="button" data-env-node="'+esc(check.nodeId)+'">定位节点</button>':'')+'</details>';
}
const envCommandMarkup=command=>command?'<div class="envCommand"><code>'+esc(command)+
 '</code><button type="button" data-env-copy="'+esc(command)+'">复制命令</button></div>':'';
function envRemedyMarkup(check,remedy){
 const action=remedy.tier==='confirm'?'<button class="primary" type="button" data-env-confirm="'+esc(remedy.nonce)+'">修复</button>':
  '<button type="button" data-env-recheck>我已处理，重新检测</button>';
 return '<div class="envRemedy"><div><strong>'+esc(remedy.title)+'</strong><p>'+esc(remedy.effect)+'</p></div>'+action+
  envCommandMarkup(remedy.command)+(remedy.alternatives?.length?'<details class="envSystemAlternatives"><summary>其他发行版</summary>'+
   remedy.alternatives.map(item=>'<p>'+esc(item.label)+'</p>'+envCommandMarkup(item.command)).join('')+'</details>':'')+'</div>';
}
function envRepairSummary(repairs){
 if(!repairs?.length)return '';
 const done=repairs.filter(item=>item.status==='done').length;
 const failed=repairs.length-done;
 return '<details class="envRepairLog" '+(failed?'open':'')+'><summary>已自动修复 '+done+' 项'+(failed?' · 自动修复失败 '+failed+' 项':'')+
 '</summary><ul>'+repairs.map(item=>'<li>'+envBadge(item.status==='done'?'ok':'warn',item.status==='done'?'已自动修复':'自动修复失败')+
 ' <strong>'+esc(item.title)+'</strong><p>'+esc(item.summary)+'</p>'+(item.next?'<p>'+esc(item.next.title)+'</p>':'')+(item.output?'<pre>'+esc(item.output)+'</pre>':'')+'</li>').join('')+'</ul></details>';
}
function envRepairBadge(status,done,failed){
 if(status==='skipped')return envBadge('skip','无需修复');
 return status==='done'?envBadge('ok',done):envBadge('fail',failed);
}
function envRepairNotice(value){
 if(!value)return '';
 const {outcome,before,after}=value;
 return '<div class="envRepairLog" role="status">'+envRepairBadge(outcome.status,'修复完成','修复失败')+
  '<strong>'+esc(outcome.title)+'</strong><p>'+esc(outcome.summary)+'</p>'+
  '<dl><dt>修复前</dt><dd>'+esc(before.summary)+'</dd><dt>修复后</dt><dd>'+
  esc(after?.summary??(outcome.status==='failed'?'可返回检测项查看手动操作说明。':'请查看检测结果。'))+'</dd></dl>'+
  (outcome.output?'<details open><summary>命令输出</summary><pre>'+esc(outcome.output)+'</pre></details>':'')+
  (outcome.next?'<p>'+esc(outcome.next.effect)+'</p>'+envCommandMarkup(outcome.next.command):'')+'</div>';
}
function askEnvironmentRepair(check,remedy,back){
 openDialog(remedy.title,'<section class="envView"><dl class="envConfirm"><dt>会改变什么</dt><dd>'+esc(remedy.effect)+
  '</dd><dt>如何撤销</dt><dd>'+esc(remedy.undo)+'</dd><dt>额度</dt><dd>'+esc(remedy.cost??'不消耗模型额度')+
  '</dd></dl><p id="envRepairProgress" role="status" hidden></p><div class="envDeepActions"><button type="button" id="envRepairBack">返回</button>'+
  '<button class="primary" type="button" id="envRepairApply">同意并执行</button></div></section>');
 const apply=$('#envRepairApply'), cancel=$('#envRepairBack'), progress=$('#envRepairProgress');
 cancel.onclick=()=>back();
 apply.onclick=async()=>{
  apply.disabled=cancel.disabled=true;
  progress.hidden=false;progress.textContent='正在执行修复…';
  try{
   const result=await cliApi('environment/repair','POST',{id:remedy.id,checkId:check.id,nonce:remedy.nonce});
   await back(result);
  }catch(error){
   progress.textContent=error.message;
   cancel.disabled=false;
  }
 };
}
async function showEnvironmentHistory(back){
 openDialog('修复记录','<section class="envView"><div><button id="envHistoryBack" type="button">返回检测</button></div><div id="envHistory" role="status">正在读取…</div></section>');
 $('#envHistoryBack').onclick=()=>back();
 const root=$('#envHistory');
 try{
  const entries=await cliApi('environment/repairs');
  root.innerHTML=entries.length?'<ol class="envHistory">'+entries.map(entry=>'<li>'+
    envRepairBadge(entry.result,'完成','失败')+' <b>'+esc(envActionLabels[entry.action]??entry.action)+
    '</b><small>'+esc(new Date(entry.at).toLocaleString('zh-CN'))+' · '+(({auto:'自动',confirmed:'用户确认','per-cli':'单个 CLI',all:'修复全部',preflight:'运行前修复'})[entry.trigger]??entry.trigger)+(entry.occurrences>1?' · '+entry.occurrences+' 次':'')+'</small>'+(entry.batch_id?'<small>批次 · '+esc(entry.batch_id)+'</small>':'')+(entry.target?'<small class="envAuditTarget">目标 · '+esc(entry.target)+'</small>':'')+'<p>'+esc(entry.summary)+'</p></li>').join('')+'</ol>':'<p>暂无修复记录。</p>';
 }catch(error){root.textContent=error.message;}
}
const envActionLabels={
 'refresh-cli-paths':'重新解析 CLI 路径','clear-expired-turns':'清理过期回合文件','reset-busy-sessions':'恢复空闲会话',
 'release-probe-slots':'释放超时检测槽位','release-orphan-writer-lock':'恢复工作区写入锁','collect-worktrees':'回收已结束的隔离工作区','fix-state-permissions':'修正状态权限',
 'enable-cli':'启用 CLI','install-cli':'安装最新版 CLI','install-cli-verified':'安装已验证版本 CLI','install-socat':'安装 socat','create-initial-commit':'创建初始提交',
 'use-shared-workspace':'改用共享项目目录','use-no-shell':'改用无终端沙箱权限','deep-check':'运行深度检测','confirm-process-exit':'确认残留进程已结束'
};
function envActions(root,{checks=()=>[],back,recheck}={}){
 root.addEventListener('click',async event=>{
  const copy=event.target.closest('[data-env-copy]');
  if(copy){
   try{await navigator.clipboard.writeText(copy.dataset.envCopy);copy.textContent='已复制'}
   catch{copy.textContent='复制不可用，请选中文本'}
  }
  if(event.target.closest('[data-env-recheck]')){await recheck?.();return;}
  const confirm=event.target.closest('[data-env-confirm]');
  if(confirm){
   for(const check of checks()){
    const remedy=check.remedies?.find(item=>item.nonce===confirm.dataset.envConfirm);
    if(remedy){askEnvironmentRepair(check,remedy,back);return;}
   }
  }
  const target=event.target.closest('[data-env-node]');
  if(target){
   const node=find(target.dataset.envNode);
   if(!node)return;
   dlg.close();mobilePane='design';switchCanvas('map');updateMobile();
   requestAnimationFrame(()=>{
    const box=canvasBox(node);view.scrollTo(0,0);
    pan={x:view.clientWidth/2-(box.x+box.width/2)*zoom,y:view.clientHeight/2-(box.y+box.height/2)*zoom};
    transform();nodes.querySelector('[data-id="'+CSS.escape(node.id)+'"]')?.focus({preventScroll:true});
   });
  }
 });
}
function deepMarkup(result){
 if(!result)return '<p class="envMeta">最近深度检测：尚未运行</p>';
 const state=result.status==='done'?'ok':result.status==='failed'?'fail':'pending';
 const completed=result.stages.filter(stage=>stage.status!=='pending').length;
 return '<div class="envDeepTop"><span>最近深度检测 · '+esc(new Date(result.checkedAt).toLocaleTimeString('zh-CN'))+'</span>'+
  envBadge(state,result.status==='done'?'校验通过':result.status==='failed'?'未通过校验':'检测中')+'</div>'+
  '<progress aria-label="深度检测阶段" max="4" value="'+completed+'"></progress><ol class="envStages">'+result.stages.map(stage=>
   '<li>'+envBadge(stage.status)+'<b>'+esc(stage.label)+'</b><span>'+esc(stage.summary)+'</span></li>').join('')+'</ol>'+
  (result.status==='running'?'':'<small class="envMeta">用时 '+(result.durationMs/1000).toFixed(1)+' 秒</small>');
}
function environmentCardStatus(checks){
 const install=checks.find(check=>check.id.endsWith('.install'));
 const login=checks.find(check=>check.id.endsWith('.login'));
 const keyChecks=checks.filter(check=>/\.(?:install|login|tools)$|\.permission\./.test(check.id));
 if(install?.status==='fail')return {status:'fail',label:'已启用 · 未安装'};
 if(login?.status==='fail')return {status:'warn',label:'未登录（可改用提供方配置）'};
 if(!install||keyChecks.some(check=>!check.status))return {status:'pending',label:'检测中'};
 if(keyChecks.some(check=>['warn','fail'].includes(check.status)))return {status:'warn',label:'部分可用'};
 return {status:'ok',label:'可用'};
}
function envHasRepair(check){return ['warn','fail'].includes(check.status)&&check.remedies?.length>0;}
async function showRepairBatch(scope,back){
 const title=scope.scope==='cli'?'修复 '+cliBadge(scope.cli).title:scope.scope==='preflight'?'修复运行前检查问题':'修复全部';
 openDialog(title,'<section class="envView"><p id="envBatchProgress" role="status">正在准备修复选项…</p>'+
  (scope.scope==='preflight'?'<p class="envMeta">执行期间如果工作流被编辑，后续的工作流修改会失效，独立修复继续。</p>':'')+
  '<div id="envBatchGroups" class="envBatchGroups"></div><div class="envDeepActions"><button type="button" id="envBatchBack">返回检测</button>'+
  '<button class="primary" type="button" id="envBatchApply" disabled>同意并执行</button></div></section>');
 const progress=$('#envBatchProgress'),groups=$('#envBatchGroups'),apply=$('#envBatchApply'),cancel=$('#envBatchBack');
 cancel.onclick=()=>back();
 envActions(groups);
 try{
  const batch=await cliApi('environment/batches','POST',scope);
  if(!groups.isConnected)return;
  const names={host:'主机与工作区',...Object.fromEntries(Object.entries(cliTools).map(([cli,tool])=>[cli,tool.title]))};
  const keys=new Set([...batch.steps,...batch.manuals].map(item=>item.group));
  const section=group=>{
   const steps=batch.steps.filter(item=>item.group===group),manuals=batch.manuals.filter(item=>item.group===group);
   return '<section class="envRepairLog"><h3>'+esc(names[group])+'</h3>'+
    steps.map(step=>'<div class="envBatchStep" data-env-batch-step="'+esc(step.key)+'"><label><input type="checkbox" data-env-batch-choice="'+esc(step.key)+'"'+(step.defaultSelected?' checked':'')+'> <strong>'+
     esc(step.remedy.title)+'</strong></label><p>'+esc(step.remedy.effect)+'</p><p>撤销方式 · '+esc(step.remedy.undo)+'</p>'+
     (step.remedy.cost?'<p>'+esc(step.remedy.cost)+'</p>':'')+
     (step.dependsOn?'<p>需同时选择安装；安装失败时跳过。</p>':'')+'<div data-env-batch-outcome aria-live="polite"></div></div>').join('')+
    (manuals.length?'<h4>需要你手动处理</h4>'+manuals.map(item=>'<div class="envBatchStep"><strong>'+esc(item.remedy.title==='手动处理'?item.label:item.remedy.title)+'</strong><p>'+
     esc(item.remedy.effect)+'</p>'+envCommandMarkup(item.remedy.command)+'</div>').join(''):'')+'</section>';
  };
  groups.innerHTML=Object.keys(names).filter(group=>keys.has(group)).map(section).join('')||'<p>当前没有可修复项目。</p>';
  const selected=()=>[...groups.querySelectorAll('[data-env-batch-choice]:checked')].map(input=>input.dataset.envBatchChoice);
  const paint=()=>{
   const ids=new Set(selected());
   const modelChecks=batch.steps.filter(step=>ids.has(step.key)&&step.remedy.cost).length;
   progress.textContent='已自动修复 '+batch.automatic+' 项'+
    (modelChecks?' · 已选 '+modelChecks+' 项使用模型额度的深度检测':'');
   apply.disabled=!ids.size;
  };
  groups.onchange=paint;paint();
  apply.onclick=async()=>{
   const chosen=selected();
   apply.disabled=cancel.disabled=true;
   for(const input of groups.querySelectorAll('[data-env-batch-choice]'))input.disabled=true;
   let final;
   try{
    const response=await managementFetch('/api/environment/batches/run?stream=1',{method:'POST',
     headers:{...managementHeaders(),'Content-Type':'application/json'},body:JSON.stringify({nonce:batch.nonce,selected:chosen})});
    if(!response.ok)throw Error((await response.json()).error);
    if(!response.body)throw Error('无法读取修复进度。');
    let pending='';
    for await(const chunk of response.body.pipeThrough(new TextDecoderStream())){
     pending+=chunk;let end;
     while((end=pending.indexOf('\n'))>=0){
      const event=JSON.parse(pending.slice(0,end));pending=pending.slice(end+1);
      if(event.type==='end'){final=event.result;continue;}
      const row=groups.querySelector('[data-env-batch-step="'+CSS.escape(event.key)+'"] [data-env-batch-outcome]');
      if(!row)continue;
      if(event.status==='running'){row.innerHTML=envBadge('pending','执行中');continue;}
      const outcome=event.outcome;
      row.innerHTML=envRepairBadge(outcome.status,'已完成','未成功')+' '+esc(outcome.summary)+
       (outcome.output?'<pre>'+esc(outcome.output)+'</pre>':'')+(outcome.next?'<p>'+esc(outcome.next.effect)+'</p>'+envCommandMarkup(outcome.next.command):'');
     }
    }
    if(!final)throw Error('修复进度已中断，可在修复记录中确认结果。');
    const result=Object.values(final.results);
    progress.textContent='修复结果 · '+result.filter(item=>item.status==='done').length+' 成功 · '+
     result.filter(item=>item.status==='failed').length+' 失败 · '+result.filter(item=>item.status==='skipped').length+' 跳过'+
     (final.rechecked?'':' · 重测未完成，可重新检测');
   }catch(error){progress.textContent=error.message;}
   finally{cancel.disabled=false;cancel.onclick=()=>back(final);}
  };
 }catch(error){progress.textContent=error.message;}
}

async function editUsagePricing(){
 openDialog('用量单价','<p>单位为 USD／百万 token。规则按提供方与模型、仅提供方、仅模型、CLI 默认的顺序匹配。</p>'+
  '<form id="usagePricing"><div data-rules></div><footer><button type="button" data-rule-add>添加规则</button>'+
  '<button type="submit">保存单价</button><button type="button" data-rule-back>返回维护</button></footer><p role="status"></p></form>');
 const form=$('#usagePricing'),list=form.querySelector('[data-rules]'),note=form.querySelector('[role=status]');
 const keys={uncached:'未缓存输入',cache_read:'缓存读取',cache_write:'缓存创建',output:'输出'};
 function add(rule={}){
  const row=document.createElement('fieldset');
  row.innerHTML='<label>CLI<select name="cli">'+planOptions(Object.fromEntries(cliDescriptors().map(entry=>[entry.id,entry.label])),rule.cli??'codex')+'</select></label>'+
   '<label>提供方<select name="provider">'+planOptions({'':'任意提供方',...Object.fromEntries(providerProfiles.map(item=>[item.id,item.name]))},rule.provider??'')+'</select></label>'+
   '<label>模型<input name="model" value="'+esc(rule.model??'')+'" placeholder="任意模型"></label>'+
   Object.entries(keys).map(([key,label])=>'<label>'+label+'<input type="number" step="any" min="0" required name="'+key+'" value="'+esc(rule.rates?.[key]??'')+'"></label>').join('')+
   '<button type="button">移除</button>';
  row.querySelector('button').onclick=()=>row.remove();
  list.append(row);
 }
 form.querySelector('[data-rule-back]').onclick=()=>openEnvironment();
 form.querySelector('[data-rule-add]').onclick=()=>add();
 form.onsubmit=async event=>{
  event.preventDefault();
  const rules=[...list.querySelectorAll('fieldset')].map(row=>{
   const read=key=>row.querySelector('[name="'+key+'"]').value;
   return {cli:read('cli'),provider:read('provider')||undefined,model:read('model').trim()||undefined,
    rates:Object.fromEntries(Object.keys(keys).map(key=>[key,Number(read(key))]))};
  });
  try{await cliApi('settings/pricing','PUT',{rules});note.textContent='已保存单价';}
  catch(error){note.textContent=error.message;}
 };
 try{const rules=await cliApi('settings/pricing');if(form.isConnected)rules.forEach(add);}
 catch(error){note.textContent=error.message;}
}

function openEnvironment({fresh=false,notice,focusCheck}={}){
 const identities=Object.entries(cliTools).map(([id,tool])=>
  '<section class="envCard" data-env-group="'+id+'"><div class="envCardHead">'+roleBadge(cliBadge(id))+
  '<div class="envIdentity"><h3>'+esc(tool.title)+'</h3><small data-env-version>'+esc(tool.command)+'</small><code data-env-path></code></div>'+
  '<div data-env-state>'+envBadge('pending')+'</div><button type="button" data-env-batch-cli="'+id+'" disabled>修复此 CLI</button><button type="button" data-env-disable="'+id+'">停用</button></div><div data-env-items></div>'+
  '<footer class="envDeep"><div data-env-deep></div><div class="envDeepActions">'+
  '<a data-env-doc class="fileLink" href="'+esc(tool.docs)+'" target="_blank" rel="noreferrer" hidden>安装说明</a>'+
  '<button type="button" data-env-probe="'+id+'" disabled>深度检测</button><span>使用模型额度，可能需要补交</span></div></footer></section>').join('');
 openDialog('环境检测','<section id="environment" class="envView"><div class="envIntro"><div><p>查看本机 CLI、Git 工作区与提供方配置。</p>'+
  '<small id="envTime" role="status">正在读取检测项…</small></div><button type="button" id="envRefresh">重新检测</button><button type="button" id="envHistoryOpen">修复记录</button><button type="button" id="envRepairAll" disabled>修复全部</button><button type="button" id="envShowAll" aria-pressed="false">显示全部</button></div>'+
  '<div id="envAuto"></div>'+envRepairNotice(notice)+'<div id="envOverview" class="envOverview" role="status"></div><nav class="envJumpList" aria-label="跳到 CLI 检测卡片"></nav>'+identities+
  '<section class="envCard" data-env-group="host"><h3>主机与工作区</h3><div data-env-items></div>'+
  '<details data-worktree-maintenance><summary>存储维护</summary><div data-storage-usage></div><div data-worktree-usage role="status"></div></details></section>'+
  '<section class="envCard" data-env-group="provider"><h3>提供方</h3><div data-env-items></div></section>'+
  '<details id="envDisabled" class="envDisabled" hidden><summary></summary><div></div></details></section>');
 const root=$('#environment'),back=result=>openEnvironment({fresh:false,notice:result,focusCheck}),current=()=>root.isConnected&&dlg.open, checklist=new Map(), groups=Object.keys(cliTools);
 const shortcuts=root.querySelector('.envJumpList'),disabledGroup=root.querySelector('#envDisabled');
 const maintenance=root.querySelector('[data-worktree-maintenance]');
 const usage=maintenance.querySelector('[data-worktree-usage]');
 const storage=maintenance.querySelector('[data-storage-usage]');
 const mib=bytes=>(bytes/1048576).toLocaleString('zh-CN',{maximumFractionDigits:2})+' MiB';
 async function loadStorage(){
  try{
   const data=await cliApi('environment/storage');
   if(!current())return;
   const labels={database:'SQLite（含事件）',events:'事件、提示词与运行日志（逻辑大小）',worktrees:'隔离工作树',blobs:'文件产物'};
   storage.innerHTML='<dl>'+Object.entries(labels).map(([key,label])=>'<dt>'+label+'</dt><dd>'+mib(data[key])+'</dd>').join('')+'</dl>'+
    '<form class="settingsDetails">'+Object.entries({worktreeDays:'工作树保留天数',runDays:'运行保留天数',maxRuns:'已结束运行保留条数',eventMiB:'事件与日志上限（MiB）'}).map(([key,label])=>
     '<label>'+label+'<input name="'+key+'" type="number" min="0" required value="'+esc(data.retention[key])+'"></label>').join('')+
    '<div class="flex"><button type="submit">保存保留策略</button><button type="button" data-storage-gc>按策略清理</button>'+
    '<button type="button" data-storage-pricing>设置单价</button><button type="button" data-storage-usage-summary>工作区用量</button></div>'+
    '<p role="status"></p></form>';
   const form=storage.querySelector('form'),note=form.querySelector('[role=status]');
   form.onsubmit=async event=>{
    event.preventDefault();
    const input=Object.fromEntries([...new FormData(form)].map(([key,value])=>[key,Number(value)]));
    try{await cliApi('settings/retention','PUT',input);note.textContent='已保存保留策略';}
    catch(error){note.textContent=error.message;}
   };
   form.querySelector('[data-storage-gc]').onclick=async event=>{
    if(!confirm('按当前策略清理已结束运行和过期产物？'))return;
    const button=event.currentTarget;button.disabled=true;
    try{
     const result=await cliApi('environment/gc','POST',{});await Promise.all([loadStorage(),loadWorktrees()]);
     storage.querySelector('[role=status]').textContent='已清理 '+result.removedRuns.length+' 个运行。';
    }catch(error){note.textContent=error.message;}
    finally{button.disabled=false;}
   };
   form.querySelector('[data-storage-pricing]').onclick=()=>editUsagePricing();
   form.querySelector('[data-storage-usage-summary]').onclick=async()=>{
    try{const stats=await cliApi('usage');if(current()){openDialog('工作区用量','');dlg.append(usageCard(stats));}}
    catch(error){note.textContent=error.message;}
   };
  }catch(error){if(current())storage.textContent=error.message;}
 }
 async function loadWorktrees(){
  usage.textContent='正在读取隔离工作区…';
  try{
   const data=await cliApi('environment/worktrees');
   if(!current())return;
   usage.replaceChildren();
   const summary=document.createElement('p');
   summary.textContent=data.count+' 个隔离工作区 · '+mib(data.bytes)+(data.partial?'（部分目录无法统计）':'')+' · 保留 '+data.retentionDays+' 天';
   usage.append(summary);
   for(const tree of data.trees){
    const details=document.createElement('p'), label=document.createElement('span');
    label.textContent=tree.path+' · '+mib(tree.bytes)+(tree.retained?' · 保留期内':tree.persistent?' · 持久会话':'');
    details.append(label);
    if(tree.reclaimable){
     const button=document.createElement('button');button.type='button';button.textContent='回收';
     button.onclick=async()=>{
      if(!confirm('回收后将无法接管使用此目录的会话。确认回收此隔离工作区？'))return;
      button.disabled=true;
      try{await cliApi('environment/worktrees','POST',{path:tree.path,confirmed:true});await loadWorktrees();}
      catch(error){button.disabled=false;summary.textContent=error.message;}
     };
     details.append(button);
    }
    usage.append(details);
   }
  }catch(error){if(current())usage.textContent=error.message;}
 }
 maintenance.ontoggle=()=>{if(maintenance.open){void loadStorage();void loadWorktrees();}};
 let enabled=new Set(enabledCliIds());
 function paintEnabled(){
  const disabled=groups.filter(cli=>!enabled.has(cli));
  disabledGroup.hidden=!disabled.length;
  disabledGroup.querySelector('summary').textContent='已停用的 CLI（'+disabled.length+'）';
  disabledGroup.querySelector('div').innerHTML=disabled.map(cli=>'<div class="envDisabledCard"><span>'+esc(cliTools[cli].title)+' · 已停用</span>'+
   '<button type="button" data-env-enable="'+cli+'">启用</button></div>').join('');
  for(const cli of groups){
   card(cli).hidden=!enabled.has(cli);
   shortcuts.querySelector('[data-env-jump="'+cli+'"]').hidden=!enabled.has(cli);
  }
 }
 async function toggleCli(cli,enabledState){
  try{
   const result=await cliApi('settings/clis','PUT',{cli,enabled:enabledState});
   enabled=new Set(result.enabledClis);paintEnabled();
   await inspectCliHost();
   await scan(false);
  }catch(error){root.querySelector('#envTime').textContent=error.message;}
 }
 root.addEventListener('click',event=>{
  const button=event.target.closest('[data-env-enable],[data-env-disable]');
  if(!button||scanning)return;
  button.disabled=true;void toggleCli(button.dataset.envEnable??button.dataset.envDisable,Boolean(button.dataset.envEnable))
   .finally(()=>{button.disabled=false;});
 });
 disabledGroup.ontoggle=()=>{
  const button=root.querySelector('#envShowAll');
  button.setAttribute('aria-pressed',String(disabledGroup.open));
  button.textContent=disabledGroup.open?'仅显示已启用':'显示全部';
 };
 root.querySelector('#envShowAll').onclick=()=>{disabledGroup.open=!disabledGroup.open;if(disabledGroup.open)disabledGroup.scrollIntoView({block:'nearest'});};
 for(const group of groups){
  const button=document.createElement('button');
  button.type='button';button.dataset.envJump=group;
  button.onclick=()=>card(group).scrollIntoView({block:'start',behavior:'instant'});
  shortcuts.append(button);
 }
 const card=group=>root.querySelector('[data-env-group="'+group+'"]');
 let scanning=false,deep={};
 const groupOf=id=>id.split('.')[0];
 const items=group=>[...checklist.values()].filter(check=>groupOf(check.id)===group&&!check.id.endsWith('.deep'));
 function paintSummary(){
  const counts={ok:0,warn:0,fail:0};let pending=0;
  for(const group of groups){
   if(!enabled.has(group))continue;
   const data=items(group), install=checklist.get(group+'.install');
   const {status,label}=environmentCardStatus(data), missing=install?.status==='fail';
   const entry=card(group),badge=envBadge(status,label);
   const repair=entry.querySelector('[data-env-batch-cli]');
   repair.disabled=!data.some(envHasRepair);
   repair.textContent=repair.disabled&&install?.status?'无需修复':'修复此 CLI';
   entry.querySelector('[data-env-state]').innerHTML=badge;
   shortcuts.querySelector('[data-env-jump="'+group+'"]').innerHTML=esc(cliBadge(group).title)+badge;
   entry.querySelector('[data-env-version]').textContent=checklist.get(group+'.version')?.summary??cliBadge(group).command??group;
   const path=entry.querySelector('[data-env-path]');
   path.title=path.textContent=install?.detail??'';
   entry.querySelector('[data-env-doc]').hidden=!missing;
   entry.querySelector('[data-env-probe]').disabled=!checklist.get(group+'.deep')?.remedy||deep[group]?.status==='running';
   if(status==='pending')pending++;else counts[status]++;
  }
  root.querySelector('#envRepairAll').disabled=![...groups.filter(cli=>enabled.has(cli)),'host'].some(group=>
   items(group).some(envHasRepair));
  const metric=(group,label)=>{
   const data=items(group);
   if(!data.length)return envBadge(scanning?'pending':'skip',label+(scanning?'检测中':'无配置'));
   const status=data.some(item=>item.status==='fail')?'fail':data.some(item=>item.status==='warn')?'warn':data.some(item=>!item.status)?'pending':'ok';
   return envBadge(status,label+' · '+environmentStates[status][1]);
  };
  root.querySelector('#envOverview').innerHTML=envBadge('ok',counts.ok+' 个可用')+envBadge('warn',counts.warn+' 个部分可用')+
   envBadge('fail',counts.fail+' 个不可用')+(pending?envBadge('pending',pending+' 个检测中'):'')+metric('host','主机')+metric('provider','提供方');
 }
 function paintDeep(){
  for(const id of groups)card(id).querySelector('[data-env-deep]').innerHTML=deepMarkup(deep[id]);
  paintSummary();
 }
 function paintChecks(){
  for(const group of [...groups,'host','provider']){
   const list=card(group).querySelector('[data-env-items]');
   list.innerHTML=items(group).map(check=>'<div data-check-id="'+esc(check.id)+'">'+envCheck(check)+'</div>').join('')||
    (group==='provider'?'<p class="envMeta">尚未配置自定义提供方，CLI 使用本机登录。</p>':'');
  }
 }
 function eventReceived(event){
  if(!current())return;
  if(event.type==='begin'){
   checklist.clear();for(const check of event.checks)checklist.set(check.id,check);
   paintChecks();
  }else if(event.type==='remedies'){
   enabled=new Set(event.enabledClis);paintEnabled();
   checklist.clear();for(const check of event.checks)checklist.set(check.id,check);
   paintChecks();
   root.querySelector('#envAuto').innerHTML=envRepairSummary(event.repairs);
   if(focusCheck){
    const item=root.querySelector('[data-check-id="'+CSS.escape(focusCheck)+'"]');
    if(item){item.querySelector('details').open=true;item.scrollIntoView({block:'center'});}
   }
  }else if(event.type==='check'){
   const check=event.check;checklist.set(check.id,check);
   const item=root.querySelector('[data-check-id="'+CSS.escape(check.id)+'"]');
   if(item)item.innerHTML=envCheck(check);
  }else if(event.type==='end'){
   root.querySelector('#envTime').textContent='上次检测 '+new Date(event.checkedAt).toLocaleTimeString('zh-CN');
  }else if(event.type==='deep'){
   deep=event.results;paintDeep();
  }
  paintSummary();
 }
 async function scan(force){
  if(scanning)return;
  scanning=true;
  const button=root.querySelector('#envRefresh'),time=root.querySelector('#envTime');
  button.disabled=true;time.textContent='正在检测本机环境…';paintSummary();
  try{
   const response=await managementFetch('/api/environment?stream=1'+(force?'&refresh=1':''),{
    credentials:'same-origin',headers:managementHeaders(),cache:'no-store',signal:AbortSignal.timeout(15000)});
   if(!response.ok||!response.body)throw Error('无法读取本机检测结果，请检查 Knotu 服务。');
   let pending='';
   for await(const chunk of response.body.pipeThrough(new TextDecoderStream())){
    pending+=chunk;
    let end;
    while((end=pending.indexOf('\n'))>=0){eventReceived(JSON.parse(pending.slice(0,end)));pending=pending.slice(end+1);}
   }
   if(current())void inspectCliHost().catch(()=>{});
  }catch(error){if(current())time.textContent=error.message;}
  finally{scanning=false;button.disabled=false;paintSummary()}
 }
 let pollTimer;
 async function watchDeep(){
  clearTimeout(pollTimer);
  if(!current())return;
  try{deep=await cliApi('environment/deep');if(!current())return;paintDeep();}
  catch(error){if(current())root.querySelector('#envTime').textContent=error.message;return;}
  if(Object.values(deep).some(item=>item.status==='running'))pollTimer=setTimeout(watchDeep,650);
 }
 for(const button of root.querySelectorAll('[data-env-probe]'))button.onclick=()=>{
  const check=checklist.get(button.dataset.envProbe+'.deep');
  if(check?.remedy)askEnvironmentRepair(check,check.remedy,back);
 };
 envActions(root,{checks:()=>checklist.values(),back,recheck:()=>scan(true)});
 for(const button of root.querySelectorAll('[data-env-batch-cli]'))button.onclick=()=>showRepairBatch({scope:'cli',cli:button.dataset.envBatchCli},()=>back());
 root.querySelector('#envRepairAll').onclick=()=>showRepairBatch({scope:'all'},()=>back());
 root.querySelector('#envHistoryOpen').onclick=()=>showEnvironmentHistory(back);
 root.querySelector('#envRefresh').onclick=()=>scan(true);
 paintEnabled();paintDeep();void scan(fresh);void watchDeep();
}

let preflightBusy=false;
function showPreflight(result,notice){
 const failures=result.issues.filter(item=>item.status==='fail').length,warnings=result.issues.filter(item=>item.status==='warn').length;

 openDialog('运行前检查','<section id="preflightChecks" class="envView"><div class="envOverview">'+
  (failures?envBadge('fail',failures+' 项阻止运行'):envBadge('ok','可以运行'))+
  (warnings?envBadge('warn',warnings+' 项需要注意'):'')+'</div>'+envRepairSummary(result.repairs)+envRepairNotice(notice)+
  (result.blocked?'<div class="envDeepActions"><button type="button" id="envPreflightRepair">查看修复选项</button></div>':'')+
  (result.issues.length?result.issues.map(item=>envCheck(item,true)).join(''):'<p>所需 CLI、工作区及提供方均未发现阻止运行的问题。</p>')+'</section>');
 const root=$('#preflightChecks');
 const fetchLatest=async(force,notice)=>{
  if(notice?.versionId&&notice.versionId!==webState.workflow?.versionId&&graph.uid===result.workflowId){
   const saved=await cliApi('workflows/'+result.workflowId);
   webState.workflow=saved;
    if(!canvasDraft){rememberDesign();graph=saved.graph;shell();draw();}
  }
  return cliApi('workflows/'+result.workflowId+'/preflight'+(force?'?refresh=1':''),'POST');
 };
 const checkAgain=async(force,notice)=>showPreflight(await fetchLatest(force,notice),notice);
 const back=notice=>checkAgain(false,notice);
 const runCheck=async()=>{
  const button=root.querySelector('#envPreflightRepair');
  if(button)button.disabled=true;
  try{await checkAgain(true);}
  catch(error){if(button)button.disabled=false;report(error.message);}
 };
 envActions(root,{checks:()=>result.issues,back,recheck:runCheck});
 if(result.blocked)root.querySelector('#envPreflightRepair').onclick=()=>
  showRepairBatch({scope:'preflight',workflowId:result.workflowId,versionId:result.versionId},async finished=>{
   if(finished?.versionId&&graph.uid===result.workflowId&&finished.versionId!==webState.workflow?.versionId){
    const saved=await cliApi('workflows/'+result.workflowId);
    rememberDesign();graph=saved.graph;webState.workflow=saved;shell();draw();
   }
   await back();
  });
}
async function preflight({show=true,committed=false}={}){
 if(!canvasDraft||!committed)await flushWorkflow();
 const result=await cliApi('workflows/'+graph.uid+'/preflight','POST');
 if(show||result.blocked)showPreflight(result);
 return result;
}
async function openPreflight(){
 if(preflightBusy)return;
 preflightBusy=true;
 try{await preflight();}
 catch(error){report(error.message);}
 finally{preflightBusy=false;}
}
