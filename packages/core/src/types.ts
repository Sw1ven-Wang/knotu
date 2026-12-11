export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Data = Record<string, Json>;
export type FieldType = 'string' | 'number' | 'boolean' | 'object' | 'array' | 'artifact';
export type Field = { name: string; type: FieldType; note?: string; publish?: string; artifactKind?: 'file'|'git-commit' };
export type Input = Field & { source: string; first: boolean; rework: boolean };
import type { Cli } from './cli-catalog.js';
export type { Cli } from './cli-catalog.js';
export type NodeBase = { id: string; name: string; x?: number; y?: number; prompt?: string };
export type Permission = 'read-only' | 'workspace-write' | 'workspace-write-no-shell' | 'full';
export type TeamPolicy = {
  allowedClis: Cli[]; maxConcurrent:number; maxAgents:number;
  permissionCeiling?:'read-only'|'workspace-write'; defaultWorkspace?:'shared'|'worktree';
  budget:{maxDispatches:number;maxWallTimeSeconds:number};
};
export type AgentNode = NodeBase & {
  type: 'agent'; cli: Cli; permission?: Permission; reviewTests?: boolean; allowAskUser?: boolean; prompt: string; fields?: Field[]; inputs?: Input[];
  delivery?: 'single' | 'stream'; providerProfile?: string; model?: string;
  sessionPolicy?: 'fresh' | 'run' | 'persistent'; shareContext?: 'none' | 'summary'; summaryLimit?: number;
  resumeFailure?: 'fail' | 'fresh';
  workspace?: 'shared' | 'worktree';
  timeoutSeconds?: number; idleTimeoutSeconds?: number;
  team?:TeamPolicy;
};
export type ControlNode = NodeBase & (
  { type: 'start' | 'branch' } |
  { type: 'join'; joinMode?: 'all' | 'any'; pairMode?: 'task' | 'arrival'; mergeArtifacts?:boolean } |
  { type: 'loop'; maxReworks?: number } |
  { type: 'end'; deliver?: string; finish?: 'all' | 'first'; requiredHumanApproval?: string }
);
export type DiscussionNode = NodeBase & {
  type: 'discussion'; participants: string[]; moderator?: string; topic?: string; topicSource?: string; inputs?: Input[];
  maxRounds: number; endWhen: 'consensus' | 'moderator' | 'maxRounds'; keepRecentRounds?: number;
};
export type ApprovalNode = NodeBase & {type:'approval'; inputs?:Input[]};
export type PoolNode = NodeBase & {type:'pool';worker:string;items?:Data[];source?:string;maxConcurrent:number;maxRetries:number};
export type Node = AgentNode | ControlNode | DiscussionNode | ApprovalNode | PoolNode;
export type Channel = { id: string; from: string; to: string; kinds: ('delegate' | 'message' | 'ask')[]; maxCalls: number };
export type Phase = 'first' | 'rework';
export type Condition = {
  op: 'always' | 'never' | 'equals' | 'gte' | 'lt' | 'contains' | 'round' | 'custom';
  value?: string; field?: string; expr?: string;
};
export type Binding = { source: string; target: string };
export type FieldLink = Binding & { key?: string };
export type FieldMap = {
  outputs: string[]; inputs: string[]; links: FieldLink[]; messageFields?: Field[];
  reducers?: Record<string, string>;
};
export type Edge = Condition & {
  id: string; from: string; to: string; phases?: Record<Phase, Condition>;
  bindings?: Binding[] | null; inputMap?: Record<string, string> | null; fieldMap?: FieldMap | null;
};
export type Graph = {
  uid?: string; name: string; goal: string; material?: string; template?: string;
  limit?: number; dispatch?: 'serial' | 'pipeline'; nodes: Node[]; edges: Edge[]; channels?: Channel[];
};
export type Message = { from?: string; fromName?: string; to?: string; edge?: string; fields: Data };
export type Token = {
  uid: string; id: string; taskId: string; round: number; state: Data;
  version: Record<string, number>; message: Message; parts?: Message[];
  contextSummary?: string; loopCounts?: Record<string, number>; score?: number; sequence?: number; cursor?: string;
};
export type RunState = {
  goal: string; material: string; queue: Token[]; running: string[];
  waiting: Record<string, Record<string, Token[]>>; outputs: string[];
  count: number; revision: number; nextId: number; goalReached: boolean;
  failure?: string; failedNode?: string;
};
export type AgentRequest = { round: number; inputs: Data; sequence?: number; cursor?: string; contextSummary?: string };
export type RunLog = { title: string; output: string; nodeId?: string; round?: number;
  routes?: { id: string; taken: boolean; condition: string }[] };
export type Issue = { code: string; message: string; nodeId?: string; edgeId?: string };

export type KnotuEvent =
  | { kind: 'session'; cliSessionId: string }
  | { kind: 'message' | 'reasoning' | 'error' | 'stdout' | 'stderr' | 'truncated'; text: string }
  | { kind: 'tool_call'; name: string; id?: string; input: Json }
  | { kind: 'tool_result'; id: string; output: Json }
  | { kind: 'command'; command: string; output?: string; exitCode?: number }
  | { kind: 'file_change'; changes: Json }
  | { kind: 'usage'; input?: number; output?: number; cached?: number; uncached?:number; cacheWrite?:number; thinking?:number;
      cumulative?:boolean; model?:string }
  | { kind: 'turn_end'; ok: boolean }
  | { kind: 'raw'; value: Json }
  | { kind: 'result'; output: Data };
