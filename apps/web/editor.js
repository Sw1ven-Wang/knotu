const $=s=>document.querySelector(s), esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
const key=()=>crypto.randomUUID()
const channelLabels={delegate:'委托',message:'消息',ask:'咨询'};
const isTaskNode=n=>n?.type==='agent'
function node(id,type,name,x,y,prompt=''){return {id,type,name,x,y,prompt}}
function edge(from,to,op='always',value=''){return {id:key(),from,to,op,value}}
const openingDesign={id:webState.workflow?.id,resumeView:true};
let graph=webState.workflow?structuredClone(webState.workflow.graph):undefined;
let zoom=1,pan={x:0,y:0},active=new Set(),waiting=new Set(),running=false,records=[],message='就绪',drag=null
const find=id=>graph.nodes.find(n=>n.id===id)
const dims=n=>['start','end'].includes(n.type)?[110,48]:['loop','branch','join'].includes(n.type)?[132,60]:[170,93]
// Saved layouts use the original grid units. Painting and pointer input share this conversion.
const layoutScale={x:1.4,y:1.25};
function canvasBox(n){
 const [width,height]=dims(n);
 return {type:n.type,x:n.x*layoutScale.x,y:n.y*layoutScale.y,width:width*layoutScale.x,height:height*layoutScale.y};
}
const btn=(label,icon,cls='')=>'<button class="'+cls+'" title="'+label+'">'+I[icon]+(cls==='round'?'':label)+'</button>'
function shell(){renderWorkspace()}
function transform(){
 view.style.setProperty('--view-x',pan.x+'px');
 view.style.setProperty('--view-y',pan.y+'px');
 view.style.setProperty('--view-zoom',zoom);
 $('#percent').textContent=Math.round(zoom*100)+'%';
}
// Start direct manipulation at the visible origin, including any scroll caused by keyboard focus.
function absorbCanvasScroll(){
 const {scrollLeft,scrollTop}=view;
 if(!scrollLeft&&!scrollTop)return;
 pan.x-=scrollLeft;pan.y-=scrollTop;
 view.scrollTo(0,0);transform();
}
view.addEventListener('focusin',event=>{
 if(!event.target.matches('.node:focus-visible,.tag:focus-visible'))return;
 const frame=view.getBoundingClientRect(),rect=event.target.getBoundingClientRect();
 // Native scrolling reveals positive coordinates. A manually panned node may also lie to the left or above.
 const dx=rect.left<frame.left-1||rect.right>frame.right+1?(frame.left+frame.right-rect.left-rect.right)/2:0;
 const dy=rect.top<frame.top-1||rect.bottom>frame.bottom+1?(frame.top+frame.bottom-rect.top-rect.bottom)/2:0;
 if(dx||dy){absorbCanvasScroll();pan.x+=dx;pan.y+=dy;transform()}
});
let fittedView=null;
function runMemberLayout(){
 const members=canvasDraft?[]:(currentRun?.members??[]).filter(member=>find(member.ownerId));
 if(!members.length)return [];
 const left=Math.min(...graph.nodes.map(node=>node.x||0));
 const bottom=Math.max(...graph.nodes.map(node=>(node.y||0)+dims(node)[1]));
 const columns=Math.min(4,Math.max(2,Math.floor(view.clientWidth/285)));
 return members.map((member,index)=>({...member,type:'agent',dynamic:true,x:left+index%columns*205,
  y:bottom+76+Math.floor(index/columns)*125}));
}
function canvasBounds(){
 const omitted=canvasDraft?(planningSession?.removed?.nodes||[]).filter(node=>!find(node.id)):[];
 const boxes=new Map([...graph.nodes,...omitted,...runMemberLayout()].map(n=>[n.id,canvasBox({...n,x:n.x||0,y:n.y||0})])),rects=[...boxes.values()];
 let lo=Math.min(...rects.map(r=>r.x)),hi=Math.max(...rects.map(r=>r.x+r.width));
 const top=Math.min(...rects.map(r=>r.y));
 let bt=Math.max(...rects.map(r=>r.y+r.height));
 for(const edge of graph.edges){
   const a=boxes.get(edge.from),b=boxes.get(edge.to);
   if(a&&b&&a.type!=='loop'&&b.type!=='loop'&&b.x<a.x+a.width){
     lo=Math.min(lo,b.x-48);hi=Math.max(hi,a.x+a.width+68);bt=Math.max(bt,a.y+a.height/2+85);
   }
 }
 return {lo,hi,top,bt,entry:rects.find(r=>r.type==='start')||rects[0]};
}
function fitCanvas(bounds,overview){
 const {lo,hi,top,bt,entry}=bounds,width=view.clientWidth,height=view.clientHeight;
 view.scrollTo(0,0);
 const whole=Math.min(Math.max(1,width-48)/(hi-lo),Math.max(1,height-48)/(bt-top));
 zoom=overview?Math.min(1.15,whole):Math.max(.90,Math.min(1,whole));
 pan={x:(width-(hi+lo)*zoom)/2,y:(height-(bt+top)*zoom)/2};
 if(!overview&&(hi-lo)*zoom>width-48){
   pan.x=Math.max(width-24-hi*zoom,Math.min(24-lo*zoom,24-entry.x*zoom));
 }
 if(!overview&&(bt-top)*zoom>height-48){
   pan.y=Math.max(height-24-bt*zoom,Math.min(24-top*zoom,height/2-(entry.y+entry.height/2)*zoom));
 }
 fittedView={...pan,zoom,bounds,overview};transform();
}
function fit(){if(view.clientWidth&&view.clientHeight)fitCanvas(canvasBounds(),true)}
function refitViewport(){if(view.clientWidth&&view.clientHeight)fitCanvas(canvasBounds(),fittedView?.overview??true)}
function scaleBy(by){absorbCanvasScroll();let old=zoom;zoom=Math.max(.18,Math.min(2.6,zoom*by));for(let [k,v] of [['x',view.clientWidth/2],['y',view.clientHeight/2]])pan[k]=v+(pan[k]-v)*zoom/old;transform()}
const rule=e=>e.phases?(describe(e.phases.first)===describe(e.phases.rework)?describe(e.phases.first):'首 · '+describe(e.phases.first)+' / 返 · '+describe(e.phases.rework)):({always:'传递',equals:(e.field||'字段')+' = '+e.value,gte:(e.field||'评分')+' ≥ '+e.value,lt:(e.field||'评分')+' < '+e.value,contains:(e.field||'输出')+' 包含 '+e.value,round:'轮次 ≥ '+e.value})[e.op]
function draw(){
 renderStepList()
 const members=runMemberLayout();
 const boxes=new Map(graph.nodes.map(n=>[n.id,canvasBox(n)]));
 nodes.innerHTML=graph.nodes.map(n=>{
   const terminal=['start','end'].includes(n.type),meta=appearance(n);
   const box=boxes.get(n.id),name=esc(n.name);
   const classes=['node',planningMark('nodes',n.id),terminal?'terminal':!isTaskNode(n)?'mini':'',waiting.has(n.id)?'nodeWaiting':active.has(n.id)?'active':badgesDone.has(n.id)?'done':''].join(' ');
   return '<div role="button" tabindex="0" aria-label="'+name+'" class="'+classes+'" data-id="'+esc(n.id)+'" style="left:'+box.x+'px;top:'+box.y+'px;width:'+box.width+'px;height:'+box.height+'px"><div class=nodehead>'+roleBadge(meta)+'<b dir="auto" title="'+name+'">'+name+'</b></div><div class=meta>'+esc(nodeSub(n))+'</div>'+(n.type==='start'?'':'<i class=port></i>')+(n.type==='end'?'':'<i class="port out"></i>')+
    (isTaskNode(n)?'<i class="port out channelPort" title="拖出 Agent 通道"></i>':'')+'</div>'
 }).join('')
 wires.innerHTML='';tags.innerHTML=''
 for(const member of members){
   const box=canvasBox(member),owner=boxes.get(member.ownerId),name=esc(member.name);
   const status=member.status==='dismissed'?'已解散':active.has(member.id)?'执行中':'查看会话';
   nodes.insertAdjacentHTML('beforeend','<button type="button" class="node dynamicMember '+(active.has(member.id)?'active ':'')+
    (member.status==='dismissed'?'dismissed':'')+'" data-member="'+esc(member.id)+'" style="left:'+box.x+'px;top:'+box.y+
    'px;width:'+box.width+'px;height:'+box.height+'px"><span class="nodehead">'+roleBadge(cliBadge(member.cli))+
    '<b dir="auto" title="'+name+'">'+name+'</b><span class="dynamicBadge">动态</span></span><span class="meta">'+
    (member.permission==='workspace-write'?'可写':'只读')+' · '+status+'</span></button>');
   const x=owner.x+owner.width/2,y=owner.y+owner.height,X=box.x+box.width/2,Y=box.y;
   wires.insertAdjacentHTML('beforeend','<path class="channelWire dynamicWire" fill="none" d="M '+x+' '+y+' C '+x+' '+(Y-40)+' '+X+' '+(y+45)+' '+X+' '+Y+'"/>');
 }
 for(let e of graph.edges){const a=boxes.get(e.from),b=boxes.get(e.to);
 if(!a||!b)continue;
 const x=a.x+a.width,y=a.y+a.height/2,X=b.x,Y=b.y+b.height/2,reverse=X<x;
 let path=reverse?'M '+x+' '+y+' C '+(x+68)+' '+y+' '+(x+68)+' '+(y+85)+' '+x+' '+(y+85)+' L '+(X-20)+' '+(y+85)+' Q '+(X-48)+' '+(y+85)+' '+(X-48)+' '+(y+53)+' L '+(X-48)+' '+(Y+25)+' Q '+(X-48)+' '+Y+' '+X+' '+Y:'M '+x+' '+y+' C '+(x+(X-x)*.6)+' '+y+' '+(X-(X-x)*.6)+' '+Y+' '+X+' '+Y
 let labelX=(x+X)/2,labelY=reverse?y+85:(y+Y)/2
 if(b.type==='loop'&&a.type!=='loop'){
   const sourceX=a.x+a.width/2,sourceY=a.y+a.height,targetX=b.x+b.width,targetY=b.y+b.height/2
   const sign=targetX<sourceX?-1:1,radius=Math.min(16,Math.abs(targetX-sourceX)/2,Math.abs(targetY-sourceY)/2)
   const down=targetY>=sourceY?1:-1
   path='M '+sourceX+' '+sourceY+' V '+(targetY-down*radius)+' Q '+sourceX+' '+targetY+' '+(sourceX+sign*radius)+' '+targetY+' H '+targetX
   labelX=sourceX;labelY=(sourceY+targetY)/2
 }else if(a.type==='loop'){
   const sourceX=a.x,sourceY=a.y+a.height/2,targetX=b.x+b.width/2,targetY=b.y+b.height
   const sign=targetX<sourceX?-1:1,down=targetY>=sourceY?1:-1,radius=Math.min(16,Math.abs(targetX-sourceX)/2,Math.abs(targetY-sourceY)/2)
   path='M '+sourceX+' '+sourceY+' H '+(targetX-sign*radius)+' Q '+targetX+' '+sourceY+' '+targetX+' '+(sourceY+down*radius)+' V '+targetY
   labelX=targetX;labelY=(sourceY+targetY)/2
 }
 const returning=a.type==='loop'||b.type==='loop',mark=planningMark('edges',e.id);
 wires.insertAdjacentHTML('beforeend','<path class="wire '+mark+(returning?' returnWire':'')+'" d="'+path+'" fill="none"/><path class=hit data-edge="'+esc(e.id)+'" d="'+path+'" fill="none" stroke="transparent" stroke-width="16"/>')
 tags.insertAdjacentHTML('beforeend','<button class="tag '+mark+' '+(returning?'loop':'')+'" data-edge="'+esc(e.id)+'" style="height:auto;left:' +labelX+'px;top:'+labelY+'px">'+esc(friendlyRule(e))+'</button>')}
 for(const channel of graph.channels||[]){
  const a=boxes.get(channel.from),b=boxes.get(channel.to);
  if(!a||!b)continue;
  const x=a.x+a.width,y=a.y+a.height*.78,X=b.x,Y=b.y+b.height*.78;
  const path='M '+x+' '+y+' C '+(x+70)+' '+(y+25)+' '+(X-70)+' '+(Y+25)+' '+X+' '+Y;
  const mark=planningMark('channels',channel.id);
  wires.insertAdjacentHTML('beforeend','<path class="channelWire '+mark+'" d="'+path+'" fill="none"/>');
  tags.insertAdjacentHTML('beforeend','<button class="tag channelTag '+mark+'" data-channel="'+esc(channel.id)+'" style="left:'+
   ((x+X)/2)+'px;top:'+((y+Y)/2+18)+'px">'+(channel.kinds.map(k=>channelLabels[k]).join(' / '))+'</button>');
 }
 paintRemovedPlanningNodes();
 for(const discussion of graph.nodes.filter(node=>node.type==='discussion')){
  const a=boxes.get(discussion.id);
  for(const id of [...discussion.participants,discussion.moderator]){
   const b=boxes.get(id);if(!b)continue;
   const x=a.x+a.width,y=a.y+a.height*.78,X=b.x,Y=b.y+b.height*.78;
   const path='M '+x+' '+y+' C '+(x+55)+' '+y+' '+(X-55)+' '+Y+' '+X+' '+Y;
   wires.insertAdjacentHTML('beforeend','<path class="discussionWire '+(id===discussion.moderator?'moderator':'')+'" d="'+path+'" fill="none"/>');
  }
 }
}
function point(e){let r=view.getBoundingClientRect();return {x:(e.clientX-r.x+view.scrollLeft-pan.x)/(zoom*layoutScale.x),y:(e.clientY-r.y+view.scrollTop-pan.y)/(zoom*layoutScale.y)}}
document.onpointerdown=e=>{
 if(drag||!e.isPrimary||dlg.open||(e.target.closest('button,[data-edge],[data-channel]')&&!e.target.closest('[data-kind]')))return
 let chip=e.target.closest('[data-kind]'),card=e.target.closest('.node')
 if(!chip&&!view.contains(e.target))return
 if(running&&(chip||card))return
 const capture=chip||view;
 drag={pointerId:e.pointerId,capture,chip:chip?.dataset.kind,n:card&&find(card.dataset.id),wire:e.target.closest('.out'),sx:e.clientX,sy:e.clientY}
 if(drag.n)drag.origin={x:drag.n.x,y:drag.n.y}
 if(!chip&&!card)view.classList.add('panning');
 capture.setPointerCapture(e.pointerId);
 e.preventDefault()
}
document.onpointermove=e=>{
 if(drag?.pointerId!==e.pointerId)return
 let dx=e.clientX-drag.sx,dy=e.clientY-drag.sy,p=point(e)
 if(!drag.moved){
   if(Math.hypot(dx,dy)<4)return;
   absorbCanvasScroll();drag.pan={...pan};drag.moved=true;
 }
 if(drag.chip){
   let floating=$('#float');
   if(!floating){
     const chip=drag.capture;
     floating=document.createElement('div');floating.id='float';floating.className='chip';
     floating.setAttribute('aria-hidden','true');
     for(const part of chip.children)floating.append(part.cloneNode(true));
     document.body.append(floating);
   }
   Object.assign(floating.style,{left:e.clientX+4+'px',top:e.clientY+4+'px'});
 }
 else if(drag.wire){$('#draft')?.remove();const box=canvasBox(drag.n);wires.insertAdjacentHTML('beforeend','<path id=draft fill="none" stroke-dasharray="4 4" d="M '+(box.x+box.width)+' '+(box.y+box.height*(drag.wire.matches('.channelPort,.discussionPort') ? .78 : .5))+' L '+p.x*layoutScale.x+' '+p.y*layoutScale.y+'"/>')}
 else if(drag.n){drag.n.x=drag.origin.x+dx/(zoom*layoutScale.x);drag.n.y=drag.origin.y+dy/(zoom*layoutScale.y);draw()}
 else{pan={x:drag.pan.x+dx,y:drag.pan.y+dy};transform()}
}
function clearDrag(){drag=null;view.classList.remove('panning');$('#draft')?.remove();$('#float')?.remove()}
document.onpointerup=e=>{if(drag?.pointerId!==e.pointerId)return;let d=drag;clearDrag()
 if(d.chip){const hit=document.elementFromPoint(e.clientX,e.clientY);if(!d.moved||view.contains(hit)||$('#stepList').contains(hit))paletteAction(d.chip,point(e),hit)}
 else if(d.wire){let target=document.elementFromPoint(e.clientX,e.clientY)?.closest('.node');if(target){
   const other=find(target.dataset.id);
   if(d.wire.classList.contains('discussionPort')){
    if(isTaskNode(other)&&other.id!==d.n.moderator&&!d.n.participants.includes(other.id)&&d.n.participants.length<6){
     rememberDesign();d.n.participants.push(other.id);save();draw();
    }
   }else if(d.wire.classList.contains('channelPort')){
    if(isTaskNode(other)&&other!==d.n)editChannel((graph.channels||[]).find(c=>c.from===d.n.id&&c.to===other.id)||
      {id:key(),from:d.n.id,to:other.id,kinds:['delegate'],maxCalls:3},true);
   }else connectNodes(d.n,other);
 }}
 else if(d.n){if(d.moved)save();else editNode(d.n)}}
document.onpointercancel=e=>{if(drag?.pointerId===e.pointerId)clearDrag()};
document.addEventListener('lostpointercapture',e=>{if(drag?.pointerId===e.pointerId&&drag.capture===e.target)clearDrag()});
view.onclick=e=>{
 const dynamic=e.target.closest('[data-member]');
 if(dynamic){
   const member=runMemberLayout().find(item=>item.id===dynamic.dataset.member);
   if(member)openNodeSession(member);
   return;
 }
 if(running){const card=e.target.closest('.node');if(card)editNode(find(card.dataset.id));return}
 const channel=e.target.closest('[data-channel]');
 if(channel){editChannel(graph.channels.find(c=>c.id===channel.dataset.channel));return}
 const hit=e.target.closest('[data-edge]');if(hit)editEdge(graph.edges.find(x=>x.id===hit.dataset.edge));
}
function editChannel(channel){
 const existing=(graph.channels||[]).includes(channel);
 form('编辑通道 · '+esc(find(channel.from).name)+' → '+esc(find(channel.to).name),
  select('kinds','通道类型',{delegate:'委托',message:'消息',ask:'咨询','delegate,message':'委托和消息',
   'delegate,ask':'委托和咨询','message,ask':'消息和咨询','delegate,message,ask':'委托、消息和咨询'},
   Object.keys(channelLabels).filter(kind=>channel.kinds.includes(kind)).join(','))+
  '<label>每次运行调用上限<input name="calls" type="number" min="1" step="1" required value="'+channel.maxCalls+'"></label>'+
  '<small>咨询使用独立只读会话。各类型共享调用上限。</small>',
  values=>{
   const maxCalls=Number(values.calls);
   if(!Number.isSafeInteger(maxCalls)||maxCalls<=0)return false;
   Object.assign(channel,{kinds:values.kinds.split(','),maxCalls});
   if(!existing)(graph.channels??=[]).push(channel);
  },existing?()=>{graph.channels=graph.channels.filter(item=>item!==channel)}:undefined);
}
view.onwheel=e=>{e.preventDefault();scaleBy(e.deltaY<0?1.08:.93)}
const field=(name,title,value,type='text')=>'<label>'+title+'<input name="'+name+'" type="'+type+'" value="'+esc(value)+'"></label>'
const area=(name,title,value)=>'<label>'+title+'<textarea name="'+name+'">'+esc(value)+'</textarea></label>'
const select=(name,title,choices,value)=>'<label>'+title+'<select name="'+name+'">'+Object.entries(choices).map(([k,v])=>'<option value="'+k+'" '+(k===value?'selected':'')+'>'+esc(v)+'</option>').join('')+'</select></label>'
function form(title,body,onSave,onDelete){
 dlg.scrollTop=0;
 dlg.innerHTML='<form class="workflowEdit"><div class=flex><h2 class=grow>'+title+'</h2><button type=button class=round aria-label="关闭" data-close-dialog>'+I.x+'</button></div>'+body+'<footer>'+(onDelete?'<button type=button id=del>'+I['trash-2']+'删除</button>':'')+'<span class=grow></span><button class=dark>保存</button></footer></form>';
 dlg.querySelector('[data-close-dialog]').onclick=()=>dlg.close();
 if(!dlg.open)dlg.showModal();
 const finish=async()=>{try{await save();dlg.close();shell();draw()}catch{/* Save feedback is shown in the status line. */}};
 dlg.querySelector('form').onsubmit=e=>{
  e.preventDefault();
  if(running)return;
  if(onSave(Object.fromEntries(new FormData(e.target)))!==false)finish();
 };
 if(onDelete)$('#del').onclick=()=>{
  if(running)return;
  const undo=structuredClone(graph),previous={nodes:[...graph.nodes],edges:[...graph.edges]};
  if(!guardedEdit(onDelete,()=>Object.assign(graph,previous)))return;
  previousDesigns.push(undo);finish();
 };
}
