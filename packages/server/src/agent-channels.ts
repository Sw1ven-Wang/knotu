import { randomUUID } from 'node:crypto';
import type { AgentNode, Data, Graph, Json } from '@knotu/core';
import type { DispatchRow } from './store.js';
import { Store } from './store.js';
import { askUserTool,canAskUser } from './human-requests.js';
import { answerLimit,answerTool,consultationNotice,contextBytes,questionLimit } from './consultation.js';
import type { Artifacts } from './artifacts.js';
import { submitTool } from './agent-tools.js';
import { supervisorTools, mergeArtifactsTool } from './supervisor.js';
import type { Supervisor } from './supervisor.js';

type Kind = 'delegate' | 'message' | 'ask';
type Arguments = Record<string, unknown>;
export type Delegation = {id:string;parent_dispatch_id:string;from_node:string;to_node:string;task_json:string;
  mode:'delegate'|'ask';status:string;result_json:string|null;child_dispatch_id:string|null;depth:number;team_id:string|null};
export type Mail = {id:string;from_node:string;to_node:string;body:string;hop:number;team_id:string|null};

export class AgentChannels {
  constructor(private store:Store,private supervisors:Supervisor,private artifacts:Artifacts) {}

  private targets(graph:Graph, node:string, kind:Kind) {
    return (graph.channels??[]).filter(channel=>channel.from===node&&channel.kinds.includes(kind)).map(channel=>channel.to);
  }

  tools(graph:Graph, dispatch:DispatchRow, node:AgentNode, final=false) {
    if(this.assignment(dispatch.id)?.mode==='ask')return [answerTool];
    const list=[submitTool];
    if(final)return list;
    if(canAskUser(node,dispatch))list.push(askUserTool);
    const owner=this.supervisors.isOwner(dispatch);
    if(owner){
      list.push(...supervisorTools);
      if(node.team?.permissionCeiling==='workspace-write')list.push(mergeArtifactsTool);
    }
    for(const [kind,name,field] of [['delegate','knotu_delegate','task'],['message','knotu_send','body'],['ask','knotu_ask','question']] as const){
      if(dispatch.team_id&&!owner)continue;
      const targets=this.targets(graph,node.id,kind);
      if(!targets.length&&!owner)continue;
      list.push({name,description:(owner?'可以使用本团队的成员 ID。':'')+'已声明的静态目标：'+targets.join(', ')+(kind==='ask'?'。'+consultationNotice:''),
        inputSchema:{type:'object',properties:{to:{type:'string',...(owner?{}:{enum:targets})},[field]:{type:'string'},
          ...(kind==='delegate'?{inputs:{type:'object'}}:kind==='ask'?{context:{type:'object'},
            artifacts:{type:'array',items:{type:'object'},maxItems:4}}:{})},required:['to',field]}});
    }
    if(dispatch.turn_kind==='delegate')list.push({name:'knotu_reply',description:'提交当前委托的结果。当前委托 ID 随任务提供。',
      inputSchema:{type:'object',properties:{delegation_id:{type:'string'},result:{type:'object'},context_summary:{type:'string'}},required:['delegation_id','result']}});
    if(dispatch.turn_kind==='message')return list.filter(tool=>tool.name==='knotu_send');
    return list;
  }

  private log(dispatch:DispatchRow,title:string,output:string) {
    this.store.log(dispatch.run_id,[{title,nodeId:dispatch.node_key,output}]);
  }

  add(graph:Graph, dispatch:DispatchRow, kind:Kind, args:Arguments, hop:number):Record<string,string> {
    const {to}=args;
    const reject=(error:string)=>{this.log(dispatch,kind==='ask'?'咨询拒绝':kind==='delegate'?'委托拒绝':'消息拒绝',error);return {error};};
    if(this.assignment(dispatch.id)?.mode==='ask')return reject('咨询回合只能提交回答。');
    if(kind==='ask'&&(!['workflow','delegate'].includes(dispatch.turn_kind)||
      this.store.dispatch(dispatch.id)?.status!=='running'||this.store.run(dispatch.run_id).status!=='running'))
      return reject('此回合不允许咨询。');
    const owner=this.supervisors.isOwner(dispatch),teamId=dispatch.team_id??null;
    if(teamId&&!owner)return reject('团队委托目标不能继续招募或派发。');
    if(typeof to!=='string')return reject('需要目标节点 ID。');
    const member=this.supervisors.member(dispatch.run_id,to);
    const dynamic=owner&&this.supervisors.resolveMember(dispatch.run_id,to,teamId);
    if(member&&!dynamic)return reject('目标不是本次主管激活的可用成员。');
    const channel=dynamic?{id:'member:'+to,to,maxCalls:100}:
      graph.channels?.find(channel=>channel.from===dispatch.node_key&&channel.to===to&&channel.kinds.includes(kind));
    if(!channel)return reject('未声明此通道。');
    if(kind==='ask'&&graph.nodes.find(node=>node.id===to)?.type!=='agent'&&!dynamic)return reject('目标不可用于咨询。');
    const content=kind==='ask'?args.question:kind==='delegate'?args.task:args.body;
    const max=kind==='ask'?questionLimit:teamId?16000:24000;
    if(typeof content!=='string'||!content.trim()||content.length>max)return reject('任务或消息必须是最多 '+max+' 字的非空文本。');
    if(teamId){
      const issue=this.supervisors.reserveIssue(teamId);
      if(issue)return reject(issue);
    }
    const used=Number(this.store.db.prepare(`SELECT count(*) AS n FROM ${kind==='delegate'?'delegations':'mailbox'} WHERE run_id=? AND channel_id=? AND status!='cancelled'`)
      .get(dispatch.run_id,channel.id)?.n);
    const other=Number(this.store.db.prepare(`SELECT count(*) AS n FROM ${kind==='delegate'?'mailbox':'delegations'} WHERE run_id=? AND channel_id=? AND status!='cancelled'`)
      .get(dispatch.run_id,channel.id)?.n);
    if(used+other>=channel.maxCalls)return reject('已达到通道调用上限。');
    const id=randomUUID();
    if(kind==='message'){
      this.store.db.prepare("INSERT INTO mailbox(id,run_id,from_node,to_node,body,status,hop,channel_id,team_id,team_reserved) VALUES(?,?,?,?,?,'queued',?,?,?,?)")
        .run(id,dispatch.run_id,dispatch.node_key,channel.to,content,hop+1,channel.id,teamId,Number(!!teamId));
      return {message_id:id};
    }
    const depth=(this.assignment(dispatch.id)?.depth??0)+1;
    if(depth>3)return reject('委托深度上限为 3。');
    const inputs=args.inputs??{};
    const context=args.context===undefined?{}:args.context;
    if(kind==='ask'&&(!context||typeof context!=='object'||Array.isArray(context)||
      Buffer.byteLength(JSON.stringify(context))>contextBytes||
      Object.keys(args).some(key=>!['to','question','context','artifacts'].includes(key))))
      return reject('咨询上下文须为最多 16 KiB 的对象。');
    const requested=kind==='ask'?args.artifacts??[]:[];
    if(!Array.isArray(requested)||requested.length>4)return reject('咨询最多接收 4 个本次运行的产物引用。');
    const references=requested.map(value=>this.artifacts.reference(dispatch.run_id,value));
    if(references.some(ref=>!ref)||new Set(references.flatMap(ref=>ref?.kind==='git-commit'?[ref.sha]:[])).size>1)
      return reject('咨询只能接收本次运行登记的产物和一个 Git 版本。');
    if(!inputs||typeof inputs!=='object'||Array.isArray(inputs))return reject('inputs 必须为对象。');
    if(teamId&&Buffer.byteLength(JSON.stringify(inputs))>64*1024)return reject('inputs 对象上限为 64 KiB。');
    const links=this.store.db.prepare("SELECT from_node,to_node FROM delegations WHERE run_id=? AND status IN ('queued','running','interrupted')")
      .all(dispatch.run_id);
    const seen=new Set([channel.to]);
    for(const node of seen)for(const link of links)if(link.from_node===node)seen.add(String(link.to_node));
    if(seen.has(dispatch.node_key))return reject('检测到委托环。');
    if(this.fused(dispatch.run_id,channel.to))return reject('目标节点连续失败 3 次，委托已熔断。');
    if(!this.hasBudget(dispatch.run_id))return reject('已达到 Run 通信派发预算。');
    const target=dynamic||graph.nodes.find(node=>node.id===to);
    const payload=kind==='ask'?{question:content,context,artifacts:references,role:{name:target?.name,instructions:target?.prompt}}:{task:content,inputs};
    this.store.db.prepare("INSERT INTO delegations(id,run_id,parent_dispatch_id,from_node,to_node,task_json,status,channel_id,depth,team_id,team_reserved,mode) VALUES(?,?,?,?,?,?,'queued',?,?,?,?,?)")
      .run(id,dispatch.run_id,dispatch.id,dispatch.node_key,channel.to,JSON.stringify(payload),channel.id,depth,teamId,Number(!!teamId),kind);
    this.log(dispatch,kind==='ask'?'发起咨询':'创建委托',channel.to+' · '+id);
    return kind==='ask'?{askId:id,message:'请结束回合以等待答复。'+consultationNotice}:{delegation_id:id};
  }

  hasBudget(runId:string) {
    const count=this.store.db.prepare("SELECT (SELECT count(*) FROM delegations WHERE run_id=? AND status!='cancelled') + "+
      "(SELECT count(*) FROM dispatches WHERE run_id=? AND (turn_kind='pool_item' OR turn_kind IN ('message','discussion') AND status NOT IN ('cancelled','interrupted','retrying','retried'))) AS n").get(runId,runId);
    return Number(count?.n)<100;
  }

  fused(runId:string,nodeId:string) {
    const recent=this.store.db.prepare("SELECT status FROM delegations WHERE run_id=? AND to_node=? AND status IN ('done','failed') AND completed_at IS NOT NULL ORDER BY completed_at DESC,rowid DESC LIMIT 3")
      .all(runId,nodeId);
    return recent.length===3&&recent.every(row=>row.status==='failed');
  }

  rejectQueued(runId:string,assignment:Delegation,reason:string) {
    this.store.db.prepare("UPDATE delegations SET status='failed',team_reserved=0,result_json=? WHERE id=? AND status='queued'")
      .run(JSON.stringify({error:reason}),assignment.id);
    this.store.log(runId,[{title:assignment.mode==='ask'?'咨询拒绝':'委托拒绝',nodeId:assignment.to_node,output:reason}]);
  }

  assignment(dispatchId:string) {
    return this.store.db.prepare('SELECT * FROM delegations WHERE child_dispatch_id=?').get(dispatchId) as Delegation|undefined;
  }

  pending(dispatchId:string) {
    return Boolean(this.store.db.prepare("SELECT 1 FROM delegations WHERE parent_dispatch_id=? AND status IN ('queued','running','interrupted') LIMIT 1").get(dispatchId));
  }

  pendingAsk(dispatchId:string) {
    return Boolean(this.store.db.prepare("SELECT 1 FROM delegations WHERE parent_dispatch_id=? AND mode='ask' AND status IN ('queued','running','interrupted') LIMIT 1").get(dispatchId));
  }

  results(dispatchId:string,mode:'delegate'|'ask'='delegate') {
    return (this.store.db.prepare("SELECT * FROM delegations WHERE parent_dispatch_id=? AND mode=? AND status IN ('done','failed') AND delivered=0 ORDER BY rowid")
      .all(dispatchId,mode) as Delegation[]).map(row=>({id:row.id,from:row.to_node,status:row.status,result:JSON.parse(row.result_json??'null') as Json}));
  }

  consumeAsks(dispatchId:string) {
    this.store.db.prepare("UPDATE delegations SET delivered=1 WHERE parent_dispatch_id=? AND mode='ask' AND status IN ('done','failed')")
      .run(dispatchId);
  }

  answer(dispatch:DispatchRow,input:Arguments):Record<string,string> {
    const {askId,answer}=input;
    return this.store.transaction(():Record<string,string>=>{
      const assignment=this.assignment(dispatch.id);
      if(assignment?.mode!=='ask'||assignment.status!=='running'||assignment.id!==askId||
        dispatch.turn_kind!=='delegate'||this.store.dispatch(dispatch.id)?.status!=='running'||
        this.store.run(dispatch.run_id).status!=='running')
        return {error:'咨询 ID 与当前有效派发不匹配。'};
      if(typeof answer!=='string'||!answer.trim()||answer.length>answerLimit||Object.keys(input).length!==2)
        return {error:'请提供 1–'+answerLimit+' 字的回答。'};
      if(this.store.db.prepare('SELECT 1 FROM submissions WHERE dispatch_id=? AND valid=1').get(dispatch.id))
        return {error:'本回合已提交回答。'};
      this.store.db.prepare('INSERT INTO submissions(id,dispatch_id,payload_json,valid) VALUES (?,?,?,1)')
        .run(randomUUID(),dispatch.id,JSON.stringify({answer}));
      return {message:'回答已提交，请结束本回合。'};
    });
  }

  finish(dispatch:DispatchRow,result:{output:Data;contextSummary?:string}|{error:string}) {
    const status='error' in result?'failed':'done';
    const ask=this.assignment(dispatch.id)?.mode==='ask';
    const output=ask?'error' in result?{error:result.error.slice(0,2000)}:{answer:result.output.answer}:result;
    const saved=this.store.db.prepare("UPDATE delegations SET status=?,result_json=?,completed_at=?,team_reserved=0 WHERE child_dispatch_id=? AND status='running'")
      .run(status,JSON.stringify(output),this.store.timestamp(),dispatch.id);
    if(saved.changes)this.log(dispatch,(ask?'咨询':'委托')+(status==='done'?'完成':'失败'),JSON.stringify(output).slice(0,16000));
  }

  inbox(runId:string,nodeId:string) {
    return this.store.db.prepare("SELECT id,from_node,to_node,body,hop,team_id FROM mailbox WHERE run_id=? AND to_node=? AND status='queued' ORDER BY rowid")
      .all(runId,nodeId) as Mail[];
  }
}
