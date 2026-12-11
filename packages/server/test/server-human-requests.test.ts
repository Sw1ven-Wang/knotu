import { git as fixtureGit } from './git-fixture.js';
import { shortRun } from '../src/worktrees.js';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import type { ApprovalNode, Graph, Token } from '@knotu/core';
import { startServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { agent, api, app, directory, end, fixtureRoot, graph, initArtifactRepo, launch, link,
  replaceApp, runStatus, start } from './server-fixture.js';

const approval:ApprovalNode={id:'verify',type:'approval',name:'候选审批',prompt:'检查冻结材料'};
const ordinary=()=>graph('人工决定',[start,approval,end],[link('start','verify'),link('verify','end')]);
const reviewInput={name:'artifact',type:'artifact',source:'writer.artifact',first:true,rework:true} as const;
const artifact={name:'artifact',type:'artifact',artifactKind:'git-commit'} as const;

async function open(id:string,round=1){
  return vi.waitFor(async()=>{
    const view=await api('runs/'+id);
    const request=view.interactions.find((item:{status:string;snapshot:{round:number}})=>item.status==='open'&&item.snapshot.round===round);
    expect(request,JSON.stringify(view.records)).toBeDefined();
    return request;
  },{timeout:9000,interval:40});
}

function decision(runId:string,request:{id:string;revision:number},value:'approve'|'reject',comment='',status=200){
  return api('runs/'+runId+'/interactions/'+request.id,'POST',{expectedRevision:request.revision,decision:value,comment},status);
}

test('snapshots unmanaged input without starting a CLI and serializes two operators and identical retries',async()=>{
  const run=await launch(ordinary());
  const request=await open(run.id);
  expect(request).toMatchObject({status:'open',candidate:null,revision:0,snapshot:{title:'候选审批',instructions:'检查冻结材料',round:1}});
  expect(JSON.parse(request.snapshot.summary).inputs.goal).toBe('完成目标');
  expect(app.store.dispatches(run.id)).toEqual([]);
  expect((await api('runs/'+run.id)).waitReasons).toEqual({verify:'approval'});
  const [first,retry]=await Promise.all([
    decision(run.id,request,'approve','同意'),decision(run.id,request,'approve','同意'),
  ]);
  expect(first).toEqual(retry);
  expect(first).toMatchObject({status:'resolved',revision:1,actor:'local-operator',answer:{decision:'approve',comment:'同意'}});
  await decision(run.id,request,'reject','不同决定',409);
  const finished=await runStatus(run.id,'done');
  expect(finished.count).toBe(3);
  expect(finished.records.filter((record:{title:string})=>record.title==='人工批准')).toHaveLength(1);
  await api('runs/'+run.id+'/interactions/'+request.id+'/diff','GET',undefined,404);
});

test('keeps the same open request through pause and conservative crash recovery, and cancels it on terminate',async()=>{
  const run=await launch(ordinary());
  const request=await open(run.id);
  await api('runs/'+run.id+'/pause','POST');
  await decision(run.id,request,'approve','',409);
  await api('runs/'+run.id+'/continue','POST',{});
  expect(await open(run.id)).toEqual(request);
  await app.close({crash:true});
  replaceApp(await startServer({workspace:directory,database:join(directory,'knotu.sqlite'),port:0}));
  expect((await runStatus(run.id,'paused')).interactions).toEqual([request]);
  await decision(run.id,request,'reject','',409);
  await api('runs/'+run.id+'/continue','POST',{});
  expect(await open(run.id)).toEqual(request);
  await api('runs/'+run.id+'/pause','POST');
  const terminated=await api('runs/'+run.id+'/terminate','POST',{});
  expect(terminated.interactions[0]).toMatchObject({id:request.id,status:'cancelled',revision:1});
  await decision(run.id,request,'approve','',409);
});

test.each(['pipeline','serial'] as const)('preserves %s ordering and releases the single CLI slot while waiting',async dispatch=>{
  await app.close();
  replaceApp(await startServer({workspace:directory,database:join(directory,'knotu.sqlite'),port:0,maxCli:1}));
  const worker=agent('worker','codex',{permission:'read-only'});
  const run=await launch({...graph('并行审批',[start,approval,worker,end],
    [link('start','verify'),link('start','worker'),link('verify','end'),link('worker','end')]),dispatch});
  const request=await open(run.id);
  if(dispatch==='serial'){
    expect(app.store.dispatches(run.id)).toEqual([]);
    expect((await api('runs/'+run.id)).waitReasons.worker).toBe('serial');
  }
  else await vi.waitFor(()=>expect(app.store.dispatches(run.id).find(turn=>turn.node_key==='worker')?.status).toBe('done'),
    {timeout:7000});
  await decision(run.id,request,'approve');
  expect((await runStatus(run.id,'done')).outputs).toHaveLength(2);
});

test('a first finish cancels open approval without routing a late decision',async()=>{
  const design=ordinary();
  design.nodes.push({...end,id:'first',type:'end',finish:'first'});
  design.edges.push(link('start','first'));
  const run=await launch(design);
  const done=await runStatus(run.id,'done');
  expect(done.interactions).toHaveLength(1);
  expect(done.interactions[0]).toMatchObject({status:'cancelled',revision:1});
  await decision(run.id,{id:done.interactions[0].id,revision:0},'approve','',409);
});

test('quota continuation reopens scheduling without deciding the frozen approval',async()=>{
  await app.close();
  replaceApp(await startServer({workspace:directory,database:join(directory,'knotu.sqlite'),port:0,quotaDelayMs:1200}));
  const worker=agent('worker','codex',{permission:'read-only',prompt:'[quota-once='+join(fixtureRoot,'human-quota')+']'});
  const design=graph('额度与审批',[start,approval,worker,end],
    [link('start','verify'),link('start','worker'),link('verify','end'),link('worker','end')]);
  const run=await launch(design);
  const paused=await runStatus(run.id,'paused');
  const request=paused.interactions[0];
  expect(paused.quotaPaused).toBe(true);
  expect(request.status).toBe('open');
  await decision(run.id,request,'approve','',409);
  expect(paused.interactionResumeBlocked).toContain('额度');
  expect(await api('runs/'+run.id+'/interactions/'+request.id,'POST',{
    expectedRevision:request.revision,decision:'approve',resume:true,
  },409)).toMatchObject({error:expect.stringContaining('额度')});
  expect(app.store.db.prepare('SELECT status,revision FROM human_requests WHERE id=?').get(request.id))
    .toMatchObject({status:'open',revision:request.revision});
  const resumed=await runStatus(run.id,'running');
  expect(resumed.interactions).toEqual([request]);
  await vi.waitFor(()=>expect(app.store.dispatches(run.id).at(-1)?.status).toBe('done'),{timeout:7000});
  await decision(run.id,request,'approve');
  await runStatus(run.id,'done');
});

test('migrates a v26 frozen graph and retains the old dispatch without guessing its waiting reason',()=>{
  const db=join(directory,'v26.sqlite');
  const legacy=new Store(db);
  const wf=legacy.saveWorkflow(graph('旧画布',[start,end],[link('start','end')]),'old',true);
  legacy.db.exec('DROP TABLE human_requests; ALTER TABLE dispatches DROP COLUMN wait_reason; ALTER TABLE delegations DROP COLUMN mode; ALTER TABLE agent_sessions DROP COLUMN purpose; DROP TABLE publication_intents; DROP TABLE project_config_write_windows; DROP TABLE session_config_decisions; DROP TABLE project_config_confirmations; ALTER TABLE runs DROP COLUMN project_config_mode; DROP TABLE project_config_changes; ALTER TABLE runs DROP COLUMN finished_at; ALTER TABLE dispatches DROP COLUMN initial_head; ALTER TABLE runs DROP COLUMN project_config; DROP TABLE pool_items; DROP TABLE pool_activations; ALTER TABLE agent_sessions DROP COLUMN pool_worker; PRAGMA user_version=26;');
  legacy.db.prepare("INSERT INTO runs(id,workflow_id,workflow_version_id,status,state_json,started_at) VALUES ('legacy',?,?,'paused','{}','before')")
    .run(wf.id,wf.versionId);
  legacy.db.exec(`INSERT INTO dispatches(id,run_id,token_id,node_key,attempt,status,started_at) VALUES
    ('legacy-dispatch','legacy','1','start',1,'waiting','before'),
    ('legacy-parent','legacy','2','start',1,'waiting','before');
    INSERT INTO delegations(id,run_id,parent_dispatch_id,from_node,to_node,task_json,status)
      VALUES ('legacy-delegation','legacy','legacy-parent','start','end','{}','queued');`);
  legacy.db.close();
  const upgraded=new Store(db);
  try{
    expect(upgraded.db.prepare('PRAGMA user_version').get()?.user_version).toBe(42);
    expect(upgraded.version(wf.versionId).nodes).toEqual([start,end]);
    expect(upgraded.db.prepare('PRAGMA table_info(dispatches)').all()).toContainEqual(expect.objectContaining({name:'wait_reason'}));
    expect(upgraded.dispatch('legacy-dispatch')).toMatchObject({status:'waiting',wait_reason:null});
    expect(upgraded.dispatch('legacy-parent')).toMatchObject({status:'waiting',wait_reason:'delegation'});
    expect(upgraded.db.prepare('SELECT * FROM human_requests').all()).toEqual([]);
  }finally{upgraded.db.close();}
});

function publication(mode:'both'|'no-static'|'other-candidate'|'reject-to-end'|'rework'):Graph{
  const writer=agent('writer','codex',{workspace:'worktree',fields:[artifact],prompt:'[node=writer] [write=a.txt:approved-content]'});
  const other=agent('other','codex',{workspace:'worktree',fields:[artifact],prompt:'[node=other] [write=b.txt:different-content]'});
  const source=mode==='other-candidate'?'other.artifact':'writer.artifact';
  const judge=agent('judge','codex',{permission:'read-only',prompt:'[node=judge] [approve-artifact]',
    fields:[{name:'approved',type:'boolean'}],inputs:[{...reviewInput,source}]});
  const nodes:Graph['nodes']=[start,writer,...(mode==='other-candidate'?[other]:[]),...(mode==='no-static'?[]:[judge]),
    {...approval,inputs:[reviewInput]},{...end,type:'end',deliver:source,requiredHumanApproval:'verify'}];
  const path=['start','writer',...(mode==='other-candidate'?['other']:[]),...(mode==='no-static'?[]:['judge']),'verify','end'];
  const edges=path.slice(1).map((item,i)=>link(path[i],item));
  if(mode!=='reject-to-end'){
    edges.at(-1)!.op='equals';edges.at(-1)!.field='approved';edges.at(-1)!.value='true';
  }
  if(mode==='rework'){
    nodes.push({id:'loop',name:'返工',type:'loop',maxReworks:2});
    edges.push(link('verify','loop',{op:'equals',field:'approved',value:'false'}),link('loop','judge'));
  }
  return graph('双门禁',nodes,edges);
}

test('resumes a restarted approval and publishes once for concurrent identical decisions',async()=>{
  await initArtifactRepo();
  const run=await launch(publication('both'));
  const request=await open(run.id);
  await app.close({crash:true});
  replaceApp(await startServer({workspace:directory,database:join(directory,'knotu.sqlite'),port:0}));
  expect(await runStatus(run.id,'paused')).toMatchObject({interactionResumeBlocked:null,interactions:[request]});
  const url='runs/'+run.id+'/interactions/'+request.id;
  const body={expectedRevision:request.revision,decision:'approve',comment:'确认候选',resume:true};
  const [first,replay]=await Promise.all([api(url,'POST',body),api(url,'POST',body)]);
  expect(first).toEqual(replay);
  expect(first).toMatchObject({actor:'local-operator',revision:request.revision+1,status:'resolved'});
  expect(await runStatus(run.id,'done')).toMatchObject({release:{sha:request.candidate.sha}});
  const logs=app.store.logs(run.id,true);
  expect(logs.filter(record=>record.title==='人工批准')).toHaveLength(1);
  expect(logs.filter(record=>record.title==='本机操作员继续运行并答复')).toHaveLength(1);
},12000);

test('rolls back the resume when the decision no longer matches the reserved token',async()=>{
  const run=await launch(ordinary());
  const request=await open(run.id);
  const paused=await api('runs/'+run.id+'/pause','POST');
  app.store.db.prepare("UPDATE human_requests SET token_digest='stale' WHERE id=?").run(request.id);
  await api('runs/'+run.id+'/interactions/'+request.id,'POST',{
    expectedRevision:request.revision,decision:'reject',resume:true,
  },409);
  expect(await api('runs/'+run.id)).toMatchObject({status:'paused',revision:paused.revision,
    interactions:[{status:'open',revision:request.revision}]});
  expect(app.store.logs(run.id,true).some(record=>record.title==='本机操作员继续运行并答复')).toBe(false);
});

test.each(['no-static','other-candidate','reject-to-end'] as const)('rejects an unsafe publication graph before a model call when %s',async mode=>{
  await initArtifactRepo();
  const saved=await api('workflows','POST',{graph:publication(mode)},201);
  const response=await api('workflows/'+saved.id+'/runs','POST',undefined,422);
  expect(response.error).toContain(mode==='no-static'?'缺少检查同一候选的静态只读审核':'同一 Git 候选产物');
  expect(await api('workflows/'+saved.id+'/runs')).toEqual([]);
});

test('publishes the frozen full SHA once, refusing same-SHA approval with a different output revision',async()=>{
  const base=await initArtifactRepo();
  const run=await launch(publication('both'));
  const request=await open(run.id);
  expect(request.candidate.sha).toMatch(/^[a-f0-9]{40}$/);
  const url='runs/'+run.id+'/interactions/'+request.id;
  expect(await api(url+'/diff')).toMatchObject({base,sha:request.candidate.sha,diff:expect.stringContaining('+approved-content')});
  await api('runs/'+run.id+'/result','GET',undefined,404);
  await decision(run.id,request,'approve','检查过差异');
  const done=await runStatus(run.id,'done');
  expect(done.release.sha).toBe(request.candidate.sha);
  await decision(run.id,request,'approve','检查过差异');
  expect((await api('runs/'+run.id)).records.filter((record:{title:string})=>record.title==='人工批准')).toHaveLength(1);
  const row=app.store.run(run.id);
  const ref=app.engine.artifacts.reference(run.id,{...request.candidate,kind:'git-commit'})!;
  const stamp=Number(app.store.db.prepare('SELECT output_revision FROM human_requests WHERE id=?').get(request.id)?.output_revision);
  const token:Token={id:'end',uid:'parallel',taskId:'root',round:1,state:{'verify.approved':true},
    message:{fields:{}},version:{'verify.approved':stamp+1}};
  expect(()=>app.engine.humanRequests.assertPublication(row,token,'verify',ref)).toThrow('没有批准');
  expect(()=>app.engine.humanRequests.assertPublication(row,{...token,version:{}},'verify',ref)).toThrow('没有批准');
  expect(()=>app.engine.humanRequests.assertPublication(row,{...token,version:{'verify.approved':stamp}},
    'verify',{...ref,id:'same-sha-other-id'})).toThrow('没有批准');
  expect(()=>app.engine.humanRequests.assertPublication(row,{...token,version:{'verify.approved':stamp}},'verify',ref)).not.toThrow();
});

test('rejection starts a new approval activation even when the re-reviewed SHA is unchanged',async()=>{
  await initArtifactRepo();
  const run=await launch(publication('rework'));
  const first=await open(run.id);
  await decision(run.id,first,'reject','再检查一次');
  const second=await open(run.id,2);
  expect(second.id).not.toBe(first.id);
  expect(second.tokenId).not.toBe(first.tokenId);
  expect(second.candidate).toEqual(first.candidate);
  await decision(run.id,first,'approve','迟到批准',409);
  await api('runs/'+run.id+'/result','GET',undefined,404);
  await decision(run.id,second,'approve');
  expect((await runStatus(run.id,'done')).release.sha).toBe(second.candidate.sha);
});

test.each(['pause-before-ref','terminate-after-ref','restart-after-ref'] as const)(
  'matrix Git publication × %s keeps the reference and end token in agreement',async action=>{
  await initArtifactRepo();
  const run=await launch(publication('both'));
  const request=await open(run.id);
  const artifactService=app.engine.artifacts;
  const real=artifactService.ensureReleaseRef.bind(artifactService);
  let enter!:()=>void,exit!:()=>void;
  const entered=new Promise<void>(resolve=>{enter=resolve});
  const release=new Promise<void>(resolve=>{exit=resolve});
  const barrier=vi.spyOn(artifactService,'ensureReleaseRef').mockImplementation(async (...args)=>{
    if(action==='pause-before-ref'){enter();await release;return real(...args);}
    const result=await real(...args);
    enter();await release;
    return result;
  });
  try{
    await decision(run.id,request,'approve');
    await entered;
    expect(artifactService.releaseView(run.id)).toBeUndefined();
    if(action==='restart-after-ref'){
      const close=app.close({crash:true});
      exit();
      await close;
      replaceApp(await startServer({workspace:directory,database:join(directory,'knotu.sqlite'),port:0}));
    }else{
      await api('runs/'+run.id+'/pause','POST',undefined,409);
      if(action==='terminate-after-ref')await api('runs/'+run.id+'/terminate','POST',undefined,409);
      exit();
    }
    const done=await runStatus(run.id,'done');
    expect(done.release.sha).toBe(request.candidate.sha);
    expect(done.outputs).toHaveLength(1);
    expect(done.terminatedAt).toBeNull();
    expect(app.store.db.prepare('SELECT * FROM publication_intents WHERE run_id=?').get(run.id)).toBeUndefined();
  }finally{exit();barrier.mockRestore();}
},18000);

test('retains the writer checkout from publication time after a long approval wait',async()=>{
  await initArtifactRepo();
  const run=await launch(publication('both'));
  const request=await open(run.id);
  const writer=app.store.dispatches(run.id).find(turn=>turn.node_key==='writer')!;
  const session=app.engine.sessions.get(writer.session_id!);
  const old=new Date(Date.now()-9*86400000).toISOString();
  app.store.db.prepare('UPDATE dispatches SET ended_at=? WHERE id=?').run(old,writer.id);
  await decision(run.id,request,'approve');
  await runStatus(run.id,'done');
  await app.engine.worktrees.cleanup();
  expect(app.engine.sessions.canTakeOver(session)).toBe(true);
  app.store.db.prepare('UPDATE runs SET finished_at=? WHERE id=?').run(old,run.id);
  await app.engine.worktrees.cleanup();
  expect(app.engine.sessions.canTakeOver(session)).toBe(false);
},16000);

test('stores redacted approval comments in the audit and outgoing token',async()=>{
  const secret='knotu-inert-approval-secret';
  app.store.observationSecrets=()=>[secret];
  const run=await launch(ordinary());
  const request=await open(run.id);
  await decision(run.id,request,'approve','同意 '+secret);
  const done=await runStatus(run.id,'done');
  const saved=app.store.db.prepare('SELECT answer_json FROM human_requests WHERE id=?').get(request.id)?.answer_json;
  expect(saved).toBe(JSON.stringify({decision:'approve',comment:'同意 [已隐藏]'}));
  expect(JSON.stringify(done)).not.toContain(secret);
  expect(app.store.run(run.id).state_json).not.toContain(secret);
},10000);

test('matrix Git publication × first delivery publishes the winning SHA and cancels the other branch',async()=>{
  await initArtifactRepo();
  const flow=publication('both');
  const delivering=flow.nodes.find(node=>node.id==='end');
  if(delivering?.type!=='end')throw Error('Missing delivery');
  delivering.finish='first';
  const side=agent('side','codex',{permission:'read-only',prompt:'[wait-for='+join(fixtureRoot,'not-released')+']'});
  flow.nodes.push(side,{...end,id:'sideEnd',type:'end'});
  flow.edges.push(link('start',side.id),link(side.id,'sideEnd'));
  const run=await launch(flow);
  const request=await open(run.id);
  await decision(run.id,request,'approve');
  const done=await runStatus(run.id,'done');
  expect(done.release.sha).toBe(request.candidate.sha);
  expect(done.outputs).toHaveLength(1);
  expect(app.store.dispatches(run.id).find(turn=>turn.node_key===side.id)?.status).toBe('cancelled');
},14000);

test('matrix Git publication × quota settles the reserved winning release while another branch hits quota',async()=>{
  await initArtifactRepo();
  const flow=publication('both');
  const delivering=flow.nodes.find(node=>node.id==='end');
  if(delivering?.type!=='end')throw Error('Missing delivery');
  delivering.finish='first';
  const worker=agent('worker','codex',{permission:'read-only',prompt:'[pool-json]'});
  const gate=join(fixtureRoot,'pool-quota-during-release');
  flow.nodes.push(worker,{id:'pool',name:'旁路任务池',type:'pool',worker:worker.id,
    maxConcurrent:1,maxRetries:0,items:[{hold:gate,quotaOnce:join(fixtureRoot,'pool-quota-receipt')}]},
    {...end,id:'sideEnd',type:'end'});
  flow.edges.push(link('start','pool'),link('pool','sideEnd'));
  const run=await launch(flow);
  const request=await open(run.id);
  const service=app.engine.artifacts, real=service.ensureReleaseRef.bind(service);
  const barrier=vi.spyOn(service,'ensureReleaseRef').mockImplementation(async (...args)=>{
    await writeFile(gate,'quota');
    await vi.waitFor(()=>{
      expect(app.store.db.prepare("SELECT status FROM pool_items WHERE status='quota'").get()).toBeDefined();
    },{timeout:6500});
    return real(...args);
  });
  try{
    await decision(run.id,request,'approve');
    const done=await runStatus(run.id,'done');
    expect(done.release.sha).toBe(request.candidate.sha);
    expect(done.pools[0].items[0]).toMatchObject({status:'cancelled',attempts:0,dispatches:1});
    expect(done.autoResumeAt).toBeNull();
  }finally{barrier.mockRestore();}
},18000);

test('retries and terminates a persistently conflicting publication while preserving the occupied reference',async()=>{
  const base=await initArtifactRepo();
  const run=await launch(publication('both'));
  const request=await open(run.id);
  const ref='refs/heads/knotu/result/'+shortRun(run.id);
  fixtureGit(directory,['update-ref',ref,base]);
  await decision(run.id,request,'approve');
  const paused=await runStatus(run.id,'paused');
  expect(paused).toMatchObject({publicationPending:true,outputs:[]});
  expect(paused.reason).toContain('reference already exists');
  const dispatches=app.store.dispatches(run.id);
  const retried=await api('runs/'+run.id+'/continue','POST',{});
  expect(retried).toMatchObject({publicationPending:true,status:'paused'});
  expect(retried.reason).toContain('reference already exists');
  expect(retried.reason).toContain('终止运行');
  expect(app.store.dispatches(run.id)).toEqual(dispatches);

  const terminated=await api('runs/'+run.id+'/terminate','POST');
  expect(terminated).toMatchObject({publicationPending:false,status:'done',outputs:[],terminatedAt:expect.any(String)});
  expect(terminated.records).toContainEqual(expect.objectContaining({title:'终止时放弃未完成的发布'}));
  expect(terminated.release).toBeUndefined();
  expect(fixtureGit(directory,['rev-parse',ref]).trim()).toBe(base);
  await app.engine['maintenance'].cleanupJob;
  await api('settings/retention','PUT',{runDays:0});
  expect((await api('environment/gc?workflow='+run.workflowId)).runs).toContainEqual(expect.objectContaining({id:run.id,reasons:['age']}));
  expect((await api('environment/gc','POST',{})).removedRuns).toContain(run.id);
  await api('runs/'+run.id,'GET',undefined,404);
  expect(fixtureGit(directory,['rev-parse',ref]).trim()).toBe(base);
},18000);

test('settles an already-written publication and its end token when terminating after restart',async()=>{
  await initArtifactRepo();
  const run=await launch(publication('both'));
  const request=await open(run.id);
  const service=app.engine.artifacts;
  const createRef=service.ensureReleaseRef.bind(service);
  vi.spyOn(service,'ensureReleaseRef').mockImplementationOnce(async (...args)=>{
    await createRef(...args);
    throw Error('fixture lost Git acknowledgement');
  });
  await decision(run.id,request,'approve');
  const paused=await runStatus(run.id,'paused');
  expect(paused).toMatchObject({publicationPending:true,outputs:[]});
  expect(paused.release).toBeUndefined();
  await app.close({crash:true});
  replaceApp(await startServer({workspace:directory,database:join(directory,'knotu.sqlite'),port:0}));
  const ref='refs/heads/knotu/result/'+shortRun(run.id);
  expect(fixtureGit(directory,['rev-parse',ref]).trim()).toBe(request.candidate.sha);
  expect((await api('runs/'+run.id)).publicationPending).toBe(true);

  const terminated=await api('runs/'+run.id+'/terminate','POST');
  expect(terminated).toMatchObject({publicationPending:false,status:'done',
    release:{sha:request.candidate.sha,branch:ref.slice('refs/heads/'.length)},terminatedAt:expect.any(String)});
  expect(terminated.outputs).toHaveLength(1);
  expect(terminated.records).toContainEqual(expect.objectContaining({title:'终止时结算已写入的发布'}));
  await api('runs/'+run.id+'/terminate','POST');
  expect((await api('runs/'+run.id)).outputs).toHaveLength(1);
  expect(app.store.db.prepare('SELECT count(*) as n FROM releases WHERE run_id=?').get(run.id)?.n).toBe(1);
},18000);

test('serializes a publication retry with termination and settles it once Git can write',async()=>{
  await initArtifactRepo();
  const run=await launch(publication('both'));
  const request=await open(run.id);
  const service=app.engine.artifacts;
  const createRef=service.ensureReleaseRef.bind(service);
  let enter!:()=>void, exit!:()=>void;
  const entered=new Promise<void>(resolve=>{enter=resolve});
  const released=new Promise<void>(resolve=>{exit=resolve});
  const writer=vi.spyOn(service,'ensureReleaseRef').mockRejectedValueOnce(Error('fixture reference locked'))
    .mockImplementationOnce(async (...args)=>{enter();await released;return createRef(...args);});
  try{
    await decision(run.id,request,'approve');
    await runStatus(run.id,'paused');
    const continuing=api('runs/'+run.id+'/continue','POST',{});
    try{
      await entered;
      await api('runs/'+run.id+'/terminate','POST',undefined,409);
    }finally{exit();}
    const done=await continuing;
    expect(done).toMatchObject({publicationPending:false,status:'done',release:{sha:request.candidate.sha}});
    expect(done.outputs).toHaveLength(1);
    expect(writer).toHaveBeenCalledTimes(2);
  }finally{exit();writer.mockRestore();}
},18000);

test('keeps an unreadable publication for read-only reconciliation after termination',async()=>{
  await initArtifactRepo();
  const run=await launch(publication('both'));
  const request=await open(run.id);
  const artifacts=app.engine.artifacts;
  const write=artifacts.ensureReleaseRef.bind(artifacts);
  const writer=vi.spyOn(artifacts,'ensureReleaseRef').mockImplementationOnce(async(row,sha)=>{
    await write(row,sha);
    throw Error('fixture interrupted after writing');
  });
  await decision(run.id,request,'approve');
  await runStatus(run.id,'paused');
  const reader=vi.spyOn(artifacts,'findReleaseRef').mockRejectedValueOnce(Error('fixture repository unreadable'));
  const done=await api('runs/'+run.id+'/terminate','POST');
  expect(done).toMatchObject({publicationPending:false,status:'done',outputs:[],
    releaseReconciliation:{ref:'refs/heads/knotu/result/'+shortRun(run.id),sha:request.candidate.sha,
      error:'fixture repository unreadable'}});
  expect(done.release).toBeUndefined();

  const reconciled=await api('runs/'+run.id);
  expect(reconciled).toMatchObject({status:'done',release:{sha:request.candidate.sha}});
  expect(reconciled.releaseReconciliation).toBeUndefined();
  expect(writer).toHaveBeenCalledTimes(1);
  expect(reader).toHaveBeenCalledTimes(2);
},15000);
