sessionStorage.removeItem('knotu.serverToken');
const authFragment=new URLSearchParams(location.hash.slice(1));
const bootstrapNonce=authFragment.get('bootstrap');
if(bootstrapNonce||authFragment.has('token'))history.replaceState(null,'',location.pathname+location.search);
const managementSessionKey='knotu.managementSession';
const managementKey=()=>localStorage.getItem(managementSessionKey);
function sessionExpired(){
 return document.querySelector('#managementExpired').open;
}
function showSessionExpired(){
 const dialog=document.querySelector('#managementExpired');
 if(dialog.open)return;
 dialog.addEventListener('cancel',event=>event.preventDefault());
 dialog.showModal();
}
function resumeBootstrap(fragment,reload){
 if(new URLSearchParams(fragment.slice(1)).get('bootstrap'))reload();
}
window.addEventListener('hashchange',()=>resumeBootstrap(location.hash,()=>location.reload()));
async function managementFetch(path,options){
 const response=await fetch(path,options);
 if(response.status===401||response.status===403)showSessionExpired();
 return response;
}
function managementHeaders(){
 const key=managementKey();
 if(!key){showSessionExpired();throw Error('请重新打开终端提供的 Knotu 引导地址。');}
 return {'X-Knotu-Request':'1','X-Knotu-Session':key};
}
const selectedWorkflowKey='knotu.selectedWorkflow';
const webState={designs:[],workflow:null,run:null,status:null};

async function cliApi(path,method='GET',body){
 const headers=managementHeaders();
 let response;
 try{
  response=await managementFetch('/api/'+path,{
   method,credentials:'same-origin',cache:'no-store',signal:AbortSignal.timeout(15000),
   headers:{...headers,...(body==null?{}:{'Content-Type':'application/json'})},
   body:body==null?undefined:JSON.stringify(body)
  });
 }catch{
  const error=Error('无法连接本机 Knotu 服务。');error.connectionLost=true;throw error;
 }
 const data=await response.json().catch(()=>undefined);
 if(data===undefined)throw Error('Knotu 服务返回了无效响应。');
 if(!response.ok){
  const error=Error(data?.error||'Knotu 服务返回了无效响应。');
  error.data=data;error.status=response.status;error.connectionLost=[401,403].includes(response.status);throw error;
 }
 return data;
}
function loadScript(src){
 return new Promise((resolve,reject)=>{
  const script=document.createElement('script');script.src=src;
  script.onload=resolve;
  script.onerror=()=>reject(Error(src.startsWith('vendor/')?'请先运行 npm run build。':'无法加载 '+src));
  document.body.append(script);
 });
}
async function boot(){
 if(bootstrapNonce){
  const response=await fetch('/bootstrap',{method:'POST',credentials:'same-origin',
   headers:{'X-Knotu-Request':'1','Content-Type':'application/json'},body:JSON.stringify({nonce:bootstrapNonce})});
  // A second tab can already have the cookie from the first tab's exchange.
  if(response.ok){
   const data=await response.json();
   if(!data.sessionKey)throw Error('服务未返回管理会话凭据。');
   localStorage.setItem(managementSessionKey,data.sessionKey);
  }else if(response.status!==401)throw Error('无法完成 Knotu 引导，请重新打开终端给出的地址。');
 }
 [webState.status,webState.designs,webState.providers]=await Promise.all([cliApi('status'),cliApi('workflows'),cliApi('providers')]);
 const previous=sessionStorage.getItem(selectedWorkflowKey);
 const selected=webState.designs.find(entry=>entry.id===previous)||webState.designs[0];
 if(selected){
  const [workflow,runs]=await Promise.all([cliApi('workflows/'+selected.id),cliApi('workflows/'+selected.id+'/runs')]);
  webState.workflow=workflow;
  const pinned=sessionStorage.getItem('knotu.pendingRun.'+selected.id);
  const run=runs.find(item=>item.id===pinned)||runs.find(item=>item.status==='running')||runs[0];
  if(run&&!(webState.status.runStreamVersion===1&&document.hidden)){
   webState.run=await cliApi('runs/'+run.id);
   if(run.status==='running'&&webState.run.versionId!==workflow.versionId){
    webState.frozenRun=await cliApi('runs/'+run.id+'/graph');
   }
  }
 }
 for(const src of ['vendor/knotu-core.js','icons.js','editor.js','protocol.js','contracts.js','agents.js','cli-catalog.js','cli-design.js','blueprints.js'])await loadScript(src);
 if(!webState.workflow){
  webState.workflow=await cliApi('workflows','POST',{graph:createCliDesign()});
  webState.designs=await cliApi('workflows');
  graph=structuredClone(webState.workflow.graph);
 }
 sessionStorage.setItem(selectedWorkflowKey,graph.uid);
 for(const src of ['run.js','field-search.js','field-map.js','expressions.js','handoff.js','workspace.js','guided-editor.js',
  'field-map-canvas.js','field-map-editor.js','agent-editor.js','providers.js','sessions.js','cli-workspace.js','agent-connections.js','planner-cards.js','planner-chat.js',
  'onboarding.js','run-stream.js','scheduler.js','history.js'])await loadScript(src);
 openQuestionExample();
}
boot().catch(error=>{
 const main=document.querySelector('main'),text=document.createElement('p');
 text.setAttribute('role','alert');text.textContent=error.message;main.replaceChildren(text);
});
