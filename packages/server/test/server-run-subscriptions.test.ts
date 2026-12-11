import { EventEmitter, once } from 'node:events';
import { expect, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import { RunStream } from '../src/run-stream.js';
import { agent, api, app, browserAuth, end, graph, launch, linear, link, runStatus, start } from './server-fixture.js';

class Peer extends EventEmitter {
  readonly frames:string[]=[];
  readyState=1;
  bufferedAmount=0;
  send(packet:string){this.frames.push(packet);}
  terminate(){this.readyState=3;this.emit('close');}
  close(){this.terminate();}
  attach(stream:RunStream,legacy=false){stream.attach(this as unknown as WebSocket,legacy,()=>{});}
  subscribe(selection:Record<string,unknown>){
    this.emit('message',Buffer.from(JSON.stringify({type:'subscribe',generation:1,dispatchIds:[],
      planning:false,sessions:false,...selection})));
    this.frames.length=0;
  }
}

test('measures fixed pool fan-out without assembling unselected details and recovers a backlogged peer',async()=>{
  const worker=agent('worker','codex',{permission:'read-only',prompt:'[pool-assert]'});
  const run=await launch(graph('固定订阅负载',[start,
    {id:'pool',name:'只读池',type:'pool',items:[{description:'a'},{description:'b'},{description:'c'}],
      worker:worker.id,maxConcurrent:1,maxRetries:0},worker,end],
    [link('start','pool'),link('pool','end')]));
  const completed=await runStatus(run.id,'done');
  expect(completed.pools[0].items).toHaveLength(3);
  const view=app.engine.streamView();
  const stream=new RunStream(app.store,()=>view);
  const full=vi.spyOn(view,'view');
  const queries=vi.spyOn(app.store.db,'prepare');
  const runList=Array.from({length:4},()=>new Peer());
  const details=new Peer();
  const legacy=new Peer();
  const stats=(peers:Peer[])=>{
    for(const peer of peers)peer.frames.length=0;
    full.mockClear();queries.mockClear();
    for(let i=0;i<8;i++)stream.changed(run.id);
    const frameTypes=peers.flatMap(peer=>peer.frames.map(frame=>JSON.parse(frame).type));
    return {views:full.mock.calls.length,queries:queries.mock.calls.length,frames:frameTypes.length,
      bytes:peers.reduce((sum,peer)=>sum+peer.frames.reduce((total,frame)=>total+Buffer.byteLength(frame),0),0),
      invalidations:frameTypes.filter(type=>type==='runInvalidated').length};
  };
  try{
    const idle=new Peer();idle.attach(stream);
    const zero=stats([idle]);
    for(const peer of runList){peer.attach(stream);peer.subscribe({workflowId:completed.workflowId});}
    const list=stats(runList);
    details.attach(stream);details.subscribe({workflowId:completed.workflowId,runId:run.id});
    const selected=stats([...runList,details]);
    const beforeRead=queries.mock.calls.length;
    await api('runs/'+run.id);
    const detailRead={queries:queries.mock.calls.length-beforeRead,views:full.mock.calls.length};
    legacy.attach(stream,true);
    const old=stats([...runList,details,legacy]);
    expect(zero).toEqual({views:0,queries:0,frames:0,bytes:0,invalidations:0});
    expect(list).toMatchObject({views:0,queries:24,frames:32,invalidations:0});
    expect(selected).toMatchObject({views:0,queries:24,frames:48,invalidations:8});
    expect(detailRead.views).toBe(1);
    expect(old.views).toBe(8);
    expect(old.bytes).toBeGreaterThan(selected.bytes);
    console.info('M15 D subscriptions',JSON.stringify({zero,list,selected,detailRead,legacyComparison:old}));
    legacy.terminate();

    const [dispatch]=app.store.dispatches(run.id);
    const output={type:'output',workflowId:completed.workflowId,runId:run.id,dispatchId:dispatch.id,
      nodeId:'worker',seq:10,event:{kind:'message',text:'fixture output'}};
    details.frames.length=0;
    stream.publish(output);
    expect(details.frames.map(frame=>JSON.parse(frame).type)).toEqual(['runProgress']);
    const subscribed=new Peer();
    subscribed.attach(stream);subscribed.subscribe({workflowId:completed.workflowId,dispatchIds:[dispatch.id]});
    stream.publish(output);
    expect(subscribed.frames.map(frame=>JSON.parse(frame).type)).toEqual(['output']);
    expect(runList.every(peer=>peer.frames.every(frame=>JSON.parse(frame).type==='runSummary'))).toBe(true);

    runList[0].bufferedAmount=512*1024;
    stream.changed(run.id);
    expect(runList[0].readyState).toBe(3);
    const reconnected=new Peer();reconnected.attach(stream);
    reconnected.subscribe({workflowId:completed.workflowId});
    expect(stream.snapshot(completed.workflowId)).toMatchObject({epoch:stream.epoch,
      runs:[{id:run.id,status:'done'}]});
    stream.changed(run.id);
    expect(JSON.parse(reconnected.frames[0])).toMatchObject({type:'runSummary',run:{id:run.id,status:'done'}});
  }finally{full.mockRestore();queries.mockRestore();}
});

test('serves authenticated stream snapshots and scopes actual WebSocket subscriptions',async()=>{
  const auth=await browserAuth();
  const create=async(name:string)=>api('workflows','POST',{graph:linear(name,agent('a','codex',{permission:'read-only'}))},201);
  const selected=await create('已订阅');
  const other=await create('仅计数');
  const socket=new WebSocket(app.url.replace(/^http/,'ws')+'api/events?stream=1',['weave','session.'+auth['X-Weave-Session']],
    {origin:new URL(app.url).origin,headers:{Cookie:auth.Cookie}});
  const updates:Record<string,any>[]=[];
  socket.on('message',frame=>updates.push(JSON.parse(frame.toString())));
  await once(socket,'open');
  try{
    const send=(generation:number,runId?:string)=>socket.send(JSON.stringify({type:'subscribe',
      generation,workflowId:selected.id,runId,dispatchIds:[],sessions:false,planning:false}));
    send(1);
    await vi.waitFor(()=>expect(updates[0]).toMatchObject({type:'subscribed',generation:1}));
    const snapshot=await api('run-stream/'+selected.id);
    expect(snapshot).toMatchObject({epoch:updates[0].epoch,runs:[]});
    const response=await fetch(app.url+'api/run-stream/'+selected.id);
    expect(response.status).toBe(403);
    const unrelated=await api('workflows/'+other.id+'/runs','POST',undefined,201);
    await runStatus(unrelated.id,'done');
    await vi.waitFor(()=>expect(updates.some(frame=>frame.workflow?.id===other.id)).toBe(true));
    expect(updates.filter(frame=>frame.workflow?.id===other.id).every(frame=>!Object.hasOwn(frame,'run'))).toBe(true);
    const run=await api('workflows/'+selected.id+'/runs','POST',undefined,201);
    await runStatus(run.id,'done');
    expect(updates.some(frame=>frame.run?.id===run.id)).toBe(true);
    expect(updates.some(frame=>frame.type==='runInvalidated')).toBe(false);
    send(2,unrelated.id);
    const [code]=await once(socket,'close');
    expect(code).toBe(1008);
  }finally{socket.terminate();}
});
