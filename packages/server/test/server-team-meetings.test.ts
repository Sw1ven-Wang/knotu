import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { expect,test,vi } from 'vitest';
import { startServer } from '../src/server.js';
import { agent,api,app,directory,initArtifactRepo,linear,replaceApp,runStatus,tool } from './server-fixture.js';

const receipt=(id:string)=>join(directory,id+'.json');
function spawn(id:string,flags=''){
  return tool('weave_spawn',{resultFile:receipt(id),toolArguments:{
    requestKey:id,cli:'codex',name:'历史角色 '+id,prompt:'[node='+id+'] 原始任务敏感材料 '+flags,task:'历史委托不应复制',
  }});
}
const wait={timeout:8000,interval:30};
async function start(){
  replaceApp(await startServer({workspace:directory,database:join(directory,'weave.sqlite'),port:0,maxCli:1}));
}
async function launch(actions:string[],maxDispatches=18){
  const design=linear('团队会议',agent('lead','codex',{permission:'read-only',prompt:'[node=lead] '+actions.join(' '),
    team:{allowedClis:['codex'],maxConcurrent:1,maxAgents:3,budget:{maxDispatches,maxWallTimeSeconds:45}}}));
  design.material='输入敏感材料';
  const saved=await api('workflows','POST',{graph:design},201);
  const run=await api('workflows/'+saved.id+'/runs','POST',undefined,201);
  return {run,saved};
}
const convene=(ids:string[],maxRounds=2)=>tool('weave_convene',{
  referenceFiles:ids.map(receipt),topic:'比较当前任务的解决方案',maxRounds,afterMeeting:false,
});
const versions=(id:string)=>app.store.db.prepare('SELECT count(*) AS n FROM workflow_versions WHERE workflow_id=?').get(id)?.n;

test('maxCli=1 recruits three, discusses two rounds, delegates again and extracts via two confirmations',async()=>{
  await app.close();
  await start();
  const {run,saved}=await launch([
    spawn('one'),spawn('two'),spawn('three'),convene(['one','two','three']),
    tool('weave_dismiss',{referenceFile:receipt('one'),referenceParam:'memberId',expectError:'正在参与讨论'}),
    tool('weave_delegate',{referenceFile:receipt('one'),task:'补充建议',afterDelegation:true,afterMeeting:true,resultCount:3}),
  ]);
  const finished=await runStatus(run.id,'done',15000);
  expect(finished.count).toBe(3);
  expect(finished.meetings[0]).toMatchObject({status:'done',state:{round:2,consensus:true}});
  expect(finished.meetings[0].state.transcript.map((line:{round:number})=>line.round)).toEqual([1,1,1,2,2,2]);
  const speech=app.store.dispatches(run.id).filter(dispatch=>dispatch.turn_kind==='discussion');
  expect(speech).toHaveLength(6);
  expect(speech.every(dispatch=>dispatch.status==='done')).toBe(true);
  expect(app.store.db.prepare('SELECT count(*) AS n FROM team_attempts').get()?.n).toBe(13);
  const before=versions(saved.id);
  const extracted=await api('runs/'+run.id+'/team-template','POST',undefined,201);
  expect(extracted.stage).toBe('awaiting_intent');
  expect(extracted.draft).toBeNull();
  expect(JSON.stringify(extracted)).not.toMatch(/原始任务敏感材料|历史角色|历史委托不应复制|输入敏感材料|member-[a-f0-9]{8}/);
  expect(versions(saved.id)).toBe(before);
  const path='workflows/'+saved.id+'/planning';
  await api(path+'/confirm-structure','POST',{sessionId:extracted.id,expectedRevision:extracted.revision},409);
  const intent=await api(path+'/confirm-intent','POST',{sessionId:extracted.id,expectedRevision:extracted.revision,requestKey:'template-intent'},202);
  const planned=intent.session;
  expect(planned.stage).toBe('awaiting_structure');
  expect(planned.draft.channels).toHaveLength(3);
  expect(planned.draft.nodes.some((node:{team?:unknown})=>node.team)).toBe(false);
  expect(planned.draft.material).toBe('');
  expect(versions(saved.id)).toBe(before);
  const final=await api(path+'/confirm-structure','POST',{sessionId:planned.id,expectedRevision:planned.revision,
    expectedIntentRevision:planned.acceptedIntentRevision,expectedDraftRevision:planned.draftRevision});
  expect(final.session.stage).toBe('confirmed');
  const newRun=await api('workflows/'+saved.id+'/runs','POST',undefined,201);
  await runStatus(newRun.id,'done');
  const oldSessions=new Set(app.store.dispatches(run.id).map(dispatch=>dispatch.session_id));
  expect(app.store.dispatches(newRun.id).filter(dispatch=>dispatch.turn_kind==='delegate')).toHaveLength(3);
  expect(app.store.dispatches(newRun.id).every(dispatch=>!oldSessions.has(dispatch.session_id))).toBe(true);
},30000);

test('restarts on the missing speech, preserving already committed turns',async()=>{
  await app.close();
  await start();
  const gate=receipt('release');
  const {run}=await launch([spawn('one'),spawn('two','[meeting-hold='+gate+']'),convene(['one','two'])]);
  await vi.waitFor(async()=>{
    const snapshot=await api('runs/'+run.id);
    const second=snapshot.members[1]?.id;
    expect(snapshot.meetings[0]?.state.transcript).toHaveLength(1);
    expect(snapshot.active).toContain(second);
  },wait);
  await app.close({crash:true});
  await start();
  const paused=await api('runs/'+run.id);
  expect(paused.status).toBe('paused');
  expect(paused.interrupted.map((item:{turn_kind:string})=>item.turn_kind)).toEqual(['workflow']);
  await writeFile(gate,'ready');
  await api('runs/'+run.id+'/retry/'+paused.interrupted[0].id,'POST',{});
  const finished=await runStatus(run.id,'done',15000);
  expect(finished.meetings[0].state.transcript).toHaveLength(4);
  const speeches=app.store.dispatches(run.id).filter(dispatch=>dispatch.turn_kind==='discussion');
  expect(speeches.filter(dispatch=>dispatch.status==='retried')).toHaveLength(1);
  expect(speeches.filter(dispatch=>dispatch.status==='done')).toHaveLength(4);
  expect(speeches.find(dispatch=>dispatch.status==='retried')?.token_id)
    .toBe(speeches.find(dispatch=>dispatch.attempt===2)?.token_id);
},26000);

test.each([
  {status:'abstained',flag:'[team-abstain]',max:15},
  {status:'withdrawn',flag:'[team-withdraw]',max:15},
  {status:'budget',flag:'',max:5},
])('unlocks the waiting supervisor on $status',async({status,flag,max})=>{
  const {run}=await launch([spawn('one',flag),spawn('two',flag),convene(['one','two'])],max);
  const finished=await runStatus(run.id,'done');
  expect(finished.waiting).toEqual([]);
  expect(finished.meetings[0]).toMatchObject({status,state:{conclusion:expect.any(String)}});
  if(status==='budget')expect(app.store.db.prepare('SELECT count(*) AS n FROM team_attempts').get()?.n).toBe(max);
},19000);

test('records a deadline outcome and removes the waiting dispatch without launching outside the deadline',async()=>{
  const gate=receipt('deadline-gate');
  const {run}=await launch([spawn('one','[meeting-hold='+gate+']'),spawn('two'),convene(['one','two'])]);
  await vi.waitFor(()=>{
    const speech=app.store.dispatches(run.id).find(dispatch=>dispatch.turn_kind==='discussion'&&dispatch.status==='running');
    expect(speech?.process_json).toBeTruthy();
  },wait);
  app.store.db.prepare('UPDATE team_activations SET deadline=? WHERE run_id=?').run(Date.now()-1,run.id);
  await writeFile(gate,'release');
  const stopped=await runStatus(run.id,'paused');
  expect(stopped.waiting).toEqual([]);
  expect(stopped.meetings[0].status).toBe('deadline');
  expect(app.store.dispatches(run.id).filter(dispatch=>dispatch.turn_kind==='discussion')).toHaveLength(1);
  expect(app.store.db.prepare('SELECT count(*) AS n FROM team_attempts').get()?.n).toBe(4);
},17000);

test('a suggested writable team needs affirmative approval and generates an independent reviewer',async()=>{
  await initArtifactRepo();
  const saved=await api('workflows','POST',{graph:linear('规划',agent('base','codex',{permission:'read-only'}))},201);
  const path='workflows/'+saved.id+'/planning';
  const session=await api(path,'POST',{driverCli:'codex'},201);
  await api(path+'/turns','POST',{sessionId:session.id,expectedRevision:session.revision,
    requestKey:'dynamic-suggestion',text:'修改代码并用动态团队验收'},202);
  const restated=await vi.waitFor(async()=>{
    const value=await api(path);
    expect(value.stage).toBe('awaiting_intent');
    return value;
  },wait);
  expect(restated.restatement.teamSuggestion.reason).toContain('招募');
  const input={sessionId:restated.id,expectedRevision:restated.revision,requestKey:'dynamic',
    overrides:{execution:'dynamic'},approval:{scope:'result-branch',roles:[]}};
  await api(path+'/confirm-intent','POST',input,422);
  const accepted=await api(path+'/confirm-intent','POST',{...input,approval:{...input.approval,teamWriter:'supervisor'}},202);
  const draft=accepted.session.draft;
  expect(draft.nodes.find((node:{id:string})=>node.id==='supervisor').team.permissionCeiling).toBe('workspace-write');
  expect(draft.nodes.find((node:{id:string})=>node.id==='review')).toMatchObject({permission:'read-only',inputs:[{source:'supervisor.artifact'}]});
  expect(draft.nodes.at(-1).deliver).toBe('supervisor.artifact');
  expect(versions(saved.id)).toBe(1);
},18000);
