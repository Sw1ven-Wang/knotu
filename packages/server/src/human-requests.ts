import { createHash, randomUUID } from 'node:crypto';
import { commit, prepare } from '@knotu/core';
import type { AgentNode, ApprovalNode, Graph, RunState, Token, Transition } from '@knotu/core';
import type { Artifact, Artifacts } from './artifacts.js';
import { redactObservability } from './cli-environment.js';
import { HttpError } from './store.js';
import type { DispatchRow, RunRow, Store } from './store.js';

type Decision = {decision:'approve'|'reject';comment:string};
type Answer = {answer:string};
type Question = {title:string;question:string;options:string[];round:number;taskId:string};
export const maxQuestions=3;

export function canAskUser(node:AgentNode,dispatch:DispatchRow) {
  return node.allowAskUser===true&&(node.permission==='read-only'||node.permission==='workspace-write'&&node.workspace==='worktree')&&!node.team&&!node.reviewTests&&
    dispatch.turn_kind==='workflow'&&!dispatch.team_id&&Boolean(dispatch.session_id);
}

export const askUserTool={
  name:'knotu_ask_user',
  description:'向用户提一个必要的问题。成功后结束本回合，答案会随同一会话续接。',
  inputSchema:{type:'object' as const,properties:{
    question:{type:'string',minLength:1,maxLength:2000},
    options:{type:'array',maxItems:5,uniqueItems:true,items:{type:'string',minLength:1,maxLength:200}},
  },required:['question']},
};
type Request = {
  id:string; run_id:string; workflow_version_id:string; token_uid:string; node_key:string; sequence:number;
  dispatch_id:string|null; kind:'approval'|'question'; status:'open'|'resolved'|'cancelled'; revision:number;
  prompt_json:string; token_digest:string; candidate_artifact_id:string|null; candidate_sha:string|null;
  answer_json:string|null; actor:string|null; created_at:string; decided_at:string|null; consumed_at:string|null;
  output_revision:number|null; handed_off_at:string|null;
};
type Snapshot = {title:string; instructions:string; summary:string; round:number; taskId:string};
const digest = (token:Token)=>createHash('sha256').update(JSON.stringify(token)).digest('hex');
const fullSha = (sha:string)=>/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha);

function visible(row:Request,secrets:string[]) {
  const common={
    id:row.id,runId:row.run_id,versionId:row.workflow_version_id,nodeId:row.node_key,
    tokenId:row.token_uid,sequence:row.sequence,dispatchId:row.dispatch_id,status:row.status,revision:row.revision,
    candidate:row.candidate_artifact_id&&row.candidate_sha?{id:row.candidate_artifact_id,sha:row.candidate_sha}:null,
    actor:row.actor,createdAt:row.created_at,decidedAt:row.decided_at,outputRevision:row.output_revision,
  };
  return row.kind==='approval'
    ? {...common,kind:row.kind,snapshot:JSON.parse(row.prompt_json) as Snapshot,
      answer:row.answer_json?redactObservability(JSON.parse(row.answer_json) as Decision,secrets):null}
    : {...common,kind:row.kind,handedOff:Boolean(row.handed_off_at),snapshot:JSON.parse(row.prompt_json) as Question,
      answer:row.answer_json?redactObservability(JSON.parse(row.answer_json) as Answer,secrets):null};
}

export class HumanRequests {
  constructor(private readonly store:Store,private readonly artifacts:Artifacts) {}

  view(runId:string) {
    const open=this.store.db.prepare("SELECT * FROM human_requests WHERE run_id=? AND status='open' ORDER BY rowid DESC").all(runId);
    const history=this.store.db.prepare("SELECT * FROM human_requests WHERE run_id=? AND status<>'open' ORDER BY rowid DESC LIMIT 100").all(runId);
    return ([...open,...history] as Request[]).map(row=>visible(row,this.store.observationSecrets()));
  }

  openTokenIds(runId:string) {
    return this.store.db.prepare("SELECT token_uid FROM human_requests WHERE run_id=? AND status='open'")
      .all(runId).map(row=>String(row.token_uid));
  }

  private request(runId:string,id:string) {
    const row=this.store.db.prepare('SELECT * FROM human_requests WHERE run_id=? AND id=?').get(runId,id) as Request|undefined;
    if(!row)throw new HttpError(404,'找不到此运行的人工请求。');
    return row;
  }

  openApproval(row:RunRow,graph:Graph,state:RunState,token:Token,node:ApprovalNode) {
    const step=prepare(graph,state,token);
    if(step.kind!=='control'||step.node.type!=='approval')throw Error('令牌不是人工审批。');
    const bound=graph.nodes.some(end=>end.type==='end'&&end.requiredHumanApproval===node.id);
    const fields=node.inputs?.filter(input=>input.type==='artifact')??[];
    const candidates=fields.map(field=>this.artifacts.reference(row.id,step.data[field.name]))
      .filter(ref=>ref?.kind==='git-commit'&&fullSha(ref.sha));
    if(candidates.length>1||bound&&(fields.length!==1||candidates.length!==1))
      throw new HttpError(422,'发布审批需要绑定同一运行中唯一登记的 Git 候选产物。');
    const candidate=candidates[0];
    const summary=redactObservability(JSON.stringify({
      inputs:step.data,incoming:token.message.fields,contextSummary:token.contextSummary,
    },null,2),this.store.observationSecrets()).slice(0,16000);
    const snapshot:Snapshot=redactObservability({
      title:node.name,instructions:(node.prompt??'').slice(0,3000),summary,round:token.round,taskId:token.taskId,
    },this.store.observationSecrets());
    const sequence=Number(this.store.db.prepare('SELECT coalesce(max(sequence),0) n FROM human_requests WHERE run_id=? AND token_uid=?')
      .get(row.id,token.uid)?.n)+1;
    this.store.db.prepare(`INSERT INTO human_requests(
      id,run_id,workflow_version_id,token_uid,node_key,sequence,kind,status,prompt_json,token_digest,candidate_artifact_id,candidate_sha,created_at
    ) VALUES (?,?,?,?,?,?,'approval','open',?,?,?,?,?)`).run(
      randomUUID(),row.id,row.workflow_version_id,token.uid,node.id,sequence,JSON.stringify(snapshot),
      digest(token),candidate?.id??null,candidate?.sha??null,this.store.timestamp());
    this.store.log(row.id,[{title:'等待人工审批',nodeId:node.id,round:token.round,output:candidate?.sha??node.name}]);
  }

  pendingQuestion(dispatchId:string) {
    return this.store.db.prepare(`SELECT * FROM human_requests WHERE dispatch_id=? AND kind='question'
      AND status IN ('open','resolved') AND consumed_at IS NULL ORDER BY sequence DESC LIMIT 1`).get(dispatchId) as Request|undefined;
  }

  resumeData(dispatchId:string) {
    const question=this.pendingQuestion(dispatchId);
    if(question?.status!=='resolved'||!question.handed_off_at)return;
    return {requestId:question.id,question:(JSON.parse(question.prompt_json) as Question).question,
      answer:redactObservability((JSON.parse(question.answer_json!) as Answer).answer,this.store.observationSecrets())};
  }

  handOff(dispatch:DispatchRow) {
    const current=this.store.dispatch(dispatch.id), question=this.pendingQuestion(dispatch.id);
    if(!question||!current||current.status!=='running'||current.process_clean!==1||current.cleanup_error)return false;
    this.store.transaction(()=>{
      this.store.db.prepare('UPDATE human_requests SET handed_off_at=? WHERE id=?').run(this.store.timestamp(),question.id);
      this.store.db.prepare("UPDATE dispatches SET status='waiting',wait_reason='human' WHERE id=?").run(dispatch.id);
    });
    return true;
  }

  retryQuestion(dispatchId:string) {
    const request=this.pendingQuestion(dispatchId);
    if(!request)return false;
    this.store.db.prepare('UPDATE human_requests SET handed_off_at=coalesce(handed_off_at,?) WHERE id=?')
      .run(this.store.timestamp(),request.id);
    this.store.db.prepare("UPDATE dispatches SET status='waiting',wait_reason='human',ended_at=NULL WHERE id=?").run(dispatchId);
    return true;
  }

  consumeAnswer(dispatchId:string) {
    this.store.db.prepare(`UPDATE human_requests SET consumed_at=? WHERE dispatch_id=? AND kind='question'
      AND status='resolved' AND handed_off_at IS NOT NULL AND consumed_at IS NULL`).run(this.store.timestamp(),dispatchId);
  }

  openQuestion(dispatch:DispatchRow,node:AgentNode,input:Record<string,unknown>):Record<string,string> {
    const {question,options=[]}=input;
    if(!canAskUser(node,dispatch))return {error:'当前回合不允许向人提问。'};
    if(typeof question!=='string'||!question.trim()||question.length>2000||!Array.isArray(options)||options.length>5||
      options.some(option=>typeof option!=='string'||!option.trim()||option.length>200)||
      new Set(options).size!==options.length||Object.keys(input).some(key=>key!=='question'&&key!=='options'))
      return {error:'请提供 1–2000 字的问题，以及最多五个互不重复的非空选项（每项最多 200 字）。'};
    return this.store.transaction(():Record<string,string>=>{
      const current=this.store.dispatch(dispatch.id), row=this.store.run(dispatch.run_id), state=this.store.state(row);
      const token=state.queue.find(token=>token.uid===dispatch.token_id&&token.id===dispatch.node_key);
      if(!current||current.status!=='running'||row.status!=='running'||!token||!state.running.includes(token.uid))
        return {error:'派发已结束或暂停。'};
      const previous=this.pendingQuestion(dispatch.id);
      if(previous&&(!previous.handed_off_at||previous.status!=='resolved'))return {error:'本回合已提问，请结束回合。'};
      if(this.store.db.prepare('SELECT 1 FROM submissions WHERE dispatch_id=? AND valid=1').get(dispatch.id)||
        this.store.db.prepare("SELECT 1 FROM delegations WHERE parent_dispatch_id=? AND status IN ('queued','running','interrupted')").get(dispatch.id))
        return {error:'请先结束已提交或等待委托的回合。'};
      const sequence=Number(this.store.db.prepare('SELECT coalesce(max(sequence),0) n FROM human_requests WHERE run_id=? AND token_uid=?')
        .get(row.id,token.uid)?.n)+1;
      if(sequence>maxQuestions)return {error:'本次激活已达 '+maxQuestions+' 个问题的上限。请按已有信息完成。'};
      const snapshot:Question={title:node.name,question,options,taskId:token.taskId,round:token.round};
      this.consumeAnswer(dispatch.id);
      const id=randomUUID();
      this.store.db.prepare(`INSERT INTO human_requests(id,run_id,workflow_version_id,token_uid,node_key,sequence,
        dispatch_id,kind,status,prompt_json,token_digest,created_at) VALUES (?,?,?,?,?,?,?,'question','open',?,?,?)`)
        .run(id,row.id,row.workflow_version_id,token.uid,token.id,sequence,dispatch.id,JSON.stringify(snapshot),digest(token),this.store.timestamp());
      this.store.log(row.id,[{title:'向用户提问',nodeId:node.id,round:token.round,output:question}]);
      return {requestId:id,message:'请结束本回合，答案将随会话续接提供。'};
    });
  }

  decide(runId:string,id:string,input:Record<string,unknown>,graphFor:(row:RunRow)=>Graph,
    apply:(graph:Graph,transition:Transition)=>void,resume:(row:RunRow)=>void) {
    return this.store.transaction(()=>{
      const request=this.request(runId,id);
      const {expectedRevision,decision,comment='',answer:text,resume:resumeRun}=input;
      const approval=request.kind==='approval';
      const keys=approval?['expectedRevision','decision','comment','resume']:['expectedRevision','answer','resume'];
      if(typeof expectedRevision!=='number'||!Number.isSafeInteger(expectedRevision)||expectedRevision<0||
        resumeRun!==undefined&&typeof resumeRun!=='boolean'||Object.keys(input).some(key=>!keys.includes(key)))
        throw new HttpError(400,'请提供有效的请求版本和答复。');
      const secrets=this.store.observationSecrets();
      let answer:string,cleanComment='';
      if(approval){
        if(decision!=='approve'&&decision!=='reject'||typeof comment!=='string'||comment.length>3000)
          throw new HttpError(400,'请提供有效的审批决定和不超过 3000 字的意见。');
        cleanComment=redactObservability(comment,secrets);
        answer=JSON.stringify({decision,comment:cleanComment} satisfies Decision);
      }else{
        if(typeof text!=='string'||!text.trim()||text.length>3000)
          throw new HttpError(400,'请输入 1–3000 字的回答。');
        answer=JSON.stringify({answer:redactObservability(text,secrets)} satisfies Answer);
      }
      if(request.status==='resolved'&&request.revision===expectedRevision+1&&request.answer_json===answer)return visible(request,secrets);
      if(request.status!=='open'||request.revision!==expectedRevision)
        throw new HttpError(409,'此请求已经处理、暂停或失效，请刷新运行。');
      let row=this.store.run(runId);
      if(resumeRun){
        resume(row);
        row=this.store.run(runId);
      }
      const state=this.store.state(row);
      const token=state.queue.find(item=>item.uid===request.token_uid&&item.id===request.node_key);
      const dispatch=request.dispatch_id&&this.store.dispatch(request.dispatch_id);
      const cleanHandoff=Boolean(request.handed_off_at&&dispatch&&dispatch.status==='waiting'&&
        dispatch.wait_reason==='human'&&dispatch.process_clean===1&&!dispatch.cleanup_error);
      const pausedAnswer=!approval&&row.status==='paused'&&cleanHandoff;
      if(row.status!=='running'&&!pausedAnswer||
        row.workflow_version_id!==request.workflow_version_id||!token||!state.running.includes(token.uid)||digest(token)!==request.token_digest||
        !approval&&(!dispatch||resumeRun&&!cleanHandoff||!(dispatch.status==='running'&&!request.handed_off_at||
          cleanHandoff)))
        throw new HttpError(409,'此请求已经处理、暂停或失效，请刷新运行。');
      if(!approval){
        const updated=this.store.db.prepare(`UPDATE human_requests SET status='resolved',revision=revision+1,
          answer_json=?,actor='local-operator',decided_at=? WHERE id=? AND status='open' AND revision=?`)
          .run(answer,this.store.timestamp(),id,expectedRevision);
        if(!updated.changes)throw new HttpError(409,'此问题已经回答。');
        this.store.log(runId,[{title:'用户已回答',nodeId:token.id,round:token.round,output:String(text)}]);
        return visible(this.request(runId,id),secrets);
      }
      if(request.candidate_artifact_id&&!this.artifacts.reference(runId,{
        id:request.candidate_artifact_id,sha:request.candidate_sha,kind:'git-commit',
      }))throw new HttpError(409,'审批候选产物已失效。');
      const graph=graphFor(row);
      const transition=commit(graph,state,token.uid,{approved:decision==='approve',comment:cleanComment});
      if(!transition.applied)throw new HttpError(409,'审批令牌已失效。');
      const at=this.store.timestamp();
      const result=this.store.db.prepare(`UPDATE human_requests SET status='resolved',revision=revision+1,answer_json=?,
        actor='local-operator',decided_at=?,consumed_at=?,output_revision=? WHERE id=? AND status='open' AND revision=?`)
        .run(answer,at,at,transition.state.revision,id,expectedRevision);
      if(!result.changes)throw new HttpError(409,'审批已被处理。');
      apply(graph,transition);
      this.store.log(runId,[{title:decision==='approve'?'人工批准':'人工驳回',nodeId:token.id,round:token.round,
        output:JSON.stringify({requestId:id,actor:'local-operator',decidedAt:at,versionId:row.workflow_version_id,
          tokenId:token.uid,revision:transition.state.revision,artifactId:request.candidate_artifact_id,sha:request.candidate_sha,comment:cleanComment})}]);
      return visible(this.request(runId,id),secrets);
    });
  }

  async diff(runId:string,id:string) {
    const request=this.request(runId,id), row=this.store.run(runId);
    const sha=request.candidate_sha;
    if(!sha||!fullSha(sha)||request.workflow_version_id!==row.workflow_version_id||
      !this.artifacts.reference(runId,{id:request.candidate_artifact_id,sha,kind:'git-commit'}))
      throw new HttpError(404,'此审批没有可查看的 Git 候选产物。');
    return {sha,base:row.base_sha,diff:await this.artifacts.diff(row,sha)};
  }

  assertPublication(row:RunRow,token:Token,nodeId:string,artifact:Artifact) {
    const revision=token.version[nodeId+'.approved'];
    const approval=revision!==undefined&&token.state[nodeId+'.approved']===true&&fullSha(artifact.sha)&&
      this.store.db.prepare(`SELECT 1 FROM human_requests WHERE run_id=? AND workflow_version_id=? AND node_key=?
        AND kind='approval' AND output_revision=? AND status='resolved' AND consumed_at IS NOT NULL AND actor='local-operator'
        AND candidate_artifact_id=? AND candidate_sha=? AND json_extract(answer_json,'$.decision')='approve'`)
        .get(row.id,row.workflow_version_id,nodeId,revision,artifact.id,artifact.sha);
    if(!approval)throw new HttpError(409,'拒绝发布 '+artifact.sha+'：当前交付路径没有批准这一候选产物的人工审批。');
  }
}
