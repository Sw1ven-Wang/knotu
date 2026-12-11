import { HttpError, Store } from './store.js';
import { manualReplayNotice, type TurnFailure } from './turn-failure.js';

type Schedule = {at:number|null;probes:number;cancelled:number};
const maxDelay=2**31-1;
const day=86_400_000;

export class QuotaResume {
  private readonly timers=new Map<string,NodeJS.Timeout>();
  private closed=false;
  constructor(private readonly store:Store,private readonly maxProbes:number,private readonly initialDelay:number,
    private readonly resume:(id:string,at:number)=>Promise<unknown>,private readonly changed:(id:string)=>void){}

  private get(id:string){
    return this.store.db.prepare('SELECT at,probes,cancelled FROM run_auto_resume WHERE run_id=?').get(id) as Schedule|undefined;
  }

  view(id:string){
    return this.get(id)?.at??null;
  }

  recover(){
    for(const row of this.store.db.prepare(`SELECT t.run_id,t.at FROM run_auto_resume t JOIN runs r ON r.id=t.run_id
      WHERE r.status='paused' AND r.manual_replay=0 AND t.at IS NOT NULL`).all())this.arm(String(row.run_id),Number(row.at));
  }

  failure(id:string,error:Pick<TurnFailure,'resetAt'|'afterSideEffects'>,safe:boolean){
    if(!safe||error.afterSideEffects||this.store.run(id).manual_replay)return;
    const previous=this.get(id);
    if(previous?.cancelled)return;
    const count=previous?.probes??0;
    const at=error.resetAt??(count<this.maxProbes?Date.now()+Math.min(day,this.initialDelay*2**count):null);
    if(at===null)return;
    this.save(id,at,error.resetAt===undefined?count+1:count);
  }

  set(id:string,value:unknown){
    const run=this.store.run(id);
    if(run.status!=='paused')throw new HttpError(409,'只有暂停的运行可以设定自动继续。');
    if(value!==null&&run.manual_replay)throw new HttpError(409,manualReplayNotice);
    if(value===null){
      this.cancel(id);
    }else{
      const now=Date.now();
      if(typeof value!=='number'||!Number.isSafeInteger(value)||value<=now||value>now+365*day)
        throw new HttpError(400,'请选择一年内的未来继续时间。');
      this.save(id,value,0);
    }
    this.changed(id);
  }

  private save(id:string,at:number,probes:number){
    this.store.db.prepare('INSERT OR REPLACE INTO run_auto_resume(run_id,at,probes,cancelled) VALUES(?,?,?,0)').run(id,at,probes);
    if(this.store.run(id).status==='paused')this.arm(id,at);
  }

  ready(id:string){
    const at=this.view(id);
    if(at!==null)this.arm(id,at);
  }

  cancel(id:string){
    this.disarm(id);
    this.store.db.prepare('INSERT OR REPLACE INTO run_auto_resume(run_id,at,probes,cancelled) VALUES(?,NULL,0,1)').run(id);
  }

  consume(id:string,expected?:number){
    if(expected===undefined){
      this.store.db.prepare('DELETE FROM run_auto_resume WHERE run_id=?').run(id);
    }else{
      const saved=this.store.db.prepare('UPDATE run_auto_resume SET at=NULL WHERE run_id=? AND at=? AND cancelled=0').run(id,expected);
      if(!saved.changes)throw new HttpError(409,'自动继续已取消或更新。');
    }
  }

  disarm(id:string){
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
  }

  close(){
    this.closed=true;
    for(const id of this.timers.keys())this.disarm(id);
  }

  private arm(id:string,at:number){
    this.disarm(id);
    if(this.closed)return;
    const timer=setTimeout(async()=>{
      if(this.timers.get(id)!==timer||this.closed)return;
      this.timers.delete(id);
      if(at>Date.now()){this.arm(id,at);return;}
      try{await this.resume(id,at);}
      catch(error){
        if(this.closed||this.view(id)!==at)return;
        this.cancel(id);
        this.store.log(id,[{title:'自动继续未启动',output:error instanceof Error?error.message:'请手动继续。'}]);
        this.changed(id);
      }
    },Math.min(maxDelay,Math.max(1,at-Date.now())));
    timer.unref();
    this.timers.set(id,timer);
  }
}
