const cliChoices=Object.fromEntries(Object.entries(cliTools).map(([id,t])=>[id,t.title+(id==='antigravity'?'（反重力）':'')]));
const pairStorage='relay.cliPair.v1';
let cliPair=null,cliHost=null;
function pairing(port,secret){
  const number=Number(port);
  if(!Number.isInteger(number)||number<1||number>65535||!/^[-_A-Za-z0-9]{32,96}$/.test(secret||''))throw Error('请填写本机连接页显示的端口和配对码。');
  return {port:number,secret};
}
function loadCliPair(){
  const hash=new URLSearchParams(location.hash.slice(1));
  if(hash.has('relay-key')){
    history.replaceState(null,'',location.pathname+location.search);
    try{const p=pairing(hash.get('relay-port'),hash.get('relay-key'));sessionStorage.setItem(pairStorage,JSON.stringify(p))}catch{}
  }
  try{const p=JSON.parse(sessionStorage.getItem(pairStorage));cliPair=pairing(p.port,p.secret)}catch{}
}
loadCliPair();
async function cliApi(path,method='GET',body=null,pair=cliPair){
  if(!pair)throw Error('请先连接本机工作区。');
  let response;
  try{
    response=await fetch('http://127.0.0.1:'+pair.port+'/api/'+path,{
      method,credentials:'omit',referrerPolicy:'no-referrer',cache:'no-store',signal:AbortSignal.timeout(10000),
      headers:{Authorization:'Bearer '+pair.secret,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined
    });
  }catch{const error=Error('无法连接本机。请确认连接器正在运行，并允许浏览器访问本地网络。');error.connectionLost=true;throw error}
  const data=await response.json().catch(()=>null);
  if(!response.ok||data===null){
    const error=Error(data?.error||'本机连接器返回了无效响应，请核对端口和版本。');
    error.connectionLost=response.status===401||response.status===403;throw error;
  }
  return data;
}
function cliToolStatus(host,id){return !host?'待检测':host.tools[id]?'已安装':'未检测到'}
function cliConnectionCard(){
  const pending=graph.nodes.filter(n=>n.type==='cli'&&!cliTools[n.cli]).length;
  return '<button class="workspaceLink '+(cliHost?'connected':'')+'" onclick="cliSettings()" '+(running?'disabled':'')+'>'+I['folder-open']+'<span><b>'+esc(cliHost?cliHost.workspace.split(/[\\/]/).filter(Boolean).at(-1)||cliHost.workspace:'连接本机工作区')+'</b><small>'+esc(cliHost?cliHost.workspace:pending?'有 '+pending+' 个步骤待选择 CLI':'选择保存项目的电脑目录')+'</small></span>'+I['chevron-right']+'</button>';
}
function paintCliConnection(){
  window.dispatchEvent(new Event('relay:cli-status'));
  if(graph.engine!=='cli')return;
  const link=document.querySelector('.workspaceLink');
  if(link)link.outerHTML=cliConnectionCard();
  const badge=$('.engineLabel');
  if(badge){badge.classList.toggle('offline',!cliHost);badge.innerHTML='<i></i>'+esc(engineName())}
  if(typeof updatePlannerEngine==='function')updatePlannerEngine();
}
function editCliStep(n){
  const body='<div class="cliToolSelect"><span id="cliMark">'+roleBadge(cliBadge(n.cli))+'</span>'+select('cli','执行工具',{'':'选择 CLI',...cliChoices},n.cli)+'</div>'+
    field('name','步骤名称',n.name)+'<label>本步任务<textarea name="task" maxlength="24000" required>'+esc(n.prompt)+'</textarea></label>'+
    '<details class="settingsDetails" id="cliInputs"><summary>输入来源 · '+(n.inputs||[]).length+' 项</summary>'+inputPickerMarkup+'</details>'+outputFieldsMarkup+
    '<details class="settingsDetails"><summary>执行与交接</summary>'+select('delivery','输出方式',{single:'单次交付',stream:'逐项交付 · 每项完成即传给下游'},n.delivery||'single')+'</details>'+nextStepOptions(n)+'<p class="checkMessage" id="cliEditIssue" role="alert"></p>';
  form('编辑 CLI 步骤',body,values=>apply(values),()=>{graph.nodes=graph.nodes.filter(p=>p!==n);graph.edges=graph.edges.filter(e=>e.to!==n.id&&e.from!==n.id)});
  const inputs=mountInputPicker(n),outputs=mountOutputFields(n),controls=dlg.querySelector('form').elements;
  controls.cli.onchange=()=>{
    $('#cliMark').innerHTML=roleBadge(cliBadge(controls.cli.value));
    if(!controls.name.value||controls.name.value===cliTools[n.cli]?.title)controls.name.value=cliTools[controls.cli.value]?.title||n.name;
  };
  function apply(v){
    if(!cliTools[v.cli]||!v.name.trim()||!v.task.trim()){$('#cliEditIssue').textContent='请选择 CLI，并填写步骤名称和本步任务。';return false}
    const declared=inputs();if(!declared){$('#cliInputs').open=true;return false}
    const fields=outputs();if(!fields)return false;
    return applyNodeChanges(n,{cli:v.cli,name:v.name.trim(),prompt:v.task.trim(),delivery:v.delivery,inputs:declared,fields});
  }
  if($('#connectStep'))$('#connectStep').onclick=()=>{const v=Object.fromEntries(new FormData(dlg.querySelector('form')));if(apply(v)){save();connectNodes(n,find(v.connectTo))}};
}
function cliStepLibrary(edgeId,preferred){
  const edges=edgeId?graph.edges.filter(e=>e.id===edgeId||insertionEdges().includes(e)):insertionEdges();
  const initial=edges.find(e=>e.id===edgeId)||defaultInsertion(edges);
  const locations=Object.fromEntries(edges.map(e=>[e.id,find(e.from).name+' → '+find(e.to).name]));
  const picks=Object.entries(cliTools).map(([k,t])=>pickButton(k,{...cliBadge(k),action:t.command})).join('');
  const controls=['branch','join','loop','end'].map(k=>pickButton(k,controlRoles[k])).join('');
  openDialog('添加步骤','<h3>执行工具</h3><div class="pickGrid cliPicks">'+picks+'</div><details class="settingsDetails"><summary>流程控制</summary><div class="pickGrid">'+controls+'</div></details>'+
    select('insertion','放置位置',{...locations,'detached':'单独放置到画布'},initial?.id||'detached')+'<footer><span class="grow"></span><button class="dark" id="insertStep">添加到流程</button></footer>');
  let chosen=cliTools[preferred]?preferred:'codex';
  const menu=dlg.querySelector('[name=insertion]');
  function paint(){for(const b of dlg.querySelectorAll('[data-pick]')){b.classList.toggle('selected',b.dataset.pick===chosen);b.setAttribute('aria-pressed',String(b.dataset.pick===chosen))}}
  for(const b of dlg.querySelectorAll('[data-pick]'))b.onclick=()=>{chosen=b.dataset.pick;if(['end','loop'].includes(chosen))menu.value='detached';paint()};
  paint();
  $('#insertStep').onclick=()=>{
    const n=cliTools[chosen]?cliStep(chosen):control(chosen);
    if(menu.value==='detached')placeSingle(n);
    else if(['end','loop'].includes(chosen)){menu.value='detached';return}
    else if(!insertSteps(graph.edges.find(e=>e.id===menu.value),n))return;
    editNode(n);
  };
}
let cliInspection=0;
async function inspectCliHost(candidate=cliPair){
  const request=++cliInspection;
  const same=cliPair&&candidate?.port===cliPair.port&&candidate.secret===cliPair.secret;
  try{
    const found=await cliApi('status','GET',null,candidate);
    if(request!==cliInspection)return null;
    if(typeof found.workspace!=='string'||!found.workspace||!found.tools||typeof found.tools!=='object')throw Error('请核对本机连接器的端口和版本。');
    if(!same&&cliPair&&(running||plannerFlight))throw Error('当前工作区正在执行任务，请在任务结束后切换配对。');
    if(!same){cliPair=candidate;sessionStorage.setItem(pairStorage,JSON.stringify(candidate))}
    cliHost=found;paintCliConnection();return found;
  }catch(error){
    if(request!==cliInspection)return null;
    if(same){cliHost=null;paintCliConnection()}
    throw error;
  }
}
function cliPairingMarkup(expanded=false){
  const current=cliPair?.port||48373;
  const upgrade=cliHost&&!cliHost.plannerVersion;
  const guide=upgrade?'下载新版连接器，在同一项目目录重新启动并配对。':'在项目电脑上用 Python 3.9 或更新版本启动连接器。';
  const file=location.protocol==='file:',origin=file?'http://127.0.0.1:8765':location.origin;
  const command='python relay_cli.py --workspace "."'+(origin==='https://relay-flow-sw.majorarena3.chatgpt.site'?'':' --site '+esc(origin));
  const local=file?'<p>在解压目录启动网页服务，然后在另一个终端启动连接器。</p><pre class="cliCommand">python -m http.server 8765 --bind 127.0.0.1</pre>':'';
  const manual=file?'':'<details class="manualPair"><summary>输入配对码</summary>'+field('port','本机端口',current,'number')+'<label>配对码<input name="pairCode" type="password" autocomplete="off"></label><button type="button" id="pairNow">连接工作区</button></details>';
  return '<details class="settingsDetails" id="pairPanel" '+(expanded?'open':'')+'><summary>连接本机工作区</summary><p>'+guide+'</p><a class="fileLink" href="relay_cli.py" download="relay_cli.py">下载本机连接器</a>'+local+'<pre class="cliCommand">'+command+'</pre>'+
    '<a class="fileLink" id="pairPage" href="http://127.0.0.1:'+current+'/" target="_blank" rel="noreferrer">打开本机配对页</a>'+manual+'</details>';
}
function bindCliPairing(root,connect,showError){
  const port=root.querySelector('[name=port]'),code=root.querySelector('[name=pairCode]');
  if(!port)return;
  port.oninput=()=>{const n=Number(port.value);if(Number.isInteger(n)&&n>0&&n<=65535)root.querySelector('#pairPage').href='http://127.0.0.1:'+n+'/'};
  root.querySelector('#pairNow').onclick=()=>{
    try{connect(pairing(port.value,code.value.trim()))}catch(error){showError(error.message)}
  };
}
function cliSettings(note=''){
  if(running)return;
  const status='<div class="workspaceStatus"><div><b id="workspaceName">本机工作区</b><button type="button" id="refreshCli">重新检测</button></div><code id="workspacePath"></code><ul>'+Object.entries(cliTools).map(([id,t])=>'<li>'+roleBadge(cliBadge(id))+'<span>'+t.title+'</span><small data-availability="'+id+'"></small></li>').join('')+'</ul></div>';
  const pair=cliPairingMarkup(!cliHost||!cliHost.plannerVersion);
  form('本机工作区',status+pair+'<p id="cliStatusMessage" class="checkMessage" role="status">'+esc(note)+'</p><details class="settingsDetails"><summary>工作流运行选项</summary>'+
    select('dispatch','步骤执行方式',{pipeline:'允许不同步骤并行执行',serial:'一次执行一个步骤'},graph.dispatch||'pipeline')+field('limit','每次最多执行步数（0 为不限）',graph.limit,'number')+'</details>',v=>{
      const limit=Number(v.limit);if(!v.limit.trim()||!Number.isSafeInteger(limit)||limit<0){$('#cliStatusMessage').textContent='请输入有效的步数上限。';return false}
      graph.dispatch=v.dispatch;graph.limit=limit;return true;
    });
  const formEl=dlg.querySelector('form'),elements=formEl.elements;
  function paint(){
    $('#workspaceName').textContent=cliHost?'已连接本机工作区':'工作区未连接';
    $('#workspacePath').textContent=cliHost?.workspace||'连接后可检测这台电脑上的 CLI';
    for(const item of dlg.querySelectorAll('[data-availability]')){
      const id=item.dataset.availability;item.textContent=cliToolStatus(cliHost,id);item.className=cliHost?.tools[id]?'available':'';
      if(cliHost&&!cliHost.tools[id]){const a=document.createElement('a');a.href=cliTools[id].docs;a.textContent='安装说明';a.target='_blank';a.rel='noreferrer';item.append(' · ',a)}
    }
    $('#refreshCli').disabled=!cliPair;
  }
  async function refresh(candidate){
    const target=$('#cliStatusMessage');target.textContent='正在检测本机 CLI…';
    try{
      const found=await inspectCliHost(candidate);
      if(found&&formEl.isConnected){if(elements.pairCode)elements.pairCode.value='';$('#pairPanel').open=false;target.textContent='已连接本机工作区。'}
    }catch(error){target.textContent=error.message}
    if(formEl.isConnected)paint();
  }
  bindCliPairing(formEl,refresh,message=>{$('#cliStatusMessage').textContent=message});
  $('#refreshCli').onclick=()=>refresh(cliPair);
  paint();
}
let checkingCli=false;
async function cliReady(resume=false){
  if(checkingCli)return false;
  checkingCli=true;
  try{
    const missing=graph.nodes.find(n=>n.type==='cli'&&!cliTools[n.cli]);
    if(missing){report('请为「'+missing.name+'」选择执行工具');editCliStep(missing);return false}
    if(!cliPair){cliSettings('运行前请先连接项目电脑。');return false}
    try{cliHost=await cliApi('status');paintCliConnection()}catch(error){cliHost=null;paintCliConnection();cliSettings(error.message);return false}
    if(resume&&snapshot.workspace&&snapshot.workspace!==cliHost.workspace){cliSettings('此断点来自 '+snapshot.workspace+'，请连接同一工作区后恢复。');return false}
    return true;
  }finally{checkingCli=false}
}
async function invokeCli(n,request,signal,token){
  signal.throwIfAborted();
  if(token.cliPausePending){
    const oldPath='jobs/'+(token.cliAttempt||token.uid);
    let stopped=await cliApi(oldPath,'DELETE');
    while(stopped.status==='running'){
      signal.throwIfAborted();await new Promise(resolve=>setTimeout(resolve,300));stopped=await cliApi(oldPath);
    }
    if(stopped.status!=='done')token.cliAttempt=key();
    delete token.cliPausePending;persist();
  }
  const id=token.cliAttempt||token.uid;
  const body={id,cli:n.cli,task:n.prompt,inputs:request.inputs,fields:schema(n).map(f=>({name:f.name,type:f.type,note:f.note||''})),
    round:request.round,stream:n.delivery==='stream',sequence:request.sequence||1,cursor:request.cursor||''};
  const path='jobs/'+id;
  let submitted=false,cancelling=null;
  const cancel=()=>{if(submitted&&!cancelling){token.cliPausePending=true;cancelling=cliApi(path,'DELETE').catch(()=>{})}};
  signal.addEventListener('abort',cancel,{once:true});
  try{
    let job=await cliApi('jobs','POST',body);submitted=true;
    if(signal.aborted)cancel();
    while(job.status==='running'){
      if(signal.aborted){cancel();await cancelling;break}
      await new Promise(resolve=>setTimeout(resolve,350));
      job=await cliApi(path);
    }
    if(signal.aborted){
      // Reattach on resume if the local job had already finished when pause arrived.
      if(cancelling)await cancelling;
      if(submitted){
        const last=await cliApi(path);
        if(last.status!=='running'){delete token.cliPausePending;if(last.status!=='done')token.cliAttempt=key()}
      }
      signal.throwIfAborted();
    }
    if(job.status!=='done'){token.cliAttempt=key();throw Error(job.error||'CLI 执行已中断。')}
    const issue=protocolError(n,body.stream?job.output?.item||{}:job.output||{});
    if(issue){token.cliAttempt=key();throw Error(issue)}
    if(body.stream&&(typeof job.output.done!=='boolean'||typeof job.output.cursor!=='string'||(!job.output.done&&(!job.output.cursor||job.output.cursor===body.cursor)))){
      token.cliAttempt=key();throw Error('CLI 返回的续传标记无效。');
    }
    return job.output;
  }finally{signal.removeEventListener('abort',cancel)}
}
if(cliPair)inspectCliHost().catch(()=>{});
