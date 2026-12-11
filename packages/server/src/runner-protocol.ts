import { CLI_IDS } from '@weave/core';
import type { Cli, Data, Json, Permission, WeaveEvent } from '@weave/core';
import type { ProcessIdentity, TurnIsolation } from './execution-runner.js';
import type { DeepResult } from './environment-deep.js';
import type { PromptSection } from './turn-prompt.js';
import type { FailureKind } from './turn-failure.js';

export const runnerVersion=1;
export type TurnAddress={version:typeof runnerVersion;runnerId:string;turnId:string;attempt:number};
export type WorkspaceLeaseRef={runnerId:string;id:string;generation:number;access:Permission};
export type ArtifactRef={runId:string;id:string;digest:string};
export type CredentialRef={id:string;runnerId:string;turnId:string;attempt:number;expiresAt:number;purpose:'provider'};
export type RunnerPrompt=PromptSection|{kind:'inputs';value:Data}|{kind:'planningInputs';value:Data;showWorkspace:boolean}|{kind:'fallback';name:string;args:Json;offers:Json[]};
export type TurnEnvelope=TurnAddress&({
  type:'turn';cli:Cli;mode:'workflow'|'planning';lease:WorkspaceLeaseRef;sections:RunnerPrompt[];
  artifacts:ArtifactRef[];credential?:CredentialRef;toolSet?:string;model?:string;sessionId?:string;useMcp:boolean;
  isolation:TurnIsolation;structured?:boolean;trustedReview?:boolean;reviewTests?:boolean;
  projectConfigRestricted?:boolean;timeoutMs?:number;idleTimeoutMs?:number;outputSchema?:Record<string,unknown>;
}|{type:'diagnostic';cli:Cli});
export type TerminationReason=
  | {kind:'cli_failure';failure:FailureKind;message:string;resetAt?:number}
  | {kind:'http';message:string;status:number}
  | {kind:'other'|'cancelled'|'planning_answer';message:string};
export type RunnerEvent=TurnAddress&{seq:number}&(
  {type:'event';event:WeaveEvent}|{type:'prompt';sections:PromptSection[];isolated:boolean}|
  {type:'diagnosticUpdate';result:DeepResult}|{type:'planningAnswer';text:string}|
  {type:'processReady';identity:ProcessIdentity}|{type:'cleanup';clean:boolean}|
  {type:'terminated';reason:TerminationReason});
export type RunnerCommand=TurnAddress&(
  {type:'startAck';readySeq:number}|{type:'cancel';message:string;timeout:boolean}|{type:'cleanupAck';cleanupSeq:number});
export type ToolRequest=TurnAddress&{type:'toolRequest';callId:string;name:string;args:Record<string,unknown>};
export type ToolReply=TurnAddress&{type:'toolReply';callId:string;result:Data};
export type RunnerFrame=TurnEnvelope|RunnerEvent|RunnerCommand|ToolRequest|ToolReply;

const maxBytes=8*1024*1024,maxDepth=48,maxEntries=150000;
const permissions=['read-only','workspace-write','workspace-write-no-shell','full'];
const eventKinds=['session','message','reasoning','error','stdout','stderr','truncated','tool_call','tool_result','command',
  'file_change','usage','turn_end','raw','result'];
const failures=['rate_limit','quota_exhausted','authentication','network','timeout','other'];

function invalid():never{throw Error('Runner 协议帧无效。');}
function check(condition:unknown):asserts condition{if(!condition)invalid();}
function object(value:unknown):Record<string,unknown>{
  check(value&&typeof value==='object'&&!Array.isArray(value));
  return value as Record<string,unknown>;
}
function shape(value:unknown,required:string[],optional:string[]=[]){
  const entry=object(value);
  check(required.every(key=>Object.hasOwn(entry,key))&&Object.keys(entry).every(key=>required.includes(key)||optional.includes(key)));
  return entry;
}
const integer=(n:unknown,min=1)=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=min;
const identifier=(s:unknown)=>typeof s==='string'&&/^[A-Za-z0-9._:-]{1,160}$/.test(s);
const text=(s:unknown)=>typeof s==='string';
const bool=(s:unknown)=>typeof s==='boolean';
const fields:Record<string,string[]>={
  diagnostic:['cli'],event:['seq','event'],prompt:['seq','sections','isolated'],diagnosticUpdate:['seq','result'],
  planningAnswer:['seq','text'],processReady:['seq','identity'],cleanup:['seq','clean'],terminated:['seq','reason'],
  startAck:['readySeq'],cleanupAck:['cleanupSeq'],cancel:['message','timeout'],toolRequest:['callId','name','args'],toolReply:['callId','result'],
};
const turnRequired=['cli','mode','lease','sections','artifacts','isolation','useMcp'];
const turnOptional=['credential','toolSet','model','sessionId','structured','trustedReview','reviewTests','projectConfigRestricted',
  'timeoutMs','idleTimeoutMs','outputSchema'];
function sections(value:unknown,rendered:boolean){
  check(Array.isArray(value)&&value.length<=256);
  for(const item of value){
    const part=object(item);
    if(!rendered&&part.kind==='inputs'){
      shape(part,['kind','value']);object(part.value);
    }else if(!rendered&&part.kind==='planningInputs'){
      shape(part,['kind','value','showWorkspace']);object(part.value);check(bool(part.showWorkspace));
    }else if(!rendered&&part.kind==='fallback'){
      shape(part,['kind','name','args','offers']);
      check(identifier(part.name)&&Array.isArray(part.offers)&&part.offers.length<=64);
    }else{
      shape(part,['kind','text']);
      check(['system','task','data'].includes(String(part.kind))&&text(part.text));
    }
  }
}
function event(value:unknown){
  const row=object(value),kind=String(row.kind);
  check(eventKinds.includes(kind));
  if(kind==='session')check(text(shape(row,['kind','cliSessionId']).cliSessionId));
  else if(eventKinds.slice(1,7).includes(kind))check(text(shape(row,['kind','text']).text));
  else if(kind==='result')object(shape(row,['kind','output']).output);
  else if(kind==='tool_call')check(text(shape(row,['kind','name','input'],['id']).name)&&(row.id===undefined||text(row.id)));
  else if(kind==='tool_result')check(text(shape(row,['kind','id','output']).id));
  else if(kind==='command')check(text(shape(row,['kind','command'],['output','exitCode']).command)&&
    (row.output===undefined||text(row.output))&&(row.exitCode===undefined||typeof row.exitCode==='number'));
  else if(kind==='file_change')shape(row,['kind','changes']);
  else if(kind==='raw')shape(row,['kind','value']);
  else if(kind==='turn_end')check(bool(shape(row,['kind','ok']).ok));
  else{
    const counts=['input','output','cached','uncached','cacheWrite','thinking'];
    shape(row,['kind'],[...counts,'cumulative','model']);
    check(counts.every(key=>row[key]===undefined||typeof row[key]==='number')&&
      (row.cumulative===undefined||bool(row.cumulative))&&(row.model===undefined||text(row.model)));
  }
}
function validate(value:unknown):RunnerFrame{
  const row=object(value),type=String(row.type);
  const required=type==='turn'?turnRequired:fields[type];
  check(required&&Array.isArray(required));
  shape(row,['version','runnerId','turnId','attempt','type',...required],type==='turn'?turnOptional:[]);
  check(row.version===runnerVersion&&identifier(row.runnerId)&&identifier(row.turnId)&&integer(row.attempt));
  if('seq' in row)check(integer(row.seq));
  if(type==='turn'||type==='diagnostic')check((CLI_IDS as readonly unknown[]).includes(row.cli));
  if(type==='turn'){
    const lease=shape(row.lease,['runnerId','id','generation','access']);
    check(lease.runnerId===row.runnerId&&identifier(lease.id)&&integer(lease.generation)&&permissions.includes(String(lease.access)));
    check((row.mode==='workflow'||row.mode==='planning')&&bool(row.useMcp));
    sections(row.sections,false);
    check(Array.isArray(row.artifacts)&&row.artifacts.length<=64);
    for(const value of row.artifacts){
      const ref=shape(value,['runId','id','digest']);
      check(identifier(ref.runId)&&identifier(ref.id)&&typeof ref.digest==='string'&&/^[a-f0-9]{64}$/.test(ref.digest));
    }
    if(row.credential!==undefined){
      const ref=shape(row.credential,['id','runnerId','turnId','attempt','expiresAt','purpose']);
      check(identifier(ref.id)&&ref.runnerId===row.runnerId&&ref.turnId===row.turnId&&ref.attempt===row.attempt&&
        integer(ref.expiresAt)&&ref.purpose==='provider');
    }
    if(row.toolSet!==undefined)check(identifier(row.toolSet));
    const iso=shape(row.isolation,['outerAvailable','nestedUnavailable','mountState'],['homeStatus']);
    check(bool(iso.outerAvailable)&&bool(iso.nestedUnavailable)&&bool(iso.mountState)&&
      (iso.homeStatus===undefined||['isolated','no-outer','no-nested','disabled','full','read-only'].includes(String(iso.homeStatus))));
    check(['model','sessionId'].every(key=>row[key]===undefined||text(row[key]))&&
      ['structured','trustedReview','reviewTests','projectConfigRestricted'].every(key=>row[key]===undefined||bool(row[key]))&&
      ['timeoutMs','idleTimeoutMs'].every(key=>row[key]===undefined||integer(row[key],0)));
    if(row.outputSchema!==undefined)object(row.outputSchema);
  }else if(type==='event')event(row.event);
  else if(type==='prompt'){sections(row.sections,true);check(bool(row.isolated));}
  else if(type==='diagnosticUpdate'){
    const result=shape(row.result,['cli','status','stages'],['checkedAt','durationMs']);
    check((CLI_IDS as readonly unknown[]).includes(result.cli)&&['running','done','failed'].includes(String(result.status))&&Array.isArray(result.stages));
    for(const stage of result.stages){
      const step=shape(stage,['id','label','status','summary']);
      check(Object.values(step).every(text));
    }
    check((result.checkedAt===undefined||text(result.checkedAt))&&(result.durationMs===undefined||integer(result.durationMs,0)));
  }else if(type==='planningAnswer')check(text(row.text));
  else if(type==='processReady'){
    const proc=shape(row.identity,['pid','pgid','birth','platform','startedAt'],['runnerId','epoch']);
    check(proc.runnerId===undefined&&proc.epoch===undefined||identifier(proc.runnerId)&&identifier(proc.epoch));
    check(integer(proc.pid)&&(proc.pgid===null||integer(proc.pgid))&&[proc.birth,proc.platform,proc.startedAt].every(text));
  }else if(type==='cleanup')check(bool(row.clean));
  else if(type==='terminated'){
    const reason=object(row.reason);
    check(text(reason.message));
    if(reason.kind==='cli_failure'){
      shape(reason,['kind','failure','message'],['resetAt']);
      check(failures.includes(String(reason.failure))&&(reason.resetAt===undefined||integer(reason.resetAt,0)));
    }else if(reason.kind==='http'){
      shape(reason,['kind','message','status']);check(integer(reason.status));
    }else{
      shape(reason,['kind','message']);check(['other','cancelled','planning_answer'].includes(String(reason.kind)));
    }

  }else if(type==='startAck')check(integer(row.readySeq));
  else if(type==='cleanupAck')check(integer(row.cleanupSeq));
  else if(type==='cancel')check(text(row.message)&&bool(row.timeout));
  else if(type==='toolRequest'){check(identifier(row.callId)&&identifier(row.name));object(row.args);}
  else if(type==='toolReply'){check(identifier(row.callId));object(row.result);}
  return value as RunnerFrame;
}

function jsonTree(value:unknown){
  let entries=0,bytes=0;
  function visit(item:unknown,depth:number):unknown{
    check(++entries<=maxEntries&&depth<=maxDepth);
    if(typeof item==='string'){
      check((bytes+=Buffer.byteLength(item))<=maxBytes);return item;
    }
    if(item===null||typeof item==='boolean'||typeof item==='number'&&Number.isFinite(item))return item;
    check(typeof item==='object'&&item!==null);
    if(Array.isArray(item)){
      check(item.length<=maxEntries);
      return item.map(child=>child===undefined?null:visit(child,depth+1));
    }
    check(Object.getPrototypeOf(item)===Object.prototype||Object.getPrototypeOf(item)===null);
    const result:Record<string,unknown>=Object.create(null);
    for(const name of Object.keys(item)){
      check(!['__proto__','prototype','constructor'].includes(name));
      check((bytes+=Buffer.byteLength(name))<=maxBytes);
      const prop=Object.getOwnPropertyDescriptor(item,name);
      check(prop&&'value' in prop);
      if(prop.value!==undefined)result[name]=visit(prop.value,depth+1);
    }
    return result;
  }
  return visit(value,0);
}
export function encodeRunnerFrame(frame:RunnerFrame){
  const json=JSON.stringify(validate(jsonTree(frame)));
  check(Buffer.byteLength(json)<=maxBytes);
  return json;
}
export function decodeRunnerFrame(json:string){
  check(Buffer.byteLength(json)<=maxBytes);
  let data:unknown;
  try{data=JSON.parse(json);}catch{invalid();}
  return validate(jsonTree(data));
}
export class InProcessWire {
  constructor(private readonly transfer:(bytes:string)=>string=bytes=>bytes){}
  send<T extends RunnerFrame>(frame:T):T{
    return decodeRunnerFrame(this.transfer(encodeRunnerFrame(frame))) as T;
  }
}
const inProcess=new InProcessWire();
export function wire<T extends RunnerFrame>(frame:T):T{return inProcess.send(frame);}
export const frameOwner=(frame:TurnAddress)=>JSON.stringify([frame.version,frame.runnerId,frame.turnId,frame.attempt]);

export class RunnerSequence {
  private latest=0;
  constructor(private readonly turn:TurnAddress){}
  accept(event:RunnerEvent){
    if(frameOwner(this.turn)!==frameOwner(event))throw Error('Runner 事件归属不匹配。');
    if(event.seq<=this.latest)return false;
    if(event.seq!==this.latest+1)throw Error('Runner 事件序号不连续。');
    this.latest=event.seq;
    return true;
  }
}
