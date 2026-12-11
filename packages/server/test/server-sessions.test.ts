import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { prepare } from '@knotu/core';
import type { AgentNode } from '@knotu/core';
import { hasPosixFileModes, isWindows } from './platform-skips.js';
import { app, directory, fixtureRoot, messages, api, browserAuth, connect, event, start, end, link, agent, graph, linear, launch, runStatus, useProcessRunner } from './server-fixture.js';

test.each([['fresh',3],['run',1],['persistent',1]] as const)('streaming uses %s session policy', async (sessionPolicy,count) => {
  await connect();
  const fixture = linear('会话策略',agent('a','antigravity',{delivery:'stream',sessionPolicy}));
  const {id}=await api('workflows','POST',{graph:fixture},201);
  const run=await api('workflows/'+id+'/runs','POST',undefined,201);
  await event(update=>update.type==='run'&&update.run.id===run.id&&update.run.status==='done',isWindows?30000:8000);
  const sessions=await api('workflows/'+id+'/sessions/a');
  expect(sessions).toHaveLength(count);
  expect(sessions.every((item:{cli_session_id:string})=>Boolean(item.cli_session_id))).toBe(true);
  const dispatches=await api('runs/'+run.id+'/dispatches');
  expect(new Set(dispatches.map((item:{session_id:string})=>item.session_id)).size).toBe(count);
  expect(messages.some(update=>update.type==='output'&&update.event.kind==='usage')).toBe(true);
},isWindows?40000:undefined);

test('serializes a persistent session across overlapping runs and isolates takeover from the workflow', async () => {
  await connect();
  const fixture=linear('持久会话',agent('a','codex',{prompt:'[node=a] [delay=250]',sessionPolicy:'persistent'}));
  const {id}=await api('workflows','POST',{graph:fixture},201);
  const first=await api('workflows/'+id+'/runs','POST',undefined,201);
  const started=await event(update=>update.type==='dispatch'&&update.dispatch.run_id===first.id&&update.dispatch.status==='running');
  const session=started.dispatch.session_id;
  await event(update=>update.type==='output'&&update.sessionId===session&&update.event.kind==='session');
  await api('sessions/'+session+'/takeover','POST',{prompt:'during execution'},409);
  const second=await api('workflows/'+id+'/runs','POST',undefined,201);
  await event(update=>update.type==='run'&&update.run.id===second.id&&update.run.status==='done');
  const firstDone=messages.findIndex(update=>update.type==='dispatch'&&update.dispatch.run_id===first.id&&update.dispatch.status==='done');
  const secondStarted=messages.findIndex(update=>update.type==='dispatch'&&update.dispatch.run_id===second.id&&update.dispatch.status==='running');
  expect(firstDone).toBeGreaterThanOrEqual(0);
  expect(secondStarted).toBeGreaterThan(firstDone);
  const sessions=await api('workflows/'+id+'/sessions/a');
  expect(sessions).toHaveLength(1);
  expect(sessions[0]).toMatchObject({id:session,canTakeOver:true,terminal:expect.stringMatching(/^cd .* && codex resume /)});
  const before=await api('runs/'+second.id);
  const takeover=await api('sessions/'+session+'/takeover','POST',{prompt:'follow-up'},202);
  await event(update=>update.type==='dispatch'&&update.dispatch.id===takeover.id&&update.dispatch.status==='done');
  const events=await api('dispatches/'+takeover.id+'/events');
  expect(events.some(({event}:{event:{kind:string;text?:string}})=>event.kind==='message'&&event.text?.includes('续接 2'))).toBe(true);
  expect((await api('runs/'+second.id)).outputs).toEqual(before.outputs);
  expect((await api('runs/'+second.id)).revision).toBe(before.revision);
});

test.each(['fail','fresh'] as const)('preserves the original ID for missing sessions with the %s policy', async resumeFailure => {
  await connect();
  const fixture=linear('续接失败',agent('a','claude',{sessionPolicy:'persistent',resumeFailure}));
  const {id}=await api('workflows','POST',{graph:fixture},201);
  const first=await api('workflows/'+id+'/runs','POST',undefined,201);
  await event(update=>update.type==='run'&&update.run.id===first.id&&update.run.status==='done');
  const [session]=await api('workflows/'+id+'/sessions/a');
  await rm(join(fixtureRoot,'.fake-sessions',session.cli_session_id));
  const second=await api('workflows/'+id+'/runs','POST',undefined,201);
  await event(update=>update.type==='run'&&update.run.id===second.id&&update.run.status==='paused');
  const [dispatch]=await api('runs/'+second.id+'/dispatches');
  const records=await api('dispatches/'+dispatch.id+'/events');
  expect(records.some(({event}:{event:{kind:string;text?:string}})=>event.kind==='error'&&event.text?.includes('Session not found'))).toBe(true);
  const [updated]=await api('workflows/'+id+'/sessions/a');
  expect(updated.cli_session_id).toBe(session.cli_session_id);
});

test.each([['codex','openai'],['claude','anthropic']] as const)('injects %s credentials only into the scrubbed child environment', async (cli,kind) => {
  await connect();
  for(const key of ['ORCA_AGENT_SESSION_ID','ORCA_AGENT_SESSION_SPAWN_TOKEN','CLAUDECODE','CLAUDE_CODE_SESSION_ID','CODEX_THREAD_ID']){
    vi.stubEnv(key,'parent-session-marker');
  }
  const secret='random-test-secret-do-not-persist-in-events';
  vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN','ambient-oauth-must-not-appear');
  const headers: Array<{auth?:string;key?:string;beta?:string|string[]}>=[];
  const endpoint=createServer((req,res)=>{
    headers.push({auth:req.headers.authorization,key:String(req.headers['x-api-key']??''),beta:req.headers['anthropic-beta']});
    req.resume();res.end('{}');
  });
  await new Promise<void>(done=>endpoint.listen(0,'127.0.0.1',done));
  const baseUrl='http://127.0.0.1:'+(endpoint.address() as {port:number}).port+'/v1';
  try {
  const profile=await api('providers','POST',{name:'测试端点',kind,baseUrl,model:'fixture',secret},201);
  expect(profile).toMatchObject({hasSecret:true});
  expect(JSON.stringify(await api('providers'))).not.toContain(secret);
  const row=app.store.db.prepare('SELECT secret_ref FROM provider_profiles WHERE id=?').get(profile.id);
  if(hasPosixFileModes)expect((await stat(join(directory,'knotu.sqlite.secrets',String(row?.secret_ref)))).mode&0o777).toBe(0o600);
  const fixture=linear('密钥',agent('a',cli,{prompt:'[node=a] [env] [leak]',providerProfile:profile.id}));
  const {id}=await api('workflows','POST',{graph:fixture},201);
  const run=await api('workflows/'+id+'/runs','POST',undefined,201);
  const done=await event(update=>update.type==='run'&&update.run.id===run.id&&update.run.status==='done');
  expect(done.run.outputs).toEqual(['[已隐藏]']);
  const [dispatch]=await api('runs/'+run.id+'/dispatches');
  expect(JSON.stringify(await api('dispatches/'+dispatch.id+'/events'))).not.toContain(secret);
  expect(JSON.stringify(await api('runs/'+run.id+'/logs'))).not.toContain(secret);
  expect(JSON.stringify(messages)).not.toContain(secret);
  expect(headers).toEqual(cli==='codex'?[{auth:'Bearer '+secret,key:'',beta:undefined}]:[{auth:undefined,key:secret,beta:undefined}]);
  await api('providers/'+profile.id,'DELETE');
  } finally { await new Promise<void>(done=>endpoint.close(()=>done())); }
});

test('retains the end of a large event stream and keeps the newest page bounded', async ()=>{
  await connect();
  const {id}=await api('workflows','POST',{graph:linear('截断',agent('a','codex',{prompt:'[node=a] [large]'}))},201);
  const run=await api('workflows/'+id+'/runs','POST',undefined,201);
  await event(update=>update.type==='run'&&update.run.id===run.id&&update.run.status==='done',isWindows?25000:8000);
  const [dispatch]=await api('runs/'+run.id+'/dispatches');
  const {events,before,discarded}=await api('dispatches/'+dispatch.id+'/events?tail=200');
  expect(before).toBeGreaterThan(300);
  expect(discarded).toBe(0);
  expect(events.findLast((row:{event:{kind:string}})=>row.event.kind!=='stderr')?.event.kind).toBe('turn_end');
  expect(events.some(({event}:{event:{kind:string}})=>event.kind==='raw')).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(events))).toBeLessThan(600*1024);
},isWindows?30000:undefined);


test('observes the combined workflow and planner subprocess budget', async ()=>{
  await connect();
  const probe=join(fixtureRoot,'processes.ndjson');
  const barrier=join(directory,'release-overlap');
  const slow=agent('slow','codex',{permission:'read-only',prompt:'[node=slow] [probe='+probe+'] [wait-for='+barrier+']'});
  const fast=agent('fast','codex',{permission:'read-only',prompt:'[node=fast] [probe='+probe+']'});
  const fixture=graph('共享进程预算',[start,slow,fast,end],[link('start','slow'),link('start','fast'),link('slow','end'),link('fast','end')]);
  const {id}=await api('workflows','POST',{graph:fixture},201);
  const run=await api('workflows/'+id+'/runs','POST',undefined,201);
  await event(item=>item.type==='dispatch'&&item.dispatch.node_key==='fast');
  const job=randomUUID();
  await api('plans','POST',{id:job,cli:'codex',task:'[probe='+probe+'] [wait-for='+barrier+']',round:1,inputs:{code:'p'},fields:[{name:'reply',type:'string'}]},202);
  // Slow and planner cannot exit until the test has observed their start records.
  await vi.waitFor(async()=>{
    const marks=(await readFile(probe,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
    const active=new Map<string,boolean>();
    for(const mark of marks){
      if(mark.action==='start')active.set(mark.id,mark.planning);
      else active.delete(mark.id);
    }
    expect([...active.values()].sort()).toEqual([false,true]);
  },{timeout:8000});
  await writeFile(barrier,'release');
  await event(item=>item.type==='run'&&item.run.id===run.id&&item.run.status==='done');
  await vi.waitFor(async()=>expect(await api('jobs/'+job)).toMatchObject({status:'done'}));
  const active=new Map<string,boolean>();let peak=0,overlap=false;
  for(const line of (await readFile(probe,'utf8')).trim().split('\n')){
    const mark=JSON.parse(line) as {action:string;id:string;planning:boolean};
    if(mark.action==='start')active.set(mark.id,mark.planning);else active.delete(mark.id);
    peak=Math.max(peak,active.size);
    const types=[...active.values()];overlap ||= types.includes(true)&&types.includes(false);
  }
  expect([peak,overlap,active.size]).toEqual([2,true,0]);
},15000);

test('rejects an unkeyed Anthropic profile before reserving a dispatch', async () => {
  const profile=await api('providers','POST',{name:'无密钥',kind:'anthropic',baseUrl:'http://127.0.0.1:1',model:''},201);
  const {id}=await api('workflows','POST',{graph:linear('无密钥',agent('a','claude',{providerProfile:profile.id}))},201);
  const result=await api('workflows/'+id+'/runs','POST',undefined,422);
  expect(result.error).toContain('未设置密钥');
  expect(await api('workflows/'+id+'/runs')).toEqual([]);
});

test('scopes persisted sessions to the selected provider and invalidates takeover after an endpoint change', async()=>{
  await connect();
  const fixture=linear('提供方隔离',agent('a','codex',{sessionPolicy:'persistent'}));
  const {id}=await api('workflows','POST',{graph:fixture},201);
  async function run(){
    const started=await api('workflows/'+id+'/runs','POST',undefined,201);
    await event(update=>update.type==='run'&&update.run.id===started.id&&update.run.status==='done');
    return (await api('runs/'+started.id+'/dispatches'))[0].session_id as string;
  }
  const local=await run();
  const config={name:'OpenAI 测试',kind:'openai',baseUrl:'http://127.0.0.1:13371',model:'fixture'};
  const profile=await api('providers','POST',config,201);
  fixture.nodes[1]={...fixture.nodes[1],providerProfile:profile.id} as AgentNode;
  await api('workflows/'+id,'PUT',{graph:fixture});
  const custom=await run();
  expect(custom).not.toBe(local);
  expect(await run()).toBe(custom);
  await api('providers/'+profile.id,'PUT',{...config,baseUrl:'http://127.0.0.1:13372'});
  await api('sessions/'+custom+'/takeover','POST',{prompt:'must not resume at another endpoint'},409);
  expect(await run()).not.toBe(custom);
});

test('refuses persistent takeover while another run has not yet reached that Agent', async()=>{
  await connect();
  const fixture=linear('运行中的其他分支',agent('first','codex'),agent('a','codex',{sessionPolicy:'persistent'}));
  const {id}=await api('workflows','POST',{graph:fixture},201);
  const prior=await api('workflows/'+id+'/runs','POST',undefined,201);
  await event(update=>update.type==='run'&&update.run.id===prior.id&&update.run.status==='done');
  const [session]=await api('workflows/'+id+'/sessions/a');
  expect(session.canTakeOver).toBe(true);
  fixture.nodes[1]={...fixture.nodes[1],prompt:'[node=first] [delay=550]'} as AgentNode;
  await api('workflows/'+id,'PUT',{graph:fixture});
  const current=await api('workflows/'+id+'/runs','POST',undefined,201);
  await event(update=>update.type==='dispatch'&&update.dispatch.run_id===current.id&&update.dispatch.node_key==='first');
  const [busy]=await api('workflows/'+id+'/sessions/a');
  expect(busy).toMatchObject({busy:false,canTakeOver:false,terminal:null});
  await api('sessions/'+session.id+'/takeover','POST',{prompt:'blocked while another run is active'},409);
});

test('rejects option-like or malformed model IDs in workflows and provider profiles', async()=>{
  const config={name:'型号校验',kind:'openai',baseUrl:'http://127.0.0.1:13370'};
  for(const model of ['--help','model space','vendor\nmodel']){
    await api('providers','POST',{...config,model},400);
    await api('workflows','POST',{graph:linear('错误型号',agent('a','codex',{model}))},400);
  }
  await api('providers','POST',{...config,model:'vendor/models.text:v2@local'},201);
  await api('workflows','POST',{graph:linear('有效型号',agent('a','codex',{model:'vendor/text:v2@local'}))},201);
});

test('requires the configured Anthropic credential again before reserving a takeover', async()=>{
  await connect();
  const config={name:'提供方',kind:'anthropic',baseUrl:'http://127.0.0.1:15555',model:'fixture'};
  const profile=await api('providers','POST',{...config,secret:'fake-helper-key'},201);
  const graph=linear('续接认证',agent('a','claude',{providerProfile:profile.id,sessionPolicy:'persistent'}));
  const {id}=await api('workflows','POST',{graph},201);
  const run=await api('workflows/'+id+'/runs','POST',undefined,201);
  await event(update=>update.type==='run'&&update.run.id===run.id&&update.run.status==='done');
  const [session]=await api('workflows/'+id+'/sessions/a');
  await api('providers/'+profile.id,'PUT',{...config,secret:''});
  await api('sessions/'+session.id+'/takeover','POST',{prompt:'missing credentials'},422);
  expect(await api('sessions/'+session.id+'/turns')).toHaveLength(1);
});

test('truncates an oversized stdout line and still accepts the next protocol result',async()=>{
  const run=await launch(linear('长流输出',agent('long','codex',{prompt:'[node=long] [long-line]'})));
  const done=await runStatus(run.id,'done');
  expect(done.outputs).toHaveLength(1);
  const dispatch=app.store.dispatches(run.id)[0];
  const events=await api('dispatches/'+dispatch.id+'/events');
  expect(events).toEqual(expect.arrayContaining([expect.objectContaining({event:expect.objectContaining({
    kind:'stdout',text:'单条 CLI 输出过长，已截断。',
  })})]));
},12000);

test('resumes the original Codex session after project config changes and audits takeover choices',async()=>{
  const run=await launch(linear('续接项目配置',agent('a','codex',{permission:'read-only',sessionPolicy:'run'})));
  await runStatus(run.id,'done');
  const dispatch=app.store.dispatches(run.id).find(item=>item.node_key==='a')!;
  const session=app.engine.sessions.get(dispatch.session_id!);
  await writeFile(join(directory,'AGENTS.md'),'changed project instruction');
  const path='sessions/'+session.id;
  const takeover=await api(path+'/takeover','POST',{prompt:'follow-up [assert-untrusted-config]'},202);
  await vi.waitFor(()=>expect(app.store.dispatch(takeover.id)?.status).toBe('done'),{timeout:7000});
  const events=await api('dispatches/'+takeover.id+'/events');
  expect(events).toContainEqual(expect.objectContaining({event:expect.objectContaining({kind:'session',cliSessionId:session.cli_session_id})}));
  const review=await api(path+'/trust-project-config');
  await api(path+'/trust-project-config','POST',{mode:'trust',revision:review.revision});
  expect(app.store.db.prepare('SELECT * FROM session_config_decisions WHERE session_id=?').get(session.id))
    .toMatchObject({mode:'trusted',revision:review.revision,cwd:directory});
  expect(app.engine.sessions.get(session.id).cli_session_id).toBe(session.cli_session_id);
},14000);

test.each(['run','persistent'] as const)('retains context on the next %s activation after an intervening config change',async sessionPolicy=>{
  const gate=join(fixtureRoot,'next-activation');
  const run=await launch(linear('继续逐项交付',agent('a','codex',{
    permission:'read-only',sessionPolicy,delivery:'stream',prompt:'[after-tools='+gate+']',
  })));
  const first=await vi.waitFor(()=>{
    const candidate=app.store.dispatches(run.id).find(item=>item.node_key==='a');
    expect(candidate?.session_id).toBeTruthy();
    const session=app.engine.sessions.get(candidate!.session_id!);
    expect(session.cli_session_id).toBeTruthy();
    return session;
  },{timeout:6500});
  await writeFile(join(directory,'AGENTS.md'),'configuration edited while the first activation is live');
  await writeFile(gate,'release');
  const done=await runStatus(run.id,'done');
  expect(done.projectConfigWarning).toContain('AGENTS.md');
  expect(done.outputs).toHaveLength(3);
  const turns=app.store.dispatches(run.id).filter(item=>item.node_key==='a');
  expect(turns).toHaveLength(3);
  for(const turn of turns){
    const events=await api('dispatches/'+turn.id+'/events');
    expect(events).toContainEqual(expect.objectContaining({event:expect.objectContaining({kind:'session',cliSessionId:first.cli_session_id})}));
  }
},16000);

test('rechecks a legacy project snapshot on takeover without losing the native session',async()=>{
  const run=await launch(linear('旧配置会话',agent('a','codex',{permission:'read-only',sessionPolicy:'run'})));
  await runStatus(run.id,'done');
  const dispatch=app.store.dispatches(run.id).find(item=>item.node_key==='a')!;
  const session=app.engine.sessions.get(dispatch.session_id!);
  app.store.db.prepare("UPDATE runs SET project_config='[]',project_config_mode='trusted' WHERE id=?").run(run.id);
  await mkdir(join(directory,'docs'));
  await writeFile(join(directory,'docs','AGENTS.md'),'descendant absent from old scope');
  const takeover=await api('sessions/'+session.id+'/takeover','POST',{prompt:'[assert-untrusted-config]'},202);
  await vi.waitFor(()=>expect(app.store.dispatch(takeover.id)?.status).toBe('done'),{timeout:7000});
  const events=await api('dispatches/'+takeover.id+'/events');
  expect(events).toContainEqual(expect.objectContaining({event:expect.objectContaining({kind:'session',cliSessionId:session.cli_session_id})}));
  expect(events).toContainEqual(expect.objectContaining({event:expect.objectContaining({kind:'message',text:expect.stringContaining('docs/AGENTS.md')})}));
},14000);


test.each([false,true])('redacts management, profile and tool credentials (process Runner %s)',async remote=>{
  if(remote)await useProcessRunner();
  await connect();
  const management=(await browserAuth())['X-Knotu-Session'];
  const selected='selected-profile-fixture-do-not-expose',other='other-profile-fixture-do-not-expose';
  const config={kind:'openai',baseUrl:'http://127.0.0.1:1',model:'fixture'};
  await api('providers','POST',{...config,name:'Other profile',secret:other},201);
  const profile=await api('providers','POST',{...config,name:'Selected profile',secret:selected},201);
  const fixture=join(fixtureRoot,'wire-redaction-data.json');
  await writeFile(fixture,JSON.stringify({management,selected,other}));
  const run=await launch(linear('Runner cleanup and redaction',agent('a','codex',{
    prompt:'[wire-redact='+fixture+'] [credential-probe]',providerProfile:profile.id,
  })));
  const done=await runStatus(run.id,'done',7000);
  const [dispatch]=await api('runs/'+run.id+'/dispatches');
  const {token}=JSON.parse(await readFile(join(directory,'credential-probe.json'),'utf8'));
  const events=await api('dispatches/'+dispatch.id+'/events');
  const sql=app.store.db.prepare('SELECT payload_json FROM events WHERE dispatch_id=?').all(dispatch.id);
  const prompts=app.store.db.prepare('SELECT payload_json FROM turn_prompts WHERE dispatch_id=?').all(dispatch.id);
  const submissions=app.store.db.prepare('SELECT payload_json FROM submissions WHERE dispatch_id=?').all(dispatch.id);
  expect(done.outputs).toEqual(['[已隐藏] [已隐藏] [已隐藏] [已隐藏]']);
  expect(events).toContainEqual(expect.objectContaining({event:expect.objectContaining({kind:'tool_result'})}));
  expect(JSON.stringify(events)).toContain('wire fixture diagnostic');
  const observed=JSON.stringify({events,sql,prompts,submissions,messages});
  for(const secret of [management,selected,other,token])expect(observed).not.toContain(secret);
},12000);
