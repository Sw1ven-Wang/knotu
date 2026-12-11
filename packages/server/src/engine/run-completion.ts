import { commit, fail } from '@weave/core';
import type { Graph, Transition } from '@weave/core';
import { HttpError } from '../store.js';
import type { DispatchRow } from '../store.js';
import type { EngineRuntime } from './runtime.js';
import type { DispatchResult } from './runtime.js';
import { message } from './runtime.js';

export class RunCompletion {
  constructor(private readonly ctx: Pick<EngineRuntime,
    | 'active' | 'channels' | 'artifactFlow' | 'artifacts' | 'changed' | 'channelFlow' | 'closed' | 'dispatchEvent'
    | 'pool' | 'humanRequests' | 'maintenance' | 'quota' | 'recovery' | 'runGraph' | 'runView' | 'schedule' | 'sessions' | 'store'
    | 'supervisors'
  >) {}

  finishRejected(id:string){
    const row=this.ctx.store.run(id);
    this.ctx.maintenance.assertWorkflowAvailable(row.workflow_id);
    this.ctx.recovery.assertProcessSafety(row.workflow_id);
    if(!this.ctx.runView.reworkExhausted(row)||this.ctx.artifacts.releaseView(id)||this.ctx.artifactFlow.publicationIntent(id))
      throw new HttpError(409,'此运行不能以审核未通过结束。');
    this.ctx.store.transaction(()=>{
      this.ctx.channelFlow.cancelChannels(id);
      this.ctx.store.cancelHumanRequests(id);
      this.ctx.pool.cancel(id);
      this.ctx.store.db.prepare("UPDATE dispatches SET status='cancelled',ended_at=? WHERE run_id=? AND wait_reason='human' AND status='waiting'")
        .run(this.ctx.store.timestamp(),id);
      this.ctx.quota.cancel(id);
      this.ctx.store.writeRun(id,this.ctx.store.state(row),'done','返工已达到上限，审核未通过，候选提交仍可检查。');
      this.ctx.store.log(id,[{title:'审核未通过',output:'用户结束已达到返工上限的运行。'}]);
    });
    this.cancelInactive(id);
    this.ctx.changed(id);
    this.ctx.maintenance.cleanWorktrees();
    return this.ctx.runView.view(id);
  }

  apply(id: string, graph: Graph, transition: Transition) {
    if (!transition.applied) throw Error('未保留的令牌。');
    const { state, log } = transition;
    this.ctx.store.writeRun(id, state, state.goalReached ? 'done' : 'running');
    this.ctx.store.log(id, log);
    if (state.goalReached) {
      this.ctx.store.db.prepare("UPDATE dispatches SET status='cancelled',ended_at=? WHERE run_id=? AND status IN ('running','waiting','interrupted','retrying')")
        .run(this.ctx.store.timestamp(), id);
      this.ctx.channelFlow.cancelChannels(id,true);
      this.ctx.store.db.prepare("UPDATE discussions SET status='cancelled' WHERE run_id=? AND status IN ('running','interrupted')").run(id);
      this.ctx.store.cancelHumanRequests(id);
      this.ctx.pool.cancel(id);
      this.ctx.artifactFlow.logFinished(id, state, graph);
    }
  }

  complete(id: string, result: DispatchResult): boolean {
    if (this.ctx.closed) return false;
    const outcome = this.ctx.store.transaction(() => {
      const dispatch = this.ctx.store.dispatch(id);
      if (!dispatch || dispatch.status !== 'running' || dispatch.turn_kind !== 'workflow') return null;
      const row = this.ctx.store.run(dispatch.run_id);
      if (row.status !== 'running') return null;
      const state = this.ctx.store.state(row), graph = this.ctx.runGraph(row);
      let transition: Transition, status: DispatchRow['status'] = 'failed';
      if ('error' in result) transition = fail(graph, state, dispatch.token_id, result.error);
      else {
        try {
          transition = commit(graph, state, dispatch.token_id,result.output,result.contextSummary);
          if(transition.applied){
            this.ctx.artifactFlow.recordReview(row,graph,state,dispatch,result.output,transition.state.revision);
            if(this.ctx.supervisors.isOwner(dispatch)){
              this.ctx.store.db.prepare("UPDATE delegations SET delivered=1 WHERE team_id=? AND status IN ('done','failed')").run(dispatch.team_id!);
              this.ctx.store.db.prepare("UPDATE team_meetings SET consumed=1 WHERE team_id=? AND status NOT IN ('queued','running')").run(dispatch.team_id!);
            }
            this.ctx.humanRequests.consumeAnswer(dispatch.id);
            this.ctx.channels.consumeAsks(dispatch.id);
          }
          status = 'done';
        }
        catch (error) { transition = fail(graph, state, dispatch.token_id, message(error)); }
      }
      if (!transition.applied) return null;
      this.ctx.store.db.prepare('UPDATE dispatches SET status=?,ended_at=? WHERE id=?').run(status, this.ctx.store.timestamp(), id);
      this.apply(row.id, graph, transition);
      this.ctx.sessions.idle(dispatch.session_id);
      return { dispatch, status };
    });
    if (!outcome) return false;
    this.ctx.dispatchEvent(outcome.dispatch, outcome.status);
    this.cancelInactive(outcome.dispatch.run_id);
    this.ctx.changed(outcome.dispatch.run_id);
    this.ctx.schedule();
    return true;
  }

  cancelInactive(id: string) {
    for (const dispatch of this.ctx.store.dispatches(id)) {
      const active = this.ctx.active.get(dispatch.id);
      if (active && dispatch.status === 'cancelled' && !active.controller.signal.aborted) {
        active.controller.abort();
        this.ctx.dispatchEvent(dispatch, 'cancelled');
      }
    }
  }
}
