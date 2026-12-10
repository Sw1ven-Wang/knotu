import { poolInputs } from './pool-contract.js';
import { fieldTypes, getNode, goalInput, matchesFieldType, schema, validFieldName } from './contracts.js';
import type { Data, Edge, Field, FieldLink, FieldMap, Graph, Input, Json, Node } from './types.js';

export const mergeChoices = {
  number: { sum: '求和', min: '最小值', max: '最大值', mean: '平均值' },
  boolean: { all: '全部为真', any: '任一为真' },
};

export function acceptsOutput(source: Field, target: Field): boolean {
  return source.type === target.type || target.type === 'array' || target.type === 'object';
}

export function edgeInputFields(edge: Edge, map: FieldMap | null | undefined, to: Node, from: Node): Field[] {
  if(to.type==='pool')return poolInputs(to);
  if ((to.type === 'agent'||to.type==='discussion'||to.type==='approval')) return to.inputs ?? [goalInput()];
  if (map) return map.messageFields ?? [];
  const fields = schema(from);
  return (edge.bindings ?? fields.map(field => ({ source: field.name, target: field.name }))).flatMap(binding => {
    const source = fields.find(field => field.name === binding.source);
    return source ? [{ name: binding.target, type: source.type, note: '接收的消息字段' }] : [];
  });
}

export function defaultFieldMap(edge: Edge, from: Node, to: Node): FieldMap {
  const outputs = schema(from), inputs = edgeInputFields(edge, null, to, from);
  const links: FieldLink[] = [], message = edge.bindings ?? outputs.map(field => ({ source: field.name, target: field.name }));
  if ((to.type === 'agent'||to.type==='discussion'||to.type==='approval'||to.type==='pool')) {
    for (const field of to.type==='pool'?poolInputs(to):to.inputs??[goalInput()]) {
      const override = edge.inputMap?.[field.name];
      const direct = outputs.find(source => from.id + '.' + source.name === field.source ||
        (source.publish && 'var.' + source.publish === field.source));
      if (override || direct) links.push({ source: override || direct!.name, target: field.name });
      else if (field.source === 'var.incoming') {
        for (const binding of message) links.push({ source: binding.source, target: field.name, key: binding.target });
      }
    }
  } else links.push(...message);
  const used = new Set(links.map(link => link.source));
  const names = outputs.filter(field => used.has(field.name) || !links.length).map(field => field.name);
  for (const name of used) if (!names.includes(name)) names.push(name);
  return { outputs: names, inputs: inputs.map(field => field.name), links,
    ...((to.type === 'agent'||to.type==='discussion'||to.type==='approval'||to.type==='pool') ? {} : { messageFields: inputs }) };
}

export function localFieldInput(input: Input, from: Node): boolean {
  return input.source === 'var.incoming' || input.source?.startsWith(from.id + '.') ||
    schema(from).some(field => field.publish && input.source === 'var.' + field.publish);
}

export function fieldMapIssue(graph: Graph, edge: Edge, map = edge.fieldMap,
  from = getNode(graph, edge.from), to = getNode(graph, edge.to)): string {
  if (!map || !Array.isArray(map.outputs) || !Array.isArray(map.inputs) || !Array.isArray(map.links)) return '字段映射格式无效';
  if (to.type !== 'agent' && to.type!=='discussion' && to.type!=='approval' && to.type!=='pool' && (!Array.isArray(map.messageFields) ||
    map.messageFields.some(field => !field || !validFieldName(field.name) || !Object.hasOwn(fieldTypes, field.type)) ||
    new Set(map.messageFields.map(field => field.name)).size !== map.messageFields.length)) return '接收的消息字段无效或重复';
  if(to.type==='pool'&&(map.links.length>1||map.links.some(link=>schema(from).find(field=>field.name===link?.source)?.type!=='array')))
    return '任务池只接收一个上游数组字段';
  const outputs = new Map(schema(from).map(field => [field.name, field]));
  const inputs = new Map(edgeInputFields(edge, map, to, from).map(field => [field.name, field]));
  for (const [names, fields, label] of [[map.outputs, outputs, '上游输出'], [map.inputs, inputs, '下游输入']] as const) {
    if (new Set(names).size !== names.length) return label + '气泡重复';
    for (const name of names) {
      const field = fields.get(name);
      if (!field || !Object.hasOwn(fieldTypes, field.type)) return label + '「' + name + '」已失效';
    }
  }
  const left = new Set(map.outputs), right = new Set(map.inputs), seen = new Set<string>(), keys = new Map<string, Set<string>>();
  for (const link of map.links) {
    if (!link || !left.has(link.source) || !right.has(link.target)) return '连线端点必须是两侧已选择的真实字段';
    const { source, target } = link, id = source + '>' + target + '>' + (link.key ?? source);
    if (seen.has(id)) return '重复连线 ' + source + ' → ' + target;
    seen.add(id);
    const input = inputs.get(target)!;
    if (!acceptsOutput(outputs.get(source)!, input)) return source + ' → ' + target + ' 类型不匹配';
    if (link.key !== undefined && (input.type !== 'object' || !validFieldName(link.key))) return '对象中的接收字段名无效';
    if (input.type === 'object') {
      const member = link.key ?? source, names = keys.get(target) ?? new Set<string>();
      if (names.has(member)) return target + ' 中的字段 ' + member + ' 重复';
      names.add(member);
      keys.set(target, names);
    }
  }
  if (map.reducers != null && (typeof map.reducers !== 'object' || Array.isArray(map.reducers))) return '合并方式无效';
  for (const [name, mode] of Object.entries(map.reducers ?? {})) {
    const type = inputs.get(name)?.type;
    const choices = type === 'number' || type === 'boolean' ? mergeChoices[type] : {};
    if (!right.has(name) || !Object.hasOwn(choices, mode)) return '「' + name + '」的合并方式无效';
  }
  return '';
}

function combineFieldValues(field: Field, links: FieldLink[], data: Data, mode?: string): Json {
  const values = links.map(link => data[link.source]);
  if (values.length === 1 && !links[0].key && matchesFieldType(field.type, values[0])) return values[0];
  switch (field.type) {
    case 'artifact': throw Error('产物字段只能接收一个确切版本。');
    case 'object': return Object.fromEntries(links.map((link, index) => [link.key ?? link.source, values[index]]));
    case 'array': return values.flat(1);
    case 'string': return values.join('\n\n');
    case 'number': {
      const numbers = values as number[];
      if (mode === 'min') return Math.min(...numbers);
      if (mode === 'max') return Math.max(...numbers);
      return numbers.reduce((sum, value) => sum + (mode === 'mean' ? value / numbers.length : value), 0);
    }
    case 'boolean': return mode === 'any' ? values.some(Boolean) : values.every(Boolean);
  }
}

export function mappedMessage(graph: Graph, edge: Edge, data: Data): Data {
  const map = edge.fieldMap, issue = fieldMapIssue(graph, edge);
  if (issue || !map) throw Error(issue);
  const from = getNode(graph, edge.from), to = getNode(graph, edge.to);
  const fields: Data = Object.create(null), sources = new Map(schema(from).map(field => [field.name, field]));
  const targets = new Map(edgeInputFields(edge, map, to, from).map(field => [field.name, field]));
  const order = new Map(map.outputs.map((name, index) => [name, index])), groups = new Map<string, FieldLink[]>();
  for (const link of map.links) {
    if (!Object.hasOwn(data, link.source) || !matchesFieldType(sources.get(link.source)!.type, data[link.source])) {
      throw Error('上游输出「' + link.source + '」缺失或类型不匹配');
    }
    const group = groups.get(link.target) ?? [];
    group.push(link);
    groups.set(link.target, group);
  }
  for (const name of map.inputs) {
    const links = groups.get(name);
    if (!links) continue;
    links.sort((a, b) => order.get(a.source)! - order.get(b.source)!);
    const target = targets.get(name)!, value = combineFieldValues(target, links, data, map.reducers?.[name]);
    if (!matchesFieldType(target.type, value)) throw Error('输入「' + name + '」的合并结果无效');
    fields[name] = value;
  }
  return fields;
}
