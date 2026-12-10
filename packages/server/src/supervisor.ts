import { randomUUID } from 'node:crypto';
import { samePlanValue } from '@weave/core';
import type { AgentNode, Cli, Graph, TeamPolicy, WeaveEvent } from '@weave/core';
import { providerForCli } from './providers.js';
import type { DispatchRow, Store } from './store.js';
import type { Tool } from './agent-tools.js';
import { memberIsolationCommand, memberIsolationIssue, memberSlots } from './member-isolation.js';
import { conveneTool } from './team-meetings.js';

type Args = Record<string,unknown>;
type Reply = Record<string,string>;
type Activation = {id:string;run_id:string;owner_node:string;owner_activation:string;deadline:number;policy_json:string};
type Member = {run_id:string;member_id:string;owner_node:string;owner_activation:string;team_id:string;node_json:string;
  status:'available'|'retiring'|'dismissed';request_key:string;request_json:string;delegation_id:string};
export type TeamAttempt = { id:number; final:boolean; deadline:number };

export const supervisorTools:Tool[] = [
  { name:'weave_spawn',description:'招募成员并立刻排队首个委托。默认只读，可根据团队策略请求工作区可写。重发同一 requestKey 不会重新执行。',
    inputSchema:{type:'object',properties:{requestKey:{type:'string'},name:{type:'string'},cli:{type:'string'},prompt:{type:'string'},
      task:{type:'string'},inputs:{type:'object'},permission:{type:'string',enum:['read-only','workspace-write']},workspace:{type:'string',enum:['shared','worktree']}},
    required:['requestKey','name','cli','prompt','task']} },
  { name:'weave_dismiss',description:'解散当前团队中的空闲成员。',inputSchema:{type:'object',
    properties:{memberId:{type:'string'}},required:['memberId']} },
  conveneTool,
];

const budgetError='主管团队派发预算已用完。';
const deadlineError='主管团队已达到截止时间。';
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
    const bound=this.store.db.prepare('SELECT deadline FROM team_activations WHERE run_id=? AND owner_node=? ORDER BY rowid LIMIT 1')
      .get(runId,node.id);
    this.store.db.prepare('INSERT INTO team_activations VALUES (?,?,?,?,?,?)')
      .run(id,runId,node.id,tokenId,bound?Number(bound.deadline):Date.now()+node.team.budget.maxWallTimeSeconds*1000,JSON.stringify(node.team));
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

  private policy(team:Activation):TeamPolicy { return JSON.parse(team.policy_json) as TeamPolicy; }

  private budget(teamId:string) {
    const counts=this.store.db.prepare(`WITH teams AS (
      SELECT a.id FROM team_activations a JOIN team_activations owner ON a.run_id=owner.run_id AND a.owner_node=owner.owner_node WHERE owner.id=?
    ) SELECT (SELECT count(*) FROM team_attempts WHERE team_id IN teams) AS spent,
      (SELECT count(*) FROM team_attempts WHERE team_id IN teams AND final=1) AS final,
      (SELECT count(*) FROM delegations WHERE team_id IN teams AND team_reserved=1) +
      (SELECT count(*) FROM mailbox WHERE team_id IN teams AND team_reserved=1) AS reserved`).get(teamId)!;
    return {spent:Number(counts.spent),reserved:Number(counts.reserved),final:Boolean(counts.final)};
  }

  reserveIssue(teamId:string) {
    const team=this.activation(teamId), {spent,reserved}=this.budget(teamId);
    if (Date.now()>=team.deadline) return deadlineError;
    return spent+reserved>=this.policy(team).budget.maxDispatches-1?budgetError:'';
  }

  expired(teamId?:string|null) { return Boolean(teamId&&Date.now()>=this.activation(teamId).deadline); }

  room(teamId?:string|null) {
    if (!teamId) return true;
    const active=Number(this.store.db.prepare(`SELECT count(*) AS n FROM dispatches d
      JOIN team_activations a ON d.team_id=a.id JOIN team_activations owner ON a.run_id=owner.run_id AND a.owner_node=owner.owner_node
      WHERE owner.id=? AND d.turn_kind IN ('delegate','message','discussion') AND (d.status='running' OR d.process_clean=0)`).get(teamId)!.n);
    return active<this.policy(this.activation(teamId)).maxConcurrent;
  }

  beginAttempt(dispatch:DispatchRow):TeamAttempt|undefined {
    if (!dispatch.team_id) return;
    const teamId=dispatch.team_id;
    return this.store.transaction(()=>{
      const team=this.activation(teamId);
      if (Date.now()>=team.deadline) throw Error(deadlineError);
      if(dispatch.turn_kind==='delegate')
        this.store.db.prepare('UPDATE delegations SET team_reserved=0 WHERE child_dispatch_id=? AND team_reserved=1').run(dispatch.id);
      else if(dispatch.team_mail_id)
        this.store.db.prepare('UPDATE mailbox SET team_reserved=0 WHERE id=? AND team_reserved=1').run(dispatch.team_mail_id);
      const max=this.policy(team).budget.maxDispatches, owner=this.isOwner(dispatch);
      let {spent,reserved,final:usedFinal}=this.budget(teamId);
      if(owner&&spent+reserved>=max-1&&reserved>0){
        // Mail without a recipient session must not consume the supervisor's return slot.
        this.store.db.prepare("UPDATE mailbox SET team_reserved=0 WHERE team_id=? AND status='queued'").run(teamId);
        reserved=this.budget(teamId).reserved;
      }
      const final=spent+reserved>=max-1;
      if (spent>=max||usedFinal||final&&(!owner||reserved>0)) throw Error(budgetError);
      const result=this.store.db.prepare('INSERT INTO team_attempts(team_id,dispatch_id,final,at) VALUES (?,?,?,?)')
        .run(teamId,dispatch.id,Number(final),this.store.timestamp());
      return {id:Number(result.lastInsertRowid),final,deadline:team.deadline};
    });
  }

  usage(attempt:TeamAttempt,event:Extract<WeaveEvent,{kind:'usage'}>) {
    const units=(value?:number)=>Number.isSafeInteger(value)&&value!>=0?value!:null;
    this.store.db.prepare(`UPDATE team_attempts SET input_tokens=coalesce(?,input_tokens),output_tokens=coalesce(?,output_tokens),
      cached_tokens=coalesce(?,cached_tokens) WHERE id=?`).run(units(event.input),units(event.output),units(event.cached),attempt.id);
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
    const workspace=args.workspace??policy.defaultWorkspace??(permission==='workspace-write'?'worktree':'shared');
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
          if(!memberIsolationCommand())return {error:memberIsolationIssue};
        }
        const count=this.store.db.prepare(`SELECT count(*) AS total,
          coalesce(sum(owner_node=?),0) AS owned FROM run_members WHERE run_id=?`).get(owner.id,dispatch.run_id)!;
        if (Number(count.owned)>=policy.maxAgents||Number(count.total)>=memberSlots) return {error:'已达到本次运行的累计招募上限。'};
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
    const interrupted=this.store.db.prepare("SELECT id FROM delegations WHERE team_id=? AND status='interrupted' ORDER BY rowid").all(dispatch.team_id!);
    for (const {id} of interrupted) {
      const issue=this.reserveIssue(dispatch.team_id!);
      if(issue)this.store.db.prepare("UPDATE delegations SET status='failed',result_json=? WHERE id=?").run(JSON.stringify({error:issue}),id);
      else this.store.db.prepare("UPDATE delegations SET status='queued',team_reserved=1,child_dispatch_id=NULL WHERE id=?").run(id);
    }
    return !!this.store.db.prepare("SELECT 1 FROM delegations WHERE parent_dispatch_id=? AND status='queued'").get(dispatch.id);
  }

  view(runId:string) {
    return this.store.db.prepare(`SELECT a.id,a.owner_node AS ownerNode,a.owner_activation AS activation,a.deadline,
      (SELECT count(*) FROM team_attempts t WHERE t.team_id=a.id) AS dispatches,
      (SELECT count(*) FROM team_attempts t WHERE t.team_id=a.id AND (t.input_tokens IS NOT NULL OR t.output_tokens IS NOT NULL)) AS usageReports,
      (SELECT sum(input_tokens) FROM team_attempts t WHERE t.team_id=a.id) AS inputTokens,
      (SELECT sum(output_tokens) FROM team_attempts t WHERE t.team_id=a.id) AS outputTokens
      FROM team_activations a WHERE run_id=? ORDER BY rowid`).all(runId);
  }

  members(runId:string){
    return (this.store.db.prepare('SELECT * FROM run_members WHERE run_id=? ORDER BY rowid').all(runId) as Member[]).map(member=>{
      const node=JSON.parse(member.node_json) as AgentNode;
      return {id:node.id,name:node.name,cli:node.cli,permission:node.permission,workspace:node.workspace,
        ownerId:member.owner_node,status:member.status};
    });
  }
}
