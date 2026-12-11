const controlRoles = {
  start:{title:'开始',action:'接收本次材料',icon:'flag',color:'neutral'},
  end:{title:'交付结果',action:'收集最终成果',icon:'package-check',color:'mint'},
  branch:{title:'分派任务',action:'分头处理同一份材料',icon:'git-branch',color:'neutral'},
  join:{title:'汇合结果',action:'汇集各路成果',icon:'merge',color:'neutral'},
  approval:{title:'人工审批',action:'等待人工决定',icon:'clipboard-list',color:'lilac'},
  discussion:{title:'多 Agent 讨论',action:'按轮汇集观点',icon:'workflow',color:'lilac'},
  pool:{title:'只读任务池',action:'分配清单并汇总状态',icon:'layers',color:'lilac'},
  loop:{title:'退回修改',action:'带上意见再做一轮',icon:'repeat',color:'rose'}
};
function appearance(n){
  if(n.type==='agent')return {...cliBadge(n.cli),action:n.team?'主管 Agent':n.cli?agentCardAction(n):'选择执行工具'};
  return controlRoles[n.type];
}
function roleBadge(meta){
  const content=meta.logo?'<img class="providerLogo" src="brands/'+meta.logo+'.svg" alt="" draggable="false">':I[meta.icon];
  const label=meta.modelLabel?' role="img" aria-label="'+esc(meta.modelLabel)+'" title="'+esc(meta.modelLabel)+'"':' aria-hidden="true"';
  return '<span class="roleIcon '+meta.color+'"'+label+'>'+content+'</span>';
}
function modelLead(meta){
  return '<div class="roleLead">'+roleBadge(meta)+'<span>'+esc(meta.modelLabel||meta.action)+'</span></div>';
}
function control(type,id=key()){
  const n=node(id,type,controlRoles[type].title,0,0);
  if(type==='pool')Object.assign(n,{worker:'',items:[],maxConcurrent:2,maxRetries:1});
  if(type==='loop')n.maxReworks=3;
  if(type==='discussion')Object.assign(n,{topic:'比较可选方案',participants:[],maxRounds:3,endWhen:'consensus',keepRecentRounds:1});
  return n;
}
function arrange(workflow) {
  const ordinary=workflow.nodes.filter(n=>n.type!=='loop');
  const ordinaryIds=new Set(ordinary.map(n=>n.id));
  const relations=workflow.edges.filter(e=>ordinaryIds.has(e.from)&&ordinaryIds.has(e.to));
  const level=new Map(),pending=new Set(ordinary.map(n=>n.id));
  while(pending.size){
    let changed=false;
    for(const id of [...pending]){
      const upstream=relations.filter(e=>e.to===id).map(e=>e.from);
      if(upstream.some(source=>pending.has(source)))continue;
      level.set(id,upstream.length?1+Math.max(...upstream.map(source=>level.get(source)||0)):0);
      pending.delete(id);changed=true;
    }
    if(!changed){for(const id of pending)level.set(id,Math.max(...level.values(),0)+1);break}
  }
  const columns=[];
  for(const n of ordinary)(columns[level.get(n.id)]??=[]).push(n);
  let x=0;
  for(const column of columns.filter(Boolean)){
    column.forEach((n,i)=>{n.x=x;n.y=(i-(column.length-1)/2)*150-dims(n)[1]/2;});
    x+=Math.max(...column.map(n=>dims(n)[0]))+65;
  }
  workflow.nodes.filter(n=>n.type==='loop').forEach((n,i)=>{
    const from=workflow.nodes.find(p=>p.id===workflow.edges.find(e=>e.to===n.id)?.from);
    const to=workflow.nodes.find(p=>p.id===workflow.edges.find(e=>e.from===n.id)?.to);
    n.x=((from?.x??0)+(to?.x??0))/2;
    n.y=Math.max(55,...ordinary.map(p=>p.y+dims(p)[1]))+65+i*85;
  });
}
function readDesigns(){return webState.designs}
let activityClock=0;
const activityUpdates=new Map();
function humanWaitingLabel(entry){
 const approvals=entry?.waitingApprovals??0,answers=entry?.waitingAnswers??0;
 return [approvals?'等待你的审批（'+approvals+'）':'',answers?'等待你的回答（'+answers+'）':''].filter(Boolean).join(' · ');
}
const workspaceTitle=document.title;
function updatePendingTitle(){
 const count=readDesigns().reduce((sum,entry)=>sum+(entry.waitingApprovals??0)+(entry.waitingAnswers??0),0);
 document.title=count?'('+count+') '+workspaceTitle:workspaceTitle;
}
function updateWorkflowActivity(id,status,waiting={},hasRuns=true){
 const entry=readDesigns().find(item=>item.id===id);
 activityUpdates.set(id,{clock:++activityClock,status,waiting,hasRuns});
 if(!entry)return;
 entry.hasRuns=hasRuns;
 if(entry.activeRunStatus===status&&humanWaitingLabel(entry)===humanWaitingLabel(waiting))return;
 entry.activeRunStatus=status;
 Object.assign(entry,{waitingApprovals:0,waitingAnswers:0},waiting);
 updatePendingTitle();
 window.dispatchEvent(new CustomEvent('weave:history-change',{detail:{id}}));
}
async function refreshDesigns(){
 const clock=activityClock;
 webState.designs=(await cliApi('workflows')).map(entry=>{
  const update=activityUpdates.get(entry.id);
  return update?.clock>clock?{...entry,activeRunStatus:update.status,...update.waiting,hasRuns:update.hasRuns}:entry;
 });
 updatePendingTitle();
 window.dispatchEvent(new CustomEvent('weave:history-change',{detail:{indexChanged:true}}));
}
let saveChain=Promise.resolve(), pendingSave, saveTimer, saveConflict;
async function resolveSaveConflict(keepDraft){
 try{
  const latest=await cliApi('workflows/'+graph.uid);
  if(!keepDraft){location.reload();return}
  const draft=saveConflict;
  const saved=await cliApi('workflows/'+draft.uid,'PUT',{graph:draft,versionId:latest.versionId});
  graph=structuredClone(draft);
  webState.workflow={...latest,versionId:saved.versionId,graph:draft};
  saveConflict=null;saveChain=Promise.resolve();
  dlg.close();shell();draw();await refreshDesigns();report('已保存本页版本');
 }catch(error){$('#saveConflictError').textContent=error.message}
}
function showSaveConflict(draft){
 saveConflict=draft;
 openDialog('工作流保存冲突','<p>另一页面已保存此流程。可以重新载入已保存版本，或用本页版本覆盖。</p><p id="saveConflictError" role="status"></p><footer><button id="reloadConflict">重新载入</button><button id="overwriteConflict">保存本页版本</button></footer>');
 dlg.querySelector('.dialogTitle button')?.remove();
 $('#reloadConflict').onclick=()=>resolveSaveConflict(false);
 $('#overwriteConflict').onclick=()=>resolveSaveConflict(true);
}
dlg.addEventListener('cancel',event=>{if(saveConflict)event.preventDefault()});

function save(){
 clearTimeout(saveTimer);pendingSave=null;
 const data=structuredClone(graph), draftTarget=canvasDraft;
 if(saveConflict)return Promise.reject(Error('请先解决保存冲突。'));
 saveChain=saveChain.catch(()=>{}).then(async()=>{
  if(saveConflict)throw Error('请先解决保存冲突。');
  if(draftTarget)return savePlanningDraft(data,draftTarget);
  let saved;
  try{saved=await cliApi('workflows/'+data.uid,'PUT',{graph:data,versionId:webState.workflow.versionId})}
  catch(error){if(error.status===409)showSaveConflict(structuredClone(graph));throw error}
  webState.workflow={...webState.workflow,versionId:saved.versionId,graph:data};
  const entry=webState.designs.find(entry=>entry.id===data.uid);
  if(entry){
   const changed=entry.name!==data.name;
   entry.name=data.name;entry.goal=data.goal;
   window.dispatchEvent(new CustomEvent('weave:history-change',{detail:{id:data.uid,indexChanged:changed}}));
  }
 });
 saveChain.catch(error=>report(error.message));
 return saveChain;
}
function queueTaskSave(){
 pendingSave=true;clearTimeout(saveTimer);
 saveTimer=setTimeout(()=>save(),300);
}
function flushWorkflow(){return pendingSave?save():saveChain}
async function openSavedDesign(id){
 if(id===graph.uid){dlg.close();return true}
 try{
  await flushWorkflow();
  sessionStorage.setItem(selectedWorkflowKey,id);
  location.reload();return true;
 }catch(error){report(error.message);return false}
}
async function activateDesign(flow){
 try{
  await flushWorkflow();
  const created=await cliApi('workflows','POST',{graph:flow});
  if(flow.starterId)sessionStorage.setItem('weave.panel.'+created.id,'chat');
  sessionStorage.setItem(selectedWorkflowKey,created.id);
  location.reload();
 }catch(error){report(error.message)}
}
function copyWorkflowForEditing(){
 const copy=structuredClone(graph);
 delete copy.uid;delete copy.starterId;
 copy.name=graph.name+'（副本）';
 return activateDesign(copy);
}
async function toggleWorkflowPin(id){
 try{
  const entry=readDesigns().find(item=>item.id===id);
  if(!entry)return;
  await cliApi('workflows/'+id,'PATCH',{pinned:!entry.pinned});
  await refreshDesigns();
 }catch(error){report(error.message)}
}
async function deleteWorkflow(id){
 if(!confirm('删除工作流及其运行记录？'))return;
 try{
  await flushWorkflow();
  await cliApi('workflows/'+id,'DELETE');
  if(id===graph.uid){sessionStorage.removeItem(selectedWorkflowKey);location.reload();return}
  await refreshDesigns();library();
 }catch(error){report(error.message)}
}
