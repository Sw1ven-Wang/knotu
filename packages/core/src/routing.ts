import { getNode, schema } from './contracts.js';
import { compileCondition } from './expressions.js';
import { mappedMessage } from './field-map.js';
import type { Binding, Condition, Data, Edge, Graph, Message, Node, Phase } from './types.js';

export const phaseNames = { first: '首轮', rework: '返工轮' };
export const phaseRule = (edge: Edge, phase: Phase): Condition => edge.phases?.[phase] ?? edge;

export function describe(condition: Condition): string {
  const { op, value } = condition;
  if (op === 'custom') return condition.expr ?? '';
  if (op === 'never') return '不走';
  if (op === 'always') return '始终通过';
  if (op === 'round') return '轮次 ≥ ' + value;
  const name = condition.field || (op === 'contains' ? 'output' : 'score');
  return name + ' ' + { equals: '=', lt: '<', gte: '≥', contains: '包含' }[op] + ' ' + value;
}

export function conditionIssue(from: Node, condition: Condition): string {
  const { op } = condition;
  const value = String(condition.value ?? '');
  if (op === 'custom') {
    try { compileCondition(condition.expr || '', schema(from)); return ''; }
    catch (error) { return error instanceof Error ? error.message : String(error); }
  }
  if (op === 'always' || op === 'never') return '';
  if (op === 'round') return Number.isSafeInteger(+value) && +value >= 1 ? '' : '请输入正整数轮次';
  const name = condition.field || (op === 'contains' ? 'output' : 'score');
  const field = schema(from).find(field => field.name === name);
  if (!field) return '输出 ' + name + ' 不存在';
  const validNumber = Boolean(value.trim()) && Number.isFinite(+value);
  if ((op === 'lt' || op === 'gte') && (field.type !== 'number' || !validNumber)) return '请选择数字字段并填写数字';
  if (op === 'contains' && (field.type !== 'string' || !value)) return '请选择文本字段并填写文字';
  if (op === 'equals' && ((field.type === 'boolean' && !['true', 'false'].includes(value)) ||
    (field.type === 'number' && !validNumber) || ['object', 'array','artifact'].includes(field.type))) return '比较值与字段类型不匹配';
  return '';
}

export function routeMatches(graph: Graph, edge: Edge, data: Data, round: number): boolean {
  const rule = phaseRule(edge, round === 1 ? 'first' : 'rework');
  const value = data[rule.field || (rule.op === 'contains' ? 'output' : 'score')];
  switch (rule.op) {
    case 'custom': return compileCondition(rule.expr ?? '', schema(getNode(graph, edge.from)))({ round, output: data });
    case 'always': return true;
    case 'never': return false;
    case 'equals': return String(value) === rule.value;
    case 'gte': return typeof value === 'number' && value >= Number(rule.value);
    case 'lt': return typeof value === 'number' && value < Number(rule.value);
    case 'contains': return typeof value === 'string' && value.includes(rule.value ?? 'undefined');
    case 'round': return round >= Number(rule.value);
  }
}

export function bindings(graph: Graph, edge: Edge): Binding[] {
  return edge.bindings ?? schema(getNode(graph, edge.from)).map(field => ({ source: field.name, target: field.name }));
}

export function envelope(graph: Graph, edge: Edge, data: Data): Message {
  const from = getNode(graph, edge.from), to = getNode(graph, edge.to);
  const fields: Data = edge.fieldMap ? mappedMessage(graph, edge, data) : Object.create(null);
  if (!edge.fieldMap) {
    for (const { source, target } of bindings(graph, edge)) {
      if (!Object.hasOwn(data, source)) throw Error(from.name + ' → ' + to.name + ' 缺少约定字段 ' + source);
      fields[target] = data[source];
    }
  }
  return { from: edge.from, fromName: from.name, to: edge.to, edge: edge.id, fields };
}
