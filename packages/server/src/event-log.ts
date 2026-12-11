import type { WeaveEvent } from '@weave/core';
import { redactObservability } from './cli-environment.js';
import type { DispatchRow, Store } from './store.js';
import type { PromptSection } from './turn-prompt.js';

const eventLimit=256*1024, dispatchLimit=32*1024*1024, pageLimit=2*1024*1024;

export function eventSummary(event:WeaveEvent){
  const value=event.kind==='tool_call'?'调用 '+event.name:event.kind==='command'?'执行命令':
    event.kind==='message'||event.kind==='error'?event.text:undefined;
  return value?.replace(/\s+/g,' ').trim().slice(0,160);
}

function bounded(event:WeaveEvent):WeaveEvent {
  const serialized=JSON.stringify(event);
  if(Buffer.byteLength(serialized)<=eventLimit)return event;
  // Reserve enough room for escaping the retained text and for the event envelope.
  const tail='[单条事件过长，已截断开头]\n'+serialized.slice(-40_000);
  if(event.kind==='command')return {...event,command:event.command.slice(0,1000),output:tail};
  if(event.kind==='tool_result')return {...event,id:event.id.slice(0,1000),output:tail};
  if(event.kind==='tool_call')return {...event,name:event.name.slice(0,1000),id:event.id?.slice(0,1000),input:tail};
  if('text' in event)return {...event,text:'[单条事件过长，已截断开头]\n'+event.text.slice(-40_000)};
  return {kind:'truncated',text:tail};
}

/** Indexed, append-only SQLite events with atomic metadata and bounded cursor reads. */
export class EventLogStore {
  constructor(private readonly store:Store,private readonly secrets:()=>string[]){}
  append(dispatch:DispatchRow,seq:number,input:WeaveEvent){
    const event=bounded(redactObservability(input,this.secrets()));
    const payload=JSON.stringify(event),size=Buffer.byteLength(payload),summary=eventSummary(event);
    const db=this.store.db;
    this.store.transaction(()=>{
      db.prepare('INSERT INTO events(session_id,dispatch_id,seq,kind,payload_json,ts) VALUES(?,?,?,?,?,?)')
        .run(dispatch.session_id,dispatch.id,seq,event.kind,payload,this.store.timestamp());
      const row=db.prepare(`UPDATE dispatches SET event_bytes=event_bytes+?,
        last_summary=coalesce(?,last_summary),last_summary_seq=coalesce(?,last_summary_seq) WHERE id=? RETURNING event_bytes`)
        .get(size,summary??null,summary===undefined?null:seq,dispatch.id)!;
      if(Number(row.event_bytes)<=dispatchLimit)return;
      const oldest=db.prepare('SELECT seq,length(CAST(payload_json AS BLOB)) AS bytes FROM events WHERE dispatch_id=? ORDER BY seq').iterate(dispatch.id);
      let removedBytes=0,count=0,last=0;
      for(const item of oldest){
        removedBytes+=Number(item.bytes);count++;last=Number(item.seq);
        if(removedBytes>=pageLimit)break;
      }
      db.prepare('DELETE FROM events WHERE dispatch_id=? AND seq<=?').run(dispatch.id,last);
      db.prepare('UPDATE dispatches SET event_bytes=max(0,event_bytes-?),event_discarded=event_discarded+? WHERE id=?')
        .run(removedBytes,count,dispatch.id);
    });
    return event;
  }

  page(id:string,{after,before,tail=200}:{after?:number;before?:number;tail?:number}={}){
    const rows:{seq:number;event:WeaveEvent}[]=[];
    let bytes=0,more=false;
    const earlier=after===undefined;
    const filter=earlier?(before===undefined?'':' AND seq<?'):' AND seq>?';
    const sql='SELECT seq,payload_json FROM events WHERE dispatch_id=?'+filter+' ORDER BY seq '+(earlier?'DESC':'ASC')+' LIMIT ?';
    const cursor=before??after;
    for(const row of this.store.db.prepare(sql).iterate(id,...(cursor===undefined?[]:[cursor]),tail+1)){
      const payload=String(row.payload_json);
      bytes+=Buffer.byteLength(payload);
      if(rows.length>=tail||rows.length&&bytes>pageLimit){more=true;break;}
      rows.push({seq:Number(row.seq),event:JSON.parse(payload) as WeaveEvent});
    }
    if(earlier)rows.reverse();
    const first=rows[0]?.seq;
    const gap=after!==undefined&&first!==undefined&&first>after+1;
    return {events:rows,before:first!==undefined&&(earlier?more:Boolean(this.store.db.prepare(
      'SELECT 1 FROM events WHERE dispatch_id=? AND seq<? LIMIT 1').get(id,first)))?first:null,
      after:!earlier&&more?rows.at(-1)!.seq:null,
      ...(gap?{gap:{after,retainedFrom:first}}:{}),
      discarded:Number(this.store.db.prepare('SELECT event_discarded FROM dispatches WHERE id=?').get(id)?.event_discarded??0)};
  }

  prompt(id:string,sections:PromptSection[],isolated:boolean){
    const safe=JSON.stringify(redactObservability(sections,this.secrets()));
    this.store.db.prepare(`INSERT INTO turn_prompts(dispatch_id,seq,isolated,payload_json,payload_bytes)
      VALUES(?,(SELECT coalesce(max(seq),0)+1 FROM turn_prompts WHERE dispatch_id=?),?,?,?)`)
      .run(id,id,Number(isolated),safe,Buffer.byteLength(safe));
  }

  prompts(id:string){
    return this.store.db.prepare('SELECT seq,isolated,payload_json FROM turn_prompts WHERE dispatch_id=? ORDER BY seq')
      .all(id).map(row=>({seq:row.seq,isolated:Boolean(row.isolated),sections:JSON.parse(String(row.payload_json)) as PromptSection[]}));
  }
}
