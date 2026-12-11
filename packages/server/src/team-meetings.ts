import { randomUUID } from 'node:crypto';
import type { DiscussionNode } from '@knotu/core';
import { applyDiscussion, discussionStep, initialDiscussion } from './discussions.js';
import type { DiscussionState } from './discussions.js';
import type { DispatchRow, Store } from './store.js';
import type { Supervisor } from './supervisor.js';

type MeetingArgs={members:string[];topic:string;maxRounds:number};
type Progress=DiscussionState & {withdrawn?:string[]};
type Finish='done'|'abstained'|'withdrawn'|'budget'|'deadline'|'cancelled';
type Row={id:string;team_id:string;args_json:string;progress_json:string;status:'queued'|'running'|Finish};
export const conveneTool={
  name:'knotu_convene',
  description:'召集本团队 2–6 名成员进行 1–4 轮讨论。返回会议 ID 后结束本回合，Knotu 会在讨论结束后续接你。',
  inputSchema:{type:'object' as const, properties:{members:{type:'array',items:{type:'string'},minItems:2,maxItems:6},
    topic:{type:'string',maxLength:4000},maxRounds:{type:'integer',minimum:1,maximum:4}},required:['members','topic','maxRounds']},
};

export class TeamMeetings {
  constructor(private store:Store,private supervisors:Supervisor){}

  enqueue(dispatch:DispatchRow,args:Record<string,unknown>):Record<string,string>{
    if(!this.supervisors.isOwner(dispatch))return {error:'只有当前主管可召集讨论。'};
    const {members,topic,maxRounds}=args;
    if(Object.keys(args).some(key=>!['members','topic','maxRounds'].includes(key))||
      !Array.isArray(members)||members.length<2||members.length>6||new Set(members).size!==members.length||
      typeof topic!=='string'||!topic.trim()||topic.length>4000||typeof maxRounds!=='number'||
      !Number.isSafeInteger(maxRounds)||maxRounds<1||maxRounds>4)
      return {error:'讨论需要 2–6 个不同的成员、1–4000 字议题及 1–4 轮。'};
    const team=dispatch.team_id!;
    if(!members.every(member=>typeof member==='string'&&this.supervisors.resolveMember(dispatch.run_id,member,team)))
      return {error:'讨论参与者必须是本次主管激活的可用成员。'};
    return this.store.transaction(():Record<string,string>=>{
      const payload=JSON.stringify({members,topic:topic.trim(),maxRounds});
      const existing=this.pending(team);
      if(existing)return existing.args_json===payload?{meetingId:existing.id}:{error:'该团队已有未完成的讨论。'};
      const replay=this.store.db.prepare('SELECT id,status FROM team_meetings WHERE team_id=? AND args_json=? AND consumed=0')
        .get(team,payload);
      if(replay)return {meetingId:String(replay.id),status:String(replay.status)};
      const issue=this.supervisors.reserveIssue(team);
      if(issue)return {error:issue};
      const id=randomUUID();
      this.store.db.prepare("INSERT INTO team_meetings VALUES (?,?,?,?,'queued',0)")
        .run(id,team,payload,JSON.stringify(initialDiscussion()));
      return {meetingId:id};
    });
  }

  pending(team?:string|null){
    return team ? this.store.db.prepare("SELECT * FROM team_meetings WHERE team_id=? AND status IN ('queued','running') ORDER BY rowid LIMIT 1")
      .get(team) as Row|undefined : undefined;
  }

  next(row:Row){
    const {members,topic,maxRounds}=JSON.parse(row.args_json) as MeetingArgs;
    const progress=JSON.parse(row.progress_json) as Progress;
    const node:DiscussionNode={id:row.id,type:'discussion',name:'主管召集讨论',topic,participants:members,maxRounds,endWhen:'maxRounds'};
    return {node,progress,step:discussionStep(node,progress)};
  }

  save(id:string,progress:Progress,status:Row['status']='running'){
    this.store.db.prepare('UPDATE team_meetings SET progress_json=?,status=? WHERE id=?')
      .run(JSON.stringify(progress),status,id);
  }

  finish(id:string,node:DiscussionNode,progress:Progress,reason?:Finish){
    const remaining=node.participants.filter(member=>!progress.withdrawn?.includes(member));
    const status=reason??(!remaining.length?'withdrawn':progress.transcript.every(speech=>speech.abstained)?'abstained':'done');
    const explanation={withdrawn:'所有参与者已退出。',abstained:'所有参与者均弃权，未形成结论。',
      budget:'讨论派发预算已耗尽。',deadline:'讨论到达团队截止时间。',cancelled:'工作流已结束，讨论取消。',done:''}[status];
    applyDiscussion(node,progress,'conclude','');
    const positions=progress.transcript.filter(speech=>!speech.abstained);
    if(status!=='done'||positions.length)progress.conclusion=[explanation,...positions.slice(-12).map(speech=>
      '第 '+speech.round+' 轮 · '+speech.position)].filter(Boolean).join('\n');
    if(status==='deadline'||status==='budget')progress.budget_exhausted=true;
    this.save(id,progress,status);
  }

  results(team?:string|null){
    if(!team)return [];
    return (this.store.db.prepare("SELECT * FROM team_meetings WHERE team_id=? AND consumed=0 AND status NOT IN ('queued','running') ORDER BY rowid")
      .all(team) as Row[]).map(row=>({meetingId:row.id,status:row.status,...JSON.parse(row.progress_json) as Progress}));
  }

  view(runId:string){
    return (this.store.db.prepare('SELECT m.*, t.owner_node AS owner FROM team_meetings m JOIN team_activations t ON t.id=m.team_id WHERE t.run_id=? ORDER BY m.rowid')
      .all(runId) as (Row & {owner:string})[]).map(row=>({id:row.id,ownerId:row.owner,status:row.status,
        ...JSON.parse(row.args_json) as MeetingArgs,state:JSON.parse(row.progress_json) as Progress}));
  }
}
