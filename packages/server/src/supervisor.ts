import { adapters } from './adapters/index.js';
import { randomUUID } from 'node:crypto';
import { samePlanValue } from '@weave/core';
import type { AgentNode, Cli, Graph, TeamPolicy, WeaveEvent } from '@weave/core';
import { providerForCli } from './providers.js';
import { HttpError } from './store.js';
import type { DispatchRow, Store } from './store.js';
import type { Tool } from './agent-tools.js';
import { memberIsolationCommand, memberIsolationIssue, memberSlots, probeBwrap } from './member-isolation.js';
import { conveneTool } from './team-meetings.js';

type Args = Record<string,unknown>;
type Reply = Record<string,string>;
type Activation = {id:string;run_id:string;owner_node:string;owner_activation:string;policy_json:string};
type Member = {run_id:string;member_id:string;owner_node:string;owner_activation:string;team_id:string;node_json:string;
  status:'available'|'retiring'|'dismissed';request_key:string;request_json:string;delegation_id:string};
type Ledger={run_id:string;owner_node:string;max_dispatches:number;max_wall_ms:number;elapsed_ms:number;active_count:number;active_since:number|null};
export type TeamAttempt = { id:number; final:boolean; teamId:string; remainingMs:number; epoch:number };
export type AttemptCycle = { attempt?:TeamAttempt };
export class TeamBudgetPauseError extends Error {
  constructor(readonly kind:'wall_time'|'dispatches'){super(kind==='wall_time'?wallError:budgetError);}
}
const monotonicNow=()=>Math.floor(performance.timeOrigin+performance.now());
const elapsed=(ledger:Ledger,now=monotonicNow())=>ledger.elapsed_ms+
  (ledger.active_count>0&&ledger.active_since!==null?Math.max(0,now-ledger.active_since):0);

export const supervisorTools:Tool[] = [
  { name:'weave_spawn',description:'招募成员并立刻排队首个委托。默认只读，可根据团队策略请求工作区可写。重发同一 requestKey 不会重新执行。',
    inputSchema:{type:'object',properties:{requestKey:{type:'string'},name:{type:'string'},cli:{type:'string'},prompt:{type:'string'},
      task:{type:'string'},inputs:{type:'object'},permission:{type:'string',enum:['read-only','workspace-write']},workspace:{type:'string',enum:['shared','worktree']}},
    required:['requestKey','name','cli','prompt','task']} },
  { name:'weave_dismiss',description:'解散当前团队中的空闲成员。',inputSchema:{type:'object',
    properties:{memberId:{type:'string'}},required:['memberId']} },
  conveneTool,
];

export const mergeArtifactsTool:Tool={
  name:'weave_merge_artifacts',description:'合并本次运行的 2–8 个 Git 产物。冲突时返回文件列表，可将原始产物委托给可写成员解决。',
  inputSchema:{type:'object',properties:{artifacts:{type:'array',minItems:2,maxItems:8,items:{type:'object'}}},required:['artifacts']},
};
const budgetError='主管团队派发预算已用完。';
const wallError='主管团队活跃时长已用完。';
const text = (value:unknown,max:number):value is string =>
  typeof value==='string'&&!!value.trim()&&value.length<=max;
const inputsWithin = (value:unknown) => !!value&&typeof value==='object'&&!Array.isArray(value)&&
  Buffer.byteLength(JSON.stringify(value))<=64*1024;

export function memberResultIssue(value:unknown,writable:boolean):string {
  if (!value||typeof value!=='object'||Array.isArray(value)) return '成员结果需要 JSON 对象。';
  const result=value as Args;
  if (!Object.keys(result).every(key=>key==='summary'||key==='data'||writable&&key==='artifact')||!text(result.summary,6000)||
      (result.data!==undefined&&!inputsWithin(result.data))) return '成员只可提交最多 6000 字的 summary 和可选的 64 KiB data 对象。';
  if (writable&&result.artifact!==undefined&&result.artifact!==null) return '请将 artifact 留空，Git 产物由服务端从本回合的工作区生成。';
  return '';
}

export function savedMember(store:Store,runId:string,nodeId:string):AgentNode|undefined{
  const row=store.db.prepare('SELECT node_json FROM run_members WHERE run_id=? AND member_id=?').get(runId,nodeId);
  return row&&JSON.parse(String(row.node_json)) as AgentNode;
}

export class Supervisor {
  private readonly leaseEpoch=new Map<string,number>();
  constructor(private readonly store:Store, private readonly usable:(cli:Cli)=>boolean,
    private readonly assertPermission:(node:AgentNode)=>void) {}

  private activation(id:string) {
    return this.store.db.prepare('SELECT * FROM team_activations WHERE id=?').get(id) as Activation;
  }

  bind(runId:string,node:AgentNode,tokenId:string) {
    if (!node.team) return null;
    const previous=this.store.db.prepare('SELECT id FROM team_activations WHERE run_id=? AND owner_node=? AND owner_activation=?')
      .get(runId,node.id,tokenId);
    if (previous) return String(previous.id);
    const id=randomUUID();
    this.store.db.prepare('INSERT OR IGNORE INTO team_ledgers(run_id,owner_node,max_dispatches,max_wall_ms) VALUES (?,?,?,?)')
      .run(runId,node.id,node.team.budget.maxDispatches,node.team.budget.maxWallTimeSeconds*1000);
    this.store.db.prepare('INSERT INTO team_activations VALUES (?,?,?,?,?,?)')
      .run(id,runId,node.id,tokenId,0,JSON.stringify(node.team));
    return id;
  }

  isOwner(dispatch:DispatchRow) {
    if (!dispatch.team_id||dispatch.turn_kind!=='workflow') return false;
    const owner=this.activation(dispatch.team_id);
    return owner.run_id===dispatch.run_id&&owner.owner_node===dispatch.node_key&&owner.owner_activation===dispatch.token_id;
  }

  member(runId:string,nodeId:string) {
    return this.store.db.prepare('SELECT * FROM run_members WHERE run_id=? AND member_id=?').get(runId,nodeId) as Member|undefined;
  }

  resolveMember(runId:string,nodeId:string,teamId?:string|null) {
    const member=this.member(runId,nodeId);
    if (member?.status==='available'&&teamId===member.team_id) return JSON.parse(member.node_json) as AgentNode;
  }

  roster(dispatch:DispatchRow) {
    if (!this.isOwner(dispatch)) return [];
    return (this.store.db.prepare('SELECT * FROM run_members WHERE team_id=? ORDER BY rowid').all(dispatch.team_id!) as Member[])
      .map(member=>{
        const node=JSON.parse(member.node_json) as AgentNode;
        return {memberId:member.member_id,name:node.name,cli:node.cli,status:member.status};
      });
  }

  requiresIsolation(teamId:string|null|undefined){
    return Boolean(teamId&&this.policy(this.activation(teamId)).permissionCeiling==='workspace-write');
  }

  private policy(team:Activation):TeamPolicy { return JSON.parse(team.policy_json) as TeamPolicy; }

  private budget(teamId:string) {
    return this.ownerBudget(this.activation(teamId));
  }

  private ownerBudget({run_id,owner_node}:Pick<Activation,'run_id'|'owner_node'>) {
    const counts=this.store.db.prepare(`WITH teams AS (
      SELECT id FROM team_activations WHERE run_id=? AND owner_node=?
    ) SELECT (SELECT count(*) FROM team_attempts WHERE team_id IN teams) AS spent,
      (SELECT count(*) FROM delegations WHERE team_id IN teams AND team_reserved=1) +
      (SELECT count(*) FROM mailbox WHERE team_id IN teams AND team_reserved=1) AS reserved`).get(run_id,owner_node)!;
    return {spent:Number(counts.spent),reserved:Number(counts.reserved)};
  }

  private ledger(team:Pick<Activation,'run_id'|'owner_node'>){
    return this.store.db.prepare('SELECT * FROM team_ledgers WHERE run_id=? AND owner_node=?')
      .get(team.run_id,team.owner_node) as Ledger;
  }

  reserveIssue(teamId:string) {
    const ledger=this.ledger(this.activation(teamId)), {spent,reserved}=this.budget(teamId);
    if(elapsed(ledger)>=ledger.max_wall_ms)return wallError;
    return spent+reserved>=ledger.max_dispatches-1?budgetError:'';
  }

  expired(teamId?:string|null) {
    if(!teamId)return false;
    const ledger=this.ledger(this.activation(teamId));
    return elapsed(ledger)>=ledger.max_wall_ms;
  }

  room(teamId?:string|null) {
    if (!teamId) return true;
    const active=Number(this.store.db.prepare(`SELECT count(*) AS n FROM dispatches d
      JOIN team_activations a ON d.team_id=a.id JOIN team_activations owner ON a.run_id=owner.run_id AND a.owner_node=owner.owner_node
      WHERE owner.id=? AND d.turn_kind IN ('delegate','message','discussion') AND (d.status='running' OR d.process_clean=0)`).get(teamId)!.n);
    return active<this.policy(this.activation(teamId)).maxConcurrent;
  }

  beginAttempt(dispatch:DispatchRow,cycle:AttemptCycle):TeamAttempt|undefined {
    if(!dispatch.team_id)return;
    const teamId=dispatch.team_id;
    return this.store.transaction(()=>{
      const team=this.activation(teamId),ledger=this.ledger(team),now=monotonicNow();
      const used=elapsed(ledger,now),remainingMs=ledger.max_wall_ms-used;
      if(remainingMs<=0)throw new TeamBudgetPauseError('wall_time');
      let attempt=cycle.attempt;
      if(!attempt){
        if(dispatch.turn_kind==='delegate')
          this.store.db.prepare('UPDATE delegations SET team_reserved=0 WHERE child_dispatch_id=?').run(dispatch.id);
        else if(dispatch.team_mail_id)
          this.store.db.prepare('UPDATE mailbox SET team_reserved=0 WHERE id=?').run(dispatch.team_mail_id);
        const max=ledger.max_dispatches, owner=this.isOwner(dispatch);
        let {spent,reserved}=this.budget(teamId);
        if(owner&&spent+reserved>=max-1&&reserved>0){
          this.store.db.prepare("UPDATE mailbox SET team_reserved=0 WHERE team_id=? AND status='queued'").run(teamId);
          reserved=this.budget(teamId).reserved;
        }
        const final=spent+reserved>=max-1;
        if(spent>=max||final&&(!owner||reserved>0))throw new TeamBudgetPauseError('dispatches');
        const result=this.store.db.prepare('INSERT INTO team_attempts(team_id,dispatch_id,final,at) VALUES (?,?,?,?)')
          .run(teamId,dispatch.id,Number(final),this.store.timestamp());
        attempt={id:Number(result.lastInsertRowid),final,teamId,remainingMs,epoch:0};
      }
      this.store.db.prepare('UPDATE team_ledgers SET elapsed_ms=?,active_count=active_count+1,active_since=? WHERE run_id=? AND owner_node=?')
        .run(used,now,team.run_id,team.owner_node);
      cycle.attempt=attempt;
      return {...attempt,remainingMs,epoch:this.leaseEpoch.get(team.run_id)??0};
    });
  }

  endAttemptLease(attempt:TeamAttempt){
    const ledger=this.ledger(this.activation(attempt.teamId)),now=monotonicNow();
    if(!ledger.active_count||attempt.epoch!==(this.leaseEpoch.get(ledger.run_id)??0))return;
    this.store.db.prepare('UPDATE team_ledgers SET elapsed_ms=?,active_count=active_count-1,active_since=? WHERE run_id=? AND owner_node=?')
      .run(Math.min(ledger.max_wall_ms,elapsed(ledger,now)),ledger.active_count>1?now:null,ledger.run_id,ledger.owner_node);
  }

  suspend(runId:string){
    this.leaseEpoch.set(runId,(this.leaseEpoch.get(runId)??0)+1);
    const rows=this.store.db.prepare('SELECT * FROM team_ledgers WHERE run_id=? AND active_count>0').all(runId) as Ledger[];
    const now=monotonicNow();
    for(const ledger of rows)this.store.db.prepare('UPDATE team_ledgers SET elapsed_ms=?,active_count=0,active_since=NULL WHERE run_id=? AND owner_node=?')
      .run(Math.min(ledger.max_wall_ms,elapsed(ledger,now)),runId,ledger.owner_node);
  }

  extendBudget(runId:string,value:unknown){
    if(!value||typeof value!=='object'||Array.isArray(value))throw new HttpError(400,'团队预算扩容需要对象。');
    const {ownerNode,addWallTimeSeconds=0,addDispatches=0}=value as Args;
    const increment=(n:unknown,max:number):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0&&n<=max;
    if(Object.keys(value).some(key=>!['ownerNode','addWallTimeSeconds','addDispatches'].includes(key))||
      ownerNode!==undefined&&typeof ownerNode!=='string'||!increment(addWallTimeSeconds,14400)||
      !increment(addDispatches,80)||!addWallTimeSeconds&&!addDispatches)throw new HttpError(400,'团队预算扩容量无效。');
    const choices=(this.store.db.prepare('SELECT * FROM team_ledgers WHERE run_id=?').all(runId) as Ledger[])
      .filter(row=>ownerNode===undefined||row.owner_node===ownerNode);
    if(choices.length!==1)throw new HttpError(422,'请选择本次运行中要追加预算的主管。');
    const ledger=choices[0];
    const before={wallTimeSeconds:ledger.max_wall_ms/1000,dispatches:ledger.max_dispatches};
    const after={wallTimeSeconds:before.wallTimeSeconds+addWallTimeSeconds,dispatches:before.dispatches+addDispatches};
    this.store.db.prepare('UPDATE team_ledgers SET max_wall_ms=?,max_dispatches=? WHERE run_id=? AND owner_node=?')
      .run(after.wallTimeSeconds*1000,after.dispatches,runId,ledger.owner_node);
    this.store.log(runId,[{title:'追加团队预算',nodeId:ledger.owner_node,output:JSON.stringify({ownerNode:ledger.owner_node,before,after})}]);
  }

  usage(attempt:TeamAttempt,event:Extract<WeaveEvent,{kind:'usage'}>) {
    const units=(value?:number)=>Number.isSafeInteger(value)&&value!>=0?value!:null;
    this.store.db.prepare(`UPDATE team_attempts SET input_tokens=coalesce(coalesce(input_tokens,0)+?,input_tokens),
      output_tokens=coalesce(coalesce(output_tokens,0)+?,output_tokens),
      cached_tokens=coalesce(coalesce(cached_tokens,0)+?,cached_tokens) WHERE id=?`).run(units(event.input),units(event.output),units(event.cached),attempt.id);
  }

  spawn(graph:Graph,dispatch:DispatchRow,owner:AgentNode,args:Args,enqueue:(memberId:string)=>Reply):Reply {
    if (!this.isOwner(dispatch)) return {error:'只有主管的工作流回合可以招募成员。'};
    if (!Object.keys(args).every(key=>['requestKey','name','cli','prompt','task','inputs','permission','workspace'].includes(key)))
      return {error:'招募包含未知参数。成员会话固定为本次运行。'};
    const { requestKey,name,cli,prompt,task,inputs={} }=args;
    if (!text(requestKey,100)||!text(name,60)||!text(prompt,12000)||!text(task,16000)||!inputsWithin(inputs))
      return {error:'招募需要 requestKey、名称、角色说明和首个任务。输入对象上限为 64 KiB，角色说明和任务上限为 12000/16000 字。'};
    const teamId=dispatch.team_id!;
    const policy=this.policy(this.activation(teamId));
    const permission=args.permission??'read-only';
    if(permission==='workspace-write'&&args.workspace==='shared')return {error:'可写成员必须使用独立 worktree，禁止共享写入。'};
    const workspace=args.workspace??(permission==='workspace-write'?'worktree':policy.defaultWorkspace??'shared');
    if ((permission!=='read-only'&&permission!=='workspace-write')||
        (permission==='workspace-write'&&policy.permissionCeiling!=='workspace-write')||
        (workspace!=='shared'&&workspace!=='worktree'))
      return {error:policy.permissionCeiling==='workspace-write'?'团队仅支持只读或工作区可写权限，以及共享或独立工作区。':'当前团队成员仅支持只读权限。'};
    const candidate={name:name.trim(),cli,prompt,task,inputs,permission,workspace};
    try {
      return this.store.transaction(():Reply=>{
        const existing=this.store.db.prepare('SELECT * FROM run_members WHERE team_id=? AND request_key=?').get(teamId,requestKey) as Member|undefined;
        if (existing) {
          if(samePlanValue(JSON.parse(existing.request_json),candidate))return {memberId:existing.member_id,delegationId:existing.delegation_id};
          return {error:'此 requestKey 已绑定不同的招募参数。'};
        }
        if (!policy.allowedClis.includes(cli as Cli)||!this.usable(cli as Cli)) return {error:'所选 CLI 未获团队允许、已停用或未安装。'};
        if (permission==='workspace-write'||workspace==='worktree'){
          if(!this.store.run(dispatch.run_id).base_sha)return {error:'独立工作区或可写成员需要本次运行有 Git 基线。'};
          if(permission==='workspace-write'&&!memberIsolationCommand())return {error:memberIsolationIssue};
          const nestedIssue=adapters[cli as Cli].nestedWriteIssue;
          if(permission==='workspace-write'&&nestedIssue&&!probeBwrap()?.nested)return {error:nestedIssue.member};
        }
        const count=this.store.db.prepare(`SELECT count(*) AS total,
          coalesce(sum(team_id=?),0) AS owned FROM run_members WHERE run_id=?`).get(teamId,dispatch.run_id)!;
        if (Number(count.owned)>=policy.maxAgents) return {error:'已达到本轮累计招募上限。'};
        if(Number(count.total)>=memberSlots)return {error:'已达到本次运行的累计招募上限。'};
        const issue=this.reserveIssue(teamId);
        if (issue) return {error:issue};
        let memberId:string;
        do { memberId='member-'+randomUUID(); }
        while (graph.nodes.some(node=>node.id===memberId)||this.member(dispatch.run_id,memberId));
        const node:AgentNode={id:memberId,type:'agent',name:name.trim(),cli:cli as Cli,prompt,permission,
          workspace,sessionPolicy:'run',resumeFailure:'fresh',fields:[{name:'summary',type:'string'},
            ...(permission==='workspace-write'?[{name:'artifact',type:'artifact' as const}]:[])],
          ...(providerForCli(cli as Cli)===providerForCli(owner.cli)&&owner.providerProfile?{providerProfile:owner.providerProfile}:{})};
        this.assertPermission(node);
        this.store.db.prepare(`INSERT INTO run_members VALUES (?,?,?,?,?,?,'available',?,?,?,'')`)
          .run(dispatch.run_id,memberId,owner.id,dispatch.token_id,teamId,JSON.stringify(node),requestKey,JSON.stringify(candidate),dispatch.id);
        const queued=enqueue(memberId);
        if (queued.error) throw Error(queued.error);
        this.store.db.prepare('UPDATE run_members SET delegation_id=? WHERE run_id=? AND member_id=?')
          .run(queued.delegation_id,dispatch.run_id,memberId);
        return {memberId,delegationId:queued.delegation_id};
      });
    } catch (error) { return {error:(error as Error).message}; }
  }

  dismiss(dispatch:DispatchRow,args:Args):Reply {
    if (!this.isOwner(dispatch)||Object.keys(args).length!==1||typeof args.memberId!=='string'||
        !this.resolveMember(dispatch.run_id,args.memberId,dispatch.team_id)) return {error:'目标不是本次主管激活的可用成员。'};
    const target=args.memberId;
    if(this.store.db.prepare(`SELECT 1 FROM team_meetings m, json_each(m.args_json,'$.members') member
      WHERE m.team_id=? AND m.status IN ('queued','running') AND member.value=?`).get(dispatch.team_id!,target))
      return {error:'成员正在参与讨论。'};
    if (this.store.db.prepare(`SELECT 1 FROM delegations WHERE run_id=? AND to_node=? AND status IN ('queued','running','interrupted')
      UNION SELECT 1 FROM mailbox WHERE run_id=? AND to_node=? AND status='queued'
      UNION SELECT 1 FROM dispatches WHERE run_id=? AND node_key=? AND (status='running' OR process_clean=0)`)
      .get(dispatch.run_id,target,dispatch.run_id,target,dispatch.run_id,target)) return {error:'成员有在途任务。'};
    this.store.db.prepare("UPDATE run_members SET status='dismissed' WHERE run_id=? AND member_id=?").run(dispatch.run_id,target);
    return {memberId:target};
  }

  rebind(dispatch:DispatchRow) {
    if (!this.isOwner(dispatch)) return;
    this.store.db.prepare(`UPDATE delegations SET parent_dispatch_id=? WHERE team_id=? AND delivered=0`).run(dispatch.id,dispatch.team_id!);
    this.store.db.prepare("UPDATE delegations SET status='queued',team_reserved=0,child_dispatch_id=NULL WHERE team_id=? AND status='interrupted'")
      .run(dispatch.team_id!);
    return !!this.store.db.prepare("SELECT 1 FROM delegations WHERE parent_dispatch_id=? AND status='queued'").get(dispatch.id);
  }

  view(runId:string) {
    return (this.store.db.prepare('SELECT * FROM team_ledgers WHERE run_id=? ORDER BY rowid').all(runId) as Ledger[]).map(ledger=>{
      const counts=this.store.db.prepare(`SELECT count(*) AS dispatches,count(CASE WHEN t.input_tokens IS NOT NULL OR t.output_tokens IS NOT NULL THEN 1 END) AS usageReports,
        sum(input_tokens) AS inputTokens,sum(output_tokens) AS outputTokens
        FROM team_attempts t JOIN team_activations a ON a.id=t.team_id WHERE a.run_id=? AND a.owner_node=?`).get(runId,ledger.owner_node)!;
      const activeElapsedMs=Math.min(ledger.max_wall_ms,elapsed(ledger)), remainingMs=ledger.max_wall_ms-activeElapsedMs;
      const {spent,reserved}=this.ownerBudget(ledger);
      return {...counts,reserved,ownerNode:ledger.owner_node,deadline:null,maxDispatches:ledger.max_dispatches,maxWallTimeSeconds:ledger.max_wall_ms/1000,
        activeElapsedMs,remainingMs,activeElapsedSeconds:activeElapsedMs/1000,remainingSeconds:remainingMs/1000,
        exhausted:remainingMs===0?'wall_time':spent+reserved>=ledger.max_dispatches-1?'dispatches':null};
    });
  }

  members(runId:string){
    return (this.store.db.prepare('SELECT * FROM run_members WHERE run_id=? ORDER BY rowid').all(runId) as Member[]).map(member=>{
      const node=JSON.parse(member.node_json) as AgentNode;
      return {id:node.id,name:node.name,cli:node.cli,permission:node.permission,workspace:node.workspace,
        ownerId:member.owner_node,status:member.status};
    });
  }
}
