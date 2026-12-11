const planScopes={'read-only':'只读调查','worktree':'临时隔离 worktree','result-branch':'发布结果分支','current-branch':'直接修改当前工作区'};
const planPermissions={'read-only':'只读','workspace-write':'工作区内可写','workspace-write-no-shell':'可改工作区（禁用终端）'};
const planApprovals={none:'不需要人工审批','before-publish':'发布前人工审批',custom:'自定义审批位置'};
const planStageLabels={queued:'等待 CLI 槽位',running:'正在规划',failed:'规划失败',cancelled:'已取消',interrupted:'服务重启中断',conflict:'草稿需要合并'};
const runStageLabels={running:'处理中',waiting:'等待委托',done:'已完成',failed:'失败',paused:'已暂停',interrupted:'已中断',cancelled:'已取消'};
let intentForm,questionForm;
const planOptions=(choices,chosen)=>Object.entries(choices).map(([id,name])=>'<option value="'+esc(id)+'" '+(id===chosen?'selected':'')+'>'+esc(name)+'</option>').join('');
function planCard(title,icon,body,kind=''){
 const card=document.createElement('section');
 card.className='planningCard '+kind;
 card.innerHTML='<div class="planCardHead">'+(I[icon]||I.workflow)+'<h3>'+title+'</h3></div>'+body;
 return card;
}
function planButton(title,handler,primary=false){
 const button=document.createElement('button');
 button.type='button';button.textContent=title;button.className=primary?'planPrimary':'planSecondary';button.onclick=handler;
 return button;
}
function planActions(card,...buttons){
 const actions=document.createElement('div');actions.className='planActions';actions.append(...buttons);card.append(actions);
}
function clarifyCard(turn,interactive){
 const output=turn.output;
 if(questionForm?.id!==turn.id&&interactive)questionForm={id:turn.id,answers:{},free:''};
 const values=interactive?questionForm:{answers:{},free:''};
 const card=planCard('先确认这些信息','circle-help',output.questions.map((q,i)=>
  '<fieldset><legend>'+esc(q.text)+'</legend><div class="planChoices">'+q.options.map((name,j)=>
   '<label><input type="radio" name="'+turn.id+'-'+i+'" value="'+j+'" '+(values.answers[i]===j?'checked ':'')+(interactive?'':'disabled')+'><span>'+esc(name)+'</span></label>').join('')+'</div></fieldset>').join('')+
  (interactive?'<label class="planFree">自由补充<textarea rows="2" maxlength="4200" placeholder="例如还需要哪些材料">'+esc(values.free)+'</textarea></label>':''),'clarifyCard');
 if(!interactive)return card;
 const send=planButton('发送回答',()=>{
  const lines=output.questions.flatMap((q,i)=>Object.hasOwn(values.answers,i)?[q.text+' '+q.options[values.answers[i]]]:[]);
  if(values.free.trim())lines.push(values.free.trim());
  sendPlannerMessage(lines.join('\n').slice(0,6000));
 },true);
 const update=()=>{send.disabled=!Object.keys(values.answers).length&&!values.free.trim()};
 card.querySelectorAll('fieldset').forEach((group,i)=>group.onchange=e=>{values.answers[i]=Number(e.target.value);update()});
 card.querySelector('textarea').oninput=e=>{values.free=e.target.value;update()};
 planActions(card,send,planButton('按推荐默认直接给出方案',()=>sendPlannerMessage('',true)));
 update();return card;
}
function restateCard(restatement,interactive,revision,completion){
 const source=restatement;
 if(interactive&&(intentForm?.revision!==revision||intentForm.sessionId!==planningSession?.id))
  intentForm={revision,sessionId:planningSession?.id,scope:source.scope,roles:structuredClone(source.roles),
   approved:false,open:source.roles.some(role=>role.permission!=='read-only')||source.scope!=='read-only',execution:'fixed',
   humanApproval:source.humanApproval??'none'};
 const values=completion?.values||(interactive?intentForm:{scope:source.scope,roles:source.roles,open:false,humanApproval:source.humanApproval??'none'});
 const choices=role=>completion?.roles.get(role.id);
 const clis=role=>Object.fromEntries((choices(role)?.options.cli.map(option=>option.id)??readyTemplateClis())
  .map(id=>[id,cliTools[id]?.title??id]));
 const scopes=Object.fromEntries(Object.entries(planScopes).filter(([id])=>completion?
  completion.scope.options.includes(id):cliHost?.gitWorkspace||!['worktree','result-branch'].includes(id)));
 const policy=role=>Object.fromEntries(Object.entries(planPermissions).filter(([id])=>{
  const offered=choices(role)?.options.cli.find(option=>option.id===role.cli)?.permissions;
  return id==='read-only'||values.scope!=='read-only'&&(completion?offered?.includes(id):
   cliDescriptor(role.cli)?.permissions.some(option=>option.id===id&&option.available));
 }));
 const short=source.summary&&source.changes?.length;
 const card=planCard(completion?'补全信息':'确认需求','clipboard-list',
  (completion?'<p role="status">'+esc(completion.error)+'</p>':short?'<p class="planGoal">'+esc(source.summary)+'</p><ul>'+source.changes.map(item=>'<li>'+esc(item)+'</li>').join('')+'</ul>':
  '<p class="planGoal">'+esc(source.goal)+'</p><dl><dt>交付物</dt><dd>'+esc(source.deliverable)+'</dd><dt>验收</dt><dd>'+esc(source.acceptance)+'</dd></dl>')+
  '<label class="planScope">读写与发布范围'+(interactive?'<select data-plan-scope>'+planOptions(scopes,values.scope)+'</select>':'<strong>'+esc(planScopes[values.scope])+'</strong>')+'</label>'+
  '<label class="planScope">运行中人工审批'+(interactive?'<select data-plan-approval>'+
   planOptions(planApprovals,values.humanApproval)+'</select>':'<strong>'+esc(planApprovals[values.humanApproval])+'</strong>')+'</label>'+
  (source.teamSuggestion?'<div class="planAssumptions"><b>建议：动态团队</b><p>'+esc(source.teamSuggestion.reason)+'</p>'+
    (interactive?'<label>编排方式<select data-plan-execution>'+planOptions({fixed:'固定步骤',dynamic:'动态团队'},values.execution)+'</select></label>':'')+'</div>':'')+
  (source.assumptions.length?'<div class="planAssumptions"><b>待确认的假设</b><ul>'+source.assumptions.map(p=>'<li>'+esc(p)+'</li>').join('')+'</ul></div>':'')+
  '<details '+(values.open?'open':'')+'><summary>分工与执行上限 <span>'+source.roles.length+' 个角色</span></summary>'+
  values.roles.map((role,i)=>'<div class="planRole"><b>'+esc(role.name)+'</b><p>'+esc(role.responsibility)+'</p>'+
   (interactive?'<div class="planRoleSettings">'+(completion?'<label>节点类型<select data-role-type="'+i+'">'+
    planOptions(Object.fromEntries(choices(role).options.nodeType.map(id=>[id,'Agent 节点'])), 'agent')+'</select></label>':'')+
   '<label>CLI<select data-role-cli="'+i+'">'+planOptions(clis(role),role.cli)+'</select></label>'+
   '<label>权限<select data-role-permission="'+i+'">'+planOptions(policy(role),role.permission)+'</select></label></div>':
   '<small>'+esc(cliTools[role.cli]?.title)+' · '+esc(planPermissions[role.permission])+'</small>')+'</div>').join('')+
  '<small>最多 '+source.bounds.limit+' 个工作流步骤'+(source.bounds.maxReworks?' · 返工最多 '+source.bounds.maxReworks+' 轮':'')+'</small></details>'+
  '<div class="planGrant" '+(!interactive||values.scope==='read-only'?'hidden':'')+'><label><input type="checkbox" '+(values.approved?'checked':'')+'> <span></span></label></div>',
  completion?'intentCompletionCard':'restateCard');
 if(!interactive)return card;
 const grant=card.querySelector('.planGrant'),submit=planButton(completion?'确认补全并生成草稿':'确认需求，生成草稿',()=>{
  const roles=values.roles.filter(role=>role.permission!=='read-only').map(({id,cli,permission})=>({id,cli,permission}));
  const teamWriter=values.execution==='dynamic'&&values.scope==='result-branch'?'supervisor':undefined;
  planningAction('confirm-intent',{overrides:{scope:values.scope,roles:values.roles,execution:values.execution,humanApproval:values.humanApproval},
   approval:values.scope==='read-only'?undefined:{scope:values.scope,roles,...(teamWriter?{teamWriter}:{})}});
 },true);
 const update=()=>{
  grant.hidden=values.scope==='read-only';
  const writing=values.roles.filter(role=>role.permission!=='read-only');
  const dynamic=values.execution==='dynamic', validScope=!dynamic||values.scope==='read-only'||values.scope==='result-branch';
  grant.querySelector('span').textContent=validScope?'我授权'+planScopes[values.scope]+
    (dynamic&&!grant.hidden?' · 允许主管招募可写成员':writing.length?' · '+writing.map(role=>role.name).join('、'):''):
    '可写动态团队请选择“发布结果分支”。';
  submit.disabled=!validScope||(!grant.hidden&&!values.approved)||values.roles.some(role=>!clis(role)[role.cli]);
 };
 const resetGrant=()=>{values.approved=false;grant.querySelector('input').checked=false;update()};
 const updatePermissions=(i)=>{
  const role=values.roles[i],choices=policy(role);
  if(!choices[role.permission])role.permission='read-only';
  card.querySelector('[data-role-permission="'+i+'"]').innerHTML=planOptions(choices,role.permission);
 };
 card.querySelector('details').ontoggle=e=>{values.open=e.target.open};
 card.querySelector('[data-plan-scope]').onchange=e=>{values.scope=e.target.value;values.roles.forEach((_role,i)=>updatePermissions(i));resetGrant()};
 card.querySelector('[data-plan-approval]').onchange=e=>{values.humanApproval=e.target.value;update()};
 const execution=card.querySelector('[data-plan-execution]');
 if(execution)execution.onchange=e=>{values.execution=e.target.value;resetGrant()};
 for(const select of card.querySelectorAll('[data-role-cli]'))select.onchange=()=>{
  const i=Number(select.dataset.roleCli);values.roles[i].cli=select.value;updatePermissions(i);resetGrant();
 };
 for(const select of card.querySelectorAll('[data-role-permission]'))select.onchange=()=>{
  values.roles[Number(select.dataset.rolePermission)].permission=select.value;resetGrant();
 };
 grant.querySelector('input').onchange=e=>{values.approved=e.target.checked;update()};
 planActions(card,submit,...(completion?[planButton('取消补全',()=>{intentCompletion=null;paintPlannerMessages()})]:[]));
 update();return card;
}
function approvalCompletionCard(issue,message,apply,cancel){
 const choices=Object.fromEntries(issue.options.map(id=>[id,planApprovals[id]]));
 const card=planCard('补全信息','clipboard-list','<p role="status">'+esc(message)+'</p>'+
  '<label class="planScope">审批策略<select>'+planOptions(choices,issue.recommended)+'</select></label>','approvalCompletionCard');
 const choice=card.querySelector('select');
 planActions(card,planButton('确认补全并生成草稿',()=>apply(choice.value),true),planButton('取消补全',cancel));
 return card;
}
function outlineCard(turn,interactive){
 const { notes,walkthrough,merged }=turn.output;
 const card=planCard('草稿结构','workflow',
  (walkthrough||notes?'<p>'+esc(walkthrough||notes)+'</p>':'')+(merged?'<p>已合并正式画布中的并行编辑。</p>':'')+
  (interactive?'<p>在画布中查看或调整节点和连线，然后确认结构。</p>':''),
  'outlineCard');
 if(interactive)planActions(card,planButton('查看草稿',showCanvasDraft),planButton('确认结构',confirmPlanningStructure,true));
 return card;
}
function waitingForMeeting(run,owner){
 return run?.meetings?.some(meeting=>(!owner||meeting.ownerId===owner)&&['queued','running'].includes(meeting.status));
}
function teamBudgetPanel(run,team){
 const section=document.createElement('div');section.className='teamBudgetStatus';
 const lines=document.createElement('p');
 const owner=run.nodeProgress?.find(node=>node.id===team.ownerNode)?.name??team.ownerNode;
 lines.textContent=owner+' · 已用 '+Math.ceil(team.activeElapsedSeconds)+' / '+team.maxWallTimeSeconds+' 秒 · '+
  team.dispatches+' / '+team.maxDispatches+' 次派发';
 section.append(lines);
 if(run.status==='paused'&&!run.cleanup?.length&&team.exhausted){
  const wall=team.exhausted==='wall_time';
  section.append(planButton(wall?'追加 15 分钟并继续':'追加 10 次派发并继续',()=>resumeRun({
   ownerNode:team.ownerNode,...(wall?{addWallTimeSeconds:900}:{addDispatches:10}),
  })));
 }
 return section;
}
function waitLabel(run,nodeId){
 const reasons=nodeId?[run.waitReasons?.[nodeId]]:Object.values(run.waitReasons??{});
 if(reasons.includes('approval'))return '等待人工审批';
 if(reasons.includes('human'))return '等待用户回答';
 if(reasons.includes('meeting')||waitingForMeeting(run,nodeId))return '等待讨论结论';
 if(reasons.includes('ask'))return '等待咨询答复';
 if(reasons.includes('submission'))return '等待恢复原会话补交';
 if(reasons.includes('delegation'))return '等待委托结果';
 if(reasons.includes('serial'))return '串行等待前序完成';
 if(reasons.includes('merge'))return '等待其余步骤完成后合并';
 return '等待恢复';
}
let approvalDraftRun;
const approvalDrafts=new Map();
function frozenApprovalSummary(summary){
 const box=document.createElement('div');
 let frozen;
 try{frozen=JSON.parse(summary)}catch{
  const legacy=document.createElement('pre');legacy.textContent=summary??'';box.append(legacy);return box;
 }
 for(const [key,title] of [['inputs','输入字段'],['incoming','上游交付']]){
  if(!frozen?.[key]||typeof frozen[key]!=='object')continue;
  const entries=Object.entries(frozen[key]);
  if(!entries.length)continue;
  const heading=document.createElement('h4');heading.textContent=title;
  const list=document.createElement('dl');list.className='approvalFields';
  for(const [name,value] of entries){
   const field=document.createElement('dt'),data=document.createElement('dd');
   field.textContent=name;
   if(value?.kind==='git-commit'||value?.kind==='file')data.textContent=value.sha??value.path??'已绑定产物';
   else data.textContent=typeof value==='object'?JSON.stringify(value,null,2):String(value??'');
   list.append(field,data);
  }
  box.append(heading,list);
 }
 if(frozen?.contextSummary){
  const title=document.createElement('h4'),text=document.createElement('p');
  title.textContent='上游摘要';text.textContent=frozen.contextSummary;box.append(title,text);
 }
 return box;
}
function approvalCards(run){
 if(approvalDraftRun!==run.id){approvalDraftRun=run.id;approvalDrafts.clear()}
 return (run.interactions??[]).filter(request=>request.kind!=='question').map(request=>{
  const draft=approvalDrafts.get(request.id)??{comment:'',pending:false,error:''};
  if(request.status==='open')approvalDrafts.set(request.id,draft);else approvalDrafts.delete(request.id);
  const {snapshot,candidate,answer}=request;
  const state=request.status==='open'?'等待人工审批':request.status==='cancelled'?'审批已取消':
   answer?.decision==='approve'?'已批准':'已驳回';
  const card=planCard(state,'clipboard-list','','approvalCard');
  card.dataset.humanRequest=request.id;card.tabIndex=-1;
  const heading=document.createElement('p');heading.className='approvalTitle';heading.textContent=snapshot.title;card.append(heading);
  const version=document.createElement('small');version.textContent='正式版本 v'+run.versionNumber+' · 第 '+snapshot.round+' 轮';card.append(version);
  if(snapshot.instructions){const instructions=document.createElement('p');instructions.textContent=snapshot.instructions;card.append(instructions)}
  if(candidate){
   const sha=document.createElement('code');sha.className='approvalSha';sha.textContent=candidate.sha;card.append(sha);
   const button=planButton('查看候选 diff',()=>openApprovalDiff(run,request));card.append(button);
  }
  const details=document.createElement('details');details.open=request.status==='open';
  const label=document.createElement('summary');label.textContent='冻结摘要';
  const context=frozenApprovalSummary(snapshot.summary);
  const binding=document.createElement('small');
  binding.textContent=['运行 '+request.runId,'版本 '+request.versionId,'令牌 '+request.tokenId,
   ...(candidate?['产物 '+candidate.id]:[]),...(request.outputRevision!=null?['决定版本 '+request.outputRevision]:[])].join('\n');
  details.append(label,context);card.append(details);
  const identity=document.createElement('details'),identityLabel=document.createElement('summary');
  identityLabel.textContent='详情';identity.append(identityLabel,binding);card.append(identity);
  if(answer){
   const audit=document.createElement('p');audit.textContent=(request.actor==='local-operator'?'本机操作员':request.actor??'')+
    ' · '+new Date(request.decidedAt).toLocaleString('zh-CN')+(answer.comment?'\n'+answer.comment:'');card.append(audit);
  }
  if(request.status!=='open')return card;
  const comment=document.createElement('textarea');comment.rows=2;comment.maxLength=3000;comment.value=draft.comment;
  const commentLabel=document.createElement('label');commentLabel.append('审批意见（可选）',comment);card.append(commentLabel);
  comment.oninput=()=>{draft.comment=comment.value};
  const error=document.createElement('p');error.setAttribute('role','status');error.textContent=draft.error;card.append(error);
  const paused=run.status==='paused';
  const blocked=paused&&(run.interactionResumeBlocked??(run.interactionResumeBlocked===null?'':'继续运行后可提交审批决定。'));
  const reject=planButton(paused?'继续并退回':'驳回',()=>submit('reject'));
  const approve=planButton(paused?'继续并批准':'批准',()=>submit('approve'),true);
  const sync=()=>{
   comment.disabled=reject.disabled=approve.disabled=draft.pending||(paused?Boolean(blocked):run.status!=='running');
   error.textContent=draft.error||blocked||'';
  };
  sync();planActions(card,reject,approve);
  async function submit(decision){
   if(approve.disabled)return;
   draft.pending=true;draft.error='';error.textContent='';sync();
   try{
    await cliApi('runs/'+run.id+'/interactions/'+request.id,'POST',{expectedRevision:request.revision,decision,comment:draft.comment,
     ...(paused?{resume:true}:{})});
   }catch(failure){draft.error=failure.message}
   finally{
    draft.pending=false;error.textContent=draft.error;sync();
    try{
     const refreshed=await cliApi('runs/'+run.id);
     if(currentRun?.id===run.id){
      applyRun(refreshed);
      if(panelView==='run')renderRunner();
     }
    }catch{}
   }
  }
  return card;
 });
}
async function openApprovalDiff(run,request){
 openDialog('候选 diff','<p role="status" data-diff-status>正在读取登记候选的差异…</p><code class="approvalSha"></code><pre class="approvalDiff" tabindex="0" aria-label="只读候选差异"></pre>');
 const status=dlg.querySelector('[data-diff-status]'),sha=dlg.querySelector('.approvalSha'),diff=dlg.querySelector('.approvalDiff');
 sha.textContent=request.candidate.sha;
 try{
  const result=await cliApi('runs/'+run.id+'/interactions/'+request.id+'/diff');
  if(result.sha!==request.candidate.sha)throw Error('候选版本已变化，请刷新运行。');
  status.textContent='只读差异 · 基准 '+result.base;diff.textContent=result.diff||'此候选与基准没有文件差异。';
 }catch(error){status.textContent=error.message}
}
const questionDrafts=new Map();
function questionCards(run,sessionId){
 const requests=(run?.interactions??[]).filter(item=>item.kind==='question'&&(!sessionId||item.sessionId===sessionId));
 return requests.map(request=>{
  const pending=request.status==='open';
  const card=planCard(pending?'等待用户回答':request.status==='cancelled'?'提问已取消':'已回答',
   'circle-help','','approvalCard questionCard');
  card.dataset.humanRequest=request.id;card.tabIndex=-1;
  const from=document.createElement('small');
  from.textContent=request.snapshot.title+' · 第 '+request.sequence+' 个问题';
  const question=document.createElement('p');question.className='userQuestion';question.textContent=request.snapshot.question;
  card.append(from,question);
  if(!pending){
   questionDrafts.delete(request.id);
   if(request.answer){
    const audit=document.createElement('p');audit.textContent=request.answer.answer;
    card.append(audit);
   }
   return card;
  }
  const draft=questionDrafts.get(request.id)??{text:'',pending:false,error:''};
  questionDrafts.set(request.id,draft);
  const locked=request.answerable===false||!['running','paused'].includes(run.status);
  const input=document.createElement('textarea');
  input.rows=2;input.maxLength=3000;input.value=draft.text;
  const label=document.createElement('label');label.append('回答',input);
  const options=document.createElement('div');options.className='questionOptions';
  for(const option of request.snapshot.options){
   const button=planButton(option,()=>{input.value=option;updateAnswer();input.focus()});
   options.append(button);
  }
  const error=document.createElement('p');error.setAttribute('role','status');
  const paused=run.status==='paused';
  const blocked=paused&&run.interactionResumeBlocked!==null;
  const send=planButton(paused?'保存回答':'发送回答',()=>submit(false),!paused);
  const resume=paused?planButton('继续并回答',()=>submit(true),true):null;
  const sync=()=>{
   input.disabled=locked||draft.pending;
   for(const button of options.children){
    button.disabled=input.disabled;button.setAttribute('aria-pressed',String(button.textContent===draft.text));
   }
   send.disabled=input.disabled||!draft.text.trim();
   if(resume)resume.disabled=send.disabled||blocked;
   error.textContent=draft.error||(locked?'继续运行后可回答。':paused?
    [run.interactionResumeBlocked,'保存后，继续运行时才发送给 Agent。'].filter(Boolean).join(' '):'');
  };
  function updateAnswer(){draft.text=input.value;sync()}
  input.oninput=updateAnswer;
  if(options.children.length)card.append(options);
  card.append(label,error);planActions(card,send,...(resume?[resume]:[]));sync();
  async function submit(continueRun){
   if((continueRun?resume:send).disabled)return;
   draft.pending=true;draft.error='';sync();
   try{
    await cliApi('runs/'+run.id+'/interactions/'+request.id,'POST',{expectedRevision:request.revision,answer:draft.text,
     ...(continueRun?{resume:true}:{})});
   }catch(failure){draft.error=failure.message}
   finally{
    draft.pending=false;sync();
    try{
     if(currentRun?.id===run.id){
      applyRun(await cliApi('runs/'+run.id));
      if(panelView==='run')renderRunner();
     }
     void refreshSessionPanel();
    }catch{}
   }
  }
  return card;
 });
}
function consultationCards(run){
 return (run.consultations??[]).map(item=>{
  const labels={queued:'咨询排队中',running:'咨询进行中',done:'咨询已完成',failed:'咨询失败',interrupted:'咨询已中断',cancelled:'咨询已取消'};
  const card=planCard(labels[item.status]??'Agent 咨询','message-circle','','approvalCard consultationCard');
  const members=Object.fromEntries((run.members??[]).map(node=>[node.id,node]));
  const source=find(item.from)??members[item.from],target=find(item.to)??members[item.to];
  const flow=document.createElement('small');
  flow.textContent=(source?.name??item.from)+' → '+(target?.name??item.to);
  const question=document.createElement('p');question.textContent=item.question;
  card.append(flow,question);
  if(item.result?.answer||item.result?.error){
   const response=document.createElement('p');response.textContent=item.result.answer??item.result.error;card.append(response);
  }
  if(item.sessionId&&target)card.append(planButton('查看咨询会话',
   ()=>openNodeSession({...target,dynamic:!find(item.to)},item.sessionId)));
  return card;
 });
}
function poolCards(run){
 const labels={queued:'排队',running:'执行中',done:'成功',failed:'失败',refused:'拒绝',
  interrupted:'待重试',quota:'等待额度',cancelled:'已取消'};
 return (run.pools??[]).map(pool=>{
  const title=find(pool.nodeId)?.name??'只读任务池';
  const success=pool.items.filter(item=>item.status==='done').length;
  const failures=pool.items.filter(item=>item.status==='failed'||item.status==='refused').length;
  const working=pool.items.filter(item=>item.status==='running').length;
  const totals=pool.status==='active'?'处理中 '+working+' / '+pool.maxConcurrent:
   pool.status==='cancelled'?'已取消':'已汇总';
  return planCard(esc(title),'layers','<p class="runReason">'+esc(totals+' · 共 '+pool.items.length+' 项 · 成功 '+success+' · 失败或拒绝 '+failures)+'</p>'+
   '<ol class="planRunNodes">'+pool.items.map(item=>{
    const name=item.label??item.taskId??'池项 '+(item.index+1);
    const detail=item.error??(item.output?Object.values(item.output).map(value=>typeof value==='string'?value:JSON.stringify(value)).join(' · '):'');
    return '<li><div><b>'+esc(name)+'</b><span class="runBadge '+esc(item.status)+'">'+esc(labels[item.status])+
     '</span></div><small>'+esc('尝试 '+item.attempts+' 次'+(detail?' · '+detail:''))+'</small></li>';
   }).join('')+'</ol>','poolCard');
 });
}
function projectConfigDetails(snapshot,scope={}){
 const actions={added:'新增',modified:'修改',removed:'删除'};
 return (snapshot.issue?'<p>'+esc(snapshot.issue)+'</p>':'')+
  (snapshot.reconciliationPending?'<p>写入进程已结束，等待重新扫描项目配置。可使用受限模式运行只读步骤。</p>':'')+
  (snapshot.inFlight?'<p>有回合正在写入共享工作区。写入结束后才能信任当前配置。</p>':'')+
  (snapshot.restrictedNodes?.length?'<p>受限模式会阻止以下可写或运行测试的步骤</p><ul>'+
    snapshot.restrictedNodes.map(node=>'<li>'+esc(node.name+' · '+node.cli)+'</li>').join('')+'</ul>':'')+
  (snapshot.changes?.length?'<ul>'+snapshot.changes.map(item=>{
   const preview=[item.from,item.to].some(entry=>entry&&entry[1]!=='link');
   const query=new URLSearchParams({path:item.path,revision:snapshot.revision,...scope});
   return '<li>'+esc(actions[item.change]+' '+item.path)+
    (preview&&!snapshot.inFlight?'<details data-config-preview="'+esc(query.toString())+'"><summary>查看内容差异</summary><div></div></details>':'')+'</li>';
  }).join('')+'</ul>':'');
}
function bindConfigPreviews(){
 for(const details of dlg.querySelectorAll('[data-config-preview]'))details.ontoggle=async()=>{
  if(!details.open||details.dataset.loaded)return;
  const body=details.querySelector('div');
  details.dataset.loaded='true';
  try{
   const preview=await cliApi('config-preview?'+details.dataset.configPreview);
   const item=(label,value)=>typeof value==='string'?'<h4>'+label+'</h4><pre>'+esc(value)+'</pre>':'';
   body.innerHTML=item('变更前',preview.before)+item('变更后',preview.after)||'<p>当前磁盘上没有可预览的版本。</p>';
  }catch(error){body.textContent=error.message;delete details.dataset.loaded;}
 };
}
async function chooseRunProjectConfig(config){
 if(!config?.requiresDecision)return {};
 return new Promise(resolve=>{
  openDialog('运行前确认项目配置','<div class="launchConfigDetails">'+projectConfigDetails(config)+'</div>'+
   '<p>信任当前配置允许 CLI 载入项目设置、hooks 和 MCP。外部链接可能引用工作区之外的配置。</p>');
  bindConfigPreviews();
  const close=()=>resolve(null);
  dlg.addEventListener('close',close,{once:true});
  const choose=mode=>{
   dlg.removeEventListener('close',close);
   dlg.close();
   resolve({projectConfigRevision:config.revision,projectConfigMode:mode});
  };
  const trust=planButton('信任当前状态并运行',()=>choose('trust'));
  trust.disabled=Boolean(config.inFlight||config.incomplete);
  if(config.reconciliationPending){
   const rescan=planButton('重新扫描',async()=>{
    rescan.disabled=true;
    const region=dlg.querySelector('.launchConfigDetails');
    try{
     const preflight=await cliApi('workflows/'+graph.uid+'/preflight?refresh=1','POST',{});
     if(!region?.isConnected)return;
     config=preflight.projectConfig;
     region.innerHTML=projectConfigDetails(config);
     bindConfigPreviews();
     trust.disabled=Boolean(config.inFlight||config.incomplete);
     if(!config.reconciliationPending)rescan.remove();
    }catch(error){if(region?.isConnected)region.textContent=error.message;}
    finally{rescan.disabled=false;}
   });
   dlg.append(rescan);
  }
  dlg.append(planButton('使用受限模式运行',()=>choose('restricted'),true),trust);
 });
}
function projectConfigCard(run){
 if(!run.projectConfigWarning||run.status==='done')return null;
 const card=planCard('项目配置已变化','lock','<p>'+esc(run.projectConfigWarning)+'</p>');
 card.append(planButton('查看并确认项目配置',async()=>{
  try{
   const path='runs/'+run.id+'/trust-project-config';
   const snapshot=await cliApi(path);
   openDialog('确认项目配置','<p>选择本次运行是否信任当前共享工作区配置。</p>'+projectConfigDetails(snapshot,{run:run.id}));
   bindConfigPreviews();
   const choose=mode=>{dlg.close();changeRun(path,{mode,revision:snapshot.revision})};
   const trust=planButton('信任当前状态',()=>choose('trust'));
   trust.disabled=Boolean(snapshot.inFlight||snapshot.incomplete);
   dlg.append(planButton('使用受限模式',()=>choose('restricted'),true),trust);
  }catch(error){report(error.message)}
 }));
 return card;
}
function runCard(run){
 const details=run.waitingSharedWorkspace?'等待共享工作区':run.reason||
  (run.waiting?.length?(waitLabel(run)):run.status==='done'?'已完成 '+run.count+' 步':'');
 const label={running:'运行中',paused:'已暂停',done:'已结束'}[run.status]||run.status;
 const card=planCard('运行 · '+label,'activity','<p class="runVersion">正式版本 v'+esc(run.versionNumber)+'</p>'+
  (details?'<p class="runReason">'+esc(details)+'</p>':'')+
  '<ul class="planRunNodes">'+(run.nodeProgress||[]).map(node=>{
   const live=runProgress.get(node.id), summary=live&&live.dispatchId===node.dispatchId&&live.seq>=node.seq?live.summary:node.summary;
   const status=node.status;
   const phase=status==='waiting'||!status&&run.waitReasons?.[node.id]?waitLabel(run,node.id):runStageLabels[status];
   return '<li><div><b>'+esc(node.name)+'</b><span class="runBadge '+esc(status||'queued')+'">'+esc(phase||'等待交接')+'</span></div>'+
    (summary?'<small>'+esc(summary)+'</small>':'')+'</li>';
  }).join('')+'</ul>'+
  (run.release?'<p class="planSha">已审核产物 <code>'+esc(run.release.sha.slice(0,12))+'</code></p>':''),'planRunCard');
 if(run.outputs?.length){
  const delivery=document.createElement('section');
  delivery.className='runDelivery report';
  delivery.innerHTML='<h4>交付结果</h4>'+run.outputs.map(item=>'<article>'+reportMarkup(item)+'</article>').join('');
  card.append(delivery);
 }
 const config=projectConfigCard(run);
 if(config)card.append(config);
 const scheduled=autoResumeCard(run);
 card.append(...questionCards(run),...approvalCards(run),...consultationCards(run),...poolCards(run));
 if(run.usage)card.append(usageCard(run.usage));
 if(scheduled)card.append(scheduled);
 for(const meeting of run.meetings??[])card.append(teamMeetingCard(run,meeting));
 for(const team of run.teams??[])card.append(teamBudgetPanel(run,team));
 const actions=[];
 if(run.status==='running')actions.push(planButton('暂停',stopRun));
 if(run.status==='paused'){
  actions.push(run.reworkExhausted?planButton('以审核未通过结束',finishRejectedRun):planButton('继续',resumeRun));
  if(!run.cleanup?.length)actions.push(planButton('终止运行',terminateRun));
 }
 if(run.status==='done'&&run.members?.length)actions.push(planButton('提取团队模板',()=>extractTeamTemplate(run)));
 actions.push(planButton(run.release?'查看 diff / 合并':'查看运行详情',()=>{sideTab='result';openPanel('run')}));
 planActions(card,...actions);return card;
}
function usageLine(usage){
 const n=value=>Number(value??0).toLocaleString('zh-CN');
 const {tokens={},costUsd,costStatus}=usage;
 return '未缓存输入 '+n(tokens.uncached)+' · 缓存读取 '+n(tokens.cache_read)+' · 缓存创建 '+n(tokens.cache_write)+
  ' · 输出 '+n(tokens.output)+' · 成本 '+(costUsd==null?'未知':(costStatus==='partial'?'部分报价，':'估算 ')+
    'USD '+Number(costUsd).toLocaleString('zh-CN',{maximumFractionDigits:6}));
}
function usageCard(usage){
 const entries=(groups,names)=>Object.entries(groups??{}).map(([id,item])=>
  '<dt>'+esc(names[id]??id)+'</dt><dd>'+esc(usageLine(item))+'</dd>').join('');
 const names=Object.fromEntries(graph.nodes.map(node=>[node.id,node.name]));
 const html=entries(usage.byCli,Object.fromEntries(Object.entries(cliTools).map(([id,tool])=>[id,tool.title])))+
  entries(usage.byNode,names)+entries(Object.fromEntries(Object.entries(usage.bySource??{}).filter(([id])=>id!=='dispatch')),
   {planning:'规划',deep:'深度检测'});
 return planCard('用量与成本','activity','<p>'+esc(usage.measured?usageLine(usage):'暂无已测用量 · 成本未知')+'</p>'+
  (html?'<details><summary>查看用量分组</summary><dl>'+html+'</dl></details>':''),'runUsageCard');
}
function teamMeetingCard(run,meeting){
 const label={queued:'等待讨论',running:'讨论进行中',done:'讨论结论',abstained:'讨论结束 · 全部弃权',
  withdrawn:'讨论结束 · 成员已退出',budget:'讨论结束 · 预算已耗尽',deadline:'讨论结束 · 已到期',cancelled:'讨论已取消'}[meeting.status];
 const members=new Map(run.members.map(member=>[member.id,member.name]));
 const {round,transcript,conclusion}=meeting.state;
 return planCard(label,'workflow','<p>'+esc(meeting.topic)+'</p><small>第 '+round+' / '+meeting.maxRounds+' 轮 · '+
  meeting.members.length+' 位成员</small>'+(conclusion?'<div class="teamConclusion">'+esc(conclusion)+'</div>':'')+
  (transcript.length?'<details><summary>查看发言</summary><ul>'+transcript.map(item=>
    '<li><b>'+esc(members.get(item.node)||'成员')+'</b> · 第 '+item.round+' 轮 · '+esc(item.position)+'</li>').join('')+'</ul></details>':''),'teamMeetingCard');
}
