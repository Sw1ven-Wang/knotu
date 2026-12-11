import { expect, test, vi } from 'vitest';
import { loadWeb, webGraph, webRun } from './web-harness.js';

const button=(root:ParentNode,text:string)=>[...root.querySelectorAll('button')].find(item=>item.textContent===text)!;

test('clarification accepts a choice and free text and offers recommended defaults',async()=>{
  const web=await loadWeb();
  web.evaluate(`document.body.append(clarifyCard({id:'clarify',output:{questions:[
    {text:'检查范围？',options:['全项目','当前目录']}
  ]}},true))`);
  const card=web.select('.clarifyCard'),send=button(card,'发送回答');
  expect(send.disabled).toBe(true);
  expect(button(card,'按推荐默认直接给出方案').disabled).toBe(false);
  web.input('.planFree textarea','仅看测试','input');
  expect(send.disabled).toBe(false);
  web.input('.planFree textarea','  ','input');
  expect(send.disabled).toBe(true);
  web.select<HTMLInputElement>('.clarifyCard input[value="1"]').click();
  web.input('.planFree textarea','排除依赖','input');
  expect(send.disabled).toBe(false);
  expect(web.evaluate('questionForm')).toMatchObject({answers:{0:1},free:'排除依赖'});
});

test('restatement invalidates write authorization when scope or role CLI changes',async()=>{
  const web=await loadWeb();
  web.evaluate(`document.body.append(restateCard({
    goal:'修正单元测试',deliverable:'Git 提交',acceptance:'测试通过',
    scope:'worktree',assumptions:[],bounds:{limit:12},
    roles:[{id:'writer',name:'实现',cli:'codex',permission:'workspace-write',responsibility:'改代码'}]
  },true,1))`);
  const card=web.select('.restateCard'),submit=button(card,'确认需求，生成草稿');
  expect(card.querySelector('details')?.open).toBe(true);
  const grant=web.select<HTMLInputElement>('.planGrant input');
  expect(submit.disabled).toBe(true);
  grant.click();
  expect(submit.disabled).toBe(false);
  web.input('[data-plan-scope]','result-branch');
  expect(grant.checked).toBe(false);
  expect(submit.disabled).toBe(true);
  grant.click();
  web.input('[data-role-cli]','claude');
  expect(grant.checked).toBe(false);
  expect(submit.disabled).toBe(true);
  web.input('[data-plan-scope]','read-only');
  expect(web.select('.planGrant').hidden).toBe(true);
  expect(submit.disabled).toBe(false);
});

test('shows server-provided completion choices and replays the same intent when selections match',async()=>{
  const restatement={goal:'修正单元测试',deliverable:'改动',acceptance:'测试通过',scope:'current-branch',
    assumptions:[],bounds:{limit:12},
    roles:[{id:'writer',name:'实现',cli:'codex',permission:'workspace-write',responsibility:'改代码'}]};
  const session={id:'plan',stage:'awaiting_intent',revision:2,restatement,
    turns:[{id:'restate',status:'done',input:{text:''},output:{stage:'restate',restatement}}]};
  let calls=0;
  const web=await loadWeb({handle:request=>{
    if(!request.path.endsWith('/confirm-intent'))return;
    if(++calls===2)return {...session,revision:3,stage:'drafting'};
    return Response.json({error:'请确认写入',code:'incomplete-intent',scope:{current:'current-branch',options:['read-only','current-branch']},
      missing:[{roleId:'writer',options:{nodeType:['agent'],cli:[
        {id:'codex',permissions:['read-only','workspace-write']},{id:'claude',permissions:['read-only','workspace-write-no-shell']} ]},
      recommended:{nodeType:'agent',cli:'codex',permission:'workspace-write'}}]},{status:422});
  }});
  web.evaluate('updatePlanningSession('+JSON.stringify(session)+')');
  web.select<HTMLInputElement>('.restateCard .planGrant input').click();
  button(web.select('.restateCard'),'确认需求，生成草稿').click();
  await vi.waitFor(()=>expect(web.select('.intentCompletionCard details').hasAttribute('open')).toBe(true));
  expect(web.select<HTMLSelectElement>('[data-role-type]').value).toBe('agent');
  expect(web.select<HTMLSelectElement>('[data-role-cli]').value).toBe('codex');
  web.input('.intentCompletionCard [data-role-cli]','claude');
  expect([...web.select<HTMLSelectElement>('[data-role-permission]').options].map(option=>option.value))
    .toEqual(['read-only','workspace-write-no-shell']);
  web.input('.intentCompletionCard [data-role-cli]','codex');
  web.input('.intentCompletionCard [data-role-permission]','workspace-write');
  web.select<HTMLInputElement>('.intentCompletionCard .planGrant input').click();
  button(web.select('.intentCompletionCard'),'确认补全并生成草稿').click();
  await vi.waitFor(()=>expect(calls).toBe(2));
  const payloads=web.requests.filter(request=>request.path.endsWith('/confirm-intent')).map(request=>
    request.body as {overrides:unknown;approval:unknown});
  expect(payloads[0].overrides).toEqual(payloads[1].overrides);
  expect(payloads[0].approval).toEqual(payloads[1].approval);
});

test('outline opens a canvas highlighting additions, changes and removals',async()=>{
  const web=await loadWeb();
  const draft=webGraph();
  draft.nodes.push({...draft.nodes[1],id:'new',name:'新增审核',x:240,y:280});
  draft.nodes.push({id:'rework',type:'loop',name:'附加返工',x:320,y:360});
  const session={id:'plan',stage:'awaiting_structure',revision:4,draftRevision:2,draft,
    intent:{restatement:{humanApproval:'none',controls:[]}},
    diff:{nodes:{added:['new','rework'],changed:['worker'],removed:['old']},
      edges:{added:[],changed:[],removed:[]},channels:{added:[],changed:[],removed:[]}},
    removed:{nodes:[{id:'old',type:'agent',name:'旧节点',x:218,y:430}]},
    turns:[{id:'outline',status:'done',inputRevision:1,input:{text:''},output:{stage:'plan',notes:'新增审核'}}]};
  web.evaluate('updatePlanningSession('+JSON.stringify(session)+')');
  button(web.select('.outlineCard'),'查看草稿').click();
  expect(web.select('#planningBanner').textContent).toContain('草稿预览');
  expect(web.select('#nodes .node.planAdded[data-id=new]').textContent).toContain('新增审核');
  expect(web.select('#nodes .node.planChanged[data-id=worker]').textContent).toContain('worker');
  expect(web.select('#nodes .node.planRemoved').textContent).toContain('旧节点');
  expect(web.select('.planExtraControls').textContent).toContain('附加返工');
});

test('run card shows quota countdown and submits extra dispatches for a reserved budget',async()=>{
  const run={...webRun('run-a','a'),revision:2,status:'paused',quotaPaused:true,autoResumeAt:Date.now()+125_000,
    teams:[{ownerNode:'worker',activeElapsedSeconds:4,maxWallTimeSeconds:60,dispatches:2,reserved:1,maxDispatches:4,exhausted:'dispatches'}]};
  const web=await loadWeb({handle:request=>request.path==='/api/runs/run-a/continue'?({...run,status:'running',revision:3}):undefined});
  web.socket.receive({type:'run',run});
  const card=web.select('.planRunCard');
  expect(card.textContent).toContain('正式版本 v3');
  expect(web.select('.autoResumeCard').textContent).toContain('提供方额度耗尽');
  expect(web.select('[data-auto-resume-at]').textContent).toMatch(/2 分 \d 秒/);
  expect(button(card,'取消自动继续').disabled).toBe(false);
  button(card,'追加 10 次派发并继续').click();
  await vi.waitFor(()=>expect(web.requests).toContainEqual({
    path:'/api/runs/run-a/continue',method:'POST',body:{teamBudget:{ownerNode:'worker',addDispatches:10}},
  }),{interval:5});
});

test('workflow switch flushes the pending save and ignores the previous workflow socket updates',async()=>{
  const a=await loadWeb({handle:request=>request.method==='PUT'?{versionId:'v-a-edited'}:undefined});
  a.evaluate("graph.goal='A 的未保存修改'; queueTaskSave();");
  expect(a.requests.some(request=>request.method==='PUT')).toBe(false);
  expect(await a.evaluate<Promise<boolean>>("openSavedDesign('b')")).toBe(true);
  expect(a.window.sessionStorage.getItem('knotu.selectedWorkflow')).toBe('b');
  expect(a.requests.filter(request=>request.method==='PUT')).toEqual([
    {path:'/api/workflows/a',method:'PUT',body:{versionId:'v-a',graph:{...webGraph('a'),goal:'A 的未保存修改'}}},
  ]);
  // A new page models the real full navigation without relying on jsdom navigation.
  const b=await loadWeb({workflow:'b'});
  b.socket.receive({type:'run',run:webRun()});
  b.socket.receive({type:'run',run:{...webRun('run-a','a'),status:'running',revision:99}});
  b.socket.receive({type:'output',runId:'run-a',nodeId:'worker',dispatchId:'old',seq:1,event:{kind:'message',text:'上一个工作流'}});
  expect(b.evaluate('currentRun.id')).toBe('run-b');
  expect(b.evaluate('runProgress.size')).toBe(0);
  expect(b.evaluate('graph.goal')).toBe('初始目标');
  expect(b.requests.some(request=>request.method==='PUT')).toBe(false);
});

test('approval cards restore from run state, render untrusted strings as text and disable paused or stale decisions',async()=>{
  const sha='f'.repeat(40), untrusted='<img src=x onerror="alert(1)">';
  const approval={id:'approval',runId:'run-a',versionId:'v-a',nodeId:'human',tokenId:'4',
    status:'open',revision:2,snapshot:{title:untrusted,instructions:untrusted,summary:untrusted,round:1},
    candidate:{id:'artifact',sha}};
  const run={...webRun('run-a','a'),status:'running',revision:3,waiting:['human'],
    waitReasons:{human:'approval'},interactions:[approval]};
  const cancelled={...run,status:'done',revision:4,interactions:[{...approval,revision:3,status:'cancelled'}]};
  const web=await loadWeb({handle:request=>{
    if(request.path.endsWith('/diff'))return {sha,base:'0'.repeat(40),diff:untrusted};
    if(request.method==='POST')return Response.json({error:'审批已失效'},{status:409});
    if(request.path==='/api/runs/run-a')return cancelled;
  }});
  web.socket.receive({type:'run',run:{...run,status:'paused',interactionResumeBlocked:'正在等待额度'}});
  let card=web.select('.approvalCard');
  expect(card.textContent).toContain('等待人工审批');
  expect(card.textContent).toContain(sha);
  expect(card.textContent).toContain(untrusted);
  expect(card.querySelector('img')).toBeNull();
  expect(button(card,'继续并批准').disabled).toBe(true);
  expect(card.textContent).toContain('正在等待额度');
  button(card,'查看候选 diff').click();
  await vi.waitFor(()=>expect(web.select('.approvalDiff').textContent).toBe(untrusted));
  expect(web.select('.approvalDiff').querySelector('img')).toBeNull();
  web.evaluate('dlg.close()');
  web.socket.receive({type:'run',run});
  web.input('.approvalCard textarea','请核对','input');
  web.socket.receive({type:'run',run});
  card=web.select('.approvalCard');
  expect(card.querySelector('textarea')?.value).toBe('请核对');
  button(card,'驳回').click();
  await vi.waitFor(()=>expect(web.select('.approvalCard').textContent).toContain('审批已取消'));
  expect(web.requests).toContainEqual({path:'/api/runs/run-a/interactions/approval',method:'POST',
    body:{expectedRevision:2,decision:'reject',comment:'请核对'}});
  expect(button(web.select('.approvalCard'),'批准')).toBeUndefined();
});

test('sends each allowed paused interaction as a single resume-and-decide request',async()=>{
  const approval={id:'p',kind:'approval',status:'open',revision:3,snapshot:{title:'审批',summary:'{}',round:1}};
  const question={id:'q',kind:'question',status:'open',revision:1,answerable:true,snapshot:{title:'问题',question:'范围？',options:['全项目']}};
  const run={...webRun('run-a','a'),status:'paused',interactionResumeBlocked:null,revision:7,interactions:[approval,question]};
  const web=await loadWeb({handle:request=>request.path.endsWith('/run-a')?run:request.method==='POST'?{}:undefined});
  web.socket.receive({type:'run',run});
  button(web.select('[data-human-request="p"]'),'继续并退回').click();
  await vi.waitFor(()=>expect(web.requests).toContainEqual({path:'/api/runs/run-a/interactions/p',method:'POST',
    body:{expectedRevision:3,decision:'reject',comment:'',resume:true}}));
  button(web.select('.questionCard'),'全项目').click();
  expect(button(web.select('.questionCard'),'保存回答').disabled).toBe(false);
  button(web.select('.questionCard'),'继续并回答').click();
  await vi.waitFor(()=>expect(web.requests).toContainEqual({path:'/api/runs/run-a/interactions/q',method:'POST',
    body:{expectedRevision:1,answer:'全项目',resume:true}}));
  expect(web.requests.some(request=>request.path.endsWith('/continue'))).toBe(false);
});

test('the human approval template includes a valid gated release and the rejection feedback loop',async()=>{
  const web=await loadWeb();
  const design=web.evaluate<ReturnType<typeof webGraph>>('createHumanApprovalDesign()');
  expect(design.nodes.find(node=>node.id==='end')).toMatchObject({requiredHumanApproval:'human-approval'});
  expect(design.edges).toContainEqual(expect.objectContaining({from:'human-approval',to:'human-rework',field:'approved',value:'false'}));
  expect(web.evaluate('KnotuCore.validateGraph(createHumanApprovalDesign())')).toEqual([]);
});

test('question cards use text for options and answers, share drafts across panels and refresh on submission',async()=>{
  const text='<img src=x onerror="alert(1)">';
  const question={id:'q',runId:'run-a',nodeId:'worker',kind:'question',sessionId:'ask-session',status:'open',answerable:true,
    revision:0,snapshot:{title:'只读审查',question:text,options:[text,'全项目']},sequence:1};
  const run={...webRun('run-a','a'),status:'running',interactions:[question],revision:2,waiting:['worker'],waitReasons:{worker:'human'}};
  let current={...run,status:'paused'};
  const web=await loadWeb({handle:request=>{
    if(request.path==='/api/workflows/a/sessions/worker')return [{id:'ask-session',run_id:'run-a',busy:true}];
    if(request.path==='/api/sessions/ask-session/turns')return [];
    if(request.path==='/api/runs/run-a')return current;
    if(request.path==='/api/runs/run-a/interactions/q'){
      current={...run,revision:3,status:'done',waiting:[],interactions:[{
        ...question,status:'resolved',revision:1,...{answer:{answer:text+'补充'}}}]};
      return current.interactions[0];
    }
  }});
  web.socket.receive({type:'run',run:current});
  let card=web.select('.questionCard');
  expect(button(card,'保存回答').disabled).toBe(true);
  expect(card.querySelector('textarea')?.disabled).toBe(false);
  expect(card.textContent).toContain('继续运行时才发送给 Agent');
  current=run;
  web.socket.receive({type:'run',run});
  card=web.select('.questionCard');
  expect(card.querySelector('img')).toBeNull();
  button(card,text).click();
  expect(card.querySelector('textarea')?.value).toBe(text);
  web.input('.questionCard textarea',text+'补充','input');
  web.evaluate("openNodeSession(find('worker'))");
  await vi.waitFor(()=>expect(web.select('.sessionQuestions textarea').getAttribute('maxlength')).toBe('3000'));
  const reader=web.select('.sessionQuestions .questionCard');
  expect(reader.querySelector('textarea')?.value).toBe(text+'补充');
  button(reader,'发送回答').click();
  await vi.waitFor(()=>expect(web.select('.sessionQuestions .questionCard').textContent).toContain('已回答'));
  expect(web.select('#plannerRunCard .questionCard').textContent).toContain(text+'补充');
  expect(web.requests).toContainEqual({
    path:'/api/runs/run-a/interactions/q',method:'POST',body:{expectedRevision:0,answer:text+'补充'},
  });
});

test('renders a consultation as text and opens its selected isolated session',async()=>{
  const untrusted='<img src=x onerror="alert(1)">';
  const web=await loadWeb({handle:request=>{
    if(request.path==='/api/workflows/a/sessions/worker')return [
      {id:'regular',policy:'persistent',run_id:'run-a'},
      {id:'consult',purpose:'consultation',policy:'fresh',run_id:'run-a',cli_session_id:'test-native',canTakeOver:false}];
    if(request.path==='/api/sessions/consult/turns')return [{id:'child',turn_kind:'delegate',status:'done'}];
    if(request.path==='/api/dispatches/child/events')return [];
  }});
  const shown={...webRun('run-a','a'),status:'running',waitReasons:{worker:'ask'},waiting:['worker'],
    consultations:[{id:'question',from:'worker',to:'worker',question:untrusted,status:'running',sessionId:'consult'}]};
  web.socket.receive({type:'run',run:shown});
  expect(web.select('.consultationCard').textContent).toContain('咨询进行中');
  web.socket.receive({type:'run',run:{...shown,revision:2,status:'done',
    consultations:[{...shown.consultations[0],status:'done',result:{answer:untrusted}}]}});
  const card=web.select('.consultationCard');
  expect(card.textContent).toContain(untrusted);
  expect(card.querySelector('img')).toBeNull();
  button(card,'查看咨询会话').click();
  await vi.waitFor(()=>expect(web.select('.sessionIdentity').textContent).toContain('独立只读咨询会话'));
  expect(web.select('.sessionMenu').getAttribute('aria-label')).toBe('选择会话');
  expect(web.evaluate("newPlannerWorkspace('agent-consultation').channels[0].kinds")).toEqual(['ask']);
});

test('renders frozen approval inputs as named text fields and folds internal bindings',async()=>{
  const web=await loadWeb();
  const cards=web.evaluate<HTMLElement[]>(`approvalCards({
    id:'approval-structured',status:'running',versionNumber:2,interactions:[{
      id:'request',runId:'internal-run',versionId:'internal-version',tokenId:'internal-token',kind:'approval',status:'open',
      snapshot:{title:'审核交付',round:2,summary:JSON.stringify({inputs:{note:'<img src=x>',artifact:{kind:'git-commit',id:'internal-artifact',sha:'abc'}}})},
      candidate:{id:'internal-artifact',sha:'abc'}
    }]
  })`);
  const card=cards[0];
  expect([...card.querySelectorAll('dt')].map(item=>item.textContent)).toEqual(['note','artifact']);
  expect([...card.querySelectorAll('dd')].map(item=>item.textContent)).toEqual(['<img src=x>','abc']);
  expect(card.querySelector('img')).toBeNull();
  const detail=[...card.querySelectorAll('details')].find(item=>item.querySelector('summary')?.textContent==='详情');
  expect(detail?.open).toBe(false);
  expect(detail?.textContent).toContain('internal-artifact');
  expect(card.querySelector('.approvalFields')?.textContent).not.toContain('internal-artifact');
});

test('shows publication retry and termination while preserving the Git diagnostic',async()=>{
  const web=await loadWeb();
  web.socket.receive({type:'run',run:{...webRun('publication-run','a'),status:'paused',publicationPending:true,
    reason:'发布需要对账。fatal: fixture ref is locked。可继续重试发布，或选择「终止运行」。',interrupted:[]}});
  expect(web.select('#recovery').textContent).toBe('重试发布');
  expect(web.select('#terminateRun').textContent).toBe('终止运行');
  expect(web.select('#status').textContent).toContain('fixture ref is locked');
});

test('renders structured delivery fields in the run card and adapts the initial canvas to its bounds',async()=>{
  const web=await loadWeb();
  const outputs=['```json\n'+JSON.stringify({结论:'<strong>已完成</strong>',检查:['测试通过'],可发布:false})+'\n```'];
  web.socket.receive({type:'run',run:{...webRun('delivery','a'),outputs}});
  const result=web.select('.runDelivery');
  expect(Array.from(result.querySelectorAll('dt'),element=>element.textContent)).toEqual(['结论','检查','可发布']);
  expect(result.textContent).toContain('<strong>已完成</strong>');
  expect(result.textContent).toContain('测试通过');
  expect(result.textContent).toContain('false');
  expect(result.querySelector('strong')).toBeNull();
  expect(result.textContent).not.toContain('```json');

  expect(web.evaluate(`(()=>{
    Object.defineProperties(view,{clientWidth:{value:520},clientHeight:{value:360}});
    view.scrollTo=()=>{};
    fittedView=null;refitViewport();
    const {lo,hi,top,bt}=canvasBounds();
    return lo*zoom+pan.x>=20&&hi*zoom+pan.x<=500&&top*zoom+pan.y>=20&&bt*zoom+pan.y<=340;
  })()`)).toBe(true);
});
