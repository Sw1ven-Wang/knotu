import type { Store } from './store.js';
import { git, shortRun } from './worktrees.js';

type Ref = {name:string;sha:string};
async function refs(workspace:string,pattern:string):Promise<Ref[]>{
  return (await git(workspace,['for-each-ref','--format=%(refname)%00%(objectname)',pattern])).trimEnd().split('\n').filter(Boolean)
    .map(line=>{const [name,sha]=line.split('\0');return {name,sha};});
}

export async function collectHistory(store:Store,workspace:string,workflowId?:string,includeResults=false){
  if(workflowId)store.workflow(workflowId);
  const runs=store.db.prepare(
    "SELECT r.id FROM runs r WHERE r.status='done' AND (? IS NULL OR r.workflow_id=?) "+
    "AND NOT EXISTS (SELECT 1 FROM dispatches d WHERE d.run_id=r.id "+
    "AND (d.process_clean=0 OR d.cleanup_error IS NOT NULL OR d.status IN ('running','waiting')))"
  ).all(workflowId??null,workflowId??null);
  const worktreeBranches=includeResults?new Set((await git(workspace,['worktree','list','--porcelain','-z'])).split('\0')
    .filter(line=>line.startsWith('branch ')).map(line=>line.slice(7))):new Set<string>();
  const deletable:Ref[]=[], removed:string[]=[], skipped:string[]=[];
  for(const run of runs){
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
  return {removed,skipped};
}
