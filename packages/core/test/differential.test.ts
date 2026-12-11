import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { expect, test } from 'vitest';
import { commit, createRun, prepare, reserveDispatches, schema, summarize, validateGraph } from '../src/index.js';
import type { AgentNode, AgentRequest, Data, Graph, Json, Node, RunLog, Token } from '../src/index.js';
import { agent, edge, end, start, workflow } from './fixtures.js';

const labels: Record<AgentNode['cli'], string> = { codex: 'Codex CLI', antigravity: 'Antigravity CLI', claude: 'Claude Code' };
const m0Files = ['cli-design', 'protocol', 'contracts', 'expressions', 'field-map', 'handoff', 'engine', 'scheduler'];
const m0Source = m0Files.map(file => readFileSync(new URL('./fixtures/m0/' + file + '.js', import.meta.url), 'utf8')).join('\n');

const join: Node = { type: 'join', id: 'join', name: '汇合', joinMode: 'all' };
const fork: Node = { type: 'branch', id: 'fork', name: '分路' };
const loop: Node = { type: 'loop', id: 'loop', name: '返工', maxReworks: 2 };
const approver = agent('review', { cli: 'claude', fields: [
  { name: 'approved', type: 'boolean' }, { name: 'feedback', type: 'string', publish: 'feedback' },
] });

function reviewGraph(name: string, production: AgentNode, output: string, reviewer = approver): Graph {
  const finish: Node = { type: 'end', id: 'end', name: '交付', deliver: production.id + '.' + output };
  return workflow([start, production, reviewer, loop, finish], [
    edge('start', production.id), edge(production.id, reviewer.id),
    edge(reviewer.id, 'end', { op: 'equals', field: 'approved', value: 'true' }),
    edge(reviewer.id, 'loop', { op: 'equals', field: 'approved', value: 'false' }),
    edge('loop', production.id),
  ], { name });
}
function linear(name: string, agents: AgentNode[]): Graph {
  const nodes = [start, ...agents, end];
  return workflow(nodes, nodes.slice(1).map((node, index) => edge(nodes[index].id, node.id)), { name });
}
function parallel(name: string, summarizeResults: boolean): Graph {
  const cost = agent('cost'), risk = agent('risk', { cli: 'antigravity' });
  const edges = [edge('start', 'fork'), edge('fork', 'cost'), edge('fork', 'risk'), edge('cost', 'join'), edge('risk', 'join')];
  const nodes = [start, fork, cost, risk, join];
  if (summarizeResults) {
    nodes.push(agent('summary', { cli: 'claude', inputs: [
      { name: 'findings', type: 'array', source: 'join.messages', first: true, rework: true },
    ] }));
    edges.push(edge('join', 'summary'), edge('summary', 'end'));
  } else edges.push(edge('join', 'end'));
  return workflow([...nodes, end], edges, { name });
}

// In M0 the six starters contain prompts, not materialized graphs. These graphs are fixed
// realizations of those prompts, with deterministic CLI responses in both implementations.
const question = agent('question', { fields: [{ name: 'paper', type: 'string' }, { name: 'answer', type: 'string' }] });
const revision = agent('writer', { inputs: [
  { name: 'feedback', type: 'string', source: 'var.feedback', first: false, rework: true },
] });
const stream = agent('stream', { delivery: 'stream' });
const exam: Graph = workflow(
  [start, fork, agent('exam1'), agent('exam2', { cli: 'antigravity' }), agent('check1', { cli: 'claude' }),
    agent('check2', { cli: 'claude' }), join, end],
  [edge('start', 'fork'), edge('fork', 'exam1'), edge('fork', 'exam2'), edge('exam1', 'check1'), edge('exam2', 'check2'),
    edge('check1', 'join'), edge('check2', 'join'), edge('join', 'end')],
  { name: '试卷批量生成' },
);
const cases: [string, Graph][] = [
  ['question-review', reviewGraph('试题生成与审核', question, 'paper', { ...approver, cli: 'codex' })],
  ['knowledge', linear('知识点抽取', [
    agent('extract', { fields: [{ name: 'points', type: 'array' }, { name: 'sources', type: 'array' }] }),
    agent('verify', { cli: 'claude', fields: [{ name: 'subjects', type: 'array' }], inputs: [
      { name: 'points', type: 'array', source: 'extract.points', first: true, rework: true },
    ] }),
  ])],
  ['exam-batch', exam],
  ['parallel', parallel('并行分析后汇总', true)],
  ['revision', reviewGraph('检查并返工', revision, 'result')],
  ['knotu', linear('三步 CLI 协作', [agent('plan'), agent('work', { cli: 'antigravity' }), agent('check', { cli: 'claude' })])],
  ['rework phases', workflow([start, revision, approver, loop, end], [
    edge('start', 'writer'), edge('writer', 'review'),
    edge('review', 'loop', { phases: { first: { op: 'always' }, rework: { op: 'never' } } }),
    edge('review', 'end', { phases: { first: { op: 'never' }, rework: { op: 'custom', expr: 'out.approved && round == 2' } } }),
    edge('loop', 'writer'),
  ])],
  ['parallel join(all)', parallel('双路汇合', false)],
  ['stream', linear('逐项交付', [stream])],
];

async function fakeAgent(node: AgentNode, request: AgentRequest): Promise<Data> {
  const name = node.id + ':' + request.round + ':' + (request.sequence ?? 1);
  const data = Object.fromEntries(schema({...node,type:'agent'}).map(field => {
    const value: Json = field.type === 'boolean' ? request.round > 1 : field.type === 'number' ? 85 :
      field.type === 'array' ? [name] : field.type === 'object' ? request.inputs : name + ':' + field.name;
    return [field.name, value];
  }));
  if (node.delivery === 'stream') return { item: data, done: request.sequence === 3, cursor: 'item-' + request.sequence };
  return data;
}

function legacyContext() {
  const element = { classList: { add() {}, remove() {} }, addEventListener() {} };
  const storage = new Map<string, string>();
  let id = 0;
  const context = createContext({
    AbortController, structuredClone, key: () => String(++id), isTaskNode: (node: { type: string }) => node?.type === 'cli',
    invokeCli: fakeAgent, I: {}, $: () => element, document: element, window: element, view: element,
    shell() {}, draw() {}, progressView() {}, requestAnimationFrame() {}, refitViewport() {},
    localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key) },
  });
  runInContext(
    'let graph={uid:"test"}, running=false, records=[], active=new Set(), message="", lastResult=null, sideTab, mobilePane, panelView, controller;' +
    'const badgesDone=new Map(), cliHost={workspace:"fake"}, find=id=>graph.nodes.find(n=>n.id===id);' +
    'function record(title,output,details){records.push({title,output,...details})} function report(text){message=text}',
    context,
  );
  runInContext(m0Source, context);
  return context;
}

async function legacy(graph: Graph): Promise<{ logs: RunLog[]; outputs: string[]; requests: unknown[] }> {
  const context = legacyContext(), requests: unknown[] = [];
  context.fixture = structuredClone(graph);
  context.invokeCli = (node: AgentNode, request: AgentRequest) => {
    requests.push({ id: node.id, request: structuredClone(request) });
    return fakeAgent(node, request);
  };
  const serialized = await runInContext(
    'graph=fixture; graph.nodes.forEach(n=>{if(n.type==="agent")n.type="cli"});' +
    'run().then(()=>{if(snapshot){throw Error(message)}return JSON.stringify({logs:records,outputs:lastResult?.items ?? []})})',
    context,
  );
  return { ...JSON.parse(serialized), requests };
}

async function current(graph: Graph): Promise<{ logs: RunLog[]; outputs: string[]; requests: unknown[] }> {
  let state = createRun(graph);
  const logs: RunLog[] = [], requests: unknown[] = [];
  const inflight = new Map<string, Promise<{ token: Token; raw?: Data }>>();
  async function execute(token: Token) {
    const next = prepare(graph, state, token);
    if (next.kind === 'control') return { token };
    if (next.kind === 'discussion') throw Error('Unexpected discussion in legacy fixture');
    requests.push({ id: token.id, request: structuredClone(next.request) });
    return { token, raw: await fakeAgent(next.node, next.request) };
  }
  for (;;) {
    const batch = reserveDispatches(graph, state);
    state = batch.state;
    for (const token of batch.tokens) inflight.set(token.uid, execute(token));
    if (!inflight.size) break;
    const { token, raw } = await Promise.race(inflight.values());
    inflight.delete(token.uid);
    const update = commit(graph, state, token.uid, raw);
    state = JSON.parse(JSON.stringify(update.state));
    for (const entry of update.log) {
      if (!entry.nodeId) { logs.push(entry); continue; }
      const packet = JSON.parse(entry.output);
      if (packet.cli) packet.cli = labels[packet.cli as AgentNode['cli']];
      logs.push({ ...entry, output: JSON.stringify(packet, null, 2) });
    }
  }
  const { outputs, missing } = summarize(graph, state);
  if (missing) logs.push({ title: '汇合等待', output: missing });
  if (outputs.length) logs.push({ title: '最终输出', output: outputs[outputs.length - 1] });
  return { logs, outputs, requests };
}

test('covers every nonblank starter in the M0 sidebar', () => {
  const ids: string[] = runInContext('Object.keys(cliStarters).filter(id=>id!=="blank")', legacyContext());
  expect(cases.slice(0, ids.length).map(([id]) => id)).toEqual(ids);
});

test.each(cases)('matches M0 dispatch inputs, execution records and outputs for %s', async (_name, graph) => {
  expect(validateGraph(graph)).toEqual([]);
  const baseline = await legacy(graph);
  expect(baseline.outputs.length).toBeGreaterThan(0);
  expect(await current(graph)).toEqual(baseline);
});
