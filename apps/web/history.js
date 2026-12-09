(() => {
  const slot=$('#historySlot'),panel=$('#workflowHistory'),list=$('#historyList');
  const opener=$('#historyToggle'),fold=$('#historyFold'),pin=$('#historyPin');
  const nav=$('#sidebarNav'),newButton=$('#sidebarNew');
  const drawer=document.createElement('dialog');
  drawer.id='historyDrawer';drawer.setAttribute('aria-labelledby','historyTitle');
  const narrow=matchMedia('(max-width: 800px)');
  const reducedMotion=matchMedia('(prefers-reduced-motion: reduce)');
  const preference='weave.history.expanded.v1';
  const pinPreference='weave.sidebar.pinned.v1',favoritesKey='weave.sidebar.pinnedWorkflows.v1';
  const defaultExpanded=()=>matchMedia('(min-width: 1101px)').matches;
  let expanded=(localStorage.getItem(preference)??String(defaultExpanded()))==='true';
  let pinned=localStorage.getItem(pinPreference)!=='false';
  let dockAnimation=null,flyAnimation=null,canvasWidth=0;
  const dockResize=new ResizeObserver(alignCanvas);
  const rows=new Map();
  const shapes={
    workflows:'<circle cx="12" cy="5" r="2.5"/><circle cx="5" cy="18" r="2.5"/><circle cx="19" cy="18" r="2.5"/><path d="M12 7.5v3M5 15.5v-2l7-3 7 3v2"/>',
    agents:'<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Z"/><path d="m4 7.5 8 4.5 8-4.5M12 12v9"/>',
    templates:'<rect x="3.5" y="3.5" width="6.5" height="6.5" rx="1.2"/><rect x="14" y="3.5" width="6.5" height="6.5" rx="1.2"/><rect x="3.5" y="14" width="6.5" height="6.5" rx="1.2"/><rect x="14" y="14" width="6.5" height="6.5" rx="1.2"/>',
    recent:'<circle cx="12" cy="12" r="8.5"/><path d="M12 7v5l3.5 2"/>',
    pin:'<path d="M9 3h6v2l-1 1v4l3 3v2H7v-2l3-3V6L9 5V3ZM12 15v6"/>',
    sidebar:'<rect x="2.5" y="4" width="19" height="16" rx="3"/><path d="M9 4v16"/>'
  };
  function icon(name){
    return '<svg aria-hidden="true" class="lucide" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round">'+shapes[name]+'</svg>';
  }
  opener.innerHTML=icon('sidebar')+'<span>侧栏</span>';
  fold.innerHTML=icon('sidebar');
  pin.innerHTML=icon('pin');
  for(const item of nav.children)item.insertAdjacentHTML('afterbegin',icon(item.dataset.section));
  newButton.insertAdjacentHTML('afterbegin',I.plus);

  function favorites(){
    try{const ids=JSON.parse(localStorage.getItem(favoritesKey));return Array.isArray(ids)?ids:[]}catch{return []}
  }

  function preview(id){
    const flow=id===graph.uid?graph:readSavedDesign(id);
    if(!flow)return '';
    let text=flow.goal?.trim()||flow.nodes.filter(isTaskNode).slice(0,2).map(n=>n.name).join(' · ');
    if(!text){
      let chat;
      if(id===graph.uid)chat=plannerChat;
      else try{chat=JSON.parse(localStorage.getItem('weave.planner.v1.'+id))}catch{}
      text=chat?.draft?.trim()||chat?.messages?.findLast(m=>m.role==='user')?.text||'';
    }
    return text?text.replace(/\s+/g,' ').slice(0,120):flow.nodes.length>2?flow.nodes.length+' 个节点':'空白画布';
  }
  function render(){
    if(panel.hidden||panel.inert)return;
    const focused=list.contains(document.activeElement)?document.activeElement.dataset:null;
    const items=document.createDocumentFragment();
    rows.clear();
    const entries=readDesigns(),pins=new Set(favorites());
    const ordered=[...entries.filter(d=>pins.has(d.id)),...entries.filter(d=>!pins.has(d.id))];
    for(const entry of ordered){
      const group=document.createElement('div');
      group.className='workflowRow';
      const row=document.createElement('button');
      row.type='button';row.className='historyEntry';row.dataset.historyId=entry.id;
      row.innerHTML=icon('workflows')+'<span></span>';
      const name=entry.name||'未命名工作流';
      row.querySelector('span').textContent=name;
      if(entry.id===graph.uid)row.setAttribute('aria-current','page');
      const favorite=document.createElement('button');
      favorite.type='button';favorite.className='rowPin';favorite.dataset.pinId=entry.id;
      favorite.innerHTML=icon('pin');favorite.setAttribute('aria-label','置顶「'+name+'」');
      favorite.setAttribute('aria-pressed',String(pins.has(entry.id)));
      favorite.title=pins.has(entry.id)?'取消置顶':'置顶工作流';
      group.append(row,favorite);items.append(group);
      rows.set(entry.id,row);refreshRow(entry.id);
    }
    for(const [id,starter] of Object.entries(cliStarters)){
      if(!starter.workflowName||entries.some(d=>d.starterId===id||d.name===starter.workflowName))continue;
      const item=document.createElement('button');
      item.type='button';item.className='starterEntry';item.dataset.starterId=id;
      item.innerHTML=icon('workflows')+'<span></span>';item.querySelector('span').textContent=starter.workflowName;
      item.title='从模板创建「'+starter.workflowName+'」';item.setAttribute('aria-description',item.title);
      items.append(item);
    }
    list.replaceChildren(items);
    if(focused?.historyId)rows.get(focused.historyId)?.focus({preventScroll:true});
    if(focused?.pinId)rows.get(focused.pinId)?.nextElementSibling.focus({preventScroll:true});
    if(focused?.starterId)list.querySelector('[data-starter-id="'+CSS.escape(focused.starterId)+'"]')?.focus({preventScroll:true});
    updateActions();
  }
  function refreshRow(id){
    const row=rows.get(id);
    if(panel.hidden||panel.inert||!row)return;
    const detail=preview(id);
    row.title=detail?row.textContent+' · '+detail:row.textContent;
    row.setAttribute('aria-description',detail);
  }
  function updateActions(){
    for(const item of [nav.querySelector('[data-section=templates]'),newButton,...list.querySelectorAll('[data-starter-id]')])item.disabled=running;
  }
  function selectSection(section){
    for(const item of nav.children){
      if(item.dataset.section===section)item.setAttribute('aria-current','location');else item.removeAttribute('aria-current');
    }
  }
  function syncLayout(){
    const inDrawer=narrow.matches;
    if(!inDrawer&&drawer.open)drawer.close();
    const parent=inDrawer&&drawer.open?drawer:slot;
    if(panel.parentElement!==parent)parent.prepend(panel);
    if(!drawer.open){drawer.remove();drawer.classList.remove('revealed')}
    const visible=inDrawer?drawer.open:expanded;
    slot.classList.toggle('expanded',!inDrawer&&expanded&&pinned);
    slot.classList.toggle('floating',!inDrawer&&expanded&&!pinned);
    panel.hidden=!visible;panel.inert=!visible;
    opener.hidden=!inDrawer&&visible&&pinned;
    opener.setAttribute('aria-expanded',String(visible));
    opener.setAttribute('aria-label',visible?'收起侧栏':'展开侧栏');opener.title=opener.getAttribute('aria-label');
    pin.hidden=inDrawer;pin.setAttribute('aria-pressed',String(pinned));
    pin.title=pinned?'取消固定侧栏':'固定侧栏';
    if(visible)render();
  }
  function canvasIsFitted(){
    return fittedView?.x===pan.x&&fittedView.y===pan.y&&fittedView.zoom===zoom&&!view.scrollLeft&&!view.scrollTop;
  }
  function alignCanvas(){
    const width=view.clientWidth;
    if(canvasWidth&&width&&view.clientHeight&&width!==canvasWidth){
      if(canvasIsFitted())fitCanvas(fittedView.bounds,fittedView.overview);
      else{pan.x+=(width-canvasWidth)/2;transform()}
    }
    canvasWidth=width;
  }
  function cancelDockAnimation(){
    if(dockAnimation){
      dockAnimation.onfinish=null;dockAnimation.cancel();dockAnimation=null;
    }
    if(flyAnimation){flyAnimation.onfinish=null;flyAnimation.cancel();flyAnimation=null}
    dockResize.disconnect();slot.classList.remove('moving','leaving');
  }
  function setDesktop(next,nextPinned,focusTarget){
    if(dockAnimation)alignCanvas();
    const start=slot.getBoundingClientRect().width;
    const wasFloating=slot.classList.contains('floating');
    canvasWidth=view.clientWidth;
    if(canvasWidth&&canvasIsFitted())fittedView.bounds=canvasBounds();
    cancelDockAnimation();
    expanded=next;pinned=nextPinned;
    localStorage.setItem(preference,String(expanded));localStorage.setItem(pinPreference,String(pinned));
    syncLayout();
    const end=slot.getBoundingClientRect().width;
    focusTarget?.focus({preventScroll:true});
    if(reducedMotion.matches){alignCanvas();return}
    if(Math.abs(start-end)<1){
      if(!pinned&&wasFloating!==expanded){
        slot.classList.toggle('leaving',!expanded);panel.hidden=false;
        const away={opacity:0,transform:'translateX(-10px)'},here={opacity:1,transform:'none'};
        flyAnimation=panel.animate(expanded?[away,here]:[here,away],{duration:145,easing:'ease-out'});
        flyAnimation.onfinish=()=>{flyAnimation=null;slot.classList.remove('leaving');panel.hidden=!expanded};
      }
      alignCanvas();return;
    }
    // Give the canvas the same space the panel occupies on each animation frame.
    slot.classList.add('moving');panel.hidden=false;
    dockAnimation=slot.animate([{width:start+'px'},{width:end+'px'}],{duration:240,easing:'cubic-bezier(.22,.72,.25,1)'});
    dockResize.observe(slot);
    dockAnimation.onfinish=()=>{
      cancelDockAnimation();alignCanvas();panel.hidden=!expanded;
    };
  }
  function dismissDrawer(){
    if(!drawer.open||!drawer.classList.contains('revealed'))return;
    drawer.classList.remove('revealed');
    const slide=drawer.getAnimations().find(a=>a.transitionProperty==='transform');
    const close=()=>{if(drawer.open&&!drawer.classList.contains('revealed'))drawer.close()};
    if(slide)slide.finished.then(close,close);else close();
  }
  opener.onclick=()=>{
    if(!narrow.matches){setDesktop(!expanded,pinned,expanded?opener:fold);return}
    document.body.append(drawer);drawer.showModal();syncLayout();
    drawer.getBoundingClientRect(); // Commit the offscreen position before sliding in.
    drawer.classList.add('revealed');
    (rows.get(graph.uid)||fold).focus({preventScroll:true});
  };
  fold.onclick=()=>narrow.matches?dismissDrawer():setDesktop(false,pinned,opener);
  pin.onclick=()=>setDesktop(true,!pinned,pin);
  drawer.addEventListener('cancel',e=>{e.preventDefault();dismissDrawer()});
  drawer.addEventListener('close',()=>{
    if(!drawer.open){syncLayout();if(narrow.matches&&!dlg.open)opener.focus({preventScroll:true})}
  });
  drawer.addEventListener('click',e=>{
    if(e.target!==drawer)return;
    const rect=drawer.getBoundingClientRect();
    if(e.clientX<rect.left||e.clientX>rect.right||e.clientY<rect.top||e.clientY>rect.bottom)dismissDrawer();
  });
  function leaveOverlay(){
    if(drawer.open){drawer.close();syncLayout()}
    else if(!narrow.matches&&expanded&&!pinned)setDesktop(false,pinned,opener);
  }
  nav.addEventListener('click',e=>{
    const item=e.target.closest('[data-section]');if(!item||item.disabled)return;
    const section=item.dataset.section;
    leaveOverlay();selectSection(section);
    if(section==='agents')openAgentLibrary();
    if(section==='templates')templates('模板');
    if(section==='recent')library(true);
    if(section==='workflows')closeAndDesign();
  });
  dlg.addEventListener('close',()=>{if(!dlg.open)selectSection('workflows')});
  newButton.onclick=()=>{if(!running){leaveOverlay();activateDesign(newPlannerWorkspace('blank'))}};
  list.addEventListener('click',e=>{
    const button=e.target.closest('button');if(!button||button.disabled)return;
    const {pinId,historyId,starterId}=button.dataset;
    if(pinId){
      const ids=favorites();
      localStorage.setItem(favoritesKey,JSON.stringify(ids.includes(pinId)?ids.filter(id=>id!==pinId):[...ids,pinId]));
      render();return;
    }
    if(starterId&&!running){leaveOverlay();activateDesign(newPlannerWorkspace(starterId));return}
    if(historyId&&openSavedDesign(historyId,true)){leaveOverlay();if(historyId===graph.uid)closeAndDesign()}
  });
  function dismissOutside(e){
    if(slot.classList.contains('floating')&&!panel.contains(e.target)&&!opener.contains(e.target))setDesktop(false,false,null);
  }
  document.addEventListener('pointerdown',dismissOutside);
  document.addEventListener('focusin',dismissOutside);
  document.addEventListener('keydown',e=>{
    if(e.key==='Escape'&&!dlg.open&&slot.classList.contains('floating')){e.preventDefault();setDesktop(false,false,opener)}
  });
  window.addEventListener('weave:workspace-render',updateActions);
  window.addEventListener('weave:history-change',e=>{
    if(e.detail.indexChanged)render();else refreshRow(e.detail.id);
  });
  window.addEventListener('storage',e=>{
    if(e.key===null||e.key===preference||e.key===pinPreference){
      expanded=(localStorage.getItem(preference)??String(defaultExpanded()))==='true';
      pinned=localStorage.getItem(pinPreference)!=='false';
      canvasWidth=view.clientWidth;cancelDockAnimation();syncLayout();alignCanvas();return;
    }
    if(e.key==='weave.designIndex.v2'||e.key===favoritesKey){render();return}
    for(const prefix of ['weave.design.v2.','weave.planner.v1.']){
      if(e.key.startsWith(prefix)){refreshRow(e.key.slice(prefix.length));return}
    }
  });
  narrow.addEventListener('change',()=>{cancelDockAnimation();syncLayout()});
  reducedMotion.addEventListener('change',()=>{if(reducedMotion.matches){dockAnimation?.finish();flyAnimation?.finish()}});
  syncLayout();
  if(openingDesign?.resumeView&&openingDesign.id===graph.uid&&!reducedMotion.matches){
    const main=$('main');
    main.classList.add('historyArrival');
    Promise.allSettled(main.getAnimations().map(a=>a.finished)).then(()=>main.classList.remove('historyArrival'));
  }
})();
