import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { lstat, opendir } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import type { AgentNode } from '@knotu/core';
import { cliEnvironment } from './cli-environment.js';
import { HttpError, Store } from './store.js';
import type { RunRow } from './store.js';
import { slotName } from './member-isolation.js';

export const shortRun = (id: string) => id.slice(0, 12);
const hash = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 24);

type Registration = {root:string; gitdir:string|null; marker:string|null};
const registrations = new Map<string,Registration>();
const inside = (root:string,path:string) => {
  const rel=relative(root,path);
  return rel===''||(!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+sep));
};

function checkedWorktree(cwd:string): string[] {
  for(const entry of registrations.values()){
    if(!inside(entry.root,cwd))continue;
    const path=join(entry.root,'.git');
    try{
      if(entry.gitdir&&entry.marker&&realpathSync(entry.root)===entry.root&&inside(entry.root,realpathSync(cwd))&&
          lstatSync(path).isFile()&&lstatSync(path).size<4096&&readFileSync(path,'utf8')===entry.marker)
        return ['--git-dir='+entry.gitdir,'--work-tree='+entry.root];
    }catch{ /* Report a consistent error on missing or replaced metadata. */ }
    throw new HttpError(409,'隔离工作区 Git 登记文件已变化，请检查：'+path);
  }
  return [];
}

export function gitArgs(cwd:string,args:string[]){
  return ['--no-pager',...checkedWorktree(cwd),'-c','core.hooksPath='+ (process.platform==='win32'?'NUL':'/dev/null'),
    '-c','core.fsmonitor=false','-c','core.untrackedCache=false','-c','submodule.recurse=false',
    '-c','diff.ignoreSubmodules=all','-c','status.submoduleSummary=false','-c','protocol.allow=never',
    '-c','core.sshCommand=false','-c','credential.helper=','-c','diff.external=','-c','core.pager=',
    '-c','commit.gpgSign=false','-c','rerere.enabled=false','-c','merge.autoStash=false', ...args];
}

export function gitEnvironment(base=process.env){
  const env=cliEnvironment(base);
  for(const name of Object.keys(env))if(/^GIT_/i.test(name))delete env[name];
  return Object.assign(env,{GIT_TERMINAL_PROMPT:'0',GIT_EDITOR:'true',GIT_NO_REPLACE_OBJECTS:'1',LC_ALL:'C'});
}

const execGit=promisify(execFile);
export async function git(cwd: string, args: string[], limit = 4 * 1024 * 1024, commitDate?:string,timeout=30000) {
  const {stdout}=await execGit('git',gitArgs(cwd,args),{
    cwd,env:{...gitEnvironment(),...(commitDate?{GIT_AUTHOR_DATE:commitDate,GIT_COMMITTER_DATE:commitDate}:{})},encoding:'utf8',maxBuffer:limit,timeout,windowsHide:true,
  });
  return stdout;
}

export const head = async (path: string) => (await git(path,['rev-parse','--verify','HEAD^{commit}'])).trim();
const clean = async (path: string) => !(await git(path,['status','--porcelain=v1','--untracked-files=all','--ignore-submodules=all']));

type Tree = {purpose?:string|null;path:string; run_id:string; base:string; persistent:number; branch:string; gitdir:string|null; marker:string|null};
export class Worktrees {
  private readonly locks=new Map<string,Promise<unknown>>();

  private readonly removing=new Set<string>();
  constructor(private store: Store, readonly workspace: string, readonly root: string,
    private readonly defaultRetentionDays=7,private readonly fixedRetention=false) {}
  get retentionDays(){return this.fixedRetention?this.defaultRetentionDays:this.store.retentionDays().persisted??this.defaultRetentionDays;}

  isRemoving(cwd:string){
    return [...this.removing].some(path=>inside(path,cwd));
  }

  async maintenance(){
    const reclaimable=new Set(this.completedTrees(true).map(row=>row.path));
    const expired=new Set(this.completedTrees().map(row=>row.path));
    let partial=false;
    async function bytes(path:string):Promise<number>{
      try{
        const info=await lstat(path);
        if(info.isFile())return process.platform!=='win32'&&Number.isFinite(info.blocks)?info.blocks*512:info.size;
        if(!info.isDirectory())return 0;
        let total=0;
        for await(const entry of await opendir(path))total+=await bytes(join(path,entry.name));
        return total;
      }catch(error){
        if((error as NodeJS.ErrnoException).code!=='ENOENT')partial=true;
        return 0;
      }
    }
    const rows=this.store.db.prepare('SELECT path,persistent FROM worktrees ORDER BY path').all();
    const trees=[];
    for(const row of rows){
      const path=String(row.path);
      if(path===this.root||!inside(this.root,path))continue;
      // A replaced worktree root must never redirect a size scan outside Knotu's state.
      try{if(realpathSync(path)!==path){partial=true;continue;}}
      catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')partial=true;continue;}
      trees.push({path,bytes:await bytes(path),reclaimable:reclaimable.has(path),
        retained:reclaimable.has(path)&&!expired.has(path),persistent:Boolean(row.persistent)});
    }
    return {retentionDays:this.retentionDays,count:trees.length,bytes:trees.reduce((sum,tree)=>sum+tree.bytes,0),partial,trees};
  }

  async withPath<T>(path:string,operation:()=>Promise<T>):Promise<T>{
    const previous=this.locks.get(path);
    const next=(previous??Promise.resolve()).catch(()=>{}).then(operation);
    this.locks.set(path,next);
    try{return await next;}
    finally{if(this.locks.get(path)===next)this.locks.delete(path);}
  }

  async recover() {
    for(const row of this.store.db.prepare('SELECT * FROM worktrees').all() as Tree[]){
      registrations.set(row.path,{root:row.path,gitdir:row.gitdir,marker:row.marker});
      if(!row.gitdir&&existsSync(row.path)){
        try{await this.register(row.path);}catch{ /* Legacy worktree must prove its registration before use. */ }
      }
    }
  }
  private async register(path:string) {
    const common=(await git(this.workspace,['rev-parse','--path-format=absolute','--git-common-dir'])).trim();
    const registry=join(common,'worktrees'), markerPath=join(path,'.git');
    for(const item of readdirSync(registry,{withFileTypes:true})){
      if(!item.isDirectory())continue;
      const gitdir=join(registry,item.name);
      let checkoutMarker:string;
      try{checkoutMarker=readFileSync(join(gitdir,'gitdir'),'utf8').trim();}
      catch(error){
        // Another checkout may have reserved its registry directory before Git writes the marker.
        if((error as NodeJS.ErrnoException).code==='ENOENT')continue;
        throw error;
      }
      if(resolve(checkoutMarker)!==markerPath)continue;
      const marker=lstatSync(markerPath).isFile()?readFileSync(markerPath,'utf8'):null;
      if(!marker?.startsWith('gitdir: ')||relative(gitdir,resolve(path,marker.slice(8).trimEnd()))!=='')
        throw new HttpError(409,'隔离工作区 Git 登记文件已变化，请检查：'+markerPath);
      this.store.db.prepare('UPDATE worktrees SET gitdir=?,marker=? WHERE path=?').run(gitdir,marker,path);
      registrations.set(path,{root:path,gitdir,marker});
      return;
    }
    throw new HttpError(409,'找不到隔离工作区的 Git 登记：'+path);
  }
  async baseline(): Promise<string | null> {
    try {return await head(this.workspace);} catch {return null;}
  }
  private async repoRoot() {
    return (await git(this.workspace,['rev-parse','--show-toplevel'])).trim();
  }
  async repositoryWriteRoots(includeProject=true){
    try{
      const root=await this.repoRoot();
      const [common,administration]=(await git(this.workspace,
        ['rev-parse','--path-format=absolute','--git-common-dir','--absolute-git-dir'])).trimEnd().split(/\r?\n/);
      const marker=join(root,'.git');
      const paths=includeProject?[root,common,administration]:[common,administration,...(existsSync(marker)?[marker]:[])];
      return [...new Set(paths.map(path=>realpathSync(path)))];
    }catch{return [];}
  }
  async cwd(path:string, create=false) {
    const root=await this.repoRoot();
    const subdir=relative(root,this.workspace);
    if(!subdir)return path;
    if(!inside(root,this.workspace))throw new HttpError(409,'无法映射项目子目录。');
    const cwd=join(path,subdir);
    if(create){
      checkedWorktree(path);
      let candidate=path;
      for(const part of subdir.split(sep)){
        candidate=join(candidate,part);
        try{mkdirSync(candidate);}
        catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
        if(!lstatSync(candidate).isDirectory()||realpathSync(candidate)!==candidate)
          throw new HttpError(409,'隔离工作区子目录已重定向：'+candidate);
      }
    }
    return cwd;
  }
  pathFor(row: Pick<RunRow,'id'|'workflow_id'>, node: Pick<AgentNode,'id'|'sessionPolicy'>) {
    const member=this.store.db.prepare(`SELECT (SELECT count(*) FROM run_members prior
      WHERE prior.run_id=member.run_id AND prior.rowid<=member.rowid) AS slot
      FROM run_members member WHERE member.run_id=? AND member.member_id=?`).get(row.id,node.id);
    if(member)return join(this.memberRoot,row.id,slotName(Number(member.slot)));
    const persistent = node.sessionPolicy==='persistent';
    return join(this.root,persistent?'persistent':'runs',persistent?hash(row.workflow_id):row.id,hash(node.id));
  }
  get memberRoot(){return join(this.root,'members');}
  private tree(path: string) {
    return this.store.db.prepare('SELECT * FROM worktrees WHERE path=?').get(path) as Tree|undefined;
  }
  async dirtyPersistent(row: Pick<RunRow,'id'|'workflow_id'>, node: AgentNode): Promise<boolean> {
    const path=this.pathFor(row,node);
    return existsSync(path) && !(await clean(path));
  }
  assertPersistentAvailable(row:Pick<RunRow,'id'|'workflow_id'>, node:Pick<AgentNode,'id'|'name'|'sessionPolicy'>) {
    if(node.sessionPolicy!=='persistent')return;
    const candidates=this.store.db.prepare(
      "SELECT r.* FROM runs r WHERE r.workflow_id=? AND r.id<>? AND (r.status<>'done' OR EXISTS "+
      "(SELECT 1 FROM dispatches d WHERE d.run_id=r.id AND (d.status IN ('running','waiting') OR d.process_clean=0)))"
    ).all(row.workflow_id,row.id) as RunRow[];
    const recorded=this.tree(this.pathFor(row,node));
    const owner=candidates.find(run=>recorded?.run_id===run.id||this.store.graphForRun(run).nodes.some(candidate=>
      candidate.type==='agent'&&candidate.id===node.id&&candidate.workspace==='worktree'&&candidate.sessionPolicy==='persistent'));
    if(owner)throw new HttpError(409,node.name+' 的跨运行隔离工作区正在使用，请先完成运行 '+owner.id+'。');
  }

  private async createRef(name:string,base:string) {
    try{await git(this.workspace,['update-ref',name,base,'0'.repeat(base.length)]);}
    catch{throw new HttpError(409,'无法新建隔离引用（同名引用可能已存在）：'+name);}
  }
  use(row: RunRow, node: Pick<AgentNode,'id'|'name'|'sessionPolicy'>, base?: string|null, exact=false,purpose?:'review'|'audit'|'join') {
    const path=this.pathFor(row,node);
    return this.withPath(path,async()=>{
      const cwd=await this.prepare(row,node,base,path,exact);
      this.store.db.prepare('UPDATE worktrees SET purpose=? WHERE path=?').run(purpose??null,path);
      return cwd;
    });
  }
  async reuse(row:RunRow,node:AgentNode){
    const path=this.pathFor(row,node);
    if(this.tree(path)?.run_id!==row.id)throw new HttpError(409,'原隔离工作区不可用，请检查后重试。');
    checkedWorktree(path);
    return this.cwd(path,true);
  }
  async registeredCheckout(runId:string,cwd:string){
    const entries=this.store.db.prepare('SELECT path FROM worktrees WHERE run_id=?').all(runId);
    for(const entry of entries){
      const path=String(entry.path);
      if(!inside(path,cwd)||await this.cwd(path)!==cwd)continue;
      checkedWorktree(path);
      if(realpathSync(cwd)!==cwd)throw new HttpError(409,'咨询源工作区已重定向。');
      return path;
    }
  }
  private async prepare(row:RunRow,node:Pick<AgentNode,'id'|'name'|'sessionPolicy'>,requested:string|null|undefined,path:string,exact:boolean){
    this.assertPersistentAvailable(row,node);
    const persistent=node.sessionPolicy==='persistent';
    const repo=await this.repoRoot();
    const rel=relative(repo,path);
    if(!rel || (!rel.startsWith('..'+sep) && rel!=='..' && !isAbsolute(rel)))
      throw new HttpError(422,'Knotu 状态目录必须在 Git 工作区之外。');
    const branch='refs/knotu/runs/'+row.id+'/'+(/^[a-zA-Z0-9_-]{1,70}$/.test(node.id)?node.id:hash(node.id));
    const previous=this.tree(path);
    if(previous?.run_id===row.id&&existsSync(path)&&(!requested||previous.base===requested)){
      checkedWorktree(path);
      if(requested ? await head(path)===requested : !exact)return path;
    }
    const base=requested??row.base_sha;
    if(!base)throw new HttpError(422,'运行没有 Git 基准。');
    if(previous && existsSync(path)) {
      if(!(await clean(path)))throw new HttpError(409,'隔离工作区有未提交改动，请先处理：'+path);
      const create=previous.branch!==branch;
      if(create)await this.createRef(branch,base);
      try{await git(path,['checkout','--detach',base]);}
      catch(error){
        if(create)await git(this.workspace,['update-ref','-d',branch,base]);
        throw error;
      }
    }else{
      mkdirSync(this.root,{recursive:true,mode:0o700});
      if(existsSync(path))throw new HttpError(409,'隔离工作区路径已被占用。');
      // Record ownership before invoking Git so recovery can remove an incomplete worktree.
      await this.createRef(branch,base);
      this.store.db.prepare('INSERT OR REPLACE INTO worktrees(path,run_id,base,persistent,branch) VALUES(?,?,?,?,?)').run(path,row.id,base,Number(persistent),branch);
      try{await git(this.workspace,['worktree','add','--detach',path,base]);}
      catch(error){
        await git(this.workspace,['update-ref','-d',branch,base]);
        throw error;
      }
      await this.register(path);
    }
    this.store.db.prepare('UPDATE worktrees SET run_id=?,base=?,branch=? WHERE path=?').run(row.id,base,branch,path);
    return path;
  }
  private completedTrees(includeRetained=false,workflowId?:string) {
    const cutoff=new Date(Date.now()-this.retentionDays*86400000).toISOString();
    return this.store.db.prepare(
      "SELECT w.* FROM worktrees w LEFT JOIN runs r ON r.id=w.run_id "+
      "WHERE (? IS NULL OR r.workflow_id=?) AND (r.id IS NULL OR (r.status='done' AND w.persistent=0) OR (r.status='paused' AND w.purpose='audit')) "+
      "AND NOT EXISTS (SELECT 1 FROM dispatches d WHERE d.run_id=w.run_id AND "+
      "(d.process_clean=0 OR d.cleanup_error IS NOT NULL OR d.status IN ('running','waiting'))) "+
      "AND (? OR w.purpose IN ('review','audit','join') OR NOT EXISTS (SELECT 1 FROM agent_sessions s JOIN dispatches d ON d.session_id=s.id "+
      "WHERE r.id IS NOT NULL AND d.run_id=r.id AND s.cli_session_id IS NOT NULL "+
      "AND (s.cwd=w.path OR instr(s.cwd,w.path||?)=1) AND max(coalesce(r.finished_at,r.started_at),coalesce(d.ended_at,d.started_at))>=?))"
    ).all(workflowId??null,workflowId??null,Number(includeRetained||this.retentionDays===0),sep,cutoff) as Tree[];
  }
  private async owns(row:Tree) {
    if(row.path===this.root||!inside(this.root,row.path)||!row.gitdir||!row.marker)return false;
    const common=(await git(this.workspace,['rev-parse','--path-format=absolute','--git-common-dir'])).trim();
    const registry=join(common,'worktrees');
    return dirname(row.gitdir)===registry&&realpathSync(row.gitdir)===row.gitdir&&
      normalize(readFileSync(join(row.gitdir,'gitdir'),'utf8').trim())===join(row.path,'.git')&&
      (checkedWorktree(row.path).length>0);
  }
  pendingCleanup(){return this.completedTrees().map(row=>row.path);}
  private async removeCompleted(row:Tree) {
    if(row.path===this.root||!inside(this.root,row.path))
      throw new HttpError(409,'路径不在 Knotu 登记的工作区根目录中。');
    if(existsSync(row.path)){
      let owned=false;
      try{owned=await this.owns(row);}catch{ /* No authority to remove this path. */ }
      if(!owned)throw new HttpError(409,'无法验证 Git 工作区登记。');
      if(row.purpose!=='audit'&&!(await clean(row.path)))throw new HttpError(409,'工作区包含未提交改动。');
    }else if(row.gitdir&&existsSync(row.gitdir)){
      throw new HttpError(409,'工作区目录已不存在，Git 登记仍在。');
    }
    try {await git(this.workspace,['worktree','remove',...(row.purpose==='audit'?['--force']:[]),row.path]);}
    catch (error) {
      if(existsSync(row.path))throw error;
      const fields=(await git(this.workspace,['worktree','list','--porcelain','-z'])).split('\0');
      if(fields.some(field=>field.startsWith('worktree ')&&resolve(field.slice(9))===row.path))throw error;
    }
    this.store.db.prepare('DELETE FROM worktrees WHERE path=?').run(row.path);
    registrations.delete(row.path);
  }
  discardAudit(run:RunRow,node:AgentNode,dispatchId:string){
    const path=this.pathFor(run,node);
    return this.withPath(path,async()=>{
      const row=this.tree(path);
      if(row?.purpose!=='audit'||row.run_id!==run.id||this.store.dispatch(dispatchId)?.process_clean!==1)return;
      await this.removeCompleted(row);
    });
  }

  cleanupOne(path:string,manual=false){return this.withPath(path,()=>this.cleanPath(path,manual));}
  private async cleanPath(path:string,manual:boolean){
    const row=this.completedTrees(manual).find(row=>row.path===path);
    if(!row)throw new HttpError(409,'此工作区已回收或仍被派发引用。');
    this.removing.add(path);
    try{await this.removeCompleted(row);}
    finally{this.removing.delete(path);}
  }
  async cleanup(workflowId?:string) {
    let removed=0;
    for(const row of this.completedTrees(false,workflowId)) {
      try{await this.cleanupOne(row.path);removed++;}
      catch{ /* Keep the record for recovery or inspection. */ }
    }
    return removed;
  }
}
