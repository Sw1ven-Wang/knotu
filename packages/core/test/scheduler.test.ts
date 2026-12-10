import { expect, test } from 'vitest';
import { commit, createRun, fail, nextDispatches, prepare, reserveDispatches, resume, summarize } from '../src/index.js';
import type { Graph, Node, RunState, Token } from '../src/index.js';
import { agent, edge, end, start, workflow } from './fixtures.js';

function next(graph: Graph, state: RunState): [RunState, Token] {
  const batch = reserveDispatches(graph, state);
  expect(batch.tokens).toHaveLength(1);
  return [batch.state, batch.tokens[0]];
}

function step(graph: Graph, state: RunState, output?: unknown): RunState {
  const [reserved, token] = next(graph, state);
  return commit(graph, reserved, token.uid, output).state;
}

test('dispatches in order, respects serial/limit and locks one token per node', () => {
  const a = agent('a'), b = agent('b');
  const graph = workflow([start, a, b, end], [edge('start', 'a'), edge('start', 'b')]);
  const fresh = createRun(graph), source = step(graph, fresh);
  expect(fresh.count).toBe(0);
  const [first, second] = source.queue;
  const state = { ...source, queue: [first, { ...first, uid: 'retry' }, second] };
  expect(nextDispatches(graph, state).map(token => token.uid)).toEqual([first.uid, second.uid]);
  expect(nextDispatches({ ...graph, limit: 2 }, state)).toEqual([first]);
  expect(nextDispatches({ ...graph, limit: 1 }, state)).toEqual([]);
  const serial = { ...graph, dispatch: 'serial' } as const, batch = reserveDispatches(serial, state);
  expect(batch.tokens).toEqual([first]);
  expect(nextDispatches(serial, batch.state)).toEqual([]);
  expect(nextDispatches(graph, batch.state)).toEqual([second]);
});

test('freezes task inputs in the run and resumes pending tokens after a failure', () => {
  const a = agent('a'), graph = workflow([start, a, end], [edge('start', 'a'), edge('a', 'end')], { template: 'cli-chat' });
  const fresh = createRun(graph, { goal: '冻结目标', material: '冻结材料' });
  const [beginning, startToken] = next(graph, fresh);
  expect(prepare(graph, beginning, startToken)).toMatchObject({ data: { output: '冻结材料' } });
  const [reserved, token] = next(graph, step(graph, fresh));
  expect(prepare(graph, reserved, token)).toMatchObject({ request: { inputs: { goal: '冻结目标' } } });
  const broken = fail(graph, reserved, token.uid, '暂时错误');
  expect(broken.state.failure).toBe('a · 暂时错误');
  expect(broken.state.running).toEqual([]);
  expect(broken.log[0].title).toBe('失败节点 · a');
  expect(nextDispatches(graph, broken.state)).toEqual([]);
  const restored: RunState = JSON.parse(JSON.stringify(broken.state));
  expect(nextDispatches(graph, resume(restored))).toEqual([token]);
});

test.each([
  { mode: 'all', pairing: 'task', differentTasks: false, joins: 1, waiting: false },
  { mode: 'all', pairing: 'task', differentTasks: true, joins: 0, waiting: true },
  { mode: 'all', pairing: 'arrival', differentTasks: true, joins: 1, waiting: false },
  { mode: 'any', pairing: 'task', differentTasks: false, joins: 2, waiting: false },
] as const)('pairs join tokens using $mode/$pairing (different tasks: $differentTasks)', spec => {
  const join: Node = { id: 'join', type: 'join', name: '汇合', joinMode: spec.mode, pairMode: spec.pairing };
  const graph = workflow([start, agent('a'), agent('b'), join, end], [
    edge('start', 'a'), edge('start', 'b'), edge('a', 'join'), edge('b', 'join'), edge('join', 'end'),
  ]);
  const state = step(graph, createRun(graph));
  if (spec.differentTasks) state.queue = state.queue.map((token, index) => ({ ...token, taskId: String(index) }));
  const batch = reserveDispatches(graph, state), [a, b] = batch.tokens;
  const afterB = commit(graph, batch.state, b.uid, { result: 'B' }).state;
  if (spec.mode === 'all') expect(summarize(graph, afterB).missing).toContain('等待 a');
  const afterA = commit(graph, afterB, a.uid, { result: 'A' }).state;
  expect(afterA.queue).toHaveLength(spec.joins);
  expect(Boolean(summarize(graph, afterA).missing)).toBe(spec.waiting);
  if (spec.joins === 1) {
    expect(afterA.queue[0].parts?.map(message => message.from)).toEqual(['a', 'b']);
    expect(prepare(graph, afterA, afterA.queue[0])).toMatchObject({ data: { output: '{"result":"A"}\n{"result":"B"}' } });
  }
  expect(batch.state.waiting).toEqual({});
});

test('loop enforces per-node limit and increments the round only on entry', () => {
  const loop: Node = { type: 'loop', id: 'loop', name: '返工', maxReworks: 1 };
  const graph = workflow([start, loop], [edge('start', 'loop'), edge('loop', 'loop')]);
  const beforeLoop = step(graph, createRun(graph));
  const first = step(graph, beforeLoop);
  expect(first.queue[0]).toMatchObject({ round: 2, loopCounts: { loop: 1 } });
  expect(() => prepare(graph, first, first.queue[0])).toThrow(/已返工 1 次/);
});

test('stream enqueues next cursor first, uses a fresh token, and retains each item lineage', () => {
  const graph = workflow([start, agent('a', { delivery: 'stream' }), end], [edge('start', 'a'), edge('a', 'end')], { dispatch: 'serial' });
  const [state, token] = next(graph, step(graph, createRun(graph)));
  expect(prepare(graph, state, token)).toMatchObject({ request: { sequence: 1, cursor: '' } });
  const first = commit(graph, state, token.uid, { item: { result: '第一项' }, done: false, cursor: 'c1' }).state;
  expect(first.queue.map(next => next.id)).toEqual(['a', 'end']);
  const [reserved, following] = next(graph, first);
  expect(following).toMatchObject({ sequence: 2, cursor: 'c1' });
  expect(following.uid).not.toBe(token.uid);
  expect(first.queue[1].taskId).toBe('root.a.1');
  for (const packet of [{ done: false }, { done: false, cursor: '' }, { done: false, cursor: 'c1' }, { done: true, cursor: null }]) {
    expect(() => commit(graph, reserved, following.uid, { item: { result: 'bad' }, ...packet })).toThrow(/续传标记/);
  }
  expect(() => commit(graph, reserved, following.uid, { item: { result: 3 }, done: true, cursor: '' })).toThrow(/result/);
  const second = commit(graph, reserved, following.uid, { item: { result: '第二项' }, done: true, cursor: '' }).state;
  expect(second.queue.map(next => next.taskId)).toEqual(['root.a.1', 'root.a.2']);
  expect(step(graph, step(graph, second)).outputs).toEqual(['第一项', '第二项']);
});

test('end uses explicit output or JSON for multiple auto outputs and drops parallel work on first finish', () => {
  const a = agent('a', { fields: [{ name: 'result', type: 'string' }, { name: 'score', type: 'number' }] });
  const b = agent('b'), finish: Node = { type: 'end', id: 'end', name: '交付', finish: 'first', deliver: 'a.result' };
  const graph = workflow([start, a, b, finish], [edge('start', 'a'), edge('start', 'b'), edge('a', 'end')]);
  const source = step(graph, createRun(graph)), batch = reserveDispatches(graph, source), [first, stillRunning] = batch.tokens;
  const after = commit(graph, batch.state, first.uid, { result: '选中的成果', score: 4 }).state;
  const last = step(graph, { ...after, waiting: { 'join@1@root': { wait: [stillRunning] } } });
  expect(last).toMatchObject({ outputs: ['选中的成果'], queue: [], running: [], waiting: {}, goalReached: true });
  expect(commit(graph, last, stillRunning.uid, { result: '过期' }).state).toBe(last);
  const automatic = { ...graph, nodes: graph.nodes.map(node => node.id === 'end' ? end : node) };
  const delivered = step(automatic, after);
  expect(JSON.parse(delivered.outputs[0])).toEqual({ result: '选中的成果', score: 4 });
});

test('leaves the reserved state untouched when building an outgoing message fails', () => {
  const graph = workflow([start, agent('a'), end], [edge('start', 'a'), edge('a', 'end', {
    bindings: [{ source: 'unknown', target: 'result' }],
  })]);
  const [state, token] = next(graph, step(graph, createRun(graph)));
  const before = JSON.stringify(state);
  expect(() => commit(graph, state, token.uid, { result: '成果' })).toThrow(/缺少约定字段/);
  expect(JSON.stringify(state)).toBe(before);
});

test('join state survives JSON round trips with a nonnumeric agent score', () => {
  const a = agent('a', { fields: [{ name: 'score', type: 'string' }] });
  const join: Node = { id: 'join', type: 'join', name: '汇合' };
  const graph = workflow([start, a, join, end], [edge('start', 'a'), edge('a', 'join'), edge('join', 'end')]);
  const state = step(graph, step(graph, createRun(graph)), { score: 'high' });
  const restored: RunState = JSON.parse(JSON.stringify(state));
  expect(state.queue[0].score).toBe(0);
  expect(nextDispatches(graph, state)).toEqual(nextDispatches(graph, restored));
  expect(prepare(graph, state, state.queue[0])).toEqual(prepare(graph, restored, restored.queue[0]));
  expect(step(graph, state)).toEqual(step(graph, restored));
});

test('rejects unknown, unreserved and completed token IDs for both callbacks', () => {
  const graph = workflow([start, end], [edge('start', 'end')]);
  const fresh = createRun(graph);
  const [state, token] = next(graph, fresh);
  expect(fail(graph, fresh, token.uid, 'stale').applied).toBe(false);
  expect(commit(graph, state, 'missing').applied).toBe(false);
  const result = commit(graph, state, token.uid);
  expect(result.applied).toBe(true);
  expect(fail(graph, result.state, token.uid, 'late')).toEqual({ applied: false, state: result.state, log: [] });
});

test('routes approval decisions through the declared schema and creates a fresh revision on rework',()=>{
  const approval:Node={id:'approve',name:'人工审批',type:'approval',inputs:[]};
  const loop:Node={id:'rework',name:'返工',type:'loop',maxReworks:1};
  const graph=workflow([start,approval,loop,{...end,type:'end',deliver:'approve.comment'}],[
    edge('start','approve'),edge('approve','end',{op:'equals',field:'approved',value:'true'}),
    edge('approve','rework',{op:'equals',field:'approved',value:'false'}),edge('rework','approve'),
  ]);
  const [reserved,first]=next(graph,step(graph,createRun(graph)));
  expect(prepare(graph,reserved,first)).toMatchObject({kind:'control',node:{type:'approval'},data:{}});
  expect(()=>commit(graph,reserved,first.uid,{approved:'true',comment:''})).toThrow(/approved/);
  expect(()=>commit(graph,reserved,first.uid)).toThrow(/approved/);
  const rejected=commit(graph,reserved,first.uid,{approved:false,comment:'再检查'}).state;
  expect(rejected.queue[0]).toMatchObject({id:'rework',state:{'approve.comment':'再检查'}});
  const [rerun,second]=next(graph,step(graph,rejected));
  expect(second).toMatchObject({id:'approve',round:2});
  expect(second.uid).not.toBe(first.uid);
  expect(commit(graph,rerun,first.uid,{approved:true,comment:'过期'}).applied).toBe(false);
  const approved=commit(graph,rerun,second.uid,{approved:true,comment:'已核实'}).state;
  expect(approved.queue[0].version['approve.approved']).toBeGreaterThan(rejected.queue[0].version['approve.approved']);
  expect(step(graph,approved).outputs).toEqual(['已核实']);
});
