import { sweepOrphanBlobs } from './artifacts.js';
import type { Store } from './store.js';
import { git, shortRun } from './worktrees.js';

type Ref = {name:string;sha:string};
async function refs(workspace:string,pattern:string):Promise<Ref[]>{
  return (await git(workspace,['for-each-ref','--format=%(refname)%00%(objectname)',pattern])).trimEnd().split('\n').filter(Boolean)
    .map(line=>{const [name,sha]=line.split('\0');return {name,sha};});
}

export async function collectHistory(store:Store,workspace:string,workflowId?:string,includeResults=false,options:{deleting?:boolean;blobsRoot?:string;retentionDays?:number}={}){
  if(workflowId)store.workflow(workflowId);
  const runs=store.db.prepare(
    "SELECT r.id,r.base_sha,coalesce((SELECT max(d.ended_at) FROM dispatches d WHERE d.run_id=r.id), r.started_at) AS finished FROM runs r WHERE (?=1 OR r.status='done') AND (? IS NULL OR r.workflow_id=?) "+
    "AND NOT EXISTS (SELECT 1 FROM dispatches d WHERE d.run_id=r.id "+
    "AND (d.process_clean=0 OR d.cleanup_error IS NOT NULL OR d.status IN ('running','waiting')))"
  ).all(Number(Boolean(options.deleting)),workflowId??null,workflowId??null);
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
    const cutoff=new Date(Date.now()-(options.retentionDays??7)*86400000).toISOString();
    const purge=store.db.prepare("DELETE FROM artifacts WHERE run_id=? AND kind='file'");
    for(const run of runs)if(String(run.finished)<=cutoff)purge.run(run.id);
    removedBlobs=await sweepOrphanBlobs(store,options.blobsRoot);
  }
  return {removed,skipped,removedBlobs};
}
