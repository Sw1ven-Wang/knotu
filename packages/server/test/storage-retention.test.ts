import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { access, mkdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { expect,test,vi } from 'vitest';
import { startServer } from '../src/server.js';
import { api,app,agent,directory,initArtifactRepo,launch,linear,replaceApp,runStatus } from './server-fixture.js';
import { git } from './git-fixture.js';

test('keeps writable checkouts while reclaiming the read-only review immediately',async()=>{
  await initArtifactRepo();
  const field={name:'artifact',type:'artifact',artifactKind:'git-commit'} as const;
  const flow=linear('审查回收',agent('writer','codex',{workspace:'worktree',fields:[field],prompt:'[write=common.txt:reviewed]'}),
    agent('review','codex',{workspace:'worktree',permission:'read-only',prompt:'[approve-artifact]',
      fields:[{name:'approved',type:'boolean'}],inputs:[{name:'artifact',type:'artifact',source:'writer.artifact',first:true,rework:true}]}));
  Object.assign(flow.nodes.at(-1)!,{deliver:'writer.artifact'});
  Object.assign(flow.edges.at(-1)!,{op:'equals',field:'approved',value:'true'});
  const run=await launch(flow);
  const done=await runStatus(run.id,'done');
  const [writer]=await api('workflows/'+run.workflowId+'/sessions/writer');
  const [review]=await api('workflows/'+run.workflowId+'/sessions/review');
  await vi.waitFor(async()=>expect(await api('workflows/'+run.workflowId+'/sessions/review')).toMatchObject([{canTakeOver:false}]));
  await expect(access(review.cwd)).rejects.toMatchObject({code:'ENOENT'});
  await expect(access(writer.cwd)).resolves.toBeUndefined();
  expect(await api('environment/storage')).toMatchObject({worktrees:expect.any(Number),events:expect.any(Number)});
  await api('runs/'+run.id,'DELETE');
  expect(git(directory,['rev-parse',done.release.branch]).trim()).toBe(done.release.sha);
},16000);

test('rejects deleting active runs then deletes closed event and file-artifact data together',async()=>{
  const writer=agent('file','codex',{prompt:'[delay=800] [write=note.txt:content] [file-artifact]',
    fields:[{name:'artifact',type:'artifact',artifactKind:'file'}]});
  const run=await launch(linear('文件清理',writer));
  await api('runs/'+run.id,'DELETE',undefined,409);
  await runStatus(run.id,'done');
  const [dispatch]=app.store.dispatches(run.id);
  const data=await api('runs/'+run.id);
  await api('runs/'+run.id,'DELETE');
  await api('dispatches/'+dispatch.id+'/events?tail=200','GET',undefined,404);
  await api('dispatches/'+dispatch.id+'/prompts','GET',undefined,404);
  expect(app.store.db.prepare('SELECT count(*) AS n FROM artifacts WHERE run_id=?').get(run.id)?.n).toBe(0);
  expect(data.files).toHaveLength(1);
},14000);

test('offline GC and the maintenance page apply the same limits to ended runs',async()=>{
  await app.close();
  replaceApp(await startServer({workspace:directory,port:0}));
  const seeds=[];
  for(let index=0;index<3;index++){
    const run=await launch(linear('保留策略 '+index,agent('a','codex')));
    await runStatus(run.id,'done');
    seeds.push(run);
  }
  await api('settings/retention','PUT',{maxRuns:2});
  const panel=await api('environment/gc','POST',{});
  expect(panel.removedRuns).toEqual([seeds[0].id]);
  await api('settings/retention','PUT',{maxRuns:1});
  await app.close();
  const cli=fileURLToPath(new URL('../bin/knotu.mjs',import.meta.url));
  const {stdout}=await promisify(execFile)(process.execPath,[cli,'gc','--workspace',directory]);
  expect(JSON.parse(stdout).removedRuns).toEqual([seeds[1].id]);
},20000);

test('uses a hot-updated file retention window for workflow cleanup',async()=>{
  const run=await launch(linear('动态保留期',agent('file','codex',{
    fields:[{name:'artifact',type:'artifact',artifactKind:'file'}],
    prompt:'[write=note.txt:retained] [file-artifact]',
  })));
  const done=await runStatus(run.id,'done');
  const age=(days:number)=>{
    const at=new Date(Date.now()-days*86400000).toISOString();
    app.store.db.prepare('UPDATE runs SET started_at=?,finished_at=? WHERE id=?').run(at,at,run.id);
    app.store.db.prepare('UPDATE dispatches SET started_at=?,ended_at=? WHERE run_id=?').run(at,at,run.id);
    app.store.db.prepare('UPDATE orchestration_log SET ts=? WHERE run_id=?').run(at,run.id);
    app.store.db.prepare('UPDATE artifacts SET created_at=? WHERE run_id=?').run(at,run.id);
  };
  const cleanup=()=>api('workflows/'+run.workflowId+'/collect-history','POST',{includeResults:false});
  await api('settings/retention','PUT',{worktreeDays:30});
  age(8);
  expect((await cleanup()).removedBlobs).toEqual([]);
  expect((await api('runs/'+run.id)).files).toHaveLength(1);
  age(31);
  expect((await cleanup()).removedBlobs).toContain(done.files[0].sha);
  expect((await api('runs/'+run.id)).files).toEqual([]);
});

test('starts retention at delivery after a long human approval wait',async()=>{
  const flow=linear('保留人工审批',agent('file','codex',{prompt:'[write=note.txt:retained] [file-artifact]',
    fields:[{name:'artifact',type:'artifact',artifactKind:'file'}]}));
  flow.nodes.splice(2,0,{id:'verify',name:'审批',type:'approval'});
  flow.edges.splice(1,1,{id:'approve',from:'file',to:'verify',op:'always'},{id:'deliver',from:'verify',to:'end',op:'always'});
  Object.assign(flow.nodes.at(-1)!,{deliver:'file.artifact'});
  const run=await launch(flow);
  const pending=await vi.waitFor(()=>{
    const view=app.engine.view(run.id);
    const request=view.interactions.find(item=>item.kind==='approval'&&item.status==='open');
    expect(request).toBeDefined();
    return request!;
  },{timeout:8000});
  const at=new Date(Date.now()-10*86400000).toISOString();
  app.store.db.prepare('UPDATE runs SET started_at=? WHERE id=?').run(at,run.id);
  app.store.db.prepare('UPDATE dispatches SET started_at=?,ended_at=? WHERE run_id=?').run(at,at,run.id);
  app.store.db.prepare('UPDATE artifacts SET created_at=? WHERE run_id=?').run(at,run.id);
  app.store.db.prepare('UPDATE human_requests SET created_at=? WHERE run_id=?').run(at,run.id);
  app.store.db.prepare('UPDATE orchestration_log SET ts=? WHERE run_id=?').run(at,run.id);
  await api('settings/retention','PUT',{worktreeDays:7,runDays:7});
  const collect=()=>api('environment/gc','POST',{});
  expect((await collect()).removedRuns).toEqual([]);
  await api('runs/'+run.id+'/interactions/'+pending.id,'POST',{expectedRevision:pending.revision,decision:'approve',comment:'通过'});
  const done=await runStatus(run.id,'done');
  expect((await collect()).removedRuns).toEqual([]);
  await expect(access(join(app.engine.artifacts.blobsRoot,done.files[0].sha))).resolves.toBeUndefined();
  expect((await api('runs/'+run.id)).interactions[0]).toMatchObject({status:'resolved'});
});

test.each([false,true])('switching databases preserves other database contents (legacy=%s)',async legacy=>{
  const run=await launch(linear('切换数据库',agent('file','codex',{
    fields:[{name:'artifact',type:'artifact',artifactKind:'file'}],
    prompt:'[write=note.txt:owned-by-a] [file-artifact]',
  })));
  const done=await runStatus(run.id,'done');
  const {sha,id}=done.files[0];
  const databaseA=app.store.databasePaths()[0];
  const rootA=app.engine.artifacts.blobsRoot;
  let blob=join(rootA,sha);
  if(legacy){
    const shared=join(app.engine.worktrees.root,'blobs');
    await mkdir(shared,{recursive:true});
    await rename(blob,join(shared,sha));
    blob=join(shared,sha);
  }
  await app.close();
  replaceApp(await startServer({workspace:directory,database:join(directory,'other.sqlite'),port:0}));
  expect(app.engine.artifacts.blobsRoot).not.toBe(rootA);
  await api('environment/gc','POST',{});
  await expect(access(blob)).resolves.toBeUndefined();
  await app.close();
  replaceApp(await startServer({workspace:directory,database:databaseA,port:0}));
  expect((await app.engine.artifacts.content(run.id,id)).content.toString()).toBe('owned-by-a\n');
});

test('terminating a paused run releases its persistent checkout and permits deletion',async()=>{
  await initArtifactRepo();
  const run=await launch(linear('持久运行终止',agent('worker','codex',{
    workspace:'worktree',sessionPolicy:'persistent',prompt:'[delay=6000]',
  })));
  await vi.waitFor(()=>expect(app.store.dispatches(run.id)[0]?.process_clean).toBe(0),{timeout:6500});
  const original=app.engine.sessions.get(app.store.dispatches(run.id)[0].session_id!).cwd;
  await api('runs/'+run.id+'/pause','POST');
  await api('workflows/'+run.workflowId+'/runs','POST',undefined,409);
  await api('runs/'+run.id,'DELETE',undefined,409);
  const done=await vi.waitFor(async()=>{
    const response=await api('runs/'+run.id+'/terminate','POST');
    expect(response.terminatedAt).toEqual(expect.any(String));
    return response;
  },{timeout:7500});
  expect(done).toMatchObject({status:'done',reason:'用户已终止运行。',autoResumeAt:null});
  const next=await api('workflows/'+run.workflowId+'/runs','POST',undefined,201);
  expect(next.id).not.toBe(run.id);
  await vi.waitFor(()=>{
    const sessionId=app.store.dispatches(next.id)[0]?.session_id;
    expect(sessionId).toBeTruthy();
    expect(app.engine.sessions.get(sessionId!).cwd).toBe(original);
  },{timeout:6500});
  await api('runs/'+run.id,'DELETE');
  await api('runs/'+run.id,'GET',undefined,404);
},15000);
