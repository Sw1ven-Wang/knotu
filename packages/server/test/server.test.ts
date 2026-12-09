import { spawn } from 'node:child_process';
import { identifyProcess } from '../src/process-tree.js';
import { once } from 'node:events';
import { mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import { commit, createRun, prepare, reserveDispatches, schema } from '@weave/core';
import type { AgentNode, Cli, Data, Edge, Graph, Node } from '@weave/core';
import { startServer } from '../src/server.js';
import { Store } from '../src/store.js';

let app: Awaited<ReturnType<typeof startServer>>;
let directory: string;
let socket: WebSocket | undefined;
let messages: Record<string, any>[];

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'weave-test-'));
  const fake = fileURLToPath(new URL('./fixtures/fake-cli.mjs', import.meta.url));
  vi.stubEnv('WEAVE_TEST_CLI_CODEX', fake);
  vi.stubEnv('WEAVE_TEST_CLI_CLAUDE', fake);
  vi.stubEnv('WEAVE_TEST_CLI_ANTIGRAVITY', fake);
  app = await startServer({ workspace: directory, database: join(directory, 'weave.sqlite'), port: 0 });
  messages = [];
});
afterEach(async () => {
  socket?.terminate();socket=undefined;
  await app?.close();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

async function api(path: string, method = 'GET', data?: unknown, expected = 200) {
  const response = await fetch(app.url + 'api/' + path, {
    method, headers: { Origin: new URL(app.url).origin, Authorization: 'Bearer ' + app.token,
      ...(data === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const result = await response.json();
  expect(response.status, JSON.stringify(result)).toBe(expected);
  return result;
}
async function connect() {
  socket = new WebSocket(app.url.replace('http', 'ws') + 'api/events', ['weave', 'token.' + app.token], { origin: new URL(app.url).origin });
  socket.on('message', packet => messages.push(JSON.parse(packet.toString())));
  await once(socket, 'open');
}
function event(predicate: (event: Record<string, any>) => boolean) {
  return vi.waitFor(() => {
    const item = messages.find(predicate);
    expect(item).toBeDefined();
    return item!;
  }, { timeout: 8000, interval: 20 });
}
function rawStatus(headers: Record<string, string>) {
  return new Promise<number>((resolve, reject) => {
    const req = request(app.url + 'api/status', { headers }, response => { response.resume(); resolve(response.statusCode!); });
    req.on('error', reject);req.end();
  });
}

const start: Node = { id: 'start', name: '开始', type: 'start' };
const end: Node = { id: 'end', name: '交付', type: 'end' };
const link = (from: string, to: string, options: Partial<Edge> = {}): Edge => ({ id: from + '-' + to, from, to, op: 'always', ...options });
const agent = (id: string, cli: Cli, options: Partial<AgentNode> = {}): AgentNode =>
  ({ id, name: id, type: 'agent', cli, prompt: '[node=' + id + ']', fields: [{ name: 'result', type: 'string' }], ...options });
function graph(name: string, nodes: Node[], edges: Edge[]): Graph {
  return { name, goal: '完成目标', nodes, edges, material: '', limit: 40, dispatch: 'pipeline' };
}
function linear(name: string, ...agents: AgentNode[]) {
  const nodes = [start, ...agents, end];
  return graph(name, nodes, nodes.slice(1).map((node, index) => link(nodes[index].id, node.id)));
}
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
  expect(app.store.db.prepare('PRAGMA user_version').get()?.user_version).toBe(2);
  expect(app.store.db.prepare('PRAGMA foreign_keys').get()?.foreign_keys).toBe(1);
  expect(app.store.db.prepare('PRAGMA journal_mode').get()?.journal_mode).toBe('wal');
  const tables = app.store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name);
  expect(tables).toEqual(expect.arrayContaining(['workflows','workflow_versions','provider_profiles','agent_sessions','runs','dispatches',
    'events','submissions','delegations','mailbox','discussions','orchestration_log']));
  const second = new Store(join(directory, 'weave.sqlite'));
  expect(second.db.prepare('PRAGMA user_version').get()?.user_version).toBe(2);
  second.db.close();
});

test('validates API and WebSocket credentials, origin and loopback host', async () => {
  const origin = new URL(app.url).origin, auth = 'Bearer ' + app.token;
  expect(await rawStatus({ Origin: origin })).toBe(401);
  expect(await rawStatus({ Origin: origin, Authorization: 'Bearer wrong' })).toBe(401);
  expect(await rawStatus({ Origin: 'http://other.test', Authorization: auth })).toBe(403);
  expect(await rawStatus({ Host: 'other.test', Origin: origin, Authorization: auth })).toBe(403);
  expect(await rawStatus({ Authorization: auth })).toBe(403);
  expect(await rawStatus({ Authorization: auth, 'Sec-Fetch-Site': 'same-origin' })).toBe(200);
  for (const [providedOrigin, token] of [[origin, 'wrong'], ['http://other.test', app.token]]) {
    const rejected = new WebSocket(app.url.replace('http', 'ws') + 'api/events', ['weave', 'token.' + token], { origin: providedOrigin });
    await expect(once(rejected, 'open')).rejects.toThrow(/401|403/);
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
  app = await startServer({ workspace: directory, database: join(directory, 'weave.sqlite'), port: 0 });
  messages = [];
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
  app = await startServer({ workspace: directory, database: join(directory, 'weave.sqlite'), port: 0, timeoutOverride: 550 });
  await connect();
  const workflow = await api('workflows', 'POST', { graph: linear('错误', agent('a', 'codex', { prompt: '[node=a] ' + marker })) }, 201);
  const run = await api('workflows/' + workflow.id + '/runs', 'POST', undefined, 201);
  const paused = await event(item => item.type === 'run' && item.run.id === run.id && item.run.status === 'paused');
  expect(paused.run.reason).toContain(reason);
  expect(paused.run.failedNode).toBe('a');
});

test('enforces one shared two-process limit across workflow dispatch and planning', async () => {
  await connect();
  const three = ['a', 'b', 'c'].map(id => agent(id, 'codex', { prompt: '[node=' + id + '] [delay=160]' }));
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

test.skipIf(process.platform === 'win32')('finishes after the CLI exits even if a descendant inherited stdout', async () => {
  await connect();
  const fixture = linear('退出排空', agent('linger', 'codex', { prompt: '[node=linger] [linger]' }));
  const workflow = await api('workflows', 'POST', { graph: fixture }, 201);
  const before = Date.now();
  const run = await api('workflows/' + workflow.id + '/runs', 'POST', undefined, 201);
  await event(item => item.type === 'run' && item.run.id === run.id && item.run.status === 'done');
  expect(Date.now()-before).toBeLessThan(2500);
});


test.skipIf(process.platform !== 'linux')('stops a recorded orphan before allowing an interrupted dispatch to retry', async () => {
  const fixture = linear('残留进程', agent('slow', 'codex'));
  const workflow = await api('workflows', 'POST', { graph: fixture }, 201);
  const run = await api('workflows/' + workflow.id + '/runs', 'POST', undefined, 201);
  await app.close({ crash: true });
  const database = join(directory, 'weave.sqlite');
  const store = new Store(database);
  const orphan = spawn(process.execPath, ['-e','setTimeout(()=>{},30000)'], {detached:true,stdio:'ignore'});
  try {
    const identity = identifyProcess(orphan.pid!);
    const gone = once(orphan,'exit');
    // Model the on-disk state after the server dies and the child stays alive.
    store.db.prepare("UPDATE runs SET status='running' WHERE id=?").run(run.id);
    store.db.prepare("INSERT INTO dispatches(id,run_id,token_id,node_key,attempt,status,started_at,process_json,process_clean) VALUES (?,?,?,?,?,'running',?,?,0)")
      .run('orphan',run.id,'999','slow',1,identity.startedAt,JSON.stringify(identity));
    store.db.close();
    app = await startServer({ workspace: directory, database, port: 0 });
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
  app=await startServer({workspace:directory,database,port:0});
  expect((await api('runs/'+run.id+'/retry/unknown','POST',{},409)).error).toContain('无法确认');
});


test('retains authentication across a workspace restart for existing HTTP and WebSocket clients', async () => {
  const token = app.token;
  await connect();
  await app.close();
  const database = join(directory, 'weave.sqlite');
  app = await startServer({workspace:directory,database,port:0});
  expect(app.token).toBe(token);
  if(process.platform!=='win32')expect((await stat(database+'.token')).mode & 0o777).toBe(0o600);
  await connect();
  expect(await api('status')).toMatchObject({workspace:await realpath(directory)});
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
