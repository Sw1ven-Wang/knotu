import { consultationNode } from '../consultation.js';
import type { Delegation, Mail } from '../agent-channels.js';
import { TurnFailure } from '../turn-failure.js';
import { randomUUID } from 'node:crypto';
import { prepare } from '@weave/core';
import type { AgentNode, AgentRequest, Data, Graph, RunState } from '@weave/core';
import type { DispatchRow, RunRow } from '../store.js';
import { TeamBudgetPauseError } from '../supervisor.js';
import type { EngineRuntime } from './runtime.js';

export class Channels {
  constructor(private readonly ctx: Pick<EngineRuntime,
    | 'active' | 'changed' | 'channels' | 'clis' | 'closed' | 'discussionFlow' | 'dispatchEvent'
    | 'humanRequests' | 'lastLaunch' | 'lifecycle' | 'mayWriteShared' | 'meetings' | 'quota' | 'runner' | 'sessions'
    | 'store' | 'supervisors' | 'turn'
  >) {}

  pauseAuxQuota(dispatch:DispatchRow,failure:TurnFailure,keepConsultingParent=false){
    if(this.ctx.closed||this.ctx.store.dispatch(dispatch.id)?.status!=='running')return;
    const row=this.ctx.store.run(dispatch.run_id);
    const safe=this.ctx.store.dispatch(dispatch.id)?.process_clean===1&&
      this.ctx.store.dispatches(row.id).every(item=>item.id===dispatch.id||item.status!=='running');
    if(!safe){
      this.ctx.lifecycle.pause(row.id,failure.message+' 有并行派发或进程尚待清理，请检查后继续。');
      return;
    }
    const reason='额度等待 · '+failure.message+(failure.afterSideEffects?' 本回合已有副作用，请检查后手动继续。':'');
    this.ctx.store.transaction(()=>{
      if(this.ctx.store.dispatch(dispatch.id)?.side_effects)this.ctx.store.requireManualReplay(row.id);
      if(keepConsultingParent)
        this.ctx.store.db.prepare("UPDATE dispatches SET status='waiting',wait_reason='ask' WHERE id=?").run(dispatch.id);
      else this.ctx.store.db.prepare("UPDATE dispatches SET status='failed',ended_at=? WHERE id=?").run(this.ctx.store.timestamp(),dispatch.id);
      if(dispatch.turn_kind==='delegate')
        this.ctx.store.db.prepare("UPDATE delegations SET status='queued' WHERE child_dispatch_id=? AND status='running'").run(dispatch.id);
      this.ctx.sessions.idle(dispatch.session_id);
      this.ctx.store.writeRun(row.id,this.ctx.store.state(row),'paused',reason);
      this.ctx.store.log(row.id,[{title:'额度暂停',nodeId:dispatch.node_key,output:reason}]);
    });
    this.ctx.quota.failure(row.id,failure,true);
    this.ctx.dispatchEvent(dispatch,keepConsultingParent?'waiting':'failed');
    this.ctx.changed(row.id);
  }

  cancelChannels(id:string, preserveMailbox=false, preserveTeam=false, preserveStatic=false){
    if(preserveStatic)this.ctx.store.suspendStaticChannels(id);
    else
    this.ctx.store.db.prepare(`UPDATE delegations SET status='cancelled',team_reserved=0 WHERE run_id=? AND status IN ('queued','running','interrupted')`+
      (preserveTeam?' AND team_id IS NULL':'')).run(id);
    if(preserveTeam)this.ctx.store.db.prepare("UPDATE delegations SET status='interrupted',team_reserved=0 WHERE run_id=? AND team_id IS NOT NULL AND status='running'").run(id);
    if(!preserveMailbox)this.ctx.store.db.prepare("UPDATE mailbox SET status='cancelled',team_reserved=0 WHERE run_id=? AND status='queued'"+
      (preserveTeam?' AND team_id IS NULL':'')).run(id);
    else this.ctx.store.db.prepare("UPDATE mailbox SET team_reserved=0 WHERE run_id=?").run(id);
    if(!preserveTeam)for(const meeting of this.ctx.meetings.view(id)){
      const active=this.ctx.store.db.prepare("SELECT * FROM team_meetings WHERE id=? AND status IN ('queued','running')").get(meeting.id);
      if(active)this.ctx.meetings.save(meeting.id,{...meeting.state,conclusion:'工作流已结束，讨论取消。'},'cancelled');
    }
  }

  private channelNode(graph:Graph,runId:string,nodeId:string,teamId?:string|null) {
    return graph.nodes.find(node=>node.id===nodeId)??this.ctx.supervisors.resolveMember(runId,nodeId,teamId);
  }

  channelWaitReason(dispatch:DispatchRow){
    if(this.ctx.channels.pendingAsk(dispatch.id))return 'ask';
    if(this.ctx.channels.pending(dispatch.id))return 'delegation';
    if(this.ctx.supervisors.isOwner(dispatch)&&this.ctx.meetings.pending(dispatch.team_id))return 'meeting';
  }

  waitingForTeam(dispatch:DispatchRow){
    return Boolean(this.channelWaitReason(dispatch));
  }

  advanceChannels(row:RunRow,graph:Graph,state:RunState):boolean {
    const all=this.ctx.store.dispatches(row.id);
    for(const dispatch of all){
      if(dispatch.status!=='waiting'||dispatch.wait_reason!=='human'||dispatch.process_clean!==1||dispatch.cleanup_error||
        this.ctx.active.has(dispatch.id)||!state.running.includes(dispatch.token_id)||!this.ctx.humanRequests.resumeData(dispatch.id))continue;
      const node=graph.nodes.find(node=>node.id===dispatch.node_key);
      if(node?.type!=='agent'||!this.ctx.mayWriteShared(node))continue;
      if(!this.ctx.clis.enabled.includes(node.cli)){
        this.ctx.lifecycle.pause(row.id,node.name+' 使用的 CLI 已停用（'+node.cli+'）。重新启用后可继续运行。');
        return true;
      }
      const request=this.workflowRequest(graph,state,dispatch);
      this.ctx.store.db.prepare("UPDATE dispatches SET status='running',wait_reason=NULL WHERE id=?").run(dispatch.id);
      this.ctx.dispatchEvent(dispatch,'running');
      this.ctx.changed(row.id);
      this.ctx.turn.launchDispatch(dispatch,node,request,true);
      return true;
    }
    const dispatches=all.filter(dispatch=>
      dispatch.status==='waiting'&&(dispatch.wait_reason==='delegation'||dispatch.wait_reason==='meeting'||dispatch.wait_reason==='ask'||dispatch.wait_reason==='submission'));
    for(const dispatch of dispatches){
      if(dispatch.status==='waiting'&&!this.ctx.active.has(dispatch.id)&&this.ctx.discussionFlow.advanceTeamMeeting(row,dispatch))return true;
    }
    for(const dispatch of dispatches){
      if(dispatch.status!=='waiting'||this.ctx.active.has(dispatch.id)||this.waitingForTeam(dispatch))continue;
      const node=this.channelNode(graph,row.id,dispatch.node_key,dispatch.team_id);
      if(node?.type!=='agent'||!this.ctx.mayWriteShared(node))continue;
      const request=dispatch.turn_kind==='delegate'?this.delegateRequest(dispatch):this.workflowRequest(graph,state,dispatch);
      this.ctx.store.db.prepare("UPDATE dispatches SET status='running',wait_reason=NULL WHERE id=?").run(dispatch.id);
      this.ctx.dispatchEvent(dispatch,'running');
      this.ctx.changed(row.id);
      this.ctx.turn.launchDispatch(dispatch,node,request,true);
      return true;
    }
    const queued=this.ctx.store.db.prepare("SELECT g.* FROM delegations g JOIN dispatches d ON d.id=g.parent_dispatch_id WHERE g.run_id=? AND g.status='queued' AND d.status='waiting' AND d.wait_reason IN ('delegation','meeting','ask') ORDER BY g.rowid")
      .all(row.id) as Delegation[];
    for(const assignment of queued){
      if(this.ctx.supervisors.expired(assignment.team_id)){
        this.ctx.lifecycle.pause(row.id,new TeamBudgetPauseError('wall_time').message);
        return true;
      }
      if(!this.ctx.supervisors.room(assignment.team_id))continue;
      if(this.ctx.channels.fused(row.id,assignment.to_node)){
        this.ctx.channels.rejectQueued(row.id,assignment,'目标节点连续失败 3 次，委托已熔断。');
        this.ctx.changed(row.id);
        return true;
      }
      const target=this.channelNode(graph,row.id,assignment.to_node,assignment.team_id);
      const node=assignment.mode==='ask'&&target?.type==='agent'?consultationNode(target):target;
      if((assignment.mode==='ask'||assignment.team_id)&&(!node||node.type!=='agent'||!this.ctx.clis.enabled.includes(node.cli)||!this.ctx.runner.available(node.cli))){
        this.ctx.channels.rejectQueued(row.id,assignment,'团队目标不可用、CLI 已停用或未安装。');
        this.ctx.changed(row.id);
        return true;
      }
      if(node?.type!=='agent'||!this.ctx.mayWriteShared(node))continue;
      const session=this.ctx.sessions.select(row,node);
      if(session&&this.ctx.sessions.busy(session.id)){
        // A persistent session waiting in another Run cannot acquire this Run's waiting session.
        if(session.run_id!==row.id&&this.ctx.store.db.prepare("SELECT 1 FROM dispatches WHERE session_id=? AND status='waiting'").get(session.id)){
          this.ctx.channels.rejectQueued(row.id,assignment,'目标会话在另一次运行中等待委托结果。');
          this.ctx.changed(row.id);
          return true;
        }
        continue;
      }
      this.reserveAux(row,node,'delegate',assignment);
      return true;
    }
    if(!this.ctx.channels.hasBudget(row.id))return false;
    const inbox=this.ctx.store.db.prepare("SELECT id,from_node,to_node,body,hop,team_id FROM mailbox WHERE run_id=? AND status='queued' AND hop<=4 ORDER BY rowid").all(row.id) as Mail[];
    for(const item of inbox){
      const node=this.channelNode(graph,row.id,item.to_node,item.team_id);
      if(this.ctx.supervisors.expired(item.team_id)){
        this.ctx.lifecycle.pause(row.id,new TeamBudgetPauseError('wall_time').message);
        return true;
      }
      if(item.team_id&&(node?.type!=='agent'||!this.ctx.clis.enabled.includes(node.cli))){
        this.ctx.store.db.prepare("UPDATE mailbox SET status='cancelled',team_reserved=0 WHERE id=?").run(item.id);
        continue;
      }
      if(node?.type!=='agent'||!this.ctx.supervisors.room(item.team_id))continue;
      const session=this.ctx.sessions.messageSession(row,node);
      if(!session||this.ctx.sessions.busy(session.id))continue;
      this.reserveAux(row,{...node,permission:'read-only'},'message',undefined,String(session.id),item);
      return true;
    }
    return false;
  }

  workflowRequest(graph:Graph,state:RunState,dispatch:DispatchRow):AgentRequest {
    const token=state.queue.find(token=>token.uid===dispatch.token_id);
    if(!token)throw Error('找不到已保留的工作流令牌。');
    const prepared=prepare(graph,state,token);
    if(prepared.kind!=='agent')throw Error('找不到 Agent 请求。');
    return prepared.request;
  }

  private delegateRequest(dispatch:DispatchRow):AgentRequest {
    const assignment=this.ctx.channels.assignment(dispatch.id);
    if(!assignment)throw Error('找不到委托任务。');
    if(assignment.mode==='ask')return {inputs:{artifacts:(JSON.parse(assignment.task_json) as Data).artifacts??[]},round:1};
    return {inputs:(JSON.parse(assignment.task_json) as {inputs:Data}).inputs,round:1};
  }

  private reserveAux(row:RunRow,node:AgentNode,kind:'delegate'|'message',assignment?:Delegation,sessionId?:string,mail?:Mail){
    const dispatch=this.ctx.store.transaction(()=>{
      const id=randomUUID(), token=assignment?.team_id?assignment.id:randomUUID(), session=sessionId??this.ctx.sessions.reserve(row,node,assignment?.mode==='ask'?'consultation':'workflow').id;
      const attempt=Number(this.ctx.store.db.prepare('SELECT coalesce(max(attempt),0) AS n FROM dispatches WHERE run_id=? AND token_id=?').get(row.id,token)!.n)+1;
      this.ctx.store.db.prepare("INSERT INTO dispatches(id,run_id,token_id,node_key,attempt,status,started_at,session_id,turn_kind,team_id,team_mail_id) VALUES(?,?,?,?,?,'running',?,?,?,?,?)")
        .run(id,row.id,token,node.id,attempt,this.ctx.store.timestamp(),session,kind,assignment?.team_id??mail?.team_id??null,mail?.id??null);
      if(assignment)this.ctx.store.db.prepare("UPDATE delegations SET status='running',child_dispatch_id=? WHERE id=?").run(id,assignment.id);
      return this.ctx.store.dispatch(id)!;
    });
    this.ctx.lastLaunch='work';
    this.ctx.dispatchEvent(dispatch,'running');
    if(dispatch.team_id||assignment?.mode==='ask')this.ctx.changed(row.id);
    this.ctx.turn.launchDispatch(dispatch,node,assignment?this.delegateRequest(dispatch):{inputs:{},round:1});
  }
}
