import { randomUUID } from 'node:crypto';
import { commit, fail, poolItemsIssue, poolLimits, prepare, protocolError, schema, validPoolWorker } from '@weave/core';
import type { AgentNode, Data, Graph, Json, PoolNode, RunState, Token } from '@weave/core';
import { latestSubmission } from '../agent-tools.js';
import type { Tool } from '../agent-tools.js';
import type { DispatchRow, RunRow } from '../store.js';
import { TurnFailure } from '../turn-failure.js';
import type { EngineRuntime } from './runtime.js';
import { message } from './runtime.js';

type ItemStatus='queued'|'running'|'interrupted'|'quota'|'done'|'failed'|'refused'|'cancelled';
type PoolPolicy=Pick<PoolNode,'maxConcurrent'|'maxRetries'>;
type Activation={id:string;run_id:string;token_uid:string;node_key:string;template_json:string;policy_json:string;status:string};
type Item={activation_id:string;ordinal:number;item_id:string;input_json:string;status:ItemStatus;attempts:number;
  dispatches:number;business_failures:number;interruptions:number;current_dispatch_id:string|null;result_json:string|null;error:string|null};
type Assignment=Item & Pick<Activation,'run_id'|'node_key'|'template_json'|'policy_json'>;
const terminal=(item:Item)=>item.status==='done'||item.status==='failed'||item.status==='refused'||item.status==='cancelled';
const atLimit=(graph:Graph,state:RunState)=>Boolean(graph.limit&&state.count+state.running.length>=graph.limit);
export const poolTool:Tool={
  name:'weave_pool_result',description:'只提交当前池项的字段。无法完成可用 refused 和 reason 提交拒绝。成功后结束。',
  inputSchema:{type:'object',properties:{itemId:{type:'string'},fields:{type:'object'},refused:{const:true},
    reason:{type:'string',maxLength:1000}},required:['itemId']},
};

function workerNode(node:AgentNode):AgentNode{
  return {id:node.id,name:node.name,type:'agent',cli:node.cli,prompt:node.prompt,permission:'read-only',workspace:'shared',
    sessionPolicy:'fresh',delivery:'single',fields:schema(node),model:node.model,providerProfile:node.providerProfile,
    timeoutSeconds:node.timeoutSeconds,idleTimeoutSeconds:node.idleTimeoutSeconds};
}

function containsArtifact(value:Json){
  const pending=[value];
  while(pending.length){
    const item=pending.pop();
    if(!item||typeof item!=='object')continue;
    if(!Array.isArray(item)&&typeof item.id==='string'&&typeof item.sha==='string'&&
      (item.kind==='git-commit'||item.kind==='file'))return true;
    pending.push(...Object.values(item));
  }
  return false;
}

export class Pools {
  constructor(private readonly ctx:Pick<EngineRuntime,'active'|'changed'|'channels'|'clis'|'closed'|'completion'|
    'dispatchEvent'|'lastLaunch'|'lifecycle'|'maxCli'|'quota'|'sessions'|'store'|'turn'>){}

  private activation(runId:string,uid:string){
    return this.ctx.store.db.prepare("SELECT * FROM pool_activations WHERE run_id=? AND token_uid=? AND status='active'")
      .get(runId,uid) as Activation|undefined;
  }

  private items(activation:string){
    return this.ctx.store.db.prepare('SELECT * FROM pool_items WHERE activation_id=? ORDER BY ordinal').all(activation) as Item[];
  }

  assignment(dispatchId:string){
    return this.ctx.store.db.prepare(`SELECT i.*,a.run_id,a.node_key,a.template_json,a.policy_json FROM pool_items i
      JOIN pool_activations a ON a.id=i.activation_id WHERE i.current_dispatch_id=? AND a.status='active'`)
      .get(dispatchId) as Assignment|undefined;
  }

  activate(row:RunRow,graph:Graph,state:RunState,token:Token,node:PoolNode){
    const worker=graph.nodes.find(item=>item.id===node.worker);
    if(worker?.type!=='agent'||!validPoolWorker(worker))throw Error('任务池只接受静态只读工人。');
    const prepared=prepare(graph,state,token);
    if(prepared.kind!=='control')throw Error('任务池准备失败。');
    const input=prepared.data.items;
    const issue=poolItemsIssue(input);
    if(issue)throw Error(issue);
    const id=randomUUID(),store=this.ctx.store;
    store.db.prepare(`INSERT INTO pool_activations(id,run_id,token_uid,node_key,template_json,policy_json,status)
      VALUES(?,?,?,?,?,?,'active')`).run(id,row.id,token.uid,node.id,JSON.stringify(workerNode(worker)),
        JSON.stringify({maxConcurrent:node.maxConcurrent,maxRetries:node.maxRetries} satisfies PoolPolicy));
    const add=store.db.prepare("INSERT INTO pool_items(activation_id,ordinal,item_id,input_json,status) VALUES(?,?,?,?,'queued')");
    (input as Data[]).forEach((item,ordinal)=>add.run(id,ordinal,randomUUID(),JSON.stringify(item)));
    store.writeRun(row.id,state,'running');
  }

  advance(row:RunRow,graph:Graph,state:RunState,token:Token){
    const activation=this.activation(row.id,token.uid);
    if(!activation)return false;
    const store=this.ctx.store,items=this.items(activation.id);
    if(items.every(terminal)){
      try{store.transaction(()=>{
        const results=items.map(item=>{
          const input=JSON.parse(item.input_json) as Data;
          return {itemId:item.item_id,index:item.ordinal,status:item.status,attempts:item.attempts,dispatches:item.dispatches,businessFailures:item.business_failures,interruptions:item.interruptions,
            ...(typeof input.taskId==='string'?{taskId:input.taskId}:{}),
            output:item.result_json?JSON.parse(item.result_json) as Data:null,error:item.error};
        });
        const succeededCount=items.filter(item=>item.status==='done').length,failedCount=items.length-succeededCount;
        this.ctx.completion.apply(row.id,graph,commit(graph,state,token.uid,{
          results,totalCount:items.length,succeededCount,failedCount,allSucceeded:failedCount===0,
        }));
        store.db.prepare("UPDATE pool_activations SET status='done' WHERE id=?").run(activation.id);
      });}catch(error){
        store.transaction(()=>this.ctx.completion.apply(row.id,graph,fail(graph,state,token.uid,message(error))));
      }
      this.ctx.completion.cancelInactive(row.id);
      this.ctx.changed(row.id);
      return true;
    }
    const {maxConcurrent}=JSON.parse(activation.policy_json) as PoolPolicy;
    const item=items.find(item=>item.status==='queued');
    if(!item||state.failure||atLimit(graph,state)||this.ctx.active.size>=this.ctx.maxCli||
      items.filter(item=>item.status==='running').length>=maxConcurrent)return false;
    if(!this.ctx.channels.hasBudget(row.id)){
      store.db.prepare("UPDATE pool_items SET status='failed',error='Run 通信派发预算已耗尽。' WHERE activation_id=? AND status='queued'")
        .run(activation.id);
      this.ctx.changed(row.id);
      return true;
    }
    const worker=JSON.parse(activation.template_json) as AgentNode;
    if(!this.ctx.clis.enabled.includes(worker.cli)){
      this.ctx.lifecycle.pause(row.id,worker.name+' 使用的 CLI 已停用（'+worker.cli+'）。重新启用后可继续运行。');
      return true;
    }
    const dispatch=store.transaction(()=>{
      const id=randomUUID(),session=this.ctx.sessions.reserve(row,worker,'pool');
      const attempt=Number(store.db.prepare('SELECT coalesce(max(attempt),0) AS n FROM dispatches WHERE run_id=? AND token_id=?')
        .get(row.id,item.item_id)?.n)+1;
      store.db.prepare(`INSERT INTO dispatches(id,run_id,token_id,node_key,attempt,status,started_at,session_id,turn_kind)
        VALUES(?,?,?,?,?,'running',?,?,'pool_item')`).run(id,row.id,item.item_id,worker.id,attempt,store.timestamp(),session.id);
      const reserved=store.db.prepare("UPDATE pool_items SET status='running',attempts=attempts+1,dispatches=dispatches+1,current_dispatch_id=?,error=NULL,quota_provider=NULL,quota_reset_at=NULL WHERE item_id=? AND status='queued'")
        .run(id,item.item_id);
      if(!reserved.changes)throw Error('池项已经被认领。');
      store.writeRun(row.id,{...state,count:state.count+1},'running');
      return store.dispatch(id)!;
    });
    this.ctx.lastLaunch='work';
    this.ctx.dispatchEvent(dispatch,'running');
    this.ctx.changed(row.id);
    this.ctx.turn.launchPoolItem(dispatch,worker,token.round);
    return true;
  }

  blocked(row:RunRow,graph:Graph,state:RunState){
    const tokens=new Set<string>();
    let interrupted=false;
    for(const uid of state.running){
      const activation=this.activation(row.id,uid);
      if(!activation)continue;
      const items=this.items(activation.id);
      if(items.some(item=>item.status==='running'))continue;
      if(state.failure||atLimit(graph,state)||!items.some(item=>item.status==='queued')){
        tokens.add(uid);
        if(items.some(item=>item.status==='interrupted'))interrupted=true;
      }
    }
    return {tokens,interrupted};
  }

  submit(dispatch:DispatchRow,input:Record<string,unknown>):Record<string,string>{
    const store=this.ctx.store;
    return store.transaction(():Record<string,string>=>{
      const item=this.assignment(dispatch.id);
      if(!item||item.status!=='running'||item.item_id!==input.itemId||dispatch.turn_kind!=='pool_item'||
        store.dispatch(dispatch.id)?.status!=='running'||store.run(dispatch.run_id).status!=='running')
        return {error:'池项 ID 与当前有效派发不匹配。'};
      const {fields,refused,reason}=input;
      let result:Data;
      if(refused===true){
        if(Object.keys(input).length!==3||typeof reason!=='string'||!reason.trim()||reason.length>1000)
          return {error:'拒绝须包含 1–1000 字的原因。'};
        result={refused:true,reason};
      }else{
        const worker=JSON.parse(item.template_json) as AgentNode;
        const issue=protocolError(worker,fields);
        if(issue)return {error:issue};
        const values=fields as Data;
        if(Object.keys(input).length!==2||Object.keys(values).length!==schema(worker).length||
          Buffer.byteLength(JSON.stringify(values))>poolLimits.outputBytes||containsArtifact(values))
          return {error:'请只返回声明的字段，大小不超过 4 KiB，且不含产物引用。'};
        result={fields:values};
      }
      if(store.db.prepare('SELECT 1 FROM submissions WHERE dispatch_id=? AND valid=1').get(dispatch.id))
        return {error:'本次尝试已提交结果。'};
      store.db.prepare('INSERT INTO submissions(id,dispatch_id,payload_json,valid) VALUES (?,?,?,1)')
        .run(randomUUID(),dispatch.id,JSON.stringify(result));
      return {message:'已提交池项，请结束回合。'};
    });
  }

  finishItem(dispatch:DispatchRow,result:{output:Data}|{error:string},quota?:TurnFailure){
    if(this.ctx.closed)return false;
    const store=this.ctx.store;
    const completion=store.transaction(()=>{
      const item=this.assignment(dispatch.id),current=store.dispatch(dispatch.id);
      if(!item||item.status!=='running'||current?.status!=='running'||store.run(dispatch.run_id).status!=='running')return;
      const {maxRetries}=JSON.parse(item.policy_json) as PoolPolicy;
      const interrupted=current.process_clean!==1||Boolean(current.cleanup_error);
      const accepted=!interrupted&&latestSubmission(store,dispatch.id).output;
      if(accepted){result={output:accepted};quota=undefined;}
      const refused='output' in result&&result.output.refused===true;
      const error='error' in result?(result.error||'池项回合失败。').slice(0,1000):refused?String(result.output.reason):null;
      const output='output' in result&&!refused?JSON.stringify(result.output.fields):null;
      const status:ItemStatus=interrupted?'interrupted':quota?'quota':error&&item.attempts<=maxRetries?'queued':
        refused?'refused':error?'failed':'done';
      const worker=JSON.parse(item.template_json) as AgentNode;
      const updated=store.db.prepare(`UPDATE pool_items SET status=?,result_json=?,error=?,attempts=attempts-?,
        business_failures=business_failures+?,interruptions=interruptions+?,quota_provider=?,quota_reset_at=?
        WHERE current_dispatch_id=? AND status='running'`)
        .run(status,output,error,Number(status==='quota'||interrupted),Number(Boolean(error&&!quota&&!interrupted)),Number(interrupted),
          status==='quota'?worker.providerProfile||worker.cli:null,status==='quota'?quota?.resetAt??null:null,dispatch.id);
      if(!updated.changes)return;
      const dispatchStatus:DispatchRow["status"]=interrupted?'interrupted':error?'failed':'done';
      store.db.prepare('UPDATE dispatches SET status=?,ended_at=? WHERE id=?').run(dispatchStatus,store.timestamp(),dispatch.id);
      this.ctx.sessions.idle(dispatch.session_id);
      return {dispatchStatus,interrupted};
    });
    if(!completion)return false;
    this.ctx.dispatchEvent(dispatch,completion.dispatchStatus);
    if(completion.interrupted)this.ctx.lifecycle.pause(dispatch.run_id,'池项进程需要人工确认，请检查后重试。');
    else this.ctx.changed(dispatch.run_id);
    return true;
  }

  quotaBlock(row:RunRow,state:RunState){
    const store=this.ctx.store;
    const affected=store.db.prepare(`SELECT i.error,i.quota_reset_at FROM pool_items i JOIN pool_activations a ON a.id=i.activation_id
      WHERE a.run_id=? AND a.status='active' AND i.status='quota' ORDER BY i.quota_reset_at DESC NULLS LAST,i.rowid LIMIT 1`).get(row.id);
    if(!affected)return undefined;
    const dispatches=store.dispatches(row.id);
    if(dispatches.some(item=>item.status==='running'||this.ctx.active.has(item.id)))return false;
    const reason=String(affected.error??'提供方额度耗尽。');
    store.writeRun(row.id,state,'paused','额度等待 · '+reason);
    this.ctx.quota.failure(row.id,{resetAt:typeof affected.quota_reset_at==='number'?affected.quota_reset_at:undefined,afterSideEffects:false},
      !dispatches.some(item=>item.status==='interrupted'||item.process_clean!==1||item.cleanup_error));
    this.ctx.changed(row.id);
    return true;
  }

  interrupt(dispatchId:string){
    return Boolean(this.ctx.store.db.prepare("UPDATE pool_items SET status='interrupted',attempts=max(0,attempts-1),interruptions=interruptions+1,error='等待清理中断进程。' WHERE current_dispatch_id=? AND status='running'")
      .run(dispatchId).changes);
  }

  retry(dispatchId:string){
    return this.ctx.store.resumeCleanPoolItems(dispatchId)>0;
  }

  resumeQuota(runId:string){
    this.ctx.store.db.prepare(`UPDATE pool_items SET status='queued',error=NULL,current_dispatch_id=NULL
      WHERE activation_id IN (SELECT id FROM pool_activations WHERE run_id=? AND status='active') AND status='quota'`).run(runId);
  }

  view(runId:string){
    const activations=this.ctx.store.db.prepare('SELECT * FROM pool_activations WHERE run_id=? ORDER BY rowid').all(runId) as Activation[];
    return activations.map(activation=>({id:activation.id,nodeId:activation.node_key,status:activation.status,
      maxConcurrent:(JSON.parse(activation.policy_json) as PoolPolicy).maxConcurrent,items:this.items(activation.id).map(item=>{
        const input=JSON.parse(item.input_json) as Data;
        return {itemId:item.item_id,index:item.ordinal,status:item.status,attempts:item.attempts,dispatches:item.dispatches,businessFailures:item.business_failures,interruptions:item.interruptions,
          taskId:typeof input.taskId==='string'?input.taskId:undefined,
          label:typeof input.description==='string'?input.description.slice(0,150):undefined,
          output:item.result_json?JSON.parse(item.result_json) as Data:null,error:item.error};
      }),
    }));
  }

  cancel(runId:string){
    const store=this.ctx.store;
    store.db.prepare(`UPDATE pool_items SET status='cancelled',error='运行已结束。'
      WHERE activation_id IN (SELECT id FROM pool_activations WHERE run_id=? AND status='active')
      AND status IN ('queued','running','interrupted','quota')`).run(runId);
    store.db.prepare("UPDATE dispatches SET status='cancelled',ended_at=? WHERE run_id=? AND turn_kind='pool_item' AND status IN ('running','interrupted','retrying')")
      .run(store.timestamp(),runId);
    store.db.prepare(`UPDATE agent_sessions SET status='idle' WHERE id IN (SELECT session_id FROM dispatches
      WHERE run_id=? AND turn_kind='pool_item' AND status='cancelled')`).run(runId);
    store.db.prepare("UPDATE pool_activations SET status='cancelled' WHERE run_id=? AND status='active'").run(runId);
  }
}
