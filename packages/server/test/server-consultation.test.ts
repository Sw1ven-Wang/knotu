import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { createRun } from '@weave/core';
import type { AgentNode } from '@weave/core';
import { startServer } from '../src/server.js';
import { agent, api, app, channel, directory, fixtureRoot, initArtifactRepo, launch, linear, replaceApp, runStatus, tool } from './server-fixture.js';

const ask=(to:string,extra:Record<string,unknown>={})=>tool('weave_ask',{to,question:'检查范围？',context:{scope:'tests'},...extra});
const asker=(prompt:string)=>agent('asker','codex',{permission:'read-only',prompt:'[node=asker] [consult-result] '+prompt});
const consultant=(cli:AgentNode['cli'],prompt='')=>agent('target',cli,{permission:'workspace-write',sessionPolicy:'persistent',
  workspace:'worktree',prompt:'[node=target] '+prompt});
const singleSlot=async()=>{
  await app.close();
  replaceApp(await startServer({workspace:directory,database:join(directory,'weave.sqlite'),port:0,maxCli:1}));
};

test.each([
  ['claude','',''],['codex','[consult-json]',''],['antigravity','',''],['antigravity','[consult-json]','[ask-json-to=target]'],
] as const)('consults in one CLI slot via %s %s and keeps the answer away from workflow routing',async(cli,mode,source)=>{
  await singleSlot();
  const node=consultant(cli,mode);
  const design=linear('只读咨询',asker(source||ask('target')));
  design.nodes.push(node);
  design.channels=[channel('asker','target',['ask'])];
  const run=await launch(design);
  const done=await runStatus(run.id,'done');
  expect(done.count).toBe(3);
  expect(done.consultations).toEqual([expect.objectContaining({from:'asker',to:'target',status:'done',
    result:{answer:'先检查测试与边界条件'}})]);
  expect(JSON.parse(done.outputs[0])).toEqual([expect.objectContaining({
    from:'target',status:'done',result:{answer:'先检查测试与边界条件'},
  })]);
  const turns=app.store.dispatches(run.id);
  expect(turns.map(turn=>turn.turn_kind)).toEqual(['workflow','delegate']);
  const result=done.consultations[0];
  const sessions=await api('workflows/'+run.workflowId+'/sessions/target');
  expect(sessions).toEqual([expect.objectContaining({id:result.sessionId,policy:'fresh',purpose:'consultation',
    canTakeOver:false,terminal:null,cwd:directory})]);
  const prompts=await api('dispatches/'+result.dispatchId+'/prompts');
  expect(prompts[0].sections).toContainEqual(expect.objectContaining({kind:'data',
    text:expect.stringContaining('"scope":"tests"')}));
  expect(app.store.db.prepare('SELECT * FROM artifacts WHERE run_id=?').all(run.id)).toEqual([]);
  expect(app.store.db.prepare('SELECT status,mode,delivered FROM delegations WHERE run_id=?').all(run.id))
    .toEqual([{status:'done',mode:'ask',delivered:1}]);
},16000);

test('consultation reads the parent worktree and an explicitly supplied file artifact',async()=>{
  await initArtifactRepo();
  const source=agent('source','codex',{permission:'workspace-write',workspace:'worktree',
    fields:[{name:'artifact',type:'artifact',artifactKind:'file'}],prompt:'[write=note.txt:report] [file-artifact]'});
  const caller=agent('caller','codex',{permission:'workspace-write',workspace:'worktree',
    inputs:[{name:'report',type:'artifact',source:'source.artifact',first:true,rework:true}],
    prompt:'[write=candidate.txt:candidate] '+tool('weave_ask',{to:'target',question:'检查候选',artifactInputs:['report']})});
  const target=consultant('codex','[consult-verify-checkout]');
  const flow=linear('检查候选',source,caller);
  flow.nodes.push(target);flow.channels=[channel('caller','target',['ask'])];
  const run=await launch(flow);
  const done=await runStatus(run.id,'done');
  expect(done.consultations[0]).toMatchObject({status:'done',result:{answer:'先检查测试与边界条件'}});
  const child=app.engine.sessions.get(done.consultations[0].sessionId);
  const parent=app.store.dispatches(run.id).find(item=>item.node_key==='caller')!;
  expect(child.cwd).toBe(app.engine.sessions.get(parent.session_id!).cwd);
},16000);

test('consultation strips test-review settings and does not read or consume a queued mailbox',async()=>{
  await singleSlot();
  const gate=join(fixtureRoot,'consultation-finish');
  const target=agent('target','codex',{permission:'read-only',reviewTests:true,workspace:'worktree',
    fields:[{name:'approved',type:'boolean'}],prompt:'[node=target] [consult-hold='+gate+']'});
  const design=linear('只读咨询',asker(ask('target')));
  design.nodes.push(target);
  design.channels=[channel('asker','target',['ask'])];
  const run=await launch(design);
  await vi.waitFor(async()=>{
    const current=await api('runs/'+run.id);
    expect(current.waitReasons.asker).toBe('ask');
    expect(current.consultations[0]?.status).toBe('running');
  },{timeout:7000});
  app.store.db.prepare("INSERT INTO mailbox(id,run_id,from_node,to_node,body,status,hop) VALUES (?,?,?,?,?,'queued',1)")
    .run('test-mail',run.id,'asker','target','私人邮箱标记');
  await writeFile(gate,'done');
  const done=await runStatus(run.id,'done');
  const consult=done.consultations[0];
  expect(JSON.stringify(await api('dispatches/'+consult.dispatchId+'/prompts'))).not.toContain('私人邮箱标记');
  expect(app.store.db.prepare("SELECT status FROM mailbox WHERE id='test-mail'").get()?.status).toBe('queued');
  expect(app.store.dispatches(run.id)).toHaveLength(2);
},15000);

test('ask-only permission cannot delegate and mixed modes charge one shared channel limit',async()=>{
  const design=linear('咨询权限',asker(ask('target')+ask('elsewhere',{expectError:'未声明'})+
    tool('weave_delegate',{to:'target',task:'执行',expectError:'不允许'})));
  design.nodes.push(consultant('codex'));
  design.channels=[channel('asker','target',['ask'],1)];
  const first=await launch(design);
  expect((await runStatus(first.id,'done')).consultations).toHaveLength(1);
  const mixed=linear('咨询与委托共用额度',asker(ask('target')+
    tool('weave_delegate',{to:'target',task:'执行',expectError:'上限',afterConsultation:false})));
  mixed.nodes.push(agent('target','codex',{permission:'read-only'}));
  mixed.channels=[channel('asker','target',['ask','delegate'],1)];
  const second=await launch(mixed);
  expect((await runStatus(second.id,'done')).consultations).toHaveLength(1);
  expect(app.store.db.prepare('SELECT mode FROM delegations WHERE run_id=?').all(second.id)).toEqual([{mode:'ask'}]);
},16000);

test('detects a mixed delegation/consultation cycle and the combined depth limit',async()=>{
  const call=(to:string)=>tool('weave_delegate',{to,task:'执行'});
  const design=linear('混合依赖',agent('a','codex',{permission:'read-only',prompt:'[node=a] '+call('b')}));
  design.nodes.push(
    agent('b','codex',{permission:'read-only',prompt:'[node=b] '+ask('a',{expectError:'委托环'})+call('c')}),
    agent('c','codex',{permission:'read-only',prompt:'[node=c] '+call('d')}),
    agent('d','codex',{permission:'read-only',prompt:'[node=d] '+ask('e',{expectError:'深度上限'})}),
    agent('e','codex',{permission:'read-only'}),
  );
  design.channels=[channel('a','b'),channel('b','c'),channel('c','d'),channel('b','a',['ask']),channel('d','e',['ask'])];
  const done=await runStatus((await launch(design)).id,'done',15000);
  expect(done.consultations).toEqual([]);
  expect(done.records.map((record:{output:string})=>record.output)).toEqual(expect.arrayContaining([
    expect.stringContaining('委托环'),expect.stringContaining('深度上限'),
  ]));
},19000);

test('bounded failed answers reach the parent, and three failures open the shared target fuse',async()=>{
  const design=linear('咨询熔断',asker(ask('target')+ask('target')+ask('target')+
    ask('target',{afterConsultation:true,expectError:'熔断'})));
  design.nodes.push(consultant('codex','[consult-invalid]'));
  design.channels=[channel('asker','target',['ask'],5)];
  const run=await launch(design);
  const done=await runStatus(run.id,'done',15000);
  expect(done.consultations).toHaveLength(3);
  for(const item of done.consultations){
    expect(item).toMatchObject({status:'failed',result:{error:expect.stringContaining('咨询 ID')}});
  }
  expect(done.records.map((record:{output:string})=>record.output)).toContainEqual(expect.stringContaining('熔断'));
},19000);

test('a supervisor can ask its own member and spends a team attempt for the independent answer',async()=>{
  await singleSlot();
  const memberFile=join(fixtureRoot,'recruited.json');
  const owner=agent('owner','codex',{permission:'read-only',team:{allowedClis:['codex'],maxAgents:2,maxConcurrent:1,
    budget:{maxDispatches:12,maxWallTimeSeconds:90}},prompt:'[node=owner] '+tool('weave_spawn',{
      toolArguments:{requestKey:'member',name:'成员',cli:'codex',prompt:'分析边界',task:'首个任务'},resultFile:memberFile,
    })+tool('weave_ask',{question:'接下来建议检查什么？',referenceFile:memberFile,referenceParam:'to',
      afterDelegation:true,afterConsultation:false})});
  const run=await launch(linear('团队咨询',owner));
  const done=await runStatus(run.id,'done',18000);
  const item=done.consultations[0];
  expect(item?.status).toBe('done');
  const ownTurn=app.store.dispatch(item.dispatchId)!;
  expect(ownTurn.team_id).toBeTruthy();
  expect(app.store.db.prepare('SELECT count(*) AS n FROM team_attempts WHERE dispatch_id=?').get(item.dispatchId)?.n).toBe(1);
  expect(app.store.db.prepare('SELECT team_reserved FROM delegations WHERE id=?').get(item.id)?.team_reserved).toBe(0);
  expect(app.store.db.prepare('SELECT purpose FROM agent_sessions WHERE run_id=? AND node_key=? ORDER BY rowid')
    .all(run.id,item.to)).toEqual([{purpose:'workflow'},{purpose:'consultation'}]);
},22000);

test('counts an admitted ask once in the shared Run communication budget',()=>{
  const source=asker('[node=source]');
  const design=linear('通信额度',source);
  design.nodes.push(consultant('codex'));
  design.channels=[channel('asker','target',['ask'],100)];
  const saved=app.store.saveWorkflow(design,'budget-test',true);
  const now=app.store.timestamp();
  app.store.db.prepare("INSERT INTO runs(id,workflow_id,workflow_version_id,status,state_json,started_at) VALUES ('r',?,?,'running',?,?)")
    .run(saved.id,saved.versionId,JSON.stringify(createRun(design)),now);
  app.store.db.prepare("INSERT INTO dispatches(id,run_id,token_id,node_key,attempt,status,started_at) VALUES ('d','r','1','asker',1,'running',?)")
    .run(now);
  const seed=app.store.db.prepare("INSERT INTO delegations(id,run_id,parent_dispatch_id,from_node,to_node,task_json,status) VALUES (?,'r','d','x','y','{}','done')");
  for(let i=0;i<99;i++)seed.run('old-'+i);
  expect(app.engine.channels.hasBudget('r')).toBe(true);
  const dispatch=app.store.dispatch('d')!;
  expect(app.engine.channels.add(design,dispatch,'ask',{to:'target',question:'还可问一次？'},0)).toMatchObject({askId:expect.any(String)});
  expect(app.engine.channels.hasBudget('r')).toBe(false);
  expect(app.engine.channels.add(design,dispatch,'ask',{to:'target',question:'超出运行预算？'},0)).toMatchObject({error:expect.stringContaining('Run 通信')});
  expect(app.store.db.prepare('SELECT count(*) n FROM delegations WHERE run_id=? AND mode=?').get('r','ask')?.n).toBe(1);
});

test('rejects attempts by one team activation to consult the previous activation’s member',()=>{
  const owner=agent('owner','codex',{permission:'read-only',team:{allowedClis:['codex'],maxAgents:2,maxConcurrent:1,
    budget:{maxDispatches:12,maxWallTimeSeconds:90}}});
  const design=linear('咨询范围',owner);
  const saved=app.store.saveWorkflow(design,'team-scope',true), now=app.store.timestamp();
  app.store.db.prepare("INSERT INTO runs(id,workflow_id,workflow_version_id,status,state_json,started_at) VALUES ('r',?,?,'running',?,?)")
    .run(saved.id,saved.versionId,JSON.stringify(createRun(design)),now);
  for(const id of ['first','second']){
    const team=app.engine.supervisors.bind('r',owner,id);
    app.store.db.prepare("INSERT INTO dispatches(id,run_id,token_id,node_key,attempt,status,started_at,team_id) VALUES (?,'r',?,'owner',1,'running',?,?)")
      .run(id,id,now,team);
  }
  const first=app.store.dispatch('first')!, second=app.store.dispatch('second')!;
  const recruited=app.engine.supervisors.spawn(design,first,owner,{
    requestKey:'new',name:'成员',cli:'codex',prompt:'提供建议',task:'首个任务',
  },to=>app.engine.channels.add(design,first,'delegate',{to,task:'首个任务'},0));
  expect(recruited).toMatchObject({memberId:expect.any(String)});
  expect(app.engine.channels.add(design,second,'ask',{to:recruited.memberId,question:'可以回答吗？'},0))
    .toMatchObject({error:expect.stringContaining('本次')});
  expect(app.store.db.prepare("SELECT count(*) n FROM delegations WHERE mode='ask'").get()?.n).toBe(0);
});

test('quota during the parent continuation preserves its answer and its original dispatch',async()=>{
  await singleSlot();
  const design=linear('咨询续接额度',asker(ask('target')+' [consult-quota='+join(fixtureRoot,'quota')+']'));
  design.nodes.push(consultant('codex','[consult-json]'));
  design.channels=[channel('asker','target',['ask'])];
  const run=await launch(design);
  const paused=await runStatus(run.id,'paused');
  expect(paused.quotaPaused).toBe(true);
  expect(paused.waitReasons.asker).toBe('ask');
  expect(paused.consultations[0].result.answer).toBe('先检查测试与边界条件');
  const done=await runStatus(run.id,'done');
  expect(JSON.parse(done.outputs[0])[0].result.answer).toBe('先检查测试与边界条件');
  expect(app.store.dispatches(run.id).map(row=>row.turn_kind)).toEqual(['workflow','delegate']);
},16000);
