import { createHash, randomUUID } from 'node:crypto';
import { constants, closeSync, fstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { AgentNode, Data } from '@weave/core';
import { schema } from '@weave/core';
import { git, head, shortRun, Worktrees } from './worktrees.js';
import { HttpError, Store } from './store.js';
import type { DispatchRow, RunRow } from './store.js';

type Artifact = Data & {id:string; kind:'git-commit'|'file'; sha:string};
type Release = {sha:string; branch:string; merged_sha:string|null};
const identity = (name: string) => ['-c','user.name=Weave Agent ('+name.replace(/[\x00-\x1f<>]/g,' ').slice(0,100)+')','-c','user.email=weave@localhost'];
export const conflictFiles = async (path:string) => (await git(path,['diff','--name-only','--diff-filter=U','-z'])).split('\0').filter(Boolean);
const changes = (path:string) => git(path,['status','--porcelain=v1','--untracked-files=all','--ignore-submodules=all']);
const policy = ['-c','merge.ff=false','-c','merge.gpgSign=false'];

export class Artifacts {
  constructor(private store:Store, private trees:Worktrees) {}
  private record(run:string,node:string,dispatch:string|null, details: Omit<Artifact,'id'>):Artifact {
    const id=randomUUID();
    this.store.db.prepare('INSERT INTO artifacts(id,run_id,node,dispatch,kind,sha,tree,parent,path,bytes,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(id,run,node,dispatch,String(details.kind),String(details.sha),details.tree as string??null,
        details.parent as string??null,details.path as string??null,details.bytes as number??null,this.store.timestamp());
    return {id,...details} as Artifact;
  }
  reference(run:string,value:unknown):Artifact|undefined {
    if(!value||typeof value!=='object'||Array.isArray(value)||!('id' in value)||typeof value.id!=='string')return;
    const row=this.store.db.prepare('SELECT id,kind,sha,tree,parent,path,bytes FROM artifacts WHERE id=? AND run_id=?').get(value.id,run);
    if(!row||!('sha' in value)||value.sha!==row.sha||!('kind' in value)||value.kind!==row.kind)return;
    return Object.fromEntries(Object.entries(row).filter(([,v])=>v!==null)) as Artifact;
  }
  references(run:string,value:unknown):Artifact[] {
    const result=new Map<string,Artifact>();
    const visit=(item:unknown,depth:number)=>{
      if(depth>24||!item||typeof item!=='object')return;
      const artifact=this.reference(run,item);
      if(artifact)result.set(artifact.id,artifact);
      else for(const child of Object.values(item))visit(child,depth+1);
    };
    visit(value,0);
    return [...result.values()];
  }
  private async commitRef(row:RunRow,node:string,dispatch:string|null,cwd:string,parent:string,commitSha?:string):Promise<Artifact> {
    const sha=commitSha??await head(cwd);
    const tree=(await git(cwd,['rev-parse',sha+'^{tree}'])).trim();
    const artifact=this.record(row.id,node,dispatch,{kind:'git-commit',sha,tree,parent});
    await git(this.trees.workspace,['update-ref','refs/weave/artifacts/'+artifact.id,sha,'0'.repeat(sha.length)]);
    const checkout=(await git(cwd,['rev-parse','--show-toplevel'])).trim();
    const ref=this.store.db.prepare('SELECT branch FROM worktrees WHERE path=?').get(checkout)?.branch;
    if(typeof ref==='string'&&ref.startsWith('refs/weave/runs/'+row.id+'/'))
      await git(this.trees.workspace,['update-ref',ref,sha]);
    return artifact;
  }
  private file(row:RunRow,dispatch:DispatchRow,cwd:string,path:string):Artifact {
    if(!path||isAbsolute(path)||path.split(/[\\/]/).some(part=>part==='..'||part.toLowerCase()==='.git')||path.includes('\0'))
      throw Error('文件产物必须是工作区内的相对文件路径。');
    const root=realpathSync(cwd), target=realpathSync(join(root,path)), rel=relative(root,target);
    if(!rel||rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel))throw Error('文件产物超出工作区。');
    const fd=openSync(target,constants.O_RDONLY | (process.platform==='win32'?0:constants.O_NOFOLLOW|constants.O_NONBLOCK));
    let content:Buffer;
    try {
      const stat=fstatSync(fd);
      if(!stat.isFile()||stat.size>16*1024*1024)throw Error('文件产物必须是 16 MiB 以内的普通文件。');
      content=readFileSync(fd);
      if(content.length>16*1024*1024)throw Error('文件产物超出大小上限。');
    }finally{closeSync(fd);}
    const sha=createHash('sha256').update(content).digest('hex');
    const rootDir=join(this.trees.root,'blobs');
    mkdirSync(rootDir,{recursive:true,mode:0o700});
    const temporary=join(rootDir,'tmp-'+randomUUID());
    try{
      writeFileSync(temporary,content,{flag:'wx',mode:0o600});
      renameSync(temporary,join(rootDir,sha));
    }finally{rmSync(temporary,{force:true});}
    return this.record(row.id,dispatch.node_key,dispatch.id,{kind:'file',sha,path:rel,bytes:content.length});
  }
  async capture(row:RunRow,dispatch:DispatchRow,node:AgentNode,cwd:string,output:Data,initialHead:string|null):Promise<Data> {
    const stream=node.delivery==='stream'&&dispatch.turn_kind==='workflow';
    const fields={...(stream?output.item as Data:output)};
    const declared=schema(node).filter(field=>field.type==='artifact');
    const incoming=new Map<string,Artifact>();
    for(const field of declared){
      const value=fields[field.name];
      if(typeof value==='string')incoming.set(field.name,this.file(row,dispatch,cwd,value));
      else if(value!==null){
        const ref=this.reference(row.id,value);
        if(!ref)throw Error('无效或不属于当前运行的产物引用。');
        incoming.set(field.name,ref);
      }
    }
    let snapshot:Artifact|null=null;
    if(initialHead&&node.workspace==='worktree'&&node.permission!=='read-only'){
      await git(cwd,['add','-A','--',':/']);
      const staged=await git(cwd,['diff','--cached','--raw','--no-renames','--ignore-submodules=none','-z']);
      const committed=await git(cwd,['diff','--raw','--no-renames','--ignore-submodules=none','-z',initialHead,'HEAD','--']);
      if([staged,committed].some(raw=>raw.split('\0').some((part,index)=>index%2===0&&/^:(?:160000 [0-7]+|[0-7]+ 160000) /.test(part))))
        throw Error('产物包含 Git 子模块或嵌套仓库变更，拒绝快照。');
      if(staged)await git(cwd,[...identity(node.name),'commit','-m','Weave run '+row.id+' node '+node.id+' dispatch '+dispatch.id]);
      if(await head(cwd)!==initialHead)snapshot=await this.commitRef(row,node.id,dispatch.id,cwd,initialHead);
    }
    for(const field of declared)fields[field.name]=incoming.get(field.name)??snapshot;
    if(initialHead&&node.workspace==='worktree')this.store.log(row.id,[{title:'产物快照',nodeId:node.id,
      output:snapshot?JSON.stringify(snapshot):'本回合没有 Git 改动。'}]);
    return stream?{...output,item:fields}:fields;
  }
  async captureSharedMember(row:RunRow,dispatch:DispatchRow,cwd:string,output:Data,initialHead:string,currentHead:string){
    if(currentHead===initialHead)return {...output,artifact:null};
    for(const base of [row.base_sha,initialHead]){
      try{await git(cwd,['merge-base','--is-ancestor',base!,currentHead]);}
      catch{throw Error('共享成员的提交必须基于本次运行及回合起始的 Git 提交。');}
    }
    const raw=await git(cwd,['diff','--raw','--no-renames','--ignore-submodules=none','-z',row.base_sha!,currentHead,'--']);
    if(raw.split('\0').some((part,index)=>index%2===0&&/^:(?:160000 [0-7]+|[0-7]+ 160000) /.test(part)))
      throw Error('产物包含 Git 子模块或嵌套仓库变更，拒绝登记。');
    return {...output,artifact:await this.commitRef(row,dispatch.node_key,dispatch.id,cwd,initialHead,currentHead)};
  }
  async diff(row:RunRow,sha:string,stat=false){
    if(!row.base_sha)throw new HttpError(409,'运行没有 Git 基准。');
    const args=['diff','--no-ext-diff','--no-textconv',stat?'--stat':'--patch',row.base_sha,sha,'--'];
    try {
      const content=await git(this.trees.workspace,args,1024*1024);
      return content.length>24000?content.slice(0,24000)+'\n…（已截断）':content;
    }catch(error){
      if(['ENOBUFS','ERR_CHILD_PROCESS_STDIO_MAXBUFFER'].includes((error as NodeJS.ErrnoException).code??''))return '差异超过显示上限。';
      throw error;
    }
  }
  async mergeArtifacts(row:RunRow,node:{id:string;name:string},cwd:string,refs:Artifact[],finish=false){
    const base=refs[0].sha;
    if(finish){
      if((await conflictFiles(cwd)).length)throw new HttpError(409,'仍有未解决的冲突，请暂存解决后的文件。');
      try{await git(cwd,['rev-parse','--verify','MERGE_HEAD']);}
      catch{
        // A resolver may already have committed the merge.
        for(const ref of refs)await git(cwd,['merge-base','--is-ancestor',ref.sha,'HEAD']);
        if(await changes(cwd))throw new HttpError(409,'请先提交解决冲突后的改动。');
        return this.commitRef(row,node.id,null,cwd,base);
      }
      await git(cwd,[...identity(node.name),'commit','--no-edit']);
    }
    for(const ref of refs){
      try{await git(cwd,['merge-base','--is-ancestor',ref.sha,'HEAD']);continue;}
      catch{ /* The merge handles invalid or unrelated references. */ }
      try{await git(cwd,[...identity(node.name),...policy,'merge','--no-edit',ref.sha]);}
      catch(error){if((await conflictFiles(cwd)).length)return null;throw error;}
    }
    return this.commitRef(row,node.id,null,cwd,base);
  }
  async release(row:RunRow,sha:string) {
    const current=this.releaseView(row.id);
    if(current?.sha===sha)return;
    if(current)throw new HttpError(409,'此运行已发布不同版本的产物。');
    const branch='weave/result/'+shortRun(row.id);
    const zero='0'.repeat(sha.length);
    try{await git(this.trees.workspace,['update-ref','refs/heads/'+branch,sha,zero]);}
    catch{
      if((await git(this.trees.workspace,['rev-parse','--verify','refs/heads/'+branch])).trim()!==sha)
        throw new HttpError(409,'结果分支已指向其他提交。');
    }
    this.store.db.prepare('INSERT INTO releases(run_id,sha,branch) VALUES(?,?,?)').run(row.id,sha,branch);
  }
  releaseView(id:string){
    return this.store.db.prepare('SELECT sha,branch,merged_sha FROM releases WHERE run_id=?').get(id) as Release|undefined;
  }
  async mergeRelease(row:RunRow,mode:unknown){
    const release=this.releaseView(row.id), cwd=this.trees.workspace;
    if(row.status!=='done'||!release)throw new HttpError(409,'没有已完成的发布。');
    if(mode!=='ff'&&mode!=='merge')throw new HttpError(400,'请选择快进或合并提交。');
    try{await git(cwd,['symbolic-ref','--quiet','HEAD']);}catch{throw new HttpError(409,'请先切到要合并的分支。');}
    if(await changes(cwd))throw new HttpError(409,'当前工作区有改动，请先提交或暂存。');
    for (const marker of ['MERGE_HEAD','CHERRY_PICK_HEAD','REVERT_HEAD','REBASE_HEAD']){
      let inProgress=true;
      try{await git(cwd,['rev-parse','--verify',marker]);}catch{inProgress=false;}
      if(inProgress)throw new HttpError(409,'当前分支有未完成的 Git 操作。');
    }
    if(mode==='merge'){
      for(const key of ['user.name','user.email']){
        try{
          if(!(await git(cwd,['config','--get',key])).trim())throw Error('empty');
        }catch{throw new HttpError(409,'请先配置 Git '+key+'，以便使用你的身份创建合并提交。');}
      }
    }
    try{await git(cwd,['merge',mode==='ff'?'--ff-only':'--no-ff','--no-edit',release.sha]);}
    catch(error){
      let merging=true;
      try{await git(cwd,['rev-parse','--verify','MERGE_HEAD']);}catch{merging=false;}
      if(merging)await git(cwd,['merge','--abort']);
      const detail=(error as {stderr?:string}).stderr?.trim().slice(0,1500);
      throw new HttpError(409,'无法合并结果。'+(detail?' '+detail:''));
    }
    const sha=await head(cwd);
    this.store.db.prepare('UPDATE releases SET merged_sha=? WHERE run_id=?').run(sha,row.id);
    return {sha};
  }
}
