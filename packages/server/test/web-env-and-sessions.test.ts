import { expect, test, vi } from 'vitest';
import { loadWeb } from './web-harness.js';

test('environment streams check badges and moves disabled CLIs into the collapsible group',async()=>{
  const check={id:'codex.install',label:'Codex 安装',status:'ok',summary:'已安装',detail:'/fixture/codex',durationMs:3};
  let enabledClis=['codex','claude'],controller:ReadableStreamDefaultController<Uint8Array>,scans=0;
  const web=await loadWeb({handle:request=>{
    if(request.path==='/api/environment/deep')return {};
    if(request.path==='/api/settings/clis'&&request.method==='PUT'){
      enabledClis=(request.body as {enabled:boolean}).enabled?['codex','claude']:['codex'];
      return {enabledClis};
    }
    if(request.path==='/api/environment?stream=1'){
      if(scans++)return new Response(JSON.stringify({type:'remedies',enabledClis,checks:[check],repairs:[]})+'\n');
      return new Response(new ReadableStream<Uint8Array>({start(stream){controller=stream;}}));
    }
  }});
  const send=(event:unknown)=>controller.enqueue(new TextEncoder().encode(JSON.stringify(event)+'\n'));
  web.evaluate('openEnvironment()');
  const badge=web.select('[data-env-group=codex] [data-env-state]');
  expect(badge.textContent).toContain('检测');
  send({type:'begin',checks:[{id:check.id,label:check.label}]});
  send({type:'check',check});
  await vi.waitFor(()=>expect(web.select('[data-check-id="codex.install"]').textContent).toContain('已安装'),{interval:5});
  expect(badge.textContent).toContain('可用');
  send({type:'end',checkedAt:'2026-01-01T12:00:00Z'});
  controller!.close();
  await vi.waitFor(()=>expect(web.select<HTMLButtonElement>('#envRefresh').disabled).toBe(false),{interval:5});
  web.select('[data-env-disable=claude]').click();
  await vi.waitFor(()=>expect(web.select('[data-env-group=claude]').hidden).toBe(true),{interval:5});
  await vi.waitFor(()=>expect(web.select<HTMLButtonElement>('#envRefresh').disabled).toBe(false),{interval:5});
  web.select('#envShowAll').click();
  expect(web.select<HTMLDetailsElement>('#envDisabled').open).toBe(true);
  web.select('[data-env-enable=claude]').click();
  await vi.waitFor(()=>expect(web.select('[data-env-group=claude]').hidden).toBe(false),{interval:5});
  expect(web.requests.filter(request=>request.path==='/api/settings/clis')).toEqual([
    {path:'/api/settings/clis',method:'PUT',body:{cli:'claude',enabled:false}},
    {path:'/api/settings/clis',method:'PUT',body:{cli:'claude',enabled:true}},
  ]);
});

test('new Claude steps on a host without the terminal sandbox select the no-shell permission',async()=>{
  const web=await loadWeb({claudeSandbox:false});
  expect(web.evaluate("cliStep('claude').permission")).toBe('workspace-write-no-shell');
  web.evaluate("editCliStep({...find('worker'),cli:'claude',permission:undefined})");
  expect(web.select<HTMLSelectElement>('select[name=permission]').value).toBe('workspace-write-no-shell');
  web.input('select[name=cli]','codex');
  expect(web.select<HTMLSelectElement>('select[name=permission]').value).toBe('workspace-write');
  web.input('select[name=cli]','claude');
  expect(web.select<HTMLSelectElement>('select[name=permission]').value).toBe('workspace-write-no-shell');
  web.evaluate("editCliStep({...find('worker'),cli:'claude',permission:'read-only'})");
  expect(web.select<HTMLSelectElement>('select[name=permission]').value).toBe('read-only');
});

test('session panel lazily pages events, shows prompt boundaries and updates takeover controls',async()=>{
  const recent=Array.from({length:200},(_,index)=>({seq:index+302,event:{kind:'message',text:'事件 '+(index+302)}}));
  const web=await loadWeb({handle:({path})=>{
    if(path==='/api/workflows/a/sessions/worker')return [
      {id:'busy',cli:'codex',policy:'run',cli_session_id:'busy-session',busy:true,canTakeOver:false},
      {id:'ready',policy:'persistent',cli_session_id:'ready-session',busy:false,canTakeOver:true,terminal:'codex resume ready-session'},
    ];
    if(path==='/api/sessions/busy/turns')return [
      ...Array.from({length:20},(_,i)=>({id:'history-'+i,status:'done'})),{id:'dispatch-1',status:'running'},
    ];
    if(path==='/api/dispatches/dispatch-1/events?tail=200')return {events:recent,before:302,discarded:0};
    if(path==='/api/dispatches/dispatch-1/events?tail=200&before=303')return {
      events:[{seq:301,event:{kind:'message',text:'更早的事件'}}],before:null,discarded:0,
    };
    if(path==='/api/dispatches/dispatch-1/prompts')return [{seq:1,isolated:true,sections:[
      {kind:'task',text:'执行任务'},{kind:'data',text:'上游输入'}]}];
    if(path==='/api/sessions/ready/turns')return [];
  }});
  web.evaluate("openNodeSession(find('worker'))");
  await vi.waitFor(()=>expect(web.document.querySelector('[data-seq="501"]')?.textContent).toContain('事件 501'),{interval:5});
  expect(web.requests.filter(request=>request.path.includes('/events?'))).toHaveLength(1);
  expect(web.document.querySelectorAll('.sessionEventRow')).toHaveLength(200);
  expect(web.select('.sessionControls').textContent).toContain('任务执行中不可接管');
  expect(web.document.querySelector('.sessionResume')).toBeNull();
  web.socket.receive({type:'output',dispatchId:'dispatch-1',sessionId:'busy',seq:501,event:{kind:'message',text:'重复'}});
  web.socket.receive({type:'output',dispatchId:'dispatch-1',sessionId:'busy',seq:502,event:{kind:'message',text:'实时更新'}});
  expect(web.document.querySelectorAll('.sessionEventRow')).toHaveLength(200);
  await vi.waitFor(()=>expect(web.document.querySelector('[data-seq="502"]')?.textContent).toContain('实时更新'),{interval:5});
  web.select<HTMLDetailsElement>('details[open] .sessionPrompt').open=true;
  await vi.waitFor(()=>expect(web.select('details[open] .sessionPrompt').textContent).toContain('不可信上游数据'),{interval:5});
  web.select('details[open] [data-earlier]').click();
  await vi.waitFor(()=>expect(web.document.querySelector('[data-seq="301"]')?.textContent).toContain('更早'),{interval:5});
  web.input('.sessionMenu','ready');
  await vi.waitFor(()=>expect(web.document.querySelector('.sessionResume')).not.toBeNull(),{interval:5});
  expect(web.select('.sessionControls pre').textContent).toBe('codex resume ready-session');
  expect(web.document.querySelectorAll('.sessionEventRow')).toHaveLength(0);
});

test('shows adjacent Antigravity messages as one bubble',async()=>{
  const web=await loadWeb({handle:({path})=>{
    if(path==='/api/workflows/a/sessions/worker')return [{id:'agy',cli:'antigravity',policy:'run'}];
    if(path==='/api/sessions/agy/turns')return [{id:'speech',status:'done'}];
    if(path==='/api/dispatches/speech/events?tail=200')return {before:null,discarded:0,events:[
      {seq:1,event:{kind:'message',text:'同一'}},{seq:2,event:{kind:'message',text:'条发言'}},
    ]};
  }});
  web.evaluate("openNodeSession(find('worker'))");
  await vi.waitFor(()=>expect(web.document.querySelector('.sessionMessage')?.textContent).toContain('同一条发言'),{interval:5});
  expect(web.document.querySelectorAll('.sessionMessage')).toHaveLength(1);
});

test('loads older historical turns without opening their event streams',async()=>{
  const web=await loadWeb({handle:({path})=>{
    if(path==='/api/workflows/a/sessions/worker')return [{id:'persisted',cli:'codex',policy:'persistent'}];
    if(path==='/api/sessions/persisted/turns')return Array.from({length:100},(_,index)=>({id:'turn-'+(index+2),status:'done'}));
    if(path==='/api/sessions/persisted/turns?before=turn-2')return [{id:'turn-1',status:'done'}];
    if(path==='/api/dispatches/turn-101/events?tail=200')return {before:null,discarded:0,events:[]};
  }});
  web.evaluate("openNodeSession(find('worker'))");
  await vi.waitFor(()=>expect(web.select('[data-turn-older]').hidden).toBe(false),{interval:5});
  web.select('[data-turn-older]').click();
  await vi.waitFor(()=>expect(web.document.querySelectorAll('.sessionRound')).toHaveLength(101),{interval:5});
  expect(web.requests.filter(request=>request.path.includes('/events?')).every(request=>request.path.includes('/turn-101/'))).toBe(true);
});

test('CLI choices use the live directory, including unavailable and unbranded entries',async()=>{
  const web=await loadWeb({handle:request=>request.path==='/api/status'?{
    workspace:'/fixture/project',gitWorkspace:true,enabledClis:['codex'],tools:{codex:true},
    cliDirectory:[
      {id:'codex',label:'Codex unavailable',command:'codex',enabled:true,available:false,reason:'未安装',permissions:[]},
      {id:'claude',label:'Claude disabled',command:'claude',enabled:false,available:true,reason:'已停用',permissions:[]},
      {id:'new-cli',label:'Server CLI',command:'example',enabled:true,available:true,permissions:[{id:'read-only',available:true}]},
    ],
  }:undefined});
  expect(web.evaluate('Array.from(readyTemplateClis())')).toEqual(['new-cli']);
  expect(web.evaluate('cliBadge("new-cli")')).toMatchObject({title:'Server CLI',icon:'workflow'});
  expect(web.evaluate('cliBadge("legacy-cli")')).toMatchObject({title:'legacy-cli · 未知 CLI'});
  web.evaluate('editCliStep(find("worker"))');
  expect(web.select<HTMLSelectElement>('[name=cli]').textContent).toContain('Codex unavailable · 未安装');
});
