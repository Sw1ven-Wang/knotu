import { hasLinuxProcSocket, isWindows } from './platform-skips.js';
import { spawn } from 'node:child_process';
import { identifyProcess } from '../src/process-tree.js';
import { once } from 'node:events';
import { realpath, stat, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import { commit, createRun, prepare, reserveDispatches, schema } from '@weave/core';
import type { Data, Graph, Node } from '@weave/core';
import { startServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { app, directory, messages, api, connect, event, rawStatus, browserAuth, exchangeBootstrap, start, end, link, agent, graph, linear, replaceApp } from './server-fixture.js';

const loop: Node = { id: 'loop', name: '返工', type: 'loop', maxReworks: 2 };
const review = agent('review', 'claude', { fields: [{ name: 'approved', type: 'boolean' }, { name: 'feedback', type: 'string' }] });
function revision(name: string, id: string): Graph {
  return graph(name, [start, agent(id, 'codex'), review, loop, { ...end, type: 'end', deliver: id + '.result' }], [
    link('start', id), link(id, 'review'), link('review', 'loop', { op: 'equals', field: 'approved', value: 'false' }),
    link('review', 'end', { op: 'equals', field: 'approved', value: 'true' }), link('loop', id),
  ]);
}
const exams = graph('试卷批量生成', [start, agent('paper_a', 'codex'), agent('paper_b', 'antigravity'),
  agent('review_a', 'claude'), agent('review_b', 'claude'), { id: 'join', name: '汇合', type: 'join', joinMode: 'all' }, end], [
  link('start', 'paper_a'), link('start', 'paper_b'), link('paper_a', 'review_a'), link('paper_b', 'review_b'),
  link('review_a', 'join'), link('review_b', 'join'), link('join', 'end'),
]);
const graphs = [exams,
  revision('试题生成与审核', 'question'),
  linear('知识点抽取', agent('extract', 'codex'), agent('verify', 'claude')),
  linear('三步 CLI 协作', agent('plan', 'codex'), agent('work', 'antigravity'), agent('check', 'claude')),
  revision('专项返工循环', 'writer'),
  graph('并行汇合', [start, agent('cost', 'codex'), agent('risk', 'antigravity'), { id: 'join', name: '汇合', type: 'join', joinMode: 'all' }, end], [
    link('start', 'cost'), link('start', 'risk'), link('cost', 'join'), link('risk', 'join'), link('join', 'end'),
  ]),
  { ...linear('逐项交付', agent('stream', 'antigravity', { delivery: 'stream' })), dispatch: 'serial' } as Graph,
];
function direct(fixture: Graph) {
  let state = createRun(fixture);
  for (;;) {
    const batch = reserveDispatches(fixture, state);
    state = batch.state;
    if (!batch.tokens.length) return state.outputs;
    for (const token of batch.tokens) {
      const step = prepare(fixture, state, token);
      let output: Data | undefined;
      if (step.kind === 'agent') {
        const sequence = step.request.sequence ?? 1;
        const data = Object.fromEntries(schema(step.node).map(field => [field.name, field.type === 'boolean' ?
          step.request.round > 1 : step.node.id + ':' + step.request.round + ':' + sequence + ':' + field.name]));
        output = step.node.delivery === 'stream' ? { item: data, done: sequence >= 3, cursor: 'cursor-' + sequence } : data;
      }
      state = commit(fixture, state, token.uid, output).state;
    }
  }
}

test('creates and reopens the versioned SQLite schema with all architecture tables', () => {
  expect(app.store.db.prepare('PRAGMA user_version').get()?.user_version).toBe(40);
  expect(app.store.db.prepare('PRAGMA foreign_keys').get()?.foreign_keys).toBe(1);
  expect(app.store.db.prepare('PRAGMA journal_mode').get()?.journal_mode).toBe('wal');
  const tables = app.store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name);
  expect(tables).toEqual(expect.arrayContaining(['workflows','workflow_versions','provider_profiles','agent_sessions','runs','dispatches',
    'events','submissions','delegations','mailbox','discussions','orchestration_log','planning_sessions','planning_turns','turn_prompts','turn_usage','usage_watermarks',
    'project_config_write_windows','session_config_decisions','project_config_confirmations']));
  const second = new Store(join(directory, 'weave.sqlite'));
  expect(second.db.prepare('PRAGMA user_version').get()?.user_version).toBe(40);
  second.db.close();
});

test('upgrades a v15 store while preserving its saved graph', () => {
  const database = join(directory,'v15.sqlite');
  const previous = new Store(database);
  const saved = previous.saveWorkflow(linear('已有工作流',agent('old','codex')),'old-workflow',true);
  previous.db.exec(`DROP TABLE run_auto_resume; DROP TABLE workspace_settings; DROP TABLE planning_turns; DROP TABLE planning_sessions;
    DROP TABLE turn_prompts; DROP TABLE turn_usage; DROP TABLE usage_watermarks;
    ALTER TABLE dispatches DROP COLUMN event_bytes; ALTER TABLE dispatches DROP COLUMN event_discarded;
    ALTER TABLE dispatches DROP COLUMN last_summary; ALTER TABLE dispatches DROP COLUMN last_summary_seq;
    ALTER TABLE worktrees DROP COLUMN purpose; ALTER TABLE orchestration_log DROP COLUMN payload_bytes;
    DROP INDEX dispatches_unclean; DROP TABLE team_ledgers; DROP TABLE team_meetings;
    DROP TABLE run_members; DROP TABLE team_attempts; DROP TABLE team_activations;
    ALTER TABLE dispatches DROP COLUMN team_id; ALTER TABLE dispatches DROP COLUMN team_mail_id;
    ALTER TABLE delegations DROP COLUMN team_id; ALTER TABLE delegations DROP COLUMN team_reserved;
    ALTER TABLE mailbox DROP COLUMN team_id; ALTER TABLE mailbox DROP COLUMN team_reserved;
    ALTER TABLE dispatches DROP COLUMN side_effects; ALTER TABLE runs DROP COLUMN manual_replay;
    ALTER TABLE runs DROP COLUMN terminated_at;
    ALTER TABLE workflow_versions DROP COLUMN project_config;
    DROP TABLE human_requests; ALTER TABLE dispatches DROP COLUMN wait_reason;
    ALTER TABLE delegations DROP COLUMN mode; ALTER TABLE agent_sessions DROP COLUMN purpose; DROP TABLE publication_intents; DROP TABLE project_config_write_windows; DROP TABLE session_config_decisions; DROP TABLE project_config_confirmations; ALTER TABLE runs DROP COLUMN project_config_mode; DROP TABLE project_config_changes; ALTER TABLE runs DROP COLUMN finished_at; ALTER TABLE dispatches DROP COLUMN initial_head; ALTER TABLE runs DROP COLUMN project_config; DROP TABLE pool_items; DROP TABLE pool_activations; ALTER TABLE agent_sessions DROP COLUMN pool_worker;
    PRAGMA user_version=15;`);
  previous.db.close();
  const upgraded = new Store(database);
  try {
    expect(upgraded.db.prepare('PRAGMA user_version').get()?.user_version).toBe(40);
    expect(upgraded.workflow(saved.id).version_id).toBe(saved.versionId);
    expect(upgraded.version(saved.versionId).nodes.find(node => node.id === 'old')).toMatchObject({ cli:'codex' });
    expect(upgraded.db.prepare('SELECT count(*) AS n FROM planning_turns').get()?.n).toBe(0);
  } finally {
    upgraded.db.close();
  }
});

test('validates API and WebSocket credentials, origin and loopback host', async () => {
  const origin=new URL(app.url).origin, auth=await browserAuth();
  expect(await rawStatus({Origin:origin})).toBe(401);
  expect(await rawStatus({Origin:origin,Cookie:auth.Cookie})).toBe(401);
  expect(await rawStatus({Origin:origin,'X-Weave-Session':auth['X-Weave-Session']})).toBe(401);
  expect(await rawStatus({Origin:origin,...auth,'X-Weave-Session':'invalid'})).toBe(401);
  expect(await rawStatus({Origin:'http://other.test',...auth})).toBe(403);
  expect(await rawStatus({Host:'other.test',Origin:origin,...auth})).toBe(403);
  expect(await rawStatus(auth)).toBe(403);
  expect(await rawStatus({...auth,'Sec-Fetch-Site':'same-origin'})).toBe(200);
  const write=await fetch(app.url+'api/settings/clis',{method:'PUT',
    headers:{Origin:origin,...auth,'Content-Type':'application/json'},body:'{}'});
  expect(write.status).toBe(403);
  const events=app.url.replace('http','ws')+'api/events';
  const protocols=['weave','session.'+auth['X-Weave-Session']];
  for(const [protocol,headers,suppliedOrigin] of [
    [['weave'],{Cookie:auth.Cookie},origin],
    [protocols,{},origin],
    [protocols,{Cookie:auth.Cookie},'http://other.test'],
  ] as [string[],Record<string,string>,string][]){
    const rejected=new WebSocket(events,protocol,{origin:suppliedOrigin,headers});
    await expect(once(rejected,'open')).rejects.toThrow(/401|403/);
  }
  await connect();
  expect((await api('status')).tools).toEqual({ codex: true, claude: true, antigravity: true });
});

test('versions, pins, renames, rejects stale saves and deletes workflows', async () => {
  const incomplete = graph('空白', [start, end], []);
  const created = await api('workflows', 'POST', { graph: incomplete }, 201);
  const path = 'workflows/' + created.id;
  const saved = await api(path, 'PUT', { graph: { ...incomplete, name: '新版' }, versionId: created.versionId });
  expect(saved.versionId).not.toBe(created.versionId);
  await api(path, 'PUT', { graph: incomplete, versionId: created.versionId }, 409);
  await api(path, 'PATCH', { name: '重命名', versionId: saved.versionId });
  await api(path, 'PATCH', { pinned: true });
  expect((await api('workflows'))[0]).toMatchObject({ name: '重命名', pinned: true });
  await api(path + '/runs', 'POST', undefined, 422);
  await api(path, 'PUT', { graph: { ...incomplete, edges: [{ id: 'bad', from: 'start', to: 'end', op: 'gte', value: 80 }] } }, 400);
  await api(path, 'DELETE');
  await api(path, 'GET', undefined, 404);
});

test.each(graphs)('runs $name through HTTP, WebSocket and fake CLI', async fixture => {
  await connect();
  const { id } = await api('workflows', 'POST', { graph: fixture }, 201);
  const run = await api('workflows/' + id + '/runs', 'POST', undefined, 201);
  const completed = await event(item => item.type === 'run' && item.run.id === run.id && item.run.status === 'done');
  expect(completed.run.outputs).toEqual(direct(fixture));
  expect(messages.some(item => item.type === 'dispatch' && item.dispatch.status === 'running')).toBe(true);
  expect(messages.some(item => item.type === 'output' && item.runId === run.id)).toBe(true);
  expect((await api('runs/' + run.id + '/logs')).at(-1).title).toBe('最终输出');
  expect((await api('workflows/' + id + '/runs'))[0].status).toBe('done');
});

test('pauses a dispatch, rejects its late completion, and continues a frozen version', async () => {
  await connect();
  const fixture = linear('可暂停', agent('slow', 'codex', { prompt: '[node=slow] [delay=350]' }));
  const workflow = await api('workflows', 'POST', { graph: fixture }, 201);
  const run = await api('workflows/' + workflow.id + '/runs', 'POST', undefined, 201);
  const started = await event(item => item.type === 'dispatch' && item.dispatch.status === 'running');
  expect((await api('runs/' + run.id + '/pause', 'POST')).status).toBe('paused');
  expect(app.engine.complete(started.dispatch.id, { output: { result: 'late' } })).toBe(false);
  await api('workflows/' + workflow.id, 'PUT', { graph: { ...fixture, goal: 'later version' } });
  await api('runs/' + run.id + '/continue', 'POST', {});
  const done = await event(item => item.type === 'run' && item.run.id === run.id && item.run.status === 'done');
  expect(done.run.goal).toBe(fixture.goal);
  expect(done.run.versionId).toBe(workflow.versionId);
  expect((await api('runs/' + run.id + '/dispatches')).map((item: {status: string; attempt: number}) => [item.status,item.attempt]))
    .toEqual([['cancelled',1],['done',2]]);
});

test('recovers interrupted dispatches after reopening and only retries on request', async () => {
  await connect();
  const { id } = await api('workflows', 'POST', { graph: linear('重启', agent('slow', 'claude', { prompt: '[node=slow] [delay=350]' })) }, 201);
  const run = await api('workflows/' + id + '/runs', 'POST', undefined, 201);
  const started = await event(item => item.type === 'dispatch' && item.dispatch.status === 'running');
  await app.close({ crash: true });
  replaceApp(await startServer({ workspace: directory, database: join(directory, 'weave.sqlite'), port: 0 }));
  messages.length = 0;
  await connect();
  const recovered = await api('runs/' + run.id);
  expect(recovered.status).toBe('paused');
  expect(recovered.interrupted[0].id).toBe(started.dispatch.id);
  expect(app.engine.complete(started.dispatch.id, { output: { result: 'stale' } })).toBe(false);
  await api('runs/' + run.id + '/continue', 'POST', {}, 409);
  await api('runs/' + run.id + '/retry/' + started.dispatch.id, 'POST', {});
  await event(item => item.type === 'run' && item.run.id === run.id && item.run.status === 'done');
  const attempts = await api('runs/' + run.id + '/dispatches');
  expect(attempts[1]).toMatchObject({ status: 'done', attempt: 2 });
  expect(attempts[1].id).not.toBe(attempts[0].id);
});

test('rolls back state and dispatch status if commit cannot insert its log', async () => {
  await connect();
  const { id } = await api('workflows', 'POST', { graph: linear('事务', agent('slow', 'codex', { prompt: '[node=slow] [delay=1500]' })) }, 201);
  const run = await api('workflows/' + id + '/runs', 'POST', undefined, 201);
  const started = await event(item => item.type === 'dispatch' && item.dispatch.status === 'running');
  const before = app.store.run(run.id), logs = app.store.logs(run.id);
  app.store.db.exec("CREATE TRIGGER reject_log BEFORE INSERT ON orchestration_log BEGIN SELECT RAISE(ABORT,'test rollback'); END;");
  expect(() => app.engine.complete(started.dispatch.id, { output: { result: 'ok' } })).toThrow('test rollback');
  expect(app.store.run(run.id)).toEqual(before);
  expect(app.store.dispatch(started.dispatch.id)?.status).toBe('running');
  expect(app.store.logs(run.id)).toEqual(logs);
  app.store.db.exec('DROP TRIGGER reject_log');
  await api('runs/' + run.id + '/pause', 'POST');
});

test('plans with isolated CLI options and returns connection-test output', async () => {
  for (const cli of ['codex', 'claude', 'antigravity']) {
    const id = randomUUID();
    await api('plans', 'POST', { id, cli, task: '原样返回输入', round: 1, inputs: { code: 'probe' }, fields: [{ name: 'reply', type: 'string' }] }, 202);
    await vi.waitFor(async () => expect(await api('jobs/' + id)).toMatchObject({ status: 'done', output: { reply: 'probe' } }));
  }
});

test.each([['[failure]', '退出'], ['[invalid]', 'JSON'], ['[delay=1500]', '等候时间']])('records %s as a resumable failure', async (marker, reason) => {
  await app.close();
  replaceApp(await startServer({ workspace: directory, database: join(directory, 'weave.sqlite'), port: 0, timeoutOverride: 550 }));
  await connect();
  const workflow = await api('workflows', 'POST', { graph: linear('错误', agent('a', 'codex', { prompt: '[node=a] ' + marker })) }, 201);
  const run = await api('workflows/' + workflow.id + '/runs', 'POST', undefined, 201);
  const paused = await event(item => item.type === 'run' && item.run.id === run.id && item.run.status === 'paused');
  expect(paused.run.reason).toContain(reason);
  expect(paused.run.failedNode).toBe('a');
});

test('enforces one shared two-process limit across workflow dispatch and planning', async () => {
  await connect();
  const three = ['a', 'b', 'c'].map(id => agent(id, 'codex', { permission: 'read-only', prompt: '[node=' + id + '] [delay=160]' }));
  const fixture = graph('并发上限', [start, ...three, end], three.flatMap(a => [link('start', a.id), link(a.id, 'end')]));
  const { id } = await api('workflows', 'POST', { graph: fixture }, 201);
  const run = await api('workflows/' + id + '/runs', 'POST', undefined, 201);
  const job = randomUUID();
  await api('plans', 'POST', { id: job, cli: 'codex', task: '[delay=160]', round: 1, inputs: { code: 'probe' },
    fields: [{ name: 'reply', type: 'string' }] }, 202);
  await event(item => item.type === 'run' && item.run.id === run.id && item.run.status === 'done');
  let running = 0, peak = 0;
  for (const item of messages.filter(item => item.type === 'dispatch' && item.dispatch.run_id === run.id)) {
    running += item.dispatch.status === 'running' ? 1 : -1;
    peak = Math.max(peak, running);
  }
  expect(peak).toBe(2);
  expect(running).toBe(0);
  await vi.waitFor(async () => expect(await api('jobs/' + job)).toMatchObject({ status: 'done' }));
});

test('rejects a second server for the same database while the first is open', async () => {
  await expect(startServer({ workspace: directory, database: join(directory, 'weave.sqlite'), port: 0 }))
    .rejects.toThrow('已有 Weave 服务');
  expect((await api('status')).workspace).toBe(await realpath(directory));
});

test('finishes after the CLI exits even if a descendant inherited stdout', async () => {
  await connect();
  const fixture = linear('退出排空', agent('linger', 'codex', { prompt: '[node=linger] [linger]' }));
  const workflow = await api('workflows', 'POST', { graph: fixture }, 201);
  const before = Date.now();
  const run = await api('workflows/' + workflow.id + '/runs', 'POST', undefined, 201);
  await event(item => item.type === 'run' && item.run.id === run.id && item.run.status === 'done');
  expect(Date.now()-before).toBeLessThan(isWindows?6500:2500);
});


test.skipIf(!hasLinuxProcSocket)('stops a recorded orphan before allowing an interrupted dispatch to retry', async () => {
  const fixture = linear('残留进程', agent('slow', 'codex'));
  const workflow = await api('workflows', 'POST', { graph: fixture }, 201);
  const run = await api('workflows/' + workflow.id + '/runs', 'POST', undefined, 201);
  await app.close({ crash: true });
  const database = join(directory, 'weave.sqlite');
  const store = new Store(database);
  const orphan = spawn(process.execPath, ['-e','setTimeout(()=>{},30000)'], {detached:true,stdio:'ignore'});
  try {
    const identity = await identifyProcess(orphan.pid!);
    const gone = once(orphan,'exit');
    // Model the on-disk state after the server dies and the child stays alive.
    store.db.prepare("UPDATE runs SET status='running' WHERE id=?").run(run.id);
    store.db.prepare("INSERT INTO dispatches(id,run_id,token_id,node_key,attempt,status,started_at,process_json,process_clean) VALUES (?,?,?,?,?,'running',?,?,0)")
      .run('orphan',run.id,'999','slow',1,identity.startedAt,JSON.stringify(identity));
    store.db.close();
    replaceApp(await startServer({ workspace: directory, database, port: 0 }));
    await gone;
    expect(app.store.dispatch('orphan')).toMatchObject({status:'interrupted',process_clean:1,cleanup_error:null});
  } finally { if(orphan.exitCode===null&&orphan.signalCode===null)orphan.kill('SIGKILL'); }
});

test('prohibits retry if the previous process identity cannot be verified', async () => {
  const workflow = await api('workflows','POST',{graph:linear('禁止重试',agent('a','codex'))},201);
  const run = await api('workflows/'+workflow.id+'/runs','POST',undefined,201);
  await app.close({crash:true});
  const database=join(directory,'weave.sqlite'), store=new Store(database);
  store.db.prepare("UPDATE runs SET status='running' WHERE id=?").run(run.id);
  store.db.prepare("INSERT INTO dispatches(id,run_id,token_id,node_key,attempt,status,started_at,process_json,process_clean) VALUES (?,?,?,?,?,'running',?,?,0)")
    .run('unknown',run.id,'999','a',1,new Date().toISOString(),JSON.stringify({pid:1,platform:'other'}));
  store.db.close();
  replaceApp(await startServer({workspace:directory,database,port:0}));
  expect((await api('runs/'+run.id+'/retry/unknown','POST',{},409)).error).toContain('人工确认');
  const other=await api('workflows','POST',{graph:linear('另一个流程',agent('a','codex'))},201);
  const allowed=await api('workflows/'+other.id+'/runs','POST',undefined,201);
  expect(allowed.status).toBe('running');
  const check=(await api('environment')).checks.find((check:{id:string})=>check.id==='host.cleanup.unknown');
  const request={id:check.remedy.id,checkId:check.id,nonce:check.remedy.nonce};
  const confirmed=await api('environment/repair','POST',request);
  expect(confirmed.outcome.status).toBe('done');
  expect(await api('environment/repairs')).toContainEqual(expect.objectContaining({
    action:'confirm-process-exit',target:expect.stringContaining('派发 unknown · 节点 a'),
  }));
  const runAfter=await api('runs/'+run.id);
  expect(runAfter.cleanup).toEqual([]);
  expect(runAfter.records.at(-1).title).toBe('人工确认残留进程已结束');
  await api('environment/repair','POST',request,409);
  await api('runs/'+run.id+'/retry/unknown','POST',{},200);

});


test('uses one-time browser bootstrap and replaces legacy disk credentials on restart', async () => {
  const previous=await browserAuth(), port=app.port;
  expect((await exchangeBootstrap(app)).status).toBe(401);
  await app.close();
  const database=join(directory,'weave.sqlite');
  await writeFile(database+'.token','obsolete-fixture');
  replaceApp(await startServer({workspace:directory,database,port}));
  await expect(stat(database+'.token')).rejects.toMatchObject({code:'ENOENT'});
  const origin=new URL(app.url).origin;
  expect(await rawStatus({Origin:origin,...previous})).toBe(401);
  const bootstrap=await exchangeBootstrap(app);
  expect(bootstrap.status).toBe(200);
  const setCookie=bootstrap.headers.get('set-cookie')!;
  expect(setCookie).toMatch(/; HttpOnly; SameSite=Strict; Path=\/$/);
  const {sessionKey}=await bootstrap.json();
  expect(sessionKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const cookie=setCookie.split(';',1)[0];
  expect(await rawStatus({Origin:origin,Cookie:cookie,'X-Weave-Session':previous['X-Weave-Session']})).toBe(401);
  expect(await rawStatus({Origin:origin,Cookie:cookie,'X-Weave-Session':sessionKey})).toBe(200);
  expect((await exchangeBootstrap(app)).status).toBe(401);
});

test('expires the unused bootstrap nonce',async()=>{
  await app.close();
  replaceApp(await startServer({workspace:directory,database:join(directory,'weave.sqlite'),port:0,bootstrapTtlMs:0}));
  expect((await exchangeBootstrap(app)).status).toBe(401);
});

test('admits queued planning before the tail of a long workflow', async () => {
  await connect();
  const agents = ['a','b','c','d','e'].map(id=>agent(id,'codex',{prompt:'[node='+id+'] [delay=220]'}));
  const fixture = graph('公平', [start,...agents,end], agents.flatMap(node=>[link('start',node.id),link(node.id,'end')]));
  const {id}=await api('workflows','POST',{graph:fixture},201);
  const run=await api('workflows/'+id+'/runs','POST',undefined,201);
  await event(update=>update.type==='dispatch'&&update.dispatch.status==='running');
  const plan=randomUUID();
  await api('plans','POST',{id:plan,cli:'codex',task:'[delay=20]',round:1,inputs:{code:'fair'},fields:[{name:'reply',type:'string'}]},202);
  await vi.waitFor(async()=>expect(await api('jobs/'+plan)).toMatchObject({status:'done'}),{timeout:3500,interval:20});
  expect((await api('runs/'+run.id)).status).toBe('running');
});

test('rejects the same structural errors on canvas save, preflight and historical run startup',async()=>{
  const a=agent('a','codex'),b=agent('b','codex');
  const cases=[
    {graph:graph('无返工环',[start,a,b,end],[link('start','a'),link('a','b'),link('b','a'),link('b','end')]),error:'循环回路'},
    {graph:{...graph('无界返工',[start,a,{...loop,maxReworks:0},end],
      [link('start','a'),link('a','loop'),link('loop','a'),link('a','end')]),limit:0},error:'返工上限'},
    {graph:linear('可写主管',{...a,permission:'workspace-write',team:{allowedClis:['codex'],maxConcurrent:1,maxAgents:1,
      budget:{maxWallTimeSeconds:10,maxDispatches:5}}}),error:'必须使用只读权限'},
  ];
  for(const item of cases){
    expect((await api('workflows','POST',{graph:item.graph},422)).error).toContain(item.error);
    const saved=app.store.saveWorkflow(item.graph,randomUUID(),true);
    const checked=await api('workflows/'+saved.id+'/preflight','POST');
    expect(checked.blocked).toBe(true);
    expect(checked.issues.some((issue:{summary:string})=>issue.summary.includes(item.error))).toBe(true);
    expect((await api('workflows/'+saved.id+'/runs','POST',undefined,422)).error).toContain(item.error);
  }
},16000);
