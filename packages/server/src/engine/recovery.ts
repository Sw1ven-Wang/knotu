import { reconcileConfigWrites } from '../config-review.js';
import type { DeepResult } from '../environment-deep.js';
import { resume } from '@weave/core';
import type { ProcessIdentity } from '../execution-runner.js';
import { HttpError } from '../store.js';
import type { EngineRuntime } from './runtime.js';

export class Recovery {
  constructor(private readonly ctx: Pick<EngineRuntime,
    | 'active' | 'artifactFlow' | 'changed' | 'maintenance' | 'planning' | 'planningProcesses' | 'quota' | 'runView'
    | 'pool' | 'runner' | 'schedule' | 'sessions' | 'store' | 'worktrees'
  >) {}

  async recover() {
    await this.ctx.worktrees.recover();
    for (const dispatch of this.ctx.store.uncleanProcesses()) {
      const identity = JSON.parse(dispatch.process_json!) as ProcessIdentity;
      this.ctx.store.recordCleanup(dispatch.id, await this.ctx.runner.stopOrphanProcess(identity));
    }
    await reconcileConfigWrites(this.ctx.store);
    for(const row of this.ctx.store.db.prepare('SELECT cli,result,process_json FROM environment_deep').all()){
      if(row.process_json&&await this.ctx.runner.stopOrphanProcess(JSON.parse(String(row.process_json)) as ProcessIdentity))
        this.ctx.store.db.prepare('UPDATE environment_deep SET process_json=NULL WHERE cli=?').run(row.cli);
      const saved=JSON.parse(String(row.result)) as DeepResult;
      if(saved.status==='running'){
        saved.status='failed';
        for(const stage of saved.stages)if(stage.status==='pending'){stage.status='skip';stage.summary='服务重启，检测已中断。';}
        this.ctx.store.db.prepare('UPDATE environment_deep SET result=? WHERE cli=?').run(JSON.stringify(saved),row.cli);
      }
    }
    await this.ctx.planning.recover();
    if(!this.referencedProcesses()){
      this.ctx.runner.sweepTurnDirectories();
      this.ctx.store.db.prepare("UPDATE dispatches SET turn_directory=NULL WHERE turn_directory IS NOT NULL").run();
    }
    await this.ctx.artifactFlow.recoverPublications();
    const interruptedRuns=this.ctx.store.runningIds();
    this.ctx.store.recover(resume);
    for(const id of interruptedRuns){
      const row=this.ctx.store.run(id);
      if(row.status==='paused')this.ctx.pool.quotaBlock(row,this.ctx.store.state(row));
    }
    await this.ctx.maintenance.collectStorage();
    this.resetIdleSessions();
    this.ctx.quota.recover();
  }

  referencedProcesses(){
    return this.ctx.active.size>0||
      Boolean(this.ctx.store.db.prepare("SELECT 1 FROM dispatches WHERE process_clean=0 OR cleanup_error IS NOT NULL LIMIT 1").get())||
      Boolean(this.ctx.store.db.prepare("SELECT 1 FROM environment_deep WHERE process_json IS NOT NULL LIMIT 1").get())||
      this.ctx.planning.processes().length>0;
  }

  private idleSessionQuery(){
    return "FROM agent_sessions s WHERE s.status='busy' AND NOT EXISTS "+
      "(SELECT 1 FROM dispatches d WHERE d.session_id=s.id AND "+
      "(d.status IN ('running','waiting') OR d.process_clean=0 OR d.cleanup_error IS NOT NULL))";
  }

  staleSessions(){return Number(this.ctx.store.db.prepare('SELECT count(*) n '+this.idleSessionQuery()).get()!.n);}

  resetIdleSessions(){
    const sessions=this.ctx.store.db.prepare('SELECT id '+this.idleSessionQuery()).all();
    for(const row of sessions)this.ctx.sessions.idle(String(row.id));
    if(sessions.length)this.ctx.schedule();
    return sessions.length;
  }

  managementPeer(clientPort:number,serverPort:number){
    if(process.platform!=='linux')return;
    const entries:{identity:ProcessIdentity;owner:string}[]=[];
    const add=(value:unknown,owner:string)=>{
      if(typeof value!=='string')return;
      try{
        const identity=JSON.parse(value) as ProcessIdentity;
        if(identity&&typeof identity.birth==='string')entries.push({identity,owner});
      }catch{ /* Recovery may retain old or incomplete identities. */ }
    };
    for(const row of this.ctx.store.uncleanProcesses())add(row.process_json,row.id);
    for(const row of this.ctx.store.db.prepare('SELECT cli,process_json FROM environment_deep WHERE process_json IS NOT NULL').all())
      add(row.process_json,'deep:'+row.cli);
    for(const identity of this.ctx.planningProcesses.values())entries.push({identity,owner:'plan:'+identity.pid});
    for(const turn of this.ctx.planning.processes())add(turn.process_json,'planning:'+turn.id);
    return this.ctx.runner.connectionOwner(entries,clientPort,serverPort);
  }

  blockedProcesses(workflowId: string) {
    return this.ctx.store.db.prepare('SELECT d.id,d.node_key AS node,d.cleanup_error AS reason FROM dispatches d '+
      'JOIN runs r ON r.id=d.run_id WHERE r.workflow_id=? AND d.cleanup_error IS NOT NULL ORDER BY d.rowid')
      .all(workflowId) as {id:string; node:string; reason:string}[];
  }

  assertProcessSafety(workflowId: string) {
    const blocked = this.blockedProcesses(workflowId)[0];
    if (blocked) throw new HttpError(409,blocked.reason);
  }

  async confirmCleanup(id: string) {
    const row = this.ctx.store.transaction(() => {
      const dispatch = this.ctx.store.dispatch(id);
      if (!dispatch) throw new HttpError(404,'找不到派发。');
      if (!dispatch.cleanup_error || dispatch.status==='running' || this.ctx.active.has(id)) throw new HttpError(409,'此派发不等待人工确认。');
      const run=this.ctx.store.run(dispatch.run_id);
      this.ctx.store.recordCleanup(id,true);
      this.ctx.store.resumeCleanPoolItems(id);
      this.ctx.store.resumeStaticDelegate(id);
      this.ctx.sessions.idle(dispatch.session_id);
      this.ctx.store.log(run.id,[{title:'人工确认残留进程已结束',output:JSON.stringify({dispatchId:id,node:dispatch.node_key,reason:dispatch.cleanup_error})}]);
      this.ctx.store.writeRun(run.id,this.ctx.store.state(run),run.status,run.reason===dispatch.cleanup_error?'已确认进程清理，可以重试。':run.reason);
      return run;
    });
    await reconcileConfigWrites(this.ctx.store,id);
    this.ctx.changed(row.id);
    this.ctx.schedule();
    return this.ctx.runView.view(row.id);
  }
}
