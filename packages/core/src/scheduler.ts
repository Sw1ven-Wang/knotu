import { getNode, protocolError, readInputs, schema } from './contracts.js';
import { describe, envelope, phaseRule, routeMatches } from './routing.js';
import type { AgentNode, AgentRequest, Data, Graph, Json, Node, RunLog, RunState, Token } from './types.js';

export type Prepared =
  | { kind: 'agent'; node: AgentNode; request: AgentRequest }
  | { kind: 'discussion'; node: Extract<Node,{type:'discussion'}>; request: AgentRequest }
  | { kind: 'control'; node: Node; data: Data };

export function createRun(graph: Graph, task: { goal: string; material?: string } = graph): RunState {
  const start = graph.nodes.find(node => node.type === 'start');
  if (!start) throw Error('流程需要一个开始节点');
  const { goal, material = '' } = task;
  return { goal, material, queue: [{
    uid: '1', id: start.id, round: 1, taskId: 'root', state: { 'var.goal': goal, 'var.material': material },
    version: {}, message: { fields: {} },
  }], running: [], waiting: {}, outputs: [], count: 0, revision: 0, nextId: 1, goalReached: false };
}

/** Reserve a batch before dispatching it. Its order is queue order. */
export function nextDispatches(graph: Graph, state: RunState): Token[] {
  if (state.goalReached || state.failure) return [];
  const running = new Set(state.running), busy = new Set(state.queue.filter(token => running.has(token.uid)).map(token => token.id));
  const selected: Token[] = [];
  for (const token of state.queue) {
    const concurrency = running.size + selected.length;
    if ((graph.dispatch === 'serial' && concurrency) || (graph.limit && state.count + concurrency >= graph.limit)) break;
    if (busy.has(token.id)) continue;
    busy.add(token.id);
    selected.push(token);
  }
  return selected;
}

export function reserveDispatches(graph: Graph, state: RunState): { state: RunState; tokens: Token[] } {
  const tokens = nextDispatches(graph, state);
  return { state: { ...state, running: [...state.running, ...tokens.map(token => token.uid)] }, tokens };
}

export function resume(state: RunState): RunState {
  const { failure: _failure, failedNode: _failedNode, ...rest } = state;
  return { ...rest, running: [] };
}

function plainValue(value: Json | undefined): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(plainValue).join('\n');
  if (!value || typeof value !== 'object') return value == null ? '' : String(value);
  for (const key of ['draft', 'result', 'facts', 'recommendations', 'output', 'received', 'fields']) {
    if (value[key] != null) return plainValue(value[key]);
  }
  return Object.entries(value).map(([key, item]) => key + '　' + plainValue(item)).join('\n');
}

function tokenContext(token: Token, node: Node) {
  const round = token.round + (node.type === 'loop' ? 1 : 0), incoming = token.message.fields;
  const loopCounts = { ...token.loopCounts };
  if (node.type === 'loop') {
    const count = Object.hasOwn(loopCounts, node.id) ? loopCounts[node.id] : 0;
    const limit = node.maxReworks ?? 0;
    if (limit > 0 && count >= limit) {
      throw Error('已返工 ' + count + ' 次仍未通过，已保存现场。可调整此节点的返工上限后继续。');
    }
    Object.defineProperty(loopCounts, node.id, { value: count + 1, enumerable: true, configurable: true, writable: true });
  }
  const variables: Data = { ...token.state, 'var.incoming': incoming, 'var.round': round };
  return { round, incoming, loopCounts, variables };
}

export function prepare(graph: Graph, state: RunState, token: Token): Prepared {
  const node = getNode(graph, token.id), { round, incoming, variables } = tokenContext(token, node);
  if(node.type==='pool')return {kind:'control',node,data:{items:node.items??
    readInputs(graph,node,variables,round,graph.edges.find(edge=>edge.id===token.message.edge)).items}};
  if(node.type==='approval')return {kind:'control',node,data:readInputs(graph,node,variables,round,graph.edges.find(edge=>edge.id===token.message.edge))};
  if(node.type==='discussion')return {kind:'discussion',node,request:{round,inputs:readInputs(graph,node,variables,round,graph.edges.find(edge=>edge.id===token.message.edge))}};
  if (node.type === 'agent') {
    const edge = graph.edges.find(edge => edge.id === token.message.edge);
    const request: AgentRequest = { round, inputs: readInputs(graph, node, variables, round, edge) };
    if(token.contextSummary)request.contextSummary=token.contextSummary;
    if (node.delivery === 'stream') {
      request.sequence = token.sequence ?? 1;
      request.cursor = token.cursor ?? '';
    }
    return { kind: 'agent', node, request };
  }
  const data: Data = { output: incoming.output ?? JSON.stringify(incoming), score: token.score ?? 0, round };
  if (node.type === 'start') data.output = (graph.template && state.material) || state.goal;
  else if (node.type === 'join') {
    const parts = token.parts ?? [];
    data.messages = parts;
    if(node.mergeArtifacts)data.artifact=null;
    data.output = parts.map(message => message.fields.output ?? JSON.stringify(message.fields)).join('\n');
  } else data.received = incoming;
  if (node.type === 'end') {
    if (node.deliver && node.deliver !== 'auto') {
      if (!Object.hasOwn(variables, node.deliver)) throw Error('本条任务尚未产生选定的交付物 ' + node.deliver);
      const chosen = variables[node.deliver];
      data.output = typeof chosen === 'string' ? chosen : JSON.stringify(chosen, null, 2);
    } else if (graph.nodes.find(node => node.id === token.message.from)?.type === 'agent') {
      const values = Object.values(incoming), chosen = values.length === 1 ? values[0] : incoming;
      data.output = typeof chosen === 'string' ? chosen : JSON.stringify(chosen, null, 2);
    } else {
      data.output = plainValue(incoming.draft ?? variables['var.latestDraft'] ?? incoming);
    }
  }
  return { kind: 'control', node, data };
}

/** Validate the same response in the transport and when committing an agent result. */
export function agentOutput(node: AgentNode, request: AgentRequest, raw: unknown): { data: Data; cursor?: string } {
  let data = raw, cursor: string | undefined;
  if (node.delivery === 'stream') {
    const packet = raw as { done?: unknown; cursor?: unknown; item?: unknown } | null | undefined;
    if (typeof packet?.done !== 'boolean' || typeof packet.cursor !== 'string' ||
      (!packet.done && (!packet.cursor || packet.cursor === request.cursor))) {
      throw Error('连续输出需要新的续传标记');
    }
    data = packet.item;
    if (!packet.done) cursor = packet.cursor;
  }
  const issue = protocolError(node, data);
  if (issue) throw Error(issue);
  return { data: data as Data, cursor };
}

function combine(parts: Token[]) {
  const state: Data = Object.create(null), version: Token['version'] = Object.create(null);
  const loopCounts: NonNullable<Token['loopCounts']> = Object.create(null);
  for (const token of parts) {
    for (const [key, value] of Object.entries(token.state)) {
      if (!(key in version) || (token.version[key] ?? 0) >= version[key]) {
        state[key] = value;
        version[key] = token.version[key] ?? 0;
      }
    }
    for (const [id, count] of Object.entries(token.loopCounts ?? {})) loopCounts[id] = Math.max(loopCounts[id] ?? 0, count);
  }
  return { state, version, loopCounts };
}

/** Mutates only the new state assembled by commit. */
function enqueue(graph: Graph, state: RunState, target: Node, token: Token): void {
  if (target.type !== 'join') { state.queue.push(token); return; }
  let parts = [token];
  if (target.joinMode !== 'any') {
    const roundGroup = target.id + '@' + token.round;
    const group = target.pairMode === 'arrival' ? roundGroup : roundGroup + '@' + token.taskId;
    const edgeId = token.message.edge!;
    const previous = state.waiting[group] ?? {};
    const inbox = { ...previous, [edgeId]: [...(Object.hasOwn(previous, edgeId) ? previous[edgeId] : []), token] };
    state.waiting[group] = inbox;
    const incoming = graph.edges.filter(edge => edge.to === target.id);
    if (!incoming.every(edge => Object.hasOwn(inbox, edge.id) && inbox[edge.id].length)) return;
    parts = incoming.map(edge => inbox[edge.id][0]);
    for (const edge of incoming) inbox[edge.id] = inbox[edge.id].slice(1);
    if (Object.values(inbox).every(queue => !queue.length)) delete state.waiting[group];
  }
  const messages = parts.map(part => part.message);
  const summaries = [...new Set(parts.flatMap(part => part.contextSummary ? [part.contextSummary] : []))];
  state.queue.push({ ...token, ...combine(parts), contextSummary: summaries.join('\n\n') || undefined, parts: messages, message: { fields: { messages } },
    score: Math.min(...parts.map(part => Number.isFinite(part.score) ? part.score! : 0)) });
}

export type Transition = { state: RunState; log: RunLog[]; applied: boolean };

function reservedToken(state: RunState, uid: string): Token | undefined {
  if (!state.goalReached && state.running.includes(uid)) return state.queue.find(token => token.uid === uid);
}

/** Persist a reservation before I/O and serialize completions against the latest state. */
export function commit(graph: Graph, previous: RunState, uid: string, raw?: unknown, contextSummary?: string): Transition {
  const token = reservedToken(previous, uid);
  if (!token) return { state: previous, log: [], applied: false };
  const prepared = prepare(graph, previous, token), node = prepared.node;
  const { round, incoming, loopCounts, variables } = tokenContext(token, node);
  const result = prepared.kind==='agent' ? agentOutput(prepared.node,prepared.request,raw) :
    {data:prepared.kind==='discussion'||node.type==='approval'||node.type==='pool' ? raw as Data :
      node.type==='join'&&node.mergeArtifacts ? {...prepared.data,artifact:(raw as Data|undefined)?.artifact??null} : prepared.data};
  const { data, cursor } = result;
  const issue = prepared.kind !== 'agent' && protocolError(node, data);
  if (issue) throw Error(issue);

  const stream = node.type === 'agent' && node.delivery === 'stream', sequence = token.sequence ?? 1;
  const taskId = stream ? token.taskId + '.' + node.id + '.' + sequence : token.taskId;
  const version = { ...token.version }, stamp = previous.revision + 1;
  for (const field of schema(node)) {
    const keys = [node.id + '.' + field.name, ...(field.publish ? ['var.' + field.publish] : [])];
    for (const key of keys) { variables[key] = data[field.name]; version[key] = stamp; }
  }
  const routes = graph.edges.filter(edge => edge.from === node.id).map(edge => ({ edge, taken: routeMatches(graph, edge, data, round) }));
  const log: RunLog[] = [{
    title: '第 ' + round + ' 轮 · ' + node.name,
    output: JSON.stringify({ task: taskId, ...(node.type === 'agent' ? { cli: node.cli } : {}),
      received: prepared.kind === 'agent' ? prepared.request.inputs : incoming, produced: data,
      ...(token.sequence || stream ? { sequence } : {}) }, null, 2),
    nodeId: node.id, round, routes: routes.map(({ edge, taken }) => ({
      id: edge.id, taken, condition: describe(phaseRule(edge, round === 1 ? 'first' : 'rework')),
    })),
  }];
  const state: RunState = { ...previous, revision: stamp, count: previous.count + 1,
    running: previous.running.filter(uid => uid !== token.uid),
    queue: previous.queue.filter(item => item.uid !== token.uid), waiting: { ...previous.waiting } };
  if (node.type === 'end') state.outputs = [...state.outputs, data.output as string];
  const summary = contextSummary ?? (['branch','loop','join'].includes(node.type) ? token.contextSummary : undefined);
  for (const { edge, taken } of routes) {
    if (!taken) continue;
    const message = envelope(graph, edge, { round, ...data }), target = getNode(graph, edge.to);
    log.push({ title: node.name + ' → ' + target.name, output: JSON.stringify(message, null, 2) });
    enqueue(graph, state, target, { uid: String(++state.nextId), taskId, id: target.id, round,
      state: variables, version, loopCounts, message, ...(summary?{contextSummary:summary}:{}), ...(typeof data.score === "number" && Number.isFinite(data.score) ? { score: data.score } : {}) });
  }
  if (cursor !== undefined) state.queue.unshift({ ...token, uid: String(++state.nextId), sequence: sequence + 1, cursor });
  if (node.type === 'end' && node.finish === 'first') {
    state.goalReached = true;
    state.queue = [];
    state.waiting = {};
    state.running = [];
  }
  return { state, log, applied: true };
}

export function fail(graph: Graph, state: RunState, uid: string, reason: string): Transition {
  const token = reservedToken(state, uid);
  if (!token) return { state, log: [], applied: false };
  const name = getNode(graph, token.id).name, message = name + ' · ' + reason;
  return {
    state: { ...state, running: state.running.filter(uid => uid !== token.uid),
      failure: state.failure ?? message, failedNode: state.failedNode ?? token.id },
    applied: true, log: [{ title: '失败节点 · ' + name, output: JSON.stringify({
      reason: message, round: token.round, message: token.message, state: token.state, cursor: token.cursor,
    }, null, 2) }],
  };
}

export function summarize(graph: Graph, state: RunState) {
  const missing = Object.entries(state.waiting).map(([group, inbox]) => {
    const [id] = group.split('@');
    return getNode(graph, id).name + ' 正在等待 ' + graph.edges.filter(edge => edge.to === id && !inbox[edge.id]?.length)
      .map(edge => getNode(graph, edge.from).name).join('、');
  }).join('；');
  return { outputs: state.outputs, missing, pending: state.queue.length > 0, goalReached: state.goalReached };
}
