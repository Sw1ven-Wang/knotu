import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import type { AgentNode } from '@knotu/core';
import { startServer } from '../src/server.js';
import { agent, api, app, directory, end, fixtureRoot, graph, initArtifactRepo, launch, linear, link, replaceApp, runStatus, start } from './server-fixture.js';

function asker(cli:AgentNode['cli']='codex',trigger='[ask-user=mcp]',enabled=true){
  return agent('asker',cli,{permission:'read-only',sessionPolicy:'fresh',allowAskUser:enabled,prompt:'[node=asker] '+trigger});
}
async function question(id:string,sequence=1){
  return vi.waitFor(async()=>{
    const view=await api('runs/'+id);
    const record=view.interactions.find((item:{kind:string;status:string;sequence:number})=>
      item.kind==='question'&&item.status==='open'&&item.sequence===sequence);
    expect(record,JSON.stringify(view.records)).toBeDefined();
    return record;
  },{timeout:6500,interval:30});
}
function answer(runId:string,item:{id:string;revision:number},text:string,status=200){
  return api('runs/'+runId+'/interactions/'+item.id,'POST',{expectedRevision:item.revision,answer:text},status);
}
async function waiting(id:string,dispatchId:string){
  await vi.waitFor(()=>{
    expect(app.store.dispatch(dispatchId)).toMatchObject({run_id:id,status:'waiting',wait_reason:'human',process_clean:1});
  },{timeout:6500});
}
async function reopen(crash=false){
  await app.close({crash});
  replaceApp(await startServer({workspace:directory,database:join(directory,'knotu.sqlite'),port:0,maxCli:1,quotaDelayMs:1000}));
}

test.each([['codex','mcp'],['claude','mcp'],['antigravity','fallback'],['antigravity','json'],['codex','json']] as const)(
  'asks through %s %s and continues the same native session with structured answer data',async(cli,mode)=>{
    const run=await launch(linear('向人提问',asker(cli,'[ask-user='+mode+']')));
    const item=await question(run.id);
    expect(item.snapshot).toMatchObject({question:'需要审查哪个目录？',options:['只看测试','全项目']});
    await waiting(run.id,item.dispatchId);
    const native=app.engine.sessions.get(item.sessionId).cli_session_id;
    const text='只看测试\n<example>';
    await answer(run.id,item,text);
    const done=await runStatus(run.id,'done');
    expect(done.outputs).toEqual([text]);
    expect(app.store.dispatches(run.id)).toHaveLength(1);
    expect(app.engine.sessions.get(item.sessionId).cli_session_id).toBe(native);
    expect(app.store.db.prepare('SELECT handed_off_at,consumed_at FROM human_requests WHERE id=?').get(item.id))
      .toMatchObject({handed_off_at:expect.any(String),consumed_at:expect.any(String)});
  },12000,
);

test('accepts an early answer once and blocks further tools in the referring turn',async()=>{
  const barrier=join(fixtureRoot,'first-turn');
  const run=await launch(linear('提前回答',asker('codex','[ask-user=mcp] [ask-double] [ask-hold='+barrier+']')));
  const item=await question(run.id);
  expect(app.store.dispatch(item.dispatchId)?.status).toBe('running');
  await answer(run.id,item,' '.repeat(3001),400);
  const duplicates=await Promise.all([answer(run.id,item,'全项目'),answer(run.id,item,'全项目')]);
  expect(duplicates[0]).toEqual(duplicates[1]);
  await answer(run.id,item,'不同答案',409);
  expect(app.store.dispatch(item.dispatchId)?.status).toBe('running');
  expect(app.store.db.prepare('SELECT 1 FROM submissions WHERE dispatch_id=?').get(item.dispatchId)).toBeUndefined();
  await writeFile(barrier,'done');
  expect((await runStatus(run.id,'done')).outputs).toEqual(['全项目']);
},12000);

test.skipIf(process.platform==='win32')('resumes a Codex question when project instructions are a symlink',async()=>{
  await initArtifactRepo();
  await writeFile(join(directory,'AGENTS.md'),'Fixture instructions');
  await symlink('AGENTS.md',join(directory,'CLAUDE.md'));
  const run=await launch(linear('链接配置续接',asker()));
  const item=await question(run.id);
  await waiting(run.id,item.dispatchId);
  const native=app.engine.sessions.get(item.sessionId).cli_session_id;
  await answer(run.id,item,'只看测试');
  expect(await runStatus(run.id,'done')).toMatchObject({outputs:['只看测试']});
  expect(app.engine.sessions.get(item.sessionId).cli_session_id).toBe(native);
},12000);

test.skipIf(process.platform==='win32')('resumes the original session in restricted mode after an external link appears',async()=>{
  await initArtifactRepo();
  const run=await launch(linear('受限续接',asker()));
  const item=await question(run.id);
  await waiting(run.id,item.dispatchId);
  const native=app.engine.sessions.get(item.sessionId).cli_session_id;
  await symlink('../outside',join(directory,'CLAUDE.md'));
  await answer(run.id,item,'只看测试');
  const done=await runStatus(run.id,'done');
  expect(done.outputs).toEqual(['只看测试']);
  expect(done.projectConfigWarning).toContain('CLAUDE.md');
  expect(app.engine.sessions.get(item.sessionId).cli_session_id).toBe(native);
},12000);

test('keeps ignored local project settings trusted through a user question and native resume',async()=>{
  await initArtifactRepo();
  await mkdir(join(directory,'.claude'));
  await writeFile(join(directory,'.git','info','exclude'),'/.claude/settings.local.json\n');
  await writeFile(join(directory,'.claude','settings.local.json'),'{}');
  const run=await launch(linear('本地配置续接',asker('codex','[ask-user=mcp] [assert-trusted-config]')));
  const item=await question(run.id);
  await waiting(run.id,item.dispatchId);
  const native=app.engine.sessions.get(item.sessionId).cli_session_id;
  await answer(run.id,item,'只看测试');
  expect(await runStatus(run.id,'done')).toMatchObject({outputs:['只看测试']});
  expect(app.engine.sessions.get(item.sessionId).cli_session_id).toBe(native);
  expect(app.engine.view(run.id).projectConfigWarning).toBeUndefined();
},12000);

test('permits sequential questions and caps them at three per token even after native continuations',async()=>{
  const run=await launch(linear('三问上限',asker('codex','[ask-user=mcp:4]')));
  const first=await question(run.id);
  await answer(run.id,first,'一');
  const second=await question(run.id,2);
  expect(second).toMatchObject({dispatchId:first.dispatchId,sessionId:first.sessionId,tokenId:first.tokenId});
  await answer(run.id,second,'二');
  const third=await question(run.id,3);
  await answer(run.id,third,'三');
  const done=await runStatus(run.id,'done');
  expect(done.outputs).toEqual(['三']);
  expect(done.interactions).toHaveLength(3);
},12000);

test('neither a disabled workflow node nor a delegated copy can use the question tool',async()=>{
  const disabled=await launch(linear('关闭提问',asker('codex','[ask-user=denied]',false)));
  expect((await runStatus(disabled.id,'done')).interactions).toEqual([]);
  const delegateMarker='[tool='+Buffer.from(JSON.stringify({name:'knotu_delegate',to:'asker',task:'查询'})).toString('base64url')+']';
  const delegator=agent('caller','codex',{permission:'read-only',prompt:'[node=caller] '+delegateMarker});
  const target=asker('codex','[ask-user=denied]');
  const run=await launch({...linear('委托禁用提问',delegator),nodes:[start,delegator,target,end],
    channels:[{id:'ask-as-delegate',from:'caller',to:'asker',kinds:['delegate'],maxCalls:1}]});
  expect((await runStatus(run.id,'done')).interactions).toEqual([]);
},12000);

test('clean questions survive pause and restart and reject late answers after termination',async()=>{
  const run=await launch(linear('等待后重启',asker()));
  const item=await question(run.id);
  await waiting(run.id,item.dispatchId);
  await api('runs/'+run.id+'/pause','POST');
  await api('runs/'+run.id+'/continue','POST',{});
  await reopen(true);
  expect((await runStatus(run.id,'paused')).interactions[0]).toMatchObject({id:item.id,status:'open',sessionId:item.sessionId});
  await api('runs/'+run.id+'/continue','POST',{});
  await waiting(run.id,item.dispatchId);
  await api('runs/'+run.id+'/pause','POST');
  const done=await api('runs/'+run.id+'/terminate','POST',{});
  expect(done.interactions[0]).toMatchObject({id:item.id,status:'cancelled'});
  await answer(run.id,item,'迟到',409);
},12000);

test('records a paused answer and exposes pending counts across the workflow and run lists',async()=>{
  const run=await launch(linear('暂停后保存回答',asker()));
  const item=await question(run.id);
  await waiting(run.id,item.dispatchId);
  const native=app.engine.sessions.get(item.sessionId).cli_session_id;
  expect(await api('workflows')).toContainEqual(expect.objectContaining({id:run.workflowId,waitingAnswers:1}));
  await api('runs/'+run.id+'/pause','POST');
  expect(await api('workflows/'+run.workflowId+'/runs')).toContainEqual(expect.objectContaining({
    id:run.id,status:'paused',waitingAnswers:1,
  }));
  expect((await api('runs/'+run.id)).interactions[0].answerable).toBe(true);
  await answer(run.id,item,'全项目');
  expect((await api('runs/'+run.id)).status).toBe('paused');
  expect(await api('workflows')).toContainEqual(expect.objectContaining({id:run.workflowId,waitingAnswers:0}));
  await reopen(true);
  await api('runs/'+run.id+'/continue','POST',{});
  expect(await runStatus(run.id,'done')).toMatchObject({outputs:['全项目']});
  expect(app.engine.sessions.get(item.sessionId).cli_session_id).toBe(native);
},12000);

test('continues and answers a clean paused question in the original native session',async()=>{
  const run=await launch(linear('继续并回答',asker()));
  const item=await question(run.id);
  await waiting(run.id,item.dispatchId);
  const native=app.engine.sessions.get(item.sessionId).cli_session_id;
  await api('runs/'+run.id+'/pause','POST');
  await api('runs/'+run.id+'/interactions/'+item.id,'POST',{
    expectedRevision:item.revision,answer:'只看测试',resume:true,
  });
  expect(await runStatus(run.id,'done')).toMatchObject({outputs:['只看测试']});
  expect(app.engine.sessions.get(item.sessionId).cli_session_id).toBe(native);
},12000);

test('an answer received before a crash is replayed only once the operator retries the interrupted handoff',async()=>{
  const barrier=join(fixtureRoot,'ask-crash');
  const run=await launch(linear('回答后中断',asker('codex','[ask-user=mcp] [ask-hold='+barrier+']')));
  const item=await question(run.id);
  await answer(run.id,item,'等待显式重试');
  expect(app.store.dispatch(item.dispatchId)?.status).toBe('running');
  const native=app.engine.sessions.get(item.sessionId).cli_session_id!;
  await vi.waitFor(async()=>{
    const history=await readFile(join(fixtureRoot,'.fake-sessions',native),'utf8');
    expect(history).toContain('[ask-user=mcp]');
  });
  await reopen(true);
  expect((await runStatus(run.id,'paused')).interrupted).toContainEqual(expect.objectContaining({id:item.dispatchId}));
  await api('runs/'+run.id+'/continue','POST',{},409);
  await api('runs/'+run.id+'/retry/'+item.dispatchId,'POST',{});
  await vi.waitFor(async()=>{
    const view=await api('runs/'+run.id);
    expect(view.status,view.reason).toBe('done');
    expect(view.outputs).toEqual(['等待显式重试']);
  },{timeout:9000});
  expect(app.store.dispatches(run.id)).toHaveLength(1);
},14000);

test.each(['pipeline','serial'] as const)('preserves %s scheduling with one CLI slot while waiting',async dispatch=>{
  await reopen();
  const worker=agent('worker','codex',{permission:'read-only'});
  const run=await launch({...graph('提问与并行',[start,asker(),worker,end],
    [link('start','asker'),link('start','worker'),link('asker','end'),link('worker','end')]),dispatch});
  const item=await question(run.id);
  await waiting(run.id,item.dispatchId);
  if(dispatch==='serial')expect(app.store.dispatches(run.id)).toHaveLength(1);
  else await vi.waitFor(()=>expect(app.store.dispatches(run.id).find(turn=>turn.node_key==='worker')?.status).toBe('done'),{timeout:7000});
  await answer(run.id,item,'全项目');
  expect((await runStatus(run.id,'done')).outputs).toHaveLength(2);
},12000);

test('first finish cancels an unanswered question and its reserved session',async()=>{
  const worker=agent('worker','codex',{permission:'read-only',prompt:'[node=worker] [delay=900]'});
  const run=await launch(graph('抢先结束',[start,asker(),worker,{...end,type:'end',finish:'first'}],
    [link('start','asker'),link('start','worker'),link('asker','end'),link('worker','end')]));
  const item=await question(run.id);
  await runStatus(run.id,'done');
  expect(app.store.dispatch(item.dispatchId)?.status).toBe('cancelled');
  await answer(run.id,item,'已结束',409);
},12000);

test('quota continuation cannot answer a waiting question on a parallel branch',async()=>{
  await reopen();
  const worker=agent('worker','codex',{permission:'read-only',prompt:'[quota-once='+join(fixtureRoot,'question-quota')+']'});
  const run=await launch(graph('提问与额度',[start,asker(),worker,end],
    [link('start','asker'),link('start','worker'),link('asker','end'),link('worker','end')]));
  const item=await question(run.id);
  const paused=await runStatus(run.id,'paused');
  expect(paused.quotaPaused).toBe(true);
  expect(paused.interactions[0]).toMatchObject({id:item.id,status:'open',answer:null});
  await answer(run.id,item,'额度期间');
  expect((await api('runs/'+run.id)).interactions[0]).toMatchObject({id:item.id,status:'resolved',answer:{answer:'额度期间'}});
  expect((await runStatus(run.id,'done')).outputs).toContain('额度期间');
},14000);

test('scrubs known credentials from persisted answers, run views and the resumed prompt',async()=>{
  const secret='knotu-inert-human-secret';
  app.store.observationSecrets=()=>[secret];
  const run=await launch(linear('回答脱敏',asker()));
  const item=await question(run.id);
  await waiting(run.id,item.dispatchId);
  const received=await answer(run.id,item,'检查 '+secret);
  expect(received.answer.answer).toBe('检查 [已隐藏]');
  const done=await runStatus(run.id,'done');
  expect(done.outputs).toEqual(['检查 [已隐藏]']);
  expect(JSON.stringify(done)).not.toContain(secret);
  expect(app.store.db.prepare('SELECT answer_json FROM human_requests WHERE id=?').get(item.id)?.answer_json)
    .toBe(JSON.stringify({answer:'检查 [已隐藏]'}));
  const prompts=await api('dispatches/'+item.dispatchId+'/prompts');
  expect(JSON.stringify(prompts)).not.toContain(secret);
  expect(JSON.stringify(prompts)).toContain('[已隐藏]');
},12000);
