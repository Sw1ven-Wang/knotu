import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { AgentNode } from '@weave/core';
import { cliEnvironment } from './cli-environment.js';
import { HttpError, Store } from './store.js';
import type { RunRow } from './store.js';

export const shortRun = (id: string) => id.slice(0, 12);
const hash = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 24);

export function git(cwd: string, args: string[], limit = 4 * 1024 * 1024) {
  const env = cliEnvironment(process.env);
  for (const name of Object.keys(env)) if (/^GIT_/i.test(name)) delete env[name];
  Object.assign(env, {GIT_TERMINAL_PROMPT:'0', GIT_EDITOR:'true', GIT_NO_REPLACE_OBJECTS:'1', LC_ALL:'C'});
  return execFileSync('git', ['-c','core.hooksPath='+ (process.platform==='win32'?'NUL':'/dev/null'),
    '-c','commit.gpgSign=false','-c','rerere.enabled=false','-c','merge.autoStash=false', ...args], {
    cwd, env, encoding:'utf8', stdio:['ignore','pipe','pipe'], maxBuffer:limit, timeout:30000, windowsHide:true,
  });
}

export const head = (path: string) => git(path,['rev-parse','--verify','HEAD^{commit}']).trim();
const clean = (path: string) => !git(path,['status','--porcelain=v1','--untracked-files=all','--ignore-submodules=none']);
type Tree = {path:string; run_id:string; base:string; persistent:number; branch:string};
export class Worktrees {
  constructor(private store: Store, readonly workspace: string, readonly root: string) {}
  baseline(): string | null {
    try {return head(this.workspace);} catch {return null;}
  }
  pathFor(row: Pick<RunRow,'id'|'workflow_id'>, node: Pick<AgentNode,'id'|'sessionPolicy'>) {
    const persistent = node.sessionPolicy==='persistent';
    return join(this.root,persistent?'persistent':'runs',persistent?hash(row.workflow_id):row.id,hash(node.id));
  }
  private tree(path: string) {
    return this.store.db.prepare('SELECT * FROM worktrees WHERE path=?').get(path) as Tree|undefined;
  }
  dirtyPersistent(row: Pick<RunRow,'id'|'workflow_id'>, node: AgentNode): boolean {
    const path=this.pathFor(row,node);
    return existsSync(path) && !clean(path);
  }
  use(row: RunRow, node: Pick<AgentNode,'id'|'name'|'sessionPolicy'>, base: string) {
    const path=this.pathFor(row,node), persistent=node.sessionPolicy==='persistent';
    const repo=git(this.workspace,['rev-parse','--show-toplevel']).trim();
    const rel=relative(repo,path);
    if(!rel || (!rel.startsWith('..'+sep) && rel!=='..' && !isAbsolute(rel)))
      throw new HttpError(422,'Weave 状态目录必须在 Git 工作区之外。');
    const branch='weave/'+shortRun(row.id)+'/'+(/^[a-zA-Z0-9_-]{1,70}$/.test(node.id)?node.id:hash(node.id));
    const previous=this.tree(path);
    if(previous?.run_id===row.id && previous.base===base && existsSync(path)) return path;
    if(previous && existsSync(path)) {
      if(!clean(path))throw new HttpError(409,'隔离工作区有未提交改动，请先处理：'+path);
      git(path,['switch','-C',branch,base]);
    }else{
      mkdirSync(this.root,{recursive:true,mode:0o700});
      if(existsSync(path))throw new HttpError(409,'隔离工作区路径已被占用。');
      // Record ownership before invoking Git so recovery can remove an incomplete worktree.
      this.store.db.prepare('INSERT OR REPLACE INTO worktrees(path,run_id,base,persistent,branch) VALUES(?,?,?,?,?)').run(path,row.id,base,Number(persistent),branch);
      git(this.workspace,['worktree','add','-B',branch,path,base]);
    }
    this.store.db.prepare('UPDATE worktrees SET run_id=?,base=?,branch=? WHERE path=?').run(row.id,base,branch,path);
    return path;
  }
  cleanup() {
    const rows=this.store.db.prepare(
      "SELECT w.* FROM worktrees w LEFT JOIN runs r ON r.id=w.run_id "+
      "WHERE (r.id IS NULL OR (r.status='done' AND w.persistent=0)) "+
      "AND NOT EXISTS (SELECT 1 FROM dispatches d WHERE d.run_id=w.run_id AND "+
      "(d.process_clean=0 OR d.status IN ('running','waiting')))"
    ).all() as Tree[];
    for(const row of rows) {
      try {
        if(existsSync(row.path) && !clean(row.path)) continue;
        try {git(this.workspace,['worktree','remove',row.path]);}
        catch (error) {if(existsSync(row.path) || git(this.workspace,['worktree','list','--porcelain']).includes('worktree '+row.path)) throw error;}
        this.store.db.prepare('DELETE FROM worktrees WHERE path=?').run(row.path);
      } catch { /* Keep the record for recovery or inspection. */ }
    }
  }
}
