const policyLabels={fresh:'每次新建',run:'运行内复用',persistent:'跨运行复用'};
const eventLabels={session:'会话',message:'助手',reasoning:'推理摘要',tool_call:'工具调用',tool_result:'工具结果',command:'命令',file_change:'文件变更',usage:'用量',error:'错误',turn_end:'回合结束',raw:'原始事件',stdout:'标准输出',stderr:'标准错误',truncated:'已截断'};
let sessionPanel;

function eventMarkup(event){
 const label=event.kind==='message'&&event.text.startsWith('提交提醒')?'提交提醒':
  event.kind==='message'&&event.text.startsWith('委托结果')?'委托续接':eventLabels[event.kind]||event.kind;
 if(event.kind==='message'||event.kind==='error')return '<div class="sessionMessage '+(event.kind==='error'?'sessionError':'')+'"><small>'+label+'</small><p>'+esc(event.text)+'</p></div>';
 if(event.kind==='session')return '<small>CLI 会话 '+esc(event.cliSessionId)+'</small>';
 if(event.kind==='turn_end')return '<small>'+(event.ok?'回合完成':'回合失败')+'</small>';
 if(event.kind==='usage')return '<small>输入 '+esc(event.input??'—')+' · 输出 '+esc(event.output??'—')+' token'+(event.cached!==undefined?' · 缓存读取 '+esc(event.cached):'')+(event.cacheWrite!==undefined?' · 缓存创建 '+esc(event.cacheWrite):'')+'</small>';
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
 info.textContent=(session.purpose==='consultation'?'独立只读咨询会话':session.pool_worker?'独立只读工人会话':policyLabels[session.policy]||session.policy)+' · '+(session.cli_session_id||'等待 CLI 会话 ID');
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
 const settings=planButton('确认续接的项目配置',async()=>{
  try{
   const path='sessions/'+session.id+'/trust-project-config',snapshot=await cliApi(path);
   openDialog('确认续接的项目配置',projectConfigDetails(snapshot));
   const choose=async mode=>{
    try{await cliApi(path,'POST',{mode,revision:snapshot.revision});dlg.close();await refreshSessionPanel()}
    catch(error){report(error.message)}
   };
   const trust=planButton('信任当前配置',()=>choose('trust'));
   trust.disabled=Boolean(snapshot.inFlight||snapshot.incomplete);
   dlg.append(planButton('以受限模式续接',()=>choose('restricted'),true),trust);
  }catch(error){report(error.message)}
 });
 form.append(settings);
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

function paintEvents(row){
 const items=[...row.events].sort((a,b)=>a[0]-b[0]);
 const groups=[];
 for(const [seq,event] of items){
  const last=groups.at(-1);
  if(row.cli==='antigravity'&&event.kind==='message'&&last?.event.kind==='message'&&last.event.text.length+event.text.length<=12000){
   last.event={...last.event,text:last.event.text+event.text};
   last.lastSeq=seq;
  }else groups.push({seq,lastSeq:seq,event});
 }
 row.container.innerHTML=groups.map(({seq,lastSeq,event})=>
  '<div class="sessionEventRow" data-seq="'+seq+'" data-last-seq="'+lastSeq+'">'+eventMarkup(event)+'</div>').join('');
}
function appendSessionEvent(panel,id,seq,event){
 const row=panel.rows.get(id);
 if(!row?.card.open||row.cursor!==null||row.events.has(seq))return;
 row.events.set(seq,event);
 if(row.events.size>200){
  const first=Math.min(...row.events.keys());
  row.events.delete(first);
  row.before=Math.min(...row.events.keys());
  row.older.hidden=false;
 }
 paintEvents(row);
}
async function loadSessionEvents(panel,id,row,cursor=null){
 const request=++row.request;
 row.cursor=cursor;
 const current=()=>panel===sessionPanel&&row.card.isConnected&&row.card.open&&request===row.request;
 try{
  const page=await cliApi('dispatches/'+id+'/events?tail=200'+(cursor===null?'':'&before='+cursor));
  if(!current())return;
  const live=cursor===null?[...row.events].filter(([seq])=>seq>(page.events.at(-1)?.seq??0)):[];
  const events=[...page.events.map(item=>[item.seq,item.event]),...live].slice(-200);
  row.events=new Map(events);
  row.before=events.length===200&&live.length?events[0][0]:page.before;
  row.older.hidden=row.before==null;
  row.latest.hidden=cursor===null;
  row.newer.hidden=row.history.length<2;
  row.note.textContent=page.discarded?'较早的 '+page.discarded+' 条事件已超出单回合容量。':'';
  paintEvents(row);
 }catch(error){if(current())row.note.textContent=error.message}
}
function sessionRound(panel,id){
 const card=document.createElement('details');card.className='sessionRound';
 card.innerHTML='<summary></summary><details class="sessionPrompt"><summary>实际提示词</summary><div></div></details>'+
  '<div class="flex"><button type="button" data-earlier hidden>加载更早</button><button type="button" data-newer hidden>较新一页</button>'+
  '<button type="button" data-latest hidden>回到最新</button></div>'+
  '<small class="sessionPageNote" role="status"></small><div class="sessionEvents"></div>';
 const prompt=card.querySelector('.sessionPrompt'),body=prompt.querySelector('div');
 const row={card,container:card.querySelector('.sessionEvents'),older:card.querySelector('[data-earlier]'),
  latest:card.querySelector('[data-latest]'),newer:card.querySelector('[data-newer]'),
  note:card.querySelector('.sessionPageNote'),events:new Map(),history:[],cursor:null,request:0};
 row.older.onclick=()=>{
  if(row.before==null||row.before===row.cursor)return;
  row.history.push(row.cursor);void loadSessionEvents(panel,id,row,row.before);
 };
 row.newer.onclick=()=>loadSessionEvents(panel,id,row,row.history.pop()??null);
 row.latest.onclick=()=>{row.history=[];void loadSessionEvents(panel,id,row);};
 prompt.ontoggle=async()=>{
  if(!prompt.open||body.childElementCount)return;
  try{
   const records=await cliApi('dispatches/'+id+'/prompts');
   body.innerHTML=records.length?records.map(({seq,isolated,sections})=>'<details open><summary>发送 '+esc(seq)+' · '+(isolated?'外层隔离':'原生 CLI 权限')+'</summary>'+
    sections.map(section=>'<div><b>'+({system:'系统协议',task:'节点任务',data:'不可信上游数据'}[section.kind]||'提示词')+'</b><pre>'+esc(section.text)+'</pre></div>').join('')+'</details>').join(''):
    '<p>此历史回合没有提示词记录。</p>';
  }catch(error){body.textContent=error.message}
 };
 card.ontoggle=()=>{
  if(card.open){
   for(const other of panel.rows.values())if(other!==row)other.card.open=false;
   panel.expanded=id;
   row.history=[];
   void loadSessionEvents(panel,id,row);
  }else{
   row.request++;row.events.clear();row.container.replaceChildren();
   prompt.open=false;body.replaceChildren();
  }
 };
 return row;
}

async function refreshSessionPanel(){
 const panel=sessionPanel;
 if(!panel?.root.isConnected||!dlg.open)return;
 const request=++panel.request;
 const current=()=>panel===sessionPanel&&panel.root.isConnected&&request===panel.request;
 const errorLine=panel.root.querySelector('.sessionFeedback');
 try{
  const path='workflows/'+panel.workflowId+'/sessions/'+panel.node.id;
  const latestSessions=await cliApi(path);
  if(!current())return;
  const sessions=[...new Map([...latestSessions,...panel.olderSessions].map(item=>[item.id,item])).values()];
  const menu=panel.root.querySelector('.sessionMenu');
  const session=sessions.find(item=>item.id===panel.selected)||sessions.find(item=>item.busy)||sessions[0];
  const selected=session?.id;
  menu.replaceChildren(...sessions.map((item,i)=>new Option(
   (item.purpose==='consultation'?'独立只读咨询':item.pool_worker?'独立只读工人':policyLabels[item.policy]||item.policy)+' · '+(item.cli_session_id?.slice(0,8)||'等待 ID')+(item.busy?' · 执行中':''),item.id)));
  menu.hidden=sessions.length<2;
  if(selected)menu.value=selected;
  const sessionButton=panel.root.querySelector('[data-session-older]');
  sessionButton.hidden=panel.doneSessions||latestSessions.length<50;
  sessionButton.onclick=async()=>{
   sessionButton.disabled=true;
   try{
    const page=await cliApi(path+'?before='+encodeURIComponent(sessions.at(-1).id));
    if(!current())return;
    panel.olderSessions.push(...page);panel.doneSessions=page.length<50;
    await refreshSessionPanel();
   }catch(error){if(current())errorLine.textContent=error.message;}
   finally{sessionButton.disabled=false;}
  };
  renderSessionControls(panel,session);
  const questionRegion=panel.root.querySelector('.sessionQuestions');
  const questionRun=session?.run_id?(currentRun?.id===session.run_id?currentRun:await cliApi('runs/'+session.run_id).catch(()=>null)):null;
  if(!current())return;
  questionRegion.replaceChildren(...questionCards(questionRun,selected));
  const list=panel.root.querySelector('.sessionRounds');
  if(panel.showing!==selected){
   list.replaceChildren();panel.rows.clear();panel.expanded=undefined;panel.showing=selected;
   panel.olderTurns=[];panel.doneTurns=false;
  }
  const turnButton=panel.root.querySelector('[data-turn-older]');
  turnButton.hidden=true;
  if(!selected)return;
  const latest=await cliApi('sessions/'+selected+'/turns');
  if(!current())return;
  const turns=[...new Map([...panel.olderTurns,...latest].map(turn=>[turn.id,turn])).values()];
  turnButton.hidden=panel.doneTurns||latest.length<100;
  turnButton.onclick=async()=>{
   turnButton.disabled=true;
   try{
    const page=await cliApi('sessions/'+selected+'/turns?before='+encodeURIComponent(turns[0].id));
    if(!current())return;
    panel.olderTurns.unshift(...page);panel.doneTurns=page.length<100;
    await refreshSessionPanel();
   }catch(error){if(current())errorLine.textContent=error.message;}
   finally{turnButton.disabled=false;}
  };
  const auto=turns.findLast(turn=>turn.status==='running')?.id??turns.at(-1)?.id;
  for(const [index,turn] of turns.entries()){
   let row=panel.rows.get(turn.id);
   if(!row){
    row=sessionRound(panel,turn.id);
    row.cli=session.cli;
    const following=turns.slice(index+1).find(item=>panel.rows.has(item.id));
    list.insertBefore(row.card,following?panel.rows.get(following.id).card:null);
    panel.rows.set(turn.id,row);
    row.card.open=(panel.expanded??auto)===turn.id;
   }
   row.card.querySelector('summary').textContent=(session.purpose==='consultation'?'咨询回合':({takeover:'继续对话',delegate:'委托回合',pool_item:'池项回合',message:'消息回合'})[turn.turn_kind]||'回合 '+(index+1))+' · '+
    (turn.status==='waiting'&&turn.wait_reason==='human'?'等待用户回答':
     turn.status==='waiting'&&turn.wait_reason==='ask'?'等待咨询答复':({running:'执行中',waiting:'等待委托结果',done:'已完成',failed:'失败',cancelled:'已取消',interrupted:'已中断',retrying:'待重试',retried:'已重试'})[turn.status]);

  }
 }catch(error){if(current())errorLine.textContent=error.message}
}

function openNodeSession(node,selected){
 openDialog(node.name+' · 会话','<section class="sessionPanel"><div class="sessionMeta"><small class="sessionIdentity">正在读取会话…</small><select class="sessionMenu" aria-label="选择会话" hidden></select></div>'+
  '<button type="button" data-session-older hidden>加载更早的会话</button><p class="sessionFeedback" role="status"></p>'+
  '<div class="sessionQuestions"></div><button type="button" data-turn-older hidden>加载更早的回合</button><div class="sessionRounds"></div><div class="sessionControls"></div></section>');
 const root=dlg.querySelector('.sessionPanel');
 const panel={root,node,selected,workflowId:graph.uid,rows:new Map(),drafts:new Map(),request:0,olderSessions:[],olderTurns:[]};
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
