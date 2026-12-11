import { CLI_CATALOG, isCli } from '@knotu/core';
import { fieldTypes, validFieldName, validateGraph } from '@knotu/core';
import type { Graph } from '@knotu/core';
import { validModelId } from './model-id.js';
import { HttpError } from './store.js';

export function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, '需要 JSON 对象。');
  return value as Record<string, unknown>;
}
const id = (value: unknown) => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value) &&
  !['var', '__proto__', 'prototype', 'constructor'].includes(value);
const text = (value: unknown, max: number) => typeof value === 'string' && value.length <= max;
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const optional = (value: unknown, predicate: (value: unknown) => boolean) => value === undefined || predicate(value);
function requireShape(ok: unknown, message: string): asserts ok {
  if (!ok) throw new HttpError(400, message);
}
function condition(value: unknown) {
  const rule = asObject(value);
  requireShape(typeof rule.op === 'string' && ['always', 'never', 'equals', 'gte', 'lt', 'contains', 'round', 'custom'].includes(rule.op) &&
    optional(rule.value, value => text(value, 4000)) && optional(rule.expr, value => text(value, 1600)) &&
    optional(rule.field, validFieldName), '走线条件格式无效。');
}
export function fields(value: unknown, inputs = false) {
  requireShape(Array.isArray(value) && value.length <= 128, '字段列表格式无效。');
  const seen = new Set<string>();
  for (const item of value) {
    const field = asObject(item);
    requireShape(validFieldName(field.name) && !seen.has(field.name) && typeof field.type === 'string' &&
      Object.hasOwn(fieldTypes, field.type) && optional(field.note, value => text(value, 24000)) &&
      optional(field.artifactKind, value => field.type==='artifact'&&(value==='file'||value==='git-commit')) &&
      optional(field.publish, value => value === '' || validFieldName(value)), '字段名或类型无效。');
    seen.add(field.name as string);
    if (inputs) requireShape(text(field.source, 220) && typeof field.first === 'boolean' && typeof field.rework === 'boolean', '输入来源或轮次无效。');
  }
}
export function graphFrom(raw: unknown): Graph {
  const graph = asObject(raw);
  requireShape(text(graph.name, 100) && String(graph.name).trim() && text(graph.goal, 24000) &&
    optional(graph.material, value => text(value, 24000)) && optional(graph.template, value => text(value, 100)) &&
    optional(graph.starterId, id) && optional(graph.limit, count) &&
    optional(graph.dispatch, value => value === 'serial' || value === 'pipeline'), '工作流配置无效。');
  requireShape(Array.isArray(graph.nodes) && graph.nodes.length <= 180 && Array.isArray(graph.edges) && graph.edges.length <= 550, '节点或连线数量无效。');
  for (const rawNode of graph.nodes) {
    const node = asObject(rawNode);
    requireShape(id(node.id) && text(node.name, 100) && String(node.name).trim() &&
      typeof node.type === 'string' && ['agent', 'start', 'end', 'branch', 'join', 'loop','discussion','approval','pool'].includes(node.type) &&
      optional(node.x, value => Number.isFinite(value)) && optional(node.y, value => Number.isFinite(value)), '节点格式无效。');
    requireShape(node.team===undefined||node.type==='agent','只有 Agent 节点支持主管团队。');
    if (node.type === 'agent') {
      if(node.team!==undefined){
        node.permission??='read-only';
        const team=asObject(node.team);
        if(team.defaultWorkspace==='shared'&&team.permissionCeiling!=='workspace-write')delete team.defaultWorkspace;
      }
      requireShape(typeof node.cli === 'string' && (node.cli === '' || isCli(node.cli)) &&
        text(node.prompt, 24000) && optional(node.delivery, value => value === 'single' || value === 'stream'), 'Agent 配置无效。');
      requireShape(optional(node.sessionPolicy, value => typeof value==='string' && ['fresh','run','persistent'].includes(value)) &&
        optional(node.reviewTests,value=>typeof value==='boolean') && optional(node.allowAskUser,value=>typeof value==='boolean') &&
        optional(node.resumeFailure, value => value === 'fail' || value === 'fresh') &&
        optional(node.providerProfile, value => typeof value === 'string' && (value === '' || id(value))) &&
        optional(node.model, validModelId) && optional(node.shareContext,value=>value==='none'||value==='summary') &&
        optional(node.summaryLimit,value=>count(value)&&Number(value)>0&&Number(value)<=24000) &&
        optional(node.workspace,value=>value==='shared'||value==='worktree') &&
        optional(node.timeoutSeconds,value=>count(value)&&Number(value)>=1&&Number(value)<=86400) &&
        optional(node.idleTimeoutSeconds,value=>count(value)&&Number(value)<=86400) &&
        optional(node.permission, value=>value==='read-only'||value==='workspace-write'||value==='full'||value==='workspace-write-no-shell'&&isCli(node.cli)&&CLI_CATALOG[node.cli].noShell), '会话策略或提供方配置无效。');
      if (node.fields !== undefined) { fields(node.fields); requireShape((node.fields as unknown[]).length, '至少声明一个交付字段。'); }
      if (node.inputs !== undefined) fields(node.inputs, true);
    }
    if(node.type==='pool'){
      requireShape((id(node.worker)||node.worker==='')&&optional(node.source,value=>text(value,220))&&
        count(node.maxConcurrent)&&count(node.maxRetries)&&optional(node.items,Array.isArray),'任务池设置无效。');
    }
    if(node.type==='approval'){
      requireShape(optional(node.prompt,value=>text(value,3000)),'人工审批说明格式无效。');
      if(node.inputs!==undefined)fields(node.inputs,true);
    }
    if(node.type==='join')requireShape(optional(node.mergeArtifacts,value=>typeof value==='boolean'),'汇合产物设置无效。');
    if(node.type==='discussion'){
      requireShape(Array.isArray(node.participants)&&node.participants.every(id)&&optional(node.moderator,id)&&
        optional(node.topic,value=>text(value,24000))&&optional(node.topicSource,value=>text(value,220))&&
        optional(node.keepRecentRounds,count)&&optional(node.maxRounds,count),'讨论配置无效。');
      node.maxRounds??=3;
      node.endWhen??='consensus';
      if(node.inputs!==undefined)fields(node.inputs,true);
    }
    if (node.type === 'join') requireShape(optional(node.joinMode, value => value === 'all' || value === 'any') &&
      optional(node.pairMode, value => value === 'task' || value === 'arrival'), '汇合格式无效。');
    if (node.type === 'end') requireShape(optional(node.requiredHumanApproval,id)&&optional(node.deliver, value => text(value, 220)) &&
      optional(node.finish, value => value === 'all' || value === 'first'), '交付格式无效。');
    if (node.type === 'loop') requireShape(optional(node.maxReworks, count), '返工上限无效。');
  }
  for (const rawEdge of graph.edges) {
    const edge = asObject(rawEdge);
    requireShape(id(edge.id) && id(edge.from) && id(edge.to), '连线端点无效。');
    condition(edge);
    if (edge.phases !== undefined) {
      const phases = asObject(edge.phases);
      condition(phases.first); condition(phases.rework);
    }
    if (edge.bindings != null) {
      requireShape(Array.isArray(edge.bindings) && edge.bindings.length <= 128, '消息字段无效。');
      for (const rawBinding of edge.bindings) {
        const binding = asObject(rawBinding);
        requireShape(validFieldName(binding.source) && validFieldName(binding.target), '消息字段无效。');
      }
    }
    if (edge.inputMap != null) requireShape(Object.entries(asObject(edge.inputMap))
      .every(([target, source]) => validFieldName(target) && validFieldName(source)), '输入映射无效。');
    if (edge.fieldMap != null) {
      const map = asObject(edge.fieldMap);
      requireShape(Array.isArray(map.outputs) && Array.isArray(map.inputs) && Array.isArray(map.links), '字段映射无效。');
      requireShape(map.outputs.every(validFieldName) && map.inputs.every(validFieldName) && map.links.length <= 16384, '映射字段无效。');
      for (const rawLink of map.links) {
        const link = asObject(rawLink);
        requireShape(validFieldName(link.source) && validFieldName(link.target) && optional(link.key, validFieldName), '映射端点无效。');
      }
      if (map.messageFields !== undefined) fields(map.messageFields);
      if (map.reducers !== undefined) asObject(map.reducers);
    }
  }
  if(graph.channels!==undefined){
    requireShape(Array.isArray(graph.channels)&&graph.channels.length<=550,'通道数量无效。');
    for(const item of graph.channels){
      const channel=asObject(item);
      requireShape(id(channel.id)&&id(channel.from)&&id(channel.to)&&Array.isArray(channel.kinds)&&
        channel.kinds.every(kind=>kind==='delegate'||kind==='message'||kind==='ask')&&count(channel.maxCalls),'通道格式无效。');
    }
  }
  const result = graph as unknown as Graph;
  const issues = validateGraph(result, { connected: false });
  if (issues.length) throw new HttpError(422, issues.map(issue => issue.message).join('\n'));
  return result;
}
