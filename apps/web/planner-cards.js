const planScopes={'read-only':'只读调查','worktree':'临时隔离 worktree','result-branch':'发布结果分支','current-branch':'直接修改当前工作区'};
const planPermissions={'read-only':'只读','workspace-write':'工作区内可写','workspace-write-no-shell':'可改工作区（禁用终端）'};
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
function restateCard(restatement,interactive,revision){
 const source=restatement;
 if(interactive&&intentForm?.revision!==revision)intentForm={revision,scope:source.scope,roles:structuredClone(source.roles),approved:false,open:false};
 const values=interactive?intentForm:{scope:source.scope,roles:source.roles,open:false};
 const clis=Object.fromEntries(enabledCliIds().filter(id=>cliHost?.tools[id]).map(id=>[id,cliTools[id].title]));
 const scopes=Object.fromEntries(Object.entries(planScopes).filter(([id])=>cliHost?.gitWorkspace||!['worktree','result-branch'].includes(id)));
 const policy=(role)=>Object.fromEntries(Object.entries(planPermissions).filter(([id])=>
  id==='read-only'||values.scope!=='read-only'&&(id==='workspace-write-no-shell'?role.cli==='claude':role.cli!=='claude'||cliHost?.capabilities?.claude?.sandbox?.available!==false)));
 const short=source.summary&&source.changes?.length;
 const card=planCard('确认需求','clipboard-list',
  (short?'<p class="planGoal">'+esc(source.summary)+'</p><ul>'+source.changes.map(item=>'<li>'+esc(item)+'</li>').join('')+'</ul>':
  '<p class="planGoal">'+esc(source.goal)+'</p><dl><dt>交付物</dt><dd>'+esc(source.deliverable)+'</dd><dt>验收</dt><dd>'+esc(source.acceptance)+'</dd></dl>')+
  '<label class="planScope">读写与发布范围'+(interactive?'<select data-plan-scope>'+planOptions(scopes,values.scope)+'</select>':'<strong>'+esc(planScopes[values.scope])+'</strong>')+'</label>'+
  (source.assumptions.length?'<div class="planAssumptions"><b>待确认的假设</b><ul>'+source.assumptions.map(p=>'<li>'+esc(p)+'</li>').join('')+'</ul></div>':'')+
  '<details '+(values.open?'open':'')+'><summary>分工与执行上限 <span>'+source.roles.length+' 个角色</span></summary>'+
  values.roles.map((role,i)=>'<div class="planRole"><b>'+esc(role.name)+'</b><p>'+esc(role.responsibility)+'</p>'+
   (interactive?'<div class="planRoleSettings"><label>CLI<select data-role-cli="'+i+'">'+planOptions(clis,role.cli)+'</select></label>'+
   '<label>权限<select data-role-permission="'+i+'">'+planOptions(policy(role),role.permission)+'</select></label></div>':
   '<small>'+esc(cliTools[role.cli]?.title)+' · '+esc(planPermissions[role.permission])+'</small>')+'</div>').join('')+
  '<small>最多 '+source.bounds.limit+' 个工作流步骤'+(source.bounds.maxReworks?' · 返工最多 '+source.bounds.maxReworks+' 轮':'')+'</small></details>'+
  '<div class="planGrant" '+(!interactive||values.scope==='read-only'?'hidden':'')+'><label><input type="checkbox" '+(values.approved?'checked':'')+'> <span></span></label></div>',
  'restateCard');
 if(!interactive)return card;
 const grant=card.querySelector('.planGrant'),submit=planButton('确认需求，生成草稿',()=>{
  const roles=values.roles.filter(role=>role.permission!=='read-only').map(({id,cli,permission})=>({id,cli,permission}));
  planningAction('confirm-intent',{overrides:{scope:values.scope,roles:values.roles},approval:values.scope==='read-only'?undefined:{scope:values.scope,roles}});
 },true);
 const update=()=>{
  grant.hidden=values.scope==='read-only';
  const writing=values.roles.filter(role=>role.permission!=='read-only');
  grant.querySelector('span').textContent='我授权'+planScopes[values.scope]+(writing.length?' · '+writing.map(role=>role.name).join('、'):'');
  submit.disabled=(!grant.hidden&&!values.approved)||values.roles.some(role=>!clis[role.cli]);
 };
 const resetGrant=()=>{values.approved=false;grant.querySelector('input').checked=false;update()};
 const updatePermissions=(i)=>{
  const role=values.roles[i],choices=policy(role);
  if(!choices[role.permission])role.permission='read-only';
  card.querySelector('[data-role-permission="'+i+'"]').innerHTML=planOptions(choices,role.permission);
 };
 card.querySelector('details').ontoggle=e=>{values.open=e.target.open};
 card.querySelector('[data-plan-scope]').onchange=e=>{values.scope=e.target.value;values.roles.forEach((_role,i)=>updatePermissions(i));resetGrant()};
 for(const select of card.querySelectorAll('[data-role-cli]'))select.onchange=()=>{
  const i=Number(select.dataset.roleCli);values.roles[i].cli=select.value;updatePermissions(i);resetGrant();
 };
 for(const select of card.querySelectorAll('[data-role-permission]'))select.onchange=()=>{
  values.roles[Number(select.dataset.rolePermission)].permission=select.value;resetGrant();
 };
 grant.querySelector('input').onchange=e=>{values.approved=e.target.checked;update()};
 planActions(card,submit);update();return card;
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
function runCard(run){
 const details=run.waitingSharedWorkspace?'等待共享工作区':run.reason||(run.waiting?.length?'等待委托结果':run.status==='done'?'已完成 '+run.count+' 步':'');
 const label={running:'运行中',paused:'已暂停',done:'已结束'}[run.status]||run.status;
 const card=planCard('运行 · '+label,'activity','<p class="runVersion">正式版本 v'+esc(run.versionNumber)+'</p>'+
  (details?'<p class="runReason">'+esc(details)+'</p>':'')+
  '<ul class="planRunNodes">'+(run.nodeProgress||[]).map(node=>{
   const live=runProgress.get(node.id), summary=live?.dispatchId===node.dispatchId&&live.seq>=node.seq?live.summary:node.summary;
   const status=node.status;
   return '<li><div><b>'+esc(node.name)+'</b><span class="runBadge '+esc(status||'queued')+'">'+esc(runStageLabels[status]||'等待交接')+'</span></div>'+
    (summary?'<small>'+esc(summary)+'</small>':'')+'</li>';
  }).join('')+'</ul>'+
  (run.release?'<p class="planSha">已审核产物 <code>'+esc(run.release.sha.slice(0,12))+'</code></p>':''),'planRunCard');
 const actions=[];
 if(run.status==='running')actions.push(planButton('暂停',stopRun));
 if(run.status==='paused')actions.push(planButton('继续',resumeRun));
 actions.push(planButton(run.release?'查看 diff / 合并':'查看运行详情',()=>{sideTab='result';openPanel('run')}));
 planActions(card,...actions);return card;
}
