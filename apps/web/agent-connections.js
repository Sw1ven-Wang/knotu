const environmentStates={
 ok:['✓','通过'],warn:['▲','注意'],fail:['×','不可用'],skip:['–','未检查'],na:['–','不适用'],pending:['…','检测中']
};
const envBadge=(status,label)=>'<span class="envBadge" data-state="'+status+'"><b aria-hidden="true">'+
 environmentStates[status][0]+'</b> '+esc(label??environmentStates[status][1])+'</span>';
function envCheck(check,locate=false){
 const state=check.status??'pending',summary=check.summary??'正在检查…';
 return '<details class="envCheck" '+(['warn','fail'].includes(state)?'open':'')+'><summary>'+
  envBadge(state)+'<strong>'+esc(check.label)+'</strong><span>'+esc(summary)+'</span></summary>'+
  (check.fix?'<p>'+esc(check.fix.text)+'</p>':'')+
  (check.fix?.command?'<div class="envCommand"><code>'+esc(check.fix.command)+'</code><button type="button" data-env-copy="'+esc(check.fix.command)+'">复制命令</button></div>':'')+
  (check.detail?'<details class="envEvidence"><summary>检测依据 · '+check.durationMs+' ms</summary><pre>'+esc(check.detail)+'</pre></details>':'')+
  (locate&&check.nodeId?'<button type="button" data-env-node="'+esc(check.nodeId)+'">定位节点</button>':'')+'</details>';
}
function envActions(root){
 root.addEventListener('click',async event=>{
  const copy=event.target.closest('[data-env-copy]');
  if(copy){
   try{await navigator.clipboard.writeText(copy.dataset.envCopy);copy.textContent='已复制'}
   catch{copy.textContent='复制不可用，请选中文本'}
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
 if(install?.status==='fail')return {status:'fail',label:'未安装'};
 if(login?.status==='fail')return {status:'warn',label:'未登录（可改用提供方配置）'};
 if(!install||keyChecks.some(check=>!check.status))return {status:'pending',label:'检测中'};
 if(keyChecks.some(check=>['warn','fail'].includes(check.status)))return {status:'warn',label:'部分可用'};
 return {status:'ok',label:'可用'};
}
function openEnvironment(){
 const identities=Object.entries(cliTools).map(([id,tool])=>
  '<section class="envCard" data-env-group="'+id+'"><div class="envCardHead">'+roleBadge(cliBadge(id))+
  '<div class="envIdentity"><h3>'+esc(tool.title)+'</h3><small data-env-version>'+esc(tool.command)+'</small><code data-env-path></code></div>'+
  '<div data-env-state>'+envBadge('pending')+'</div></div><div data-env-items></div>'+
  '<footer class="envDeep"><div data-env-deep></div><div class="envDeepActions">'+
  '<a data-env-doc class="fileLink" href="'+esc(tool.docs)+'" target="_blank" rel="noreferrer" hidden>安装说明</a>'+
  '<button type="button" data-env-probe="'+id+'" disabled>深度检测</button><span>会消耗一次模型调用</span></div></footer></section>').join('');
 openDialog('环境检测','<section id="environment" class="envView"><div class="envIntro"><div><p>查看本机 CLI、Git 工作区与提供方配置。</p>'+
  '<small id="envTime" role="status">正在读取检测项…</small></div><button type="button" id="envRefresh">重新检测</button></div>'+
  '<div id="envOverview" class="envOverview" role="status"></div><nav class="envJumpList" aria-label="跳到 CLI 检测卡片"></nav>'+identities+
  '<section class="envCard" data-env-group="host"><h3>主机与工作区</h3><div data-env-items></div></section>'+
  '<section class="envCard" data-env-group="provider"><h3>提供方</h3><div data-env-items></div></section></section>');
 const root=$('#environment'),current=()=>root.isConnected&&dlg.open, checklist=new Map(), groups=Object.keys(cliTools);
 const shortcuts=root.querySelector('.envJumpList');
 for(const group of groups){
  const button=document.createElement('button');
  button.type='button';button.dataset.envJump=group;
  button.onclick=()=>card(group).scrollIntoView({block:'start',behavior:'instant'});
  shortcuts.append(button);
 }
 const card=group=>root.querySelector('[data-env-group="'+group+'"]');
 let scanning=false,deep={};
 const groupOf=id=>id.split('.')[0];
 const items=group=>[...checklist.values()].filter(check=>groupOf(check.id)===group);
 function paintSummary(){
  const counts={ok:0,warn:0,fail:0};let pending=0;
  for(const group of groups){
   const data=items(group), install=checklist.get(group+'.install');
   const {status,label}=environmentCardStatus(data), missing=install?.status==='fail';
   const entry=card(group),badge=envBadge(status,label);
   entry.querySelector('[data-env-state]').innerHTML=badge;
   shortcuts.querySelector('[data-env-jump="'+group+'"]').innerHTML=esc(cliTools[group].title)+badge;
   entry.querySelector('[data-env-version]').textContent=checklist.get(group+'.version')?.summary??cliTools[group].command;
   const path=entry.querySelector('[data-env-path]');
   path.title=path.textContent=install?.detail??'';
   entry.querySelector('[data-env-doc]').hidden=!missing;
   entry.querySelector('[data-env-probe]').disabled=install?.status!=='ok'||deep[group]?.status==='running';
   if(status==='pending')pending++;else counts[status]++;
  }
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
 function eventReceived(event){
  if(!current())return;
  if(event.type==='begin'){
   checklist.clear();for(const check of event.checks)checklist.set(check.id,check);
   for(const group of [...groups,'host','provider']){
    const list=card(group).querySelector('[data-env-items]');
    list.innerHTML=items(group).map(check=>'<div data-check-id="'+esc(check.id)+'">'+envCheck(check)+'</div>').join('')||
      (group==='provider'?'<p class="envMeta">尚未配置自定义提供方，CLI 使用本机登录。</p>':'');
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
   const response=await fetch('/api/environment?stream=1'+(force?'&refresh=1':''),{
    headers:{Authorization:'Bearer '+serverToken},cache:'no-store',signal:AbortSignal.timeout(15000)});
   if(!response.ok||!response.body)throw Error('无法读取本机检测结果，请检查 Weave 服务。');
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
 for(const button of root.querySelectorAll('[data-env-probe]'))button.onclick=async()=>{
  if(!confirm('深度检测会消耗一次模型调用。现在检查 '+cliTools[button.dataset.envProbe].title+'？'))return;
  button.disabled=true;
  try{const result=await cliApi('environment/deep/'+button.dataset.envProbe,'POST');deep[result.cli]=result;paintDeep();void watchDeep();}
  catch(error){root.querySelector('#envTime').textContent=error.message;paintDeep();}
 };
 envActions(root);
 root.querySelector('#envRefresh').onclick=()=>scan(true);
 paintDeep();void scan(false);void watchDeep();
}

let preflightBusy=false;
function showPreflight(result){
 const failures=result.issues.filter(item=>item.status==='fail').length,warnings=result.issues.filter(item=>item.status==='warn').length;
 openDialog('运行前检查','<section id="preflightChecks" class="envView"><div class="envOverview">'+
  (failures?envBadge('fail',failures+' 项阻止运行'):envBadge('ok','可以运行'))+
  (warnings?envBadge('warn',warnings+' 项需要注意'):'')+'</div>'+
  (result.issues.length?result.issues.map(item=>envCheck(item,true)).join(''):'<p>所需 CLI、工作区及提供方均未发现阻止运行的问题。</p>')+'</section>');
 envActions($('#preflightChecks'));
}
async function preflight({show=true}={}){
 await flushWorkflow();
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
