import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentOutput } from '@weave/core';
import type { AgentNode, AgentRequest, Data } from '@weave/core';
import { HttpError, Store } from './store.js';
import type { DispatchRow } from './store.js';

type Tool = { name: string; description: string; inputSchema: { type: 'object'; properties: Record<string, unknown>; required: string[] } };
export const submitTool: Tool = {
  name: 'weave_submit', description: '提交本回合的交付字段。收到成功回复后结束回合。',
  inputSchema: {type:'object',properties:{fields:{type:'object'},context_summary:{type:'string'},
    done:{type:'boolean'},cursor:{type:'string'}},required:['fields']},
};

export class AgentTools {
  origin = '';
  private turns = new Map<string, {expires: number; list: Tool[]; call: (name: string,args: Record<string,unknown>)=>unknown}>();

  open(directory: string, list: Tool[], call: (name: string,args: Record<string,unknown>)=>unknown) {
    const token = randomBytes(32).toString('base64url'), path = join(directory,'capability.json');
    writeFileSync(path,JSON.stringify({origin:this.origin,token}),{mode:0o600,flag:'wx'});
    this.turns.set(token,{expires:Date.now()+60*60*1000,list,call});
    return {path,token,close:()=>this.turns.delete(token)};
  }

  request(header: string | undefined, getInput: ()=>Promise<Record<string,unknown>>) {
    const getTurn = () => {
      const turn = this.turns.get(header?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1] ?? '');
      if(!turn||turn.expires<=Date.now())throw new HttpError(401,'回合授权无效或已结束。');
      return turn;
    };
    getTurn();
    return getInput().then(input=>{
      const turn=getTurn();
      if(input.action==='list')return {tools:turn.list};
      if(input.action!=='call'||typeof input.name!=='string'||!turn.list.some(t=>t.name===input.name))throw new HttpError(403,'本回合不允许调用该工具。');
      const args=input.arguments;
      if(!args||typeof args!=='object'||Array.isArray(args))throw new HttpError(400,'工具参数必须为对象。');
      return turn.call(input.name,args as Record<string,unknown>);
    });
  }
}

export function submit(store: Store, dispatch: DispatchRow, node: AgentNode, request: AgentRequest,
  args: Record<string,unknown>): Record<string,string> {
  const output=node.delivery==='stream'?{item:args.fields,done:args.done,cursor:args.cursor}:args.fields;
  let error: string | undefined;
  try {
    if(args.context_summary!==undefined && (typeof args.context_summary!=='string'||args.context_summary.length>24000))throw Error('上下文摘要必须为最多 24000 字的文本。');
    agentOutput(node,request,output);
  } catch(cause) { error=cause instanceof Error?cause.message:String(cause); }
  store.db.prepare('INSERT INTO submissions (id,dispatch_id,payload_json,context_summary,valid,error) VALUES (?,?,?,?,?,?)')
    .run(randomUUID(),dispatch.id,JSON.stringify(output??null),typeof args.context_summary==='string'?args.context_summary.slice(0,24000):null,error?0:1,error??null);
  return error ? {error} : {message:'已提交，请结束本回合。'};
}

export function latestSubmission(store: Store, id: string, after = 0) {
  const rows=store.db.prepare('SELECT payload_json,valid,error FROM submissions WHERE dispatch_id=? AND rowid>? ORDER BY rowid DESC').all(id,after);
  const valid=rows.find(row=>row.valid===1);
  return {output:valid?JSON.parse(String(valid.payload_json)) as Data:undefined,error:rows[0]?.error as string|undefined};
}

export function toolClient(path: string) {
  const {origin,token}=JSON.parse(readFileSync(path,'utf8')) as {origin:string;token:string};
  if(!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)||!/^[\w-]{43}$/.test(token)) throw Error('回合授权文件无效。');
  return async (input: unknown) => {
    const response=await fetch(origin+'/turn-tools',{
      method:'POST',redirect:'error',headers:{'content-type':'application/json',authorization:'Bearer '+token},
      body:JSON.stringify(input),signal:AbortSignal.timeout(10000),
    });
    const value=await response.json() as {error?:string;tools?:Tool[]};
    if(!response.ok)throw Error(value.error??'工具请求失败。');
    return value;
  };
}
