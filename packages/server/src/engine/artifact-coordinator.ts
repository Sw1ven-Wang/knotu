import { conflictFiles } from '../artifacts.js';
import { git } from '../worktrees.js';
import { randomUUID } from 'node:crypto';
import { ancestors, artifactDeliverySources, commit, fail, getNode, resume, schema, summarize } from '@knotu/core';
import type { ControlNode, Data, Graph, Json, RunState, Token, Transition } from '@knotu/core';
import { redactObservability } from '../cli-environment.js';
import { manualReplayNotice } from '../turn-failure.js';
import { HttpError } from '../store.js';
import type { DispatchRow, RunRow } from '../store.js';
import type { EngineRuntime } from './runtime.js';
import { message } from './runtime.js';

type PublicationIntent={token_uid:string;sha:string};
type Publication={sha:string;branch:string};
export type TerminationPublication={intent:PublicationIntent;branch?:string;error?:string};

const publicationPause=(failure:string)=>'发布需要对账。'+failure+' 可继续重试发布，或选择「终止运行」。';

export class RunArtifacts {
  constructor(private readonly ctx: Pick<EngineRuntime,
    | 'active' | 'artifacts' | 'assertPermission' | 'changed' | 'channelFlow' | 'closed' | 'completion' | 'crashing' | 'humanRequests'
    | 'dispatchEvent' | 'maintenance' | 'maxCli' | 'planning' | 'publish' | 'quota' | 'recovery' | 'runGraph'
    | 'runView' | 'schedule' | 'sessions' | 'sharedBusy' | 'sharedWriter' | 'store' | 'track' | 'turn'
    | 'workspace' | 'worktrees' | 'managementSecrets' | 'providers'
  >) {}

  recordReview(row:RunRow,graph:Graph,state:RunState,dispatch:DispatchRow,output:Data,revision:number){
    const node=getNode(graph,dispatch.node_key);
    if(node.type!=='agent'||node.team||node.permission!=='read-only'||!schema(node).some(field=>field.name==='approved'&&field.type==='boolean'))return;
    const data=node.delivery==='stream'?output.item as Data:output;
    const input=this.ctx.channelFlow.workflowRequest(graph,state,dispatch).inputs;
    const reviewed=this.ctx.artifacts.references(row.id,input).filter(ref=>ref.kind==='git-commit').slice(0,4);
    for(const ref of reviewed)
      this.ctx.store.db.prepare('INSERT OR IGNORE INTO artifact_reviews(run_id,node,revision,sha,approved) VALUES(?,?,?,?,?)')
        .run(row.id,node.id,revision,ref.sha,Number(data.approved===true));
    if(graph.nodes.some(item=>item.type==='agent'&&item.team)&&reviewed.length&&data.approved===false)
      this.ctx.store.log(row.id,[{title:'审核驳回',nodeId:node.id,
        output:JSON.stringify({sha:reviewed[0].sha,reason:typeof data.reason==='string'?data.reason.slice(0,3000):''})}]);
  }

  private publicationSha(row:RunRow,graph:Graph,token:Token,deliver?:string,requiredHumanApproval?:string){
    const choice=deliver&&deliver!=='auto'?token.state[deliver]:
      Object.keys(token.message.fields).length===1?Object.values(token.message.fields)[0]:undefined;
    const ref=this.ctx.artifacts.reference(row.id,choice);
    if(!ref||ref.kind!=='git-commit'){
      if(requiredHumanApproval)throw new HttpError(409,'发布门禁要求登记的 Git 候选产物。');
      return;
    }
    if(!artifactDeliverySources(graph,token.id).length)throw new HttpError(409,'Git 交付必须使用明确的产物字段。');
    this.ctx.planning.assertPublication(row.workflow_version_id);
    const reviews=ancestors(graph,token.id).flatMap(node=>{
      const revision=token.version[node.id+'.approved'];
      return revision===undefined?[]:this.ctx.store.db.prepare('SELECT sha,approved FROM artifact_reviews WHERE run_id=? AND node=? AND revision=?')
        .all(row.id,node.id,revision);
    });
    const matching=reviews.filter(review=>review.sha===ref.sha);
    if(!matching.length||matching.some(review=>review.approved!==1))
      throw new HttpError(409,'拒绝发布 '+ref.sha+'：当前交付路径没有通过审核的同一提交。');
    if(requiredHumanApproval)this.ctx.humanRequests.assertPublication(row,token,requiredHumanApproval,ref);
    return ref.sha;
  }

  publicationIntent(runId:string){
    return this.ctx.store.db.prepare('SELECT token_uid,sha FROM publication_intents WHERE run_id=? AND last_error IS NULL').get(runId) as PublicationIntent|undefined;
  }

  private publicationStep(row:RunRow,intent:PublicationIntent){
    const graph=this.ctx.runGraph(row),state=this.ctx.store.state(row);
    const token=state.queue.find(item=>item.uid===intent.token_uid);
    const node=token&&getNode(graph,token.id);
    if(!token||node?.type!=='end'||state.goalReached)throw new HttpError(409,'待对账的发布没有可结算的结束令牌。');
    const reserved=state.running.includes(token.uid)?state:{...state,running:[...state.running,token.uid]};
    return {graph,reserved,token,node};
  }

  async retryPublication(row:RunRow,intent:PublicationIntent){
    let step:ReturnType<RunArtifacts['publicationStep']>;
    try{step=this.publicationStep(row,intent);}
    catch(error){
      this.ctx.store.writeRun(row.id,this.ctx.store.state(row),'paused',publicationPause(message(error)));
      this.ctx.changed(row.id);
      return;
    }
    this.ctx.store.writeRun(row.id,step.reserved,'running');
    this.ctx.changed(row.id);
    await this.finishControl(row,step.graph,step.reserved,step.token,step.node);
  }

  async inspectTerminationPublication(id:string,intent:PublicationIntent):Promise<TerminationPublication>{
    try{return {intent,branch:await this.ctx.artifacts.findReleaseRef(id,intent.sha)};}
    catch(error){return {intent,error:message(error)};}
  }

  reconcileTerminationPublication(row:RunRow,reconciliation:TerminationPublication){
    const {intent,branch,error}=reconciliation;
    const store=this.ctx.store;
    if(branch){
      const {graph,reserved,token}=this.publicationStep(row,intent);
      const transition=commit(graph,reserved,token.uid,{artifact:null});
      this.commitPublication(row.id,graph,transition,{sha:intent.sha,branch});
      store.log(row.id,[{title:'终止时结算已写入的发布',output:JSON.stringify({branch,sha:intent.sha})}]);
    }else if(error){
      const branch=this.ctx.artifacts.releaseBranch(row.id);
      const safe=this.publicationError(error);
      store.db.prepare('UPDATE publication_intents SET expected_ref=?,last_error=? WHERE run_id=?')
        .run('refs/heads/'+branch,safe,row.id);
      store.log(row.id,[{title:'终止后等待发布对账',output:safe}]);
    }else{
      store.db.prepare('DELETE FROM publication_intents WHERE run_id=?').run(row.id);
      store.log(row.id,[{title:'终止时放弃未完成的发布',output:'结果分支未指向待发布的提交 '+intent.sha+'。'}]);
    }
  }

  private publicationError(error:string){
    return redactObservability(error,[...this.ctx.managementSecrets(),...this.ctx.providers.allSecrets()]).slice(0,1500);
  }

  terminationReconciliation(id:string){
    return this.ctx.store.db.prepare('SELECT expected_ref AS ref,sha,last_error AS error FROM publication_intents WHERE run_id=? AND last_error IS NOT NULL')
      .get(id) as {ref:string;sha:string;error:string}|undefined;
  }

  async recoverTerminatedPublication(id:string){
    const pending=this.terminationReconciliation(id);
    if(!pending)return;
    const store=this.ctx.store;
    const checked=await this.inspectTerminationPublication(id,{token_uid:'',sha:pending.sha});
    if(checked.error){
      store.db.prepare('UPDATE publication_intents SET last_error=? WHERE run_id=? AND last_error IS NOT NULL')
        .run(this.publicationError(checked.error),id);
      return;
    }
    const completed=store.transaction(()=>{
      if(!store.db.prepare('DELETE FROM publication_intents WHERE run_id=? AND last_error IS NOT NULL').run(id).changes)
        return false;
      const valid=checked.branch&&'refs/heads/'+checked.branch===pending.ref;
      if(valid)store.db.prepare('INSERT OR IGNORE INTO releases(run_id,sha,branch) VALUES(?,?,?)')
        .run(id,pending.sha,checked.branch!);
      store.log(id,[{title:valid?'终止后确认已发布':'终止后确认未发布',
        output:JSON.stringify({ref:pending.ref,sha:pending.sha})}]);
      return true;
    });
    if(completed)this.ctx.changed(id);
  }

  private commitPublication(id:string,graph:Graph,transition:Transition,release:Publication){
    if(!transition.applied)throw new HttpError(409,'待发布的结束令牌未能结算。');
    const store=this.ctx.store;
    const registered=this.ctx.artifacts.releaseView(id);
    if(registered&&(registered.sha!==release.sha||registered.branch!==release.branch))
      throw new HttpError(409,'此运行已登记不同的发布。');
    if(!registered)store.db.prepare('INSERT INTO releases(run_id,sha,branch) VALUES(?,?,?)').run(id,release.sha,release.branch);
    store.db.prepare('DELETE FROM publication_intents WHERE run_id=?').run(id);
    this.ctx.completion.apply(id,graph,transition);
    if(!transition.state.goalReached&&!transition.state.failure&&!transition.state.queue.length){
      store.writeRun(id,transition.state,'done');
      this.logFinished(id,transition.state,graph);
    }
  }

  async recoverPublications(){
    for(const intent of this.ctx.store.db.prepare('SELECT * FROM publication_intents ORDER BY rowid').all()){
      if(intent.last_error!==null){await this.recoverTerminatedPublication(String(intent.run_id));continue;}
      const row=this.ctx.store.run(String(intent.run_id)),state=this.ctx.store.state(row),graph=this.ctx.runGraph(row);
      const token=state.queue.find(item=>item.uid===intent.token_uid&&state.running.includes(item.uid));
      if(!token||row.status!=='running')continue;
      const node=getNode(graph,token.id);
      if(node.type==='end')await this.finishControl(row,graph,state,token,node);
    }
  }

  async mergeRelease(id:string,mode:unknown){
    if(this.ctx.sharedBusy())throw new HttpError(409,'等待共享工作区，请在当前可写回合结束后合并。');
    this.ctx.sharedWriter='merge:'+id;
    try{return await this.ctx.worktrees.withPath(this.ctx.workspace,()=>this.ctx.artifacts.mergeRelease(this.ctx.store.run(id),mode));}
    finally{this.ctx.sharedWriter=undefined;this.ctx.schedule();}
  }

  conflict(id:string) {
    const row=this.ctx.store.db.prepare('SELECT token_id,path,payload,agent FROM artifact_conflicts WHERE run_id=?').get(id);
    if(!row)return;
    const path=String(row.path);
    const files=JSON.parse(String(row.payload)) as string[];
    const agent=typeof row.agent==='string'&&this.ctx.active.has(row.agent)?row.agent:null;
    return {token:String(row.token_id),path,files,agent};
  }

  async refreshConflict(id:string){
    const existing=this.conflict(id);
    if(!existing)return;
    try{
      const files=await conflictFiles(existing.path);
      this.ctx.store.db.prepare('UPDATE artifact_conflicts SET payload=? WHERE run_id=? AND token_id=?')
        .run(JSON.stringify(files),id,existing.token);
    }catch{ /* Keep the last confirmed conflict listing. */ }
    return this.conflict(id);
  }

  async resolveConflict(id:string,nodeId:unknown){
    const conflict=await this.refreshConflict(id);
    const row=this.ctx.store.run(id);
    this.ctx.maintenance.assertWorkflowAvailable(row.workflow_id);
    if(row.status!=='paused'||!conflict||conflict.agent||!conflict.files.length)
      throw new HttpError(409,'此运行没有可交接的合并冲突。');
    if(this.ctx.active.size>=this.ctx.maxCli)throw new HttpError(409,'CLI 并发槽已满。');
    const node=this.ctx.runGraph(row).nodes.find(item=>item.id===nodeId);
    if(node?.type!=='agent'||node.permission==='read-only')throw new HttpError(422,'请选择可写的 Agent。');
    this.ctx.recovery.assertProcessSafety(row.workflow_id);
    this.ctx.assertPermission(node);
    const dispatchId=randomUUID();
    this.ctx.store.transaction(()=>{
      this.ctx.store.db.prepare("INSERT INTO dispatches(id,run_id,token_id,node_key,attempt,status,started_at,turn_kind) VALUES(?,?,?,?,1,'running',?,'takeover')")
        .run(dispatchId,id,randomUUID(),node.id,this.ctx.store.timestamp());
      this.ctx.store.db.prepare('UPDATE artifact_conflicts SET agent=? WHERE run_id=?').run(dispatchId,id);
    });
    const dispatch=this.ctx.store.dispatch(dispatchId)!;
    const prompt=node.prompt+'\n\n请只编辑冲突文件来解决当前 Git 合并。文件处理完即可结束，Knotu 会检查并暂存。冲突文件：'+JSON.stringify(conflict.files);
    this.ctx.track(dispatchId,async signal=>{
      let status:'done'|'failed'='done';
      try{
        await this.ctx.turn.executeWithBackoff(node.cli,{task:prompt,inputs:{},fields:[],round:1},signal,{dispatch,node,freeText:prompt,overrideCwd:conflict.path});
        signal.throwIfAborted();
        await this.ctx.worktrees.withPath(conflict.path,()=>this.ctx.artifacts.stageResolved(conflict.path,conflict.files));
        if((await this.refreshConflict(id))?.files.length)status='failed';
      }catch(error){
        status='failed';
        if(!this.ctx.closed){
          const effects=this.ctx.store.dispatch(dispatchId)?.side_effects;
          if(effects){
            this.ctx.store.requireManualReplay(id);
            this.ctx.quota.cancel(id);
          }
          this.ctx.turn.emitTurnEvent(dispatch,this.ctx.sessions.sequence(dispatchId)+1,
            {kind:'error',text:message(error)+(effects?' '+manualReplayNotice:'')});
        }
      }
      if(this.ctx.closed)return;
      this.ctx.store.db.prepare("UPDATE dispatches SET status=?,ended_at=? WHERE id=?").run(status,this.ctx.store.timestamp(),dispatchId);
      this.ctx.store.db.prepare('UPDATE artifact_conflicts SET agent=NULL WHERE run_id=?').run(id);
      this.ctx.dispatchEvent(dispatch,status);
      this.ctx.changed(id);
    },error=>this.ctx.publish({type:'error',runId:id,message:message(error)}));
    this.ctx.changed(id);
    return this.ctx.runView.view(id);
  }

  logFinished(id: string, state: RunState, graph: Graph) {
    const { outputs, missing } = summarize(graph, state);
    if (missing) this.ctx.store.log(id, [{ title: '汇合等待', output: missing }]);
    if (outputs.length) this.ctx.store.log(id, [{ title: '最终输出', output: outputs.at(-1)! }]);
  }

  async finishControl(row:RunRow,graph:Graph,reserved:RunState,token:Token,node:ControlNode){
    const store=this.ctx.store;
    let artifact:Json=null, failure:string|undefined, release:Publication|undefined;
    let publishing=node.type==='end'&&this.publicationIntent(row.id)?.token_uid===token.uid;
    try {
      if(node.type==='join'&&node.mergeArtifacts){
        const refs=this.ctx.artifacts.references(row.id,token.parts).filter(ref=>ref.kind==='git-commit');
        if(refs.length){
          const path=await this.ctx.worktrees.use(row,{id:node.id,name:node.name},refs[0].sha,false,"join");
          const saved=this.conflict(row.id);
          artifact=await this.ctx.worktrees.withPath(path,()=>this.ctx.artifacts.mergeArtifacts(row,node,path,refs,Boolean(saved)));
          if(!artifact){
            const files=await conflictFiles(path);
            this.ctx.store.transaction(()=>{
              this.ctx.store.db.prepare('INSERT INTO artifact_conflicts(run_id,token_id,path,payload) VALUES(?,?,?,?) ON CONFLICT(run_id) DO UPDATE SET payload=excluded.payload')
                .run(row.id,token.uid,path,JSON.stringify(files));
              this.ctx.store.writeRun(row.id,this.ctx.store.restoreHumanWait(row.id,this.ctx.store.restorePoolWait(row.id,
                resume(this.ctx.store.state(this.ctx.store.run(row.id))))),'paused','产物合并冲突，请解决后继续。');
            });
            this.ctx.changed(row.id);
            return;
          }
          this.ctx.store.db.prepare('DELETE FROM artifact_conflicts WHERE run_id=?').run(row.id);
        }
      }
      if(node.type==='end'){
        commit(graph,reserved,token.uid,{artifact});
        const sha=this.publicationSha(row,graph,token,node.deliver,node.requiredHumanApproval);
        if(sha){
          const latest=store.run(row.id);
          if(latest.status!=='running'||!store.state(latest).running.includes(token.uid))return;
          store.db.prepare('INSERT OR IGNORE INTO publication_intents(run_id,token_uid,sha) VALUES(?,?,?)').run(row.id,token.uid,sha);
          const intent=this.publicationIntent(row.id);
          if(intent?.token_uid!==token.uid||intent.sha!==sha)throw new HttpError(409,'待对账的发布与当前候选不一致。');
          publishing=true;
          release={sha,branch:await this.ctx.artifacts.ensureReleaseRef(row,sha)};
        }
      }
    }catch(error){failure=message(error);}
    if(publishing&&this.ctx.crashing)return;
    store.transaction(()=>{
      const latest=this.ctx.store.run(row.id), current=this.ctx.store.state(latest);
      if(latest.status!=='running'||!current.running.includes(token.uid))return;
      let transition:Transition;
      try{
        transition=failure===undefined?commit(graph,current,token.uid,{artifact}):fail(graph,current,token.uid,failure);
      }catch(error){
        failure=message(error);
        transition=fail(graph,current,token.uid,failure);
      }
      if(publishing&&(!release||failure!==undefined)){
        store.writeRun(row.id,current,'paused',publicationPause(failure??'未能确认结果分支。'));
        return;
      }
      if(release)this.commitPublication(row.id,graph,transition,release);
      else this.ctx.completion.apply(row.id,graph,transition);
    });
    this.ctx.completion.cancelInactive(row.id);
    if(this.ctx.store.run(row.id).status==='done')this.ctx.maintenance.cleanWorktrees();
    this.ctx.changed(row.id);
  }
}
