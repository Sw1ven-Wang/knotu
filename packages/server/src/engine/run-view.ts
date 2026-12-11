import { eventSummary } from '../event-log.js';
import { classifyFailure, manualReplayNotice, manualReplayRequired } from '../turn-failure.js';
import { summarize } from '@knotu/core';
import type { DiscussionState } from '../discussions.js';
import type { KnotuEvent } from '@knotu/core';
import type { DispatchRow, RunRow } from '../store.js';
import type { EngineRuntime } from './runtime.js';

export type RunSummary={id:string;workflowId:string;status:string;started_at:string;waitingApprovals:number;waitingAnswers:number};
export type RunSummaryDelta={type:'runSummary';epoch:string;revision:number;run:RunSummary;
  workflow:{id:string;activeRunStatus:unknown;waitingApprovals?:unknown;waitingAnswers?:unknown}};

export class RunView {
  constructor(private readonly ctx: Pick<EngineRuntime,
    | 'artifactFlow' | 'artifacts' | 'lifecycle' | 'meetings' | 'quota' | 'recovery' | 'runGraph' | 'runner'
    | 'pool' | 'humanRequests' | 'staticIsolation' | 'store' | 'supervisors' | 'usage' | 'waitingShared'
  >) {}

  private runNodeProgress(row: RunRow, dispatches = this.ctx.store.dispatches(row.id), interactions = this.ctx.humanRequests.view(row.id), pools=this.ctx.pool.view(row.id)) {
    const consultationDispatches=new Set(this.ctx.store.db.prepare("SELECT child_dispatch_id FROM delegations WHERE run_id=? AND mode='ask'")
      .all(row.id).map(item=>item.child_dispatch_id));
    const latest = new Map<string,DispatchRow>();
    for (const dispatch of dispatches) if(dispatch.turn_kind!=='takeover'&&dispatch.turn_kind!=='pool_item'&&!consultationDispatches.has(dispatch.id))
      latest.set(dispatch.node_key,dispatch);
    const recorded=this.ctx.store.db.prepare('SELECT last_summary,last_summary_seq FROM dispatches WHERE id=?');
    const eventFor = this.ctx.store.db.prepare(`SELECT seq,payload_json FROM events WHERE dispatch_id=?
      AND kind IN ('message','tool_call','command','error') ORDER BY seq DESC LIMIT 1`);
    const graph=this.ctx.store.version(row.workflow_version_id);
    const workers=new Set(graph.nodes.flatMap(node=>node.type==='pool'?[node.worker]:[]));
    const templateOnly=(id:string)=>workers.has(id)&&!graph.edges.some(edge=>edge.from===id||edge.to===id)&&
      !graph.channels?.some(channel=>channel.from===id||channel.to===id);
    return graph.nodes.filter(node => (node.type==='agent'&&!templateOnly(node.id))||
      node.type==='discussion'||node.type==='approval'||node.type==='pool').map(node => {
      if(node.type==='pool'){
        const pool=pools.findLast(item=>item.nodeId===node.id);
        const finished=pool?.items.filter(item=>['done','failed','refused','cancelled'].includes(item.status)).length;
        return {id:node.id,name:node.name,status:pool?.status==='active'?row.status:pool?.status,
          summary:pool?finished+' / '+pool.items.length+' 项已处理':'',seq:0};
      }
      if(node.type==='approval'){
        const request=interactions.find(item=>item.kind==='approval'&&item.nodeId===node.id);
        return {id:node.id,name:node.name,status:request?.status==='open'?'waiting':request?.status==='resolved'?'done':request?.status,
          seq:0,summary:(request?.kind==='approval'?request.answer?.decision:undefined)==='approve'?'已批准':(request?.kind==='approval'?request.answer?.decision:undefined)==='reject'?'已驳回':''};
      }
      const dispatch = latest.get(node.id);
      const cached=dispatch&&recorded.get(dispatch.id);
      const event=dispatch&&cached?.last_summary_seq==null?eventFor.get(dispatch.id):undefined;
      const summary=cached?.last_summary??(event?eventSummary(JSON.parse(String(event.payload_json)) as KnotuEvent):'');
      return { id:node.id,name:node.name,status:dispatch?.status,
        isolationWarning:node.type==='agent'&&node.permission!=='full'?this.ctx.runner.isolationWarning(node.cli,node.permission,this.ctx.staticIsolation):undefined,dispatchId:dispatch?.id,seq:cached?.last_summary_seq??event?.seq??0,
        summary:summary??'' };
    });
  }

  latestPlanningRun(workflowId: string) {
    const latest = this.ctx.store.listRuns(workflowId)[0];
    if (!latest) return null;
    const row = this.ctx.store.run(String(latest.id)), state = this.ctx.store.state(row), released = this.ctx.artifacts.releaseView(row.id);
    return { runId:row.id,status:row.status,reason:row.reason?.slice(0,300),failedNode:state.failedNode,
      steps:state.count,reviewApproved:Boolean(released),artifactSha:released?.sha?.slice(0,12),
      nodes:this.runNodeProgress(row).slice(0,20).map(({id,name,status,summary})=>({id,name,status,summary})) };
  }

  summary(id:string){
    return this.ctx.store.db.prepare(`SELECT r.id,r.workflow_id AS workflowId,r.status,r.started_at,
      count(h.id) FILTER (WHERE h.kind='approval') AS waitingApprovals,
      count(h.id) FILTER (WHERE h.kind='question') AS waitingAnswers
      FROM runs r LEFT JOIN human_requests h ON h.run_id=r.id AND h.status='open' AND r.status<>'done'
      WHERE r.id=? GROUP BY r.id`).get(id) as RunSummary|undefined;
  }

  view(id: string) {
    const row = this.ctx.store.run(id), state = this.ctx.store.state(row);
    const dispatches = this.ctx.store.dispatches(id), cleanup = this.ctx.recovery.blockedProcesses(row.workflow_id);
    const turns=new Map(dispatches.map(dispatch=>[dispatch.id,dispatch]));
    const interactions=this.ctx.humanRequests.view(id).map(item=>{
      const dispatch=item.dispatchId?turns.get(item.dispatchId):undefined;
      return {...item,sessionId:dispatch?.session_id,answerable:item.kind==='question'?
        (row.status==='running'&&dispatch?.status==='running'&&!item.handedOff||
          row.status!=='done'&&item.handedOff&&dispatch?.status==='waiting'&&dispatch.wait_reason==='human'&&
          dispatch.process_clean===1&&!dispatch.cleanup_error):undefined};
    });
    const openRequests=interactions.filter(request=>request.status==='open');
    const graph=this.ctx.store.version(row.workflow_version_id);
    const pools=this.ctx.pool.view(id);
    const blockedSteps=new Map<string,'serial'|'merge'>();
    if(row.status==='running'&&openRequests.length){
      const reservations=new Set(state.running);
      const merges=new Set(graph.nodes.filter(node=>node.type==='join'&&node.mergeArtifacts).map(node=>node.id));
      for(const token of state.queue){
        if(reservations.has(token.uid))continue;
        if(graph.dispatch==='serial')blockedSteps.set(token.id,'serial');
        else if(merges.has(token.id))blockedSteps.set(token.id,'merge');
      }
    }
    const waitReasons=Object.fromEntries([
      ...blockedSteps,
      ...dispatches.filter(dispatch=>dispatch.status==='waiting').map(dispatch=>[dispatch.node_key,dispatch.wait_reason??'unknown']),
      ...openRequests.map(request=>[request.nodeId,request.kind==='approval'?'approval':'human']),
    ]);
    return { id, terminatedAt:row.terminated_at??null, reworkExhausted:this.reworkExhausted(row), reviewRejected:row.status==='done'&&Boolean(row.reason?.startsWith('返工已达到上限')), workflowId: row.workflow_id, versionId: row.workflow_version_id, versionNumber:this.ctx.store.versionNumber(row.workflow_id,row.workflow_version_id), status: row.status,
      ...(row.status==='paused'&&openRequests.length?{interactionResumeBlocked:this.ctx.lifecycle.interactionResumeBlock(row)}:{}),
      publicationPending:Boolean(this.ctx.artifactFlow.publicationIntent(id)),
      releaseReconciliation:this.ctx.artifactFlow.terminationReconciliation(id),
      autoResumeAt:row.status==='paused'?this.ctx.quota.view(id):null, manualReplay:row.status==='paused'&&Boolean(row.manual_replay), quotaPaused:row.status==='paused'&&!row.manual_replay&&classifyFailure(row.reason??'')==='quota_exhausted',
      projectConfigWarning:this.ctx.store.db.prepare(`SELECT CASE WHEN json_extract(payload_json,'$.title')='项目配置警告'
        THEN json_extract(payload_json,'$.output') END AS output FROM orchestration_log WHERE run_id=?
        AND json_extract(payload_json,'$.title') IN ('项目配置警告','用户重新信任项目配置') ORDER BY id DESC LIMIT 1`).get(id)?.output,
      nodeProgress:this.runNodeProgress(row,dispatches,interactions,pools),
      teams:this.ctx.supervisors.view(id),usage:this.ctx.usage.view({runId:id}),
      members:this.ctx.supervisors.members(id),
      meetings:this.ctx.meetings.view(id),
      revision: row.revision, cleanup, waitingSharedWorkspace: row.status==='running'&&this.ctx.waitingShared.has(id), reason: cleanup[0]?.reason ?? (row.status==='paused'&&row.manual_replay&&!manualReplayRequired(row.reason)?[row.reason,manualReplayNotice].filter(Boolean).join(' '):row.reason), failedNode: state.failedNode, count: state.count, goal: state.goal, material: state.material,
      release:this.ctx.artifacts.releaseView(id), conflict:this.ctx.artifactFlow.conflict(id), files:this.ctx.artifacts.listFiles(id),
      teamMerge:this.ctx.store.db.prepare(`SELECT json_extract(payload_json,'$.output') AS output FROM orchestration_log
        WHERE run_id=? AND kind='record' AND json_extract(payload_json,'$.title')='团队产物合并' ORDER BY id DESC LIMIT 1`).get(id)?.output,
      rejectedReview:this.ctx.store.db.prepare(`SELECT json_extract(payload_json,'$.output') AS output FROM orchestration_log
        WHERE run_id=? AND kind='record' AND json_extract(payload_json,'$.title')='审核驳回' ORDER BY id DESC LIMIT 1`).get(id)?.output,
      outputs: state.outputs, missing: summarize(graph,state).missing,
      active: [...dispatches.filter(dispatch => dispatch.status === 'running' && dispatch.turn_kind !== 'takeover'&&dispatch.turn_kind!=='pool_item').map(dispatch => dispatch.node_key),
        ...pools.filter(pool=>pool.items.some(item=>item.status==='running')).map(pool=>pool.nodeId)],
      waiting:Object.keys(waitReasons),interactions,waitReasons,
      consultations:this.ctx.store.db.prepare(`SELECT a.id,a.from_node,a.to_node,a.status,a.child_dispatch_id,d.session_id,
        json_extract(a.task_json,'$.question') AS question,a.result_json FROM delegations a
        LEFT JOIN dispatches d ON d.id=a.child_dispatch_id WHERE a.run_id=? AND a.mode='ask'
        ORDER BY a.rowid DESC LIMIT 100`).all(id).map(item=>({
          id:item.id,from:item.from_node,to:item.to_node,status:item.status,dispatchId:item.child_dispatch_id,
          sessionId:item.session_id,question:item.question,result:item.result_json?JSON.parse(String(item.result_json)):null,
        })),
      pools,
      discussions:this.ctx.store.db.prepare('SELECT id,node_key,status,transcript_json,summary FROM discussions WHERE run_id=? ORDER BY rowid').all(id)
        .map(item=>({id:item.id,nodeId:item.node_key,status:item.status,state:JSON.parse(String(item.transcript_json)) as DiscussionState})),
      interrupted: dispatches.filter(dispatch => dispatch.status === 'interrupted' && (dispatch.turn_kind === 'workflow'||dispatch.turn_kind==='pool_item'||dispatch.turn_kind==='discussion'&&!dispatch.team_id)), records: this.ctx.store.logs(id) };
  }

  reworkExhausted(row:RunRow){
    if(row.status!=='paused')return false;
    const state=this.ctx.store.state(row);
    if(!state.failedNode||!state.failure?.includes('次仍未通过'))return false;
    const loop=this.ctx.runGraph(row).nodes.find(node=>node.id===state.failedNode);
    return loop?.type==='loop'&&Boolean(loop.maxReworks)&&state.queue.some(token=>token.id===loop.id&&
      (token.loopCounts?.[loop.id]??0)>=loop.maxReworks!);
  }
}
