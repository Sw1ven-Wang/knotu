import type { AgentNode, Edge, Graph, Node } from '../src/index.js';

export const start: Node = { id: 'start', name: '开始', type: 'start' };
export const end: Node = { id: 'end', name: '交付', type: 'end' };

export const agent = (id: string, options: Partial<AgentNode> = {}): AgentNode =>
  ({ id, name: id, type: 'agent', cli: 'codex', prompt: '执行步骤', fields: [{ name: 'result', type: 'string' }], ...options });

export const edge = (from: string, to: string, options: Partial<Edge> = {}): Edge =>
  ({ id: from + '-' + to, from, to, op: 'always', value: '', ...options });

export const workflow = (nodes: Node[], edges: Edge[], options: Partial<Graph> = {}): Graph =>
  ({ name: '流程', goal: '目标', material: '材料', nodes, edges, ...options });
