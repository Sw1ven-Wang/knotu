import { adapters } from './adapters/index.js';
import { existsSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import type { AgentNode, Cli } from '@weave/core';
import type { EventLogStore } from './event-log.js';
import { HttpError, Store } from './store.js';
import type { RunRow } from './store.js';
import { savedMember } from './supervisor.js';

type Policy = NonNullable<AgentNode['sessionPolicy']>;
export type SessionRow = {
  id: string; node_key: string; workflow_id: string; cli: Cli; cli_session_id: string | null;
  policy: Policy; purpose?:'workflow'|'consultation'; pool_worker?:number; status: string; run_id: string; provider_scope: string | null; cwd?:string|null;
};
const sessionIdPattern = /^[A-Za-z0-9_-]{8,128}$/;

export function terminalCommand(workspace: string, cli: Cli, id: string | null, platform=process.platform): string | null {
  if (!id || !sessionIdPattern.test(id) || /[\r\n]/.test(workspace)) return null;
  const resume=adapters[cli].resumeCommand;
  if (platform==='win32') {
    if (/["%!]/.test(workspace)) return null;
    return 'cd /d "'+workspace+'" && '+resume+id;
  }
  const quoted="'"+workspace.replaceAll("'","'\\''")+"'";
  return 'cd '+quoted+' && '+resume+id;
}

export class Sessions {
  constructor(private store: Store, private workspace: string,private eventLog:EventLogStore) {}
  private scope(node: AgentNode): string {
    const profile=node.providerProfile && this.store.db.prepare('SELECT kind, base_url, model FROM provider_profiles WHERE id=?').get(node.providerProfile);
    return createHash('sha256').update(JSON.stringify([
      ...(node.workspace==='worktree'?['worktree']:[]),node.providerProfile || '',profile ? [profile.kind,profile.base_url] : null,node.model || (profile && profile.model) || '',
    ])).digest('hex');
  }
  select(row: RunRow, node: AgentNode): SessionRow | undefined {
    const policy = node.sessionPolicy ?? 'fresh';
    if (policy === 'fresh') return;
    return (policy === 'run'
      ? this.store.db.prepare("SELECT * FROM agent_sessions WHERE workflow_id=? AND node_key=? AND cli=? AND purpose='workflow' AND pool_worker=0 AND policy='run' AND run_id=? AND provider_scope=?")
        .get(row.workflow_id, node.id, node.cli, row.id, this.scope(node))
      : this.store.db.prepare("SELECT * FROM agent_sessions WHERE workflow_id=? AND node_key=? AND cli=? AND purpose='workflow' AND pool_worker=0 AND policy='persistent' AND provider_scope=?")
        .get(row.workflow_id, node.id, node.cli,this.scope(node))) as SessionRow | undefined;
  }
  messageSession(row:RunRow,node:AgentNode):SessionRow|undefined {
    return this.store.db.prepare("SELECT * FROM agent_sessions WHERE run_id=? AND node_key=? AND cli=? AND purpose='workflow' AND pool_worker=0 AND provider_scope=? AND cli_session_id IS NOT NULL ORDER BY rowid DESC LIMIT 1")
      .get(row.id,node.id,node.cli,this.scope(node)) as SessionRow|undefined;
  }
  reserve(row: RunRow, node: AgentNode, purpose:'workflow'|'consultation'|'pool'='workflow'): SessionRow {
    const previous = purpose==='workflow'?this.select(row,node):undefined;
    if (previous) {
      if (this.busy(previous.id)) throw new HttpError(409, '此会话正在执行。');
      this.store.db.prepare("UPDATE agent_sessions SET run_id=?,status='busy' WHERE id=?").run(row.id, previous.id);
      return { ...previous, run_id: row.id, status: 'busy' };
    }
    const session: SessionRow = { id: randomUUID(), node_key: node.id, workflow_id: row.workflow_id,
      cli: node.cli, cli_session_id: null, policy:purpose==='workflow'?node.sessionPolicy??'fresh':'fresh',purpose:purpose==='pool'?'workflow':purpose,pool_worker:Number(purpose==='pool'),status: 'busy', run_id: row.id, provider_scope:this.scope(node) };
    this.store.db.prepare("INSERT INTO agent_sessions (id,node_key,workflow_id,cli,policy,status,run_id,provider_scope,purpose,pool_worker) VALUES (?,?,?,?,?,'busy',?,?,?,?)")
      .run(session.id, session.node_key, session.workflow_id, session.cli, session.policy, session.run_id,session.provider_scope,session.purpose!,session.pool_worker!);
    return session;
  }
  busy(id: string): boolean {
    return Boolean(this.store.db.prepare("SELECT 1 FROM dispatches WHERE session_id=? AND (status IN ('running','waiting') OR process_clean=0 OR       (status='interrupted' AND EXISTS(SELECT 1 FROM human_requests h WHERE h.dispatch_id=dispatches.id       AND h.kind='question' AND h.status IN ('open','resolved') AND h.consumed_at IS NULL))) LIMIT 1").get(id));
  }
  get(id: string): SessionRow {
    const row = this.store.db.prepare('SELECT * FROM agent_sessions WHERE id=?').get(id) as SessionRow | undefined;
    if (!row) throw new HttpError(404, '找不到 Agent 会话。');
    return row;
  }
  updateCliId(id: string, cliId: string | null) {
    if (cliId !== null && !sessionIdPattern.test(cliId)) return;
    this.store.db.prepare('UPDATE agent_sessions SET cli_session_id=? WHERE id=?').run(cliId, id);
  }
  idle(id: string | null) {
    if (id && !this.busy(id)) this.store.db.prepare("UPDATE agent_sessions SET status='idle' WHERE id=?").run(id);
  }
  sequence(id: string) {
    return Number(this.store.db.prepare('SELECT coalesce(MAX(seq),0) AS seq FROM events WHERE dispatch_id=?').get(id)?.seq);
  }
  terminal(session: SessionRow) {
    if(session.pool_worker||session.purpose==='consultation'||savedMember(this.store,session.run_id,session.node_key))return null;
    return terminalCommand(session.cwd??this.workspace,session.cli,session.cli_session_id);
  }
  node(session:SessionRow){
    return this.store.graphForRun(this.store.run(session.run_id)).nodes.find(node=>node.id===session.node_key)??
      savedMember(this.store,session.run_id,session.node_key);
  }
  canTakeOver(session: SessionRow): boolean {
    if(session.pool_worker||session.purpose==='consultation')return false;
    const run=this.store.run(session.run_id);
    const node=this.node(session);
    if(session.cwd&&!existsSync(session.cwd))return false;
    if(node?.type!=='agent'||session.provider_scope!==this.scope(node))return false;
    if(session.policy==='persistent'&&this.store.db.prepare("SELECT 1 FROM runs WHERE workflow_id=? AND status='running' LIMIT 1").get(session.workflow_id))return false;
    return Boolean(session.cli_session_id && sessionIdPattern.test(session.cli_session_id) && !this.busy(session.id) && run.status !== 'running' &&
      !this.store.db.prepare("SELECT 1 FROM dispatches WHERE run_id=? AND (status IN ('running','waiting') OR process_clean=0) LIMIT 1").get(session.run_id));
  }
  list(workflowId:string,nodeId:string,before?:string) {
    this.store.workflow(workflowId);
    const rows=this.store.db.prepare(`SELECT * FROM agent_sessions WHERE workflow_id=? AND node_key=? AND
      (? IS NULL OR rowid<(SELECT rowid FROM agent_sessions WHERE id=? AND workflow_id=? AND node_key=?))
      ORDER BY rowid DESC LIMIT 50`).all(workflowId,nodeId,before??null,before??null,workflowId,nodeId) as SessionRow[];
    return rows.map(row => {
      const busy = this.busy(row.id), canTakeOver = this.canTakeOver(row);
      const node=this.node(row);
      const providerConfigured=node?.type==='agent'&&Boolean(node.providerProfile);
      return { ...row, busy, canTakeOver, providerConfigured, terminal: canTakeOver ? this.terminal(row) : null };
    });
  }
  turns(session:SessionRow,before?:string) {
    const rows=this.store.db.prepare(`SELECT id,run_id,attempt,status,turn_kind,wait_reason,started_at,ended_at FROM dispatches
      WHERE session_id=? AND (? IS NULL OR rowid<(SELECT rowid FROM dispatches WHERE id=? AND session_id=?))
      ORDER BY rowid DESC LIMIT 100`).all(session.id,before??null,before??null,session.id).reverse();
    return rows;
  }
  events(id:string,after:number) {
    return this.eventLog.page(id,{after,tail:500}).events;
  }
}
