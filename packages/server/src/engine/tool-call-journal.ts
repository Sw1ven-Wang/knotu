import { createHash } from 'node:crypto';
import type { Data } from '@weave/core';
import { wire } from '../runner-protocol.js';
import type { TurnAddress } from '../runner-protocol.js';
import { HttpError } from '../store.js';
import type { Store } from '../store.js';
import { manualReplayNotice } from '../turn-failure.js';

export type ToolOutcome={result:Data;replayed:boolean};

export class ToolCallJournal {
  constructor(private readonly store:Store,private readonly dispatch:string,private readonly address:TurnAddress){}
  async call(id:string,name:string,args:Record<string,unknown>,execute:()=>Data|Promise<Data>,external:boolean):Promise<ToolOutcome>{
    const argsHash=createHash('sha256').update(JSON.stringify([name,args])).digest('hex');
    const identity=[this.dispatch,this.address.turnId,this.address.attempt,id] as const;
    const existing=()=>{
      const row=this.store.db.prepare('SELECT request_hash,result FROM runner_tool_calls WHERE dispatch_id=? AND turn_id=? AND attempt=? AND call_id=?').get(...identity);
      if(!row)return;
      if(row.request_hash!==argsHash)throw new HttpError(409,'工具调用 ID 已用于不同请求。');
      return {replayed:true,result:row.result===null?{error:manualReplayNotice}:JSON.parse(String(row.result)) as Data};
    };
    const reserve=()=>this.store.db.prepare('INSERT INTO runner_tool_calls VALUES(?,?,?,?,?,NULL)').run(...identity,argsHash);
    const save=(value:Data)=>{
      const {result}=wire({...this.address,type:'toolReply',callId:id,result:value});
      this.store.db.prepare('UPDATE runner_tool_calls SET result=? WHERE dispatch_id=? AND turn_id=? AND attempt=? AND call_id=?')
        .run(JSON.stringify(result),...identity);
      return result;
    };
    if(external){
      const recorded=this.store.transaction(()=>{
        const outcome=existing();
        if(!outcome)reserve();
        return outcome;
      });
      if(recorded)return recorded;
      return {result:save(await execute()),replayed:false};
    }
    return this.store.transaction(()=>{
      const recorded=existing();
      if(recorded)return recorded;
      reserve();
      const result=execute();
      if(result instanceof Promise)throw Error('数据库工具处理不能跨越异步事务边界。');
      return {result:save(result),replayed:false};
    });
  }
}
