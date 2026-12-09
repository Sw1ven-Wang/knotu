const roles = {
  read: { title:'资料整理', person:'资料整理员', action:'提炼材料要点', provider:'Gemini',
    prompt:'围绕任务目标，从材料中提取有依据的要点，保留出处。' },
  plan: { title:'行动分析', person:'行动分析员', action:'找出待办与风险', provider:'Anthropic',
    prompt:'逐项提取原文中明确的待办，各写为一条建议，保留相关姓名、时间、数量。另列有依据的风险。有待办时 recommendations 必须包含具体内容，只有未发现待办时才可为空。' },
  write: { title:'撰写文稿', person:'撰写助手', action:'把要点写成文稿', provider:'OpenAI',
    prompt:'根据收到的要点、行动和任务目标写成可交付的文稿。保留来源，返工时逐项回应意见。' },
  review: { title:'质量检查', person:'检查员', action:'核对内容与依据', provider:'DeepSeek',
    prompt:'对照原始材料检查稿件、目标与依据，明确是否通过，给出可执行的返工意见，并返回本次稿件。' }
};
const controlRoles = {
  start:{title:'开始',action:'接收本次材料',icon:'flag',color:'neutral'},
  end:{title:'交付结果',action:'收集最终成果',icon:'package-check',color:'mint'},
  branch:{title:'分派任务',action:'分头处理同一份材料',icon:'git-branch',color:'neutral'},
  join:{title:'汇合结果',action:'汇集各路成果',icon:'merge',color:'neutral'},
  loop:{title:'退回修改',action:'带上意见再做一轮',icon:'repeat',color:'rose'}
};
const bookMaterial = [
  '周三，星河书店完成了周末换书会的场地布置，已整理 120 本交换书。',
  '目前共有 36 位读者报名，现场可容纳 50 人。',
  '两名志愿者还没有确认到场，签到处可能缺人。',
  '小林周五前确认志愿者名单，小周负责打印 50 张书签。',
  '活动当天上午 9 点开放签到，10 点开始换书。'
].join('\n');
function roleKey(n) {
  if(!providers.includes(n.type))return n.type;
  if(n.role==='custom')return 'custom';
  if(roles[n.role])return n.role;
  const names=(n.fields||[]).map(f=>f.name);
  if(names.includes('approved'))return 'review';
  if(names.includes('facts'))return 'read';
  if(names.includes('recommendations'))return 'plan';
  return 'write';
}
function appearance(n){
  if(n.type==='cli')return {...cliBadge(n.cli),action:n.cli?agentCardAction(n):'选择执行工具'};
  if(!providers.includes(n.type))return controlRoles[n.type];
  const role=roles[roleKey(n)]||{title:n.name,action:agentCardAction(n)};
  return {...role,...agentBrand(n)};
}
function roleBadge(meta){
  const content=meta.logo?'<img class="providerLogo" src="brands/'+meta.logo+'.svg" alt="" draggable="false">':I[meta.icon];
  const label=meta.modelLabel?' role="img" aria-label="'+esc(meta.modelLabel)+'" title="'+esc(meta.modelLabel)+'"':' aria-hidden="true"';
  return '<span class="roleIcon '+meta.color+'"'+label+'>'+content+'</span>';
}
function modelLead(meta){
  return '<div class="roleLead">'+roleBadge(meta)+'<span>'+esc(meta.modelLabel||meta.action)+'</span></div>';
}
function makeRole(role, id=key()) {
  const meta=roles[role];
  const n=node(id,meta.provider,meta.person,0,0,meta.prompt);
  n.role=role;
  n.inputs=[goalInput(),input('material','string','var.material'),input('handoff','object','var.incoming')];
  const schemas={
    read:[def('facts','array','材料要点'),def('sources','array','对应的材料段落')],
    plan:[def('recommendations','array','待办与负责人'),def('risks','array','风险与待确认事项')],
    write:[def('draft','string','可交付的文稿')],
    review:[def('approved','boolean','检查是否通过'),def('feedback','string','核对意见'),def('draft','string','被检查的文稿')]
  };
  n.fields=schemas[role];return n;
}
function control(type,id=key()){
  const n=node(id,type,controlRoles[type].title,0,0);
  if(type==='loop')n.maxReworks=3;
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
function designKey(id){return 'relay.design.'+id}
function readDesigns(){
  try{
    const entries=JSON.parse(localStorage.getItem('relay.designIndex')||'[]');
    return Array.isArray(entries)?entries.filter(d=>typeof d?.id==='string'&&d.id):[];
  }catch{return []}
}
function readSavedDesign(id){
  try{
    const flow=JSON.parse(localStorage.getItem(designKey(id)));
    if(flow?.uid===id&&Array.isArray(flow.nodes)&&flow.nodes.length&&Array.isArray(flow.edges))return flow;
  }catch{}
  return null;
}
function openSavedDesign(id,resumeView=false){
  if(id===graph.uid)return true;
  if(running){alert('请先暂停当前运行，再切换工作流。');return false}
  const flow=readSavedDesign(id);
  if(!flow){alert('无法读取这条工作流的本地记录。');return false}
  navigateToDesign(flow,resumeView);return true;
}
function storeDesign(flow){
  if(!flow.uid)return;
  localStorage.setItem(designKey(flow.uid),JSON.stringify(flow));
  const designs=readDesigns();
  const indexChanged=designs[0]?.id!==flow.uid||designs[0]?.name!==flow.name||designs[0]?.starterId!==flow.starterId;
  if(indexChanged){
    const entry={id:flow.uid,name:flow.name};
    if(flow.starterId)entry.starterId=flow.starterId;
    const entries=[entry,...designs.filter(d=>d.id!==flow.uid)];
    localStorage.setItem('relay.designIndex',JSON.stringify(entries));
  }
  window.dispatchEvent(new CustomEvent('relay:history-change',{detail:{id:flow.uid,indexChanged}}));
}
function navigateToDesign(flow,resumeView=false){
  localStorage.setItem('relayGraph',JSON.stringify(flow));
  sessionStorage.setItem('relay.openDesign',JSON.stringify({id:flow.uid,resumeView}));
  location.reload();
}
function activateDesign(flow){
  if(running)return;
  storeDesign(flow);navigateToDesign(flow);
}
function initializeStudio(){
  if(!hadSavedWorkflow)graph=createCliDesign();
  if(!graph.uid){
    graph.uid=key();
    const original=graph.name===sample.name&&graph.goal===sample.goal&&graph.nodes.length===sample.nodes.length&&
      sample.nodes.every(n=>graph.nodes.some(saved=>saved.id===n.id&&saved.type===n.type&&saved.name===n.name))&&
      Object.entries(roleOutputs).every(([id,fields])=>JSON.stringify(find(id).fields)===JSON.stringify(fields));
    if(graph.material===undefined)graph.material=original?bookMaterial:'';
    if(!localStorage.getItem('relay.checkpoint.v1')&&original){
      for(const [id,inputs] of Object.entries(roleInputs)){
        const n=find(id);
        if(JSON.stringify(n.inputs)===JSON.stringify(inputs))n.inputs.push(input('material','string','var.material',false,false));
      }
    }
    if(!original&&!localStorage.getItem('relay.checkpoint.v1')){
      for(const n of graph.nodes.filter(n=>providers.includes(n.type)&&!n.role)){
        if(!roleOutputs[n.id]||JSON.stringify(n.fields)!==JSON.stringify(roleOutputs[n.id])){
          n.fields??=structuredClone(schema(n));n.role='custom';
        }
      }
    }
    if(!graph.connection&&graph.nodes.some(n=>providers.includes(n.type)&&n.model))graph.connection={shared:false};
    for(const name of ['relay.checkpoint.v1','relay.lastRun']){
      const legacy=localStorage.getItem(name);
      if(legacy)localStorage.setItem(name+'.'+graph.uid,legacy);
    }
  }
  if(!localStorage.getItem('relay.cliStudio.v1')){
    if(hadSavedWorkflow&&graph.engine!=='cli'){storeDesign(graph);graph=cliCopy(graph)}
    localStorage.setItem('relay.cliStudio.v1','1');
  }
  save();
}
initializeStudio();

