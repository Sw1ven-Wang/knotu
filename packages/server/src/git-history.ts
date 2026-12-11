import { sweepOrphanBlobs } from './artifacts.js';
import { HttpError,type Store } from './store.js';
import { git, shortRun,type Worktrees } from './worktrees.js';
import { lstat,opendir } from 'node:fs/promises';
import { join } from 'node:path';

type Ref = {name:string;sha:string};
const lastRunActivity=`max(r.started_at,coalesce(r.finished_at,r.started_at),coalesce(r.terminated_at,r.started_at),
  coalesce((SELECT max(max(started_at,coalesce(ended_at,started_at))) FROM dispatches WHERE run_id=r.id),r.started_at),
  coalesce((SELECT max(max(created_at,coalesce(decided_at,created_at),coalesce(consumed_at,created_at))) FROM human_requests WHERE run_id=r.id),r.started_at),
  coalesce((SELECT max(ts) FROM orchestration_log WHERE run_id=r.id),r.started_at),
  coalesce((SELECT max(created_at) FROM artifacts WHERE run_id=r.id),r.started_at))`;
async function refs(workspace:string,pattern:string):Promise<Ref[]>{
  return (await git(workspace,['for-each-ref','--format=%(refname)%00%(objectname)',pattern])).trimEnd().split('\n').filter(Boolean)
    .map(line=>{const [name,sha]=line.split('\0');return {name,sha};});
}

export async function collectHistory(store:Store,workspace:string,workflowId?:string,includeResults=false,options:{deleting?:boolean;blobsRoot?:string;runId?:string}={}){
  if(workflowId)store.workflow(workflowId);
  const runs=store.db.prepare(
    "SELECT r.id,r.base_sha FROM runs r WHERE (?=1 OR r.status='done') AND (? IS NULL OR r.workflow_id=?) "+
    "AND (? IS NULL OR r.id=?) AND NOT EXISTS (SELECT 1 FROM dispatches d WHERE d.run_id=r.id "+
    "AND (d.process_clean=0 OR d.cleanup_error IS NOT NULL OR d.status IN ('running','waiting')))"
  ).all(Number(Boolean(options.deleting)),workflowId??null,workflowId??null,options.runId??null,options.runId??null);
  const worktreeBranches=includeResults&&runs.some(run=>run.base_sha)?new Set((await git(workspace,['worktree','list','--porcelain','-z'])).split('\0')
    .filter(line=>line.startsWith('branch ')).map(line=>line.slice(7))):new Set<string>();
  const deletable:Ref[]=[], removed:string[]=[], skipped:string[]=[];
  for(const run of runs){
    if(!run.base_sha)continue;
    const id=String(run.id);
    deletable.push(...await refs(workspace,'refs/weave/runs/'+id+'/'));
    for(const artifact of store.db.prepare("SELECT id,sha FROM artifacts WHERE run_id=? AND kind='git-commit'").all(id)){
      const name='refs/weave/artifacts/'+artifact.id;
      const current=(await refs(workspace,name)).find(ref=>ref.name===name);
      if(current?.sha===artifact.sha)deletable.push(current);
      else if(current)skipped.push(name);
    }
    const release=store.db.prepare('SELECT sha,branch FROM releases WHERE run_id=?').get(id);
    if(includeResults&&release?.branch==='weave/result/'+shortRun(id)){
      const name='refs/heads/'+release.branch;
      const current=(await refs(workspace,name)).find(ref=>ref.name===name);
      if(current?.sha===release.sha&&!worktreeBranches.has(name))deletable.push(current);
      else if(current)skipped.push(name);
    }
  }
  for(const {name,sha} of deletable){
    try{
      await git(workspace,['update-ref','-d',name,sha]);
      removed.push(name);
      if(name.startsWith('refs/heads/weave/result/'))
        store.db.prepare('DELETE FROM releases WHERE branch=? AND sha=?').run(name.slice('refs/heads/'.length),sha);
    }catch{skipped.push(name);}
  }
  let removedBlobs:string[]=[];
  if(options.blobsRoot){
    pruneExpiredFiles(store,workflowId,options.runId);
    removedBlobs=await sweepOrphanBlobs(store,options.blobsRoot);
  }
  return {removed,skipped,removedBlobs};
}

function pruneExpiredFiles(store:Store,workflowId?:string,runId?:string,minimumDays=0){
  const days=Math.max(store.retentionDays().effective,minimumDays);
  const cutoff=new Date(Date.now()-days*86400000).toISOString();
  store.db.prepare(`DELETE FROM artifacts WHERE kind='file' AND run_id IN (
    SELECT r.id FROM runs r WHERE r.status='done' AND (? IS NULL OR r.workflow_id=?)
    AND (? IS NULL OR r.id=?)
    AND ${lastRunActivity}<=?
    AND NOT EXISTS (SELECT 1 FROM dispatches d WHERE d.run_id=r.id
      AND (d.process_clean=0 OR d.cleanup_error IS NOT NULL OR d.status IN ('running','waiting')))
  )`).run(workflowId??null,workflowId??null,runId??null,runId??null,cutoff);
}

type Retention={worktreeDays:number;runDays:number;maxRuns:number;eventMiB:number};
export function storagePolicy(store:Store):Retention{
  const saved=store.db.prepare("SELECT value FROM workspace_settings WHERE key='storageRetention'").get()?.value;
  return {...{runDays:90,maxRuns:200,eventMiB:512},...(saved?JSON.parse(String(saved)):{}),worktreeDays:store.retentionDays().effective};
}

export function saveStoragePolicy(store:Store,input:Record<string,unknown>){
  const saved=storagePolicy(store);
  const ranges={worktreeDays:[0,365],runDays:[0,3650],maxRuns:[1,10000],eventMiB:[1,65536]};
  for(const key of Object.keys(input)){
    if(!Object.hasOwn(ranges,key))throw new HttpError(422,'未知的保留策略字段。');
    const property=key as keyof Retention, [minimum,maximum]=ranges[property], value=input[key];
    if(typeof value!=='number'||!Number.isSafeInteger(value)||value<minimum||value>maximum)
      throw new HttpError(422,key+' 必须是 '+minimum+'–'+maximum+' 范围内的整数。');
    saved[property]=value;
  }
  store.transaction(()=>{
    store.saveRetentionDays(saved.worktreeDays);
    const {worktreeDays:_,...limits}=saved;
    store.db.prepare("INSERT OR REPLACE INTO workspace_settings VALUES ('storageRetention',?)").run(JSON.stringify(limits));
  });
  return saved;
}

const eventBytes=(store:Store,workflowId?:string)=>Number(store.db.prepare(`WITH scoped AS (
  SELECT id FROM runs WHERE (? IS NULL OR workflow_id=?)
) SELECT
  (SELECT coalesce(sum(event_bytes),0) FROM dispatches WHERE run_id IN scoped)+
  (SELECT coalesce(sum(payload_bytes),0) FROM turn_prompts p JOIN dispatches d ON d.id=p.dispatch_id WHERE d.run_id IN scoped)+
  (SELECT coalesce(sum(payload_bytes),0) FROM orchestration_log WHERE run_id IN scoped) AS bytes`)
  .get(workflowId??null,workflowId??null)!.bytes);

async function diskBytes(path:string):Promise<number>{
  try{
    const info=await lstat(path);
    if(info.isFile())return info.size;
    if(!info.isDirectory())return 0;
    let bytes=0;
    for await(const entry of await opendir(path))bytes+=await diskBytes(join(path,entry.name));
    return bytes;
  }catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return 0;throw error;}
}

export async function storageUsage(store:Store,worktrees:Worktrees,blobsRoot:string){
  const [database,trees,blobs]=await Promise.all([
    Promise.all(store.databasePaths().slice(0,2).map(diskBytes)).then(sizes=>sizes.reduce((sum,value)=>sum+value,0)),
    worktrees.maintenance(),diskBytes(blobsRoot),
  ]);
  return {database,worktrees:trees.bytes,blobs,events:eventBytes(store),partial:trees.partial,retention:storagePolicy(store)};
}

export async function deleteStoredRun(store:Store,workspace:string,id:string){
  store.assertRunRemovable(id);
  const result=await collectHistory(store,workspace,undefined,false,{runId:id});
  if(result.skipped.length)throw new HttpError(409,'无法清理该运行的内部 Git 引用。');
  store.removeRun(id);
}

function storageSelection(store:Store,workflowId?:string){
  if(workflowId)store.workflow(workflowId);
  const {runDays,maxRuns,eventMiB}=storagePolicy(store);
  const cutoff=new Date(Date.now()-runDays*86400000).toISOString();
  const candidates=store.db.prepare(`SELECT r.id,${lastRunActivity} AS finished,
    (SELECT coalesce(sum(event_bytes),0) FROM dispatches WHERE run_id=r.id)+
    (SELECT coalesce(sum(payload_bytes),0) FROM turn_prompts p JOIN dispatches d ON d.id=p.dispatch_id WHERE d.run_id=r.id)+
    (SELECT coalesce(sum(payload_bytes),0) FROM orchestration_log WHERE run_id=r.id) AS bytes
    FROM runs r WHERE r.status='done' AND (? IS NULL OR r.workflow_id=?)
    AND NOT EXISTS(SELECT 1 FROM releases WHERE run_id=r.id AND merged_sha IS NULL)
    AND NOT EXISTS(SELECT 1 FROM publication_intents WHERE run_id=r.id)
    AND NOT EXISTS(SELECT 1 FROM dispatches WHERE run_id=r.id AND
      (process_clean=0 OR cleanup_error IS NOT NULL OR status IN ('running','waiting')))
    ORDER BY finished,r.rowid ASC`).all(workflowId??null,workflowId??null);
  const usage=eventBytes(store,workflowId);
  let bytes=usage,count=candidates.length;
  return {
    usage,candidates,
    reasons(candidate:typeof candidates[number]){
      return [String(candidate.finished)<=cutoff?'age':null,count>maxRuns?'count':null,bytes>eventMiB*1048576?'capacity':null]
        .filter(reason=>reason!==null);
    },
    removed(candidate:typeof candidates[number]){count--;bytes-=Number(candidate.bytes);},
  };
}

export function previewStoredRuns(store:Store,workflowId?:string){
  const plan=storageSelection(store,workflowId);
  const runs=plan.candidates.flatMap(candidate=>{
    const reasons=plan.reasons(candidate);
    if(!reasons.length)return [];
    plan.removed(candidate);
    return [{id:String(candidate.id),lastActivity:String(candidate.finished),bytes:Number(candidate.bytes),reasons}];
  });
  return {workflowId:workflowId??null,events:plan.usage,runs};
}

export async function pruneStoredRuns(store:Store,remove:(id:string)=>Promise<void>,workflowId?:string){
  const plan=storageSelection(store,workflowId);
  const removedRuns:string[]=[],skippedRuns:string[]=[];
  for(const candidate of plan.candidates){
    if(!plan.reasons(candidate).length)continue;
    const id=String(candidate.id);
    try{await remove(id);removedRuns.push(id);plan.removed(candidate);}
    catch{skippedRuns.push(id);}
  }
  return {removedRuns,skippedRuns};
}

export function compactStorage(store:Store){
  store.db.exec('PRAGMA incremental_vacuum(256); PRAGMA wal_checkpoint(PASSIVE)');
}

export async function maintainStorage(store:Store,worktrees:Worktrees,blobsRoot:string,
  remove:(id:string)=>Promise<void>,workflowId?:string){
  const runs=await pruneStoredRuns(store,remove,workflowId);
  const removedWorktrees=await worktrees.cleanup(workflowId);
  const removedBlobs=await worktrees.withPath(blobsRoot,()=>{
    pruneExpiredFiles(store,workflowId,undefined,worktrees.retentionDays);
    return sweepOrphanBlobs(store,blobsRoot);
  });
  if(runs.removedRuns.length||removedBlobs.length)compactStorage(store);
  return {...runs,removedWorktrees,removedBlobs};
}
