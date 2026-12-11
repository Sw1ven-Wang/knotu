import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { AgentNode, Data, PoolNode } from '@weave/core';
import { startServer } from '../src/server.js';
import { agent, api, app, directory, end, fixtureRoot, graph, launch, link, replaceApp, runStatus, start } from './server-fixture.js';

function design(items:Data[],policy:Partial<PoolNode>={},workerOptions:Partial<AgentNode>={}){
  const worker=agent('worker','codex',{permission:'read-only',prompt:'[pool-assert]',...workerOptions});
  const pool:PoolNode={id:'pool',name:'检查池',type:'pool',items,worker:worker.id,maxConcurrent:2,maxRetries:1,...policy};
  const success={...end,id:'success',name:'全部成功',deliver:'pool.results'};
  const failure={...end,id:'failure',name:'包含失败项',deliver:'pool.results'};
  return graph('只读任务池',[start,pool,worker,success,failure],[
    link('start','pool'),link('pool','success',{op:'equals',field:'failedCount',value:'0'}),
    link('pool','failure',{op:'gte',field:'failedCount',value:'1'}),
  ]);
}

async function poolState(id:string,status:string[]){
  return vi.waitFor(async()=>{
    const result=await api('runs/'+id);
    expect(result.pools[0]?.items.map((item:{status:string})=>item.status)).toEqual(status);
    return result;
  },{timeout:12000,interval:35});
}

it('allocates one item at a time up to the pool cap and aggregates in input order',async()=>{
  const gate=join(fixtureRoot,'release-pool-first');
  const run=await launch(design([
    {description:'slow',taskId:'duplicate',hold:gate},{description:'fast',taskId:'duplicate'},{description:'last',refuse:true},
  ],{maxRetries:0}));
  const inProgress=await poolState(run.id,['running','done','refused']);
  expect(inProgress.status).toBe('running');
  const attempts=app.store.dispatches(run.id).filter(item=>item.turn_kind==='pool_item');
  expect(attempts).toHaveLength(3);
  expect(new Set(attempts.map(item=>item.session_id)).size).toBe(3);
  expect(attempts.every(item=>app.engine.sessions.get(item.session_id!).pool_worker===1&&!item.team_id)).toBe(true);
  expect(app.engine.sessions.canTakeOver(app.engine.sessions.get(attempts[1].session_id!))).toBe(false);
  await writeFile(gate,'ready');
  const done=await runStatus(run.id,'done');
  expect(done.count).toBe(6);
  expect(done.pools[0].status).toBe('done');
  const results=JSON.parse(done.outputs[0]);
  expect(results.map((item:Data)=>[item.index,item.taskId,item.status])).toEqual([
    [0,'duplicate','done'],[1,'duplicate','done'],[2,undefined,'refused'],
  ]);
  expect(new Set(results.map((item:Data)=>item.itemId)).size).toBe(3);
  expect(results[0].output).toEqual({result:'slow'});
  expect(results[2].error).toBe('缺少检查材料');
  expect(done.records.some((record:{title:string})=>record.title==='检查池 → 包含失败项')).toBe(true);
  const accepted=app.store.db.prepare("SELECT count(*) AS n FROM submissions WHERE dispatch_id IN (SELECT id FROM dispatches WHERE run_id=? AND turn_kind='pool_item') AND valid=1").get(run.id);
  expect(accepted?.n).toBe(3);
});

it('takes no CLI for an empty pool and routes through the all-success branch',async()=>{
  const run=await launch(design([]));
  const done=await runStatus(run.id,'done');
  expect(done.count).toBe(3);
  expect(done.pools[0].items).toEqual([]);
  expect(JSON.parse(done.outputs[0])).toEqual([]);
  expect(done.records.some((record:{title:string})=>record.title==='检查池 → 全部成功')).toBe(true);
  expect(app.store.dispatches(run.id)).toHaveLength(0);
});

it('counts failed and refused attempts, rejects oversized results, and resumes the same activation after adding steps',async()=>{
  const flow=design([{fail:true},{refuse:true},{large:true}],{maxConcurrent:1},{prompt:'[pool-json]'});
  flow.limit=3;
  const run=await launch(flow);
  const paused=await runStatus(run.id,'paused');
  expect(paused.reason).toContain('执行上限');
  expect(paused.pools[0].items.map((item:{attempts:number})=>item.attempts)).toEqual([1,0,0]);
  await api('runs/'+run.id+'/continue','POST',{limit:15});
  const done=await runStatus(run.id,'done');
  expect(done.count).toBe(9);
  expect(done.pools[0].id).toBe(paused.pools[0].id);
  expect(done.pools[0].items.map((item:{status:string;attempts:number})=>[item.status,item.attempts])).toEqual([
    ['failed',2],['refused',2],['failed',2],
  ]);
  expect(done.pools[0].items[2].error).toContain('4 KiB');
});

it.each(['pause','restart'] as const)('matrix pool × %s returns clean interrupted items to the queue at maxRetries=0',async reason=>{
  const gate=join(fixtureRoot,'matrix-held-pool');
  const run=await launch(design([{hold:gate,description:'one'},{hold:gate,description:'two'}],{maxConcurrent:2,maxRetries:0}));
  const running=await poolState(run.id,['running','running']);
  const original=app.store.dispatches(run.id);
  await vi.waitFor(()=>expect(original.every(item=>app.store.dispatch(item.id)?.process_clean===0)).toBe(true));
  if(reason==='restart'){
    await app.close({crash:true});
    replaceApp(await startServer({workspace:directory,database:join(directory,'weave.sqlite'),port:0}));
  }else await api('runs/'+run.id+'/pause','POST',{});
  const paused=await poolState(run.id,['queued','queued']);
  expect(paused.status).toBe('paused');
  expect(paused.interrupted).toEqual([]);
  for(const item of paused.pools[0].items)expect(item).toMatchObject({attempts:0,dispatches:1,businessFailures:0,interruptions:1});
  await writeFile(gate,'release');
  await api('runs/'+run.id+'/continue','POST',{});
  const done=await runStatus(run.id,'done');
  expect(done.pools[0].id).toBe(running.pools[0].id);
  expect(done.pools[0].items.map((item:{itemId:string})=>item.itemId)).toEqual(running.pools[0].items.map((item:{itemId:string})=>item.itemId));
  for(const item of done.pools[0].items)expect(item).toMatchObject({status:'done',attempts:1,dispatches:2,businessFailures:0,interruptions:1});
  expect(new Set(app.store.dispatches(run.id).map(item=>item.session_id)).size).toBe(4);
  expect(app.engine.pool.submit(original[0],{itemId:done.pools[0].items[0].itemId,fields:{result:'late'}})).toHaveProperty('error');
},18000);

it('cancels unfinished work when a parallel first-delivery branch wins',async()=>{
  const flow=design([{hold:join(fixtureRoot,'never-release')},{description:'queued'}],{maxConcurrent:1});
  const early={...end,id:'early',finish:'first' as const};
  const side=agent('other','codex',{permission:'read-only'});
  flow.nodes.push(side,early);
  flow.edges.push(link('start','other'),link('other','early'));
  const run=await launch(flow);
  const done=await runStatus(run.id,'done');
  expect(done.pools[0].status).toBe('cancelled');
  expect(done.pools[0].items.map((item:{status:string})=>item.status)).toEqual(['cancelled','cancelled']);
  expect(app.store.dispatches(run.id).find(item=>item.turn_kind==='pool_item')?.status).toBe('cancelled');
});

it('binds one produced array and accepts the same result over the non-MCP launcher',async()=>{
  const flow=design([],{items:undefined,source:'source.items',maxConcurrent:1,maxRetries:0},{cli:'antigravity'});
  const source=agent('source','codex',{permission:'read-only',prompt:'[pool-source]',fields:[{name:'items',type:'array'}]});
  flow.nodes.push(source);
  flow.edges.splice(0,1,link('start','source'),link('source','pool'));
  const run=await launch(flow);
  const done=await runStatus(run.id,'done');
  expect(JSON.parse(done.outputs[0]).map((item:Data)=>item.output)).toEqual([{result:'第一项'},{result:'第二项'}]);
});

it('rejects invalid input shapes, byte limits, writable templates and unrelated orphan roles',async()=>{
  for(const items of [[null],[[]],[{description:'中'.repeat(1400)}],Array.from({length:33},()=>({})),
    Array.from({length:24},()=>({description:'中'.repeat(1000)}))]){
    await api('workflows','POST',{graph:design(items as Data[])},422);
  }
  await api('workflows','POST',{graph:design([],{items:undefined,source:'start.output'})},422);
  await api('workflows','POST',{graph:design([],{},{permission:'workspace-write'})},422);
  const flow=design([]);
  flow.nodes.push(agent('stray','codex',{permission:'read-only'}));
  const saved=await api('workflows','POST',{graph:flow},201);
  const result=await api('workflows/'+saved.id+'/runs','POST',undefined,422);
  expect(JSON.stringify(result)).toContain('stray');
});

it('drains siblings and automatically resumes quota-rejected pool items without spending their attempt',async()=>{
  const gate=join(fixtureRoot,'release-quota-sibling');
  const run=await launch(design([{quotaOnce:join(fixtureRoot,'quota-once')},{hold:gate},{description:'later'}],
    {maxConcurrent:2,maxRetries:0}));
  const draining=await poolState(run.id,['quota','running','queued']);
  expect(draining.status).toBe('running');
  expect(draining.pools[0].items[0].attempts).toBe(0);
  await writeFile(gate,'ready');
  const paused=await runStatus(run.id,'paused');
  expect(paused.quotaPaused).toBe(true);
  expect(paused.autoResumeAt).toBeGreaterThan(Date.now());
  expect(paused.interrupted).toEqual([]);
  expect(paused.pools[0].items.map((item:{status:string})=>item.status)).toEqual(['quota','done','queued']);
  const done=await runStatus(run.id,'done');
  expect(done.pools[0].items.map((item:{status:string;attempts:number})=>[item.status,item.attempts]))
    .toEqual([['done',1],['done',1],['done',1]]);
  expect(app.store.dispatches(run.id).map(item=>item.attempt)).toEqual([1,1,2,1]);
},12000);

it('cancels queued and interrupted items when the operator terminates a paused Run',async()=>{
  const run=await launch(design([{hold:join(fixtureRoot,'never-release')},{}],{maxConcurrent:1}));
  await poolState(run.id,['running','queued']);
  await api('runs/'+run.id+'/pause','POST',{});
  await vi.waitFor(()=>expect(app.store.dispatches(run.id).every(item=>item.process_clean===1)).toBe(true));
  const done=await vi.waitFor(()=>api('runs/'+run.id+'/terminate','POST',{}));
  expect(done.terminatedAt).toBeTruthy();
  expect(done.pools[0].items.map((item:{status:string})=>item.status)).toEqual(['cancelled','cancelled']);
});

it('keeps two loop activations separate and commits once for each',async()=>{
  const flow=design([{taskId:'same'}],{maxRetries:0},{prompt:'[pool-json]'});
  flow.nodes=flow.nodes.filter(node=>node.id!=='failure');
  flow.nodes.push({id:'again',type:'loop',name:'循环',maxReworks:1});
  flow.edges=[link('start','pool'),
    link('pool','again',{op:'custom',expr:'round == 1'}),
    link('again','pool'),
    link('pool','success',{op:'round',value:'2'}),
  ];
  const run=await launch(flow);
  const done=await runStatus(run.id,'done');
  expect(done.pools).toHaveLength(2);
  expect(done.pools[0].items[0].itemId).not.toBe(done.pools[1].items[0].itemId);
  expect(done.count).toBe(7);
});

it('rotates between Runs competing with pool work for the last CLI slot',async()=>{
  const firstGate=join(fixtureRoot,'fair-first'),secondGate=join(fixtureRoot,'fair-second'),lastGate=join(fixtureRoot,'fair-last');
  const first=await launch(design([{hold:firstGate},{hold:secondGate},{hold:lastGate}]));
  await poolState(first.id,['running','running','queued']);
  const side=agent('side','codex',{permission:'read-only'});
  const second=await launch(graph('另一运行',[start,side,end],[link('start','side'),link('side','end')]));
  expect(app.store.dispatches(second.id)).toHaveLength(0);
  await writeFile(firstGate,'ready');
  await writeFile(secondGate,'ready');
  await runStatus(second.id,'done');
  expect((await api('runs/'+first.id)).status).toBe('running');
  await writeFile(lastGate,'ready');
  await runStatus(first.id,'done');
},12000);

it('limits pool attempts with the shared communication dispatch ledger',async()=>{
  const gate=join(fixtureRoot,'ledger-gate');
  const run=await launch(design([{hold:gate},{}],{maxConcurrent:1,maxRetries:0},{prompt:'[pool-json]'}));
  await poolState(run.id,['running','queued']);
  const insert=app.store.db.prepare(`INSERT INTO dispatches(id,run_id,node_key,token_id,attempt,status,started_at,turn_kind)
    VALUES(?,?,'worker',?,1,'done',?,'discussion')`);
  for(let index=0;index<99;index++)insert.run('ledger-'+index,run.id,'old-'+index,app.store.timestamp());
  expect(app.engine.channels.hasBudget(run.id)).toBe(false);
  await writeFile(gate,'ready');
  const done=await runStatus(run.id,'done');
  expect(done.pools[0].items[1]).toMatchObject({status:'failed',attempts:0,error:'Run 通信派发预算已耗尽。'});
  expect(app.store.dispatches(run.id).filter(item=>item.turn_kind==='pool_item')).toHaveLength(1);
});

it('gives queued planning work a free slot while a pool has more items',async()=>{
  const firstGate=join(fixtureRoot,'planning-first'),hold=join(fixtureRoot,'planning-hold');
  const run=await launch(design([{hold:firstGate},{hold},{hold}],{maxRetries:0},{prompt:'[pool-json]'}));
  await poolState(run.id,['running','running','queued']);
  const saved=await api('workflows','POST',{graph:graph('规划',[start,end],[link('start','end')])},201);
  const url='workflows/'+saved.id+'/planning';
  const session=await api(url,'POST',{versionId:saved.versionId},201);
  const queued=await api(url+'/turns','POST',{sessionId:session.id,expectedRevision:session.revision,requestKey:'pool-gives-way',text:'只读调研'},202);
  expect(queued.status??queued.turn?.status).toBe('queued');
  await writeFile(firstGate,'ready');
  await vi.waitFor(async()=>{
    const next=await api(url);
    expect(next.turns[0].status).toBe('done');
  },{timeout:8000});
  await writeFile(hold,'ready');
  await runStatus(run.id,'done');
},12000);

it('matrix pool × quota preserves the absolute reset after a slower sibling drains',async()=>{
  const gate=join(fixtureRoot,'release-after-original-reset');
  const run=await launch(design([{quotaOnce:join(fixtureRoot,'absolute-quota-once')},{hold:gate}],
    {maxConcurrent:2,maxRetries:0}));
  await poolState(run.id,['quota','running']);
  const quota=app.store.db.prepare("SELECT quota_reset_at, quota_provider FROM pool_items WHERE status='quota'").get()!;
  expect(quota.quota_provider).toBe('codex');
  const reset=Number(quota.quota_reset_at);
  expect(reset).toBeGreaterThan(Date.now());
  await new Promise(resolve=>setTimeout(resolve,Math.max(0,reset-Date.now())+50));
  const scheduler=vi.spyOn(app.engine['quota'],'failure');
  await writeFile(gate,'release');
  const done=await runStatus(run.id,'done');
  expect(scheduler.mock.calls[0]?.[1].resetAt).toBe(reset);
  expect(done.pools[0].items[0]).toMatchObject({attempts:1,dispatches:2,businessFailures:0,interruptions:0});
},14000);

it('uses a valid pool submission when the native CLI fails during shutdown',async()=>{
  const run=await launch(design([{description:'accepted',tailError:true}],{maxRetries:0}));
  const done=await runStatus(run.id,'done');
  expect(done.pools[0].items[0]).toMatchObject({status:'done',attempts:1,dispatches:1,businessFailures:0,output:{result:'accepted'}});
  expect(done.records).toContainEqual(expect.objectContaining({title:'检查池 → 全部成功'}));
});
