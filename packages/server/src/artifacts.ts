import { createHash, randomUUID } from 'node:crypto';
import { constants, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, open, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import type { AgentNode, Data } from '@weave/core';
import { schema } from '@weave/core';
import { git, head, shortRun, Worktrees } from './worktrees.js';
import { HttpError, Store } from './store.js';
import type { DispatchRow, RunRow } from './store.js';

export type Artifact = Data & {id:string; kind:'git-commit'|'file'; sha:string};
type Release = {sha:string; branch:string; merged_sha:string|null};
const identity = (name: string) => ['-c','user.name=Weave Agent ('+name.replace(/[\x00-\x1f<>]/g,' ').slice(0,100)+')','-c','user.email=weave@localhost'];
export const conflictFiles = async (path:string) => (await git(path,['diff','--name-only','--diff-filter=U','-z'])).split('\0').filter(Boolean);
const changes = (path:string) => git(path,['status','--porcelain=v1','--untracked-files=all','--ignore-submodules=all']);
const policy = ['-c','merge.ff=false','-c','merge.gpgSign=false'];

export async function sweepOrphanBlobs(store:Store,root:string){
  const referenced=new Set(store.db.prepare("SELECT DISTINCT sha FROM artifacts WHERE kind='file'").all().map(row=>row.sha));
  const removed:string[]=[];
  let entries;
  try{entries=await readdir(root,{withFileTypes:true});}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return removed;throw error;}
  for(const entry of entries){
    if(!entry.isFile())continue;
    if(/^tmp-[a-f0-9-]{36}$/.test(entry.name))await rm(join(root,entry.name),{force:true});
    else if(/^[a-f0-9]{64}$/.test(entry.name)&&!referenced.has(entry.name)){
      await rm(join(root,entry.name),{force:true});
      removed.push(entry.name);
    }
  }
  return removed;
}

export class Artifacts {
  readonly blobsRoot:string;
  private readonly legacyBlobsRoot:string;

  constructor(private store:Store, private trees:Worktrees) {
    const database=store.databasePaths()[0];
    const owner=database?createHash('sha256').update(realpathSync(database)).digest('hex'):randomUUID();
    this.blobsRoot=join(trees.root,'database-blobs',owner);
    this.legacyBlobsRoot=join(trees.root,'blobs');
  }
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
  private async commitRef(row:RunRow,node:string,dispatch:string|null,cwd:string,parent:string):Promise<Artifact> {
    const sha=await head(cwd);
    const tree=(await git(cwd,['rev-parse',sha+'^{tree}'])).trim();
    const previous=dispatch===null?this.store.db.prepare(
      "SELECT id,sha,kind,tree,parent FROM artifacts WHERE run_id=? AND node=? AND kind='git-commit' AND sha=? AND parent=? AND dispatch IS NULL"
    ).get(row.id,node,sha,parent) as Artifact|undefined:undefined;
    const artifact=previous??this.record(row.id,node,dispatch,{kind:'git-commit',sha,tree,parent});
    if(!previous)await git(this.trees.workspace,['update-ref','refs/weave/artifacts/'+artifact.id,sha,'0'.repeat(sha.length)]);
    const checkout=(await git(cwd,['rev-parse','--show-toplevel'])).trim();
    const ref=this.store.db.prepare('SELECT branch FROM worktrees WHERE path=?').get(checkout)?.branch;
    if(typeof ref==='string'&&ref.startsWith('refs/weave/runs/'+row.id+'/'))
      await git(this.trees.workspace,['update-ref',ref,sha]);
    return artifact;
  }
  private async readFile(path:string) {
    const file=await open(path,constants.O_RDONLY | (process.platform==='win32'?0:constants.O_NOFOLLOW|constants.O_NONBLOCK));
    try {
      const stat=await file.stat();
      const limit=16*1024*1024;
      if(!stat.isFile()||stat.size>limit)throw Error('文件产物必须是 16 MiB 以内的普通文件。');
      const content=Buffer.allocUnsafe(stat.size+1);
      let bytesRead=0;
      while(bytesRead<content.length){
        const chunk=await file.read(content,bytesRead,content.length-bytesRead,bytesRead);
        if(!chunk.bytesRead)break;
        bytesRead+=chunk.bytesRead;
      }
      if(bytesRead!==stat.size)throw Error('读取期间文件产物发生变化。');
      return content.subarray(0,bytesRead);
    }finally{await file.close();}
  }
  private async file(row:RunRow,dispatch:DispatchRow,cwd:string,path:string):Promise<Artifact> {
    if(!path||isAbsolute(path)||path.split(/[\\/]/).some(part=>part==='..'||part.toLowerCase()==='.git')||path.includes('\0'))
      throw Error('文件产物必须是工作区内的相对文件路径。');
    const root=await realpath(cwd), target=await realpath(join(root,path)), rel=relative(root,target);
    if(!rel||rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel)||rel.split(sep).some(part=>part.toLowerCase()==='.git'))
      throw Error('文件产物超出工作区。');
    const content=await this.readFile(target);
    const sha=createHash('sha256').update(content).digest('hex');
    return this.trees.withPath(this.blobsRoot,async()=>{
      await mkdir(this.blobsRoot,{recursive:true,mode:0o700});
      const temporary=join(this.blobsRoot,'tmp-'+randomUUID());
      try{
        await writeFile(temporary,content,{flag:'wx',mode:0o600});
        await rename(temporary,join(this.blobsRoot,sha));
      }finally{await rm(temporary,{force:true});}
      return this.record(row.id,dispatch.node_key,dispatch.id,{kind:'file',sha,path:rel,bytes:content.length});
    });
  }
  listFiles(run:string){
    return this.store.db.prepare("SELECT id,kind,sha,path,bytes FROM artifacts WHERE run_id=? AND kind='file' ORDER BY created_at,id").all(run);
  }
  async content(run:string,id:string){
    const ref=this.store.db.prepare("SELECT path,sha FROM artifacts WHERE id=? AND run_id=? AND kind='file'").get(id,run);
    if(!ref||!/^[a-f0-9]{64}$/.test(String(ref.sha)))throw new HttpError(404,'找不到文件产物。');
    let content:Buffer;
    try{
      content=await this.readFile(join(this.blobsRoot,String(ref.sha))).catch(error=>{
        if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;
        return this.readFile(join(this.legacyBlobsRoot,String(ref.sha)));
      });
    }catch(error){
      if((error as NodeJS.ErrnoException).code==='ENOENT')throw new HttpError(404,'文件产物已清理。');
      throw error;
    }
    if(createHash('sha256').update(content).digest('hex')!==ref.sha)throw new HttpError(409,'文件产物的内容校验失败。');
    return {content,name:basename(String(ref.path))};
  }
  async materialize(run:string,inputs:Data,directory:string):Promise<Data>{
    const paths=new Map<string,string>();
    let bytes=0;
    for(const ref of this.references(run,inputs)){
      if(ref.kind!=='file')continue;
      bytes+=Number(ref.bytes);
      if(paths.size>=64||bytes>64*1024*1024)throw new HttpError(422,'本回合文件产物超过物化上限。');
      const file=await this.content(run,ref.id);
      const folder=join(directory,'inputs',ref.id);
      await mkdir(folder,{recursive:true,mode:0o700});
      const name=file.name.replace(/[^\p{L}\p{N}_. -]/gu,'_').slice(0,120);
      const path=join(folder,name&&name!=='.'&&name!=='..'?name:'artifact');
      await writeFile(path,file.content,{flag:'wx',mode:0o444});
      paths.set(ref.id,path);
    }
    if(!paths.size)return inputs;
    const visit=(value:unknown,depth:number):unknown=>{
      if(!value||typeof value!=='object'||depth>24)return value;
      const ref=this.reference(run,value), localPath=ref&&paths.get(ref.id);
      if(ref&&localPath)return {...ref,localPath};
      if(Array.isArray(value))return value.map(item=>visit(item,depth+1));
      return Object.fromEntries(Object.entries(value).map(([key,item])=>[key,visit(item,depth+1)]));
    };
    return visit(inputs,0) as Data;
  }
  gitReferences(run:string,value:unknown):Artifact[]{
    const raw=Array.isArray(value)?value:[value];
    if(!raw.length||raw.length>8)throw new HttpError(422,'请选择 1–8 个本次运行的 Git 产物。');
    const refs=raw.map(item=>this.reference(run,item));
    if(refs.some(ref=>ref?.kind!=='git-commit'))throw new HttpError(422,'基线必须是本次运行登记的 Git 产物。');
    return [...new Map((refs as Artifact[]).map(ref=>[ref.sha,ref])).values()];
  }
  async mergeTeamArtifacts(row:RunRow,teamId:string,raw:unknown):Promise<Data>{
    const refs=this.gitReferences(row.id,raw);
    if(refs.length<2)throw new HttpError(422,'需要至少两个不同的 Git 产物。');
    const node={id:'team-merge-'+teamId,name:'团队产物合并'};
    const path=this.trees.pathFor(row,node);
    return this.trees.withPath(path+'.operation',async():Promise<Data>=>{
      await this.trees.use(row,node,refs[0].sha,true);
      if(await changes(path))throw new HttpError(409,'团队合并工作区存在未处理的改动。');
      const date=String(this.store.db.prepare('SELECT started_at FROM runs WHERE id=?').get(row.id)?.started_at);
      const artifact=await this.mergeArtifacts(row,node,path,refs,false,date);
      if(artifact)return {status:'merged',artifact};
      const files=await conflictFiles(path);
      await git(path,['merge','--abort']);
      await git(path,['checkout','--detach',refs[0].sha]);
      return {status:'conflict',conflictFiles:files};
    });
  }
  async prepareMemberMerge(cwd:string,node:AgentNode,refs:Artifact[],finish=false){
    // The pending index lives in the assigned checkout and survives interrupted attempts.
    let pending=false;
    try{await git(cwd,['rev-parse','--verify','MERGE_HEAD']);pending=true;}catch{ /* Clean index. */ }
    if(pending&&finish){
      const files=await conflictFiles(cwd);
      await this.stageResolved(cwd,files);
      const remaining=await conflictFiles(cwd);
      if(remaining.length)return remaining;
      await this.assertNoConflictMarkers(cwd,['--cached']);
      await git(cwd,[...identity(node.name),'commit','--no-edit']);
    }else if(pending)return conflictFiles(cwd);
    for(const ref of refs){
      try{await git(cwd,['merge-base','--is-ancestor',ref.sha,'HEAD']);continue;}catch{ /* Merge a new input. */ }
      try{await git(cwd,[...identity(node.name),...policy,'merge','--no-edit',ref.sha]);}
      catch(error){const files=await conflictFiles(cwd);if(files.length)return files;throw error;}
    }
    if(finish){
      await this.assertNoConflictMarkers(cwd,[refs[0].sha,'HEAD']);
      await this.assertNoConflictMarkers(cwd,['HEAD']);
    }
    return [];
  }
  private async assertNoConflictMarkers(cwd:string,comparison:string[]){
    try{await git(cwd,['diff','--check',...comparison,'--']);}
    catch(error){
      const output=(error as {stdout?:string}).stdout;
      if(!output)throw error;
      const markers=output.split('\n').filter(line=>line.includes('leftover conflict marker'));
      if(markers.length)throw new HttpError(409,'还有未清除的冲突标记：'+markers.slice(0,12).join('；'));
    }
  }
  async capture(row:RunRow,dispatch:DispatchRow,node:AgentNode,cwd:string,output:Data,initialHead:string|null,retainedCandidate?:Artifact):Promise<Data> {
    const stream=node.delivery==='stream'&&dispatch.turn_kind==='workflow';
    const fields={...(stream?output.item as Data:output)};
    const declared=schema(node).filter(field=>field.type==='artifact');
    const incoming=new Map<string,Artifact>();
    for(const field of declared){
      const value=fields[field.name];
      if(typeof value==='string')incoming.set(field.name,await this.file(row,dispatch,cwd,value));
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
      else if(retainedCandidate?.sha===initialHead)snapshot=retainedCandidate;
    }
    for(const field of declared){
      const resolved=incoming.get(field.name)??snapshot;
      if(field.artifactKind&&resolved?.kind!==field.artifactKind)
        throw Error('产物 '+field.name+' 必须交付 '+(field.artifactKind==='file'?'普通文件。':'Git 提交。'));
      fields[field.name]=resolved;
    }
    if(initialHead&&node.workspace==='worktree')this.store.log(row.id,[{title:'产物快照',nodeId:node.id,
      output:snapshot?JSON.stringify(snapshot):'本回合没有 Git 改动。'}]);
    return stream?{...output,item:fields}:fields;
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
  async stageResolved(cwd:string,original:string[]){
    const root=realpathSync(cwd), allowed=new Set(original);
    const resolved=(await conflictFiles(cwd)).filter(file=>{
      if(!allowed.has(file))return false;
      const path=join(root,file);
      if(!path.startsWith(root+sep))return false;
      try{
        const entry=lstatSync(path);
        if(!entry.isFile()||entry.size>16*1024*1024||realpathSync(path)!==path)return false;
        return !/^(?:<{7,}|={7,}|>{7,}|\|{7,})(?:[ \t]|$)/m.test(readFileSync(path,'utf8'));
      }catch(error){return (error as NodeJS.ErrnoException).code==='ENOENT';}
    });
    if(resolved.length)await git(cwd,['--literal-pathspecs','add','-A','--',...resolved]);
  }
  async mergeArtifacts(row:RunRow,node:{id:string;name:string},cwd:string,refs:Artifact[],finish=false,commitDate?:string){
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
      try{await git(cwd,[...identity(node.name),...policy,'merge','--no-edit',ref.sha],undefined,commitDate);}
      catch(error){if((await conflictFiles(cwd)).length)return null;throw error;}
    }
    return this.commitRef(row,node.id,null,cwd,base);
  }
  private releaseBranch(runId:string){
    return 'weave/result/'+shortRun(runId);
  }

  async findReleaseRef(runId:string,sha:string){
    const branch=this.releaseBranch(runId), name='refs/heads/'+branch;
    const refs=await git(this.trees.workspace,['for-each-ref','--format=%(refname) %(objectname)',name]);
    return refs.split('\n').includes(name+' '+sha)?branch:undefined;
  }

  async ensureReleaseRef(row:RunRow,sha:string) {
    const current=this.releaseView(row.id);
    if(current?.sha===sha)return current.branch;
    if(current)throw new HttpError(409,'此运行已发布不同版本的产物。');
    const branch=this.releaseBranch(row.id);
    const zero='0'.repeat(sha.length);
    try{await git(this.trees.workspace,['update-ref','refs/heads/'+branch,sha,zero]);}
    catch(error){
      const written=await this.findReleaseRef(row.id,sha).catch(()=>undefined);
      if(!written)throw error;
    }
    return branch;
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
