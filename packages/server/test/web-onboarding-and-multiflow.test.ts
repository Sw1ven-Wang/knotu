import type { Graph } from '@knotu/core';
import { expect,test,vi } from 'vitest';
import { loadWeb,webGraph,webRun } from './web-harness.js';

const findButton=(root:ParentNode,label:string)=>[...root.querySelectorAll('button')].find(button=>button.textContent?.trim()===label)!;

test('updates the sidebar to show approval and question counts for another workflow',async()=>{
  const web=await loadWeb();
  web.socket.receive({type:'run',run:{...webRun('run-b','b'),status:'paused'},workflowActiveRunStatus:'paused',
    workflowHumanWaiting:{waitingApprovals:2,waitingAnswers:1}});
  web.select('#historyToggle').click();
  expect(web.select('[data-history-id=b] .historyRunBadge').textContent).toBe('已暂停 · 待审批 2 · 待回答 1');
  expect(web.document.title).toContain('(3)');
});

test('selects the template review mode from the reviewer CLI capability',async()=>{
  const web=await loadWeb();
  expect(web.evaluate("createCodeReviewDesign(false,['codex']).nodes.find(node=>node.name==='审核改动').reviewTests")).toBe(false);
  expect(web.evaluate("cliHost.capabilities.codex.reviewTests=true; createCodeReviewDesign(false,['codex']).nodes.find(node=>node.name==='审核改动').reviewTests")).toBe(true);
});

test.each([{ready:['claude']},{ready:['antigravity']},{ready:['codex','claude']}])('maps every template role to the ready CLIs $ready',async({ready})=>{
  const web=await loadWeb({claudeSandbox:false});
  const designs=web.evaluate<Graph[]>(`cliHost.enabledClis=${JSON.stringify(ready)};cliHost.tools=Object.fromEntries(cliHost.enabledClis.map(id=>[id,true]));
    ['code-audit','code-review','code-parallel','discussion','leader','dynamic-read','dynamic-write','read-only-pool'].map(id=>newPlannerWorkspace(id))`);
  for(const design of designs){
    for(const item of design.nodes)if(item.type==='agent'){
      expect(ready).toContain(item.cli);
      if(item.team)expect(item.team.allowedClis.every(cli=>ready.includes(cli))).toBe(true);
    }
  }
  const [writer,reviewer]=designs[1].nodes.filter(node=>node.type==='agent');
  expect(reviewer.permission).toBe('read-only');
  if(ready.length===2)expect(writer.cli).not.toBe(reviewer.cli);
  if(ready[0]==='claude')expect(writer.permission).toBe('workspace-write-no-shell');
  web.select('#newFlow').click();
  expect(web.select('.templateMore').textContent).toContain('试卷');
  expect(web.select('.templateMore').textContent).toContain('知识点');
  expect(web.document.querySelector('#historyList [data-starter-id]')).toBeNull();
});

test('guides a single read-only sample through free detection, directory confirmation and paid consent',async()=>{
  const web=await loadWeb({handle:request=>{
    if(request.path==='/api/environment?refresh=1')return {checks:[{id:'codex.login',status:'ok'},{id:'claude.login',status:'fail'}]};
    if(request.path==='/api/workflows'&&request.method==='POST')return {id:'quick',versionId:'v-quick'};
    if(request.path==='/api/workflows/quick/preflight')return {blocked:false,versionId:'v-quick'};
    if(request.path==='/api/workflows/quick/runs?preflight=v-quick')return {id:'quick-run'};
  }});
  const guide=()=>web.select('.onboardingCard');
  expect(guide().textContent).toContain('一个只读步骤');
  findButton(guide(),'检测环境').click();
  await vi.waitFor(()=>expect(guide().textContent).toContain('/fixture/project'),{interval:5});
  findButton(guide(),'确认项目目录').click();
  expect(web.requests.some(request=>request.method==='POST')).toBe(false);
  findButton(guide(),'运行只读项目速览').click();
  await vi.waitFor(()=>expect(web.window.sessionStorage.getItem('knotu.selectedWorkflow')).toBe('quick'),{interval:5});
  const create=web.requests.find(request=>request.path==='/api/workflows'&&request.method==='POST')!;
  expect((create.body as {graph:Graph}).graph.nodes.filter(node=>node.type==='agent')).toMatchObject([{cli:'codex',permission:'read-only'}]);
  expect(web.requests.filter(request=>request.path.includes('/runs?')&&request.method==='POST')).toHaveLength(1);
});

test('persists skipping and restarts the guide from workspace settings',async()=>{
  const first=await loadWeb();
  findButton(first.select('.onboardingCard'),'跳过引导').click();
  const stored=first.window.localStorage.getItem('knotu.onboarding.v1./fixture/project')!;
  const fresh=await loadWeb({storedOnboarding:stored,handle:request=>request.path==='/api/settings/isolation'?{staticIsolation:true}:undefined});
  expect(fresh.document.querySelector('.onboardingCard')).toBeNull();
  fresh.select('#workspaceSettings').click();
  fresh.select('#restartOnboarding').click();
  expect(fresh.select('.onboardingCard').textContent).toContain('检测环境');
});

test('leaves running workflows navigable and scopes delayed output and badges to the correct flow',async()=>{
  const a=await loadWeb({handle:request=>{
    if(request.path==='/api/settings/isolation')return {staticIsolation:true};
    if(request.method==='PUT')return {versionId:'v-a-edited'};
  }});
  a.socket.receive({type:'run',run:{...webRun('run-a','a'),status:'running'},workflowActiveRunStatus:'running'});
  for(const query of ['#workspaceSettings','#newFlow','#sidebarNew','[data-section=templates]'])
    expect(a.select<HTMLButtonElement>(query).disabled).toBe(false);
  expect(a.select<HTMLButtonElement>('#workspaceAddStep').disabled).toBe(true);
  expect(a.select('#copyWorkflow').textContent).toContain('复制');
  a.select('#workspaceSettings').click();
  expect(a.select('#dlg').textContent).toContain('提供方配置');
  a.socket.receive({type:'run',run:{...webRun('run-a','a'),status:'paused',revision:2}});
  a.evaluate("graph.goal='A 刚输入的目标';queueTaskSave();");
  expect(await a.evaluate<Promise<boolean>>("openSavedDesign('b')")).toBe(true);
  expect(a.requests.find(request=>request.method==='PUT')).toMatchObject({
    path:'/api/workflows/a',body:{graph:{uid:'a',goal:'A 刚输入的目标'}},
  });
  expect(a.window.sessionStorage.getItem('knotu.selectedWorkflow')).toBe('b');
  const b=await loadWeb({workflow:'b',handle:request=>request.method==='PUT'?{versionId:'v-b-edited'}:undefined});
  const output=vi.fn();
  b.window.addEventListener('knotu:turn-event',output);
  b.evaluate("graph.goal='B 新目标';queueTaskSave();");
  b.socket.receive({type:'output',workflowId:'a',runId:'run-a',nodeId:'worker',seq:1,event:{kind:'message',text:'A 延迟事件'}});
  expect(output).not.toHaveBeenCalled();
  b.socket.receive({type:'run',run:{...webRun('run-a','a'),status:'paused'},workflowActiveRunStatus:'paused'});
  b.select('#historyToggle').click();
  expect(b.select('[data-history-id=a] .historyRunBadge').textContent).toBe('已暂停');
  expect(b.evaluate('running')).toBe(false);
  await b.evaluate("flushWorkflow()");
  expect(b.requests.find(request=>request.method==='PUT')).toMatchObject({
    path:'/api/workflows/b',body:{graph:{uid:'b',goal:'B 新目标'}},
  });
  expect(b.evaluate('graph.uid')).toBe('b');
});

test('freezes the selected canvas on the run graph and restores its draft after execution',async()=>{
  const web=await loadWeb({handle:request=>request.path==='/api/runs/run-a/graph'?{versionId:'old',graph:{...webGraph('a'),name:'冻结版本'}}:undefined});
  web.evaluate("graph.name='仍在编辑';canvasDraft={id:'draft',diff:{}}");
  web.socket.receive({type:'run',run:{...webRun('run-a','a'),status:'running',versionId:'old'}});
  await vi.waitFor(()=>expect(web.select('#workflowName').textContent).toBe('冻结版本'),{interval:5});
  web.socket.receive({type:'run',run:{...webRun('run-a','a'),revision:2,versionId:'old'}});
  expect(web.select('#workflowName').textContent).toBe('仍在编辑');
});

test('opens an unrun or draft Agent in the editor with access to its session panel',async()=>{
  const web=await loadWeb();
  web.evaluate("editNode(find('worker'))");
  expect(web.select('#dlg').textContent).toContain('编辑 CLI 步骤');
  expect(findButton(web.select('#dlg'),'查看会话')).toBeDefined();
});

test('restores pool progress and updates the same result card on partial completion',async()=>{
  const run={...webRun('pool-run','a'),versionId:'v-a',status:'running',pools:[{nodeId:'inspection',status:'active',maxConcurrent:1,items:[
    {index:0,label:'<em>检查说明</em>',status:'running',attempts:1},
    {index:1,label:'检查入口',status:'queued',attempts:0},
  ]}]};
  const web=await loadWeb({handle:request=>{
    if(request.path==='/api/workflows/a/runs')return [{id:run.id,status:run.status}];
    if(request.path==='/api/runs/'+run.id)return run;
  }});
  web.evaluate("sideTab='result';openPanel('run')");
  await vi.waitFor(()=>expect(web.select('.poolCard').textContent).toContain('执行中'));
  expect(web.select('.poolCard').textContent).toContain('<em>检查说明</em>');
  expect(web.select('.poolCard').querySelector('em')).toBeNull();
  const finished={...run,status:'done',revision:2,pools:[{...run.pools[0],status:'done',items:[
    {...run.pools[0].items[0],status:'done',output:{result:'README 已核对'}},
    {...run.pools[0].items[1],status:'refused',attempts:1,error:'材料缺失'},
  ]}]};
  web.socket.receive({type:'run',run:finished});
  expect(web.select('.poolCard').textContent).toContain('成功 1 · 失败或拒绝 1');
  expect(web.select('.poolCard').textContent).toContain('材料缺失');
  expect(web.select('.poolCard').textContent).toContain('README 已核对');
});

test('renders on-demand configuration previews as text',async()=>{
  const values={before:'before <strong>old</strong>',after:'after <em>new</em>'};
  const web=await loadWeb({handle:({path})=>path.startsWith('/api/config-preview?')?values:undefined});
  web.evaluate(`openDialog('确认项目配置',projectConfigDetails({revision:'fixture',changes:[{
    path:'AGENTS.md',change:'modified',from:['AGENTS.md',false,'old'],to:['AGENTS.md',false,'new']
  }]})); bindConfigPreviews()`);
  const dialog=web.select('#dlg');
  const preview=web.select<HTMLDetailsElement>('[data-config-preview]');
  expect(dialog.querySelector('pre')).toBeNull();
  preview.open=true;
  await vi.waitFor(()=>expect([...dialog.querySelectorAll('pre')].map(item=>item.textContent)).toEqual(Object.values(values)));
  expect(dialog.querySelector('pre strong,pre em')).toBeNull();
});

test('opens the selected pending request in the older run and retains that selection on reconnect',async()=>{
  const runs=['new','old'].map(id=>({id,status:'running',started_at:'2025-01-01T00:00:00Z',
    waitingRequests:[{requestId:'request-'+id,kind:'approval',title:id}]}));
  const view=(id:string)=>({...webRun(id,'a'),status:'running',versionId:'v-a',interactions:[{
    id:'request-'+id,runId:id,versionId:'v-a',tokenId:'token',nodeId:'verify',kind:'approval',status:'open',revision:0,
    snapshot:{title:id,round:1,summary:'{"inputs":{"result":"ready"}}'}
  }]});
  const web=await loadWeb({handle:request=>{
    if(request.path==='/api/workflows/a/runs')return runs;
    if(request.path==='/api/runs/old')return view('old');
    if(request.path==='/api/runs/new')return view('new');
  }});
  await web.socket.open();
  expect(web.evaluate('currentRun.id')).toBe('new');
  await web.evaluate<Promise<void>>('presentLogs()');
  web.select('[data-run-id="old"][data-request-id="request-old"]').click();
  await vi.waitFor(()=>expect(web.evaluate('currentRun.id')).toBe('old'));
  expect(web.select('[data-human-request="request-old"]').textContent).toContain('等待人工审批');
  web.socket.receive({type:'run',run:view('new')});
  await web.socket.open();
  expect(web.evaluate('currentRun.id')).toBe('old');
  expect(web.document.querySelector('[data-human-request="request-new"]')).toBeNull();
});

test('onboarding handles pending configuration in the same confirmation dialog as the canvas',async()=>{
  const web=await loadWeb({handle:request=>{
    if(request.path==='/api/environment?refresh=1')return {checks:[{id:'codex.login',status:'ok'},{id:'claude.login',status:'fail'}]};
    if(request.path==='/api/workflows'&&request.method==='POST')return {id:'quick',versionId:'v-quick'};
    if(request.path==='/api/workflows/quick/preflight')return {blocked:false,versionId:'v-quick',
      projectConfig:{requiresDecision:true,revision:'config-revision',issue:'发现外部配置链接'}};
    if(request.path==='/api/workflows/quick/runs?preflight=v-quick')return {id:'quick-run'};
  }});
  const guide=()=>web.select('.onboardingCard');
  findButton(guide(),'检测环境').click();
  await vi.waitFor(()=>expect(guide().textContent).toContain('/fixture/project'));
  findButton(guide(),'确认项目目录').click();
  findButton(guide(),'运行只读项目速览').click();
  await vi.waitFor(()=>expect(web.select('#dlg').textContent).toContain('运行前确认项目配置'));
  expect(web.requests.find(request=>request.path.includes('/runs?'))).toBeUndefined();
  findButton(web.select('#dlg'),'使用受限模式运行').click();
  await vi.waitFor(()=>expect(web.requests.find(request=>request.path.includes('/runs?'))?.body)
    .toEqual({projectConfigRevision:'config-revision',projectConfigMode:'restricted'}));
});
