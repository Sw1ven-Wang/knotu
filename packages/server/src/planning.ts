import { planningSchema } from './planning-schema.js';
import { randomUUID } from 'node:crypto';
import { compilePlan, diffGraphs, dynamicTeamGraph, PlanPatchError, samePlanValue, validatePlan } from '@knotu/core';
import type { Cli, CompilePlanEnv, Data, Graph, Json } from '@knotu/core';
import { planningExcerpt } from './cli-environment.js';
import type { Engine, Publish } from './engine.js';
import { graphFrom } from './graph.js';
import { mergePlanningGraph } from './planning-merge.js';
import { acceptIntent, assertApprovalIntent, assertPlanBounds, driver, parsePlanningOutput, PlanningInputError, planningInstructions, planningKeys, planningText } from './planning-protocol.js';
import type { Intent, OutputStage, PlanningOutput, Restatement } from './planning-protocol.js';
import type { ProcessIdentity } from './execution-runner.js';
import { adapters } from './adapters/index.js';
import { cliIds, PlanningAnswerError } from './runner.js';
import { HttpError } from './store.js';
import { inspectTeam, staticTeamDraft } from './team-template.js';
import { teamReleaseIssues } from './team-release.js';

type Stage = 'collecting' | 'awaiting_intent' | 'drafting' | 'awaiting_structure' | 'confirmed' | 'abandoned';
type Session = {
  id: string; workflow_id: string; base_version_id: string; stage: Stage; revision: number; clarify_rounds: number;
  driver_cli: Cli | 'auto'; restatement_json: string | null; accepted_intent_rev: number | null; intent_json: string | null;
  draft_graph_json: string | null; draft_revision: number | null; active_turn_id: string | null;
  confirmed_version_id: string | null; confirmed_from_revision: number | null; updated_at: string;
  template_seed_json:string|null;
};
type Request = { kind: 'message' | 'intent' | 'retry-plan'; text?: string; skipClarify?: boolean; cli?: Cli | 'auto'; overrides?: unknown; approval?: unknown };
type TurnOutput = PlanningOutput & { merged?: true };
type StoredOutput=TurnOutput|{stage:'completion';completion:PlanningInputError['completion']};
type Turn = {
  id: string; session_id: string; input_revision: number; request_key: string; request_json: string; cli: Cli;
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted' | 'conflict';
  output_json: string | null; stashed_draft_json: string | null; error: string | null; process_json: string | null;
  initial_answer_json:string|null; repair_answer_json:string|null;
  repair_count: number; created_at: string;
};

const parse = <T>(value: string): T => JSON.parse(value) as T;
const read = <T>(value: string | null): T | null => value === null ? null : parse<T>(value);
const detail = (error: unknown) => planningExcerpt(error instanceof Error ? error.message : '规划回合失败。',1500).text;
const answerLimit = 16*1024;

function repairFeedback(error:unknown, fallbackPath:string, fallbackValue:unknown) {
  const issue = error instanceof PlanPatchError ? error : undefined;
  const value = issue ? issue.value : fallbackValue;
  return { message:detail(error), path:issue?.path ?? fallbackPath,
    value:planningExcerpt(typeof value==='string'?value:JSON.stringify(value)??'(省略)',1024).text };
}
const invalidRevision = () => new HttpError(409,'规划已在其他回合或页面更新，请重新加载。');
const closed = (stage: Stage) => stage === 'confirmed' || stage === 'abandoned';
const cleanupError = '无法确认旧规划 CLI 进程已停止，请结束该进程后重试。';

export class Planning {
  constructor(private readonly engine: Engine, private readonly publish: Publish) {}

  private get store() { return this.engine.store; }

  private session(workflowId: string, sessionId?: string): Session | undefined {
    return (sessionId
      ? this.store.db.prepare('SELECT * FROM planning_sessions WHERE workflow_id=? AND id=?').get(workflowId,sessionId)
      : this.store.db.prepare('SELECT * FROM planning_sessions WHERE workflow_id=? ORDER BY rowid DESC LIMIT 1').get(workflowId)) as Session | undefined;
  }

  private requireSession(workflowId: string, sessionId: unknown) {
    const session = this.session(workflowId,planningText(sessionId,'规划会话 ID',100));
    if (!session) throw new HttpError(404,'找不到规划会话。');
    return session;
  }

  private turn(id: string): Turn {
    return this.store.db.prepare('SELECT * FROM planning_turns WHERE id=?').get(id) as Turn;
  }

  private viewTurn(turn: Turn) {
    const { text, skipClarify, kind } = parse<Request>(turn.request_json);
    const output = read<StoredOutput>(turn.output_json);
    return {
      id: turn.id, requestKey: turn.request_key, inputRevision: turn.input_revision, cli: turn.cli,
      status: turn.status, input: { kind, text, skipClarify }, output, error: turn.error,
      stashedDraft: read<Graph>(turn.stashed_draft_json), cleanupRequired: turn.process_json !== null &&
        turn.status !== 'running', repairCount: turn.repair_count, createdAt: turn.created_at,
    };
  }

  private view(session: Session, beforeTurnId?: string, diagnosticTurnId?: string) {
    const draft = read<Graph>(session.draft_graph_json);
    const base = draft ? this.store.version(session.base_version_id) : null;
    const diff = base && draft ? diffGraphs(base,draft) : null;
    const before = beforeTurnId === undefined ? undefined :
      this.store.db.prepare('SELECT rowid FROM planning_turns WHERE session_id=? AND id=?').get(session.id,beforeTurnId)?.rowid;
    if (beforeTurnId !== undefined && before === undefined) throw new HttpError(404,'找不到规划历史游标。');
    const turns = (before === undefined ?
      this.store.db.prepare('SELECT * FROM planning_turns WHERE session_id=? ORDER BY rowid DESC LIMIT 31').all(session.id) :
      this.store.db.prepare('SELECT * FROM planning_turns WHERE session_id=? AND rowid<? ORDER BY rowid DESC LIMIT 31').all(session.id,before)) as Turn[];
    return {
      id: session.id, workflowId: session.workflow_id, baseVersionId: session.base_version_id,
      previousSessionId:this.store.db.prepare(`SELECT id FROM planning_sessions WHERE workflow_id=? AND
        rowid < (SELECT rowid FROM planning_sessions WHERE id=?) ORDER BY rowid DESC LIMIT 1`).get(session.workflow_id,session.id)?.id??null,
      stage: session.stage, revision: session.revision, clarifyRounds: session.clarify_rounds,
      driverCli: session.driver_cli, restatement: read<Restatement>(session.restatement_json),
      acceptedIntentRevision: session.accepted_intent_rev, intent: read<Intent>(session.intent_json),
      draft, draftRevision: session.draft_revision, diff,
      removed: base && diff ? {
        nodes:base.nodes.filter(node=>diff.nodes.removed.includes(node.id)).map(({id,name,type,x,y})=>({id,name,type,x,y})),
        edges:base.edges.filter(edge=>diff.edges.removed.includes(edge.id)).map(({from,to})=>({from,to})),
        channels:base.channels?.filter(channel=>diff.channels.removed.includes(channel.id)).map(({from,to})=>({from,to})),
      } : null,
      activeTurnId: session.active_turn_id, confirmedVersionId: session.confirmed_version_id,
      updatedAt: session.updated_at, beforeTurnId: turns[30] ? turns[29].id : null,
      turns: turns.slice(0,30).reverse().map(turn => ({
        ...this.viewTurn(turn),
        ...(turn.id===diagnosticTurnId ? { diagnostics:{ initial:read(turn.initial_answer_json), repair:read(turn.repair_answer_json) } } : {}),
      })),
    };
  }

  private changed(session: Session) {
    this.publish({ type: 'planning', workflowId: session.workflow_id, sessionId: session.id, revision: session.revision });
  }

  get(workflowId: string, sessionId?: string, beforeTurnId?: string, diagnosticTurnId?: string) {
    this.store.workflow(workflowId);
    const session = sessionId === undefined ? this.session(workflowId) : this.requireSession(workflowId,sessionId);
    return session ? this.view(session,beforeTurnId,diagnosticTurnId) : null;
  }

  create(workflowId: string, data: Record<string,unknown>) {
    planningKeys(data,['driverCli','versionId'],'新规划会话');
    const driverCli = driver(data.driverCli ?? 'auto');
    const session = this.store.transaction(() => {
      const version = this.store.workflow(workflowId).version_id;
      if (data.versionId !== undefined && data.versionId !== version) throw new HttpError(409,'工作流版本已更新。');
      const current = this.session(workflowId);
      if (current && !closed(current.stage)) return current;
      this.assertNoRetainedProcess(workflowId);
      const id = randomUUID();
      this.store.db.prepare(`INSERT INTO planning_sessions
        (id,workflow_id,base_version_id,stage,driver_cli,updated_at) VALUES (?,?,?,'collecting',?,?)`)
        .run(id,workflowId,version,driverCli,this.store.timestamp());
      return this.requireSession(workflowId,id);
    });
    this.changed(session);
    return this.view(session);
  }

  extractTeam(runId:string){
    const run=this.store.run(runId),workflowId=run.workflow_id;
    const session=this.store.transaction(()=>{
      const existing=this.session(workflowId);
      if(existing&&!closed(existing.stage))throw new HttpError(409,'请先结束或放弃当前规划，再提取团队。');
      this.assertNoRetainedProcess(workflowId);
      const restatement=inspectTeam(this.store,runId,this.environment(Boolean(run.base_sha)).enabledClis);
      const id=randomUUID(),version=this.store.workflow(workflowId).version_id;
      this.store.db.prepare(`INSERT INTO planning_sessions
        (id,workflow_id,base_version_id,stage,driver_cli,restatement_json,template_seed_json,updated_at)
        VALUES (?,?,?,'awaiting_intent','auto',?,?,?)`)
        .run(id,workflowId,version,JSON.stringify(restatement),JSON.stringify(restatement.roles.map(role=>role.id)),this.store.timestamp());
      this.store.db.prepare(`INSERT INTO planning_turns
        (id,session_id,input_revision,request_key,request_json,cli,status,output_json,created_at)
        VALUES (?,?,0,'template',?,?,'done',?,?)`)
        .run(randomUUID(),id,JSON.stringify({kind:'message',text:'提取团队模板'}),restatement.roles[0].cli,
          JSON.stringify({stage:'restate',restatement}),this.store.timestamp());
      return this.requireSession(workflowId,id);
    });
    this.changed(session);
    return this.view(session);
  }

  private expect(session: Session, revision: unknown) {
    if (session.revision !== revision || closed(session.stage)) throw invalidRevision();
  }

  async input(workflowId: string, data: Record<string,unknown>) {
    planningKeys(data,['sessionId','expectedRevision','requestKey','text','skipClarify','cli','humanApproval'],'规划输入');
    if (data.skipClarify !== undefined && typeof data.skipClarify !== 'boolean') throw new HttpError(400,'跳过澄清设置无效。');
    const request: Request = {
      kind: data.text === undefined && data.skipClarify !== true ? 'retry-plan' : 'message',
      text: data.text === undefined ? undefined : planningText(data.text,'规划输入'),
      skipClarify: data.skipClarify === true ? true : undefined,
      cli: data.cli === undefined ? undefined : driver(data.cli),
      ...(data.humanApproval===undefined?{}:{overrides:{humanApproval:data.humanApproval}}),
    };
    if(request.overrides&&request.kind!=='retry-plan')throw new HttpError(400,'仅重试草稿时可调整人工审批策略。');
    return this.enqueue(workflowId,data,request);
  }

  async confirmIntent(workflowId: string, data: Record<string,unknown>) {
    planningKeys(data,['sessionId','expectedRevision','requestKey','overrides','approval','cli'],'意图确认');
    return this.enqueue(workflowId,data,{
      kind: 'intent', overrides: data.overrides, approval: data.approval, cli: data.cli === undefined ? undefined : driver(data.cli),
    });
  }

  private async enqueue(workflowId: string, data: Record<string,unknown>, request: Request) {
    const requestKey = planningText(data.requestKey,'请求 ID',100);
    const requested = this.requireSession(workflowId,data.sessionId);
    await this.cleanRetainedProcesses(workflowId);
    const gitWorkspace = Boolean(await this.engine.worktrees.baseline());
    const { session, turn } = this.store.transaction(() => {
      const session = this.requireSession(workflowId,requested.id);
      const repeated = this.store.db.prepare('SELECT * FROM planning_turns WHERE session_id=? AND request_key=?')
        .get(session.id,requestKey) as Turn | undefined;
      if (repeated) {
        if (repeated.input_revision-1 !== data.expectedRevision || !samePlanValue(parse(repeated.request_json),request))
          throw new HttpError(409,'此请求 ID 已绑定其他规划输入。');
        return { session, turn: repeated };
      }
      this.expect(session,data.expectedRevision);
      if (session.active_turn_id) throw new HttpError(409,'已有活动规划回合。');
      this.assertNoRetainedProcess(workflowId);
      const env = this.environment(gitWorkspace);
      const choice = request.cli ?? session.driver_cli;
      const cli = choice === 'auto' ? env.enabledClis[0] : choice;
      if (!cli || !env.enabledClis.includes(cli)) throw new HttpError(422,'所选规划 CLI 未启用或未安装。');
      const revision = session.revision+1, id = randomUUID();
      if (request.kind === 'intent') {
        if (session.stage !== 'awaiting_intent' || !session.restatement_json) throw new HttpError(409,'请先取得并查看复述。');
        const intent = acceptIntent(parse(session.restatement_json),request.overrides,request.approval,env);
        if(session.template_seed_json||intent.restatement.execution==='dynamic'){
          const baseVersion=this.store.workflow(workflowId).version_id;
          if(baseVersion!==session.base_version_id)throw invalidRevision();
          const {goal,roles,bounds,acceptance,deliverable}=intent.restatement;
          if(session.template_seed_json&&!samePlanValue(parse(session.template_seed_json),roles.map(role=>role.id)))
            throw new HttpError(422,'已提取的固定成员需要在草稿中调整。');
          const draft=session.template_seed_json?staticTeamDraft(intent):dynamicTeamGraph({
            goal,supervisor:roles[0].cli,reviewer:intent.authorization.teamWriter?(roles.find(role=>role.permission==='read-only')??roles[0]).cli:undefined,
            allowedClis:[...new Set(roles.map(role=>role.cli))],limit:bounds.limit,
            acceptance,deliverable,maxReworks:bounds.maxReworks,
          });
          draft.uid=workflowId;
          if(intent.restatement.humanApproval==='before-publish')this.addTeamApproval(draft);
          this.assertDraft(draft,this.store.version(baseVersion),intent,env);
          this.store.db.prepare(`UPDATE planning_sessions SET stage='awaiting_structure',revision=?,accepted_intent_rev=?,
            intent_json=?,restatement_json=?,draft_graph_json=?,draft_revision=?,updated_at=? WHERE id=?`)
            .run(revision,revision,JSON.stringify(intent),JSON.stringify(intent.restatement),JSON.stringify(draft),revision,this.store.timestamp(),session.id);
          this.store.db.prepare(`INSERT INTO planning_turns
            (id,session_id,input_revision,request_key,request_json,cli,status,output_json,created_at)
            VALUES (?,?,?,?,?,?,'done',?,?)`)
            .run(id,session.id,revision,requestKey,JSON.stringify(request),cli,
              JSON.stringify({stage:'plan',change:{},notes:session.template_seed_json?'请补全固定成员的任务，再确认结构。':'运行时由主管招募成员；请在画布中确认团队权限和交付路径。'}),
              this.store.timestamp());
          return {session:this.requireSession(workflowId,session.id),turn:this.turn(id)};
        }
        this.store.db.prepare(`UPDATE planning_sessions SET stage='drafting',accepted_intent_rev=?,intent_json=?,restatement_json=? WHERE id=?`)
          .run(revision,JSON.stringify(intent),JSON.stringify(intent.restatement),session.id);
      } else if (request.kind === 'retry-plan') {
        if (session.stage !== 'drafting' || !session.intent_json) throw new HttpError(409,'当前没有可重试的草稿生成回合。');
        if(request.overrides){
          const latest=this.store.db.prepare('SELECT output_json FROM planning_turns WHERE session_id=? ORDER BY rowid DESC LIMIT 1').get(session.id);
          const output=latest?.output_json?parse<StoredOutput>(String(latest.output_json)):null;
          if(output?.stage!=='completion'||output.completion.code!=='incomplete-human-approval')
            throw new HttpError(409,'当前草稿没有待补全的审批策略。');
          const current=parse<Intent>(session.intent_json);
          const intent=acceptIntent(current.restatement,request.overrides,current.authorization,env);
          this.store.db.prepare('UPDATE planning_sessions SET accepted_intent_rev=?,intent_json=?,restatement_json=? WHERE id=?')
            .run(revision,JSON.stringify(intent),JSON.stringify(intent.restatement),session.id);
        }
      } else {
        if (!request.text && (session.stage !== 'collecting' || session.clarify_rounds === 0)) throw new HttpError(400,'请输入规划需求。');
      }
      if (!this.engine.hasPlanningCapacity()) throw new HttpError(429,'编排队列已满。');
      this.store.db.prepare(`INSERT INTO planning_turns
        (id,session_id,input_revision,request_key,request_json,cli,status,created_at) VALUES (?,?,?,?,?,?,'queued',?)`)
        .run(id,session.id,revision,requestKey,JSON.stringify(request),cli,this.store.timestamp());
      this.store.db.prepare('UPDATE planning_sessions SET revision=?,driver_cli=?,active_turn_id=?,updated_at=? WHERE id=?')
        .run(revision,choice,id,this.store.timestamp(),session.id);
      return { session: this.requireSession(workflowId,session.id), turn: this.turn(id) };
    });
    this.changed(session);
    this.engine.schedulePlanning();
    return { session: this.view(session), turn: this.viewTurn(turn) };
  }

  private addTeamApproval(graph:Graph){
    const end=graph.nodes.find(node=>node.type==='end'&&node.id==='end');
    const accepted=graph.edges.find(edge=>edge.from==='review'&&edge.to==='end');
    if(end?.type!=='end'||!end.deliver||!accepted)return;
    end.requiredHumanApproval='human-approval';
    accepted.to='human-approval';
    accepted.id='review-human-approval';
    graph.nodes.push({id:'human-approval',name:'发布前人工审批',type:'approval',
      inputs:[{name:'candidate',type:'artifact',source:end.deliver,first:true,rework:true}]},
    {id:'approval-rejected',name:'人工审批未通过',type:'end',deliver:'human-approval.comment'});
    graph.edges.push({id:'human-approval-end',from:'human-approval',to:'end',op:'equals',field:'approved',value:'true'},
      {id:'human-approval-rejected',from:'human-approval',to:'approval-rejected',op:'equals',field:'approved',value:'false'});
  }

  pendingCount() {
    return Number(this.store.db.prepare("SELECT count(*) AS n FROM planning_turns WHERE status='queued'").get()!.n);
  }

  claimQueued() {
    const turn = this.store.db.prepare("SELECT * FROM planning_turns WHERE status='queued' ORDER BY rowid LIMIT 1").get() as Turn | undefined;
    if (!turn) return;
    this.store.db.prepare("UPDATE planning_turns SET status='running' WHERE id=?").run(turn.id);
    return { ...turn, status: 'running' } satisfies Turn;
  }

  private active(turn: Turn) {
    return this.store.db.prepare(`SELECT * FROM planning_sessions WHERE id=? AND active_turn_id=? AND revision=?`)
      .get(turn.session_id,turn.id,turn.input_revision) as Session | undefined;
  }

  private environment(gitWorkspace: boolean): CompilePlanEnv {
    return {
      enabledClis: this.engine.clis.enabled.filter(cli => this.engine.runner.available(cli)),
      gitWorkspace,
      reviewTests:Object.fromEntries(cliIds.map(id=>[id,this.engine.canReviewTests(id)])),
      workspaceWriteSandbox: Object.fromEntries(cliIds.flatMap(id=>{
        const sandbox=adapters[id].sandbox?.();
        return sandbox?[[id,sandbox.available]]:[];
      })),
      providerProfiles: this.engine.providers.list().map(({ id, name, kind }) => ({ id, name, kind })),
    };
  }

  private history(session: Session, turn: Turn) {
    const rows = this.store.db.prepare(`SELECT request_json,output_json FROM planning_turns WHERE session_id=? AND rowid <
      (SELECT rowid FROM planning_turns WHERE id=?) ORDER BY rowid DESC LIMIT 12`).all(session.id,turn.id);
    let budget = 40 * 1024;
    const history: Json[] = [];
    for (const row of rows) {
      const { text, skipClarify } = parse<Request>(String(row.request_json));
      const output = read<PlanningOutput>(row.output_json as string | null);
      const response = output?.stage === 'plan' ? { stage: output.stage, notes: output.notes } :
        output?.stage === 'restate' ? {
          stage: output.stage, goal: output.restatement.goal, deliverable: output.restatement.deliverable,
          acceptance: output.restatement.acceptance, scope: output.restatement.scope,humanApproval:output.restatement.humanApproval,
          assumptions: output.restatement.assumptions, bounds: output.restatement.bounds,
        } : output;
      const entry = JSON.stringify({ text, skipClarify, response });
      budget -= Buffer.byteLength(entry);
      if (budget < 0) break;
      history.unshift(parse(entry));
    }
    return history;
  }

  async run(turn: Turn, signal: AbortSignal) {
    const session = this.active(turn);
    if (!session || signal.aborted) return;
    this.changed(session);
    try {
      const request = parse<Request>(turn.request_json), intent = read<Intent>(session.intent_json);
      const savedDraft = read<Graph>(session.draft_graph_json);
      const baseVersionId = savedDraft ? session.base_version_id : this.store.workflow(session.workflow_id).version_id;
      const base = savedDraft ?? this.store.version(baseVersionId);
      const allowed: OutputStage[] = request.kind !== 'message' ? ['plan'] :
        session.stage === 'collecting' && session.clarify_rounds < 2 && !request.skipClarify ? ['clarify','restate'] : ['restate'];
      const gitWorkspace = Boolean(await this.engine.worktrees.baseline());
      const initialEnv = this.environment(gitWorkspace);
      const { name, goal, dispatch, limit, material, nodes, edges, channels } = base;
      const current = { name, goal, dispatch, limit, edges, channels, nodes: nodes.map(({ x, y, ...node }) => node) };
      if (Buffer.byteLength(JSON.stringify(current)) > 256 * 1024) throw new HttpError(422,'当前画布过大，无法交给规划 CLI。');
      const context = {
        protocol: 1, turn: { id: turn.id, requestKey: turn.request_key },
        stagePolicy: { stage: session.stage, allowed, clarifyRounds: session.clarify_rounds, maxClarifyRounds: 2 },
        request: request.text ?? null, skipClarify: request.skipClarify === true,
        // Keep the protocol 1 prompt fields while validating each CLI against its own probe.
        environment: {
          enabledClis: initialEnv.enabledClis, gitWorkspace,
          claudeSandboxAvailable: initialEnv.workspaceWriteSandbox?.claude,
          providerProfiles: initialEnv.providerProfiles,
          workspace: this.engine.workspace, capabilities: this.engine.capabilities(),
        },
        intent, history: this.history(session,turn), current, hasMaterial: Boolean(material),
        latest_run_digest: this.engine.latestPlanningRun(session.workflow_id),
      };
      const task = planningInstructions(allowed);
      let repair: ReturnType<typeof repairFeedback> | undefined;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (!this.active(turn) || signal.aborted) return;
        this.engine.clis.assertEnabled(turn.cli);
        let output: Data, raw: string | undefined;
        try {
          output = await this.engine.executePlanningTurn(turn.cli,{
            task, inputs: parse<Data>(JSON.stringify({ ...context, repair })), fields: [], round: 1, planning: true,
          },signal,{
            workflowId:session.workflow_id,
            onProcess: identity => {
              if (!this.active(turn) || signal.aborted) throw Error('规划回合已失效。');
              this.store.db.prepare('UPDATE planning_turns SET process_json=? WHERE id=?').run(JSON.stringify(identity),turn.id);
            },
            onCleanup: clean => {
              if (clean) this.store.db.prepare('UPDATE planning_turns SET process_json=NULL WHERE id=?').run(turn.id);
            },
            onPlanningAnswer: text => {
              if (!this.active(turn)||signal.aborted) return;
              const excerpt=planningExcerpt(text,answerLimit);
              raw=excerpt.text;
              const statement=attempt===0 ? 'UPDATE planning_turns SET initial_answer_json=? WHERE id=?' :
                'UPDATE planning_turns SET repair_answer_json=? WHERE id=?';
              this.store.db.prepare(statement).run(JSON.stringify(excerpt),turn.id);
            },
          },planningSchema(allowed));
        } catch (error) {
          if (!(error instanceof PlanningAnswerError)) {
            if (repair) throw new Error(repair.message+'。自动修正未完成。'+detail(error));
            throw error;
          }
          repair = repairFeedback(error,'$',raw);
          if (attempt === 0 && this.beginRepair(turn,signal)) continue;
          throw error;
        }
        if (!this.active(turn) || signal.aborted) return;
        const env = this.environment(Boolean(await this.engine.worktrees.baseline()));
        if (!this.active(turn) || signal.aborted) return;
        this.engine.clis.assertEnabled(turn.cli);
        let parsed: PlanningOutput, draft: Graph | undefined;
        try {
          parsed = parsePlanningOutput(output,allowed,env);
          if (parsed.stage === 'plan') {
            draft = graphFrom(compilePlan(base,parsed.change,{ ...env, authorization: intent!.authorization, poolWorkers:intent!.restatement.roles }));
            this.assertDraft(draft,base,intent!,env);
          }
        } catch (error) {
          repair = repairFeedback(error,allowed.includes('plan')?'$.change':'$',allowed.includes('plan')?output.change??output:output);
          if (attempt === 0 && this.beginRepair(turn,signal)) continue;
          throw error;
        }
        this.commitTurn(turn,parsed,env,baseVersionId,draft);
        return;
      }
    } catch (error) {
      if (!signal.aborted) this.finishFailed(turn,detail(error),error instanceof PlanningInputError?
        {stage:'completion',completion:error.completion}:undefined);
    }
  }

  private beginRepair(turn: Turn, signal: AbortSignal) {
    if (!this.active(turn) || signal.aborted) return false;
    if (this.turn(turn.id).process_json) throw new HttpError(409,cleanupError);
    this.store.db.prepare('UPDATE planning_turns SET repair_count=1 WHERE id=?').run(turn.id);
    return true;
  }

  private finishFailed(turn: Turn, error: string, output?:StoredOutput) {
    const session = this.store.transaction(() => {
      const session = this.active(turn);
      if (!session) return undefined;
      this.finish(turn,session,'failed',error,output);
      return this.requireSession(session.workflow_id,session.id);
    });
    if (session) this.changed(session);
  }

  private finish(turn: Turn, session: Session, status: Turn['status'], error: string | null = null, output?: StoredOutput, stash?: Graph) {
    this.store.db.prepare('UPDATE planning_turns SET status=?,error=?,output_json=?,stashed_draft_json=? WHERE id=?')
      .run(status,error,output ? JSON.stringify(output) : null,stash ? JSON.stringify(stash) : null,turn.id);
    this.store.db.prepare('UPDATE planning_sessions SET active_turn_id=NULL,revision=revision+1,updated_at=? WHERE id=?')
      .run(this.store.timestamp(),session.id);
  }

  private commitTurn(turn: Turn, output: TurnOutput, env: CompilePlanEnv, baseVersionId: string, draft?: Graph) {
    const result = this.store.transaction(() => {
      const session = this.active(turn);
      if (!session) return undefined;
      if (output.stage === 'clarify') {
        this.store.db.prepare('UPDATE planning_sessions SET clarify_rounds=clarify_rounds+1 WHERE id=?').run(session.id);
      } else if (output.stage === 'restate') {
        this.store.db.prepare(`UPDATE planning_sessions SET stage='awaiting_intent',restatement_json=?,accepted_intent_rev=NULL,intent_json=NULL WHERE id=?`)
          .run(JSON.stringify(output.restatement),session.id);
      } else if (draft) {
        const latest = this.store.workflow(session.workflow_id).version_id;
        if (latest !== baseVersionId) {
          const before = this.store.version(baseVersionId), current = this.store.version(latest);
          let merged = output.change.reset === true && !samePlanValue(before,current) ? undefined : mergePlanningGraph(before,draft,current);
          let error = '正式画布与草稿存在并发修改，草稿建议已暂存。';
          if (merged) {
            try { this.assertDraft(merged,current,parse<Intent>(session.intent_json!),env); }
            catch (issue) { error = detail(issue); merged = undefined; }
          }
          if (!merged) {
            this.finish(turn,session,'conflict',error,output,draft);
            return this.requireSession(session.workflow_id,session.id);
          }
          draft = merged;
          output = { ...output, merged: true };
        }
        this.store.db.prepare(`UPDATE planning_sessions SET stage='awaiting_structure',base_version_id=?,draft_graph_json=?,draft_revision=?
          WHERE id=?`).run(latest,JSON.stringify(draft),session.revision+1,session.id);
      }
      this.finish(turn,session,'done',null,output);
      return this.requireSession(session.workflow_id,session.id);
    });
    if (result) this.changed(result);
  }

  private assertDraft(graph: Graph, base: Graph | undefined, intent: Intent, env: CompilePlanEnv, runnable = true) {
    try {
      assertApprovalIntent(graph,intent,env,runnable);
      validatePlan(graph,base,{ ...env, authorization: intent.authorization, poolWorkers:intent.restatement.roles },runnable);
      assertPlanBounds(graph,intent,runnable);
      if(runnable){
        const issues=teamReleaseIssues(graph,env.gitWorkspace);
        if(issues.length)throw Error(issues.map(issue=>issue.summary).join('\n'));
      }
      const roles = new Map(intent.restatement.roles.map(role => [role.id,role]));
      for (const node of graph.nodes) if (node.type === 'agent' && roles.has(node.id) && roles.get(node.id)!.cli !== node.cli)
        throw Error(node.name+'：执行 CLI 与已确认意图不一致。');
    } catch (error) {
      if(error instanceof PlanningInputError)throw error;
      throw new HttpError(422,detail(error));
    }
  }

  async editDraft(workflowId: string, data: Record<string,unknown>) {
    planningKeys(data,['sessionId','expectedRevision','graph','baseVersionId'],'草稿编辑');
    const gitWorkspace = Boolean(await this.engine.worktrees.baseline());
    const result = this.store.transaction(() => {
      const session = this.requireSession(workflowId,data.sessionId);
      this.expect(session,data.expectedRevision);
      if (!session.intent_json || !session.draft_graph_json) throw new HttpError(409,'没有可编辑的已授权草稿。');
      const baseVersionId = data.baseVersionId === undefined ? session.base_version_id : planningText(data.baseVersionId,'基准版本',100);
      if (data.baseVersionId !== undefined && baseVersionId !== this.store.workflow(workflowId).version_id)
        throw new HttpError(409,'正式画布已更新，草稿已保留。');
      const draft = { ...graphFrom(data.graph), uid: workflowId };
      this.assertDraft(draft,this.store.version(baseVersionId),parse(session.intent_json),this.environment(gitWorkspace),false);
      const turnId = this.invalidateTurn(session);
      this.store.db.prepare(`UPDATE planning_sessions SET stage='awaiting_structure',revision=revision+1,
        draft_revision=revision+1,base_version_id=?,draft_graph_json=?,updated_at=? WHERE id=?`)
        .run(baseVersionId,JSON.stringify(draft),this.store.timestamp(),session.id);
      return { session: this.requireSession(workflowId,session.id), turnId };
    });
    if (result.turnId) this.engine.abortPlanning(result.turnId);
    this.changed(result.session);
    return this.view(result.session);
  }

  async confirmStructure(workflowId: string, data: Record<string,unknown>) {
    planningKeys(data,['sessionId','expectedRevision','expectedDraftRevision','expectedIntentRevision'],'结构确认');
    const gitWorkspace = Boolean(await this.engine.worktrees.baseline());
    const result = this.store.transaction(() => {
      const session = this.requireSession(workflowId,data.sessionId);
      if (session.draft_revision === null || session.draft_revision !== data.expectedDraftRevision ||
          session.accepted_intent_rev === null || session.accepted_intent_rev !== data.expectedIntentRevision) throw invalidRevision();
      if (session.confirmed_version_id && session.confirmed_from_revision === data.expectedRevision) return session;
      this.expect(session,data.expectedRevision);
      if (session.stage !== 'awaiting_structure' || session.active_turn_id || !session.draft_graph_json || !session.intent_json)
        throw new HttpError(409,'当前没有可确认的草稿结构。');
      if (this.store.workflow(workflowId).version_id !== session.base_version_id) throw new HttpError(409,'正式画布已更新，草稿已保留。');
      const draft = parse<Graph>(session.draft_graph_json);
      this.assertDraft(draft,this.store.version(session.base_version_id),parse(session.intent_json),this.environment(gitWorkspace));
      const { versionId } = this.store.saveWorkflowInTransaction(draft,workflowId,false,session.base_version_id,true);
      this.store.db.prepare(`UPDATE planning_sessions SET stage='confirmed',confirmed_version_id=?,confirmed_from_revision=?,
        revision=revision+1,updated_at=? WHERE id=?`).run(versionId,session.revision,this.store.timestamp(),session.id);
      return this.requireSession(workflowId,session.id);
    });
    this.changed(result);
    return { versionId: result.confirmed_version_id, session: this.view(result) };
  }

  cancel(workflowId: string, data: Record<string,unknown>, abandon = false) {
    planningKeys(data,['sessionId','expectedRevision'],'取消规划');
    const result = this.store.transaction(() => {
      const session = this.requireSession(workflowId,data.sessionId);
      this.expect(session,data.expectedRevision);
      const turnId = this.invalidateTurn(session);
      if (!turnId && !abandon) throw new HttpError(409,'当前没有活动规划回合。');
      this.store.db.prepare('UPDATE planning_sessions SET stage=?,revision=revision+1,updated_at=? WHERE id=?')
        .run(abandon ? 'abandoned' : session.stage,this.store.timestamp(),session.id);
      return { session: this.requireSession(workflowId,session.id), turnId };
    });
    if (result.turnId) this.engine.abortPlanning(result.turnId);
    this.changed(result.session);
    return this.view(result.session);
  }

  private invalidateTurn(session: Session) {
    if (!session.active_turn_id) return null;
    this.store.db.prepare("UPDATE planning_turns SET status='cancelled',error='规划回合已取消。' WHERE id=?").run(session.active_turn_id);
    this.store.db.prepare('UPDATE planning_sessions SET active_turn_id=NULL WHERE id=?').run(session.id);
    return session.active_turn_id;
  }

  hasPendingDraft(workflowId: string) {
    return Boolean(this.store.db.prepare(`SELECT 1 FROM planning_sessions WHERE workflow_id=? AND
      stage NOT IN ('confirmed','abandoned') AND (draft_graph_json IS NOT NULL OR stage='drafting')`).get(workflowId));
  }

  assertRunPolicy(versionId: string, graph: Graph, gitWorkspace: boolean) {
    const row = this.store.db.prepare('SELECT base_version_id,intent_json FROM planning_sessions WHERE confirmed_version_id=?').get(versionId);
    if (row) this.assertDraft(graph,this.store.version(String(row.base_version_id)),parse(String(row.intent_json)),this.environment(gitWorkspace));
  }

  assertPublication(versionId: string) {
    const row = this.store.db.prepare('SELECT intent_json FROM planning_sessions WHERE confirmed_version_id=?').get(versionId);
    if (!row) return;
    const { authorization } = parse<Intent>(String(row.intent_json));
    if (authorization.scope !== 'result-branch' && authorization.scope !== 'current-branch')
      throw new HttpError(409,'已确认的规划意图没有授权发布结果分支。');
  }

  assertCanRemove(workflowId: string) {
    if (this.store.db.prepare(`SELECT 1 FROM planning_turns t JOIN planning_sessions s ON s.id=t.session_id
      WHERE s.workflow_id=? AND (t.status IN ('queued','running') OR t.process_json IS NOT NULL)`).get(workflowId))
      throw new HttpError(409,'请先取消规划回合并等待 CLI 结束。');
  }

  processes(workflowId?: string) {
    const filter = workflowId === undefined ? '' : ' AND s.workflow_id=?';
    return this.store.db.prepare(`SELECT t.id,t.process_json,t.status FROM planning_turns t JOIN planning_sessions s ON s.id=t.session_id
      WHERE t.process_json IS NOT NULL`+filter).all(...(workflowId === undefined ? [] : [workflowId])) as Pick<Turn,'id'|'process_json'|'status'>[];
  }

  private assertNoRetainedProcess(workflowId: string) {
    if (this.processes(workflowId).some(turn => turn.status !== 'running')) throw new HttpError(409,cleanupError);
  }

  private async cleanRetainedProcesses(workflowId?: string) {
    for (const row of this.processes(workflowId)) {
      if (workflowId !== undefined && this.engine.planningActive(row.id)) continue;
      if (await this.engine.runner.stopOrphanProcess(parse<ProcessIdentity>(row.process_json!)))
        this.store.db.prepare('UPDATE planning_turns SET process_json=NULL WHERE id=? AND process_json=?').run(row.id,row.process_json);
    }
  }

  async recover() {
    await this.cleanRetainedProcesses();
    this.store.transaction(() => {
      this.store.db.prepare(`UPDATE planning_turns SET status='interrupted',error=CASE WHEN process_json IS NULL
        THEN '服务重启，规划回合已中断，请手动重试。' ELSE ? END WHERE status IN ('queued','running')`).run(cleanupError);
      this.store.db.prepare(`UPDATE planning_sessions SET active_turn_id=NULL,revision=revision+1,updated_at=?
        WHERE active_turn_id IS NOT NULL`).run(this.store.timestamp());
    });
  }
}
