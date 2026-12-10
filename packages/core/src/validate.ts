import { poolInputs,poolItemsIssue,poolLimits,validPoolWorker } from './pool-contract.js';
import { ancestors, goalInput, hasInputSource, inputSources, schema } from './contracts.js';
import { edgeInputFields, fieldMapIssue } from './field-map.js';
import { conditionIssue, phaseNames, phaseRule } from './routing.js';
import type { Field, Node, Graph, Issue, Phase } from './types.js';
import { teamPolicyIssue } from './team-policy.js';

/** Use connected:false for the canvas, where incomplete designs can be edited. */
export function validateGraph(graph: Graph, { connected = true }: { connected?: boolean } = {}): Issue[] {
  const issues: Issue[] = [];
  const byId = new Map(graph.nodes.map(node => [node.id, node]));
  if(graph.goal.length>24000||graph.limit!==undefined&&(!Number.isSafeInteger(graph.limit)||graph.limit<0))
    issues.push({code:'configuration',message:'工作流目标或总步数上限无效。'});
  if (byId.size !== graph.nodes.length) issues.push({ code: 'duplicate-node', message: '节点 ID 重复' });
  for (const node of graph.nodes) if (node.type==='agent' && node.team!==undefined) {
    const issue = teamPolicyIssue(node.team) || ((node.permission??'read-only')!=='read-only'?'主管 Agent 必须使用只读权限。':'');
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
      channel.kinds.some(kind => (kind !== 'delegate' && kind !== 'message' && kind!=='ask') ||
        channelKinds.has(JSON.stringify([channel.from,channel.to,kind])))) {
      issues.push({code:'channel',message:'通道需要唯一 ID、不同的 Agent 端点、有效类型和正整数调用上限。'});
    }
    channelIds.add(channel.id);
    for (const kind of Array.isArray(channel.kinds)?channel.kinds:[]) channelKinds.add(JSON.stringify([channel.from,channel.to,kind]));
  }
  for(const node of graph.nodes){
    if(node.type!=='agent'||!node.reviewTests||consultationOnly(graph,node.id))continue;
    const fields=schema(node);
    if(node.permission!=='read-only'||node.team||node.delivery==='stream'||node.sessionPolicy&&node.sessionPolicy!=='fresh'||
      !fields.some(field=>field.name==='approved'&&field.type==='boolean')||
      fields.some(field=>!(field.name==='approved'&&field.type==='boolean'||field.name==='feedback'&&field.type==='string'))||
      channels.some(channel=>channel.from===node.id||channel.to===node.id&&(!Array.isArray(channel.kinds)||channel.kinds.some(kind=>kind!=='ask')))||
      graph.nodes.some(other=>other.type==='discussion'&&(other.participants.includes(node.id)||other.moderator===node.id))||
      connected&&!(node.inputs??[]).some(input=>input.type==='artifact'))
      issues.push({code:'review-tests',nodeId:node.id,message:node.name+'：可运行测试的审核须使用独立会话，接收 Git 产物，并且只提交 approved 和可选的 feedback。'});
  }
  const published=new Set(['goal','round','incoming','material']);
  for (const node of graph.nodes) {
    if(node.type==='agent')for(const field of schema(node)){
      if(!field.publish)continue;
      if(published.has(field.publish))issues.push({code:'publish',nodeId:node.id,message:'重复的工作流变量 '+field.publish});
      published.add(field.publish);
    }
    if (node.type === 'end' && node.deliver && node.deliver !== 'auto' &&
      !ancestors(graph, node.id).some(prior => schema(prior).some(field => prior.id + '.' + field.name === node.deliver||
        field.publish&&'var.'+field.publish===node.deliver))) {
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
    if(node.type==='pool'){
      const worker=byId.get(node.worker);
      const inputs=poolInputs(node);
      const invalidInput=node.source!==undefined?
        node.items!==undefined||!hasInputSource(inputSources(graph,node),inputs[0]??{...goalInput(),type:'array'}):
        Boolean(poolItemsIssue(node.items));
      if(invalidInput||!inputRange(node.maxConcurrent,1,poolLimits.concurrent)||!inputRange(node.maxRetries,0,poolLimits.retries))
        issues.push({code:'pool-input',nodeId:node.id,message:node.name+'：请选静态对象清单或有效的上游数组，并检查并发与重试上限。'});
      if((connected||node.worker)&&(worker?.type!=='agent'||!validPoolWorker(worker)))
        issues.push({code:'pool-worker',nodeId:node.id,message:node.name+'：任务池需要支持单次交付的静态只读 Agent 模板，输出不含产物。'});
    }
    if (node.type !== 'agent'&&node.type!=='discussion'&&node.type!=='approval') continue;
    if(node.type==='agent'&&node.allowAskUser&&(!(node.permission==='read-only'||node.permission==='workspace-write'&&node.workspace==='worktree')||node.team||node.reviewTests))
      issues.push({code:'ask-user',nodeId:node.id,message:node.name+'：向人提问需要常规只读 Agent 或显式隔离的可写 worktree。'});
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
  const pairs=new Set<string>();
  for (const edge of graph.edges) {
    const from = byId.get(edge.from), to = byId.get(edge.to);
    const issue = (code: string, message: string) => issues.push({ code, edgeId: edge.id, message });
    if (!from || !to) {
      issue('endpoint', '连线端点不存在 ' + edge.from + ' → ' + edge.to);
      continue;
    }
    const prefix = from.name + ' → ' + to.name + ' · ';
    const pair=JSON.stringify([from.id,to.id]);
    if(from===to||from.type==='end'||to.type==='start'||pairs.has(pair))
      issue('direction',prefix+'连线方向无效或重复');
    pairs.add(pair);
    for (const phase of Object.keys(phaseNames) as Phase[]) {
      const reason = conditionIssue(from, phaseRule(edge, phase));
      if (reason) issue('condition', prefix + phaseNames[phase] + '：' + reason);
    }
    if (edge.fieldMap) {
      const reason = fieldMapIssue(graph, edge);
      if (reason) issue('field-map', prefix + reason);
      continue;
    }
    const targets=new Set<string>();
    for (const binding of edge.bindings ?? []) {
      if(targets.has(binding.target))issue('binding',prefix+'同一条消息中接收字段重复');
      targets.add(binding.target);
      if (!schema(from).some(field => field.name === binding.source)) issue('binding', prefix + '消息字段 ' + binding.source + ' 已失效');
    }
    for (const [name, source] of Object.entries(edge.inputMap ?? {})) {
      const target = (to.type==='pool'?poolInputs(to):(((to.type === 'agent'||to.type==='discussion'||to.type==='approval') && to.inputs) || [goalInput()])).find(field => field.name === name);
      if (!target || !schema(from).some(field => field.name === source && field.type === target.type)) {
        issue('input-map', prefix + source + ' → ' + name + ' 不存在或类型不匹配');
      }
    }
  }
  const visiting=new Set<string>(),done=new Set<string>();
  function cycle(id:string,skip:(id:string)=>boolean):boolean{
    if(skip(id)||done.has(id))return false;
    if(visiting.has(id))return true;
    visiting.add(id);
    if(graph.edges.some(edge=>edge.from===id&&byId.has(edge.to)&&cycle(edge.to,skip)))return true;
    visiting.delete(id);
    done.add(id);
    return false;
  }
  if(graph.nodes.some(node=>cycle(node.id,id=>byId.get(id)?.type==='loop')))
    issues.push({code:'cycle',message:'循环回路必须经过返工节点'});
  else if(!graph.limit){
    visiting.clear();done.clear();
    if(graph.nodes.some(node=>cycle(node.id,id=>{
      const node=byId.get(id);
      return node?.type==='loop'&&(node.maxReworks??0)>0;
    })))issues.push({code:'unbounded-loop',message:'循环需要正数的总步数或返工上限。'});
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
  for(const end of ends){
    if(end.type!=='end'||!end.requiredHumanApproval)continue;
    const approval=byId.get(end.requiredHumanApproval);
    const withoutApproval=new Set<string>([starts[0].id]);
    for(const id of withoutApproval)for(const edge of graph.edges){
      if(edge.from===id&&edge.to!==end.requiredHumanApproval&&canTraverse(edge))withoutApproval.add(edge.to);
    }
    const source=approval?.type==='approval'?approval.inputs?.filter(input=>input.type==='artifact'):[];
    const origins=(id:string,ref:string|undefined)=>ancestors(graph,id).flatMap(node=>schema(node).flatMap(field=>{
      const key=node.id+'.'+field.name;
      return field.type==='artifact'&&field.artifactKind!=='file'&&
        (ref===key||field.publish&&ref==='var.'+field.publish)?[key]:[];
    }));
    const delivery=origins(end.id,end.deliver);
    const bound=approval?.type==='approval'&&source?.length===1?origins(approval.id,source[0].source):[];
    const overrides=approval?.type==='approval'&&source?.length===1&&graph.edges.some(edge=>{
      if(edge.to!==approval.id||!canTraverse(edge))return false;
      const target=source[0].name;
      if(edge.fieldMap)return edge.fieldMap.links.some(link=>link.target===target&&edge.from+'.'+link.source!==delivery[0]);
      const input=edge.inputMap?.[target];
      return Boolean(input&&edge.from+'.'+input!==delivery[0]);
    });
    const rejectPath=new Set<string>([end.requiredHumanApproval]);
    for(const id of rejectPath)for(const edge of graph.edges){
      if(edge.from!==id||edge.to===end.requiredHumanApproval)continue;
      if((['first','rework'] as const).some(phase=>{
        const rule=phaseRule(edge,phase);
        return rule.op!=='never'&&(id!==end.requiredHumanApproval||
          !(rule.op==='equals'&&rule.field==='approved'&&rule.value==='true'));
      }))rejectPath.add(edge.to);
    }
    if(approval?.type!=='approval'||!reachable.has(approval.id)||withoutApproval.has(end.id)||
      rejectPath.has(end.id)||delivery.length!==1||bound.length!==1||delivery[0]!==bound[0]||overrides)
      issues.push({code:'human-approval',nodeId:end.id,message:end.name+'：发布路径必须经过批准条件，并与人工审批绑定同一 Git 候选产物。'});
  }
  const channelReachable = new Set(reachable);
  for(const node of graph.nodes)if(node.type==='discussion'&&reachable.has(node.id)){
    for(const id of [...(node.participants??[]),node.moderator])if(id)channelReachable.add(id);
  }
  const consulted=new Set<string>();
  const queue = [...channelReachable];
  for (const id of queue) for (const channel of channels) {
    if(channel.from!==id||channelReachable.has(channel.to)) continue;
    if(Array.isArray(channel.kinds)&&channel.kinds.length&&channel.kinds.every(kind=>kind==='ask')){
      consulted.add(channel.to);
      continue;
    }
    channelReachable.add(channel.to);
    queue.push(channel.to);
  }
  const templates=new Set(graph.nodes.flatMap(node=>node.type==='pool'&&reachable.has(node.id)?[node.worker]:[]));
  for (const node of graph.nodes) {
    const channelOnly=node.type==='agent'&&!reachable.has(node.id)&&(channelReachable.has(node.id)||consulted.has(node.id)||templates.has(node.id))&&
      !graph.edges.some(edge=>edge.from===node.id||edge.to===node.id);
    if(channelOnly)continue;
    if (!reachable.has(node.id)) issues.push({ code: 'unreachable', nodeId: node.id, message: '「' + node.name + '」尚未接入流程' });
    if (!deliverable.has(node.id)) issues.push({ code: 'undeliverable', nodeId: node.id,
      message: '「' + node.name + '」还没有通往交付节点的路径，请连接下一步' });
  }
  return issues;
}

const inputRange=(value:number,min:number,max:number)=>Number.isInteger(value)&&value>=min&&value<=max;
const canTraverse=(edge:Graph['edges'][number])=>(['first','rework'] as const).some(phase=>phaseRule(edge,phase).op!=='never');

export function consultationOnly(graph:Graph,id:string){
  const inbound=graph.channels?.filter(channel=>channel.to===id)??[];
  return inbound.length>0&&inbound.every(channel=>Array.isArray(channel.kinds)&&channel.kinds.length&&channel.kinds.every(kind=>kind==='ask'))&&
    !graph.edges.some(edge=>edge.from===id||edge.to===id)&&
    !graph.nodes.some(node=>node.type==='discussion'&&(node.moderator===id||node.participants.includes(id)));
}

export function gitDeliveryProducers(graph:Graph):Set<string>{
  const result=new Set<string>();
  for(const end of graph.nodes){
    if(end.type!=='end')continue;
    const seen=new Set<string>();
    for(const node of gitDeliverySources(graph,end.id))for(const source of [node,...ancestors(graph,node.id)])seen.add(source.id);
    for(const id of seen)for(const channel of graph.channels??[])
      if(channel.from===id&&channel.kinds.includes('delegate'))seen.add(channel.to);
    for(const node of graph.nodes)if(seen.has(node.id)&&node.type==='agent')result.add(node.id);
  }
  return result;
}

export function gitDeliverySources(graph:Graph,endId:string){
  const upstream=ancestors(graph,endId);
  return artifactDeliverySources(graph,endId,(node,field)=>{
    if(field.artifactKind)return field.artifactKind==='git-commit';
    if(node.type==='join'||node.type==='agent'&&(node.team?.permissionCeiling==='workspace-write'||
      node.workspace==='worktree'&&(node.permission??'workspace-write')!=='read-only'))return true;
    return upstream.some(review=>review.type==='agent'&&!review.team&&review.permission==='read-only'&&
      schema(review).some(field=>field.name==='approved'&&field.type==='boolean')&&
      review.inputs?.some(input=>input.type==='artifact'&&(input.source===node.id+'.'+field.name||
        field.publish&&input.source==='var.'+field.publish)));
  });
}

export function artifactDeliverySources(graph:Graph,endId:string,include:(node:Node,field:Field)=>boolean=()=>true){
  const end=graph.nodes.find(node=>node.id===endId);
  if(end?.type!=='end')return [];
  if(end.deliver&&end.deliver!=='auto')return ancestors(graph,end.id).filter(node=>schema(node).some(field=>
    field.type==='artifact'&&include(node,field)&&(end.deliver===node.id+'.'+field.name||field.publish&&end.deliver==='var.'+field.publish)));
  return ancestors(graph,end.id).filter(node=>graph.edges.some(edge=>{
    if(edge.from!==node.id||edge.to!==end.id)return false;
    if(!edge.fieldMap){
      const fields=edgeInputFields(edge,null,end,node);
      return fields.length===1&&fields[0].type==='artifact'&&include(node,fields[0]);
    }
    const {links}=edge.fieldMap;
    return links.length===1&&!links[0].key&&schema(node).some(field=>field.name===links[0].source&&field.type==='artifact'&&include(node,field));
  }));
}
