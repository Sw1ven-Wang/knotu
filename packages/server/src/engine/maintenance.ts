import { sweepOrphanBlobs } from '../artifacts.js';
import { HttpError } from '../store.js';
import { collectHistory, compactStorage, deleteStoredRun, maintainStorage } from '../git-history.js';
import type { EngineRuntime } from './runtime.js';
import { message } from './runtime.js';

export class Maintenance {
  cleanupJob:Promise<void>|undefined;
  private readonly removingWorkflows=new Set<string>();
  private cleanupRequested=false;
  private readonly removingRuns=new Set<string>();

  removingRun(id:string){return this.removingRuns.has(id);}

  constructor(private readonly ctx: Pick<EngineRuntime,
    | 'active' | 'artifacts' | 'closed' | 'controlWork' | 'planning' | 'publish' | 'quota' | 'store'
    | 'workspace' | 'worktrees'
  >) {}

  assertWorkflowAvailable(id:string){
    if(this.removingWorkflows.has(id))throw new HttpError(409,'正在清理此工作流。');
  }

  async removeWorkflow(id:string){
    this.assertWorkflowAvailable(id);
    this.removingWorkflows.add(id);
    try{return await this.ctx.worktrees.withPath(this.ctx.workspace,()=>this.removeWorkflowWithLock(id));}
    finally{this.removingWorkflows.delete(id);}
  }

  private async removeWorkflowWithLock(id:string){
    this.ctx.planning.assertCanRemove(id);
    const activeRun=[...this.ctx.active.keys()].some(key=>{
      const dispatch=this.ctx.store.dispatch(key);
      return dispatch&&this.ctx.store.run(dispatch.run_id).workflow_id===id;
    });
    if(activeRun||[...this.ctx.controlWork.keys()].some(run=>this.ctx.store.run(run).workflow_id===id))
      throw new HttpError(409,'请等待该运行的派发及 Git 操作结束后再删除。');
    this.ctx.store.assertRemovable(id);
    const result=await collectHistory(this.ctx.store,this.ctx.workspace,id,false,{deleting:true});
    if(result.skipped.length)throw new HttpError(409,'无法清理工作流的内部 Git 引用：'+result.skipped.join(', '));
    const runs=this.ctx.store.listRuns(id);
    await this.ctx.worktrees.withPath(this.ctx.artifacts.blobsRoot,async()=>{
      this.ctx.store.remove(id);
      for(const run of runs)this.ctx.quota.disarm(String(run.id));
      await sweepOrphanBlobs(this.ctx.store,this.ctx.artifacts.blobsRoot);
    });
    this.cleanWorktrees();
  }

  cleanWorktrees(){
    if(this.ctx.closed)return;
    this.cleanupRequested=true;
    this.cleanupJob??=Promise.resolve().then(async ()=>{
      while(this.cleanupRequested&&!this.ctx.closed){
        this.cleanupRequested=false;
        await this.ctx.worktrees.cleanup();
        if(!this.ctx.active.size&&!this.ctx.controlWork.size)await this.collectStorage();
      }
    }).catch(error=>this.ctx.publish({type:'error',message:message(error)}))
      .finally(()=>{this.cleanupJob=undefined;});
  }

  private async deleteRunRecord(id:string){
    if(this.removingRuns.has(id))throw new HttpError(409,'正在清理该运行。');
    this.ctx.store.assertRunRemovable(id);
    this.removingRuns.add(id);
    try{await this.ctx.worktrees.withPath(this.ctx.workspace,()=>deleteStoredRun(this.ctx.store,this.ctx.workspace,id));}
    finally{this.removingRuns.delete(id);}
  }

  async removeRun(id:string){
    await this.deleteRunRecord(id);
    this.ctx.quota.disarm(id);
    await this.ctx.worktrees.cleanup();
    await this.ctx.worktrees.withPath(this.ctx.artifacts.blobsRoot,()=>sweepOrphanBlobs(this.ctx.store,this.ctx.artifacts.blobsRoot));
    compactStorage(this.ctx.store);
  }

  async collectStorage(){
    return maintainStorage(this.ctx.store,this.ctx.worktrees,this.ctx.artifacts.blobsRoot,id=>this.deleteRunRecord(id));
  }
}
