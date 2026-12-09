const controlRoles = {
  start:{title:'开始',action:'接收本次材料',icon:'flag',color:'neutral'},
  end:{title:'交付结果',action:'收集最终成果',icon:'package-check',color:'mint'},
  branch:{title:'分派任务',action:'分头处理同一份材料',icon:'git-branch',color:'neutral'},
  join:{title:'汇合结果',action:'汇集各路成果',icon:'merge',color:'neutral'},
  loop:{title:'退回修改',action:'带上意见再做一轮',icon:'repeat',color:'rose'}
};
function appearance(n){
  if(n.type==='agent')return {...cliBadge(n.cli),action:n.cli?agentCardAction(n):'选择执行工具'};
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
function designKey(id){return 'weave.design.v2.'+id}
function readDesigns(){
  try{
    const entries=JSON.parse(localStorage.getItem('weave.designIndex.v2')||'[]');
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
    localStorage.setItem('weave.designIndex.v2',JSON.stringify(entries));
  }
  window.dispatchEvent(new CustomEvent('weave:history-change',{detail:{id:flow.uid,indexChanged}}));
}
function navigateToDesign(flow,resumeView=false){
  localStorage.setItem('weave.activeDesign.v2',JSON.stringify(flow));
  sessionStorage.setItem('weave.openDesign',JSON.stringify({id:flow.uid,resumeView}));
  location.reload();
}
function activateDesign(flow){
  if(running)return;
  storeDesign(flow);navigateToDesign(flow);
}
graph??=createCliDesign();
graph.uid??=key();
save();
