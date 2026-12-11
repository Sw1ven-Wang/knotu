import { readFileSync } from 'node:fs';
import type { Tool } from './agent-tools.js';

export function toolClient(path: string) {
  const {origin,token}=JSON.parse(readFileSync(path,'utf8')) as {origin:string;token:string};
  if(!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)||!/^[\w-]{43}$/.test(token)) throw Error('回合授权文件无效。');
  return (input: unknown) => callTurnTool(origin,token,input);
}

export async function callTurnTool(origin:string, token:string, input:unknown) {
  const response=await fetch(origin+'/turn-tools',{
    method:'POST',redirect:'error',headers:{'content-type':'application/json',authorization:'Bearer '+token},
    body:JSON.stringify(input),signal:AbortSignal.timeout(40000),
  });
  const value=await response.json() as {error?:string;tools?:Tool[]};
  if(!response.ok)throw Error(value.error??'工具请求失败。');
  return value;
}
