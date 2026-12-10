const policyLabels={fresh:'每次新建',run:'运行内复用',persistent:'跨运行复用'};
const eventLabels={session:'会话',message:'助手',reasoning:'推理摘要',tool_call:'工具调用',tool_result:'工具结果',command:'命令',file_change:'文件变更',usage:'用量',error:'错误',turn_end:'回合结束',raw:'原始事件',stdout:'标准输出',stderr:'标准错误',truncated:'已截断'};
let sessionPanel;

function eventMarkup(event){
 const label=event.kind==='message'&&event.text.startsWith('提交提醒')?'提交提醒':
  event.kind==='message'&&event.text.startsWith('委托结果')?'委托续接':eventLabels[event.kind]||event.kind;
 if(event.kind==='message'||event.kind==='error')return '<div class="sessionMessage '+(event.kind==='error'?'sessionError':'')+'"><small>'+label+'</small><p>'+esc(event.text)+'</p></div>';
 if(event.kind==='session')return '<small>CLI 会话 '+esc(event.cliSessionId)+'</small>';
 if(event.kind==='turn_end')return '<small>'+(event.ok?'回合完成':'回合失败')+'</small>';
 if(event.kind==='usage')return '<small>输入 '+esc(event.input??'—')+' · 输出 '+esc(event.output??'—')+' token'+(event.cached?' · 缓存 '+esc(event.cached):'')+'</small>';
 const value=event.text??event.value??event.output??event.input??event.changes??event;
 const detail=event.name??event.command??(event.kind==='tool_result'&&event.id?.startsWith('weave_')?event.id:'');
 const content=event.kind==='command'?event.command+(event.output?'\n'+event.output:'')+(event.exitCode!==undefined?'\n退出码 '+event.exitCode:''):
  typeof value==='string'?value:JSON.stringify(value,null,2);
 return '<details class="sessionEvent"><summary>'+esc(label)+(detail?' · '+esc(String(detail).slice(0,90)):'')+'</summary><pre>'+esc(content)+'</pre></details>';
}

function renderSessionControls(panel,session){
 const controls=panel.root.querySelector('.sessionControls');
 controls.replaceChildren();
 const editing=document.createElement('button');editing.type='button';editing.textContent='编辑步骤';editing.disabled=running;
 editing.onclick=()=>editCliStep(panel.node);
 if(!panel.node.dynamic)controls.append(editing);
 const info=panel.root.querySelector('.sessionIdentity');
 if(!session){info.textContent='尚无执行回合';return}
 info.textContent=(policyLabels[session.policy]||session.policy)+' · '+(session.cli_session_id||'等待 CLI 会话 ID');
 if(!session.canTakeOver){
  const note=document.createElement('small');note.textContent=running||session.busy?'任务执行中不可接管':'当前会话未开放接管';
  const actions=document.createElement('div');actions.className='flex';
  actions.innerHTML='<button type=button disabled>继续对话</button><button type=button disabled>在终端打开</button>';
  controls.append(actions,note);return;
 }
 const form=document.createElement('form');
 form.className='sessionResume';
 form.innerHTML='<label>继续对话<textarea name="prompt" maxlength="24000" required></textarea></label><button type=submit class=dark>发送</button><small role=status></small>';
 const draft=panel.drafts.get(session.id);
 if(draft)form.elements.prompt.value=draft;
 form.elements.prompt.oninput=()=>panel.drafts.set(session.id,form.elements.prompt.value);
 form.onsubmit=async event=>{
  event.preventDefault();
  const prompt=form.elements.prompt.value.trim();if(!prompt)return;
  const submit=form.querySelector('button'),note=form.querySelector('[role=status]');submit.disabled=true;
  try{
   await cliApi('sessions/'+session.id+'/takeover','POST',{prompt});
   panel.drafts.delete(session.id);
   await refreshSessionPanel();
  }catch(error){note.textContent=error.message;submit.disabled=false}
 };
 const terminal=document.createElement('details');
 terminal.className='sessionEvent';
 terminal.innerHTML='<summary>在终端打开</summary><pre>'+esc(session.terminal)+'</pre><button type=button>复制命令</button>'+
  (session.policy==='persistent'?'<p>终端里的对话会成为下次运行的上下文。</p>':'')+
  (session.providerConfigured?'<p>终端续接将使用本机登录。</p>':'');
 terminal.querySelector('button').onclick=async event=>{
  const button=event.currentTarget;
  try{await navigator.clipboard.writeText(session.terminal);button.textContent='已复制'}
  catch{button.textContent='请选择并复制上方命令'}
 };
 controls.append(form);
 if(session.terminal)controls.append(terminal);
}

function appendSessionEvent(panel,dispatchId,seq,event){
 const rows=panel.rows.get(dispatchId);
 if(!rows||rows.seen.has(seq))return;
 rows.seen.add(seq);
 rows.events.set(seq,event);
 const last=rows.container.lastElementChild;
 if(!last||Number(last.dataset.seq)<seq){
  rows.container.insertAdjacentHTML('beforeend','<div class="sessionEventRow" data-seq="'+seq+'">'+eventMarkup(event)+'</div>');
 }else{
  rows.container.innerHTML=[...rows.events].sort((a,b)=>a[0]-b[0]).map(([n,event])=>
   '<div class="sessionEventRow" data-seq="'+n+'">'+eventMarkup(event)+'</div>').join('');
 }
}

async function refreshSessionPanel(){
 const panel=sessionPanel;
 if(!panel?.root.isConnected||!dlg.open)return;
 const request=++panel.request;
 const current=()=>panel===sessionPanel&&panel.root.isConnected&&request===panel.request;
 const errorLine=panel.root.querySelector('.sessionFeedback');
 try{
  const sessions=await cliApi('workflows/'+graph.uid+'/sessions/'+panel.node.id);
  if(!current())return;
  const menu=panel.root.querySelector('.sessionMenu');
  const session=sessions.find(item=>item.id===panel.selected)||sessions.find(item=>item.busy)||sessions[0];
  const selected=session?.id;
  menu.replaceChildren(...sessions.map((item,i)=>new Option(
   (policyLabels[item.policy]||item.policy)+' · '+(item.cli_session_id?.slice(0,8)||'等待 ID')+(item.busy?' · 执行中':''),item.id)));
  menu.hidden=sessions.length<2;
  if(selected)menu.value=selected;
  renderSessionControls(panel,session);
  const list=panel.root.querySelector('.sessionRounds');
  if(panel.showing!==selected){list.replaceChildren();panel.rows.clear();panel.showing=selected}
  if(!selected)return;
  const turns=await cliApi('sessions/'+selected+'/turns');
  if(!current())return;
  for(const [index,turn] of turns.entries()){
   let row=panel.rows.get(turn.id);
   if(!row){
    const card=document.createElement('details');card.className='sessionRound';
    card.open=turn.status==='running'||index===turns.length-1;
    card.innerHTML='<summary></summary><div class="sessionEvents"></div>';
    list.append(card);
    row={card,container:card.querySelector('.sessionEvents'),seen:new Set(),events:new Map()};
    panel.rows.set(turn.id,row);
   }
   row.card.querySelector('summary').textContent=(({takeover:'继续对话',delegate:'委托回合',message:'消息回合'})[turn.turn_kind]||'回合 '+(index+1))+' · '+
    ({running:'执行中',waiting:'等待委托结果',done:'已完成',failed:'失败',cancelled:'已取消',interrupted:'已中断',retrying:'待重试',retried:'已重试'})[turn.status];
   let after=0;
   while(row.seen.has(after+1))after++;
   const events=await cliApi('dispatches/'+turn.id+'/events?after='+after);
   if(!current())return;
   events.forEach(item=>appendSessionEvent(panel,turn.id,item.seq,item.event));
   if(events.length===500){
    const more=await cliApi('dispatches/'+turn.id+'/events?after='+events.at(-1).seq);
    if(current())more.forEach(item=>appendSessionEvent(panel,turn.id,item.seq,item.event));
   }
  }
 }catch(error){if(current())errorLine.textContent=error.message}
}

function openNodeSession(node){
 openDialog(node.name+' · 会话','<section class="sessionPanel"><div class="sessionMeta"><small class="sessionIdentity">正在读取会话…</small><select class="sessionMenu" aria-label="选择会话" hidden></select></div><p class="sessionFeedback" role="status"></p><div class="sessionRounds"></div><div class="sessionControls"></div></section>');
 const root=dlg.querySelector('.sessionPanel');
 const panel={root,node,rows:new Map(),drafts:new Map(),request:0};
 sessionPanel=panel;
 root.querySelector('.sessionMenu').onchange=event=>{panel.selected=event.target.value;void refreshSessionPanel()};
 void refreshSessionPanel();
}
window.addEventListener('weave:session-refresh',()=>void refreshSessionPanel());
window.addEventListener('weave:turn-event',event=>{
 const panel=sessionPanel,update=event.detail;
 if(!panel?.root.isConnected||!dlg.open)return;
 if(update.type==='output'&&panel.showing===update.sessionId)appendSessionEvent(panel,update.dispatchId,update.seq,update.event);
 if(update.type==='dispatch'&&update.dispatch.node_key===panel.node.id)void refreshSessionPanel();
});
