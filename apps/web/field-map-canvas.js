function mountFieldCanvas(stage,config){
 const {mapping,catalog,connect,changed,notify,signal}=config;
 const svg=stage.querySelector('.mapWires'),lanes={outputs:stage.querySelector('.mapOutputs'),inputs:stage.querySelector('.mapInputs')};
 const ns='http://www.w3.org/2000/svg';
 let ports=new Map(),selected=null,pending=null,dragging=null,frame=0,scrollFrame=0;
 const portId=(side,name)=>side+':'+name;
 function lookup(side,name){return catalog(side).find(f=>f.name===name)}
 function makePath(className){
  const path=document.createElementNS(ns,'path');path.setAttribute('class',className);return path;
 }
 function position(port){
  const p=port.getBoundingClientRect(),r=svg.getBoundingClientRect();
  return {x:p.x+p.width/2-r.x,y:p.y+p.height/2-r.y};
 }
 function curve(a,b){
  const bend=Math.max(30,Math.abs(b.x-a.x)*.44);
  return 'M '+a.x+' '+a.y+' C '+(a.x+bend)+' '+a.y+' '+(b.x-bend)+' '+b.y+' '+b.x+' '+b.y;
 }
 function draw(){
  frame=0;
  if(!stage.offsetWidth)return;
  const content=document.createDocumentFragment(),locations=new Map();
  for(const [id,p] of ports)locations.set(id,position(p));
  for(const [i,link] of mapping().links.entries()){
   const a=locations.get(portId('outputs',link.source)),b=locations.get(portId('inputs',link.target));
   if(!a||!b)continue;
   const g=document.createElementNS(ns,'g'),path=makePath('mapLine'),hit=makePath('mapHit'),d=curve(a,b);
   g.dataset.link=String(i);g.classList.toggle('selected',link===selected);
   path.setAttribute('d',d);hit.setAttribute('d',d);
   hit.setAttribute('tabindex','0');hit.setAttribute('role','button');hit.setAttribute('aria-label',link.source+' → '+link.target);
   g.append(path,hit);content.append(g);
  }
  svg.replaceChildren(content);
  if(dragging?.moved)previewDrag();
 }
 function schedule(){if(!frame)frame=requestAnimationFrame(draw)}
 function compatible(a,b){
  if(!a||!b||a.side===b.side)return false;
  const left=a.side==='outputs'?a:b,right=a.side==='inputs'?a:b;
  const s=lookup('outputs',left.name),t=lookup('inputs',right.name);
  return s&&t&&acceptsOutput(s,t);
 }
 function highlight(orig){
  for(const p of ports.values()){
   const item=p.dataset,active=orig?.side===item.side&&orig.name===item.name;
   p.classList.toggle('armed',active);
   p.closest('.fieldPill').classList.toggle('candidate',!!orig&&compatible(orig,item));
  }
 }
 function select(link){
  selected=link;pending=null;highlight(null);
  for(const p of ports.values()){
   const {side,name}=p.dataset;
   p.closest('.fieldPill').classList.toggle('selected',!!link&&name===(side==='outputs'?link.source:link.target));
  }
  config.onSelect(link);schedule();
 }
 function breakLink(){
  if(!selected)return;
  const target=selected.target;
  const map=mapping();map.links=map.links.filter(l=>l!==selected);
  select(null);changed();notify('已断开字段连线');
  ports.get(portId('inputs',target))?.focus({preventScroll:true});
 }
 function connectPorts(a,b){
  if(!compatible(a,b)){notify('请选择对侧类型兼容的字段');return false}
  const source=a.side==='outputs'?a.name:b.name,target=a.side==='inputs'?a.name:b.name;
  const existing=mapping().links.find(l=>l.source===source&&l.target===target);
  if(existing){select(existing);notify('已选中这条连线');return true}
  if(!connect(source,target))return false;
  select(null);changed();notify('已连接 '+source+' → '+target);return true;
 }
 function choose(port){
  if(pending&&pending.side!==port.side){if(connectPorts(pending,port))pending=null}
  else{
   selected=null;config.onSelect(null);
   pending=pending?.side===port.side&&pending.name===port.name?null:port;
   notify(pending?'请选择对侧字段的圆点':'');
  }
  highlight(pending);schedule();
 }
 function targetAt(x,y){
  const pill=document.elementFromPoint(x,y)?.closest('.fieldPill');
  return pill&&stage.contains(pill)?pill.dataset:null;
 }
 function previewDrag(){
  const port=ports.get(portId(dragging.side,dragging.name));if(!port)return;
  const start=position(port),r=svg.getBoundingClientRect(),end={x:dragging.x-r.x,y:dragging.y-r.y};
  let path=svg.querySelector('.mapDraft');
  if(!path){path=makePath('mapDraft');svg.append(path)}
  path.setAttribute('d',dragging.side==='outputs'?curve(start,end):curve(end,start));
 }
 function scrollWhileDragging(){
  scrollFrame=0;if(!dragging?.moved)return;
  const viewport=stage.parentElement,r=viewport.getBoundingClientRect(),pad=38;
  if(dragging.x<r.left||dragging.x>r.right||dragging.y<r.top||dragging.y>r.bottom)return;
  const dy=dragging.y<r.top+pad?dragging.y-r.top-pad:Math.max(0,dragging.y-r.bottom+pad);
  if(!dy)return;
  const before=viewport.scrollTop;viewport.scrollTop+=Math.sign(dy)*Math.ceil(Math.abs(dy)/3);
  if(viewport.scrollTop!==before){previewDrag();scrollFrame=requestAnimationFrame(scrollWhileDragging)}
 }
 function clearDrag(){
  cancelAnimationFrame(scrollFrame);scrollFrame=0;
  dragging=null;svg.querySelector('.mapDraft')?.remove();highlight(pending);
 }
 stage.addEventListener('pointerdown',e=>{
  const p=e.target.closest('.mapPort');
  if(!p||e.button!==0||!e.isPrimary)return;
  e.preventDefault();p.focus({preventScroll:true});
  dragging={...p.dataset,id:e.pointerId,sx:e.clientX,sy:e.clientY,x:e.clientX,y:e.clientY,moved:false};
  stage.setPointerCapture(e.pointerId);
 },{signal});
 stage.addEventListener('pointermove',e=>{
  if(dragging?.id!==e.pointerId)return;
  dragging.x=e.clientX;dragging.y=e.clientY;
  if(!dragging.moved&&Math.hypot(e.clientX-dragging.sx,e.clientY-dragging.sy)<4)return;
  dragging.moved=true;pending=null;highlight(dragging);previewDrag();
  if(!scrollFrame)scrollFrame=requestAnimationFrame(scrollWhileDragging);
 },{signal});
 stage.addEventListener('pointerup',e=>{
  if(dragging?.id!==e.pointerId)return;
  const start=dragging,hit=targetAt(e.clientX,e.clientY);clearDrag();
  if(!start.moved)choose(start);
  else if(hit)connectPorts(start,hit);
  else notify('已取消此次拖线');
 },{signal});
 for(const type of ['pointercancel','lostpointercapture'])stage.addEventListener(type,clearDrag,{signal});
 stage.addEventListener('click',e=>{
  const remove=e.target.closest('.pillRemove'),link=e.target.closest('[data-link]'),port=e.target.closest('.mapPort');
  if(remove){const {side,name}=remove.closest('.fieldPill').dataset;select(null);config.remove(side,name)}
  else if(port&&e.detail===0)choose(port.dataset);
  else if(link){const l=mapping().links[Number(link.dataset.link)];select(l);notify(l.source+' → '+l.target)}
 },{signal});
 stage.addEventListener('keydown',e=>{
  const group=e.target.closest('[data-link]');
  if(group&&['Delete','Backspace','Enter',' '].includes(e.key)){
   e.preventDefault();const l=mapping().links[Number(group.dataset.link)];
   if(e.key==='Delete'||e.key==='Backspace'){selected=l;breakLink()}
   else{select(l);notify(l.source+' → '+l.target);config.focusDisconnect()}
  }else if(e.key==='Escape'&&(pending||dragging)){e.preventDefault();e.stopPropagation();pending=null;clearDrag();notify('')}
 },{signal});
 stage.addEventListener('change',e=>{
  if(e.target.matches('.mergeMode')){
   const map=mapping();(map.reducers??={})[e.target.dataset.target]=e.target.value;changed();
  }
 },{signal});
 function render(){
  const map=mapping();ports=new Map();
  for(const side of ['outputs','inputs']){
   const right=side==='inputs',fields=catalog(side),sideName=right?'输入':'输出';
   lanes[side].innerHTML=map[side].map(name=>{
    const f=fields.find(f=>f.name===name),links=map.links.filter(l=>(right?l.target:l.source)===name);
    const type=f?types[f.type]:'字段已失效',note=f?.note||'';
    let meta=right?config.inputNote(f,links):note;
    const modes=right&&links.length>1&&mergeChoices[f?.type];
    const mode=modes?'<select class="mergeMode" data-target="'+esc(name)+'" aria-label="'+esc(name)+'的合并方式">'+Object.entries(modes).map(([key,label])=>'<option value="'+key+'" '+(map.reducers?.[name]===key?'selected':'')+'>'+label+'</option>').join('')+'</select>':'';
    return '<div class="fieldPill '+(right?'receiving':'sending')+(f?'':' invalid')+'" data-side="'+side+'" data-name="'+esc(name)+'">'+
      '<div class="pillInside"><div class="pillText"><strong dir="auto" title="'+esc(name)+'">'+esc(name)+'</strong><small title="'+esc(meta||type)+'">'+esc(type)+(meta?' · '+esc(meta):'')+'</small></div>'+mode+
      '<button type="button" class="pillRemove" aria-label="移除'+sideName+' '+esc(name)+'" title="移除此气泡">'+I.x+'</button></div>'+
      '<button type="button" class="mapPort '+(links.length?'linked':'')+'" data-side="'+side+'" data-name="'+esc(name)+'" aria-label="'+sideName+'端点 '+esc(name)+'" title="拖动或点选端点"></button></div>';
   }).join('')||'<button type="button" class="mapEmpty">选择'+sideName+'字段</button>';
   lanes[side].querySelector('.mapEmpty')?.addEventListener('click',()=>config.add(side));
   for(const p of lanes[side].querySelectorAll('.mapPort'))ports.set(portId(side,p.dataset.name),p);
  }
  if(!map.links.includes(selected)){selected=null;config.onSelect(null)}
  pending=null;schedule();
 }
 const resize=new ResizeObserver(schedule);resize.observe(stage);Object.values(lanes).forEach(l=>resize.observe(l));
 signal.addEventListener('abort',()=>{resize.disconnect();cancelAnimationFrame(frame);cancelAnimationFrame(scrollFrame)},{once:true});
 return {render,schedule,breakLink,clearSelection:()=>select(null)};
}
