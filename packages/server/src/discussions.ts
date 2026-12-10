import type { Data, DiscussionNode, Json } from '@weave/core';

export type Speech = {round:number;node:string;position:string;reasoning:string;agree:boolean;abstained?:boolean};
type Briefing = {round:number;summary:string;decision:string};
export type DiscussionState = {round:number;step:number;transcript:Speech[];briefings:Briefing[];conclusion?:string;consensus:boolean;budget_exhausted?:boolean};
export type DiscussionPhase = 'say'|'moderate'|'conclude';
export const initialDiscussion=():DiscussionState=>({round:1,step:0,transcript:[],briefings:[],consensus:false});

export function discussionTool(phase:DiscussionPhase,team=false) {
  const properties:Record<string,unknown>=phase==='say'?
    {position:{type:'string',maxLength:300},reasoning:{type:'string',maxLength:2000},agree:{type:'boolean'}}:
    phase==='moderate'?{round_summary:{type:'string',maxLength:2000},decision:{type:'string',enum:['continue','stop']},conclusion:{type:'string',maxLength:24000}}:
    {conclusion:{type:'string',maxLength:24000}};
  const required=Object.keys(properties).filter(key=>phase!=='moderate'||key!=='conclusion');
  if(team&&phase==='say'){
    properties.abstain={type:'boolean',description:'弃权。position、reasoning 和 agree 可省略。'};
    properties.withdraw={type:'boolean',description:'退出本次讨论。position、reasoning 和 agree 可省略。'};
  }
  return {name:phase==='say'?'weave_discuss_say':phase==='moderate'?'weave_moderate':'weave_conclude',
    description:'提交本次讨论回合的结构化结果。',inputSchema:{type:'object' as const,properties,
      required:team&&phase==='say'?[]:required}};
}

export function discussionIssue(phase:DiscussionPhase,data:Record<string,unknown>,team=false) {
  if(team&&phase==='say'&&(data.abstain===true||data.withdraw===true)){
    return Object.keys(data).length===1?'':'弃权或退出只提交一个标记。';
  }
  if(team&&phase==='say'&&Object.keys(data).some(key=>!['position','reasoning','agree'].includes(key)))
    return '发言只接受立场、理由与同意标记。';
  const text=(value:unknown,max:number)=>typeof value==='string'&&value.trim()&&Array.from(value).length<=max;
  if(phase==='say')return text(data.position,300)&&text(data.reasoning,2000)&&typeof data.agree==='boolean'
    ?'':'请提交立场（1–300 字）、理由（1–2000 字）与布尔值 agree。';
  if(phase==='moderate'){
    if(!text(data.round_summary,2000)||!['continue','stop'].includes(String(data.decision)))return '请提交本轮小结与 continue 或 stop。';
    if(data.decision==='continue'&&data.conclusion===undefined)return '';
  }
  return text(data.conclusion,24000)?'':'请提交结论。';
}

export function discussionStep(node:DiscussionNode,state:DiscussionState):{phase:DiscussionPhase;nodeId:string}|undefined {
  if(state.conclusion!==undefined)return;
  if(state.step<node.participants.length)return {phase:'say',nodeId:node.participants[state.step]};
  if(node.moderator&&state.step===node.participants.length)return {phase:'moderate',nodeId:node.moderator};
  return {phase:'conclude',nodeId:node.moderator??node.participants.at(-1)!};
}

export function applyDiscussion(node:DiscussionNode,state:DiscussionState,phase:DiscussionPhase,nodeId:string,data?:Data) {
  if(phase==='conclude'){
    state.conclusion=String(data?.conclusion??state.briefings.at(-1)?.summary??
      state.transcript.filter(item=>item.round===state.round).map(item=>item.node+'：'+item.position).join('\n'))||'本次讨论未形成结论。';
    return;
  }
  if(phase==='say'){
    state.transcript.push({round:state.round,node:nodeId,position:String(data?.position??'弃权'),reasoning:String(data?.reasoning??''),
      agree:data?.agree===true,...(!data?{abstained:true}:{})});
    state.step++;
    if(state.step<node.participants.length||node.moderator)return;
  }else{
    state.briefings.push({round:state.round,summary:String(data?.round_summary??'主持人未提交本轮小结。'),decision:String(data?.decision??'continue')});
    state.step++;
  }
  state.consensus=state.transcript.filter(item=>item.round===state.round).every(item=>item.agree);
  const done=state.round>=node.maxRounds||node.endWhen==='consensus'&&state.consensus||
    node.endWhen!=='maxRounds'&&data?.decision==='stop';
  if(done){
    if(node.moderator&&typeof data?.conclusion==='string')state.conclusion=data.conclusion;
    else if(node.moderator)state.conclusion=state.briefings.at(-1)!.summary;
    return;
  }
  state.round++;
  state.step=0;
}

export function discussionBackground(state:DiscussionState,keep:number):Json {
  return {round:state.round,statements:state.transcript.map(({round,node,position,reasoning,agree,abstained})=>
    round<state.round-keep?{round,node,position,agree}:{round,node,position,reasoning,agree,...(abstained?{abstained:true}:{})}),
    briefings:state.briefings.slice(-1)};
}
