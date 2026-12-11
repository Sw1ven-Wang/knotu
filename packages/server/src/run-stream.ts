import { randomUUID } from 'node:crypto';
import type { RawData, WebSocket } from 'ws';
import type { KnotuEvent } from '@knotu/core';
import { eventSummary } from './event-log.js';
import type { Store } from './store.js';
import type { RunView, RunSummaryDelta } from './engine/run-view.js';

type Selection={generation:number;workflowId:string;runId?:string;dispatches:Set<string>;planning:boolean;sessions:boolean};
type Peer={socket:WebSocket;legacy:boolean;authorize:()=>void;selection?:Selection};
const queueLimit=512*1024;
function send(peer:Peer,bytes:string){
  if(peer.socket.readyState!==1)return;
  if(peer.legacy?peer.socket.bufferedAmount>8*1024*1024:peer.socket.bufferedAmount+Buffer.byteLength(bytes)>queueLimit){peer.socket.terminate();return;}
  peer.socket.send(bytes);
}

export class RunStream {
  readonly epoch=randomUUID();
  private revision=0;
  private readonly peers=new Set<Peer>();
  constructor(private readonly store:Store,private readonly view:()=>RunView){}
  attach(socket:WebSocket,legacy:boolean,authorize:()=>void){
    const peer:Peer={socket,legacy,authorize};
    this.peers.add(peer);
    socket.once('close',()=>this.peers.delete(peer));
    if(!legacy)socket.on('message',data=>this.subscribe(peer,data));
  }
  private subscribe(peer:Peer,data:RawData){
    try{
      peer.authorize();
      const input=JSON.parse(data.toString());
      if(input.type!=='subscribe'||!Number.isSafeInteger(input.generation)||input.generation<=0||
        peer.selection&&input.generation<=peer.selection.generation||
        typeof input.workflowId!=='string'||!Array.isArray(input.dispatchIds)||input.dispatchIds.length>8||
        input.dispatchIds.some((id:unknown)=>typeof id!=='string')||
        typeof input.planning!=='boolean'||typeof input.sessions!=='boolean')throw Error();
      const {workflowId,runId,generation,dispatchIds,planning,sessions}=input;
      if(!this.store.db.prepare('SELECT 1 FROM workflows WHERE id=?').get(workflowId)||
        runId!==undefined&&(typeof runId!=='string'||!this.store.db.prepare('SELECT 1 FROM runs WHERE id=? AND workflow_id=?').get(runId,workflowId)))
        throw Error();
      const member=this.store.db.prepare('SELECT 1 FROM dispatches d JOIN runs r ON r.id=d.run_id WHERE d.id=? AND r.workflow_id=?');
      if(dispatchIds.some((id:string)=>!member.get(id,workflowId)))throw Error();
      peer.selection={workflowId,runId,generation,dispatches:new Set(dispatchIds),planning,sessions};
      send(peer,JSON.stringify({type:'subscribed',generation,epoch:this.epoch}));
    }catch{peer.socket.close(1008,'Invalid run subscription');}
  }
  snapshot(workflowId:string){
    const runs=this.store.listRuns(workflowId);
    const workflows=this.store.db.prepare(`SELECT w.id,EXISTS(SELECT 1 FROM runs r WHERE r.workflow_id=w.id) AS hasRuns,
      (SELECT status FROM runs r WHERE r.workflow_id=w.id AND status IN ('running','paused')
        ORDER BY status='running' DESC,rowid DESC LIMIT 1) AS activeRunStatus,
      (SELECT count(*) FROM human_requests h JOIN runs r ON r.id=h.run_id
        WHERE r.workflow_id=w.id AND r.status<>'done' AND h.status='open' AND h.kind='approval') AS waitingApprovals,
      (SELECT count(*) FROM human_requests h JOIN runs r ON r.id=h.run_id
        WHERE r.workflow_id=w.id AND r.status<>'done' AND h.status='open' AND h.kind='question') AS waitingAnswers
      FROM workflows w`).all();
    return {epoch:this.epoch,revision:this.revision,workflows:workflows.map(row=>({...row,hasRuns:Boolean(row.hasRuns)})),runs};
  }
  changed(id:string){
    const revision=++this.revision;
    const active=[...this.peers].filter(peer=>(peer.legacy||peer.selection)&&this.active(peer));
    if(!active.length)return;
    const summary=this.view().summary(id);
    if(!summary)return;
    const waiting=this.store.workflowHumanWaiting(summary.workflowId);
    const workflow={id:summary.workflowId,activeRunStatus:this.store.workflowActiveRunStatus(summary.workflowId),
      waitingAnswers:Number(waiting?.waitingAnswers??0),waitingApprovals:Number(waiting?.waitingApprovals??0)};
    let legacy:string|undefined;
    const delta:RunSummaryDelta={type:'runSummary',epoch:this.epoch,revision,run:summary,workflow};
    for(const peer of active){
      if(peer.legacy){
        legacy??=JSON.stringify({type:'run',run:this.view().view(id),workflowActiveRunStatus:workflow.activeRunStatus,
          workflowHumanWaiting:{waitingAnswers:workflow.waitingAnswers,waitingApprovals:workflow.waitingApprovals}});
        send(peer,legacy);
      }else{
        const selection=peer.selection!;
        send(peer,JSON.stringify({...delta,generation:selection.generation,
          run:selection.workflowId===summary.workflowId?summary:undefined}));
        if(selection.runId===id)send(peer,JSON.stringify({type:'runInvalidated',epoch:this.epoch,revision,
          generation:selection.generation,runId:id,workflowId:summary.workflowId}));
      }
    }
  }
  publish(event:Record<string,unknown>){
    let bytes:string|undefined,progress:string|null|undefined;
    for(const peer of this.peers){
      if(!this.active(peer))continue;
      const selection=peer.selection;
      if(!peer.legacy&&(!selection||!this.includes(selection,event))){
        if(selection&&event.type==='output'&&selection.runId===event.runId&&selection.workflowId===event.workflowId){
          if(progress===undefined){
            const summary=eventSummary(event.event as KnotuEvent);
            progress=summary?JSON.stringify({type:'runProgress',runId:event.runId,nodeId:event.nodeId,seq:event.seq,
              dispatchId:event.dispatchId,summary}):null;
          }
          if(progress)send(peer,progress);
        }
        continue;
      }
      bytes??=JSON.stringify(event);
      send(peer,bytes);
    }
  }
  private active(peer:Peer){
    if(peer.socket.readyState!==1)return false;
    try{peer.authorize();return true;}catch{peer.socket.close(1008,'Invalid session');return false;}
  }
  private includes(selection:Selection,event:Record<string,unknown>){
    if(event.type==='error')return Boolean(selection.runId&&selection.runId===event.runId);
    if(event.workflowId!==selection.workflowId)return false;
    if(event.type==='planning')return selection.planning;
    if(event.type==='output')return selection.dispatches.has(String(event.dispatchId))||
      Boolean(event.planningTurnId&&selection.planning);
    if(event.type==='dispatch')return selection.sessions;
    return false;
  }
}
