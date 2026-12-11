import { worktreeDefaults } from '@knotu/core';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { Graph, RunLog, RunState } from '@knotu/core';
import { removeConfigSnapshotText } from './config-snapshot-migration.js';
import { redactObservability } from './cli-environment.js';

export type RunStatus = 'running' | 'paused' | 'done';
export type RunRow = { id: string; workflow_id: string; workflow_version_id: string; status: RunStatus; state_json: string; reason: string | null; revision: number; base_sha?:string|null; workspace_defaults?:number; manual_replay?:number; terminated_at?:string|null; project_config?:string|null; project_config_mode?:'trusted'|'restricted'|'pending'|null };
export type DispatchRow = {
  id: string; run_id: string; token_id: string; node_key: string; attempt: number; session_id: string | null; turn_kind: 'workflow' | 'takeover' | 'delegate' | 'message' | 'discussion' | 'pool_item';
  process_json: string | null; process_clean: number; cleanup_error: string | null;
  team_id?: string | null; team_mail_id?: string | null;
  side_effects?:number;
  initial_head?:string|null;
  wait_reason?:'delegation'|'meeting'|'human'|'ask'|'submission'|null;
  status: 'running' | 'waiting' | 'interrupted' | 'retrying' | 'retried' | 'cancelled' | 'done' | 'failed';
};
type WorkflowRow = { id: string; name: string; pinned: number; version_id: string; graph_json: string };

export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export function databasePath(workspace: string): string {
  const dir=process.env.KNOTU_STATE_DIR?resolve(process.env.KNOTU_STATE_DIR):
    process.platform==='win32'?join(process.env.LOCALAPPDATA??join(homedir(),'AppData','Local'),'Knotu'):
    join(homedir(),'.local','state','knotu');
  const identity=process.platform==='win32'?workspace.toLowerCase():workspace;
  return join(dir,createHash('sha256').update(identity).digest('hex')+'.sqlite');
}

export function prepareDatabase(database:string){
  if(database===':memory:')return;
  mkdirSync(dirname(database),{recursive:true,mode:0o700});
  closeSync(openSync(database,'a',0o600));
}

/** A separate SQLite file keeps the writer lock independent of run transactions. */
export function lockWorkspace(database: string): () => void {
  if (database === ':memory:') return () => {};
  const lock = new DatabaseSync(database + '.owner');
  try { lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE;'); }
  catch { lock.close(); throw Error('此工作区已有 Knotu 服务正在运行。'); }
  return () => lock.close();
}

export function removeLegacyWorkspaceToken(database:string) {
  if(database!==':memory:')rmSync(database+'.token',{force:true});
}

export class Store {
  observationSecrets:()=>string[]=()=>[];
  projectConfigExcluded:string[]=[];
  projectConfigWorkspace='';
  projectConfigSnapshot:()=>Promise<string|null>=async()=>null;
  retentionDays(configured?:number) {
    if(configured!==undefined&&(!Number.isSafeInteger(configured)||configured<0||configured>365))
      throw Error('隔离工作区保留天数必须是 0–365 的整数。');
    const saved=this.db.prepare("SELECT value FROM workspace_settings WHERE key='worktreeRetentionDays'").get();
    const persisted=saved===undefined?undefined:Number(saved.value);
    return {configured,persisted,effective:configured??persisted??7};
  }
  saveRetentionDays(days:number){
    this.db.prepare("INSERT OR REPLACE INTO workspace_settings VALUES('worktreeRetentionDays',?)").run(String(days));
  }
  databasePaths(){
    const main=this.db.prepare('PRAGMA database_list').all().find(row=>row.name==='main')?.file;
    return typeof main==='string'&&main?['','-wal','-shm','-journal','.token','.owner','.owner.lock'].map(suffix=>main+suffix):[];
  }
  readonly db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    try {
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
      const version = Number(this.db.prepare('PRAGMA user_version').get()?.user_version);
      if (version > 42) throw Error('此工作区数据库需要更新版本的 Knotu。');
      if (version === 0) this.db.exec('PRAGMA auto_vacuum=INCREMENTAL');
      if (version === 0) this.transaction(() => this.db.exec(
        'CREATE TABLE workflows (id TEXT PRIMARY KEY, name TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);' +
        'CREATE TABLE workflow_versions (id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE, graph_json TEXT NOT NULL, created_at TEXT NOT NULL);' +
        'CREATE TABLE provider_profiles (id TEXT PRIMARY KEY, name TEXT, kind TEXT, base_url TEXT, model TEXT, secret_ref TEXT);' +
        'CREATE TABLE runs (id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE, workflow_version_id TEXT NOT NULL REFERENCES workflow_versions(id) ON DELETE CASCADE, status TEXT NOT NULL, budget_json TEXT, state_json TEXT NOT NULL, reason TEXT, revision INTEGER NOT NULL DEFAULT 0, started_at TEXT NOT NULL);' +
        'CREATE TABLE agent_sessions (id TEXT PRIMARY KEY, node_key TEXT, workflow_id TEXT REFERENCES workflows(id) ON DELETE CASCADE, cli TEXT, cli_session_id TEXT, policy TEXT, status TEXT, run_id TEXT REFERENCES runs(id) ON DELETE CASCADE);' +
        'CREATE TABLE dispatches (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, token_id TEXT NOT NULL, node_key TEXT NOT NULL, session_id TEXT REFERENCES agent_sessions(id), attempt INTEGER NOT NULL, status TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT, UNIQUE(run_id, token_id, attempt));' +
        'CREATE TABLE events (id INTEGER PRIMARY KEY, session_id TEXT REFERENCES agent_sessions(id), dispatch_id TEXT NOT NULL REFERENCES dispatches(id) ON DELETE CASCADE, seq INTEGER NOT NULL, kind TEXT NOT NULL, payload_json TEXT NOT NULL, ts TEXT NOT NULL, UNIQUE(dispatch_id, seq));' +
        'CREATE TABLE submissions (id TEXT PRIMARY KEY, dispatch_id TEXT REFERENCES dispatches(id) ON DELETE CASCADE, payload_json TEXT, context_summary TEXT, valid INTEGER, error TEXT);' +
        'CREATE TABLE delegations (id TEXT PRIMARY KEY, run_id TEXT REFERENCES runs(id) ON DELETE CASCADE, parent_dispatch_id TEXT REFERENCES dispatches(id) ON DELETE CASCADE, from_node TEXT, to_node TEXT, task_json TEXT, status TEXT, result_json TEXT);' +
        'CREATE TABLE mailbox (id TEXT PRIMARY KEY, run_id TEXT REFERENCES runs(id) ON DELETE CASCADE, from_node TEXT, to_node TEXT, body TEXT, status TEXT);' +
        'CREATE TABLE discussions (id TEXT PRIMARY KEY, run_id TEXT REFERENCES runs(id) ON DELETE CASCADE, node_key TEXT, round INTEGER, transcript_json TEXT, summary TEXT, status TEXT);' +
        'CREATE TABLE orchestration_log (id INTEGER PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, kind TEXT NOT NULL, payload_json TEXT NOT NULL, ts TEXT NOT NULL);' +
        'CREATE INDEX workflow_versions_by_workflow ON workflow_versions(workflow_id);' +
        'CREATE INDEX runs_by_workflow ON runs(workflow_id);' +
        'CREATE INDEX runs_by_status ON runs(status);' +
        'CREATE INDEX log_by_run ON orchestration_log(run_id,id);' +
        'PRAGMA user_version=1;'
      ));
      if (version < 2) this.transaction(() => this.db.exec(
        "ALTER TABLE dispatches ADD COLUMN process_json TEXT;" +
        "ALTER TABLE dispatches ADD COLUMN process_clean INTEGER NOT NULL DEFAULT 1;" +
        "ALTER TABLE dispatches ADD COLUMN cleanup_error TEXT;" +
        "UPDATE dispatches SET cleanup_error='旧版本未记录 CLI 进程身份，无法确认进程已停止。' WHERE status='running';" +
        "PRAGMA user_version=2;"
      ));
      if (version < 3) this.transaction(() => this.db.exec(
        "ALTER TABLE dispatches ADD COLUMN turn_kind TEXT NOT NULL DEFAULT 'workflow';" +
        "CREATE INDEX IF NOT EXISTS dispatches_by_session ON dispatches(session_id);" +
        "CREATE UNIQUE INDEX IF NOT EXISTS session_per_run ON agent_sessions(workflow_id,node_key,cli,run_id) WHERE policy='run';" +
        "CREATE UNIQUE INDEX IF NOT EXISTS session_persistent ON agent_sessions(workflow_id,node_key,cli) WHERE policy='persistent';" +
        "PRAGMA user_version=3;"
      ));
      if (version < 4) this.transaction(() => this.db.exec(
        "ALTER TABLE agent_sessions ADD COLUMN provider_scope TEXT;" +
        "DROP INDEX session_per_run;" +
        "DROP INDEX session_persistent;" +
        "CREATE UNIQUE INDEX session_per_run ON agent_sessions(workflow_id,node_key,cli,run_id,provider_scope) WHERE policy='run';" +
        "CREATE UNIQUE INDEX session_persistent ON agent_sessions(workflow_id,node_key,cli,provider_scope) WHERE policy='persistent';" +
        "PRAGMA user_version=4;"
      ));
      if (version < 5) this.transaction(() => this.db.exec(
        "ALTER TABLE dispatches ADD COLUMN turn_directory TEXT; PRAGMA user_version=5;"
      ));
      if(version<6)this.transaction(()=>this.db.exec(
        'ALTER TABLE delegations ADD COLUMN child_dispatch_id TEXT;' +
        'ALTER TABLE delegations ADD COLUMN channel_id TEXT;' +
        'ALTER TABLE delegations ADD COLUMN depth INTEGER NOT NULL DEFAULT 0;' +
        'ALTER TABLE delegations ADD COLUMN delivered INTEGER NOT NULL DEFAULT 0;' +
        'ALTER TABLE delegations ADD COLUMN completed_at TEXT;' +
        'ALTER TABLE mailbox ADD COLUMN channel_id TEXT;' +
        'ALTER TABLE mailbox ADD COLUMN hop INTEGER NOT NULL DEFAULT 1;' +
        'CREATE INDEX delegations_by_parent ON delegations(parent_dispatch_id,status);' +
        'CREATE INDEX delegations_by_child ON delegations(child_dispatch_id);' +
        'CREATE INDEX mailbox_by_target ON mailbox(run_id,to_node,status); PRAGMA user_version=6;'
      ));
      if(version<7)this.transaction(()=>this.db.exec(
        'ALTER TABLE runs ADD COLUMN base_sha TEXT;'+
        'ALTER TABLE agent_sessions ADD COLUMN cwd TEXT;'+
        'CREATE TABLE worktrees (path TEXT PRIMARY KEY, run_id TEXT NOT NULL, base TEXT NOT NULL, persistent INTEGER NOT NULL, branch TEXT NOT NULL);'+
        'CREATE TABLE artifacts (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, node TEXT NOT NULL, dispatch TEXT, kind TEXT NOT NULL, sha TEXT NOT NULL, tree TEXT, parent TEXT, path TEXT, bytes INTEGER, created_at TEXT NOT NULL);'+
        'CREATE TABLE artifact_reviews (run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, node TEXT NOT NULL, revision INTEGER NOT NULL, sha TEXT NOT NULL, approved INTEGER NOT NULL, PRIMARY KEY(run_id,node,revision,sha));'+
        'CREATE TABLE artifact_conflicts (run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE, token_id TEXT NOT NULL, path TEXT NOT NULL, payload TEXT NOT NULL, agent TEXT);'+
        'CREATE TABLE releases (run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE, sha TEXT NOT NULL, branch TEXT NOT NULL, merged_sha TEXT);'+
        'PRAGMA user_version=7;'
      ));
      if(version<8)this.transaction(()=>this.db.exec(
        'ALTER TABLE worktrees ADD COLUMN gitdir TEXT; ALTER TABLE worktrees ADD COLUMN marker TEXT; PRAGMA user_version=8;'
      ));
      if(version<9)this.transaction(()=>this.db.exec(
        'ALTER TABLE runs ADD COLUMN workspace_defaults INTEGER NOT NULL DEFAULT 0; PRAGMA user_version=9;'
      ));
      if(version<10)this.transaction(()=>this.db.exec(
        'CREATE TABLE environment_deep (cli TEXT PRIMARY KEY, result TEXT NOT NULL, process_json TEXT); PRAGMA user_version=10;'
      ));
      if(version<11)this.transaction(()=>this.db.exec(
        'CREATE TABLE remedy_audit (row_id INTEGER PRIMARY KEY, at TEXT NOT NULL, action TEXT NOT NULL, tier TEXT NOT NULL, result TEXT NOT NULL, summary TEXT NOT NULL, trigger TEXT NOT NULL);'+
        'CREATE TABLE workspace_writer (slot INTEGER PRIMARY KEY CHECK(slot=1), pid INTEGER NOT NULL, started_at TEXT NOT NULL); PRAGMA user_version=11;'
      ));
      if(version<12)this.transaction(()=>this.db.exec(
        "ALTER TABLE remedy_audit ADD COLUMN target TEXT NOT NULL DEFAULT '';"+
        'ALTER TABLE remedy_audit ADD COLUMN occurrences INTEGER NOT NULL DEFAULT 1;'+
        'CREATE INDEX remedy_audit_target ON remedy_audit(action,target,trigger,row_id);'+
        'CREATE TABLE remedy_backoff (action TEXT NOT NULL, target TEXT NOT NULL, failed_at INTEGER NOT NULL, summary TEXT NOT NULL, PRIMARY KEY(action,target));'+
        'DELETE FROM remedy_audit WHERE row_id IN (SELECT row_id FROM remedy_audit ORDER BY row_id DESC LIMIT -1 OFFSET 1000);'+
        'PRAGMA user_version=12;'
      ));
      if(version<13)this.transaction(()=>this.db.exec(
        'CREATE TABLE enabled_clis (cli TEXT PRIMARY KEY, enabled INTEGER NOT NULL CHECK(enabled IN (0,1))); PRAGMA user_version=13;'
      ));
      if(version<14)this.transaction(()=>this.db.exec(
        'ALTER TABLE remedy_audit ADD COLUMN batch_id TEXT; PRAGMA user_version=14;'
      ));
      if(version<15)this.transaction(()=>this.db.exec(
        'CREATE TABLE security_events (id INTEGER PRIMARY KEY, at TEXT NOT NULL, source TEXT NOT NULL, event TEXT NOT NULL); PRAGMA user_version=15;'
      ));
      if(version<16)this.transaction(()=>this.db.exec(`
        CREATE TABLE planning_sessions (
          id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
          base_version_id TEXT NOT NULL REFERENCES workflow_versions(id), stage TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
          clarify_rounds INTEGER NOT NULL DEFAULT 0, driver_cli TEXT NOT NULL, restatement_json TEXT,
          accepted_intent_rev INTEGER, intent_json TEXT, draft_graph_json TEXT, draft_revision INTEGER,
          active_turn_id TEXT, confirmed_version_id TEXT REFERENCES workflow_versions(id), confirmed_from_revision INTEGER,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX planning_by_workflow ON planning_sessions(workflow_id);
        CREATE UNIQUE INDEX planning_open_session ON planning_sessions(workflow_id) WHERE stage NOT IN ('confirmed','abandoned');
        CREATE INDEX planning_confirmed_version ON planning_sessions(confirmed_version_id) WHERE confirmed_version_id IS NOT NULL;
        CREATE TABLE planning_turns (
          id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES planning_sessions(id) ON DELETE CASCADE,
          input_revision INTEGER NOT NULL, request_key TEXT NOT NULL, request_json TEXT NOT NULL, cli TEXT NOT NULL,
          status TEXT NOT NULL, output_json TEXT, stashed_draft_json TEXT, error TEXT, process_json TEXT,
          repair_count INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, UNIQUE(session_id,request_key)
        );
        CREATE INDEX planning_queued_turns ON planning_turns(status) WHERE status='queued';
        CREATE INDEX planning_recorded_processes ON planning_turns(session_id) WHERE process_json IS NOT NULL;
        PRAGMA user_version=16;
      `));
      if(version<17)this.transaction(()=>this.db.exec(`
        ALTER TABLE planning_turns ADD COLUMN initial_answer_json TEXT;
        ALTER TABLE planning_turns ADD COLUMN repair_answer_json TEXT;
        PRAGMA user_version=17;
      `));
      if(version<18)this.transaction(()=>this.db.exec(`
        CREATE TABLE team_activations (
          id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, owner_node TEXT NOT NULL, owner_activation TEXT NOT NULL,
          deadline INTEGER NOT NULL, policy_json TEXT NOT NULL, UNIQUE(run_id,owner_node,owner_activation)
        );
        CREATE TABLE run_members (
          run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, member_id TEXT NOT NULL,
          owner_node TEXT NOT NULL, owner_activation TEXT NOT NULL, team_id TEXT NOT NULL REFERENCES team_activations(id) ON DELETE CASCADE,
          node_json TEXT NOT NULL, status TEXT NOT NULL, request_key TEXT NOT NULL, request_json TEXT NOT NULL,
          created_by_dispatch TEXT NOT NULL, delegation_id TEXT NOT NULL,
          PRIMARY KEY(run_id,member_id), UNIQUE(team_id,request_key)
        );
        CREATE INDEX members_by_owner ON run_members(run_id,owner_node);
        CREATE TABLE team_attempts (
          id INTEGER PRIMARY KEY, team_id TEXT NOT NULL REFERENCES team_activations(id) ON DELETE CASCADE, dispatch_id TEXT NOT NULL,
          final INTEGER NOT NULL DEFAULT 0, at TEXT NOT NULL, input_tokens INTEGER, output_tokens INTEGER, cached_tokens INTEGER
        );
        CREATE INDEX team_attempts_by_activation ON team_attempts(team_id);
        ALTER TABLE dispatches ADD COLUMN team_id TEXT;
        ALTER TABLE dispatches ADD COLUMN team_mail_id TEXT;
        ALTER TABLE delegations ADD COLUMN team_id TEXT;
        ALTER TABLE delegations ADD COLUMN team_reserved INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE mailbox ADD COLUMN team_id TEXT;
        ALTER TABLE mailbox ADD COLUMN team_reserved INTEGER NOT NULL DEFAULT 0;
        PRAGMA user_version=18;
      `));
      if(version<19)this.transaction(()=>this.db.exec(`
        CREATE TABLE team_meetings (
          id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES team_activations(id) ON DELETE CASCADE,
          args_json TEXT NOT NULL, progress_json TEXT NOT NULL, status TEXT NOT NULL,
          consumed INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX team_meetings_activation ON team_meetings(team_id,status);
        ALTER TABLE planning_sessions ADD COLUMN template_seed_json TEXT;
        PRAGMA user_version=19;
      `));
      if(version<20)this.transaction(()=>this.db.exec(`
        CREATE TABLE team_ledgers (
          run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, owner_node TEXT NOT NULL,
          max_dispatches INTEGER NOT NULL, max_wall_ms INTEGER NOT NULL, elapsed_ms INTEGER NOT NULL DEFAULT 0,
          active_count INTEGER NOT NULL DEFAULT 0, active_since INTEGER, PRIMARY KEY(run_id,owner_node)
        );
        INSERT OR IGNORE INTO team_ledgers(run_id,owner_node,max_dispatches,max_wall_ms)
          SELECT run_id,owner_node,json_extract(policy_json,'$.budget.maxDispatches'),
            1000*json_extract(policy_json,'$.budget.maxWallTimeSeconds') FROM team_activations ORDER BY rowid;
        CREATE INDEX dispatches_unclean ON dispatches(id) WHERE process_clean=0 OR cleanup_error IS NOT NULL;
        PRAGMA user_version=20;
      `));
      if(version<21)this.transaction(()=>this.db.exec(`
        CREATE TABLE workspace_settings (key TEXT PRIMARY KEY,value TEXT NOT NULL);
        PRAGMA user_version=21;
      `));
      if(version<22)this.transaction(()=>this.db.exec(`
        CREATE TABLE run_auto_resume (
          run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
          at INTEGER,probes INTEGER NOT NULL,cancelled INTEGER NOT NULL
        );
        PRAGMA user_version=22;
      `));
      if(version<23)this.transaction(()=>this.db.exec(`
        ALTER TABLE dispatches ADD COLUMN event_bytes INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE dispatches ADD COLUMN event_discarded INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE dispatches ADD COLUMN last_summary TEXT;
        ALTER TABLE dispatches ADD COLUMN last_summary_seq INTEGER;
        UPDATE dispatches SET event_bytes=coalesce((
          SELECT sum(length(CAST(events.payload_json AS BLOB))) FROM events WHERE dispatch_id=dispatches.id
        ),0);
        ALTER TABLE worktrees ADD COLUMN purpose TEXT;
        ALTER TABLE orchestration_log ADD COLUMN payload_bytes INTEGER NOT NULL DEFAULT 0;
        UPDATE orchestration_log SET payload_bytes=length(CAST(payload_json AS BLOB));
        CREATE TABLE turn_prompts(dispatch_id TEXT NOT NULL REFERENCES dispatches(id) ON DELETE CASCADE,
          seq INTEGER NOT NULL, isolated INTEGER NOT NULL, payload_json TEXT NOT NULL,payload_bytes INTEGER NOT NULL,
          PRIMARY KEY(dispatch_id,seq));
        CREATE TABLE usage_watermarks(scope TEXT PRIMARY KEY, counters TEXT NOT NULL);
        CREATE TABLE turn_usage(id TEXT PRIMARY KEY, workflow_id TEXT REFERENCES workflows(id) ON DELETE CASCADE,
          run_id TEXT REFERENCES runs(id) ON DELETE CASCADE, node TEXT, source TEXT NOT NULL,
          cli TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
          uncached INTEGER, cache_read INTEGER, cache_write INTEGER, output INTEGER, thinking INTEGER,
          observed_at TEXT NOT NULL);
        CREATE INDEX turn_usage_run ON turn_usage(run_id);
        CREATE INDEX turn_usage_workflow ON turn_usage(workflow_id);
        PRAGMA user_version=23;
      `));
      if(version<24)this.transaction(()=>this.db.exec(
        "ALTER TABLE dispatches ADD COLUMN side_effects INTEGER NOT NULL DEFAULT 0; ALTER TABLE runs ADD COLUMN manual_replay INTEGER NOT NULL DEFAULT 0; PRAGMA user_version=24;"
      ));
      if(version<25)this.transaction(()=>this.db.exec(
        "ALTER TABLE runs ADD COLUMN terminated_at TEXT; PRAGMA user_version=25;"
      ));
      if(version<26)this.transaction(()=>this.db.exec(
        "ALTER TABLE workflow_versions ADD COLUMN project_config TEXT; PRAGMA user_version=26;"
      ));
      if(version<27)this.transaction(()=>this.db.exec(`
        ALTER TABLE dispatches ADD COLUMN wait_reason TEXT;
        UPDATE dispatches AS d SET wait_reason=CASE
          WHEN EXISTS (SELECT 1 FROM delegations WHERE parent_dispatch_id=d.id) THEN 'delegation'
          WHEN EXISTS (SELECT 1 FROM team_meetings WHERE team_id=d.team_id AND status IN ('queued','running')) THEN 'meeting'
        END WHERE d.status='waiting';
        CREATE TABLE human_requests (
          id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
          workflow_version_id TEXT NOT NULL REFERENCES workflow_versions(id), token_uid TEXT NOT NULL,
          node_key TEXT NOT NULL, sequence INTEGER NOT NULL, dispatch_id TEXT REFERENCES dispatches(id),
          kind TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
          prompt_json TEXT NOT NULL, token_digest TEXT NOT NULL, candidate_artifact_id TEXT, candidate_sha TEXT,
          answer_json TEXT, actor TEXT, created_at TEXT NOT NULL, decided_at TEXT, consumed_at TEXT, output_revision INTEGER,
          UNIQUE(run_id,token_uid,sequence)
        );
        CREATE UNIQUE INDEX human_requests_open ON human_requests(run_id,token_uid) WHERE status='open';
        CREATE INDEX human_requests_publication ON human_requests(run_id,node_key,output_revision);
        PRAGMA user_version=27;
      `));
      if(version<28)this.transaction(()=>this.db.exec(`
        ALTER TABLE human_requests ADD COLUMN handed_off_at TEXT;
        CREATE INDEX human_requests_dispatch ON human_requests(dispatch_id,sequence);
        PRAGMA user_version=28;
      `));
      if(version<29)this.transaction(()=>this.db.exec(`
        ALTER TABLE delegations ADD COLUMN mode TEXT NOT NULL DEFAULT 'delegate' CHECK(mode IN ('delegate','ask'));
        ALTER TABLE agent_sessions ADD COLUMN purpose TEXT NOT NULL DEFAULT 'workflow' CHECK(purpose IN ('workflow','consultation'));
        PRAGMA user_version=29;
      `));
      if(version<30)this.transaction(()=>this.db.exec(`
        ALTER TABLE agent_sessions ADD COLUMN pool_worker INTEGER NOT NULL DEFAULT 0;
        CREATE TABLE pool_activations (
          id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
          token_uid TEXT NOT NULL,
          node_key TEXT NOT NULL,
          template_json TEXT NOT NULL,
          policy_json TEXT NOT NULL,
          status TEXT NOT NULL,
          UNIQUE(run_id,token_uid)
        );
        CREATE TABLE pool_items (
          activation_id TEXT NOT NULL REFERENCES pool_activations(id) ON DELETE CASCADE,
          ordinal INTEGER NOT NULL,
          item_id TEXT NOT NULL UNIQUE,
          input_json TEXT NOT NULL,
          status TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          current_dispatch_id TEXT REFERENCES dispatches(id) ON DELETE SET NULL,
          result_json TEXT,
          error TEXT,
          PRIMARY KEY(activation_id,ordinal)
        );
        CREATE UNIQUE INDEX pool_item_dispatch ON pool_items(current_dispatch_id);
        PRAGMA user_version=30;
      `));
      if(version<31)this.transaction(()=>this.db.exec("ALTER TABLE runs ADD COLUMN project_config TEXT; PRAGMA user_version=31;"));
      if(version<32)this.transaction(()=>this.db.exec("ALTER TABLE dispatches ADD COLUMN initial_head TEXT; PRAGMA user_version=32;"));
      if(version<33)this.transaction(()=>this.db.exec("ALTER TABLE runs ADD COLUMN finished_at TEXT; PRAGMA user_version=33;"));
      if(version<34)this.transaction(()=>this.db.exec(`CREATE TABLE project_config_changes(
        path TEXT PRIMARY KEY,run_id TEXT NOT NULL,before_json TEXT NOT NULL,after_json TEXT NOT NULL
      ); PRAGMA user_version=34;`));
      if(version<35)this.transaction(()=>this.db.exec(`CREATE TABLE project_config_write_windows(
        dispatch_id TEXT PRIMARY KEY REFERENCES dispatches(id) ON DELETE RESTRICT,
        before_snapshot TEXT, opened_at TEXT NOT NULL
      ); PRAGMA user_version=35;`));
      if(version<36)this.transaction(()=>this.db.exec(`ALTER TABLE runs ADD COLUMN project_config_mode TEXT
        CHECK(project_config_mode IN ('trusted','restricted','pending')); PRAGMA user_version=36;`));
      if(version<37)this.transaction(()=>this.db.exec(`CREATE TABLE session_config_decisions(
        id INTEGER PRIMARY KEY, session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
        cwd TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('trusted','restricted')),
        snapshot TEXT NOT NULL, revision TEXT NOT NULL, decided_at TEXT NOT NULL
      );
        CREATE INDEX session_config_decisions_by_session ON session_config_decisions(session_id,cwd,id);
        PRAGMA user_version=37;`));
      if(version<38)this.transaction(()=>this.db.exec(`CREATE TABLE project_config_confirmations(
        workspace TEXT NOT NULL, revision TEXT NOT NULL, confirmed_at TEXT NOT NULL,
        PRIMARY KEY(workspace,revision)
      ); PRAGMA user_version=38;`));
      if(version<39)this.transaction(()=>this.db.exec(`
        ALTER TABLE pool_items ADD COLUMN dispatches INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE pool_items ADD COLUMN business_failures INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE pool_items ADD COLUMN interruptions INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE pool_items ADD COLUMN quota_provider TEXT;
        ALTER TABLE pool_items ADD COLUMN quota_reset_at INTEGER;
        UPDATE pool_items SET dispatches=max(attempts,(SELECT count(*) FROM dispatches d JOIN pool_activations a ON a.run_id=d.run_id
          WHERE a.id=pool_items.activation_id AND d.token_id=pool_items.item_id AND d.turn_kind='pool_item')),
          business_failures=max(0,attempts-CASE WHEN status IN ('done','running','interrupted') THEN 1 ELSE 0 END),
          interruptions=CASE WHEN status='interrupted' THEN 1 ELSE 0 END,
          attempts=attempts-CASE WHEN status='interrupted' AND attempts>0 THEN 1 ELSE 0 END;
        PRAGMA user_version=39;`));
      if(version<40)this.transaction(()=>this.db.exec(`CREATE TABLE publication_intents(
        run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
        token_uid TEXT NOT NULL, sha TEXT NOT NULL
      ); PRAGMA user_version=40;`));
      if(version<41){
        const secureDelete=this.db.prepare('PRAGMA secure_delete').get()?.secure_delete;
        this.db.exec('PRAGMA secure_delete=ON');
        const removed=this.transaction(()=>{
          if(!removeConfigSnapshotText(this.db))return false;
          this.db.exec("INSERT OR REPLACE INTO workspace_settings VALUES('purgeConfigSnapshotText','1')");
          return true;
        });
        const requested=this.db.prepare("SELECT value FROM workspace_settings WHERE key='purgeConfigSnapshotText'").get();
        if(removed||requested){
          this.db.exec('VACUUM');
          if(this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy)
            throw Error('配置快照清理尚未完成。请关闭其他数据库读取进程后重试。');
        }
        this.transaction(()=>this.db.exec("DELETE FROM workspace_settings WHERE key='purgeConfigSnapshotText'; PRAGMA user_version=41;"));
        if(secureDelete===0)this.db.exec('PRAGMA secure_delete=OFF');
      }
      if(version<42)this.transaction(()=>this.db.exec(`ALTER TABLE publication_intents ADD COLUMN expected_ref TEXT;
        ALTER TABLE publication_intents ADD COLUMN last_error TEXT; PRAGMA user_version=42;`));
      // An additive journal can be ignored by the previous in-process reader.
      this.db.exec(`CREATE TABLE IF NOT EXISTS runner_tool_calls(
        dispatch_id TEXT NOT NULL REFERENCES dispatches(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL, attempt INTEGER NOT NULL, call_id TEXT NOT NULL,
        request_hash TEXT NOT NULL, result TEXT,
        PRIMARY KEY(dispatch_id,turn_id,attempt,call_id)
      );`);
    } catch (error) { this.db.close(); throw error; }
  }
  transaction<T>(fn: () => T): T {
    const nested=this.db.isTransaction;
    this.db.exec(nested?'SAVEPOINT knotu_transaction':'BEGIN IMMEDIATE');
    try {
      const result=fn();
      this.db.exec(nested?'RELEASE knotu_transaction':'COMMIT');
      return result;
    }catch(error){
      this.db.exec(nested?'ROLLBACK TO knotu_transaction; RELEASE knotu_transaction':'ROLLBACK');
      throw error;
    }
  }
  // Call only with the separate SQLite owner lock held. Acquiring it proves
  // any previous writer has released the OS-level lock, even after a crash.
  claimWriter() {
    return this.transaction(()=>{
      const recovered=Boolean(this.db.prepare('SELECT 1 FROM workspace_writer WHERE slot=1').get());
      this.db.prepare('INSERT OR REPLACE INTO workspace_writer VALUES(1,?,?)').run(process.pid,this.timestamp());
      return recovered;
    });
  }
  releaseWriter(){this.db.prepare('DELETE FROM workspace_writer WHERE slot=1').run();}

  timestamp(): string { return new Date().toISOString(); }
  listWorkflows() {
    return this.db.prepare(`SELECT id,name,pinned,updated_at,
      (SELECT json_extract(graph_json,'$.goal') FROM workflow_versions WHERE workflow_id=workflows.id ORDER BY rowid DESC LIMIT 1) AS goal,
      (SELECT json_extract(graph_json,'$.starterId') FROM workflow_versions WHERE workflow_id=workflows.id ORDER BY rowid DESC LIMIT 1) AS starterId,
      EXISTS(SELECT 1 FROM runs WHERE workflow_id=workflows.id) AS hasRuns,
      (SELECT status FROM runs WHERE workflow_id=workflows.id AND status IN ('running','paused')
        ORDER BY status='running' DESC,rowid DESC LIMIT 1) AS activeRunStatus,
      (SELECT count(*) FROM human_requests h JOIN runs r ON r.id=h.run_id
        WHERE r.workflow_id=workflows.id AND r.status<>'done' AND h.status='open' AND h.kind='approval') AS waitingApprovals,
      (SELECT count(*) FROM human_requests h JOIN runs r ON r.id=h.run_id
        WHERE r.workflow_id=workflows.id AND r.status<>'done' AND h.status='open' AND h.kind='question') AS waitingAnswers
      FROM workflows ORDER BY updated_at DESC,rowid DESC`)
      .all().map(row => ({ ...row, pinned:Boolean(row.pinned),hasRuns:Boolean(row.hasRuns) }));
  }
  workflowActiveRunStatus(id:string){
    return this.db.prepare(`SELECT status FROM runs WHERE workflow_id=? AND status IN ('running','paused')
      ORDER BY status='running' DESC,rowid DESC LIMIT 1`).get(id)?.status??null;
  }
  workflowHumanWaiting(id:string){
    return this.db.prepare(`SELECT count(*) FILTER (WHERE h.kind='approval') AS waitingApprovals,
      count(*) FILTER (WHERE h.kind='question') AS waitingAnswers
      FROM human_requests h JOIN runs r ON r.id=h.run_id
      WHERE r.workflow_id=? AND r.status<>'done' AND h.status='open'`).get(id);
  }
  workflow(id: string): WorkflowRow {
    const row = this.db.prepare('SELECT w.id,w.name,w.pinned,v.id AS version_id,v.graph_json FROM workflows w JOIN workflow_versions v ON v.workflow_id=w.id WHERE w.id=? ORDER BY v.rowid DESC LIMIT 1')
      .get(id) as WorkflowRow | undefined;
    if (!row) throw new HttpError(404, '找不到工作流。');
    return row;
  }
  version(id: string): Graph {
    const row = this.db.prepare('SELECT graph_json FROM workflow_versions WHERE id=?').get(id);
    if (!row) throw new HttpError(404, '找不到工作流版本。');
    return JSON.parse(String(row.graph_json)) as Graph;
  }
  projectConfigForVersion(id:string){
    const config=this.db.prepare('SELECT project_config FROM workflow_versions WHERE id=?').get(id)?.project_config;
    return typeof config==='string'?config:null;
  }
  versionNumber(workflowId: string, versionId: string) {
    return Number(this.db.prepare('SELECT count(*) AS n FROM workflow_versions WHERE workflow_id=? AND rowid <= '+
      '(SELECT rowid FROM workflow_versions WHERE id=?)').get(workflowId,versionId)!.n);
  }
  saveWorkflow(graph: Graph, id: string, create = false, expected?: string) {
    return this.transaction(() => this.saveWorkflowInTransaction(graph, id, create, expected));
  }
  saveWorkflowInTransaction(graph: Graph, id: string, create = false, expected?: string,forceVersion=false) {
    const now = this.timestamp(), versionId = randomUUID();
    const normalized=JSON.stringify({...graph,uid:id});
    if (create) this.db.prepare('INSERT INTO workflows (id,name,created_at,updated_at) VALUES (?,?,?,?)').run(id, graph.name, now, now);
    else {
      const previous = this.workflow(id);
      if (expected && expected !== previous.version_id) throw new HttpError(409, '工作流已在另一页面保存，请重新加载。');
      if(!forceVersion&&isDeepStrictEqual(JSON.parse(previous.graph_json),JSON.parse(normalized)))return {id,versionId:previous.version_id};
      this.db.prepare('UPDATE workflows SET name=?,updated_at=? WHERE id=?').run(graph.name, now, id);
    }
    // New Runs capture their baseline at launch. Older version snapshots remain readable.
    this.db.prepare('INSERT INTO workflow_versions (id,workflow_id,graph_json,created_at) VALUES (?,?,?,?)')
      .run(versionId,id,normalized,now);
    return { id, versionId };
  }
  pin(id: string, value: boolean) {
    if (!this.db.prepare('UPDATE workflows SET pinned=? WHERE id=?').run(Number(value), id).changes) throw new HttpError(404, '找不到工作流。');
  }
  assertRemovable(id:string){
    this.workflow(id);
    if (this.db.prepare("SELECT id FROM runs WHERE workflow_id=? AND status='running'").get(id) ||
      this.db.prepare("SELECT 1 FROM dispatches d JOIN runs r ON d.run_id=r.id WHERE r.workflow_id=? AND (d.status='running' OR d.process_clean=0 OR d.cleanup_error IS NOT NULL)").get(id))
      throw new HttpError(409,'请先暂停运行。');
  }
  remove(id: string) {
    this.transaction(() => {
      this.assertRemovable(id);
      this.db.prepare('DELETE FROM workflows WHERE id=?').run(id);
    });
  }
  graphForRun(row:RunRow) {
    return worktreeDefaults(this.version(row.workflow_version_id),Boolean(row.workspace_defaults&&row.base_sha),row.workspace_defaults===1);
  }
  run(id: string): RunRow {
    const row = this.db.prepare('SELECT * FROM runs WHERE id=?').get(id) as RunRow | undefined;
    if (!row) throw new HttpError(404, '找不到运行。');
    return row;
  }
  state(row: RunRow): RunState { return JSON.parse(row.state_json) as RunState; }
  listRuns(id: string) {
    this.workflow(id);
    return this.db.prepare(`SELECT r.id,workflow_version_id,r.status,reason,started_at,
      (SELECT count(*) FROM human_requests h WHERE h.run_id=r.id AND h.kind='approval' AND h.status='open' AND r.status<>'done') AS waitingApprovals,
      (SELECT count(*) FROM human_requests h WHERE h.run_id=r.id AND h.kind='question' AND h.status='open' AND r.status<>'done') AS waitingAnswers,
      (SELECT json_group_array(json_object('requestId',h.id,'kind',h.kind,'title',json_extract(h.prompt_json,'$.title')))
        FROM human_requests h WHERE h.run_id=r.id AND h.status='open' AND r.status<>'done') AS requests_json
      FROM runs r WHERE workflow_id=? ORDER BY r.rowid DESC`).all(id).map(({requests_json,...run})=>({
        ...run,id:String(run.id),waitingRequests:JSON.parse(String(requests_json))
      }));
  }
  assertRunRemovable(id:string){
    const run=this.run(id);
    if(this.db.prepare('SELECT 1 FROM publication_intents WHERE run_id=?').get(id))
      throw new HttpError(409,'有待对账的 Git 发布。');

    if(run.status!=='done'||this.db.prepare("SELECT 1 FROM dispatches WHERE run_id=? AND "+
        "(status IN ('running','waiting') OR process_clean=0 OR cleanup_error IS NOT NULL)").get(id))
      throw new HttpError(409,'只可删除已结束且完成进程清理的运行。');
    return run;
  }
  removeRun(id:string){
    this.transaction(()=>{
      this.assertRunRemovable(id);
      this.db.prepare(`UPDATE agent_sessions SET run_id=(
        SELECT d.run_id FROM dispatches d WHERE d.session_id=agent_sessions.id AND d.run_id<>? ORDER BY d.rowid DESC LIMIT 1
      ) WHERE run_id=? AND EXISTS(SELECT 1 FROM dispatches d WHERE d.session_id=agent_sessions.id AND d.run_id<>?)`).run(id,id,id);
      this.db.prepare('DELETE FROM runs WHERE id=?').run(id);
    });
  }
  writeRun(id: string, state: RunState, status: RunStatus, reason: string | null = null) {
    this.db.prepare(`UPDATE runs SET state_json=?,status=?,reason=?,revision=revision+1,
      finished_at=CASE WHEN ?='done' THEN coalesce(finished_at,?) ELSE NULL END WHERE id=?`)
      .run(JSON.stringify(state),status,reason,status,this.timestamp(),id);
  }
  runningIds(): string[] {
    return this.db.prepare("SELECT id FROM runs WHERE status='running' ORDER BY rowid").all().map(row => String(row.id));
  }
  dispatch(id: string): DispatchRow | undefined {
    return this.db.prepare('SELECT * FROM dispatches WHERE id=?').get(id) as DispatchRow | undefined;
  }
  dispatches(id: string): DispatchRow[] {
    return this.db.prepare('SELECT * FROM dispatches WHERE run_id=? ORDER BY rowid').all(id) as DispatchRow[];
  }
  logs(id: string, all = false): RunLog[] {
    const limit = all ? '' : ' LIMIT 200';
    return this.db.prepare("SELECT payload_json FROM orchestration_log WHERE run_id=? AND kind='record' ORDER BY id DESC" + limit)
      .all(id).reverse().map(row => JSON.parse(String(row.payload_json)) as RunLog);
  }
  log(id: string, entries: RunLog[]) {
    const insert = this.db.prepare("INSERT INTO orchestration_log (run_id,kind,payload_json,ts,payload_bytes) VALUES (?,'record',?,?,?)");
    for (const entry of entries){
      const payload=JSON.stringify(redactObservability(entry,this.observationSecrets()));
      insert.run(id,payload,this.timestamp(),Buffer.byteLength(payload));
    }
  }
  securityEvent(source:string,event:string){
    this.transaction(()=>{
      this.db.prepare('INSERT INTO security_events(at,source,event) VALUES(?,?,?)').run(this.timestamp(),source,event);
      this.db.exec('DELETE FROM security_events WHERE id IN (SELECT id FROM security_events ORDER BY id DESC LIMIT -1 OFFSET 1000)');
    });
  }
  requireManualReplay(id:string){
    this.db.prepare('UPDATE runs SET manual_replay=1 WHERE id=?').run(id);
  }
  recordDispatchSideEffects(id:string){
    this.db.prepare('UPDATE dispatches SET side_effects=1 WHERE id=? AND side_effects=0').run(id);
  }
  recordProcess(id: string, identity: unknown) {
    const updated = this.db.prepare("UPDATE dispatches SET process_json=?,process_clean=0 WHERE id=? AND status='running'").run(JSON.stringify(identity), id);
    if (!updated.changes) throw Error('CLI 派发已取消。');
  }
  uncleanProcesses(): DispatchRow[] {
    return this.db.prepare('SELECT * FROM dispatches WHERE process_clean=0 AND process_json IS NOT NULL').all() as DispatchRow[];
  }
  recordCleanup(id: string, clean: boolean) {
    this.db.prepare('UPDATE dispatches SET process_clean=?,cleanup_error=? WHERE id=?')
      .run(Number(clean), clean ? null : '需要人工确认上一派发的残留进程已结束。确认前此工作流无法重试。', id);
  }
  restoreHumanWait(id:string,state:RunState):RunState{
    const waiting=this.db.prepare(`SELECT h.token_uid FROM human_requests h LEFT JOIN dispatches d ON d.id=h.dispatch_id
      WHERE h.run_id=? AND h.status IN ('open','resolved') AND h.consumed_at IS NULL
      AND (h.kind='approval' OR (h.handed_off_at IS NOT NULL AND d.status='waiting' AND d.wait_reason='human' AND d.process_clean=1 AND d.cleanup_error IS NULL))`).all(id);
    const reserved=new Set([...state.running,...waiting.map(row=>String(row.token_uid))]);
    return {...state,running:state.queue.filter(token=>reserved.has(token.uid)).map(token=>token.uid)};
  }

  suspendStaticChannels(runId?:string){
    const scope=runId??null;
    this.db.prepare(`UPDATE delegations SET status=CASE WHEN EXISTS (
      SELECT 1 FROM dispatches p WHERE p.id=parent_dispatch_id AND p.status='waiting'
        AND p.wait_reason IN ('ask','delegation') AND p.process_clean=1 AND p.cleanup_error IS NULL
    ) THEN CASE WHEN status='running' THEN 'interrupted' ELSE status END ELSE 'cancelled' END
      WHERE team_id IS NULL AND status IN ('queued','running','interrupted') AND (? IS NULL OR run_id=?)`).run(scope,scope);
    this.db.prepare(`UPDATE dispatches SET status='interrupted' WHERE id IN (
      SELECT child_dispatch_id FROM delegations WHERE status='interrupted' AND team_id IS NULL
      AND (? IS NULL OR run_id=?)) AND status='cancelled'`).run(scope,scope);
  }

  staticInterruptedDelegate(id:string){
    return this.db.prepare(`SELECT g.id,g.run_id,g.mode,g.to_node FROM delegations g JOIN dispatches d ON d.id=g.child_dispatch_id
      JOIN dispatches p ON p.id=g.parent_dispatch_id WHERE g.team_id IS NULL AND g.status='interrupted' AND d.id=?
      AND p.status='waiting' AND d.status='interrupted'`).get(id);
  }

  resumeStaticDelegate(id:string,explicit=false){
    const assignment=this.staticInterruptedDelegate(id),dispatch=this.dispatch(id);
    if(!assignment||dispatch?.process_clean!==1||dispatch.cleanup_error)return false;
    if(!explicit&&assignment.mode!=='ask'){
      const node=this.graphForRun(this.run(String(assignment.run_id))).nodes.find(node=>node.id===assignment.to_node);
      if(node?.type!=='agent'||node.permission!=='read-only')return false;
    }
    this.db.prepare("UPDATE delegations SET status='queued',child_dispatch_id=NULL WHERE id=?").run(String(assignment.id));
    this.db.prepare("UPDATE dispatches SET status='retried' WHERE id=?").run(id);
    return true;
  }

  restoreChannelWait(id:string,state:RunState):RunState{
    const waiting=new Set(this.dispatches(id).filter(d=>d.turn_kind==='workflow'&&d.status==='waiting'&&
      (d.wait_reason==='ask'||d.wait_reason==='delegation'||d.wait_reason==='meeting')).map(d=>d.token_id));
    const reserved=new Set([...state.running,...waiting]);
    return {...state,running:state.queue.filter(token=>reserved.has(token.uid)).map(token=>token.uid)};
  }

  resumeCleanPoolItems(dispatchId?:string){
    const rows=this.db.prepare(`SELECT d.id FROM dispatches d JOIN pool_items i ON i.current_dispatch_id=d.id
      JOIN pool_activations a ON a.id=i.activation_id WHERE a.status='active' AND i.status='interrupted'
      AND d.status='interrupted' AND d.process_clean=1 AND d.cleanup_error IS NULL AND (? IS NULL OR d.id=?)`)
      .all(dispatchId??null,dispatchId??null);
    for(const {id} of rows){
      this.db.prepare("UPDATE pool_items SET status='queued',error=NULL,current_dispatch_id=NULL WHERE current_dispatch_id=?").run(String(id));
      this.db.prepare("UPDATE dispatches SET status='retried' WHERE id=?").run(String(id));
    }
    return rows.length;
  }

  restorePoolWait(id:string,state:RunState):RunState{
    const pools=this.db.prepare("SELECT token_uid FROM pool_activations WHERE run_id=? AND status='active'").all(id);
    const reserved=new Set([...state.running,...pools.map(row=>String(row.token_uid))]);
    return {...state,running:state.queue.filter(token=>reserved.has(token.uid)).map(token=>token.uid)};
  }

  cancelHumanRequests(id:string){
    this.db.prepare("UPDATE human_requests SET status='cancelled',revision=revision+1 WHERE run_id=? AND status IN ('open','resolved') AND consumed_at IS NULL").run(id);
  }

  recover(reset: (state: RunState) => RunState) {
    this.transaction(() => {
      const ids = this.runningIds(), now = this.timestamp();
      this.db.exec(`UPDATE team_ledgers AS l SET elapsed_ms=min(max_wall_ms,elapsed_ms+max(0,coalesce((
        SELECT CAST(unixepoch(max(e.ts),'subsec')*1000 AS INTEGER)
        FROM events e JOIN dispatches d ON d.id=e.dispatch_id JOIN team_activations a ON a.id=d.team_id
        WHERE a.run_id=l.run_id AND a.owner_node=l.owner_node AND d.status IN ('running','waiting','retrying')
      ),active_since)-active_since)),active_count=0,active_since=NULL WHERE active_count>0;`);
      this.db.exec(`UPDATE runs SET manual_replay=1 WHERE status<>'done' AND EXISTS(
        SELECT 1 FROM dispatches d WHERE d.run_id=runs.id AND d.side_effects=1 AND d.status IN ('running','waiting','retrying')
      );`);
      const quotaPaused="run_id IN (SELECT id FROM runs WHERE status='paused' AND reason LIKE '额度等待 · %')";
      this.db.prepare(`UPDATE dispatches SET status='interrupted',ended_at=?
        WHERE status IN ('running','waiting','retrying') AND NOT (status='waiting' AND (
          (${quotaPaused} AND coalesce(wait_reason,'') IN ('delegation','meeting','ask')) OR
          (team_id IS NULL AND wait_reason IN ('ask','delegation') AND process_clean=1 AND cleanup_error IS NULL) OR
          (wait_reason IN ('human','submission') AND process_clean=1 AND cleanup_error IS NULL)
        ))`).run(now);
      this.db.exec("UPDATE pool_items SET status='interrupted',attempts=max(0,attempts-1),interruptions=interruptions+1,error='Knotu 已重启。' WHERE status='running'");
      this.resumeCleanPoolItems();
      this.suspendStaticChannels();
      for(const {child_dispatch_id} of this.db.prepare("SELECT child_dispatch_id FROM delegations WHERE team_id IS NULL AND status='interrupted'").all())
        if(typeof child_dispatch_id==='string')this.resumeStaticDelegate(child_dispatch_id);
      this.db.exec(`UPDATE delegations SET status='interrupted',team_reserved=0 WHERE team_id IS NOT NULL AND status='running';
        UPDATE mailbox SET status='cancelled',team_reserved=0 WHERE status='queued' AND team_id IS NULL AND NOT (${quotaPaused});`);
      for (const id of ids) this.writeRun(id, this.restoreChannelWait(id,this.restorePoolWait(id,this.restoreHumanWait(id,reset(this.state(this.run(id)))))), 'paused', this.dispatches(id).find(dispatch=>dispatch.cleanup_error)?.cleanup_error ?? 'Knotu 已重启，请确认后重试。');
    });
  }
}
