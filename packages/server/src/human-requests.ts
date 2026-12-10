import { createHash, randomUUID } from 'node:crypto';
import { commit, prepare } from '@weave/core';
import type { ApprovalNode, Graph, RunState, Token, Transition } from '@weave/core';
import type { Artifact, Artifacts } from './artifacts.js';
import { redactObservability } from './cli-environment.js';
import { HttpError } from './store.js';
import type { RunRow, Store } from './store.js';

type Decision = {decision:'approve'|'reject';comment:string};
type Request = {
  id:string; run_id:string; workflow_version_id:string; token_uid:string; node_key:string; sequence:number;
  dispatch_id:string|null; kind:'approval'; status:'open'|'resolved'|'cancelled'; revision:number;
  prompt_json:string; token_digest:string; candidate_artifact_id:string|null; candidate_sha:string|null;
  answer_json:string|null; actor:string|null; created_at:string; decided_at:string|null; consumed_at:string|null;
  output_revision:number|null;
};
type Snapshot = {title:string; instructions:string; summary:string; round:number; taskId:string};
const digest = (token:Token)=>createHash('sha256').update(JSON.stringify(token)).digest('hex');
const fullSha = (sha:string)=>/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha);

function visible(row:Request) {
  return {
    id:row.id,runId:row.run_id,versionId:row.workflow_version_id,nodeId:row.node_key,
    tokenId:row.token_uid,sequence:row.sequence,kind:row.kind,status:row.status,revision:row.revision,
    snapshot:JSON.parse(row.prompt_json) as Snapshot,
    candidate:row.candidate_artifact_id&&row.candidate_sha?{id:row.candidate_artifact_id,sha:row.candidate_sha}:null,
    answer:row.answer_json?JSON.parse(row.answer_json) as Decision:null,
    actor:row.actor,createdAt:row.created_at,decidedAt:row.decided_at,outputRevision:row.output_revision,
  };
}

export class HumanRequests {
  constructor(private readonly store:Store,private readonly artifacts:Artifacts) {}

  view(runId:string) {
    const open=this.store.db.prepare("SELECT * FROM human_requests WHERE run_id=? AND status='open' ORDER BY rowid DESC").all(runId);
    const history=this.store.db.prepare("SELECT * FROM human_requests WHERE run_id=? AND status<>'open' ORDER BY rowid DESC LIMIT 100").all(runId);
    return ([...open,...history] as Request[]).map(visible);
  }

  openTokenIds(runId:string) {
    return this.store.db.prepare("SELECT token_uid FROM human_requests WHERE run_id=? AND status='open'")
      .all(runId).map(row=>String(row.token_uid));
  }

  private request(runId:string,id:string) {
    const row=this.store.db.prepare('SELECT * FROM human_requests WHERE run_id=? AND id=?').get(runId,id) as Request|undefined;
    if(!row)throw new HttpError(404,'找不到此运行的人工审批。');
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

  decide(runId:string,id:string,input:Record<string,unknown>,graphFor:(row:RunRow)=>Graph,
    apply:(graph:Graph,transition:Transition)=>void) {
    const {expectedRevision,decision,comment=''}=input;
    if(typeof expectedRevision!=='number'||!Number.isSafeInteger(expectedRevision)||expectedRevision<0||
      decision!=='approve'&&decision!=='reject'||typeof comment!=='string'||comment.length>3000||
      Object.keys(input).some(key=>!['expectedRevision','decision','comment'].includes(key)))
      throw new HttpError(400,'请提供有效的审批版本、决定和不超过 3000 字的意见。');
    const answer=JSON.stringify({decision,comment} satisfies Decision);
    return this.store.transaction(()=>{
      const request=this.request(runId,id);
      if(request.status==='resolved'&&request.revision===expectedRevision+1&&request.answer_json===answer)return visible(request);
      const row=this.store.run(runId),state=this.store.state(row);
      const token=state.queue.find(item=>item.uid===request.token_uid&&item.id===request.node_key);
      if(row.status!=='running'||request.status!=='open'||request.revision!==expectedRevision||
        row.workflow_version_id!==request.workflow_version_id||!token||!state.running.includes(token.uid)||digest(token)!==request.token_digest)
        throw new HttpError(409,'此审批已经处理、暂停或失效，请刷新运行。');
      if(request.candidate_artifact_id&&!this.artifacts.reference(runId,{
        id:request.candidate_artifact_id,sha:request.candidate_sha,kind:'git-commit',
      }))throw new HttpError(409,'审批候选产物已失效。');
      const graph=graphFor(row);
      const transition=commit(graph,state,token.uid,{approved:decision==='approve',comment});
      if(!transition.applied)throw new HttpError(409,'审批令牌已失效。');
      const at=this.store.timestamp();
      const result=this.store.db.prepare(`UPDATE human_requests SET status='resolved',revision=revision+1,answer_json=?,
        actor='local-operator',decided_at=?,consumed_at=?,output_revision=? WHERE id=? AND status='open' AND revision=?`)
        .run(answer,at,at,transition.state.revision,id,expectedRevision);
      if(!result.changes)throw new HttpError(409,'审批已被处理。');
      apply(graph,transition);
      this.store.log(runId,[{title:decision==='approve'?'人工批准':'人工驳回',nodeId:token.id,round:token.round,
        output:JSON.stringify({requestId:id,actor:'local-operator',decidedAt:at,versionId:row.workflow_version_id,
          tokenId:token.uid,revision:transition.state.revision,artifactId:request.candidate_artifact_id,sha:request.candidate_sha,comment})}]);
      return visible(this.request(runId,id));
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
