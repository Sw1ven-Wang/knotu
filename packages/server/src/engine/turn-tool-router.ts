import type { AgentNode, AgentRequest, Data, Graph, Json, WeaveEvent } from '@weave/core';
import { submit } from '../agent-tools.js';
import type { Tool } from '../agent-tools.js';
import { redactSecrets } from '../cli-environment.js';
import { discussionIssue } from '../discussions.js';
import type { DiscussionPhase } from '../discussions.js';
import type { TurnAddress } from '../runner-protocol.js';
import { ToolCallJournal } from './tool-call-journal.js';
import type { ProcessIdentity } from '../execution-runner.js';
import { HttpError } from '../store.js';
import type { DispatchRow, RunRow } from '../store.js';
import { memberResultIssue } from '../supervisor.js';
import { message } from './runtime.js';
import type { EngineRuntime } from './runtime.js';

type ToolServices = Pick<EngineRuntime,'store'|'runner'|'sessions'|'managementSecrets'|'providers'|'channels'|
  'pool'|'humanRequests'|'supervisors'|'artifacts'|'meetings'|'changed'|'schedule'>;

export function openTurnTools(ctx:ToolServices,options:{
  address:TurnAddress; directory:string; offers:Tool[]; dispatch:DispatchRow; node:AgentNode; body:AgentRequest;
  graph?:Graph; row?:RunRow; signal:AbortSignal; providerSecret?:string; discussion?:DiscussionPhase;
  teamDiscussion:boolean; member:boolean; writableMember:boolean; hop:number; delegationId?:string;
  emit:(seq:number,event:WeaveEvent)=>void;
  markSideEffects:(persist:boolean)=>void;
  observeDiscussion:(error:string,answer:Data)=>void;
}){
  const {directory,offers,dispatch,node,body,graph,row,signal,providerSecret,discussion,teamDiscussion,
    member,writableMember,hop,delegationId,emit,markSideEffects,observeDiscussion}=options;
  const journal=new ToolCallJournal(ctx.store,dispatch.id,options.address);
  const ambient=Object.entries(process.env).flatMap(([key,value])=>
    value&&/(?:API_KEY|AUTH_TOKEN|OAUTH_TOKEN)$/i.test(key)?[value]:[]);
  const scrub=<T>(value:T,token:string)=>redactSecrets(value,
    [...ambient,providerSecret??'',token,...ctx.managementSecrets(),...ctx.providers.allSecrets()]);
  return ctx.runner.openTools(directory,offers,{address:options.address,scrub,call:async(name,clean,token,callId)=>{
    if(signal.aborted||ctx.store.dispatch(dispatch.id)?.status!=='running')throw new HttpError(409,'派发已结束。');
    const begin=()=>{
      const serialized=JSON.stringify(clean);
      emit(ctx.sessions.sequence(dispatch.id)+1,{kind:'tool_call',name,
        input:Buffer.byteLength(serialized)<=16384?clean as Json:serialized.slice(0,4000)+'…'});
    };
    const execute=():Data=>{
      begin();
      if(ctx.humanRequests.pendingQuestion(dispatch.id)?.handed_off_at===null)
        return {error:'本回合已提问，请结束回合。'};
      markSideEffects(false);
      let result: Data;
      if(discussion){
        const error=discussionIssue(discussion,clean,teamDiscussion);
        observeDiscussion(error,clean as Data);
        result=error?{error}:{message:'已接收，请结束回合。'};
      }else if(name==='weave_pool_result'){
        result=ctx.pool.submit(dispatch,clean);
      }else if(name==='weave_answer'){
        result=ctx.channels.answer(dispatch,clean);
      }else if(name==='weave_ask_user'){
        result=ctx.humanRequests.openQuestion(dispatch,node,clean);
      }else if(name==='weave_spawn'){
        result=ctx.supervisors.spawn(graph!,dispatch,node,clean,to=>
          ctx.channels.add(graph!,dispatch,'delegate',{to,task:clean.task,inputs:clean.inputs},hop));
      }else if(name==='weave_convene'){
        result=ctx.meetings.enqueue(dispatch,clean);
      }else if(name==='weave_dismiss'){
        result=ctx.supervisors.dismiss(dispatch,clean);
      }else if(name==='weave_delegate'||name==='weave_send'||name==='weave_ask'){
        result=ctx.channels.add(graph!,dispatch,name==='weave_ask'?'ask':name==='weave_delegate'?'delegate':'message',clean,hop);
      }else if(name==='weave_reply'&&clean.delegation_id!==delegationId)result={error:'委托 ID 与当前任务不匹配。'};
      else {
        const submission=name==='weave_reply'?{fields:clean.result,context_summary:clean.context_summary}:clean;
        const issue=member?memberResultIssue(submission.fields,writableMember):'';
        if(!issue&&writableMember&&submission.fields&&typeof submission.fields==='object')
          submission.fields={...submission.fields,artifact:null};
        result=issue?{error:issue}:submit(ctx.store,dispatch,node,body,submission);
      }
      if(!discussion&&!result.error&&['weave_spawn','weave_convene','weave_dismiss','weave_delegate','weave_send','weave_ask'].includes(name))
        markSideEffects(true);
      return scrub(result,token);
    };
    const merge=name==='weave_merge_artifacts';
    const mergeArtifacts=async():Promise<Data>=>{
      begin();
      if(ctx.humanRequests.pendingQuestion(dispatch.id)?.handed_off_at===null)
        return {error:'本回合已提问，请结束回合。'};
      markSideEffects(true);
      try{
        const result=scrub(await ctx.artifacts.mergeTeamArtifacts(row!,dispatch.team_id!,clean.artifacts),token);
        ctx.store.log(dispatch.run_id,[{title:'团队产物合并',nodeId:node.id,output:JSON.stringify(result)}]);
        return result;
      }catch(error){return scrub({error:message(error)},token);}
    };
    const outcome=await journal.call(callId,name,clean,merge?mergeArtifacts:execute,merge);
    if(outcome.replayed)return outcome.result;
    const result=outcome.result;
    if(!discussion&&!result.error){
      if(['weave_ask_user','weave_spawn','weave_convene','weave_dismiss','weave_ask','weave_merge_artifacts'].includes(name))
        ctx.changed(dispatch.run_id);
    }
    if(['weave_spawn','weave_delegate','weave_send','weave_ask'].includes(name))ctx.schedule();
    emit(ctx.sessions.sequence(dispatch.id)+1,{kind:'tool_result',id:name,output:result});
    return result;
  },process:()=>{
    const saved=ctx.store.dispatch(dispatch.id)?.process_json;
    return saved?JSON.parse(saved) as ProcessIdentity:undefined;
  },onUnauthorized:()=>{
    ctx.store.log(dispatch.run_id,[{title:'疑似冒用',nodeId:dispatch.node_key,output:'回合工具请求来自其他进程。'}]);
  }});
}
