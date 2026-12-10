import type { Data, Edge, Field, FieldType, Graph, Input, Json, Node } from './types.js';
import { poolInputs } from './pool-contract.js';
import { fieldMapIssue, localFieldInput } from './field-map.js';

export const fieldTypes: Record<FieldType, string> = { string: '文本', number: '数字', boolean: '布尔', object: '对象', array: '数组', artifact:'产物' };
export const goalInput = (): Input => ({ name: 'goal', type: 'string', source: 'var.goal', first: true, rework: true });

export function schema(node: Node): Field[] {
  if (node.type === 'agent') return node.fields ?? [{ name: 'result', type: 'string', note: '节点的工作成果', publish: '' }];
  if(node.type==='pool')return [{name:'results',type:'array'},{name:'totalCount',type:'number'},
    {name:'succeededCount',type:'number'},{name:'failedCount',type:'number'},{name:'allSucceeded',type:'boolean'}];
  if (node.type === 'approval') return [{name:'approved',type:'boolean'},{name:'comment',type:'string'}];
  if (node.type === 'discussion') return [
    { name: 'conclusion', type: 'string' }, { name: 'transcript', type: 'array' }, { name: 'consensus', type: 'boolean' }, { name:'rounds', type:'number' }, {name:'budget_exhausted',type:'boolean'},
  ];
  const fields: Field[] = [
    { name: 'output', type: 'string', note: '任务成果或待处理内容' },
    { name: 'score', type: 'number', note: '目标完成度，0–100' },
    { name: 'round', type: 'number', note: '当前循环轮次，由运行器维护' },
  ];
  if(node.type==='join'&&node.mergeArtifacts)fields.push({name:'artifact',type:'artifact'});
  if (node.type === 'join') fields.push({ name: 'messages', type: 'array', note: '汇合的上游消息', publish: '' });
  else if (node.type !== 'start') fields.push({ name: 'received', type: 'object', note: '收到的消息', publish: '' });
  return fields;
}

export function getNode(graph: Graph, id: string): Node {
  const node = graph.nodes.find(node => node.id === id);
  if (!node) throw Error('找不到节点 ' + id);
  return node;
}

export function ancestors(graph: Graph, id: string): Node[] {
  const seen = new Set([id]), queue = [id], list: Node[] = [];
  for (const current of queue) {
    for (const edge of graph.edges) {
      if (edge.to !== current || seen.has(edge.from)) continue;
      seen.add(edge.from);
      queue.push(edge.from);
      const node = graph.nodes.find(node => node.id === edge.from);
      if (node) list.push(node);
    }
  }
  return list;
}

export function validFieldName(name: unknown): name is string {
  return typeof name === 'string' && /^[\p{ID_Start}_]\p{ID_Continue}{0,63}$/u.test(name)
    && !['__proto__', 'constructor', 'prototype'].includes(name);
}

export function matchesFieldType(type: FieldType, value: unknown): boolean {
  if(type==='artifact')return value===null||typeof value==='string'||Boolean(value&&typeof value==='object'&&'id' in value&&'sha' in value&&'kind' in value);
  if (type === 'array') return Array.isArray(value);
  if (type === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
  if (type === 'number') return Number.isFinite(value);
  return typeof value === type;
}

export function protocolError(node: Node, result: unknown): string {
  const fields = result && typeof result === 'object' && !Array.isArray(result) ? result as Data : {};
  for (const field of schema(node)) {
    if (!Object.hasOwn(fields, field.name) || !matchesFieldType(field.type, fields[field.name])) {
      return node.name + ' 的 ' + field.name + ' 必须为' + fieldTypes[field.type];
    }
  }
  return '';
}

export type InputSource = {
  source: string; name: string; type: FieldType; group: string; label: string; earlier: boolean;
};

export function inputSources(graph: Graph, node: Node): Map<string, InputSource> {
  const result = new Map<string, InputSource>(), upstream = ancestors(graph, node.id);
  const direct = new Set(graph.edges.filter(edge => edge.to === node.id).map(edge => edge.from));
  const add = (source: string, name: string, type: FieldType, group: string, label: string, earlier = false) =>
    result.set(source, { source, name, type, group, label, earlier });
  for (const prior of upstream) {
    const earlier = !direct.has(prior.id), group = (earlier ? '已绑定的前序节点 · ' : '直接上游 · ') + prior.name;
    for (const field of schema(prior)) add(prior.id + '.' + field.name, field.name, field.type, group, field.note || field.name, earlier);
  }
  const variables = '工作流变量';
  add('var.goal', 'goal', 'string', variables, '任务目标');
  add('var.material', 'material', 'string', variables, '原始材料');
  add('var.incoming', 'handoff', 'object', variables, '本次连线收到的消息');
  add('var.round', 'round', 'number', variables, '当前轮次');
  const earlier = new Set(upstream.map(prior => prior.id));
  const inLoop = graph.edges.some(edge => edge.from === node.id && (edge.to === node.id || earlier.has(edge.to)));
  for (const prior of inLoop ? [...upstream, node] : upstream) {
    for (const field of schema(prior)) {
      if (field.publish) add('var.' + field.publish, field.publish, field.type, variables, prior.name + ' 发布的 ' + field.publish);
    }
  }
  return result;
}

export function hasInputSource(catalog: Map<string, InputSource>, field: Input): boolean {
  return catalog.get(field.source)?.type === field.type;
}

export function readInputs(graph: Graph, node: Node, state: Data, round: number, edge?: Edge): Data {
  const result: Data = Object.create(null), catalog = inputSources(graph, node);
  const from = edge && getNode(graph, edge.from), map = edge?.fieldMap;
  if (edge && map) {
    const issue = fieldMapIssue(graph, edge);
    if (issue) throw Error(node.name + ' · ' + issue);
  }
  const mapped = new Set(map?.links.map(link => link.target));
  const inputs=node.type==='pool'?poolInputs(node):
    ((node.type==='agent'||node.type==='discussion'||node.type==='approval')&&node.inputs)||[goalInput()];
  for (const field of inputs) {
    if (!hasInputSource(catalog, field)) throw Error(node.name + ' · ' + field.name + ' 的来源已失效，请重新绑定');
    const override = map ? undefined : edge?.inputMap?.[field.name];
    if (override !== undefined && from && !schema(from).some(output => output.name === override && output.type === field.type)) {
      throw Error(node.name + ' · ' + field.name + ' 的连线来源已失效，请重新选择上游输出');
    }
    const local = Boolean(map && from && localFieldInput(field, from));
    let value: Json | undefined;
    if (mapped.has(field.name)) value = (state['var.incoming'] as Data | undefined)?.[field.name];
    else if (!local) value = state[override && from ? from.id + '.' + override : field.source];
    if (value == null) {
      if (round === 1 ? field.first : field.rework) {
        const hint = local ? '，请在这条交接中连接该输入' : '（' + field.source + '）';
        throw Error(node.name + ' · 第 ' + round + ' 轮缺少必填输入 ' + field.name + hint);
      }
      continue;
    }
    if (map && !matchesFieldType(field.type, value)) throw Error(node.name + ' · ' + field.name + ' 收到的类型不匹配');
    result[field.name] = value;
  }
  return result;
}
