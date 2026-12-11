import { isWindows } from './platform-skips.js';
import { readFile,writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect,test,vi } from 'vitest';
import type { AgentNode, Graph, TeamPolicy } from '@knotu/core';
import { startServer } from '../src/server.js';
import { agent,api,app,directory,fixtureRoot,linear,link,replaceApp,runStatus,tool } from './server-fixture.js';

const policy:TeamPolicy={allowedClis:['codex','claude'],maxConcurrent:1,maxAgents:2,
  budget:{maxDispatches:12,maxWallTimeSeconds:25}};
const supervisor=(id:string,prompt:string,team=policy)=>agent(id,'codex',{team,permission:'read-only',
  prompt:'[node='+id+'] '+prompt});
const receipt=(id:string)=>join(fixtureRoot,id+'.json');
const recruit=(requestKey:string,extra:Record<string,unknown>={})=>{
  const {resultFile,expectError,afterDelegation,allowEither,roundOnly,...overrides}=extra;
  return tool('knotu_spawn',{resultFile,expectError,afterDelegation,allowEither,roundOnly,toolArguments:{
    requestKey,name:'只读助手',cli:'codex',prompt:'[node='+requestKey+']',task:'检查资料并给出摘要',...overrides,
  }});
};
const memberRows=(runId:string)=>app.store.db.prepare('SELECT * FROM run_members WHERE run_id=? ORDER BY rowid').all(runId);
const jobs=(runId:string)=>app.store.db.prepare('SELECT * FROM delegations WHERE run_id=? ORDER BY rowid').all(runId);
const attempts=()=>app.store.db.prepare('SELECT * FROM team_attempts ORDER BY id').all();
const waitFor=()=>({timeout:8000,interval:25});

async function restart() {
  replaceApp(await startServer({workspace:directory,database:join(directory,'knotu.sqlite'),port:0,maxCli:1}));
}
async function singleSlot() {await app.close();await restart()}
async function launchTeam(graph:Graph) {
  const saved=await api('workflows','POST',{graph},201);
  const run=await api('workflows/'+saved.id+'/runs','POST',undefined,201);
  return {saved,run};
}
async function workflowRetry(runId:string) {
  const frozen=await api('runs/'+runId);
  expect(frozen.status).toBe('paused');
  const parent=frozen.interrupted.find((item:{turn_kind:string})=>item.turn_kind==='workflow');
  await api('runs/'+runId+'/retry/'+parent.id,'POST',{});
}

test('dispatches two read-only members under one slot and resumes the same frozen flow token',async()=>{
  await singleSlot();
  const {run,saved}=await launchTeam(linear('团队',supervisor('lead',[
    recruit('alpha',{resultFile:receipt('alpha')}),
    recruit('alpha',{resultFile:receipt('replay')}),
    recruit('alpha',{task:'不同任务',expectError:'已绑定'}),
    recruit('beta',{cli:'claude',prompt:'[node=beta] [team-data]'}),
    tool('knotu_send',{referenceFile:receipt('alpha'),body:'附加信息'}),
    tool('knotu_delegate',{referenceFile:receipt('alpha'),task:'再补一份只读摘要'}),
  ].join(' '))));
  const frozen=app.store.workflow(saved.id).graph_json;
  const finished=await runStatus(run.id,'done');
  expect(app.store.workflow(saved.id).graph_json).toBe(frozen);
  expect(finished.count).toBe(3);
  expect(memberRows(run.id)).toHaveLength(2);
  expect(await readFile(receipt('alpha'),'utf8')).toBe(await readFile(receipt('replay'),'utf8'));
  const results=jobs(run.id);
  expect(results).toHaveLength(3);
  for(const job of results)expect(job).toMatchObject({status:'done',delivered:1});
  expect(results.every(job=>JSON.parse(String(job.result_json)).output.summary)).toBe(true);
  expect(results.some(job=>JSON.parse(String(job.result_json)).output.data?.from==='beta')).toBe(true);
  expect(attempts()).toHaveLength(5);
  expect(attempts().some(attempt=>attempt.input_tokens===5)).toBe(true);
  expect(app.store.dispatches(run.id).filter(dispatch=>dispatch.turn_kind==='workflow')).toHaveLength(1);
  expect(app.store.db.prepare('SELECT status FROM mailbox WHERE run_id=?').get(run.id)?.status).toBe('delivered');
},15000);

test('rejects disallowed requests, member escalation and cross-supervisor access',async()=>{
  await singleSlot();
  await api('settings/clis','PUT',{cli:'claude',enabled:false});
  const {run}=await launchTeam(linear('团队隔离',supervisor('first',[
    recruit('write',{permission:'full',expectError:'只读'}),
    recruit('writable',{permission:'workspace-write',expectError:'只读'}),
    recruit('disabled',{cli:'claude',expectError:'已停用'}),
    recruit('persistent',{sessionPolicy:'persistent',expectError:'未知参数'}),
    recruit('empty',{task:'',expectError:'需要'}),
    recruit('large',{prompt:'x'.repeat(12001),expectError:'上限'}),
    recruit('child',{prompt:'[node=child] '+recruit('nested',{expectError:'不允许调用'})+' '+
      tool('knotu_submit',{fields:{summary:'摘要',approved:true},expectError:'成员只可提交'}),resultFile:receipt('owned')}),
  ].join(' ')),supervisor('second',[
    tool('knotu_delegate',{referenceFile:receipt('owned'),task:'检查',expectError:'不是本次主管'}),
    tool('knotu_send',{referenceFile:receipt('owned'),body:'检查',expectError:'不是本次主管'}),
    tool('knotu_dismiss',{referenceFile:receipt('owned'),referenceParam:'memberId',expectError:'不是本次主管'}),
  ].join(' '))));
  await runStatus(run.id,'done');
  expect(memberRows(run.id)).toHaveLength(1);
  expect(jobs(run.id)).toHaveLength(1);
  expect(jobs(run.id)[0].status).toBe('done');
  expect(app.store.db.prepare('SELECT count(*) AS n FROM artifact_reviews WHERE run_id=?').get(run.id)?.n).toBe(0);
},15000);

test('rejects busy dismissal and counts dismissed members toward the run total',async()=>{
  await singleSlot();
  const {run}=await launchTeam(linear('累计',supervisor('lead',[
    recruit('only',{resultFile:receipt('only')}),
    tool('knotu_dismiss',{referenceFile:receipt('only'),referenceParam:'memberId',expectError:'在途'}),
    tool('knotu_dismiss',{referenceFile:receipt('only'),referenceParam:'memberId',afterDelegation:true}),
    recruit('next',{afterDelegation:true,expectError:'累计招募上限'}),
  ].join(' '),{...policy,maxAgents:1})));
  await runStatus(run.id,'done');
  expect(memberRows(run.id)).toMatchObject([{status:'dismissed'}]);
  expect(jobs(run.id)).toHaveLength(1);
});

test('serializes concurrent requests for the last member and uses one submit-only final turn',async()=>{
  await singleSlot();
  const {run}=await launchTeam(linear('预算',supervisor('lead','[parallel-tools] [remind] '+[
    recruit('one',{resultFile:receipt('one'),allowEither:true}),
    recruit('two',{resultFile:receipt('two'),allowEither:true}),
    recruit('after',{afterDelegation:true,expectError:'不允许调用'}),
  ].join(' '),{...policy,maxAgents:1,budget:{...policy.budget,maxDispatches:3}})));
  await runStatus(run.id,'done',isWindows?22000:11000);
  expect(memberRows(run.id)).toHaveLength(1);
  expect(jobs(run.id)).toHaveLength(1);
  expect(attempts().map(row=>row.final)).toEqual([0,0,1]);
  const owner=app.store.dispatches(run.id).find(item=>item.turn_kind==='workflow')!;
  const events=await api('dispatches/'+owner.id+'/events');
  expect(events.some((item:{event:{text?:string}})=>item.event.text?.startsWith('提交提醒 1/2'))).toBe(true);
  const outcomes=await Promise.all(['one','two'].map(id=>readFile(receipt(id),'utf8')));
  expect(outcomes.filter(outcome=>outcome.includes('delegationId'))).toHaveLength(1);
  expect(outcomes.filter(outcome=>outcome.includes('累计招募上限'))).toHaveLength(1);
},isWindows?30000:undefined);

test('marks the team dispatch budget exhausted when a queued delegation holds the last reservation',async()=>{
  await singleSlot();
  const gate=receipt('allow-delegation');
  const prompt=recruit('member')+' [after-tools='+gate+']';
  const {run}=await launchTeam(linear('预算预留',supervisor('lead',prompt,{...policy,budget:{...policy.budget,maxDispatches:3}})));
  await vi.waitFor(async()=>{
    expect((await api('runs/'+run.id)).teams).toMatchObject([
      {ownerNode:'lead',dispatches:1,reserved:1,maxDispatches:3,exhausted:'dispatches'},
    ]);
  },waitFor());
  await writeFile(gate,'ready');
  await runStatus(run.id,'done');
},15000);

test.each(['queued','result'])('recovers without repeating a completed or unstarted member after the %s boundary',async boundary=>{
  await singleSlot();
  const prompt=recruit('member',{resultFile:receipt('member')})+(boundary==='queued'?' [after-tools='+receipt('never')+']':'');
  if(boundary==='result'){
    const pending=app.engine.channels.pending.bind(app.engine.channels);
    vi.spyOn(app.engine.channels,'pending').mockImplementation(id=>{
      const dispatch=app.store.dispatch(id);
      return pending(id)||Boolean(dispatch?.turn_kind==='workflow'&&dispatch.status==='waiting'&&jobs(dispatch.run_id).some(job=>job.status==='done'));
    });
  }
  const {run}=await launchTeam(linear('重启',supervisor('lead',prompt)));
  const expected=boundary==='queued'?'queued':'done';
  await vi.waitFor(()=>expect(jobs(run.id)).toMatchObject([{status:expected,delivered:0}]),waitFor());
  const original=jobs(run.id)[0];
  if(boundary==='queued')expect(original.child_dispatch_id).toBeNull();
  await app.close({crash:true});
  await restart();
  expect(jobs(run.id)).toMatchObject([{id:original.id,status:expected,delivered:0}]);
  expect(app.store.run(run.id).status).toBe('paused');
  await workflowRetry(run.id);
  await runStatus(run.id,'done',isWindows?22000:11000);
  expect(jobs(run.id)).toMatchObject([{id:original.id,status:'done',delivered:1}]);
  expect(memberRows(run.id)).toHaveLength(1);
  const executions=app.store.dispatches(run.id).filter(item=>item.turn_kind==='delegate');
  expect(executions.map(dispatch=>dispatch.token_id)).toEqual([original.id]);
  if(boundary==='result')expect(executions[0].id).toBe(original.child_dispatch_id);
},isWindows?35000:15000);

test('pauses active work when its active time is exhausted and rejects invalid team policies',async()=>{
  await singleSlot();
  const invalid=linear('不支持权限',supervisor('lead','',{...policy,permissionCeiling:'full'} as unknown as TeamPolicy));
  await api('workflows','POST',{graph:invalid},422);
  const {run}=await launchTeam(linear('截止',supervisor('lead','[delay=2500]',{
    ...policy,budget:{...policy.budget,maxWallTimeSeconds:1},
  })));
  const state=await runStatus(run.id,'paused');
  expect(state.reason).toContain('活跃时长');
  expect(state.teams[0].dispatches).toBe(1);
  expect(app.store.dispatches(run.id)).toHaveLength(1);
});

test('accounts for a message wake on the existing dynamic member session',async()=>{
  const after=receipt('mail-delivered');
  const prompt=[recruit('mail',{resultFile:receipt('mail')}),
    tool('knotu_send',{referenceFile:receipt('mail'),body:'记录这条跟进信息',afterDelegation:true}),
    '[after-resume-tools='+after+']'].join(' ');
  const {run}=await launchTeam(linear('消息唤醒',supervisor('lead',prompt)));
  await vi.waitFor(()=>expect(app.store.dispatches(run.id).filter(d=>d.turn_kind==='message'))
    .toMatchObject([{status:'done',node_key:memberRows(run.id)[0]?.member_id}]),waitFor());
  await writeFile(after,'done');
  await runStatus(run.id,'done');
  const [member,wake]=app.store.dispatches(run.id).filter(d=>d.turn_kind!=='workflow');
  expect(wake.session_id).toBe(member.session_id);
  expect(attempts()).toHaveLength(4);
});

test('after cancellation explicitly retries the same member task with a separate attempt',async()=>{
  await singleSlot();
  const gate=receipt('child-gate');
  const {run}=await launchTeam(linear('显式重试',supervisor('lead',recruit('child',{prompt:'[node=child] [wait-for='+gate+']'}))));
  await vi.waitFor(()=>expect(app.store.dispatches(run.id).filter(d=>d.turn_kind==='delegate')).toMatchObject([{status:'running'}]),waitFor());
  const original=jobs(run.id)[0];
  await api('runs/'+run.id+'/pause','POST');
  expect(jobs(run.id)[0]).toMatchObject({id:original.id,status:'interrupted'});
  await writeFile(gate,'ready');
  await api('runs/'+run.id+'/continue','POST',{});
  await runStatus(run.id,'done');
  expect(jobs(run.id)).toMatchObject([{id:original.id,status:'done'}]);
  expect(app.store.dispatches(run.id).filter(d=>d.turn_kind==='delegate')).toMatchObject([
    {token_id:original.id,attempt:1,status:'cancelled'},{token_id:original.id,attempt:2,status:'done'},
  ]);
  expect(memberRows(run.id)).toHaveLength(1);
},15000);

test('a second loop activation cannot use the first team and receives its own roster quota',async()=>{
  await singleSlot();
  const memberId=receipt('previous-round');
  const node={...supervisor('lead',[
    recruit('same',{resultFile:memberId,roundOnly:1}),
    tool('knotu_delegate',{referenceFile:memberId,task:'查看资料',roundOnly:2,expectError:'不是本次主管'}),
    recruit('same',{roundOnly:2}),
  ].join(' '),{...policy,maxAgents:1}),fields:[{name:'result',type:'string'},{name:'ready',type:'boolean'}] as AgentNode['fields']};
  const design=linear('按轮隔离',node);
  design.nodes.push({id:'again',type:'loop',name:'返工',maxReworks:1});
  design.edges=[link('start','lead'),link('lead','again',{op:'equals',field:'ready',value:'false'}),
    link('again','lead'),link('lead','end',{op:'equals',field:'ready',value:'true'})];
  const {run}=await launchTeam(design);
  const view=await runStatus(run.id,'done');
  expect(view.teams).toHaveLength(1);
  expect(app.store.db.prepare('SELECT id FROM team_activations WHERE run_id=?').all(run.id)).toHaveLength(2);
  expect(view.teams[0].dispatches).toBe(6);
  expect(memberRows(run.id)).toHaveLength(2);
  expect(jobs(run.id)).toHaveLength(2);
},15000);

test('freezes active time across a long pause and a service restart',async()=>{
  await singleSlot();
  const gate=receipt('ready');
  const {run}=await launchTeam(linear('暂停耗时',supervisor('lead','[delay=300] [fail-until='+gate+']')));
  const paused=await runStatus(run.id,'paused');
  const charged=paused.teams[0].activeElapsedMs;
  expect(charged).toBeGreaterThan(250);
  await app.close();
  const now=Date.now;
  const clock=vi.spyOn(Date,'now').mockImplementation(()=>now()+60000);
  try{
    await restart();
    expect((await api('runs/'+run.id)).teams[0].activeElapsedMs).toBe(charged);
  }finally{clock.mockRestore();}
  await writeFile(gate,'available');
  await api('runs/'+run.id+'/continue','POST',{});
  expect((await runStatus(run.id,'done')).teams[0].remainingMs).toBeGreaterThan(0);
},15000);

test('preserves queued jobs on active time exhaustion and audits explicit extension',async()=>{
  await singleSlot();
  const {run}=await launchTeam(linear('保留委托',supervisor('lead',[
    recruit('slow',{prompt:'[node=slow] [persist-session-on-start] [delay=2600]'}),recruit('queued'),
  ].join(' '),{...policy,budget:{...policy.budget,maxWallTimeSeconds:2}})));
  const paused=await runStatus(run.id,'paused');
  expect(paused.reason).toContain('活跃时长');
  const before=jobs(run.id);
  expect(before.map(job=>job.status)).toEqual(['interrupted','queued']);
  expect(before[1].child_dispatch_id).toBeNull();
  const sessionId=app.store.dispatch(String(before[0].child_dispatch_id))!.session_id!;
  const native=app.engine.sessions.get(sessionId).cli_session_id;
  expect(native).toBeTruthy();
  await api('runs/'+run.id+'/continue','POST',{teamBudget:{ownerNode:'lead',addWallTimeSeconds:8}});
  const finished=await runStatus(run.id,'done',16000);
  expect(jobs(run.id).map(job=>job.id)).toEqual(before.map(job=>job.id));
  expect(jobs(run.id).map(job=>job.status)).toEqual(['done','done']);
  expect(app.engine.sessions.get(sessionId).cli_session_id).toBe(native);
  expect(finished.records.find((row:{title:string})=>row.title==='追加团队预算')?.output).toContain('"wallTimeSeconds":10');
},24000);

test('charges concurrent member leases once and excludes their queue wait',async()=>{
  const gate=receipt('parallel-finish');
  const {run}=await launchTeam(linear('并行计时',supervisor('lead',[
    recruit('one',{prompt:'[node=one] [wait-for='+gate+']'}),
    recruit('two',{prompt:'[node=two] [wait-for='+gate+']'}),
  ].join(' '),{...policy,maxConcurrent:2})));
  const ledger=()=>app.store.db.prepare('SELECT active_count FROM team_ledgers WHERE run_id=?').get(run.id);
  await vi.waitFor(()=>expect(ledger()?.active_count).toBe(2),waitFor());
  const before=(await api('runs/'+run.id)).teams[0].activeElapsedMs;
  const began=performance.now();
  await new Promise(resolve=>setTimeout(resolve,240));
  const during=(await api('runs/'+run.id)).teams[0].activeElapsedMs-before;
  expect(during).toBeGreaterThan(180);
  expect(during).toBeLessThan((performance.now()-began)*1.5);
  await writeFile(gate,'finish');
  await runStatus(run.id,'done');
  expect(ledger()?.active_count).toBe(0);
},17000);
