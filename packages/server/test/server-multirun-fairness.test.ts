import { createRun } from '@knotu/core';
import { expect,test,vi } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { agent,api,app,directory,linear,graph,start,end,link,runStatus } from './server-fixture.js';

test('allows a later runnable control flow to advance past 105 waiting runs in the same pump',async()=>{
  const design=graph('Control',[start,end],[link('start','end')]);
  const workflow=app.store.saveWorkflow(design,'fairness-graph',true);
  const insert=app.store.db.prepare(`INSERT INTO runs(id,workflow_id,workflow_version_id,status,state_json,started_at)
    VALUES (?,?,?,'running',?,?)`);
  for(let index=0;index<106;index++){
    insert.run('fair-'+index,workflow.id,workflow.versionId,JSON.stringify(createRun(design)),app.store.timestamp());
  }
  // Keep the waiting external tasks deterministic and run the final graph through the actual control-node path.
  const engine=app.engine as unknown as {advance:(id:string)=>Promise<boolean>;pump:()=>Promise<void>};
  const advance=engine.advance.bind(engine);
  const blocked=vi.spyOn(engine,'advance').mockImplementation(id=>id==='fair-105'?advance(id):Promise.resolve(false));
  try{
    await engine.pump();
    expect(app.store.run('fair-105').status).toBe('done');
    expect(blocked).toHaveBeenCalledWith('fair-105');
    expect(app.store.runningIds()).toHaveLength(105);
  }finally{blocked.mockRestore();}
});

test('keeps the version for graph saves with equivalent object keys and versions a real edit',async()=>{
  const design=linear('可编辑',agent('a','codex'));
  const workflow=await api('workflows','POST',{graph:design},201);
  const path='workflows/'+workflow.id;
  const current=await api(path);
  const same=Object.fromEntries(Object.entries(current.graph).reverse());
  expect(await api(path,'PUT',{graph:same,versionId:workflow.versionId})).toMatchObject({versionId:workflow.versionId});
  expect(await api(path)).toMatchObject({versionNumber:1});
  const next=await api(path,'PUT',{graph:{...same,goal:'修改目标'},versionId:workflow.versionId});
  expect(next.versionId).not.toBe(workflow.versionId);
  expect(await api(path)).toMatchObject({versionNumber:2});
});

test('starts another workflow during a run and serves the first run’s frozen version',async()=>{
  const gate=join(directory,'fixture-release');
  const nodes=(name:string)=>linear(name,agent('worker','codex',{permission:'read-only',prompt:'[wait-for='+gate+']'}));
  const design=nodes('工作流 A');
  const a=await api('workflows','POST',{graph:design},201);
  const first=await api('workflows/'+a.id+'/runs','POST',{},201);
  const b=await api('workflows','POST',{graph:nodes('工作流 B')},201);
  const second=await api('workflows/'+b.id+'/runs','POST',{},201);
  try{
    await vi.waitFor(()=>{
      expect(app.store.dispatches(first.id)).toMatchObject([{status:'running'}]);
      expect(app.store.dispatches(second.id)).toMatchObject([{status:'running'}]);
    },{timeout:6000,interval:20});
    const next=await api('workflows/'+a.id,'PUT',{graph:{...design,name:'新版 A'},versionId:a.versionId});
    expect(next.versionId).not.toBe(a.versionId);
    expect(await api('runs/'+first.id+'/graph')).toMatchObject({versionId:a.versionId,graph:{name:'工作流 A'}});
    expect(await api('workflows')).toEqual(expect.arrayContaining([
      expect.objectContaining({id:a.id,activeRunStatus:'running'}),expect.objectContaining({id:b.id,activeRunStatus:'running'}),
    ]));
  }finally{await writeFile(gate,'ready');}
  await Promise.all([runStatus(first.id,'done'),runStatus(second.id,'done')]);
},16000);
