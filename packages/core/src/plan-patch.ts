import { poolItemsIssue } from './pool-contract.js';
import { CLI_CATALOG } from './cli-catalog.js';
import { ancestors, fieldTypes, inputSources, schema, validFieldName } from './contracts.js';
import { phaseRule } from './routing.js';
import { validateGraph } from './validate.js';
import { teamPolicyIssue } from './team-policy.js';
import { worktreeDefaults } from './workspace-defaults.js';
import type { AgentNode, Channel, Cli, Condition, Edge, Field, FieldMap, Graph, Input, Node, Permission } from './types.js';

export type PlanningScope = 'read-only' | 'worktree' | 'result-branch' | 'current-branch';
export type PlanningRole = { id: string; cli: Cli; permission: Exclude<Permission, 'full'> };
export type PlanAuthorization = { scope: PlanningScope; roles: readonly PlanningRole[]; teamWriter?: string };
export type CompilePlanEnv = {
  enabledClis: readonly Cli[];
  providerProfiles: readonly { id: string; kind: string }[];
  gitWorkspace: boolean;
  claudeSandboxAvailable?: boolean;
  workspaceWriteSandbox?: Readonly<Partial<Record<Cli, boolean>>>;
  reviewTests?: Readonly<Partial<Record<Cli, boolean>>>;
  authorization?: PlanAuthorization;
  poolWorkers?: readonly PlanningRole[];
};

export function assertPlanRole(role: PlanningRole, env: CompilePlanEnv) {
  if (!env.enabledClis.includes(role.cli)) throw Error('CLI 不可用（'+role.cli+'）。');
  if (role.permission === 'workspace-write-no-shell' && !CLI_CATALOG[role.cli].noShell) throw Error('仅 Claude 支持禁用 Shell 的写入。');
  if (role.permission === 'workspace-write' && CLI_CATALOG[role.cli].sandboxedWrite &&
      (env.workspaceWriteSandbox?.[role.cli] ?? env.claudeSandboxAvailable) === false)
    throw Error('Claude 工作区写入需要可用的 Shell 沙箱。');
}

export function assertPlanPermissions(graph: Graph, env: CompilePlanEnv) {
  const effective = worktreeDefaults(graph, env.gitWorkspace);
  if(env.authorization)for(const node of graph.nodes){
    if(node.type!=='pool'||!node.worker)continue;
    const worker=graph.nodes.find(item=>item.id===node.worker);
    if(worker?.type!=='agent'||!env.poolWorkers?.some(role=>role.id===worker.id&&role.cli===worker.cli&&role.permission==='read-only'))
      throw Error(node.name+'：请选择已确认的只读工人角色。');
  }
  for (const node of effective.nodes) {
    if (node.type !== 'agent') continue;
    const permission = node.permission ?? (node.team?'read-only':'workspace-write');
    if (permission === 'full') throw Error(node.name+'：规划工作流禁止完全访问。');
    assertPlanRole({ id: node.id, cli: node.cli, permission }, env);
    const providerKind = CLI_CATALOG[node.cli]?.providerKind;
    if (node.providerProfile && !env.providerProfiles.some(profile => profile.id === node.providerProfile && profile.kind === providerKind))
      throw Error(node.name+'：提供方配置不存在或与节点 CLI 不匹配。');
    if (node.workspace === 'worktree' && !env.gitWorkspace) throw Error(node.name+'：隔离工作区需要有提交的 Git 仓库。');
    if(node.team?.permissionCeiling==='workspace-write'&&
      (!env.gitWorkspace||env.authorization?.scope!=='result-branch'||env.authorization.teamWriter!==node.id))
      throw Error(node.name+'：可写动态团队需要单独确认写入和结果分支发布。');
    if (permission === 'read-only') continue;
    const { scope, roles } = env.authorization ?? { scope: 'read-only', roles: [] };
    const role = roles.find(item => item.id === node.id);
    if (scope === 'read-only' || !role || role.cli !== node.cli ||
      (role.permission !== permission && role.permission !== 'workspace-write') ||
      (scope !== 'current-branch' && node.workspace !== 'worktree'))
      throw Error(node.name+'：写入范围或权限超出已确认的意图。');
  }
}

type PlanNode = Exclude<Node, AgentNode>;
const controlNames = { start: '开始', end: '交付结果', branch: '分派任务', join: '汇合结果', loop: '退回修改', discussion: '多 Agent 讨论', approval:'人工审批',pool:'只读任务池' };
function controlNode(type: PlanNode['type'], id: string): PlanNode {
  const base = { id, name: controlNames[type], x: 0, y: 0 };
  if(type==='pool')return {...base,type,worker:'',items:[],maxConcurrent:1,maxRetries:1};
  if (type === 'loop') return { ...base, type, maxReworks: 3 };
  if (type === 'discussion') return { ...base, type, topic: '比较可选方案', participants: [], maxRounds: 3, endWhen: 'consensus', keepRecentRounds: 1 };
  return { ...base, type };
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error(label+'需要是一个对象');
  return value as Record<string, unknown>;
}
function list(value: unknown, label: string, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) throw Error(label+'格式或数量无效');
  return value;
}
function keys(value: Record<string, unknown>, allowed: readonly string[], label: string) {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw Error(label+'中未识别的属性 '+key);
}
function text(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw Error('请提供有效的'+label);
  return value.trim();
}
function choice<const T extends string>(value: unknown, choices: readonly T[], label: string): T {
  if (!choices.includes(value as T)) throw Error(label+'无效，可选 '+choices.join('、'));
  return value as T;
}
function count(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw Error(label+'必须为非负整数');
  return value;
}
function id(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(value) ||
      ['var', '__proto__', 'prototype', 'constructor'].includes(value)) throw Error('节点、连线或通道 ID 无效');
  return value;
}
function fieldName(value: unknown): string {
  if (!validFieldName(value)) throw Error('无效的字段名 '+String(value).slice(0,70));
  return value;
}
function flag(value: unknown, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw Error('需要布尔值');
  return value;
}
export class PlanPatchError extends Error {
  constructor(message:string, readonly path:string, readonly value:unknown) { super(message); }
}
function at<T>(path:string, value:unknown, operation:()=>T):T {
  try { return operation(); }
  catch(error) {
    if (error instanceof PlanPatchError) throw error;
    throw new PlanPatchError((error as Error).message,path,value);
  }
}
function fields(raw: unknown, inputs: true): Input[];
function fields(raw: unknown, inputs?: false): Field[];
function fields(raw: unknown, inputs = false): Field[] {
  const seen = new Set<string>();
  const result = list(raw, '字段', 128).map(item => {
    const field = object(item, '字段');
    keys(field, inputs ? ['name','type','source','first','rework'] : ['name','type','note','publish','artifactKind'], '字段');
    const name = fieldName(field.name), type = choice(field.type, Object.keys(fieldTypes) as Field['type'][], '字段类型');
    if (seen.has(name)) throw Error('字段名重复 '+name);
    seen.add(name);
    return inputs
      ? { name, type, source: text(field.source, '输入来源', 220), first: flag(field.first, true), rework: flag(field.rework, true) }
      : { name, type, ...(type==='artifact'&&field.artifactKind!==undefined?
        {artifactKind:choice(field.artifactKind,['file','git-commit'],'产物种类')}:{}),
        note: field.note ? text(field.note, '字段用途', 1000) : '',
        publish: field.publish === true ? name : field.publish ? fieldName(field.publish) : '' };
  });
  if (!inputs && !result.length) throw Error('CLI 步骤至少需要一个交付字段');
  return result;
}
function rule(raw: unknown): Condition {
  const condition = object(raw, '走线条件');
  keys(condition, ['op','field','expr','value'], '走线条件');
  const op = choice(condition.op, ['always','never','custom','equals','gte','lt','contains','round'], '走线条件');
  if (op === 'always' || op === 'never') return { op, value: '' };
  if (op === 'custom') return { op, expr: text(condition.expr, '条件表达式', 1600) };
  if (!['number','boolean','string'].includes(typeof condition.value)) throw Error('走线条件缺少比较值');
  return { op, value: String(condition.value), ...(op !== 'round' ? { field: fieldName(condition.field) } : {}) };
}

function changeNode(flow: Graph, patch: Record<string, unknown>, env: CompilePlanEnv, path:string) {
  const nodeId = id(patch.id);
  let node = flow.nodes.find(item => item.id === nodeId);
  const kind = choice(patch.type ?? node?.type, ['agent','start','end','branch','join','loop','discussion','approval','pool'], '节点类型');
  if (node && node.type !== kind) throw Error('已有节点 '+nodeId+' 的类型不同，请使用新 ID');
  const common = ['id','type','name'];
  const options = {
    agent: ['team','allowAskUser','reviewTests','cli','prompt','inputs','fields','delivery','permission','workspace','sessionPolicy','shareContext','summaryLimit','providerProfile'],
    discussion: ['topic','topicSource','inputs','participants','moderator','maxRounds','endWhen','keepRecentRounds'],
    pool:['worker','source','items','maxConcurrent','maxRetries'], approval: ['inputs','prompt'], loop: ['maxReworks'], join: ['joinMode','pairMode','mergeArtifacts'], end: ['finish','deliver','requiredHumanApproval'], branch: [], start: [],
  };
  keys(patch, [...common, ...options[kind]], '节点');
  if (!node) {
    if (kind === 'agent') {
      for (const key of ['name','cli','prompt','inputs','fields']) if (patch[key] === undefined) throw Error('新 Agent 节点 '+nodeId+' 缺少 '+key);
      node = {
        id: nodeId, type: 'agent', x: 0, y: 0, delivery: 'single',
        name: text(patch.name, '步骤名称', 100), cli: choice(patch.cli, env.enabledClis, '执行工具'),
        prompt: text(patch.prompt, '本步任务', 24000),
        permission: 'read-only',
      };
    } else node = controlNode(kind, nodeId);
    flow.nodes.push(node);
  }
  if (patch.name !== undefined) node.name = text(patch.name, '步骤名称', 100);
  if (node.type === 'agent') {
    if(Object.hasOwn(patch,'team')){
      if(patch.team===null)delete node.team;
      else node.team=at(path+'.team',patch.team,()=>{
        const issue=teamPolicyIssue(patch.team);
        if(issue)throw Error(issue);
        return patch.team as AgentNode['team'];
      });
    }
    if(patch.allowAskUser!==undefined)node.allowAskUser=flag(patch.allowAskUser,false);
    if (patch.cli !== undefined) node.cli = choice(patch.cli, env.enabledClis, '执行工具');
    if(patch.reviewTests!==undefined)node.reviewTests=flag(patch.reviewTests,false)&&env.reviewTests?.[node.cli]===true;
    else if(node.reviewTests&&patch.cli!==undefined&&env.reviewTests?.[node.cli]!==true)node.reviewTests=false;
    if (patch.prompt !== undefined) node.prompt = text(patch.prompt, '本步任务', 24000);
    if (patch.fields !== undefined) node.fields = at(path+'.fields',patch.fields,()=>fields(patch.fields));
    if (patch.inputs !== undefined) node.inputs = at(path+'.inputs',patch.inputs,()=>fields(patch.inputs,true));
    if (patch.delivery !== undefined) node.delivery = choice(patch.delivery, ['single','stream'], '输出方式');
    if (patch.permission !== undefined) node.permission = at(path+'.permission',patch.permission,()=>
      choice(patch.permission,['read-only','workspace-write','workspace-write-no-shell'],'节点权限'));
    if (patch.workspace !== undefined) node.workspace = choice(patch.workspace, ['shared','worktree'], '工作区');
    if (patch.sessionPolicy !== undefined) node.sessionPolicy = choice(patch.sessionPolicy, ['fresh','run','persistent'], '会话策略');
    if (patch.shareContext !== undefined) node.shareContext = choice(patch.shareContext, ['none','summary'], '上下文共享');
    if (patch.summaryLimit !== undefined) {
      node.summaryLimit = count(patch.summaryLimit, '摘要长度');
      if (!node.summaryLimit || node.summaryLimit > 24000) throw Error('摘要长度须在 1–24000 字之间');
    }
    if (patch.providerProfile !== undefined) node.providerProfile = patch.providerProfile === '' ? '' : id(patch.providerProfile);
  }
  if(node.type==='pool'){
    if(patch.worker!==undefined)node.worker=id(patch.worker);
    if(patch.source!==undefined&&patch.items!==undefined)throw Error('静态清单和上游数组只能选一项。');
    if(patch.source!==undefined){
      node.source=text(patch.source,'上游数组字段',220);
      delete node.items;
    }
    if(patch.items!==undefined){
      const issue=poolItemsIssue(patch.items);
      if(issue)throw Error(issue);
      node.items=patch.items as NonNullable<typeof node.items>;
      delete node.source;
    }
    if(patch.maxConcurrent!==undefined)node.maxConcurrent=count(patch.maxConcurrent,'池并发');
    if(patch.maxRetries!==undefined)node.maxRetries=count(patch.maxRetries,'单项重试');
  }
  if(node.type==='approval'){
    if(patch.inputs!==undefined)node.inputs=at(path+'.inputs',patch.inputs,()=>fields(patch.inputs,true));
    if(patch.prompt!==undefined)node.prompt=patch.prompt===''?'':text(patch.prompt,'审批说明',3000);
  }
  if (node.type === 'discussion') {
    if (patch.topic !== undefined) node.topic = text(patch.topic, '议题', 24000);
    if (patch.topicSource !== undefined) node.topicSource = text(patch.topicSource, '议题来源', 220);
    if (patch.inputs !== undefined) node.inputs = fields(patch.inputs, true);
    if (patch.participants !== undefined) node.participants = list(patch.participants, '参与者', 6).map(id);
    if (patch.moderator !== undefined) node.moderator = patch.moderator ? id(patch.moderator) : undefined;
    if (patch.maxRounds !== undefined) node.maxRounds = count(patch.maxRounds, '轮数');
    if (patch.keepRecentRounds !== undefined) node.keepRecentRounds = count(patch.keepRecentRounds, '保留完整发言轮数');
    if (patch.endWhen !== undefined) node.endWhen = choice(patch.endWhen, ['consensus','moderator','maxRounds'], '结束条件');
  }
  if (node.type === 'loop' && patch.maxReworks !== undefined) node.maxReworks = count(patch.maxReworks, '返工上限');
  if (node.type === 'join' && patch.joinMode !== undefined) node.joinMode = choice(patch.joinMode, ['all','any'], '汇合条件');
  if (node.type === 'join' && patch.mergeArtifacts !== undefined) node.mergeArtifacts = flag(patch.mergeArtifacts, false);
  if (node.type === 'join' && patch.pairMode !== undefined) node.pairMode = at(path+'.pairMode',patch.pairMode,()=>
    choice(patch.pairMode,['task','arrival'],'汇合配对方式'));
  if(node.type==='end'&&Object.hasOwn(patch,'requiredHumanApproval'))
    node.requiredHumanApproval=patch.requiredHumanApproval==null||patch.requiredHumanApproval===''?undefined:
      at(path+'.requiredHumanApproval',patch.requiredHumanApproval,()=>id(patch.requiredHumanApproval));
  if (node.type === 'end' && patch.finish !== undefined) node.finish = choice(patch.finish, ['all','first'], '交付方式');
  if (node.type === 'end' && Object.hasOwn(patch,'deliver')) node.deliver = at(path+'.deliver',patch.deliver,()=>delivery(patch.deliver));
}

function delivery(value: unknown): string | undefined {
  if (value == null || typeof value === 'string' && !value.trim()) return undefined;
  if (typeof value === 'string') return text(value,'最终交付字段（节点ID.字段名）',165);
  const ref = object(value,'最终交付字段');
  keys(ref,['node','field'],'最终交付字段');
  return id(ref.node)+'.'+fieldName(ref.field);
}

function normalizeDeliveries(flow: Graph, patches: Record<string,unknown>[]) {
  for (const end of flow.nodes) {
    if (end.type !== 'end' || end.deliver === 'auto') continue;
    const upstream = new Set(flow.edges.filter(edge=>edge.to===end.id).map(edge=>edge.from));
    const prior = upstream.size === 1 ? flow.nodes.find(node=>upstream.has(node.id)) : undefined;
    const fields = prior ? schema(prior) : [];
    if (end.deliver === undefined) {
      if (prior && fields.length === 1) end.deliver = prior.id+'.'+fields[0].name;
    } else if (prior && fields.some(field=>field.name===end.deliver)) {
      end.deliver = prior.id+'.'+end.deliver;
    }
    if (end.deliver === undefined || ancestors(flow,end.id).some(node=>
      schema(node).some(field=>node.id+'.'+field.name===end.deliver))) continue;
    const index = patches.findIndex(patch=>patch.id===end.id);
    const path = index < 0 ? '$.change (end '+end.id+'.deliver)' : '$.change.nodes['+index+'].deliver';
    throw new PlanPatchError('交付节点「'+end.name+'」需要选择实际声明的上游字段，格式为 节点ID.字段名。',
      path,index < 0 ? end.deliver : patches[index].deliver ?? end.deliver);
  }
}

function edgeReference(value: unknown) {
  const ref = object(value, '连线');
  return { from: id(ref.from), to: id(ref.to) };
}
function changeEdge(flow: Graph, patch: Record<string, unknown>) {
  const { from, to } = edgeReference(patch);
  keys(patch, ['from','to','when','first','rework','inputMap','bindings','fieldMap'], '连线');
  let edge = flow.edges.find(item => item.from === from && item.to === to);
  if (!edge) {
    const taken = new Set(flow.edges.map(item => item.id));
    let suffix = 0;
    while (taken.has('plan-edge-'+suffix)) suffix++;
    edge = { id: 'plan-edge-'+suffix, from, to, op: 'always', value: '' };
    flow.edges.push(edge);
  }
  if (patch.when !== undefined) {
    const condition = rule(patch.when);
    edge.phases = { first: condition, rework: { ...condition } };
  }
  if (patch.first !== undefined || patch.rework !== undefined) {
    const copy = ({ op, field, value, expr }: Condition): Condition => op === 'custom' ? { op, expr } : { op, field, value: value ?? '' };
    const forPhase = (phase:'first'|'rework'):Condition => {
      const value = patch[phase];
      if (value === false) return { op:'never',value:'' };
      if (value === undefined || value === true) return copy(phaseRule(edge,phase));
      return rule(value);
    };
    edge.phases = { first:forPhase('first'),rework:forPhase('rework') };
  }
  if (patch.fieldMap !== undefined) {
    if (patch.fieldMap === null) delete edge.fieldMap;
    else {
      const map = object(patch.fieldMap, '气泡映射');
      keys(map, ['outputs','inputs','links','messageFields','reducers'], '气泡映射');
      const links = list(map.links, '字段连接', 16384).map(raw => {
        const link = object(raw, '字段连接');
        keys(link, ['source','target','key'], '字段连接');
        return { source: fieldName(link.source), target: fieldName(link.target), ...(link.key !== undefined ? { key: text(link.key,'排列键',120) } : {}) };
      });
      const fieldMap: FieldMap = {
        outputs: list(map.outputs,'发送字段',128).map(fieldName),
        inputs: list(map.inputs,'接收字段',128).map(fieldName),
        links,
      };
      if (map.messageFields !== undefined) fieldMap.messageFields = list(map.messageFields,'消息字段',128).length ? fields(map.messageFields) : [];
      if (map.reducers !== undefined) fieldMap.reducers = Object.fromEntries(Object.entries(object(map.reducers,'聚合方式'))
        .map(([key, value]) => [fieldName(key), text(value,'聚合方式',32)]));
      edge.fieldMap = fieldMap;
      delete edge.inputMap;
      delete edge.bindings;
    }
  }
  if (edge.fieldMap && (patch.inputMap !== undefined || patch.bindings !== undefined)) throw Error('请在 fieldMap 中修改字段关系');
  if (patch.inputMap !== undefined) edge.inputMap = patch.inputMap === null ? null :
    Object.fromEntries(Object.entries(object(patch.inputMap, '字段映射')).map(([key,value]) => [fieldName(key),fieldName(value)]));
  if (patch.bindings !== undefined) edge.bindings = patch.bindings === null ? null : list(patch.bindings,'消息字段',128).map(raw => {
    const binding = object(raw, '消息字段');
    keys(binding, ['source','target'], '消息字段');
    return { source: fieldName(binding.source), target: fieldName(binding.target) };
  });
}

export function validatePlan(graph: Graph, original: Graph | undefined, env: CompilePlanEnv, connected = true) {
  if (graph.nodes.length > 180 || graph.edges.length > 550 || (graph.channels?.length ?? 0) > 550) throw Error('画布超过可处理的元素数量');
  const issues = validateGraph(graph,{connected});
  if (issues.length) throw Error(issues.slice(0,4).map(issue => issue.message).join('。'));
  const byId = new Map(graph.nodes.map(node => [node.id, node]));
  for (const edge of graph.edges) {
    const from = byId.get(edge.from)!, to = byId.get(edge.to)!;
    if (edge.fieldMap || to.type !== 'agent') continue;
    for (const binding of edge.bindings ?? []) {
      const field = schema(from).find(item => item.name === binding.source);
      if (binding.target !== binding.source && !to.inputs?.some(input => input.name === binding.target && input.type === field?.type))
        throw Error('未声明消息的接收字段 '+binding.target);
    }
  }
  for (const node of graph.nodes) {
    if (node.type !== 'agent') continue;
    const old = original?.nodes.find(item => item.id === node.id);
    const sources = inputSources(graph, node);
    for (const input of node.inputs ?? []) {
      if (sources.get(input.source)?.earlier && !(old?.type === 'agent' && old.inputs?.some(item =>
        item.name === input.name && item.type === input.type && item.source === input.source)))
        throw Error(node.name+' 的 '+input.name+' 需要绑定直接上游或工作流变量');
    }
  }
  assertPlanPermissions(graph, env);
}

export function compilePlan(base: Graph, change: unknown, env: CompilePlanEnv): Graph {
  const patch = object(change,'流程变更');
  keys(patch, ['reset','name','goal','dispatch','limit','nodes','edges','removeNodes','removeEdges','channels','removeChannels'],'流程');
  const reset = flag(patch.reset, false);
  const next: Graph = reset ? {
    uid: base.uid, nodes: [], edges: [], channels: [], material: '', name: '新协作流程',
    goal: '完成流程并交付结果。', limit: 60, dispatch: 'pipeline', template: 'cli-chat',
  } : JSON.parse(JSON.stringify(base)) as Graph;
  if (patch.name !== undefined) next.name = text(patch.name,'工作流名称',100);
  if (patch.goal !== undefined) next.goal = text(patch.goal,'工作流目标',24000);
  if (patch.dispatch !== undefined) next.dispatch = choice(patch.dispatch,['pipeline','serial'],'执行方式');
  if (patch.limit !== undefined) next.limit = count(patch.limit,'总步数上限');
  const removedNodes = new Set(list(patch.removeNodes ?? [],'移除节点',180).map(id));
  for (const nodeId of removedNodes) if (!next.nodes.some(node => node.id === nodeId)) throw Error('要移除的节点不存在 '+nodeId);
  next.nodes = next.nodes.filter(node => !removedNodes.has(node.id));
  next.edges = next.edges.filter(edge => !removedNodes.has(edge.from) && !removedNodes.has(edge.to));
  next.channels = (next.channels ?? []).filter(channel => !removedNodes.has(channel.from) && !removedNodes.has(channel.to));
  for (const ref of list(patch.removeEdges ?? [],'移除连线',550)) {
    const { from, to } = edgeReference(ref);
    if (!base.edges.some(edge => edge.from === from && edge.to === to)) throw Error('要移除的连线不存在');
    next.edges = next.edges.filter(edge => edge.from !== from || edge.to !== to);
  }
  const nodes = list(patch.nodes ?? [],'步骤',180).map(node => object(node,'步骤'));
  const edges = list(patch.edges ?? [],'连线',550).map(edge => object(edge,'连线'));
  if (new Set(nodes.map(node => node.id)).size !== nodes.length ||
      new Set(edges.map(edge => { const { from, to } = edgeReference(edge); return from+'>'+to; })).size !== edges.length)
    throw Error('一次修改中出现重复节点或连线');
  nodes.forEach((node,index)=>{
    const path = '$.change.nodes['+index+']';
    at(path,node,()=>changeNode(next,node,env,path));
  });
  if (reset) {
    const positions = new Map(base.nodes.map(node => [node.id,node]));
    for (const node of next.nodes) {
      const previous = positions.get(node.id);
      if (previous?.type !== node.type) continue;
      if (previous.x !== undefined) node.x = previous.x;
      if (previous.y !== undefined) node.y = previous.y;
    }
  }
  edges.forEach((edge,index)=>at('$.change.edges['+index+']',edge,()=>changeEdge(next,edge)));
  const removedChannels = new Set(list(patch.removeChannels ?? [],'移除通道',550).map(id));
  next.channels = next.channels.filter(channel => !removedChannels.has(channel.id));
  const changedChannels = new Set<string>();
  for (const raw of list(patch.channels ?? [],'通道',550)) {
    const patch = object(raw,'通道'), channelId = id(patch.id);
    keys(patch, ['id','from','to','kinds','maxCalls'],'通道');
    if (changedChannels.has(channelId)) throw Error('一次修改中出现重复通道');
    changedChannels.add(channelId);
    const old = next.channels.find(channel => channel.id === channelId), values = { ...old, ...patch };
    const channel: Channel = {
      id: channelId, from: id(values.from), to: id(values.to),
      kinds: list(values.kinds,'通道类型',3).map(kind => choice(kind,['delegate','message','ask'],'通道类型')),
      maxCalls: count(values.maxCalls,'通道调用上限'),
    };
    if (old) Object.assign(old,channel);
    else next.channels.push(channel);
  }
  const effective = worktreeDefaults(next,env.gitWorkspace);
  normalizeDeliveries(effective,nodes);
  at('$.change',change,()=>validatePlan(effective,reset ? undefined : base,env));
  return effective;
}

type Changes = { added: string[]; removed: string[]; changed: string[]; orderChanged: boolean };
export type GraphDiff = { nodes: Changes; edges: Changes; channels: Changes; settings: string[] };

export function samePlanValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b))
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item,index) => samePlanValue(item,b[index]));
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const left = a as Record<string,unknown>, right = b as Record<string,unknown>;
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].every(key =>
    samePlanValue(Object.hasOwn(left,key) ? left[key] : undefined, Object.hasOwn(right,key) ? right[key] : undefined));
}

function diffById<T extends { id: string }>(base: T[], draft: T[]): Changes {
  const old = new Map(base.map(item => [item.id,item])), next = new Map(draft.map(item => [item.id,item]));
  return {
    added: draft.filter(item => !old.has(item.id)).map(item => item.id),
    removed: base.filter(item => !next.has(item.id)).map(item => item.id),
    changed: draft.filter(item => old.has(item.id) && !samePlanValue(item,old.get(item.id))).map(item => item.id),
    orderChanged: !samePlanValue(base.filter(item => next.has(item.id)).map(item => item.id),
      draft.filter(item => old.has(item.id)).map(item => item.id)),
  };
}

export function diffGraphs(base: Graph, draft: Graph): GraphDiff {
  const { nodes, edges, channels, ...settings } = base;
  const { nodes: nextNodes, edges: nextEdges, channels: nextChannels, ...nextSettings } = draft;
  const settingsKeys = new Set([...Object.keys(settings), ...Object.keys(nextSettings)] as (keyof typeof settings)[]);
  return {
    nodes: diffById(nodes,nextNodes), edges: diffById(edges,nextEdges), channels: diffById(channels ?? [],nextChannels ?? []),
    settings: [...settingsKeys].filter(key => !samePlanValue(settings[key],nextSettings[key])),
  };
}
