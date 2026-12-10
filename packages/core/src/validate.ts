import { ancestors, goalInput, hasInputSource, inputSources, schema } from './contracts.js';
import { fieldMapIssue } from './field-map.js';
import { conditionIssue, phaseNames, phaseRule } from './routing.js';
import type { Graph, Issue, Phase } from './types.js';
import { teamPolicyIssue } from './team-policy.js';

/** Use connected:false for the canvas, where incomplete designs can be edited. */
export function validateGraph(graph: Graph, { connected = true }: { connected?: boolean } = {}): Issue[] {
  const issues: Issue[] = [];
  const byId = new Map(graph.nodes.map(node => [node.id, node]));
  if (byId.size !== graph.nodes.length) issues.push({ code: 'duplicate-node', message: '节点 ID 重复' });
  for (const node of graph.nodes) if (node.type==='agent' && node.team!==undefined) {
    const issue = teamPolicyIssue(node.team) || (node.permission==='full'?'主管 Agent 不支持完全访问。':'');
    if (issue) issues.push({code:'team',nodeId:node.id,message:node.name+'：'+issue});
  }
  if (new Set(graph.edges.map(edge => edge.id)).size !== graph.edges.length) {
    issues.push({ code: 'duplicate-edge', message: '连线 ID 重复' });
  }
  const channels = graph.channels ?? [];
  const channelIds = new Set<string>(), channelKinds=new Set<string>();
  for (const channel of channels) {
    if (!channel.id || channelIds.has(channel.id) || channel.from === channel.to ||
      byId.get(channel.from)?.type !== 'agent' || byId.get(channel.to)?.type !== 'agent' ||
      !Number.isSafeInteger(channel.maxCalls) || channel.maxCalls < 1 || !Array.isArray(channel.kinds) ||
      !channel.kinds.length || new Set(channel.kinds).size !== channel.kinds.length ||
      channel.kinds.some(kind => (kind !== 'delegate' && kind !== 'message') ||
        channelKinds.has(JSON.stringify([channel.from,channel.to,kind])))) {
      issues.push({code:'channel',message:'通道需要唯一 ID、不同的 Agent 端点、有效类型和正整数调用上限。'});
    }
    channelIds.add(channel.id);
    for (const kind of Array.isArray(channel.kinds)?channel.kinds:[]) channelKinds.add(JSON.stringify([channel.from,channel.to,kind]));
  }
  for (const node of graph.nodes) {
    if (node.type === 'end' && node.deliver && node.deliver !== 'auto' &&
      !ancestors(graph, node.id).some(prior => schema(prior).some(field => prior.id + '.' + field.name === node.deliver))) {
      issues.push({ code: 'delivery', nodeId: node.id, message: node.name + ' 的交付字段 ' + node.deliver + ' 已失效，请重新选择交付内容' });
    }
  }
  for (const node of graph.nodes) {
    if(node.type==='discussion'){
      const participants=node.participants;
      if(!Array.isArray(participants)||participants.length<2||participants.length>6||
        new Set(participants).size!==participants.length||participants.some(id=>byId.get(id)?.type!=='agent')||
        (node.moderator!==undefined&&(participants.includes(node.moderator)||byId.get(node.moderator)?.type!=='agent'))||
        (!node.topic?.trim()&&!node.topicSource?.trim())||!Number.isInteger(node.maxRounds)||node.maxRounds<1||node.maxRounds>10||
        !['consensus','moderator','maxRounds'].includes(node.endWhen)||(node.endWhen==='moderator'&&!node.moderator)||
        (node.keepRecentRounds!==undefined&&(!Number.isInteger(node.keepRecentRounds)||node.keepRecentRounds<0||node.keepRecentRounds>10))){
        issues.push({code:'discussion',nodeId:node.id,message:node.name+' 的参与者、主持人或讨论设置无效。'});
      }
    }
    if (node.type !== 'agent'&&node.type!=='discussion') continue;
    const catalog = inputSources(graph, node);
    if(node.type==='discussion'&&node.topicSource&&catalog.get(node.topicSource)?.type!=='string'&&
      !node.inputs?.some(input=>input.name===node.topicSource&&input.type==='string')){
      issues.push({code:'discussion-topic',nodeId:node.id,message:node.name+' 的议题来源必须是文本输入。'});
    }
    for (const field of node.inputs ?? [goalInput()]) {
      if (!hasInputSource(catalog, field)) issues.push({ code: 'input', nodeId: node.id,
        message: node.name + ' 的输入 ' + field.name + ' 引用了无效来源 ' + field.source });
    }
  }
  for (const edge of graph.edges) {
    const from = byId.get(edge.from), to = byId.get(edge.to);
    const issue = (code: string, message: string) => issues.push({ code, edgeId: edge.id, message });
    if (!from || !to) {
      issue('endpoint', '连线端点不存在 ' + edge.from + ' → ' + edge.to);
      continue;
    }
    const prefix = from.name + ' → ' + to.name + ' · ';
    for (const phase of Object.keys(phaseNames) as Phase[]) {
      const reason = conditionIssue(from, phaseRule(edge, phase));
      if (reason) issue('condition', prefix + phaseNames[phase] + '：' + reason);
    }
    if (edge.fieldMap) {
      const reason = fieldMapIssue(graph, edge);
      if (reason) issue('field-map', prefix + reason);
      continue;
    }
    for (const binding of edge.bindings ?? []) {
      if (!schema(from).some(field => field.name === binding.source)) issue('binding', prefix + '消息字段 ' + binding.source + ' 已失效');
    }
    for (const [name, source] of Object.entries(edge.inputMap ?? {})) {
      const target = (((to.type === 'agent'||to.type==='discussion') && to.inputs) || [goalInput()]).find(field => field.name === name);
      if (!target || !schema(from).some(field => field.name === source && field.type === target.type)) {
        issue('input-map', prefix + source + ' → ' + name + ' 不存在或类型不匹配');
      }
    }
  }
  if (!connected) return issues;
  const starts = graph.nodes.filter(node => node.type === 'start'), ends = graph.nodes.filter(node => node.type === 'end');
  if (starts.length !== 1) issues.push({ code: 'start', message: '流程需要一个开始节点' });
  if (!ends.length) issues.push({ code: 'end', message: '请配置目标和结束节点' });
  if (starts.length !== 1 || !ends.length) return issues;
  function walk(seeds: string[], from: 'from' | 'to', to: 'from' | 'to'): Set<string> {
    const seen = new Set(seeds), queue = [...seeds];
    for (const id of queue) {
      for (const edge of graph.edges) {
        if (edge[from] !== id || !byId.has(edge[to]) || seen.has(edge[to])) continue;
        seen.add(edge[to]);
        queue.push(edge[to]);
      }
    }
    return seen;
  }
  const reachable = walk([starts[0].id], 'from', 'to'), deliverable = walk(ends.map(node => node.id), 'to', 'from');
  const channelReachable = new Set(reachable);
  for(const node of graph.nodes)if(node.type==='discussion'&&reachable.has(node.id)){
    for(const id of [...(node.participants??[]),node.moderator])if(id)channelReachable.add(id);
  }
  const queue = [...channelReachable];
  for (const id of queue) for (const channel of channels) {
    if(channel.from!==id||channelReachable.has(channel.to)) continue;
    channelReachable.add(channel.to);
    queue.push(channel.to);
  }
  for (const node of graph.nodes) {
    const channelOnly=node.type==='agent'&&!reachable.has(node.id)&&channelReachable.has(node.id)&&
      !graph.edges.some(edge=>edge.from===node.id||edge.to===node.id);
    if(channelOnly)continue;
    if (!reachable.has(node.id)) issues.push({ code: 'unreachable', nodeId: node.id, message: '「' + node.name + '」尚未接入流程' });
    if (!deliverable.has(node.id)) issues.push({ code: 'undeliverable', nodeId: node.id,
      message: '「' + node.name + '」还没有通往交付节点的路径，请连接下一步' });
  }
  return issues;
}
