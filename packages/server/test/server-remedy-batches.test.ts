import { isolateCliLookup } from './platform-skips.js';
import { expect, test, vi } from 'vitest';
import { api, app, directory, linear, agent } from './server-fixture.js';
import * as host from '../src/remedy-host.js';

type Step={key:string;checkId:string;group:string;dependsOn?:string;defaultSelected:boolean;remedy:{id:string;title:string;cost?:string}};
type Preview={id:string;nonce:string;steps:Step[];manuals:{group:string}[]};
const preview=(args:Record<string,unknown>):Promise<Preview>=>api('environment/batches','POST',args,201);
const execute=(batch:Preview,steps:Step[]=batch.steps,expected=200)=>
  api('environment/batches/run','POST',{nonce:batch.nonce,selected:steps.map(step=>step.key)},expected);
const step=(batch:Preview,id:string)=>batch.steps.find(step=>step.checkId===id)!;

async function missingCodex(){
  isolateCliLookup(directory);
  vi.stubEnv('KNOTU_TEST_CLI_CODEX',undefined);
  await api('settings/clis','PUT',{cli:'codex',enabled:true});
}

test('leaves independent deep checks in the environment, outside healthy CLI repair batches',async()=>{
  const snapshot=await api('environment');
  expect(snapshot.checks.some((check:{id:string})=>check.id==='codex.deep')).toBe(true);
  expect(await preview({scope:'cli',cli:'codex'})).toMatchObject({steps:[],manuals:[]});
  expect((await preview({scope:'all'})).steps.every(step=>step.remedy.id!=='deep-check')).toBe(true);
});

test('binds a per-CLI batch and permits only a subset of its issued option keys',async()=>{
  await missingCodex();
  const batch=await preview({scope:'cli',cli:'codex'});
  const chosen=step(batch,'codex.install');
  expect(chosen).toBeDefined();
  expect([...batch.steps,...batch.manuals].every(item=>item.group==='codex')).toBe(true);
  const other=await preview({scope:'cli',cli:'codex'});
  await api('environment/batches/run','POST',{nonce:batch.nonce,selected:[chosen.key,other.steps[0].key]},400);
  await api('environment/batches/run','POST',{nonce:batch.nonce,selected:[chosen.key],target:'claude'},400);
  await api('environment/batches/run','POST',{nonce:batch.nonce,selected:[{...chosen,group:'claude'}]},400);
  expect((await execute(batch,[])).results).toEqual({});
  expect(await api('environment/deep')).toEqual({});
  await execute(batch,[chosen],409);
},15000);

test('all scopes omit disabled CLI and bind the batch to a five-minute lifetime',async()=>{
  await api('settings/clis','PUT',{cli:'antigravity',enabled:false});
  const batch=await preview({scope:'all'});
  expect(step(batch,'codex.deep')).toBeUndefined();
  expect(batch.manuals.some(item=>item.group==='host')).toBe(true);
  expect([...batch.steps,...batch.manuals].some(item=>item.group==='antigravity')).toBe(false);
  const clock=vi.spyOn(Date,'now').mockReturnValue(Date.now()+6*60*1000);
  try{await execute(batch,batch.steps,409);}
  finally{clock.mockRestore();}
});

test('preflight batch rejects tampered or stale versions and enables its CLI on confirmation',async()=>{
  await api('settings/clis','PUT',{cli:'claude',enabled:false});
  const graph=linear('Preflight',agent('a','claude',{permission:'read-only'}));
  const created=await api('workflows','POST',{graph},201);
  const select=(versionId:string)=>({scope:'preflight',workflowId:created.id,versionId});
  await api('environment/batches','POST',select('different'),409);
  const first=await preview(select(created.versionId));
  const saved=await api('workflows/'+created.id,'PUT',{graph:{...graph,name:'预检后已改名'},versionId:created.versionId});
  await execute(first,first.steps,409);
  const next=await preview(select(saved.versionId));
  const only=step(next,'a.claude.disabled');
  expect(next.steps).toEqual([expect.objectContaining({checkId:'a.claude.disabled',remedy:expect.objectContaining({id:'enable-cli'})})]);
  expect((await execute(next,[only])).results[only.key].status).toBe('done');
  expect(await api('environment/repairs')).toContainEqual(expect.objectContaining({
    action:'enable-cli',target:'claude',trigger:'preflight',batch_id:next.id,
  }));
  expect((await api('workflows/'+created.id+'/preflight','POST')).blocked).toBe(false);
},15000);

test('continues after a failed install but skips its dependent deep check',async()=>{
  await missingCodex();
  await api('settings/clis','PUT',{cli:'claude',enabled:false});
  const flow=await api('workflows','POST',{graph:linear('Independent repairs',agent('a','codex'),agent('b','claude'))},201);
  const install=vi.spyOn(host,'installCli').mockRejectedValue(Object.assign(Error('test failed'),{code:17}));
  try{
    const all=await preview({scope:'all'});
    expect(all.steps.some(step=>step.remedy.id==='install-cli-verified')).toBe(false);
    expect(all.steps.filter(step=>step.defaultSelected).every(step=>!step.remedy.cost)).toBe(true);
    expect(step(all,'codex.deep')).toMatchObject({defaultSelected:false,remedy:{title:'安装后验证（深度检测）',cost:expect.any(String)}});
    const batch=await preview({scope:'preflight',workflowId:flow.id,versionId:flow.versionId});
    const failing=step(batch,'a.codex.install'),dependent=step(batch,'codex.deep'),independent=step(batch,'b.claude.disabled');
    expect(dependent.dependsOn).toBe(failing.key);
    const result=await execute(batch,[failing,dependent,independent]);
    expect(result.results[failing.key].status).toBe('failed');
    expect(result.results[dependent.key]).toMatchObject({status:'skipped',summary:expect.stringContaining('依赖')});
    expect(result.results[independent.key].status).toBe('done');
    expect(install).toHaveBeenCalledExactlyOnceWith('codex','latest');
    const audit=(await api('environment/repairs')).filter((row:{batch_id:string})=>row.batch_id===batch.id);
    expect(audit).toEqual(expect.arrayContaining([
      expect.objectContaining({action:'install-cli',result:'failed',trigger:'preflight'}),
      expect.objectContaining({action:'deep-check',target:'codex',result:'skipped',trigger:'preflight'}),
      expect.objectContaining({action:'enable-cli',target:'claude',result:'done',trigger:'preflight'}),
    ]));
    expect(audit).toHaveLength(3);
  }finally{install.mockRestore();}
},20000);

test('only advances a batch version for its own workflow edits',async()=>{
  const graph=linear('Two repairs',agent('a','codex',{workspace:'worktree'}),agent('b','codex',{workspace:'worktree'}));
  const created=await api('workflows','POST',{graph},201);
  const batch=await preview({scope:'preflight',workflowId:created.id,versionId:created.versionId});
  const selected=batch.steps.filter(step=>step.remedy.id==='use-shared-workspace');
  expect(selected).toHaveLength(2);
  const applied=await execute(batch,selected);
  expect(Object.values(applied.results)).toEqual([
    expect.objectContaining({status:'done'}),expect.objectContaining({status:'done'}),
  ]);
  const saved=await api('workflows/'+created.id);
  expect(saved.versionId).toBe(applied.versionId);
  expect(saved.graph.nodes.filter((node:{type:string;workspace?:string})=>node.type==='agent').map((node:{workspace:string})=>node.workspace))
    .toEqual(['shared','shared']);
},15000);

test('rechecks applicability if the CLI is disabled after preview',async()=>{
  await missingCodex();
  const batch=await preview({scope:'cli',cli:'codex'});
  const deep=step(batch,'codex.install');
  expect(deep).toBeDefined();
  await api('settings/clis','PUT',{cli:'codex',enabled:false});
  expect((await execute(batch,[deep])).results[deep.key].status).toBe('skipped');
  expect(await api('environment/deep')).toEqual({});
  await api('environment/batches','POST',{scope:'cli',cli:'codex'},422);
});


test('invalidates only workflow-scoped steps when the workflow changes mid-batch',async()=>{
  await api('settings/clis','PUT',{cli:'claude',enabled:false});
  await api('settings/clis','PUT',{cli:'antigravity',enabled:false});
  const graph=linear('Concurrent edit',agent('a','claude'),agent('b','codex',{workspace:'worktree'}),agent('c','antigravity'));
  const flow=await api('workflows','POST',{graph},201);
  const batch=await preview({scope:'preflight',workflowId:flow.id,versionId:flow.versionId});
  const first=step(batch,'a.claude.disabled'),edit=step(batch,'b.worktree'),other=step(batch,'c.antigravity.disabled');
  const set=app.engine.clis.set.bind(app.engine.clis);
  const editDuringBatch=vi.spyOn(app.engine.clis,'set').mockImplementation((cli,enabled)=>{
    set(cli,enabled);
    if(cli==='claude')app.store.saveWorkflow({...graph,name:'External edit'},flow.id,false,flow.versionId);
  });
  try{
    const result=await execute(batch,[first,edit,other]);
    expect(result.results[first.key].status).toBe('done');
    expect(result.results[edit.key]).toMatchObject({status:'failed',summary:expect.stringContaining('已失效')});
    expect(result.results[other.key].status).toBe('done');
    const saved=await api('workflows/'+flow.id);
    expect(result.versionId).toBe(saved.versionId);
    expect(saved.graph).toMatchObject({name:'External edit',nodes:expect.arrayContaining([expect.objectContaining({id:'b',workspace:'worktree'})])});
  }finally{editDuringBatch.mockRestore();}
},15000);
