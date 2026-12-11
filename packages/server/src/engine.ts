import { snapshotProjectConfig } from './project-config.js';
import { configLaunchReview } from './config-review.js';
import { Pools } from './engine/pool.js';
import { adapters } from './adapters/index.js';
import { EventLogStore } from './event-log.js';
import { UsageLedger } from './usage-ledger.js';
import { QuotaResume } from './quota-resume.js';
import { CliSettings } from './cli-settings.js';
import type { DeepResult } from './environment-deep.js';
import { AgentTools } from './agent-tools.js';
import { AgentChannels } from './agent-channels.js';
import { HumanRequests } from './human-requests.js';
import { Artifacts } from './artifacts.js';
import { Worktrees } from './worktrees.js';
import { classifyFailure } from './turn-failure.js';
import { randomUUID } from 'node:crypto';
import { fail, getNode, reserveDispatches, prepare, resume, summarize } from '@knotu/core';
import type { AgentNode, AgentRequest, Cli, Graph, RunState, Token } from '@knotu/core';
import { cliCapabilities, cliIds } from './runner.js';
import type { PromptInput } from './runner.js';
import { ProcessExecutionRunner } from './process-runner.js';
import { LocalExecutionRunner } from './local-runner.js';
import type { ExecutionRunner, ProcessIdentity } from './execution-runner.js';
import { Providers } from './providers.js';
import { Sessions } from './sessions.js';
import { HttpError, Store } from './store.js';
import type { DispatchRow, RunRow } from './store.js';
import { Planning } from './planning.js';
import { Supervisor } from './supervisor.js';
import { TeamMeetings } from './team-meetings.js';
import type { LocalExecutionRunnerOptions } from './local-runner.js';
import { TurnExecutor } from './engine/turn-executor.js';
import { Discussions } from './engine/discussion-coordinator.js';
import { Channels } from './engine/channel-coordinator.js';
import { RunArtifacts } from './engine/artifact-coordinator.js';
import { Recovery } from './engine/recovery.js';
import { Diagnostics } from './engine/diagnostics.js';
import { LegacyPlanning } from './engine/planning-queue.js';
import { RunLifecycle } from './engine/run-lifecycle.js';
import { RunView } from './engine/run-view.js';
import { RunCompletion } from './engine/run-completion.js';
import { Maintenance } from './engine/maintenance.js';
import { message } from './engine/runtime.js';
import type { Active, DispatchResult, EngineRuntime, Publish } from './engine/runtime.js';
import type { PlanningProcess } from './engine/turn-executor.js';
export type { Publish } from './engine/runtime.js';

export class Engine {
  readonly pool:Pools;
  private readonly turn: TurnExecutor;
  private readonly discussionFlow: Discussions;
  private readonly channelFlow: Channels;
  private readonly artifactFlow: RunArtifacts;
  private readonly recovery: Recovery;
  private readonly diagnostics: Diagnostics;
  private readonly planningQueue: LegacyPlanning;
  private readonly lifecycle: RunLifecycle;
  private readonly runView: RunView;
  private readonly completion: RunCompletion;
  private readonly maintenance: Maintenance;
  readonly worktrees: Worktrees;
  readonly clis: CliSettings;
  readonly artifacts: Artifacts;
  readonly humanRequests: HumanRequests;
  readonly tools = new AgentTools();
  readonly channels: AgentChannels;
  readonly sessions: Sessions;
  readonly planning: Planning;
  private readonly meetings: TeamMeetings;
  readonly supervisors: Supervisor;
  readonly runner:ExecutionRunner;
  // All turn kinds share these slots and the same workspace writer reservation.
  private readonly waitingShared = new Set<string>();
  private sharedWriter: string | undefined;
  private sharedWaitInPass = false;
  private readonly activeDiscussions=new Set<string>();
  private readonly planningProcesses=new Map<number,ProcessIdentity>();
  private readonly active = new Map<string, Active>();
  private readonly quota:QuotaResume;
  private readonly retryWaits=new Map<string,number>();
  private scheduled = false;
  private pumping:Promise<void>|undefined;
  // A control-node Git operation fences the run until its state update completes.
  private readonly controlWork=new Map<string,Promise<void>>();
  private lastLaunch: 'work' | 'plan' = 'work';
  private nextRun?:string;
  private closed = false;
  private crashing = false;

  readonly eventLog:EventLogStore;
  readonly usage:UsageLedger;

  constructor(readonly store: Store, readonly workspace: string, readonly maxCli: number,
    private readonly publish: Publish, readonly providers: Providers, readonly turnFiles: LocalExecutionRunnerOptions['turnFiles'], timeoutOverride?: number, stateRoot = turnFiles.root+'.state', protectedPaths:string[]=[], managementSecrets:()=>string[]=()=>[], retry={turnTimeoutMs:1800000,idleTimeoutMs:300000,rateRetries:2,retryDelayMs:1000,quotaProbes:4,quotaDelayMs:60_000}, worktreeRetentionDays=7, runner?:ExecutionRunner, runnerProcess=false,private readonly publishRunChange?:(id:string)=>void,runnerEnv:readonly string[]=[]) {
    store.projectConfigWorkspace=workspace;
    store.projectConfigExcluded=[stateRoot,providers.directory,turnFiles.root,...protectedPaths,...store.databasePaths()];
    store.projectConfigSnapshot=()=>snapshotProjectConfig(workspace,store.projectConfigExcluded);
    this.quota=new QuotaResume(store,retry.quotaProbes,retry.quotaDelayMs,(id,at)=>this.continue(id,undefined,undefined,undefined,at),id=>this.changed(id));
    this.clis = new CliSettings(store,workspace);
    this.worktrees = new Worktrees(store,workspace,stateRoot,worktreeRetentionDays);
    this.artifacts = new Artifacts(store,this.worktrees);
    this.humanRequests = new HumanRequests(store,this.artifacts);
    const runnerOptions:LocalExecutionRunnerOptions={
      workspace,worktreeRoot:this.worktrees.root,tools:this.tools,turnFiles,
      providerDirectory:providers.directory,protectedPaths:()=>[...protectedPaths,...store.databasePaths()],
      timeoutOverride,idleTimeoutMs:retry.idleTimeoutMs,turnTimeoutMs:retry.turnTimeoutMs,
    };
    this.runner=runner??(runnerProcess?new ProcessExecutionRunner(runnerOptions,()=>Boolean(
      store.db.prepare("SELECT 1 FROM dispatches WHERE process_clean=0 OR cleanup_error IS NOT NULL LIMIT 1").get()||
      store.db.prepare("SELECT 1 FROM environment_deep WHERE process_json IS NOT NULL LIMIT 1").get()||
      store.db.prepare("SELECT 1 FROM planning_turns WHERE process_json IS NOT NULL LIMIT 1").get()
    ),runnerEnv):new LocalExecutionRunner(runnerOptions));
    this.supervisors = new Supervisor(store,cli=>this.clis.enabled.includes(cli)&&this.runner.available(cli),node=>this.assertPermission(node));
    this.meetings=new TeamMeetings(store,this.supervisors);
    this.channels = new AgentChannels(store,this.supervisors,this.artifacts);
    store.observationSecrets=()=>[...this.providers.allSecrets(),...managementSecrets(),
      ...Object.entries(process.env).flatMap(([name,value])=>value&&/(?:API_KEY|AUTH_TOKEN|OAUTH_TOKEN)$/i.test(name)?[value]:[])];
    this.eventLog=new EventLogStore(store,store.observationSecrets);
    this.sessions = new Sessions(store,workspace,this.eventLog);
    this.usage=new UsageLedger(store);
    this.planning = new Planning(this,publish);
    const engine=this;
    const runtime:EngineRuntime={
      active:this.active,
      activeDiscussions:this.activeDiscussions,
      get artifactFlow(){return engine.artifactFlow;},
      artifacts:this.artifacts,
      humanRequests:this.humanRequests,
      assertPermission:this.assertPermission.bind(this),
      changed:this.changed.bind(this),
      get channelFlow(){return engine.channelFlow;},
      channels:this.channels,
      clis:this.clis,
      get closed(){return engine.closed;},
      get pool(){return engine.pool;},
      get completion(){return engine.completion;},
      controlWork:this.controlWork,
      get crashing(){return engine.crashing;},
      get discussionFlow(){return engine.discussionFlow;},
      dispatchEvent:this.dispatchEvent.bind(this),
      eventLog:this.eventLog,
      get lastLaunch(){return engine.lastLaunch;},
      set lastLaunch(value){engine.lastLaunch=value;},
      get lifecycle(){return engine.lifecycle;},
      get maintenance(){return engine.maintenance;},
      managementSecrets,
      maxCli,
      mayWriteShared:this.mayWriteShared.bind(this),
      meetings:this.meetings,
      planning:this.planning,
      planningProcesses:this.planningProcesses,
      providers,
      publish,
      quota:this.quota,
      get recovery(){return engine.recovery;},
      retry,
      retryWaits:this.retryWaits,
      runGraph:this.runGraph.bind(this),
      get runView(){return engine.runView;},
      runner:this.runner,
      schedule:this.schedule.bind(this),
      sessions:this.sessions,
      sharedBusy:this.sharedBusy.bind(this),
      get sharedWriter(){return engine.sharedWriter;},
      set sharedWriter(value){engine.sharedWriter=value;},
      get staticIsolation(){return engine.staticIsolation;},
      store,
      supervisors:this.supervisors,
      track:this.track.bind(this),
      get turn(){return engine.turn;},
      usage:this.usage,
      waitingShared:this.waitingShared,
      workspace,
      worktrees:this.worktrees,
      writesShared:this.writesShared.bind(this),
    };
    this.pool=new Pools(runtime);
    this.turn=new TurnExecutor(runtime);
    this.discussionFlow=new Discussions(runtime);
    this.channelFlow=new Channels(runtime);
    this.artifactFlow=new RunArtifacts(runtime);
    this.recovery=new Recovery(runtime);
    this.diagnostics=new Diagnostics(runtime);
    this.planningQueue=new LegacyPlanning(runtime);
    this.lifecycle=new RunLifecycle(runtime);
    this.runView=new RunView(runtime);
    this.completion=new RunCompletion(runtime);
    this.maintenance=new Maintenance(runtime);
  }

  recover(){return this.recovery.recover();}

  referencedProcesses(){return this.recovery.referencedProcesses();}

  staleSessions(){return this.recovery.staleSessions();}

  resetIdleSessions(){return this.recovery.resetIdleSessions();}
  managementPeer(clientPort:number,serverPort:number){return this.recovery.managementPeer(clientPort,serverPort);}

  canReviewTests(cli:Cli){
    return this.runner.probeIsolation(cli,{
      node:true,planning:false,member:true,staticIsolation:()=>true,permission:'workspace-write',
    }).mountState&&adapters[cli].sandbox?.().available!==false;
  }

  capabilities() {
    return Object.fromEntries(cliIds.map(id=>[id,{...cliCapabilities(id),reviewTests:this.canReviewTests(id)}]));
  }

  deepResults(){return this.diagnostics.deepResults();}

  get staticIsolation(){
    return this.store.db.prepare("SELECT value FROM workspace_settings WHERE key='staticIsolation'").get()?.value!=='false';
  }

  setStaticIsolation(enabled:boolean){
    this.store.db.prepare("INSERT OR REPLACE INTO workspace_settings VALUES ('staticIsolation',?)").run(String(enabled));
  }

  startDeep(cli:Cli,onFinish?:(result:DeepResult)=>void){return this.diagnostics.startDeep(cli,onFinish);}
  waitDeep(cli:Cli){return this.diagnostics.waitDeep(cli);}

  detected(){return this.diagnostics.detected();}
  latestPlanningRun(workflowId:string){return this.runView.latestPlanningRun(workflowId);}
  reviewLaunchConfig(){return configLaunchReview(this.store,this.active);}
  view(id:string){return this.runView.view(id);}
  streamView(){return this.runView;}
  confirmCleanup(id:string){return this.recovery.confirmCleanup(id);}

  private assertPermission(node:AgentNode){
    this.clis.assertEnabled(node.cli);
    if(node.team&&(node.permission??'read-only')!=='read-only')throw new HttpError(422,'主管 Agent 必须使用只读权限。');
    if(node.reviewTests&&!this.canReviewTests(node.cli))
      throw new HttpError(422,node.name+'：可运行测试的审核需要可用的外层工作区隔离。');
    const sandbox=node.reviewTests||(node.permission??'workspace-write')==='workspace-write'?adapters[node.cli].sandbox?.():undefined;
    if(sandbox&&!sandbox.available)throw new HttpError(422,node.name+'：'+sandbox.reason);
  }

  private writesShared(node:AgentNode, cwd?:string|null): boolean {
    return node.permission!=='read-only'&&(cwd?cwd===this.workspace:node.workspace!=='worktree');
  }

  private sharedBusy(): boolean {
    return Boolean(this.sharedWriter||this.store.db.prepare(
      'SELECT 1 FROM dispatches d JOIN agent_sessions s ON d.session_id=s.id WHERE s.cwd=? AND d.cleanup_error IS NOT NULL LIMIT 1'
    ).get(this.workspace));
  }

  private mayWriteShared(node:AgentNode,cwd?:string|null):boolean {
    if(!this.writesShared(node,cwd)||!this.sharedBusy())return true;
    this.sharedWaitInPass=true;
    return false;
  }

  start(workflowId:string,expectedVersion?:string,projectConfig?:{revision:string;mode:'trust'|'restricted'}){
    return this.lifecycle.start(workflowId,expectedVersion,projectConfig);
  }
  setAutoResume(id:string,at:unknown){return this.lifecycle.setAutoResume(id,at);}
  pause(id:string,reason?:string){return this.lifecycle.pause(id,reason);}
  terminate(id:string){return this.lifecycle.terminate(id);}
  continue(id:string,retryId?:string,limit?:number,teamBudget?:unknown,scheduledAt?:number){return this.lifecycle.continue(id,retryId,limit,teamBudget,scheduledAt);}
  finishRejected(id:string){return this.completion.finishRejected(id);}

  private runGraph(row: RunRow): Graph {
    const graph = this.store.graphForRun(row);
    for(const node of graph.nodes)if(node.type==='agent'&&node.team)node.permission??='read-only';
    const budget = this.store.db.prepare('SELECT budget_json FROM runs WHERE id=?').get(row.id)?.budget_json;
    if (typeof budget === 'string') graph.limit = (JSON.parse(budget) as { limit: number }).limit;
    return graph;
  }

  private changed(id: string) {
    if(this.publishRunChange){this.publishRunChange(id);return;}
    const run=this.runView.view(id);
    this.publish({type:'run',run,workflowActiveRunStatus:this.store.workflowActiveRunStatus(run.workflowId),
      workflowHumanWaiting:this.store.workflowHumanWaiting(run.workflowId)});
  }

  private dispatchEvent(dispatch: DispatchRow, status: DispatchRow['status']) {
    this.publish({type:'dispatch',workflowId:this.store.run(dispatch.run_id).workflow_id,dispatch:{...dispatch,status}});
  }

  removeWorkflow(id:string){return this.maintenance.removeWorkflow(id);}

  cleanWorktrees(){return this.maintenance.cleanWorktrees();}
  removeRun(id:string){return this.maintenance.removeRun(id);}

  collectStorage(){return this.maintenance.collectStorage();}

  private schedule() {
    if (this.scheduled || this.closed) return;
    if(this.pumping){this.scheduled=true;return;}
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      if (!this.closed)this.pumping=Promise.resolve().then(()=>this.pump()).catch(error=>this.publish({type:'error',message:message(error)})).finally(()=>{
        this.pumping=undefined;
        if(this.scheduled){this.scheduled=false;this.schedule();}
      });
    });
  }

  private async pump() {
    if (this.lastLaunch !== 'plan') this.planningQueue.launchNextPlan();
    const ids=this.store.runningIds();
    let operations=0, idle=0, cursor=Math.max(0,ids.indexOf(this.nextRun??''));
    const status=this.store.db.prepare('SELECT status FROM runs WHERE id=?');
    while(!this.closed&&operations<100&&idle<ids.length){
      const id=ids[cursor];
      cursor=(cursor+1)%ids.length;
      idle++;
      if(status.get(id)?.status!=='running')continue;
      this.sharedWaitInPass=false;
      if(await this.advance(id)){
        operations++;
        idle=0;
        this.nextRun=ids[cursor];
      }
      if(this.closed)return;
      const waiting=this.sharedWaitInPass&&status.get(id)?.status==='running';
      if(waiting!==this.waitingShared.has(id)){
        if(waiting)this.waitingShared.add(id);
        else this.waitingShared.delete(id);
        this.changed(id);
      }
    }
    if(operations===100)this.schedule();
    while (this.planningQueue.launchNextPlan()) {}
  }

  private async advance(id: string): Promise<boolean> {
    const row = this.store.run(id);
    if (row.status !== 'running'||this.controlWork.has(id)) return false;
    const graph = this.runGraph(row), state = this.store.state(row);
    const cleanup = this.recovery.blockedProcesses(row.workflow_id)[0];
    if (cleanup) {
      if (!this.store.dispatches(id).some(item=>this.active.has(item.id))) {
        this.lifecycle.pause(id,cleanup.reason);
      }
      return false;
    }
    const poolQuota=this.pool.quotaBlock(row,state);
    if(poolQuota!==undefined)return poolQuota;
    const blocked = new Set(this.store.dispatches(id).filter(dispatch => dispatch.status === 'interrupted' && (dispatch.turn_kind === 'workflow'||dispatch.turn_kind==='discussion'&&!dispatch.team_id)).map(dispatch => dispatch.token_id));
    // Apply core's queue ordering and reservations, then take the first eligible slot.
    const eligible = { ...state, queue: state.queue.filter(token => !blocked.has(token.uid)) };
    const { tokens: candidates } = reserveDispatches(graph, eligible);
    const token = candidates.find(token => {
      const node = getNode(graph, token.id);
      if(node.type==='join'&&node.mergeArtifacts)return !state.running.length;
      if (node.type !== 'agent') return true;
      if (!this.mayWriteShared(node)||this.active.size >= this.maxCli) return false;
      const session = this.sessions.select(row, node);
      return !session || !this.sessions.busy(session.id);
    });
    for(const pending of state.queue){
      if(!state.running.includes(pending.uid))continue;
      const node=getNode(graph,pending.id);
      if(node.type==='discussion'&&this.discussionFlow.advanceDiscussion(row,graph,state,pending,node))return true;
      if(node.type==='pool'&&this.pool.advance(row,graph,state,pending))return true;
    }
    if(this.active.size<this.maxCli&&this.channelFlow.advanceChannels(row,graph,state))return true;
    if (token) {
      await this.reserve(row, graph, state, token);
      return true;
    }
    const awaitingApproval=state.failure?new Set(this.humanRequests.openTokenIds(id)):null;
    const poolBlock=this.pool.blocked(row,graph,state);
    const unfinished=state.running.some(uid=>!awaitingApproval?.has(uid)&&!poolBlock.tokens.has(uid));
    if (unfinished || candidates.length || this.store.dispatches(id).some(item=>item.status==='running'||item.status==='waiting'&&(!state.failure||item.wait_reason!=='human'))) return false;
    const summary = summarize(graph, state);
    const failure=state.failure?.replace('可调整此节点的返工上限后继续。','可以结束运行并保留候选提交。');
    const reason = failure ?? (blocked.size||poolBlock.interrupted ? '请重试被中断的派发。' : summary.pending ? '已到执行上限，请调整上限' : null);
    this.store.transaction(() => {
      this.store.writeRun(id, state, reason ? 'paused' : 'done', reason);
      if (!reason) {
        this.store.cancelHumanRequests(id);
        this.pool.cancel(id);
        this.artifactFlow.logFinished(id,state,graph);
      }
    });
    if(!reason)this.maintenance.cleanWorktrees();
    if(reason&&classifyFailure(reason)==='quota_exhausted')this.quota.ready(id);
    else if(this.quota.view(id)!==null)this.quota.cancel(id);
    this.changed(id);
    return false;
  }

  decideInteraction(runId:string,id:string,input:Record<string,unknown>){
    let resumed=false;
    const interaction=this.humanRequests.decide(runId,id,input,row=>this.runGraph(row),
      (graph,transition)=>this.completion.apply(runId,graph,transition),row=>{
        this.lifecycle.resumeForInteraction(row);
        resumed=true;
      });
    if(resumed)this.quota.disarm(runId);
    this.completion.cancelInactive(runId);
    this.changed(runId);
    this.schedule();
    return interaction;
  }

  mergeRelease(id:string,mode:unknown){return this.artifactFlow.mergeRelease(id,mode);}
  conflict(id:string){return this.artifactFlow.conflict(id);}
  refreshConflict(id:string){return this.artifactFlow.refreshConflict(id);}
  reconcileTerminatedPublication(id:string){return this.artifactFlow.recoverTerminatedPublication(id);}
  resolveConflict(id:string,nodeId:unknown){return this.artifactFlow.resolveConflict(id,nodeId);}

  private async reserve(row: RunRow, graph: Graph, state: RunState, token: Token) {
    const reserved = { ...state, running: [...state.running, token.uid] };
    const node = getNode(graph, token.id);
    if(node.type==='discussion'){
      this.store.writeRun(row.id,reserved,'running');
      this.changed(row.id);
      return;
    }
    if(node.type==='approval'){
      try{
        this.store.transaction(()=>{
          this.humanRequests.openApproval(row,graph,reserved,token,node);
          this.store.writeRun(row.id,reserved,'running');
        });
      }catch(error){
        this.store.transaction(()=>this.completion.apply(row.id,graph,fail(graph,reserved,token.uid,message(error))));
      }
      this.changed(row.id);
      return;
    }
    if(node.type==='pool'){
      try{
        this.store.transaction(()=>this.pool.activate(row,graph,reserved,token,node));
      }catch(error){
        this.store.transaction(()=>this.completion.apply(row.id,graph,fail(graph,reserved,token.uid,message(error))));
      }
      this.changed(row.id);
      return;
    }
    if (node.type !== 'agent') {
      this.store.writeRun(row.id,reserved,'running');
      const operation=this.artifactFlow.finishControl(row,graph,reserved,token,node).catch(error=>{
        this.publish({type:'error',runId:row.id,message:message(error)});
      }).finally(()=>{
        this.controlWork.delete(row.id);
        this.schedule();
      });
      this.controlWork.set(row.id,operation);
      return;
    }
    const dispatch: DispatchRow = this.store.transaction(() => {
      const attempt = Number(this.store.db.prepare('SELECT coalesce(MAX(attempt),0) AS n FROM dispatches WHERE run_id=? AND token_id=?')
        .get(row.id, token.uid)?.n) + 1;
      const session = this.sessions.reserve(row,node);
      const dispatch: DispatchRow = { id: randomUUID(), run_id: row.id, node_key: node.id, token_id: token.uid, status: 'running',
        attempt, session_id: session.id, turn_kind: 'workflow', process_json: null, process_clean: 1, cleanup_error: null };
      dispatch.team_id=this.supervisors.bind(row.id,node,token.uid);
      this.store.db.prepare("UPDATE dispatches SET status='retried' WHERE run_id=? AND token_id=? AND status='retrying'").run(row.id, token.uid);
      this.store.db.prepare("INSERT INTO dispatches (id,run_id,token_id,node_key,attempt,status,started_at,session_id,team_id) VALUES (?,?,?,?,?,?,?,?,?)")
        .run(dispatch.id,row.id,token.uid,node.id,attempt,dispatch.status,this.store.timestamp(),session.id,dispatch.team_id);
      const rebound=this.supervisors.rebind(dispatch), meeting=this.meetings.pending(dispatch.team_id);
      if(rebound||meeting){
        dispatch.status='waiting';
        dispatch.wait_reason=this.channelFlow.channelWaitReason(dispatch)??(rebound?'delegation':'meeting');
        this.store.db.prepare("UPDATE dispatches SET status='waiting',wait_reason=? WHERE id=?").run(dispatch.wait_reason,dispatch.id);
      }
      this.store.writeRun(row.id, reserved, 'running');
      return dispatch;
    });
    this.dispatchEvent(dispatch,dispatch.status);
    this.changed(row.id);
    if(dispatch.status==='waiting')return;
    let request: AgentRequest;
    try {
      const step = prepare(graph, reserved, token);
      if (step.kind !== 'agent') throw Error('节点不支持派发。');
      request = step.request;
    } catch (error) {
      this.completion.complete(dispatch.id, { error: message(error) });
      return;
    }
    this.lastLaunch = 'work';
    this.turn.launchDispatch(dispatch, node, request);
  }

  complete(id:string,result:DispatchResult){return this.completion.complete(id,result);}
  async reviewTakeoverConfig(id:string){return (await this.turn.reviewTakeoverConfig(id)).review;}
  configureTakeover(id:string,mode:unknown,revision:unknown){return this.turn.configureTakeover(id,mode,revision);}
  takeover(id:string,prompt:string){return this.turn.takeover(id,prompt);}

  private track(id: string, operation: (signal: AbortSignal) => Promise<void>, onError: (error: unknown) => void, {discussionId,writer=false}:{discussionId?:string;writer?:boolean}={}) {
    if(writer)this.sharedWriter=id;
    const controller = new AbortController();
    const done = Promise.resolve().then(() => operation(controller.signal)).catch(onError).finally(() => {
      this.active.delete(id);
      if(!this.crashing){
        const dispatch=this.store.dispatch(id);
        if(dispatch?.turn_kind==='pool_item'&&this.store.transaction(()=>this.store.resumeCleanPoolItems(id))||
          dispatch?.turn_kind==='delegate'&&this.store.transaction(()=>this.store.resumeStaticDelegate(id))){
          this.dispatchEvent(dispatch!,'retried');
          this.changed(dispatch!.run_id);
        }
      }
      this.retryWaits.delete(id);
      if(this.sharedWriter===id)this.sharedWriter=undefined;
      if(!this.closed)this.maintenance.cleanWorktrees();
      if(discussionId)this.activeDiscussions.delete(discussionId);
      this.schedule();
    });
    this.active.set(id, { controller, done });
  }

  plan(input:Parameters<LegacyPlanning['plan']>[0]){return this.planningQueue.plan(input);}

  hasPlanningCapacity(){return this.planningQueue.hasPlanningCapacity();}

  schedulePlanning(){return this.planningQueue.schedulePlanning();}
  planningActive(id:string){return this.planningQueue.planningActive(id);}
  abortPlanning(id:string){return this.planningQueue.abortPlanning(id);}
  executePlanningTurn(cli:Cli,body:PromptInput,signal:AbortSignal,planningProcess:PlanningProcess,outputSchema:Record<string,unknown>){return this.planningQueue.executePlanningTurn(cli,body,signal,planningProcess,outputSchema);}
  getPlan(id:string,cancel=false){return this.planningQueue.getPlan(id,cancel);}

  async close(crash = false) {
    this.quota.close();
    this.crashing = crash;
    if(!crash)for(const id of this.store.runningIds())
      if(!this.store.db.prepare('SELECT 1 FROM publication_intents WHERE run_id=?').get(id))this.lifecycle.pause(id);
    this.closed = true;
    for (const active of this.active.values()) active.controller.abort();
    await Promise.allSettled([...this.active.values()].map(active => active.done));
    await Promise.allSettled([this.pumping,this.maintenance.cleanupJob,...this.controlWork.values()]);
    await this.runner.close?.();
  }
}
