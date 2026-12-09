const plannerInstructions=[
  '你是 Relay 的协作流程设计师。基于用户的当前画布和多轮对话设计工作流。你负责生成结构化图变更，不执行图中的任务。不要调用工具、读取文件或改写项目。用中文答复。',
  '根据这一次的目标自行设计分工、节点、字段和走向。用户给出具体示例并请你搭建时直接建图；明确要求解释时只回答问题。多人共用同一种 CLI 时，为不同职责创建独立节点，尊重用户指定的工具。',
  '有复审环节时，由复审模型根据实际成果和标准判定。返工者必须收到上一版成果、供核对的配套材料和具体意见，为这些输入分别用发布的变量绑定 first:false、rework:true。复审者只作判断时，其交付字段是判断和意见，不重写或复制成果。通过分支的 end.deliver 直接选原生产者本轮的 节点ID.字段名（允许祖先节点），保留已通过的原件。未指定外部目的地时，交付到 Relay 的结果面板。',
  '回复 JSON {"reply":"简短说明实际变更，或一个具体的澄清问题","change":{...}}。用户提问时可以只解释或澄清，此时 change 必须为 {}。目标清楚时直接构建可运行架构。可编排的执行工具为 codex、antigravity、claude（它们是 CLI）。若未指定工具，优先使用 installed 中的 CLI。每步根据用户任务定义输入、指令和具名交付字段。',
  'change 是补丁。修改当前画布时仅包含有变化的属性、节点或边，沿用 current 中已有 ID（包括 UUID），保持其他编辑。面对只有开始与结束的空白画布，或应要求新建流程，使用 reset:true 并给出 name、goal、完整 nodes 和 edges。可选顶层键只有 reset,name,goal,dispatch(pipeline/serial),limit,nodes,edges,removeNodes:[id],removeEdges:[{from,to}]。新增节点 ID 用简短的英文字母、数字和下划线。不要返回坐标。',
  '节点类型 start/cli/branch/join/loop/end。每个新 CLI 节点必须给出 id,type:"cli",cli,name,prompt,inputs,fields。prompt 写独立职责和判断标准。需要读取当次任务输入的节点要绑定 var.material 或由上游转交该内容。至少一个交付字段。fields:[{name,type,note,publish?}]，类型为 string/number/boolean/array/object。inputs:[{name,type,source,first:true,rework:true}]，first 和 rework 表示各轮是否必填。字段列表一旦提供便完整替换。可用 delivery:"stream" 逐项交付，默认 single。',
  '每条输入来源只能用直接上游已声明的 节点ID.字段名 或工作流变量。内置变量 var.goal:string、var.material:string、var.round:number、var.incoming:object。输出可用 publish 设置唯一的工作流变量名（不含 var. 前缀），再通过 var.变量名 传给后续或返工轮。首轮收不到的反馈、上一版应 first:false。start 的输出为 output:string、score:number、round:number。join 另外输出 messages:array。loop 另外输出 received:object。控制节点使用固定输出，不声明 fields。',
  '连线用 {from,to}，默认始终通过。可用 when:{op:"equals",field:"approved",value:"true"} 或分别指定 first 和 rework 两个条件对象。可选 op 为 always/never/equals/gte/lt/contains/round/custom。自定义条件例 {op:"custom",expr:"out.score >= 80 && out.approved == true"}。比较字段一定来自该连线起点已声明的字段。inputMap 可选，形如 {"下游已声明的输入名":"这个上游的同类型字段名"}。',
  '边的多对多字段映射用 fieldMap:{outputs:["题目","答案"],inputs:["审核材料"],links:[{source:"题目",target:"审核材料"},{source:"答案",target:"审核材料"}]}。两端必须是已声明的字段。多个来源按 outputs 顺序传递，文本分段拼接，对象按字段名收集，数组收集各项。数字 reducers 可选 sum/min/max/mean，布尔可选 all/any。修改现有 fieldMap 时保留其余连线。控制节点的输入保存在 fieldMap.messageFields，形如 [{name:"output",type:"string"}]。',
  '只保留一个 start，至少一个 end。可用 end.deliver="上游ID.字段名"。所有节点都从开始可达并有通往交付的路径。并行使用 branch 和 join（joinMode all 或 any），汇总任务从 join.messages 收两路结果。返工必须经过 type:"loop" 的节点；maxReworks 为非负整数，0 表示不限制返工轮数。检查者输出 approved:boolean、feedback:string 并保留成果；通过接 end，未通过接 loop，loop 连回工作者。整个流程的总步数上限默认 60。',
  '并行和返工组合使用时，返工回到汇合之后的修改步骤，或回到分派节点重新启动所有分支。等待全部的 join 在同一返工轮需要每条入边重新到达。返工经过 loop 时想读取早先的交付，使用上游已发布的变量，并保留本轮反馈。',
  '仅换执行工具的示例 change={"nodes":[{"id":"原有步骤ID","cli":"claude"}]}。只改返工上限示例 change={"nodes":[{"id":"原有循环ID","maxReworks":2}]}。如 inputs.repair 提供校验错误，请依据实际 current 重生成同一用户请求的完整修正版。'
].join('\n');
const chatStorage='relay.planner.v1.'+graph.uid;
const emptyChat={messages:[],draft:'',driver:'auto',pending:null,undo:null};
let plannerChat;
try{plannerChat={...emptyChat,...JSON.parse(localStorage.getItem(chatStorage)||'{}')}}catch{plannerChat={...emptyChat}}
if(plannerChat.driver!=='auto'&&!Object.hasOwn(cliTools,plannerChat.driver))plannerChat.driver='auto';
let plannerFlight=null,chatStorageFull=false;
let panelView=graph.engine==='cli'?(sessionStorage.getItem('relay.panel.'+graph.uid)||'chat'):'run';
function persistChat(){
  if(plannerChat.messages.length>48)plannerChat.messages=plannerChat.messages.slice(-48);
  try{
    localStorage.setItem(chatStorage,JSON.stringify(plannerChat));chatStorageFull=false;
    window.dispatchEvent(new CustomEvent('relay:history-change',{detail:{id:graph.uid}}));
  }
  catch{chatStorageFull=true}
}
function chatMessage(role,text,details={}){
  const m={id:key(),role,text,...details};plannerChat.messages.push(m);return m;
}
function openPanel(name){
  panelView=name;sessionStorage.setItem('relay.panel.'+graph.uid,name);mobilePane='task';renderRunner();updateMobile();
}
function plannerDriver(){
  if(!cliHost?.plannerVersion)return '';
  if(plannerChat.driver!=='auto')return cliHost.tools[plannerChat.driver]?plannerChat.driver:'';
  return Object.keys(cliTools).find(k=>cliHost.tools[k])||'';
}
function updatePlannerEngine(){
  const menu=$('#plannerDriver');if(!menu)return;
  const available=cliHost?.plannerVersion&&Object.keys(cliTools).find(k=>cliHost.tools[k]);
  menu.replaceChildren(new Option(available?'自动 · '+cliTools[available].title:'等待连接模型','auto'));
  if(cliHost?.plannerVersion)for(const [k,t] of Object.entries(cliTools))if(cliHost.tools[k])menu.add(new Option(t.title,k));
  if(![...menu.options].some(o=>o.value===plannerChat.driver))menu.add(new Option(cliTools[plannerChat.driver].title+' · 待连接',plannerChat.driver));
  menu.value=plannerChat.driver;
  const button=$('#chatConnect');button.classList.toggle('connected',!!available);
  button.title=cliHost?.plannerVersion?'本机工作区 · '+cliHost.workspace:'连接本机 CLI 进行自由编排';
  button.setAttribute('aria-label',button.title);
  const setup=$('#freePlanning');if(setup)setup.hidden=!!available;
}
function renderPlannerPanel(){
  const panel=$('#runner');panel.classList.add('chatPanel');panel.setAttribute('aria-label','编排对话');
  const oldList=$('#chatMessages'),oldTop=oldList?.scrollTop||0,nearEnd=!oldList||oldList.scrollHeight-oldList.clientHeight-oldTop<36;
  const typing=document.activeElement?.id==='chatInput';
  panel.innerHTML='<div class="runnerHead"><span class="paneHeading">'+I.sparkles+'编排对话</span><button id="showRun" class="tryFlow">'+I.play+'试运行</button></div>'+
    '<div class="chatMessages" id="chatMessages" role="log" aria-label="流程编排消息" aria-live="polite"></div>'+
    '<form class="chatCompose" id="chatCompose"><label class="chatSrOnly" for="chatInput">描述目标或修改要求</label><textarea id="chatInput" rows="2" maxlength="6000" placeholder="描述目标，或告诉我想改哪一步…" aria-keyshortcuts="Enter"></textarea>'+
    '<div class="composeTools"><button type="button" class="chatConnect" id="chatConnect">'+I.plug+'</button><select id="plannerDriver" aria-label="编排方式"></select><span class="grow"></span><button class="chatSend" id="chatSend" aria-label="发送消息" title="发送消息">'+I['arrow-right']+'</button></div></form>';
  const list=$('#chatMessages'),busy=!!plannerChat.pending;
  if(!plannerChat.messages.length){
    list.innerHTML='<section class="chatWelcome"><span class="chatMark">'+I.workflow+'</span><h2>你想搭建怎样的流程？</h2><p>描述目标，连接的模型会设计分工、交付字段和连线。</p><div class="chatExamples">'+['question-review','parallel'].map(id=>'<button data-example="'+id+'">'+I[cliStarters[id].icon]+'<span>'+cliStarters[id].title+'</span>'+I['chevron-right']+'</button>').join('')+'</div><button id="freePlanning" class="chatSetup">'+I.plug+'连接本机模型</button></section>';
    for(const b of list.querySelectorAll('[data-example]'))b.onclick=()=>sendPlannerMessage(cliStarters[b.dataset.example].request);
    $('#freePlanning').onclick=()=>cliSettings();
  }else for(const msg of plannerChat.messages){
    const row=document.createElement('article');row.className='chatMessage '+(msg.role==='user'?'userMessage':'replyMessage');
    const label=document.createElement('small');label.textContent=msg.role==='user'?'你':msg.driver||'Relay';
    const bubble=document.createElement('div');bubble.className='chatBubble';bubble.textContent=msg.text;row.append(label,bubble);
    if(msg.changes){
      const info=document.createElement('div');info.className='planReceipt';info.innerHTML=I.workflow;
      const counts=document.createElement('span');counts.textContent=msg.changes;info.append(counts);row.append(info);
      if(plannerChat.undo?.message===msg.id&&!busy){
        const back=document.createElement('button');back.textContent='撤销这次修改';back.onclick=undoChatChange;info.append(back);
      }
    }
    const last=msg===plannerChat.messages.at(-1);
    if(last&&!busy&&(msg.connect||msg.retry)){
      const actions=document.createElement('div');actions.className='chatActions';
      if(msg.connect){const c=document.createElement('button');c.textContent='连接本机 CLI';c.onclick=()=>cliSettings();actions.append(c)}
      if(msg.retry||msg.connect){const retry=document.createElement('button');retry.textContent=msg.retry?'重试':'继续上一条请求';retry.onclick=retryChat;actions.append(retry)}
      row.append(actions);
    }
    list.append(row);
  }
  if(busy){
    const state=document.createElement('div');state.className='chatWorking';state.setAttribute('role','status');
    const log=plannerChat.pending;state.textContent=log.waiting?'等待当前编辑窗口关闭…':log.suspended?'编排结果待接收':log.repairs?'正在校正字段与连线…':(cliTools[log.tool]?.title||'Relay')+' 正在编排…';
    if(log.suspended){const read=document.createElement('button');read.textContent='继续接收';read.onclick=resumePlanner;state.append(read)}
    list.append(state);
  }
  if(chatStorageFull){const note=document.createElement('small');note.textContent='浏览器存储空间不足，本次对话暂存在当前页面。';list.append(note)}
  $('#showRun').onclick=()=>openPanel('run');$('#chatConnect').onclick=()=>cliSettings();
  const input=$('#chatInput'),send=$('#chatSend');input.value=plannerChat.draft;input.disabled=running;
  const setSend=()=>{send.disabled=running||(!busy&&!input.value.trim());send.title=busy?'停止生成':'发送消息';send.setAttribute('aria-label',send.title);send.innerHTML=I[busy?'square':'arrow-right']};
  input.oninput=()=>{plannerChat.draft=input.value;persistChat();setSend()};
  input.onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing&&e.keyCode!==229){e.preventDefault();if(!busy&&input.value.trim())sendPlannerMessage(input.value)}};
  $('#chatCompose').onsubmit=e=>{e.preventDefault();if(busy)cancelPlanner();else sendPlannerMessage(input.value)};
  updatePlannerEngine();$('#plannerDriver').disabled=busy||running;
  $('#plannerDriver').onchange=e=>{plannerChat.driver=e.target.value;persistChat();updatePlannerEngine()};
  setSend();if(typing&&!running)input.focus({preventScroll:true});
  list.scrollTop=nearEnd?list.scrollHeight:oldTop;
}
function repaintChat(){if(graph.engine==='cli'&&panelView==='chat')renderPlannerPanel()}
function retryChat(){
  const user=plannerChat.messages.slice().reverse().find(m=>m.role==='user');
  if(user)sendPlannerMessage(user.text,true);
}
function revisionText(flow){return JSON.stringify([flow.uid,architectureView(flow),flow.material])}
async function revisionId(text){
  const buf=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf),n=>n.toString(16).padStart(2,'0')).join('');
}
function currentCanvasMatches(text){
  if(revisionText(graph)!==text||running)return false;
  try{const saved=JSON.parse(localStorage.getItem(designKey(graph.uid)));return !saved||revisionText(saved)===text}catch{return false}
}
async function commitChatReply(result,pending){
  planObject(result,'编排回复');
  const reply=planText(result.reply,'编排回复',10000),change=planObject(result.change,'变更');
  const author={driver:pending.label,job:pending.job};
  if(!Object.keys(change).length){chatMessage('assistant',reply,author);return}
  if(dlg.open&&dlg.querySelector('form')){
    pending.waiting=true;repaintChat();
    while(dlg.open&&dlg.querySelector('form')&&plannerChat.pending===pending)await new Promise(resolve=>setTimeout(resolve,200));
    pending.waiting=false;if(plannerChat.pending!==pending)return;
  }
  const before=structuredClone(graph),baseText=revisionText(before);
  if(await revisionId(baseText)!==pending.base||!currentCanvasMatches(baseText))throw new CanvasChanged();
  if(plannerChat.pending!==pending)return;
  const next=compilePlan(before,change);
  if(revisionText(next)===baseText){chatMessage('assistant',reply,author);return}
  const nextStamp=await revisionId(revisionText(next));
  if(plannerChat.pending!==pending)return;
  if(!currentCanvasMatches(baseText))throw new CanvasChanged();
  const label=next.nodes.filter(n=>n.type==='cli').length+' 个 CLI 步骤 · '+next.edges.length+' 条连线';
  rememberDesign();graph=next;
  try{save()}catch(error){graph=before;previousDesigns.pop();save();throw error}
  lastResult=null;badgesDone.clear();
  const msg=chatMessage('assistant',reply,{...author,changes:label});
  plannerChat.undo={message:msg.id,before,after:nextStamp};
  shell();draw();
  if(change.reset||before.nodes.length!==next.nodes.length||before.edges.length!==next.edges.length||change.removeEdges?.length)requestAnimationFrame(refitViewport);
}
class CanvasChanged extends Error{constructor(){super('编排期间画布已发生变化。可以根据最新画布重试。')}}
async function undoChatChange(){
  const previous=plannerChat.undo;if(!previous||running||plannerChat.pending)return;
  const text=revisionText(graph);
  if(await revisionId(text)!==previous.after||!currentCanvasMatches(text)){
    chatMessage('system','画布已有后续修改。请描述要撤回的步骤。');plannerChat.undo=null;
  }else{
    const layout=new Map(graph.nodes.map(n=>[n.id,[n.x,n.y]]));
    const before=structuredClone(previous.before);
    // A text-only edit should preserve any subsequent manual placement.
    if(before.edges.map(e=>e.id).join()===graph.edges.map(e=>e.id).join())for(const n of before.nodes)if(layout.has(n.id))[n.x,n.y]=layout.get(n.id);
    rememberDesign();graph=before;save();lastResult=null;badgesDone.clear();plannerChat.undo=null;
    chatMessage('system','已恢复到这次对话修改前的流程。');shell();draw();requestAnimationFrame(refitViewport);
  }
  persistChat();repaintChat();
}
function chatHistory(pending){
  const messages=plannerChat.messages,at=messages.findLastIndex(m=>m.id===pending.userId);
  return messages.slice(0,at).filter(m=>m.role==='user'||m.role==='assistant').slice(-20).map(({role,text})=>({role,text}));
}
function plannerBody(p,repair){
  const inputs={request:p.text,current:architectureView(graph),history:chatHistory(p),installed:Object.keys(cliTools).filter(k=>cliHost?.tools[k])};
  if(repair)inputs.repair=repair;
  return {id:p.job,cli:p.tool,task:plannerInstructions,inputs,fields:[def('reply','string','对用户的说明'),def('change','object','流程图补丁或空对象')],round:1,stream:false,cursor:'',sequence:1};
}
async function collectPlannerJob(p,submit,repair){
  const path='jobs/'+p.job;
  let job=submit?await cliApi('plans','POST',plannerBody(p,repair)):await cliApi(path);
  while(plannerChat.pending===p&&job.status==='running'){await new Promise(r=>setTimeout(r,450));if(plannerChat.pending!==p)break;job=await cliApi(path)}
  if(plannerChat.pending!==p){if(job.status==='running')cliApi(path,'DELETE').catch(()=>{});return}
  if(job.status!=='done')throw Error(job.error||'编排任务已停止');
  return job.output;
}
async function processPlanner(p,restore=false){
  if(plannerFlight)return;
  plannerFlight=p;p.suspended=false;
  try{
    if(!restore){
      try{cliHost=await cliApi('status')}catch(error){cliHost=null;throw error}finally{paintCliConnection()}
      if(plannerChat.pending!==p)return;
      p.tool=plannerDriver();
      if(!p.tool)throw Error(!cliHost?.plannerVersion?'请在本机工作区下载新版连接器并重新配对。':'当前工作区没有可用的所选 CLI。请连接已安装该模型 CLI 的工作区。');
      p.label=cliTools[p.tool].title;
    }
    if(plannerChat.pending!==p)return;
    if(!cliPair)throw Error('请先连接生成此方案的本机工作区。');
    if(!restore)p.job=key();persistChat();repaintChat();
    let result=await collectPlannerJob(p,!restore);
    if(plannerChat.pending!==p)return;
    try{await commitChatReply(result,p)}
    catch(error){
      if(error instanceof CanvasChanged||p.repairs||plannerChat.pending!==p)throw error;
      p.repairs=1;p.job=key();persistChat();repaintChat();
      result=await collectPlannerJob(p,true,{reason:error.message,previous:result});
      if(plannerChat.pending===p)await commitChatReply(result,p);
    }
  }catch(error){
    if(plannerChat.pending!==p)return;
    if(p.job&&/无法连接本机|配对已失效|先连接生成/.test(error.message)){
      p.suspended=true;chatMessage('system',error.message);return;
    }
    chatMessage('system',error.message,{retry:true,connect:/连接|配对|找不到.*CLI/.test(error.message)});
  }finally{
    if(plannerChat.pending===p&&!p.suspended)plannerChat.pending=null;
    if(plannerFlight===p)plannerFlight=null;
    persistChat();repaintChat();
  }
}
async function sendPlannerMessage(raw,retry=false){
  const text=String(raw).trim();if(!text||text.length>6000||plannerChat.pending||plannerFlight||running)return;
  if(!cliPair){
    plannerChat.draft=text;persistChat();repaintChat();cliSettings('需求已保存为草稿。连接本机模型后，回到对话即可发送。');return;
  }
  let user;
  if(retry)user=plannerChat.messages.slice().reverse().find(m=>m.role==='user');
  else{user=chatMessage('user',text);plannerChat.draft=''}
  const pending={text,userId:user.id,tool:'',label:'Relay',job:'',base:'',repairs:0};
  const base=revisionText(graph);plannerChat.pending=pending;persistChat();repaintChat();
  pending.base=await revisionId(base);
  if(plannerChat.pending===pending)await processPlanner(pending);
}
function cancelPlanner(){
  const p=plannerChat.pending;if(!p)return;
  if(p.job&&cliPair)cliApi('jobs/'+p.job,'DELETE').catch(()=>{});
  plannerChat.pending=null;plannerFlight=null;
  chatMessage('system','已停止编排。');persistChat();repaintChat();
}
function resumePlanner(){
  const p=plannerChat.pending;if(!p||plannerFlight)return;
  if(!cliPair){cliSettings('连接后可继续接收编排结果。');return}
  processPlanner(p,true);
}
if(plannerChat.pending){
  if(plannerChat.pending.job){plannerChat.pending.suspended=true;if(cliPair)setTimeout(resumePlanner,0)}
  else{plannerChat.pending=null;chatMessage('system','上一条请求在发送前中断，可以重试。',{retry:true});persistChat()}
}
function newPlannerWorkspace(id){
  const flow=createCliDesign(),starter=cliStarters[id];
  if(starter?.workflowName){flow.name=starter.workflowName;flow.starterId=id}
  if(starter?.request)localStorage.setItem('relay.planner.v1.'+flow.uid,JSON.stringify({draft:starter.request}));
  sessionStorage.setItem('relay.panel.'+flow.uid,'chat');
  return flow;
}
// A shared suggestion opens an editable prompt. Only sending it starts a model job.
function openQuestionExample(){
  const url=new URL(location.href);
  if(url.searchParams.get('example')!=='question-review')return;
  url.searchParams.delete('example');history.replaceState(null,'',url.pathname+url.search+url.hash);
  const ref='relay.modelExample.question-review',id=localStorage.getItem(ref)||readDesigns().find(d=>d.starterId==='question-review')?.id;
  let example=graph.uid===id?graph:null;
  if(id&&!example){
    try{const saved=JSON.parse(localStorage.getItem(designKey(id)));if(saved?.uid===id&&saved.engine==='cli')example=saved}catch{}
  }
  if(!example)example=newPlannerWorkspace('question-review');
  localStorage.setItem(ref,example.uid);sessionStorage.setItem('relay.panel.'+example.uid,'chat');
  if(example.uid!==graph.uid){activateDesign(example);return}
  panelView='chat';renderRunner();updateMobile();
}
window.addEventListener('DOMContentLoaded',openQuestionExample,{once:true});
