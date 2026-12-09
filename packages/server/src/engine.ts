import { randomUUID } from 'node:crypto';
import { commit, createRun, fail, getNode, reserveDispatches, prepare, resume, schema, summarize, validateGraph } from '@weave/core';
import type { AgentNode, AgentRequest, Cli, Data, Graph, RunState, Token, Transition } from '@weave/core';
import { buildPrompt, cliCapabilities, cliIds, makeAdapter } from './runner.js';
import type { CliAdapter, PromptInput } from './runner.js';
import { TurnFiles } from './turn-files.js';
import { Providers } from './providers.js';
import { Sessions } from './sessions.js';
import type { SessionRow } from './sessions.js';
import type { WeaveEvent } from '@weave/core';
import { HttpError, Store } from './store.js';
import { stopRecordedProcess } from './process-tree.js';
import type { ProcessIdentity } from './process-tree.js';
import type { DispatchRow, RunRow } from './store.js';

type Plan = { id: string; cli: Cli; body: PromptInput; status: 'running' | 'done' | 'failed' | 'cancelled'; output?: Data; error?: string };
type Active = { controller: AbortController; done: Promise<void> };
export type Publish = (event: Record<string, unknown>) => void;

export class Engine {
  readonly sessions: Sessions;
  private readonly adapters: Map<Cli, CliAdapter>;
  private readonly active = new Map<string, Active>();
  private readonly plans = new Map<string, Plan>();
  private readonly queuedPlans = new Set<string>();
  private scheduled = false;
  private lastLaunch: 'work' | 'plan' = 'work';
  private closed = false;
  private crashing = false;

  constructor(readonly store: Store, readonly workspace: string, readonly maxCli: number,
    private readonly publish: Publish, readonly providers: Providers, readonly turnFiles: TurnFiles, timeoutOverride?: number) {
    this.sessions = new Sessions(store, workspace);
    this.adapters = new Map(cliIds.map(id => [id, makeAdapter(id, workspace, timeoutOverride)]));
  }

  async recover() {
    for (const dispatch of this.store.uncleanProcesses()) {
      const identity = JSON.parse(dispatch.process_json!) as ProcessIdentity;
      this.store.recordCleanup(dispatch.id, await stopRecordedProcess(identity));
    }
    this.turnFiles.sweep();
    this.store.db.prepare("UPDATE dispatches SET turn_directory=NULL WHERE turn_directory IS NOT NULL").run();
    this.store.recover(resume);
    for (const row of this.store.db.prepare("SELECT id FROM agent_sessions WHERE status='busy'").all())this.sessions.idle(String(row.id));
  }

  capabilities() { return Object.fromEntries(cliIds.map(id=>[id,cliCapabilities(id)])); }

  async detected() {
    const tools = await Promise.all(cliIds.map(async id => [id, (await this.adapters.get(id)!.detect()).installed] as const));
    return Object.fromEntries(tools);
  }

  view(id: string) {
    const row = this.store.run(id), state = this.store.state(row);
    const dispatches = this.store.dispatches(id), cleanup = this.blockedProcesses(row.workflow_id);
    return { id, workflowId: row.workflow_id, versionId: row.workflow_version_id, status: row.status,
      revision: row.revision, cleanup, reason: cleanup[0]?.reason ?? row.reason, failedNode: state.failedNode, count: state.count, goal: state.goal, material: state.material,
      outputs: state.outputs, missing: summarize(this.store.version(row.workflow_version_id), state).missing,
      active: dispatches.filter(dispatch => dispatch.status === 'running' && dispatch.turn_kind === 'workflow').map(dispatch => dispatch.node_key),
      interrupted: dispatches.filter(dispatch => dispatch.status === 'interrupted' && dispatch.turn_kind === 'workflow'), records: this.store.logs(id) };
  }

  private blockedProcesses(workflowId: string) {
    return this.store.db.prepare('SELECT d.id,d.node_key AS node,d.cleanup_error AS reason FROM dispatches d '+
      'JOIN runs r ON r.id=d.run_id WHERE r.workflow_id=? AND d.cleanup_error IS NOT NULL ORDER BY d.rowid')
      .all(workflowId) as {id:string; node:string; reason:string}[];
  }

  private assertProcessSafety(workflowId: string) {
    const blocked = this.blockedProcesses(workflowId)[0];
    if (blocked) throw new HttpError(409,blocked.reason);
  }

  confirmCleanup(id: string) {
    const row = this.store.transaction(() => {
      const dispatch = this.store.dispatch(id);
      if (!dispatch) throw new HttpError(404,'找不到派发。');
      if (!dispatch.cleanup_error || dispatch.status==='running' || this.active.has(id)) throw new HttpError(409,'此派发不等待人工确认。');
      const run=this.store.run(dispatch.run_id);
      this.store.recordCleanup(id,true);
      this.sessions.idle(dispatch.session_id);
      this.store.log(run.id,[{title:'人工确认残留进程已结束',output:JSON.stringify({dispatchId:id,node:dispatch.node_key,reason:dispatch.cleanup_error})}]);
      this.store.writeRun(run.id,this.store.state(run),run.status,run.reason===dispatch.cleanup_error?'已确认进程清理，可以重试。':run.reason);
      return run;
    });
    this.changed(row.id);
    this.schedule();
    return this.view(row.id);
  }

  start(workflowId: string) {
    this.assertProcessSafety(workflowId);
    const id = randomUUID();
    this.store.transaction(() => {
      const version = this.store.workflow(workflowId), graph = this.store.version(version.version_id);
      const issues = validateGraph(graph);
      if (issues.length) throw new HttpError(422, issues.map(issue => issue.message).join('\n'));
      if (!graph.goal.trim() || !graph.nodes.some(node => node.type === 'agent')) throw new HttpError(422, '请填写任务目标并添加 Agent。');
      if (graph.nodes.some(node => node.type === 'agent' && (!cliIds.includes(node.cli) || !node.prompt.trim()))) {
        throw new HttpError(422, '请为每个 Agent 选择 CLI 并填写任务。');
      }
      for (const node of graph.nodes) if (node.type === 'agent' && node.providerProfile) this.providers.load(node.providerProfile,node.cli);
      const state = createRun(graph);
      this.store.db.prepare("INSERT INTO runs (id,workflow_id,workflow_version_id,status,state_json,started_at) VALUES (?,?,?,'running',?,?)")
        .run(id, workflowId, version.version_id, JSON.stringify(state), this.store.timestamp());
    });
    this.changed(id);
    this.schedule();
    return this.view(id);
  }

  pause(id: string) {
    const cancelled = this.store.transaction(() => {
      const row = this.store.run(id);
      if (row.status !== 'running') return [];
      const dispatches = this.store.dispatches(id).filter(item => item.status === 'running');
      this.store.db.prepare("UPDATE dispatches SET status='cancelled',ended_at=? WHERE run_id=? AND status='running'").run(this.store.timestamp(), id);
      this.store.writeRun(id, resume(this.store.state(row)), 'paused', '运行已暂停');
      return dispatches;
    });
    for (const dispatch of cancelled) {
      this.active.get(dispatch.id)?.controller.abort();
      this.dispatchEvent(dispatch, 'cancelled');
    }
    this.changed(id);
    return this.view(id);
  }

  continue(id: string, retryId?: string, limit?: number) {
    this.assertProcessSafety(this.store.run(id).workflow_id);
    this.store.transaction(() => {
      const row = this.store.run(id);
      if (row.status !== 'paused') throw new HttpError(409, '只有暂停的运行可以继续。');
      const allDispatches = this.store.dispatches(id);
      const blocked = allDispatches.find(dispatch => dispatch.cleanup_error && (!retryId || dispatch.id === retryId));
      if (blocked) throw new HttpError(409, blocked.cleanup_error!);
      const interrupted = allDispatches.filter(dispatch => dispatch.status === 'interrupted' && dispatch.turn_kind === 'workflow');
      if (retryId) {
        if (!interrupted.some(dispatch => dispatch.id === retryId)) throw new HttpError(409, '此派发不可重试。');
        this.store.db.prepare("UPDATE dispatches SET status='retrying' WHERE id=?").run(retryId);
      } else if (interrupted.length) throw new HttpError(409, '请显式重试被中断的派发。');
      if (limit !== undefined) this.store.db.prepare('UPDATE runs SET budget_json=? WHERE id=?').run(JSON.stringify({ limit }), id);
      this.store.writeRun(id, resume(this.store.state(row)), 'running');
    });
    this.changed(id);
    this.schedule();
    return this.view(id);
  }

  private runGraph(row: RunRow): Graph {
    const graph = this.store.version(row.workflow_version_id);
    const budget = this.store.db.prepare('SELECT budget_json FROM runs WHERE id=?').get(row.id)?.budget_json;
    if (typeof budget === 'string') graph.limit = (JSON.parse(budget) as { limit: number }).limit;
    return graph;
  }

  private changed(id: string) { this.publish({ type: 'run', run: this.view(id) }); }
  private dispatchEvent(dispatch: DispatchRow, status: DispatchRow['status']) {
    this.publish({ type: 'dispatch', dispatch: { ...dispatch, status } });
  }
  private schedule() {
    if (this.scheduled || this.closed) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      if (!this.closed) this.pump();
    });
  }

  private pump() {
    if (this.lastLaunch !== 'plan') this.launchNextPlan();
    let operations = 0;
    for (const id of this.store.runningIds()) {
      while (operations++ < 100 && this.advance(id)) {}
      if (operations >= 100) { this.schedule(); break; }
    }
    while (this.launchNextPlan()) {}
  }

  private launchNextPlan(): boolean {
    const id = this.queuedPlans.values().next().value;
    if (!id || this.active.size >= this.maxCli) return false;
    this.queuedPlans.delete(id);
    this.lastLaunch = 'plan';
    this.launchPlan(this.plans.get(id)!);
    return true;
  }

  private advance(id: string): boolean {
    const row = this.store.run(id);
    if (row.status !== 'running') return false;
    const graph = this.runGraph(row), state = this.store.state(row);
    const cleanup = this.blockedProcesses(row.workflow_id)[0];
    if (cleanup) {
      if (!state.running.length) {
        this.store.writeRun(id,state,'paused',cleanup.reason);
        this.changed(id);
      }
      return false;
    }
    const blocked = new Set(this.store.dispatches(id).filter(dispatch => dispatch.status === 'interrupted' && dispatch.turn_kind === 'workflow').map(dispatch => dispatch.token_id));
    // Apply core's queue ordering and reservations, then take the first eligible slot.
    const eligible = { ...state, queue: state.queue.filter(token => !blocked.has(token.uid)) };
    const { tokens: candidates } = reserveDispatches(graph, eligible);
    const token = candidates.find(token => {
      const node = getNode(graph, token.id);
      if (node.type !== 'agent') return true;
      if (this.active.size >= this.maxCli) return false;
      const session = this.sessions.select(row, node);
      return !session || !this.sessions.busy(session.id);
    });
    if (token) {
      this.reserve(row, graph, state, token);
      return true;
    }
    if (state.running.length || candidates.length) return false;
    const summary = summarize(graph, state);
    const reason = state.failure ?? (blocked.size ? '请重试被中断的派发。' : summary.pending ? '已到执行上限，请调整上限' : null);
    this.store.transaction(() => {
      this.store.writeRun(id, state, reason ? 'paused' : 'done', reason);
      if (!reason) this.logFinished(id, state, graph);
    });
    this.changed(id);
    return false;
  }

  private logFinished(id: string, state: RunState, graph: Graph) {
    const { outputs, missing } = summarize(graph, state);
    if (missing) this.store.log(id, [{ title: '汇合等待', output: missing }]);
    if (outputs.length) this.store.log(id, [{ title: '最终输出', output: outputs.at(-1)! }]);
  }

  private reserve(row: RunRow, graph: Graph, state: RunState, token: Token) {
    const reserved = { ...state, running: [...state.running, token.uid] };
    const node = getNode(graph, token.id);
    if (node.type !== 'agent') {
      this.store.transaction(() => {
        let transition: Transition;
        try { transition = commit(graph, reserved, token.uid); }
        catch (error) { transition = fail(graph, reserved, token.uid, message(error)); }
        this.apply(row.id, graph, transition);
      });
      this.cancelInactive(row.id);
      this.changed(row.id);
      return;
    }
    const dispatch: DispatchRow = this.store.transaction(() => {
      const attempt = Number(this.store.db.prepare('SELECT coalesce(MAX(attempt),0) AS n FROM dispatches WHERE run_id=? AND token_id=?')
        .get(row.id, token.uid)?.n) + 1;
      const session = this.sessions.reserve(row,node);
      const dispatch: DispatchRow = { id: randomUUID(), run_id: row.id, node_key: node.id, token_id: token.uid, status: 'running',
        attempt, session_id: session.id, turn_kind: 'workflow', process_json: null, process_clean: 1, cleanup_error: null };
      this.store.db.prepare("UPDATE dispatches SET status='retried' WHERE run_id=? AND token_id=? AND status='retrying'").run(row.id, token.uid);
      this.store.db.prepare("INSERT INTO dispatches (id,run_id,token_id,node_key,attempt,status,started_at,session_id) VALUES (?,?,?,?,?,'running',?,?)")
        .run(dispatch.id, row.id, token.uid, node.id, attempt, this.store.timestamp(),session.id);
      this.store.writeRun(row.id, reserved, 'running');
      return dispatch;
    });
    this.dispatchEvent(dispatch, 'running');
    this.changed(row.id);
    let request: AgentRequest;
    try {
      const step = prepare(graph, reserved, token);
      if (step.kind !== 'agent') throw Error('节点不支持派发。');
      request = step.request;
    } catch (error) {
      this.complete(dispatch.id, { error: message(error) });
      return;
    }
    this.lastLaunch = 'work';
    this.launchDispatch(dispatch, node, request);
  }

  private apply(id: string, graph: Graph, transition: Transition) {
    if (!transition.applied) throw Error('未保留的令牌。');
    const { state, log } = transition;
    this.store.writeRun(id, state, state.goalReached ? 'done' : 'running');
    this.store.log(id, log);
    if (state.goalReached) {
      this.store.db.prepare("UPDATE dispatches SET status='cancelled',ended_at=? WHERE run_id=? AND status IN ('running','interrupted','retrying')")
        .run(this.store.timestamp(), id);
      this.logFinished(id, state, graph);
    }
  }

  complete(id: string, result: { output: Data } | { error: string }): boolean {
    if (this.closed) return false;
    const outcome = this.store.transaction(() => {
      const dispatch = this.store.dispatch(id);
      if (!dispatch || dispatch.status !== 'running' || dispatch.turn_kind !== 'workflow') return null;
      const row = this.store.run(dispatch.run_id);
      if (row.status !== 'running') return null;
      const state = this.store.state(row), graph = this.runGraph(row);
      let transition: Transition, status: DispatchRow['status'] = 'failed';
      if ('error' in result) transition = fail(graph, state, dispatch.token_id, result.error);
      else {
        try { transition = commit(graph, state, dispatch.token_id, result.output); status = 'done'; }
        catch (error) { transition = fail(graph, state, dispatch.token_id, message(error)); }
      }
      if (!transition.applied) return null;
      this.store.db.prepare('UPDATE dispatches SET status=?,ended_at=? WHERE id=?').run(status, this.store.timestamp(), id);
      this.apply(row.id, graph, transition);
      this.sessions.idle(dispatch.session_id);
      return { dispatch, status };
    });
    if (!outcome) return false;
    this.dispatchEvent(outcome.dispatch, outcome.status);
    this.cancelInactive(outcome.dispatch.run_id);
    this.changed(outcome.dispatch.run_id);
    this.schedule();
    return true;
  }

  private cancelInactive(id: string) {
    for (const dispatch of this.store.dispatches(id)) {
      const active = this.active.get(dispatch.id);
      if (active && dispatch.status === 'cancelled' && !active.controller.signal.aborted) {
        active.controller.abort();
        this.dispatchEvent(dispatch, 'cancelled');
      }
    }
  }

  private emitTurnEvent(dispatch: DispatchRow, seq: number, event: WeaveEvent) {
    this.sessions.record(dispatch, seq, event);
    this.publish({ type: 'output', runId: dispatch.run_id, dispatchId: dispatch.id, sessionId: dispatch.session_id, seq, event });
  }

  private async execute(cli: Cli, body: PromptInput, signal: AbortSignal, dispatch?: DispatchRow,
    node?: AgentNode, freeText?: string): Promise<Data> {
    const session = dispatch?.session_id ? this.sessions.get(dispatch.session_id) : undefined;
    const profile = node?.providerProfile ? this.providers.load(node.providerProfile, cli) : undefined;
    const directory=dispatch&&profile?.kind==='anthropic'?this.turnFiles.create():undefined;
    try {
    if(directory&&dispatch)this.store.db.prepare('UPDATE dispatches SET turn_directory=? WHERE id=?').run(directory,dispatch.id);
    const turn = this.adapters.get(cli)!.startTurn({ prompt: freeText ?? buildPrompt(body),
      cwd: this.workspace, env: {}, signal, turnDirectory:directory, planning: body.planning, model: node?.model, profile,
      sessionId: session?.cli_session_id ?? undefined, structured: freeText === undefined,
      ...(dispatch ? {
        onProcess: identity => this.store.recordProcess(dispatch.id, identity),
        onCleanup: clean => {
          if (!this.crashing) {
            this.store.recordCleanup(dispatch.id, clean);
            this.sessions.idle(dispatch.session_id);
          }
        },
      } : {}),
    });
    let output: Data | undefined, sequence = dispatch ? this.sessions.sequence(dispatch.id) : 0, bytes = 0, truncated = false;
    for await (const event of turn) {
      if (event.kind === 'result') { output = event.output; continue; }
      if (this.closed || signal.aborted || !dispatch) continue;
      if (event.kind === 'session' && dispatch.session_id) this.sessions.updateCliId(dispatch.session_id,event.cliSessionId);
      const serialized = JSON.stringify(event), size = Buffer.byteLength(serialized);
      if (bytes + size > 512 * 1024 || sequence >= 500) {
        if (!truncated) this.emitTurnEvent(dispatch,++sequence,{kind:'truncated',text:'本回合事件已达到记录上限。'});
        truncated = true;
        if(event.kind==='turn_end')this.emitTurnEvent(dispatch,++sequence,event);
        continue;
      }
      bytes += Math.min(size, 16384);
      this.emitTurnEvent(dispatch,++sequence,size<=16384?event:{
        kind:'truncated',text:'单条 '+event.kind+' 事件过长：'+serialized.slice(0,4000),
      });
    }
    if (!output) throw Error('CLI 未返回结果。');
    return output;
    } finally {
      if(directory&&dispatch&&!this.crashing){
        this.turnFiles.remove(directory);
        this.store.db.prepare('UPDATE dispatches SET turn_directory=NULL WHERE id=?').run(dispatch.id);
      }
    }
  }

  async takeover(id: string, prompt: string) {
    this.assertProcessSafety(this.sessions.get(id).workflow_id);
    if (!prompt.trim() || prompt.length > 24000) throw new HttpError(400,'请输入有效的对话内容。');
    if (this.active.size >= this.maxCli) throw new HttpError(409,'本机 CLI 并发槽位已满，请稍后继续。');
    const { dispatch, node } = this.store.transaction(() => {
      const session = this.sessions.get(id);
      if (!this.sessions.canTakeOver(session)) throw new HttpError(409,'任务执行中不可接管，或此会话尚无可恢复的 CLI ID。');
      const row = this.store.run(session.run_id), graph = this.runGraph(row), node = getNode(graph,session.node_key);
      if (node.type!=='agent') throw new HttpError(409,'此节点没有可恢复的 Agent。');
      if (node.providerProfile) this.providers.load(node.providerProfile,node.cli);
      const dispatch: DispatchRow = { id:randomUUID(), run_id:row.id, token_id:randomUUID(), node_key:node.id,
        session_id:session.id, attempt:1, status:'running', turn_kind:'takeover', process_json:null,process_clean:1,cleanup_error:null };
      this.store.db.prepare("INSERT INTO dispatches (id,run_id,token_id,node_key,session_id,attempt,status,started_at,turn_kind) VALUES (?,?,?,?,?,1,'running',?,'takeover')")
        .run(dispatch.id,row.id,dispatch.token_id,node.id,session.id,this.store.timestamp());
      this.store.db.prepare("UPDATE agent_sessions SET status='busy' WHERE id=?").run(session.id);
      return {dispatch,node};
    });
    this.dispatchEvent(dispatch,'running');
    this.track(dispatch.id,async signal=>{
      let status: DispatchRow['status']='done';
      try{await this.execute(node.cli,{task:prompt,fields:[],inputs:{},round:1},signal,dispatch,node,prompt)}
      catch(error){
        status='failed';
        if(!this.closed)this.emitTurnEvent(dispatch,this.sessions.sequence(dispatch.id)+1,{kind:'error',text:message(error)});
      }
      if(this.closed)return;
      this.store.transaction(()=>{
        this.store.db.prepare("UPDATE dispatches SET status=?,ended_at=? WHERE id=? AND status='running'")
          .run(status,this.store.timestamp(),dispatch.id);
        this.sessions.idle(dispatch.session_id);
      });
      this.dispatchEvent(dispatch,status);
    },error=>this.publish({type:'error',runId:dispatch.run_id,message:message(error)}));
    return dispatch;
  }

  private track(id: string, operation: (signal: AbortSignal) => Promise<void>, onError: (error: unknown) => void) {
    const controller = new AbortController();
    const done = Promise.resolve().then(() => operation(controller.signal)).catch(onError).finally(() => {
      this.active.delete(id);
      this.schedule();
    });
    this.active.set(id, { controller, done });
  }

  private launchDispatch(dispatch: DispatchRow, node: AgentNode, request: AgentRequest) {
    this.track(dispatch.id, async signal => {
      let result: { output: Data } | { error: string };
      try {
        const body = { task: node.prompt, fields: schema(node), ...request, stream: node.delivery === 'stream' };
        const existing = this.sessions.get(dispatch.session_id!).cli_session_id;
        let output: Data;
        try { output = await this.execute(node.cli,body,signal,dispatch,node); }
        catch (error) {
          const reason=message(error);
          if (!this.closed) this.emitTurnEvent(dispatch,this.sessions.sequence(dispatch.id)+1,{kind:'error',text:reason});
          if (!existing || signal.aborted || node.resumeFailure !== 'fresh' ||
            !/session.*not found|no conversation found|thread.*not found|no session found|找不到.*会话/i.test(reason)) throw error;
          this.sessions.updateCliId(dispatch.session_id!,null);
          output = await this.execute(node.cli,body,signal,dispatch,node);
        }
        result = { output };
      } catch (error) { result = { error: message(error) }; }
      this.complete(dispatch.id, result);
    }, error => this.publish({ type: 'error', runId: dispatch.run_id, message: message(error) }));
  }

  plan(input: { id: string; cli: Cli; body: PromptInput }): Plan {
    const existing = this.plans.get(input.id);
    if (existing) {
      if (existing.cli !== input.cli || JSON.stringify(existing.body) !== JSON.stringify(input.body)) throw new HttpError(409, '此作业绑定了其他输入。');
      return existing;
    }
    if (this.queuedPlans.size >= 20) throw new HttpError(429, '编排队列已满。');
    if (this.plans.size >= 100) {
      for (const [id, plan] of this.plans) if (plan.status !== 'running') { this.plans.delete(id); break; }
    }
    const plan: Plan = { ...input, status: 'running' };
    this.plans.set(plan.id, plan);
    this.queuedPlans.add(plan.id);
    this.schedule();
    return plan;
  }

  getPlan(id: string, cancel = false): Plan {
    const plan = this.plans.get(id);
    if (!plan) throw new HttpError(404, '找不到编排作业。');
    if (cancel && plan.status === 'running') {
      this.queuedPlans.delete(id);
      this.active.get('plan:'+id)?.controller.abort();
      plan.status = 'cancelled';
      plan.error = '本次编排已取消。';
    }
    return plan;
  }

  private launchPlan(plan: Plan) {
    this.track('plan:'+plan.id, async signal => {
      const output = await this.execute(plan.cli, plan.body, signal);
      if (!signal.aborted) { plan.status = 'done'; plan.output = output; }
    }, error => {
      if (plan.status === 'running') { plan.status = 'failed'; plan.error = message(error); }
    });
  }

  async close(crash = false) {
    this.crashing = crash;
    if (!crash) for (const id of this.store.runningIds()) this.pause(id);
    this.closed = true;
    for (const active of this.active.values()) active.controller.abort();
    await Promise.allSettled([...this.active.values()].map(active => active.done));
  }
}
function message(error: unknown): string { return (error instanceof Error ? error.message : String(error)).slice(0, 1800); }
