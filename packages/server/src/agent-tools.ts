import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { agentOutput } from '@knotu/core';
import type { AgentNode, AgentRequest, Data } from '@knotu/core';
import { HttpError, Store } from './store.js';
import type { DispatchRow } from './store.js';

export type Tool = { name: string; description: string; inputSchema: { type: 'object'; properties: Record<string, unknown>; required: string[] } };
export const submitTool: Tool = {
  name: 'knotu_submit', description: '提交本回合的交付字段。收到成功回复后结束回合。',
  inputSchema: {type:'object',properties:{fields:{type:'object'},context_summary:{type:'string'},
    done:{type:'boolean'},cursor:{type:'string'}},required:['fields']},
};

export class AgentTools {
  origin = '';
  private turns = new Map<string, {expires: number; list: Tool[]; call: (name: string,args: Record<string,unknown>,callId:string)=>unknown; authorize?: (client:number,server:number)=>boolean}>();

  open(directory: string, list: Tool[], call: (name: string,args: Record<string,unknown>,callId:string)=>unknown, authorize?: (client:number,server:number)=>boolean) {
    const token = randomBytes(32).toString('base64url'), path = join(directory,'capability.json');
    writeFileSync(path,JSON.stringify({origin:this.origin,token}),{mode:0o600,flag:'wx'});
    this.turns.set(token,{expires:Date.now()+60*60*1000,list,call,authorize});
    return {path,token,close:()=>this.turns.delete(token)};
  }

  request(header: string | undefined, getInput: ()=>Promise<Record<string,unknown>>, clientPort=0, serverPort=0) {
    const getTurn = () => {
      const turn = this.turns.get(header?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1] ?? '');
      if(!turn||turn.expires<=Date.now())throw new HttpError(401,'回合授权无效或已结束。');
      return turn;
    };
    const authorized=getTurn();
    if(authorized.authorize&&!authorized.authorize(clientPort,serverPort))throw new HttpError(403,'回合进程身份不匹配。');
    return getInput().then(input=>{
      const turn=getTurn();
      if(input.action==='list')return {tools:turn.list};
      if(input.action!=='call'||typeof input.name!=='string'||!turn.list.some(t=>t.name===input.name))throw new HttpError(403,'本回合不允许调用该工具。');
      const args=input.arguments;
      if(!args||typeof args!=='object'||Array.isArray(args))throw new HttpError(400,'工具参数必须为对象。');
      const callId=input.callId??randomUUID();
      if(typeof callId!=='string'||!(/^[A-Za-z0-9._:-]{1,160}$/).test(callId))throw new HttpError(400,'工具调用 ID 无效。');
      return turn.call(input.name,args as Record<string,unknown>,callId);
    });
  }
}

export function contextIssue(node:AgentNode,summary:unknown):string {
  if(node.shareContext!=='summary')return '';
  const limit=node.summaryLimit??1500;
  return typeof summary==='string'&&summary.trim()&&Array.from(summary).length<=limit
    ?'':'请提供 1–'+limit+' 字的 context_summary。';
}

export function submit(store: Store, dispatch: DispatchRow, node: AgentNode, request: AgentRequest,
  args: Record<string,unknown>): Record<string,string> {
  const output=node.delivery==='stream'?{item:args.fields,done:args.done,cursor:args.cursor}:args.fields;
  let error: string | undefined;
  try {
    if(args.context_summary!==undefined && (typeof args.context_summary!=='string'||Array.from(args.context_summary).length>24000))throw Error('上下文摘要必须为最多 24000 字的文本。');
    const issue=contextIssue(node,args.context_summary);
    if(issue)throw Error(issue);
    agentOutput(node,request,output);
  } catch(cause) { error=cause instanceof Error?cause.message:String(cause); }
  store.db.prepare('INSERT INTO submissions (id,dispatch_id,payload_json,context_summary,valid,error) VALUES (?,?,?,?,?,?)')
    .run(randomUUID(),dispatch.id,JSON.stringify(output??null),typeof args.context_summary==='string'?error?args.context_summary.slice(0,24000):args.context_summary:null,error?0:1,error??null);
  return error ? {error} : {message:'已提交，请结束本回合。'};
}

export function latestSubmission(store: Store, id: string, after = 0) {
  const latest=store.db.prepare('SELECT payload_json,context_summary FROM submissions WHERE dispatch_id=? AND valid=1 AND rowid>? ORDER BY rowid DESC LIMIT 1')
    .get(id,after);
  const invalid=latest?undefined:store.db.prepare('SELECT error FROM submissions WHERE dispatch_id=? AND rowid>? ORDER BY rowid DESC LIMIT 1')
    .get(id,after);
  return {output:latest?JSON.parse(String(latest.payload_json)) as Data:undefined,summary:typeof latest?.context_summary==='string'?latest.context_summary:undefined,error:invalid?.error as string|undefined};
}

export function toolClient(path: string) {
  const {origin,token}=JSON.parse(readFileSync(path,'utf8')) as {origin:string;token:string};
  if(!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)||!/^[\w-]{43}$/.test(token)) throw Error('回合授权文件无效。');
  return (input: unknown) => callTurnTool(origin,token,input);
}

async function callTurnTool(origin:string, token:string, input:unknown) {
  const response=await fetch(origin+'/turn-tools',{
    method:'POST',redirect:'error',headers:{'content-type':'application/json',authorization:'Bearer '+token},
    body:JSON.stringify(input),signal:AbortSignal.timeout(40000),
  });
  const value=await response.json() as {error?:string;tools?:Tool[]};
  if(!response.ok)throw Error(value.error??'工具请求失败。');
  return value;
}

export const shellQuote=(value:string)=>"'"+value.replaceAll("'","'\\''")+"'";
export const encodeToolArguments=(value:unknown)=>Buffer.from(JSON.stringify(value),'utf8').toString('base64url');

export function fallbackCommand(path:string, names:string[]) {
  if(/[\r\n\0]/.test(path+process.execPath)||!names.length||
    names.some(name=>!/^knotu_[a-z_]+$/.test(name)))return;
  const executable=join(dirname(path),'knotu-tool.mjs');
  // This narrowly approved command runs outside agy's sandbox. It has no dependency on workspace code.
  const windows=process.platform==='win32';
  const payload=windows?executable:executable+'-payload.mjs';
  if(!windows)writeFileSync(executable,`#!/bin/sh\nexec /usr/bin/env -i ${shellQuote(process.execPath)} ${shellQuote(payload)} "$@"\n`,{flag:'wx',mode:0o700});
  writeFileSync(payload,`
import { readFileSync } from 'node:fs';
const callTurnTool = ${callTurnTool.toString()};
try {
  const [name, flag, encoded, extra] = process.argv.slice(2);
  if (flag !== '--base64' || !/^[A-Za-z0-9_-]{1,131072}$/.test(encoded??'') || extra !== undefined)
    throw Error('需要有效的 --base64 参数。');
  if (!${JSON.stringify(names)}.includes(name)) throw Error('当前回合没有授权此工具。');
  const bytes=Buffer.from(encoded,'base64url');
  if(bytes.toString('base64url')!==encoded)throw Error('参数不是规范的 base64url。');
  const { origin, token } = JSON.parse(readFileSync(${JSON.stringify(path)}, 'utf8'));
  if (!/^http:\\/\\/127\\.0\\.0\\.1:\\d+$/.test(origin) || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw Error('回合授权文件无效。');
  const result = await callTurnTool(origin, token, { action: 'call', name, arguments: JSON.parse(bytes.toString('utf8')) });
  console.log(JSON.stringify(result));
  if (result.error) process.exitCode = 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
`,{flag:'wx',mode:0o700});
  if(windows){
    const quote=(value:string)=>"'"+value.replaceAll("'","''")+"'";
    return {executable:process.execPath,command:'& '+quote(process.execPath)+' '+quote(payload),rule:undefined};
  }
  const command=/^[a-zA-Z0-9_./-]+$/.test(executable)?executable:shellQuote(executable);
  const escaped=command.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  return { executable, command, rule:`command(regex:^${escaped} (${names.join('|')}) --base64 [A-Za-z0-9_-]+$)` };
}
