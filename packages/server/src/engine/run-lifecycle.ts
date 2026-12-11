import { randomUUID } from 'node:crypto';
import { preflightAgent } from '../consultation.js';
import { createRun, resume, validateGraph, worktreeDefaults } from '@knotu/core';
import { cliIds } from '../runner.js';
import { HttpError } from '../store.js';
import { teamReleaseIssues } from '../team-release.js';
import { configLaunchReview, confirmConfigChanges } from '../config-review.js';
import { configSnapshotIssue } from '../project-config.js';
import { classifyFailure, manualReplayNotice, manualReplayRequired } from '../turn-failure.js';
import type { RunRow } from '../store.js';
import type { TerminationPublication } from './artifact-coordinator.js';
import type { EngineRuntime } from './runtime.js';

export class RunLifecycle {
  constructor(private readonly ctx: Pick<EngineRuntime,
    | 'active' | 'artifactFlow' | 'assertPermission' | 'changed' | 'channelFlow' | 'clis' | 'closed'
    | 'controlWork' | 'dispatchEvent' | 'pool' | 'humanRequests' | 'maintenance' | 'planning' | 'providers' | 'quota' | 'recovery'
    | 'runGraph' | 'runView' | 'runner' | 'schedule' | 'sessions' | 'sharedBusy' | 'store'
    | 'supervisors' | 'waitingShared' | 'worktrees' | 'writesShared'
  >) {}

  async start(workflowId: string, expectedVersion?:string, projectConfig?:{revision:string;mode:'trust'|'restricted'}) {
    this.ctx.maintenance.assertWorkflowAvailable(workflowId);
    this.ctx.recovery.assertProcessSafety(workflowId);
    const id = randomUUID();
    let startWarning:string|undefined;
    const version=this.ctx.store.workflow(workflowId),base=await this.ctx.worktrees.baseline();
    if(expectedVersion!==undefined&&expectedVersion!==version.version_id)throw new HttpError(409,'只能运行当前正式版本，请重新检查。');
    const graph=worktreeDefaults(this.ctx.store.version(version.version_id),Boolean(base));
    const issues = validateGraph(graph);
    if (issues.length) throw new HttpError(422, issues.map(issue => issue.message).join('\n'));
    const releaseIssues=teamReleaseIssues(graph,Boolean(base));
    if(releaseIssues.length)throw new HttpError(422,releaseIssues.map(issue=>issue.summary).join('\n'));
    if (!graph.goal.trim() || !graph.nodes.some(node => node.type === 'agent'||node.type==='approval')) throw new HttpError(422, '请填写任务目标并添加 Agent 或人工审批。');
    if (graph.nodes.some(node => node.type === 'agent' && (!cliIds.includes(node.cli) || !node.prompt.trim()))) {
      throw new HttpError(422, '请为每个 Agent 选择 CLI 并填写任务。');
    }
    const agents=graph.nodes.flatMap(node=>node.type==='agent'?[preflightAgent(graph,node)]:[]);
    for(const node of agents){
      this.ctx.clis.assertEnabled(node.cli);
      if(!this.ctx.runner.available(node.cli))throw new HttpError(422,node.name+'：找不到所选 CLI，请安装后重新检测。');
      this.ctx.assertPermission(node);
      if(node.providerProfile)this.ctx.providers.load(node.providerProfile,node.cli);
    }
    for(const node of agents)if(node.workspace==='worktree'){
      if(!base)throw new HttpError(422,'隔离工作区需要有提交的 Git 仓库。');
      this.ctx.worktrees.assertPersistentAvailable({id,workflow_id:workflowId},node);
      if(node.sessionPolicy==='persistent'&&await this.ctx.worktrees.dirtyPersistent({id,workflow_id:workflowId},node))throw new HttpError(409,'持久隔离工作区有未提交改动：'+node.name);
    }
    if(agents.some(node=>this.ctx.writesShared(node))&&
      (this.ctx.sharedBusy()||this.ctx.store.runningIds().some(runId=>
        this.ctx.runGraph(this.ctx.store.run(runId)).nodes.some(node=>node.type==='agent'&&this.ctx.writesShared(node)))))
      startWarning='已有运行可能写入共享工作区。共享写入会排队，可改用隔离工作区并行运行。';
    this.ctx.maintenance.assertWorkflowAvailable(workflowId);
    this.ctx.recovery.assertProcessSafety(workflowId);
    const latest=this.ctx.store.workflow(workflowId).version_id;
    if(latest!==version.version_id||expectedVersion!==undefined&&latest!==expectedVersion)
      throw new HttpError(409,'画布已更新，请重新运行。');
    this.ctx.planning.assertRunPolicy(version.version_id,graph,Boolean(base));
    for(const node of agents){
      this.ctx.clis.assertEnabled(node.cli);
      if(node.workspace==='worktree')this.ctx.worktrees.assertPersistentAvailable({id,workflow_id:workflowId},node);
    }
    const state = createRun(graph);
    const store=this.ctx.store;
    const {snapshot:current,review}=await configLaunchReview(store,this.ctx.active);
    if(store.workflow(workflowId).version_id!==version.version_id)throw new HttpError(409,'画布已更新，请重新运行。');
    this.ctx.maintenance.assertWorkflowAvailable(workflowId);
    this.ctx.recovery.assertProcessSafety(workflowId);
    const snapshot=current??'null';
    if(review.inFlight&&projectConfig?.mode==='trust')
      throw new HttpError(409,'共享工作区仍有写入回合。请等它结束后确认配置，或使用受限模式。');
    if(projectConfig&&projectConfig.revision!==review.revision)
      throw new HttpError(409,'项目配置已变化，请重新查看差异。');
    if(review.requiresDecision&&!projectConfig)
      throw new HttpError(409,'项目配置需要确认。请查看差异后选择受限模式或信任当前配置。');
    if(review.incomplete&&projectConfig?.mode==='trust')throw new HttpError(409,'配置扫描尚未完成。请选择受限模式。');
    if(review.reconciliationPending&&agents.some(node=>node.permission!=='read-only'||node.reviewTests||
      node.team&&node.team.permissionCeiling!=='read-only'))
      throw new HttpError(409,'写后配置扫描未完成。请重新扫描，或使用受限模式运行只读步骤。');
    const mode=projectConfig?.mode==='restricted'?'restricted':'trusted';
    store.transaction(()=>{
      store.db.prepare("INSERT INTO runs (id,workflow_id,workflow_version_id,status,state_json,started_at,base_sha,workspace_defaults,project_config,project_config_mode) VALUES (?,?,?,'running',?,?,?,2,?,?)")
        .run(id,workflowId,version.version_id,JSON.stringify(state),store.timestamp(),base,snapshot,mode);
      if(!review.inFlight&&(projectConfig?.mode==='trust'||!projectConfig&&(review.confirmed||!review.issue)))confirmConfigChanges(store,snapshot,projectConfig?.mode==='trust');
      if(projectConfig)store.log(id,[{title:projectConfig.mode==='restricted'?'用户选择受限项目配置':'用户确认项目配置',
        output:['快照版本 '+review.revision,configSnapshotIssue(snapshot),...review.changes.map(item=>item.path)].filter(Boolean).join('\n')}]);
    });
    if(startWarning)this.ctx.store.log(id,[{title:'共享工作区',output:startWarning}]);
    this.ctx.changed(id);
    this.ctx.schedule();
    return {...this.ctx.runView.view(id),startWarning,usingCommittedVersion:this.ctx.planning.hasPendingDraft(workflowId)};
  }

  setAutoResume(id:string,at:unknown){
    this.ctx.maintenance.assertWorkflowAvailable(this.ctx.store.run(id).workflow_id);
    this.ctx.quota.set(id,at);
    return this.ctx.runView.view(id);
  }

  pause(id: string, reason='运行已暂停', quotaFailure=false) {
    const publication=this.ctx.controlWork.get(id);
    if(publication&&this.ctx.store.db.prepare('SELECT 1 FROM publication_intents WHERE run_id=?').get(id)){
      if(reason==='运行已暂停'&&!quotaFailure)throw new HttpError(409,'Git 发布正在提交，请在发布结算后查看运行。');
      void publication.then(()=>{
        if(this.ctx.closed||this.ctx.store.run(id).status!=='running')return;
        this.pause(id,reason,quotaFailure);
        if(quotaFailure)this.ctx.quota.ready(id);
      });
      return this.ctx.runView.view(id);
    }
    if(!quotaFailure&&this.ctx.quota.view(id)!==null)this.ctx.quota.cancel(id);
    const stopped = this.ctx.store.transaction(() => {
      const row = this.ctx.store.run(id);
      if (row.status !== 'running') return [];
      const dispatches = this.ctx.store.dispatches(id).filter(item =>
        (item.status==='running'||item.status==='waiting')&&
        !(item.status==='waiting'&&(item.wait_reason==='human'||item.wait_reason==='submission'||
          !item.team_id&&(item.wait_reason==='ask'||item.wait_reason==='delegation'))&&item.process_clean===1&&!item.cleanup_error));
      const stop=this.ctx.store.db.prepare("UPDATE dispatches SET status=?,ended_at=? WHERE id=?");
      for(const dispatch of dispatches){
        dispatch.status=this.ctx.pool.interrupt(dispatch.id)||this.ctx.humanRequests.pendingQuestion(dispatch.id)||dispatch.turn_kind==='discussion'&&!dispatch.team_id?'interrupted':'cancelled';
        stop.run(dispatch.status,this.ctx.store.timestamp(),dispatch.id);
      }
      this.ctx.channelFlow.cancelChannels(id,false,true,true);
      for(const dispatch of dispatches){
        dispatch.status=this.ctx.store.dispatch(dispatch.id)!.status;
        if(dispatch.turn_kind==='delegate'&&!this.ctx.active.has(dispatch.id))this.ctx.store.resumeStaticDelegate(dispatch.id);
      }
      this.ctx.supervisors.suspend(id);
      for(const dispatch of dispatches)this.ctx.sessions.idle(dispatch.session_id);
      const manual=row.manual_replay||dispatches.some(dispatch=>dispatch.side_effects);
      if(manual)this.ctx.store.requireManualReplay(id);
      const pauseReason=manual&&!manualReplayRequired(reason)?reason+' '+manualReplayNotice:reason;
      const previous=this.ctx.store.state(row);
      const state=this.ctx.store.restoreChannelWait(id,this.ctx.store.restoreHumanWait(id,this.ctx.store.restorePoolWait(id,resume(previous))));
      if(manual&&previous.failedNode){
        state.failedNode=previous.failedNode;
        state.failure=previous.failure;
      }
      this.ctx.store.writeRun(id,state,'paused',pauseReason);
      return dispatches;
    });
    this.ctx.waitingShared.delete(id);
    for (const dispatch of stopped) {
      this.ctx.active.get(dispatch.id)?.controller.abort();
      this.ctx.dispatchEvent(dispatch,dispatch.status);
    }
    this.ctx.changed(id);
    return this.ctx.runView.view(id);
  }

  private async withPublicationControl<T>(id:string,action:()=>Promise<T>){
    if(this.ctx.controlWork.has(id))throw new HttpError(409,'请等待该运行的 Git 操作结束。');
    const operation=Promise.resolve().then(action);
    this.ctx.controlWork.set(id,operation.then(()=>undefined,()=>undefined));
    try{return await operation;}
    finally{
      this.ctx.controlWork.delete(id);
      this.ctx.schedule();
    }
  }

  async terminate(id:string){
    const row=this.ctx.store.run(id);
    this.ctx.maintenance.assertWorkflowAvailable(row.workflow_id);
    if(row.terminated_at)return this.ctx.runView.view(id);
    if(row.status!=='paused')throw new HttpError(409,'只有已暂停的运行可以终止。');
    this.assertGitAndDispatchesIdle(id);
    const intent=this.ctx.artifactFlow.publicationIntent(id);
    if(!intent)return this.finishTermination(id);
    return this.withPublicationControl(id,async()=>{
      const reconciliation=await this.ctx.artifactFlow.inspectTerminationPublication(id,intent);
      return this.finishTermination(id,reconciliation);
    });
  }

  private assertGitAndDispatchesIdle(id:string){
    if(this.ctx.controlWork.has(id)||this.ctx.store.dispatches(id).some(dispatch=>
      this.ctx.active.has(dispatch.id)||dispatch.process_clean===0||dispatch.cleanup_error))
      throw new HttpError(409,'请先确认残留进程已结束，并等待回合与 Git 操作清理。');
  }

  private finishTermination(id:string,reconciliation?:TerminationPublication){
    const store=this.ctx.store;
    const cancelled=store.transaction(()=>{
      const row=store.run(id);
      this.ctx.maintenance.assertWorkflowAvailable(row.workflow_id);
      if(row.terminated_at)return [];
      if(row.status!=='paused')throw new HttpError(409,'只有已暂停的运行可以终止。');
      const pending=store.dispatches(id).filter(dispatch=>['running','waiting','interrupted','retrying'].includes(dispatch.status));
      if(reconciliation)this.ctx.artifactFlow.reconcileTerminationPublication(row,reconciliation);
      const now=store.timestamp();
      store.db.prepare("UPDATE dispatches SET status='cancelled',ended_at=? WHERE run_id=? AND status IN ('running','waiting','interrupted','retrying')").run(now,id);
      store.db.prepare("UPDATE discussions SET status='cancelled' WHERE run_id=? AND status IN ('running','interrupted')").run(id);
      this.ctx.channelFlow.cancelChannels(id);
      store.cancelHumanRequests(id);
      this.ctx.pool.cancel(id);
      this.ctx.supervisors.suspend(id);
      this.ctx.quota.cancel(id);
      for(const dispatch of pending)this.ctx.sessions.idle(dispatch.session_id);
      store.db.prepare('UPDATE runs SET terminated_at=? WHERE id=?').run(now,id);
      store.writeRun(id,resume(store.state(store.run(id))),'done','用户已终止运行。');
      store.log(id,[{title:'运行已终止',output:'已释放运行资源并保留历史记录。'}]);
      return pending;
    });
    this.ctx.waitingShared.delete(id);
    for(const dispatch of cancelled)this.ctx.dispatchEvent(dispatch,'cancelled');
    this.ctx.changed(id);
    this.ctx.maintenance.cleanWorktrees();
    this.ctx.schedule();
    return this.ctx.runView.view(id);
  }

  async continue(id: string, retryId?: string, limit?: number, teamBudget?:unknown, scheduledAt?:number) {
    const row=this.ctx.store.run(id);
    this.ctx.recovery.assertProcessSafety(row.workflow_id);
    if(this.ctx.controlWork.has(id))throw new HttpError(409,'请等待该运行的 Git 操作结束后再继续。');
    if(row.status!=='paused')throw new HttpError(409,'只有暂停的运行可以继续。');
    const intent=this.ctx.artifactFlow.publicationIntent(id);
    if(intent){
      if(scheduledAt!==undefined&&row.manual_replay)throw new HttpError(409,manualReplayNotice);
      this.assertGitAndDispatchesIdle(id);
      this.ctx.maintenance.assertWorkflowAvailable(row.workflow_id);
      if(retryId)throw new HttpError(409,'请先继续处理待对账的 Git 发布。');
      return this.withPublicationControl(id,async()=>{
        if(this.ctx.closed)throw new HttpError(409,'Knotu 正在关闭。');
        this.ctx.quota.consume(id,scheduledAt);
        this.ctx.quota.disarm(id);
        await this.ctx.artifactFlow.retryPublication(row,intent);
        return this.ctx.runView.view(id);
      });
    }
    const conflict=await this.ctx.artifactFlow.refreshConflict(id);
    if(this.ctx.controlWork.has(id))throw new HttpError(409,'请等待该运行的 Git 操作结束后再继续。');
    if(this.ctx.artifactFlow.publicationIntent(id))throw new HttpError(409,'有待对账的 Git 发布，请重新继续。');
    if(conflict?.agent)throw new HttpError(409,'解决冲突的 Agent 尚在运行。');
    if(conflict?.files.length)throw new HttpError(409,'请先解决并暂存所有冲突文件。');
    this.ctx.store.transaction(() => this.restorePausedRun(this.ctx.store.run(id),retryId,limit,teamBudget,scheduledAt));
    this.ctx.quota.disarm(id);
    this.ctx.changed(id);
    this.ctx.schedule();
    return this.ctx.runView.view(id);
  }

  interactionResumeBlock(row:RunRow): string|null {
    if(this.ctx.closed)return 'Knotu 正在关闭。';
    if(row.status!=='paused')return '只有暂停的运行可以合并继续与答复。';
    if(classifyFailure(row.reason??'')==='quota_exhausted'||this.ctx.quota.view(row.id)!==null)
      return '正在等待额度或定时继续，请先处理运行暂停原因。';
    const blocked=this.ctx.recovery.blockedProcesses(row.workflow_id)[0];
    if(blocked)return blocked.reason;
    if(row.manual_replay)return manualReplayNotice;
    if(this.ctx.controlWork.has(row.id)||this.ctx.artifactFlow.publicationIntent(row.id)||this.ctx.artifactFlow.conflict(row.id))
      return '请先在运行面板处理 Git 操作。';
    const dispatches=this.ctx.store.dispatches(row.id);
    if(dispatches.some(dispatch=>this.ctx.active.has(dispatch.id)||dispatch.process_clean!==1))
      return '请等待确认派发进程已退出。';
    if(dispatches.some(dispatch=>dispatch.status==='interrupted'||dispatch.status==='retrying'))
      return '请显式重试被中断的派发。';
    if(this.ctx.runView.reworkExhausted(row))return '返工已达到上限。';
    if(row.reason!=='运行已暂停'&&row.reason!=='Knotu 已重启，请确认后重试。')
      return '请先在运行面板处理暂停原因。';
    return null;
  }

  resumeForInteraction(row:RunRow) {
    const blocked=this.interactionResumeBlock(row);
    if(blocked)throw new HttpError(409,blocked);
    this.restorePausedRun(row);
    this.ctx.store.log(row.id,[{title:'本机操作员继续运行并答复',output:'已恢复暂停的运行。'}]);
  }

  private restorePausedRun(row:RunRow,retryId?:string,limit?:number,teamBudget?:unknown,scheduledAt?:number) {
    const {id}=row;
    this.ctx.maintenance.assertWorkflowAvailable(row.workflow_id);
    if (row.status !== 'paused') throw new HttpError(409, '只有暂停的运行可以继续。');
    if(scheduledAt!==undefined&&row.manual_replay)throw new HttpError(409,manualReplayNotice);
    if(this.ctx.runView.reworkExhausted(row))throw new HttpError(409,'返工已达到上限。可以结束运行并保留候选提交。');
    const graph=this.ctx.runGraph(row);
    if(limit!==undefined)graph.limit=limit;
    const issues=validateGraph(graph);
    if(issues.length)throw new HttpError(422,issues.map(issue=>issue.message).join('\n'));
    const releaseIssues=teamReleaseIssues(graph,Boolean(row.base_sha));
    if(releaseIssues.length)throw new HttpError(422,releaseIssues.map(issue=>issue.summary).join('\n'));
    for(const node of graph.nodes)if(node.type==='agent')this.ctx.assertPermission(preflightAgent(graph,node));
    const allDispatches = this.ctx.store.dispatches(id);
    const blocked = allDispatches.find(dispatch => dispatch.cleanup_error && (!retryId || dispatch.id === retryId));
    if (blocked) throw new HttpError(409, blocked.cleanup_error!);
    const interrupted = allDispatches.filter(dispatch => dispatch.status === 'interrupted' && (dispatch.turn_kind === 'workflow'||dispatch.turn_kind==='pool_item'||dispatch.turn_kind==='discussion'&&!dispatch.team_id||Boolean(this.ctx.store.staticInterruptedDelegate(dispatch.id))));
    if (retryId) {
      if (this.ctx.active.has(retryId)||!interrupted.some(dispatch => dispatch.id === retryId&&dispatch.process_clean===1)) throw new HttpError(409, '此派发不可重试。');
      if(!this.ctx.pool.retry(retryId)&&!this.ctx.humanRequests.retryQuestion(retryId)&&!this.ctx.store.resumeStaticDelegate(retryId,true))
        this.ctx.store.db.prepare("UPDATE dispatches SET status='retrying' WHERE id=?").run(retryId);
    } else if (interrupted.length) throw new HttpError(409, '请显式重试被中断的派发。');
    this.ctx.store.db.prepare("DELETE FROM discussions WHERE run_id=? AND status='abstained'").run(id);
    if(teamBudget!==undefined)this.ctx.supervisors.extendBudget(id,teamBudget);
    if (limit !== undefined) this.ctx.store.db.prepare('UPDATE runs SET budget_json=? WHERE id=?').run(JSON.stringify({ limit }), id);
    if(this.ctx.closed)throw new HttpError(409,'Knotu 正在关闭。');
    this.ctx.quota.consume(id,scheduledAt);
    this.ctx.store.db.prepare("UPDATE runs SET manual_replay=0 WHERE id=?").run(id);
    this.ctx.pool.resumeQuota(id);
    const state=this.ctx.store.restoreHumanWait(id,this.ctx.store.restorePoolWait(id,resume(this.ctx.store.state(row))));
    const waiting=new Set(allDispatches.filter(dispatch=>dispatch.turn_kind==='workflow'&&dispatch.status==='waiting'&&
      (dispatch.wait_reason==='delegation'||dispatch.wait_reason==='meeting'||dispatch.wait_reason==='ask'||dispatch.wait_reason==='submission')).map(dispatch=>dispatch.token_id));
    for(const token of state.queue)if(waiting.has(token.uid)&&!state.running.includes(token.uid))state.running.push(token.uid);
    this.ctx.store.writeRun(id,state,'running');
  }
}
