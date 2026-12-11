let panelView=sessionStorage.getItem('knotu.panel.'+graph.uid)||'chat';
let planningSession=null,canvasDraft=null,plannerDriverChoice='auto',plannerText=cliStarters[graph.starterId]?.request||'';
let plannerBusy=false,plannerError='',planningSync=0,planningDeferred=false,olderTurns=[];
let intentCompletion=null;
let approvalCompletion=null,dismissedApprovalCompletion=null;
let runProgress=new Map(),runProgressTimer;
const planPath=()=> 'workflows/'+graph.uid+'/planning';
const planRevision=(session=planningSession)=>({sessionId:session.id,expectedRevision:session.revision});
const isOpenPlan=session=>session&&!['confirmed','abandoned'].includes(session.stage);

function openPanel(name){
 panelView=name;sessionStorage.setItem('knotu.panel.'+graph.uid,name);mobilePane='task';renderRunner();updateMobile();
}
function updatePlannerEngine(){
 const menu=$('#plannerDriver');if(!menu)return;
 const choices=Object.fromEntries(readyTemplateClis().map(id=>[id,cliTools[id].title]));
 const active=Object.keys(choices)[0];
 menu.innerHTML=planOptions({auto:active?'自动 · '+choices[active]:'无可用 CLI',...choices},plannerDriverChoice);
 if(!menu.value)menu.value='auto';
 $('#chatConnect').classList.toggle('connected',!!active);
 $('#chatConnect').title=cliHost?.workspace||'连接本机 CLI';
 $('#chatConnect').setAttribute('aria-label','CLI 设置');
}
function shouldShowDraft(session){return isOpenPlan(session)&&!!session.draft}
function updatePlanningSession(session,{fromSave=false}={}){
 const last=planningSession;
 if(last?.id===session?.id&&last?.revision>session?.revision)return;
 planningSession=session;
 if(last?.id!==session?.id||last?.revision!==session?.revision){intentCompletion=null;approvalCompletion=null}
 if(last?.id!==session?.id){olderTurns=[];if(session?.driverCli)plannerDriverChoice=session.driverCli}
 if(fromSave){paintPlanningBanner();paintPlannerMessages();return}
 if(running||drag||(dlg.open&&dlg.querySelector('form'))){planningDeferred=true;paintPlannerMessages();return}
 if(canvasDraft?.unsaved){paintPlanningBanner();paintPlannerMessages();return}
 if(shouldShowDraft(session)){
  if(canvasDraft?.id!==session.id||canvasDraft.draftRevision!==session.draftRevision){
   const snapshot=structuredClone(session.draft);
   const fresh=session.diff.nodes.added;
   const misplaced=fresh.filter(id=>snapshot.nodes.some(node=>node.id===id&&(!node.x&&!node.y)));
   const proposal=session.turns.findLast(turn=>turn.output?.stage==='plan'&&turn.status==='done');
   const generated=!!proposal&&session.draftRevision===proposal.inputRevision+1;
   const overlapping=generated&&new Set(snapshot.nodes.map(node=>[node.x||0,node.y||0].join(','))).size<snapshot.nodes.length;
   if(generated&&(overlapping||misplaced.length)){
    const arranged=structuredClone(snapshot);
    arrange(arranged);
    if(overlapping||fresh.length>=snapshot.nodes.length-2){
     snapshot.nodes=arranged.nodes;
    }else{
     for(const node of snapshot.nodes.filter(node=>misplaced.includes(node.id))){
      const original=arranged.nodes.find(item=>item.id===node.id);
      node.x=original.x;node.y=original.y;
      while(snapshot.nodes.some(item=>item!==node&&Math.abs((item.x||0)-node.x)<100&&Math.abs((item.y||0)-node.y)<86))node.y+=150;
     }
    }
   }
   canvasDraft={id:session.id,revision:session.revision,draftRevision:session.draftRevision,diff:session.diff,
    layout:generated&&(overlapping||misplaced.length>0)};
   previousDesigns.length=0;
   graph=snapshot;
   shell();draw();requestAnimationFrame(fit);
  }else{
   canvasDraft.revision=session.revision;
   canvasDraft.diff=session.diff;
   paintPlanningBanner();
  }
 }else if(canvasDraft){
  if(session?.stage==='abandoned'||(session?.confirmedVersionId!==webState.workflow.versionId&&session?.stage==='confirmed')){
   refreshCommittedPlanningGraph(session);return;
  }
  canvasDraft=null;previousDesigns.length=0;graph=structuredClone(webState.workflow.graph);
  shell();draw();requestAnimationFrame(fit);
 }
 paintPlannerMessages();
 window.dispatchEvent(new CustomEvent('knotu:history-change',{detail:{id:graph.uid}}));
}
async function refreshCommittedPlanningGraph(session){
 try{
  const saved=await cliApi('workflows/'+graph.uid);
  if(running||planningSession?.id!==session.id||planningSession.revision!==session.revision||canvasDraft?.unsaved)return;
  webState.workflow=saved;
  if(drag||(dlg.open&&dlg.querySelector('form'))){planningDeferred=true;return}
  canvasDraft=null;previousDesigns.length=0;graph=structuredClone(saved.graph);
  shell();draw();requestAnimationFrame(fit);await refreshDesigns();
 }catch(error){plannerError=error.message;paintPlannerMessages()}
}
async function syncPlanning(){
 const request=++planningSync;
 try{
  const session=await cliApi(planPath());
  await flushWorkflow().catch(()=>{});
  if(request===planningSync)updatePlanningSession(session);
 }catch(error){
  if(request===planningSync){plannerError=error.message;paintPlannerMessages()}
 }
}
async function settlePlanningCanvas(){
 if(!planningDeferred||drag||dlg.open)return;
 planningDeferred=false;await flushWorkflow().catch(()=>{});updatePlanningSession(planningSession);
}
dlg.addEventListener('close',settlePlanningCanvas);
window.addEventListener('pointerup',()=>queueMicrotask(settlePlanningCanvas));
window.addEventListener('pointercancel',()=>queueMicrotask(settlePlanningCanvas));
async function savePlanningDraft(data,target){
 if(canvasDraft!==target)throw Error('草稿已更新，请重新载入。');
 try{
  const session=await cliApi(planPath()+'/draft','PATCH',{...planRevision(target),graph:data,...(target.rebase?{baseVersionId:target.rebase}:{})});
  target.revision=session.revision;target.draftRevision=session.draftRevision;target.diff=session.diff;
  target.unsaved=false;target.layout=false;target.rebase=null;target.conflict=false;plannerError='';
  updatePlanningSession(session,{fromSave:true});draw();
 }catch(error){
  target.unsaved=true;target.conflict=error.status===409;plannerError=error.message;paintPlanningBanner();paintPlannerMessages();
  throw error;
 }
}
async function changePlanning(task){
 if(plannerBusy)return;
 plannerBusy=true;plannerError='';updatePlannerControls();
 try{await task()}
 catch(error){plannerError=error.message;if(error.status===409)await syncPlanning()}
 finally{plannerBusy=false;paintPlanningBanner();paintPlannerMessages()}
}
function planningAction(action,payload={},method='POST'){
 if(running&&action!=='active-turn')return;
 return changePlanning(async()=>{
  if(!planningSession)return;
  if(action!=='active-turn')await flushWorkflow();
  const session=planningSession;
  try{
   const result=await cliApi(planPath()+'/'+action,method,{...planRevision(session),...(method==='POST'?{requestKey:key()}:{}),...payload});
   intentCompletion=null;
   approvalCompletion=null;
   updatePlanningSession(result.session||result);
  }catch(error){
   if(action!=='confirm-intent'||error.status!==422||
    planningSession?.id!==session.id||planningSession.revision!==session.revision)throw error;
   if(error.data?.code==='incomplete-human-approval'){
    intentCompletion=null;
    approvalCompletion={issue:error.data,message:error.message,payload};
    return;
   }
   if(error.data?.code!=='incomplete-intent')throw error;
   const {missing,scope}=error.data;
   const roles=new Map(missing.map(role=>[role.roleId,role]));
   const values={humanApproval:'none',...session.restatement,...payload.overrides,scope:scope.current,approved:false,open:true};
   values.roles=values.roles.map(role=>{
    const {cli,permission}=roles.get(role.id).recommended;
    return {...role,cli,permission};
   });
   intentCompletion={roles,scope,values,error:error.message};
   approvalCompletion=null;
  }
 });
}
function extractTeamTemplate(run){
 return changePlanning(async()=>{
  await flushWorkflow();
  const session=await cliApi('runs/'+run.id+'/team-template','POST');
  if(dlg.open)dlg.close();
  openPanel('chat');
  updatePlanningSession(session);
 });
}
function sendPlannerMessage(text,skipClarify=false){
 const message=text.trim();
 if(running||(!message&&!skipClarify)||planningSession?.activeTurnId)return;
 return changePlanning(async()=>{
  await flushWorkflow();
  if(!isOpenPlan(planningSession)){
   if(!canvasDraft){
    const saved=await cliApi('workflows/'+graph.uid);
    if(saved.versionId!==webState.workflow.versionId){webState.workflow=saved;graph=structuredClone(saved.graph);shell();draw()}
   }
   updatePlanningSession(await cliApi(planPath(),'POST',{driverCli:plannerDriverChoice,versionId:webState.workflow.versionId}));
  }
  const reply=await cliApi(planPath()+'/turns','POST',{...planRevision(),requestKey:key(),text:message||undefined,
   skipClarify,cli:plannerDriverChoice});
  if(plannerText.trim()===message){plannerText='';if($('#chatInput'))$('#chatInput').value=''}
  updatePlanningSession(reply.session);
 });
}
function confirmPlanningStructure(){
 return changePlanning(async()=>{
  if(!canvasDraft||planningSession.stage!=='awaiting_structure')return;
  if(canvasDraft.layout)await save();
  else await flushWorkflow();
  const session=planningSession;
  let saved;
  try{
   saved=await cliApi(planPath()+'/confirm-structure','POST',{...planRevision(session),
    expectedDraftRevision:session.draftRevision,expectedIntentRevision:session.acceptedIntentRevision});
  }catch(error){if(error.status===409&&canvasDraft)canvasDraft.formalConflict=true;throw error}
  if(dlg.open)dlg.close();
  updatePlanningSession(saved.session);
  await refreshCommittedPlanningGraph(saved.session);
 });
}
function abandonPlanning(){
 if(!isOpenPlan(planningSession)||!confirm('放弃这版规划？已保存的正式版本仍可使用。'))return;
 changePlanning(async()=>{
  await saveChain.catch(()=>{});
  const session=await cliApi(planPath(),'DELETE',planRevision());
  if(canvasDraft)canvasDraft.unsaved=false;
  updatePlanningSession(session);
 });
}
function resolvePlanningEdit(keep){
 return changePlanning(async()=>{
  const latest=await cliApi(planPath());
  if(!shouldShowDraft(latest)||latest.id!==canvasDraft?.id)throw Error('该草稿已关闭。请先复制本页想保留的内容。');
  if(keep){
   if(!confirm('用本页的草稿替换另一页面保存的草稿？'))return;
   canvasDraft.revision=latest.revision;planningSession=latest;
   await save();
  }else{
   canvasDraft=null;updatePlanningSession(latest);
  }
 });
}
function showCanvasDraft(){
 mobilePane='design';canvasMode='map';shell();draw();requestAnimationFrame(fit);
}
async function reviewPlanningBase(){
 try{
  const saved=await cliApi('workflows/'+graph.uid), diff=KnotuCore.diffGraphs(saved.graph,graph);
  const counts=['added','changed','removed'].map(key=>diff.nodes[key].length+diff.edges[key].length+diff.channels[key].length);
  openDialog('对照正式版本 v'+saved.versionNumber,'<p>以当前草稿为准时，相对正式版本会新增 '+counts[0]+' 项、修改 '+counts[1]+' 项、删除 '+counts[2]+' 项。</p><footer><button type="button" id="acceptPlanningBase">使用这版草稿</button></footer>');
  $('#acceptPlanningBase').onclick=()=>changePlanning(async()=>{
   const target=canvasDraft;
   target.rebase=saved.versionId;
   try{await save();target.formalConflict=false;webState.workflow=saved;dlg.close()}
   finally{target.rebase=null}
  });
 }catch(error){plannerError=error.message;paintPlannerMessages()}
}
function planningMark(group,id){
 const diff=canvasDraft?.diff?.[group];
 return diff?.added.includes(id)?'planAdded':diff?.changed.includes(id)?'planChanged':'';
}
function paintRemovedPlanningNodes(){
 if(!canvasDraft)return;
 for(const node of planningSession?.removed?.nodes||[]){
  if(find(node.id))continue;
  const box=canvasBox({...node,x:node.x||0,y:node.y||0});
  nodes.insertAdjacentHTML('beforeend','<div class="node planRemoved" aria-hidden="true" style="left:'+box.x+'px;top:'+box.y+'px;width:'+box.width+'px;height:'+box.height+'px"><div class="nodehead"><b>'+esc(node.name)+'</b></div><div class="meta">已移除</div></div>');
 }
 const endpoint=id=>find(id)||planningSession?.removed?.nodes?.find(node=>node.id===id);
 for(const link of [...(planningSession?.removed?.edges||[]),...(planningSession?.removed?.channels||[])]){
  const from=endpoint(link.from),to=endpoint(link.to);if(!from||!to)continue;
  const a=canvasBox({...from,x:from.x||0,y:from.y||0}),b=canvasBox({...to,x:to.x||0,y:to.y||0});
  const x=a.x+a.width,y=a.y+a.height/2,Y=b.y+b.height/2,mid=(x+b.x)/2;
  wires.insertAdjacentHTML('beforeend','<path class="wire planRemoved" aria-hidden="true" fill="none" d="M '+x+' '+y+' C '+mid+' '+y+' '+mid+' '+Y+' '+b.x+' '+Y+'"/>');
 }
}
function paintPlanningBanner(){
 const banner=$('#planningBanner');if(!banner)return;
 banner.hidden=!canvasDraft;if(!canvasDraft){banner.replaceChildren();return}
 const diff=canvasDraft.diff;
 const counts=['added','changed','removed'].map(key=>['nodes','edges','channels'].reduce((n,group)=>n+(diff[group]?.[key]?.length||0),0));
 const canConfirm=!plannerBusy&&!canvasDraft.unsaved&&planningSession?.stage==='awaiting_structure'&&!planningSession.activeTurnId;
 banner.innerHTML='<div><strong>草稿预览</strong><span class="planLegend"><span class="planAdded">新增 '+counts[0]+'</span><span class="planChanged">修改 '+counts[1]+'</span><span class="planRemoved">删除 '+counts[2]+'</span></span></div>';
 for(const pool of graph.nodes.filter(node=>node.type==='pool')){
  const summary=document.createElement('p');
  const items=pool.items?.length??KnotuCore.poolLimits.items;
  summary.textContent=pool.name+' · 每次激活最多 '+(items*(1+pool.maxRetries))+' 次模型尝试 · 并发 '+pool.maxConcurrent;
  banner.append(summary);
 }
 const consultations=(graph.channels??[]).filter(channel=>channel.kinds.includes('ask'));
 if(consultations.length){
  const summary=document.createElement('p');
  summary.textContent='只读咨询通道：'+consultations.map(channel=>find(channel.from)?.name+' → '+find(channel.to)?.name).join('、');
  banner.append(summary);
 }
 const asks=graph.nodes.filter(node=>node.type==='agent'&&node.allowAskUser);
 if(asks.length){
  const summary=document.createElement('p');
  summary.textContent='运行中可向人提问：'+asks.map(node=>node.name).join('、')+'（每次激活最多三问）';
  banner.append(summary);
 }
 const reviewers=graph.nodes.filter(node=>node.type==='agent'&&node.permission==='read-only'&&node.inputs?.some(field=>field.type==='artifact')&&
  schema(node).some(field=>field.name==='approved'&&field.type==='boolean'));
 if(reviewers.length){
  const summary=document.createElement('p');
  summary.textContent=reviewers.map(node=>node.name+' · '+(node.reviewTests?'隔离测试审核':'普通只读审核')).join('、');
  banner.append(summary);
 }
 const approvals=graph.nodes.filter(node=>node.type==='approval');
 if(approvals.length){
  const summary=document.createElement('p');
  const names=new Map(approvals.map(node=>[node.id,node.name]));
  const gates=graph.nodes.filter(node=>node.type==='end'&&node.requiredHumanApproval);
  summary.textContent='人工审批：'+approvals.map(node=>node.name).join('、')+
   (gates.length?'。Git 发布仍需同 SHA 静态审核，并经过 '+gates.map(end=>names.get(end.requiredHumanApproval)+' → '+end.name).join('、')+'。':'');
  banner.append(summary);
 }
 const extra=unrequestedPlanningControls();
 if(extra.length){
  const summary=document.createElement('p');
  summary.className='planExtraControls';
  summary.textContent='意图未明确要求的新增控制节点 · '+extra.map(node=>node.name).join('、');
  banner.append(summary);
 }
 const confirm=planButton('确认结构',confirmPlanningStructure,true);confirm.disabled=!canConfirm;
 const actions=[planButton('放弃草稿',abandonPlanning),confirm];
 if(canvasDraft.formalConflict)actions.unshift(planButton('对照正式版本',reviewPlanningBase));
 if(canvasDraft.conflict)actions.unshift(planButton('加载对方草稿',()=>resolvePlanningEdit(false)),planButton('保留本页编辑',()=>resolvePlanningEdit(true)));
 else if(canvasDraft.unsaved)actions.unshift(planButton('重试保存',()=>save().catch(()=>{})));
 planActions(banner,...actions);
}
function unrequestedPlanningControls(){
 const intent=planningSession?.intent?.restatement;
 const additions=canvasDraft?.diff?.nodes?.added??[];
 if(!intent)return [];
 return graph.nodes.filter(node=>additions.includes(node.id)&&(
  node.type==='approval'?intent.humanApproval!=='custom'&&(intent.humanApproval!=='before-publish'||
   !graph.nodes.some(end=>end.type==='end'&&end.requiredHumanApproval===node.id)):
   ['loop','discussion','pool'].includes(node.type)&&!intent.controls?.includes(node.type)));
}
function appendPlannerMessage(list,text){
 const row=document.createElement('article');row.className='chatMessage userMessage';
 row.innerHTML='<small>你</small><div class="chatBubble">'+esc(text)+'</div>';list.append(row);
}
async function openPreviousPlanning(id){
 try{
  const old=await cliApi(planPath()+'?sessionId='+encodeURIComponent(id));
  openDialog('上一轮规划','<div class="planArchive"></div>');
  const body=dlg.querySelector('.planArchive');
  if(old.previousSessionId)body.append(planButton('更早的规划',()=>openPreviousPlanning(old.previousSessionId)));
  for(const turn of old.turns){
   if(turn.input.text)appendPlannerMessage(body,turn.input.text);
   if(turn.output?.stage==='clarify')body.append(clarifyCard(turn,false));
   if(turn.output?.stage==='restate')body.append(restateCard(turn.output.restatement,false,old.revision));
   if(turn.output?.stage==='plan')body.append(outlineCard(turn,false));
  }
 }catch(error){plannerError=error.message;paintPlannerMessages()}
}
function paintPlannerMessages(){
 const list=$('#chatMessages');if(!list)return;
 const scroll=list.scrollTop,follow=list.scrollHeight-list.clientHeight-scroll<45;
 const focus=list.contains(document.activeElement), priorCard=focus&&list.querySelector('.planningCard:focus-within');
 if(!running&&priorCard&&priorCard.matches('.restateCard,.clarifyCard')&&!plannerBusy&&priorCard.dataset.revision===String(planningSession?.revision))return;
 const turns=[...olderTurns,...(planningSession?.turns||[])],last=turns.at(-1);
 list.replaceChildren();
 const onboarding=onboardingCard();
 if(onboarding)list.append(onboarding);
 if(planningSession?.previousSessionId)list.append(planButton('查看上一轮规划',()=>openPreviousPlanning(planningSession.previousSessionId)));
 if(!turns.length){
  const welcome=document.createElement('section');welcome.className='chatWelcome';
  welcome.innerHTML='<span class="chatMark">'+I.workflow+'</span><h2>编排编码 Agent</h2><p>描述要审查的代码或要修复的问题，在画布上确认分工与交付。</p><div class="chatExamples"></div>';
  for(const id of codingExamples)welcome.querySelector('.chatExamples').append(planButton(cliStarters[id].title,()=>openTemplate(id)));
  list.append(welcome);
 }
 if(planningSession?.beforeTurnId){
  const before=olderTurns.length?olderTurns[0].id:planningSession.beforeTurnId;
  if(before&&olderTurns.before!==null)list.append(planButton('查看更早的对话',async()=>{
   const session=await cliApi(planPath()+'?sessionId='+encodeURIComponent(planningSession.id)+'&beforeTurnId='+encodeURIComponent(before));
   olderTurns=[...session.turns,...olderTurns];olderTurns.before=session.beforeTurnId;paintPlannerMessages();list.scrollTop=0;
  }));
 }
 const idle=!running&&!plannerBusy&&!planningSession?.activeTurnId;
 const currentRestate=turns.findLast(turn=>turn.output?.stage==='restate');
 const currentOutline=turns.findLast(turn=>turn.output?.stage==='plan'&&turn.status==='done');
 for(const turn of turns){
  if(turn.input.text)appendPlannerMessage(list,turn.input.text);
  const output=turn.output;
  let card;
  if(turn.status==='conflict')card=planCard('并行修改待处理','workflow','<p>'+esc(turn.error)+'</p>'+
    (turn.stashedDraft?'<small>保留候选草稿 · '+turn.stashedDraft.nodes.length+' 个节点</small>':''));
  else if(output?.stage==='clarify')card=clarifyCard(turn,idle&&turn===last&&planningSession.stage==='collecting');
  else if(output?.stage==='restate'){
   const current=turn===currentRestate&&planningSession.stage==='awaiting_intent';
   card=restateCard(current?planningSession.restatement:output.restatement,idle&&current&&!intentCompletion&&!approvalCompletion,planningSession.revision);
  }else if(output?.stage==='plan')card=outlineCard(turn,idle&&turn===currentOutline&&planningSession.stage==='awaiting_structure');
  if(card){card.dataset.revision=planningSession.revision;list.append(card)}
  if(turn===last&&output?.stage==='completion'&&idle&&planningSession.stage==='drafting'&&turn.id!==dismissedApprovalCompletion){
   list.append(approvalCompletionCard(output.completion,turn.error,humanApproval=>planningAction('turns',{humanApproval,cli:plannerDriverChoice}),
    ()=>{dismissedApprovalCompletion=turn.id;paintPlannerMessages()}));
  }else if((!output||output.stage==='completion')&&turn===last&&!['queued','running','done'].includes(turn.status)){
   const retryDraft=idle&&planningSession.stage==='drafting';
   const state=planCard(retryDraft&&turn.status==='failed'?'草稿生成失败':planStageLabels[turn.status]||'规划状态',
    'activity','<p>'+esc(turn.error||'可以继续调整规划。')+'</p>'+
    (retryDraft?'<small>已保留确认的需求。重试会继续生成草稿。</small>':''));
   if(retryDraft)planActions(state,planButton('重试生成草稿',()=>planningAction('turns',{cli:plannerDriverChoice}),true));
   else if(idle&&turn.input.text)planActions(state,planButton('重试本轮',()=>sendPlannerMessage(turn.input.text,turn.input.skipClarify)));
   list.append(state);
  }
 }
 if(idle&&intentCompletion&&planningSession?.stage==='awaiting_intent')
  list.append(restateCard(planningSession.restatement,true,planningSession.revision,intentCompletion));
 if(idle&&approvalCompletion&&planningSession?.stage==='awaiting_intent'){
  const {issue,message,payload}=approvalCompletion;
  list.append(approvalCompletionCard(issue,message,humanApproval=>planningAction('confirm-intent',{
   ...payload,overrides:{...payload.overrides,humanApproval},
  }),()=>{approvalCompletion=null;paintPlannerMessages()}));
 }
 if(idle&&last?.status==='conflict'&&planningSession.stage==='drafting')list.append(planButton('基于正式版本重试',()=>planningAction('turns',{})));
 if(planningSession?.stage==='confirmed')list.append(planCard('结构已确认','circle-check','<p>已保存正式工作流。</p>','confirmedPlan'));
 if(plannerBusy||planningSession?.activeTurnId){
  const work=document.createElement('div');work.className='chatWorking';work.setAttribute('role','status');
  const turn=planningSession?.turns.find(item=>item.id===planningSession.activeTurnId);
  work.textContent=planStageLabels[turn?.status]||'正在更新规划…';
  if(!plannerBusy&&turn)work.append(planButton('停止生成',()=>planningAction('active-turn',{},'DELETE')));
  list.append(work);
 }
 if(plannerError){
  const state=document.createElement('p');state.className='planError';state.setAttribute('role','alert');state.textContent=plannerError;list.append(state);
 }
 const runArea=document.createElement('div');runArea.id='plannerRunCard';list.append(runArea);paintPlannerRun();
 list.scrollTop=onboarding&&!currentRun?0:follow?list.scrollHeight:scroll;
 updatePlannerControls();
}
function paintPlannerRun(){
 const area=$('#plannerRunCard');if(!area)return;
 const list=$('#chatMessages'),close=list.scrollHeight-list.clientHeight-list.scrollTop<45;
 area.replaceChildren(...(currentRun?[runCard(currentRun)]:[]));
 if(close)list.scrollTop=list.scrollHeight;
}
function receivePlanningOutput(update){
 if(update.runId!==currentRun?.id)return;
 const event=update.event,nodeId=update.nodeId;
 const summary=update.type==='runProgress'?update.summary:event.kind==='tool_call'?'调用 '+event.name:event.kind==='command'?'执行命令':
  ['message','error'].includes(event.kind)?event.text:'';
 if(!nodeId||!summary)return;
 const last=runProgress.get(nodeId);
 if(last?.dispatchId===update.dispatchId&&last.seq>update.seq)return;
 runProgress.set(nodeId,{dispatchId:update.dispatchId,seq:update.seq,summary:summary.replace(/\s+/g,' ').trim().slice(0,160)});
 if(runProgressTimer)return;
 runProgressTimer=setTimeout(()=>{runProgressTimer=null;paintPlannerRun()},250);
}
function updatePlannerControls(){
 const input=$('#chatInput'),send=$('#chatSend'),launchButton=$('#plannerLaunch');if(!input)return;
 const busy=plannerBusy||planningSession?.activeTurnId;
 input.readOnly=running;send.disabled=running||!!busy||!input.value.trim();$('#plannerDriver').disabled=running||!!busy;
 launchButton.textContent=canvasDraft?'运行正式版本':planningSession?.stage==='confirmed'?'检查并运行':'运行工作流';
 launchButton.disabled=running||plannerBusy;
}
function renderPlannerPanel(){
 const panel=$('#runner');panel.classList.add('chatPanel');panel.setAttribute('aria-label','编排对话');
 if(!$('#chatMessages')){
  panel.innerHTML='<div class="runnerHead"><span class="paneHeading">'+I.sparkles+'编排对话</span><button id="showRun" class="tryFlow">运行面板</button></div>'+
   '<div class="chatMessages" id="chatMessages" role="log" aria-label="流程编排消息"></div>'+
   '<form class="chatCompose" id="chatCompose"><label class="chatSrOnly" for="chatInput">描述目标或修改要求</label><textarea id="chatInput" rows="2" maxlength="6000" placeholder="描述目标，或告诉我想改哪一步…" aria-keyshortcuts="Enter"></textarea>'+
   '<div class="composeTools"><button type="button" class="chatConnect" id="chatConnect">'+I.plug+'</button><select id="plannerDriver" aria-label="规划 CLI"></select><div class="grow"></div>'+
   '<button type="button" id="plannerLaunch" class="planSecondary">运行工作流</button><button class="chatSend" id="chatSend" aria-label="发送消息">'+I['arrow-right']+'</button></div></form>';
  $('#showRun').onclick=()=>openPanel('run');$('#chatConnect').onclick=()=>cliSettings();$('#plannerLaunch').onclick=launch;
  const input=$('#chatInput');input.value=plannerText;
  input.oninput=()=>{plannerText=input.value;updatePlannerControls()};
  input.onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing&&e.keyCode!==229){e.preventDefault();if(!$('#chatSend').disabled)sendPlannerMessage(input.value)}};
  $('#chatCompose').onsubmit=e=>{e.preventDefault();if(!$('#chatSend').disabled)sendPlannerMessage(input.value)};
  $('#plannerDriver').onchange=e=>{plannerDriverChoice=e.target.value};
 }
 updatePlannerEngine();paintPlannerMessages();
}
function newPlannerWorkspace(id){
  const available=readyTemplateClis();
  if(id==='read-only-pool'){
   const [cli]=pickRoleClis(available,1);
   const flow=createCliDesign(),[start,end]=flow.nodes;
   const worker=Object.assign(cliStep(cli,'只读检查工人','根据当前池项的 description 检查项目，返回带路径的简短结论。'),{
    permission:'read-only',delivery:'single',fields:[def('result','string','检查结论')],
   });
   const pool=Object.assign(control('pool'),{
    worker:worker.id,items:[{description:'检查项目 README'}, {description:'检查测试入口'}, {description:'检查构建配置'}],
   });
   const incomplete=control('end');
   end.name='全部成功';incomplete.name='包含失败项';
   end.deliver=incomplete.deliver=pool.id+'.results';
   flow.name=cliStarters[id].title;
   flow.goal='按清单检查项目，按输入顺序交付每项检查结论与失败原因。';
   flow.nodes=[start,pool,worker,end,incomplete];
   flow.edges=[edge(start.id,pool.id),
    {...edge(pool.id,end.id,'equals','0'),field:'failedCount'},
    {...edge(pool.id,incomplete.id,'gte','1'),field:'failedCount'}];
   arrange(flow);
   return flow;
  }
  if(id==='agent-consultation'){
   const flow=createReadOnlyAuditDesign(available);
   const reviewer=flow.nodes.find(node=>node.type==='agent');
   const cli=available.find(candidate=>candidate!==reviewer.cli)??reviewer.cli;
   const consultant=Object.assign(cliStep(cli,'咨询 Agent','提供针对审查问题的只读建议。'),{permission:'read-only'});
   flow.name=cliStarters[id].title;
   reviewer.prompt='只读了解项目结构。用 knotu_ask 向咨询 Agent 提一个与任务有关的问题，收到回答后结合证据提交报告。';
   flow.nodes.push(consultant);
   flow.channels=[{id:key(),from:reviewer.id,to:consultant.id,kinds:['ask'],maxCalls:3}];
   arrange(flow);
   return flow;
  }
  if(id==='clarify-audit'){
   const flow=createReadOnlyAuditDesign(available);
   const reviewer=flow.nodes.find(node=>node.type==='agent');
   flow.name=cliStarters[id].title;
   reviewer.allowAskUser=true;
   reviewer.prompt='请先向用户确认审查的目录或问题，再按回答只读检查并提交报告。';
   return flow;
  }
  if(id==='code-audit')return createReadOnlyAuditDesign(available);
  if(id==='discussion')return createDiscussionDesign();
  if(id==='leader')return createLeaderDesign();
  if(id==='human-approval')return createHumanApprovalDesign();
  if(id==='code-review')return createCodeReviewDesign(false);
  if(id==='code-parallel')return createCodeReviewDesign(true);
  if(id==='dynamic-read'||id==='dynamic-write'){
   const writable=id==='dynamic-write';
   const [supervisor,reviewer]=pickRoleClis(available,2,{preferDistinctReviewer:writable});
   const goal=writable?'根据任务材料修复指定问题，通过独立审核后交付结果分支。':'只读梳理项目的入口、模块边界和测试策略，交付综合报告。';
   return {...KnotuCore.dynamicTeamGraph({goal,supervisor,reviewer:writable?reviewer:undefined,allowedClis:available,limit:60}),uid:key()};
  }
  const flow=createCliDesign(),starter=cliStarters[id];
  if(starter?.request)flow.starterId=id;
  if(starter?.name)flow.name=starter.name;
  sessionStorage.setItem('knotu.panel.'+flow.uid,'chat');
  return flow;
}
async function openQuestionExample(){
  const url=new URL(location.href);
  if(url.searchParams.get('example')!=='question-review')return;
  url.searchParams.delete('example');history.replaceState(null,'',url.pathname+url.search);
  const id=readDesigns().find(entry=>entry.starterId==='question-review')?.id;
  if(id&&id!==graph.uid)return openSavedDesign(id);
  if(!id)return activateDesign(newPlannerWorkspace('question-review'));
  openPanel('chat');
}
