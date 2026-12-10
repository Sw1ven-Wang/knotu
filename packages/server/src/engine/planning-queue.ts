import type { Cli, Data } from '@weave/core';
import type { PromptInput } from '../runner.js';
import { HttpError } from '../store.js';
import type { EngineRuntime } from './runtime.js';
import type { PlanningProcess } from './turn-executor.js';
import { message } from './runtime.js';

type Plan = { id: string; cli: Cli; body: PromptInput; status: 'running' | 'done' | 'failed' | 'cancelled'; output?: Data; error?: string };

export class LegacyPlanning {
  private readonly plans = new Map<string, Plan>();
  private readonly queuedPlans = new Set<string>();

  constructor(private readonly ctx: Pick<EngineRuntime,
    | 'active' | 'clis' | 'lastLaunch' | 'maxCli' | 'planning' | 'publish' | 'runner' | 'schedule'
    | 'track' | 'turn'
  >) {}

  launchNextPlan(): boolean {
    if (this.ctx.active.size >= this.ctx.maxCli) return false;
    const turn = this.ctx.planning.claimQueued();
    if (turn) {
      this.ctx.lastLaunch = 'plan';
      this.ctx.track('planning:'+turn.id, signal => this.ctx.planning.run(turn,signal), error =>
        this.ctx.publish({ type:'error',message:message(error) }));
      return true;
    }
    const id = this.queuedPlans.values().next().value;
    if (!id) return false;
    this.queuedPlans.delete(id);
    this.ctx.lastLaunch = 'plan';
    this.launchPlan(this.plans.get(id)!);
    return true;
  }

  plan(input: { id: string; cli: Cli; body: PromptInput }): Plan {
    const existing = this.plans.get(input.id);
    if (existing) {
      if (existing.cli !== input.cli || JSON.stringify(existing.body) !== JSON.stringify(input.body)) throw new HttpError(409, '此作业绑定了其他输入。');
      return existing;
    }
    this.ctx.clis.assertEnabled(input.cli);
    if (!this.hasPlanningCapacity()) throw new HttpError(429, '编排队列已满。');
    if (this.plans.size >= 100) {
      for (const [id, plan] of this.plans) if (plan.status !== 'running') { this.plans.delete(id); break; }
    }
    const plan: Plan = { ...input, status: 'running' };
    this.plans.set(plan.id, plan);
    this.queuedPlans.add(plan.id);
    this.ctx.schedule();
    return plan;
  }

  hasPlanningCapacity() { return this.queuedPlans.size + this.ctx.planning.pendingCount() < 20; }

  schedulePlanning() { this.ctx.schedule(); }

  planningActive(id: string) { return this.ctx.active.has('planning:'+id); }

  abortPlanning(id: string) { this.ctx.active.get('planning:'+id)?.controller.abort(); }

  executePlanningTurn(cli: Cli, body: PromptInput, signal: AbortSignal, planningProcess: PlanningProcess, outputSchema:Record<string,unknown>) {
    return this.ctx.turn.executeWithBackoff(cli,body,signal,{planningProcess,outputSchema});
  }

  getPlan(id: string, cancel = false): Plan {
    const plan = this.plans.get(id);
    if (!plan) throw new HttpError(404, '找不到编排作业。');
    if (cancel && plan.status === 'running') {
      this.queuedPlans.delete(id);
      this.ctx.active.get('plan:'+id)?.controller.abort();
      plan.status = 'cancelled';
      plan.error = '本次编排已取消。';
    }
    return plan;
  }

  private launchPlan(plan: Plan) {
    this.ctx.track('plan:'+plan.id, async signal => {
      this.ctx.clis.assertEnabled(plan.cli);
      const installed=this.ctx.clis.enabled.filter(cli=>this.ctx.runner.available(cli));
      const output = await this.ctx.turn.executeWithBackoff(plan.cli, {...plan.body,inputs:{...plan.body.inputs,installed}}, signal);
      if (Object.keys(output).length!==1||typeof output.reply!=='string')
        throw new HttpError(422,'旧接口禁止返回工作流补丁，仅支持文本回复。');
      if (!signal.aborted) { plan.status = 'done'; plan.output = output; }
    }, error => {
      if (plan.status === 'running') { plan.status = 'failed'; plan.error = message(error); }
    });
  }
}
