import { randomUUID } from 'node:crypto';
import type { AgentNode, Data, Graph, Json } from '@weave/core';
import type { DispatchRow } from './store.js';
import { Store } from './store.js';
import { submitTool } from './agent-tools.js';

type Kind = 'delegate' | 'message';
type Arguments = Record<string, unknown>;
export type Delegation = {id:string;parent_dispatch_id:string;from_node:string;to_node:string;task_json:string;
  status:string;result_json:string|null;child_dispatch_id:string|null;depth:number};
export type Mail = {id:string;from_node:string;to_node:string;body:string;hop:number};

export class AgentChannels {
  constructor(private store:Store) {}

  private targets(graph:Graph, node:string, kind:Kind) {
    return (graph.channels??[]).filter(channel=>channel.from===node&&channel.kinds.includes(kind)).map(channel=>channel.to);
  }

  tools(graph:Graph, dispatch:DispatchRow, node:AgentNode) {
    const list=[submitTool];
    for(const [kind,name,field] of [['delegate','weave_delegate','task'],['message','weave_send','body']] as const){
      const targets=this.targets(graph,node.id,kind);
      if(!targets.length)continue;
      list.push({name,description:'允许的目标节点：'+targets.join(', '),
        inputSchema:{type:'object',properties:{to:{type:'string',enum:targets},[field]:{type:'string'},
          ...(kind==='delegate'?{inputs:{type:'object'}}:{})},required:['to',field]}});
    }
    if(dispatch.turn_kind==='delegate')list.push({name:'weave_reply',description:'提交当前委托的结果。当前委托 ID 随任务提供。',
      inputSchema:{type:'object',properties:{delegation_id:{type:'string'},result:{type:'object'},context_summary:{type:'string'}},required:['delegation_id','result']}});
    if(dispatch.turn_kind==='message')return list.filter(tool=>tool.name==='weave_send');
    return list;
  }

  private log(dispatch:DispatchRow,title:string,output:string) {
    this.store.log(dispatch.run_id,[{title,nodeId:dispatch.node_key,output}]);
  }

  add(graph:Graph, dispatch:DispatchRow, kind:Kind, args:Arguments, hop:number):Record<string,string> {
    const {to}=args;
    const channel=graph.channels?.find(channel=>channel.from===dispatch.node_key&&channel.to===to&&channel.kinds.includes(kind));
    const reject=(error:string)=>{this.log(dispatch,kind==='delegate'?'委托拒绝':'消息拒绝',error);return {error};};
    if(!channel)return reject('未声明此通道。');
    const content=kind==='delegate'?args.task:args.body;
    if(typeof content!=='string'||!content.trim()||content.length>24000)return reject('任务或消息必须是最多 24000 字的非空文本。');
    const used=Number(this.store.db.prepare(`SELECT count(*) AS n FROM ${kind==='delegate'?'delegations':'mailbox'} WHERE run_id=? AND channel_id=? AND status!='cancelled'`)
      .get(dispatch.run_id,channel.id)?.n);
    const other=Number(this.store.db.prepare(`SELECT count(*) AS n FROM ${kind==='delegate'?'mailbox':'delegations'} WHERE run_id=? AND channel_id=? AND status!='cancelled'`)
      .get(dispatch.run_id,channel.id)?.n);
    if(used+other>=channel.maxCalls)return reject('已达到通道调用上限。');
    const id=randomUUID();
    if(kind==='message'){
      this.store.db.prepare("INSERT INTO mailbox(id,run_id,from_node,to_node,body,status,hop,channel_id) VALUES(?,?,?,?,?,'queued',?,?)")
        .run(id,dispatch.run_id,dispatch.node_key,channel.to,content,hop+1,channel.id);
      return {message_id:id};
    }
    const depth=(this.assignment(dispatch.id)?.depth??0)+1;
    if(depth>3)return reject('委托深度上限为 3。');
    const inputs=args.inputs??{};
    if(!inputs||typeof inputs!=='object'||Array.isArray(inputs))return reject('inputs 必须为对象。');
    const links=this.store.db.prepare("SELECT from_node,to_node FROM delegations WHERE run_id=? AND status IN ('queued','running')")
      .all(dispatch.run_id);
    const seen=new Set([channel.to]);
    for(const node of seen)for(const link of links)if(link.from_node===node)seen.add(String(link.to_node));
    if(seen.has(dispatch.node_key))return reject('检测到委托环。');
    if(this.fused(dispatch.run_id,channel.to))return reject('目标节点连续失败 3 次，委托已熔断。');
    if(!this.hasBudget(dispatch.run_id))return reject('已达到 Run 通信派发预算。');
    this.store.db.prepare("INSERT INTO delegations(id,run_id,parent_dispatch_id,from_node,to_node,task_json,status,channel_id,depth) VALUES(?,?,?,?,?,?,'queued',?,?)")
      .run(id,dispatch.run_id,dispatch.id,dispatch.node_key,channel.to,JSON.stringify({task:content,inputs}),channel.id,depth);
    this.log(dispatch,'创建委托',channel.to+' · '+id);
    return {delegation_id:id};
  }

  hasBudget(runId:string) {
    const count=this.store.db.prepare("SELECT (SELECT count(*) FROM delegations WHERE run_id=? AND status!='cancelled') + "+
      "(SELECT count(*) FROM dispatches WHERE run_id=? AND turn_kind IN ('message','discussion') AND status NOT IN ('cancelled','interrupted','retrying','retried')) AS n").get(runId,runId);
    return Number(count?.n)<100;
  }

  fused(runId:string,nodeId:string) {
    const recent=this.store.db.prepare("SELECT status FROM delegations WHERE run_id=? AND to_node=? AND status IN ('done','failed') AND completed_at IS NOT NULL ORDER BY completed_at DESC,rowid DESC LIMIT 3")
      .all(runId,nodeId);
    return recent.length===3&&recent.every(row=>row.status==='failed');
  }

  rejectQueued(runId:string,assignment:Delegation,reason:string) {
    this.store.db.prepare("UPDATE delegations SET status='failed',result_json=? WHERE id=?").run(JSON.stringify({error:reason}),assignment.id);
    this.store.log(runId,[{title:'委托拒绝',nodeId:assignment.to_node,output:reason}]);
  }

  assignment(dispatchId:string) {
    return this.store.db.prepare('SELECT * FROM delegations WHERE child_dispatch_id=?').get(dispatchId) as Delegation|undefined;
  }

  pending(dispatchId:string) {
    return Boolean(this.store.db.prepare("SELECT 1 FROM delegations WHERE parent_dispatch_id=? AND status IN ('queued','running') LIMIT 1").get(dispatchId));
  }

  results(dispatchId:string) {
    return (this.store.db.prepare("SELECT * FROM delegations WHERE parent_dispatch_id=? AND status IN ('done','failed') AND delivered=0 ORDER BY rowid")
      .all(dispatchId) as Delegation[]).map(row=>({id:row.id,from:row.to_node,status:row.status,result:JSON.parse(row.result_json??'null') as Json}));
  }

  finish(dispatch:DispatchRow,result:{output:Data;contextSummary?:string}|{error:string}) {
    const status='error' in result?'failed':'done';
    this.store.db.prepare('UPDATE delegations SET status=?,result_json=?,completed_at=? WHERE child_dispatch_id=?')
      .run(status,JSON.stringify(result),this.store.timestamp(),dispatch.id);
    this.log(dispatch,'委托'+(status==='done'?'完成':'失败'),JSON.stringify(result).slice(0,16000));
  }

  inbox(runId:string,nodeId:string) {
    return this.store.db.prepare("SELECT id,from_node,to_node,body,hop FROM mailbox WHERE run_id=? AND to_node=? AND status='queued' ORDER BY rowid")
      .all(runId,nodeId) as Mail[];
  }
}
