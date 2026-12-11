import { expect, test, vi } from 'vitest';
import { loadWeb, webRun } from './web-harness.js';

const pending={id:'a',activeRunStatus:'running',waitingApprovals:1,waitingAnswers:2,hasRuns:true};
const runA={...webRun('run-a','a'),status:'running',started_at:'2026-01-01',waitingApprovals:1};
const runOther={...webRun('run-other','a'),status:'done',started_at:'2026-01-02',waitingAnswers:2};
const entries=(...seqs:number[])=>seqs.map(seq=>({seq,event:{kind:'message',text:'event '+seq}}));

test('replays revisions around the snapshot and ignores an old workflow response',async()=>{
  const web=await loadWeb();
  const result=await web.evaluate<Promise<unknown>>(`(async()=>{
    const reads=[], activity=[], runs=[], snapshots=[], invalidations=[];
    const feed=createRunFeed(id=>new Promise(resolve=>reads.push({id,resolve})),{
      activity:item=>activity.push(item.waitingAnswers),summary:run=>runs.push(run.id),
      snapshot:(items,scope)=>snapshots.push([scope.workflowId,...items.map(item=>item.id)]),
      invalidate:(...args)=>invalidations.push(args),error:error=>{throw error}
    });
    const socket={readyState:1,send(){},close(){throw Error('Unexpected close')}};
    const scope=(workflowId,runId)=>({key:workflowId,scope:{workflowId,runId}});
    feed.open(socket);
    feed.subscribe(scope('a','stale'));
    feed.receive({type:'subscribed',generation:1,epoch:'old'});
    feed.subscribe(scope('b','selected'));
    feed.receive({type:'subscribed',generation:2,epoch:'new'});
    const delta=(revision,id,waitingAnswers,epoch='new',generation=2)=>({type:'runSummary',
      revision,generation,epoch,run:{id,workflowId:'b'},workflow:{id:'b',waitingAnswers}});
    feed.receive(delta(5,'selected',3));feed.receive(delta(3,'other',2));
    feed.receive(delta(3,'other',2));feed.receive(delta(6,'foreign',10,'old'));
    reads[1].resolve({epoch:'new',revision:2,workflows:[{id:'b',waitingAnswers:1}],runs:[]});
    await Promise.resolve();
    reads[0].resolve({epoch:'old',revision:1,workflows:[{id:'a',waitingAnswers:50}],runs:[]});
    await Promise.resolve();
    feed.receive(delta(4,'other',4));
    feed.receive(delta(1,'ignored',7));
    const detail={type:'runInvalidated',runId:'selected',workflowId:'b',generation:2,epoch:'new',revision:7};
    feed.receive({...detail,generation:1});feed.receive(detail);feed.receive(detail);
    return {activity,runs,snapshots,invalidations};
  })()`);
  expect(result).toEqual({activity:[1,2,3],runs:['other','selected','other'],
    snapshots:[['b','other','selected']],invalidations:[['selected','b']]});
});

test('refreshes the pinned run across a server epoch and keeps idle tabs list-only',async()=>{
  let epoch='old',revision=3;
  const web=await loadWeb({stream:true,handle:({path})=>{
    if(path==='/api/run-stream/a')return {epoch,revision,workflows:[pending],runs:[runOther,runA]};
    if(path==='/api/runs/run-other')return {...runOther,revision};
  }});
  const ack=(socket:typeof web.socket)=>{
    socket.receive({type:'subscribed',generation:socket.sent.at(-1)!.generation,epoch});
  };
  web.window.sessionStorage.setItem('knotu.pendingRun.a','run-other');
  await web.socket.open();ack(web.socket);
  await vi.waitFor(()=>expect(web.evaluate('currentRun?.id')).toBe('run-other'));
  expect(web.document.title).toMatch(/^\(3\)/);
  expect(web.socket.sent.at(-1)).toMatchObject({runId:'run-other'});
  ack(web.socket);
  Object.defineProperty(web.document,'hidden',{value:true,configurable:true});
  web.document.dispatchEvent(new web.window.Event('visibilitychange'));
  expect(web.socket.sent.at(-1)).not.toHaveProperty('runId');
  ack(web.socket);
  const updates=web.requests.filter(request=>request.path==='/api/runs/run-other').length;
  web.socket.receive({type:'runInvalidated',generation:web.socket.sent.at(-1)!.generation,epoch,
    revision:4,runId:'run-other',workflowId:'a'});
  await Promise.resolve();
  expect(web.requests.filter(request=>request.path==='/api/runs/run-other')).toHaveLength(updates);
  web.socket.close();
  epoch='new';revision=7;
  Object.defineProperty(web.document,'hidden',{value:false,configurable:true});
  await vi.waitFor(()=>expect(web.connections).toHaveLength(2),{timeout:2500});
  await web.connections[1].open();ack(web.connections[1]);
  await vi.waitFor(()=>expect(web.evaluate('currentRun?.revision')).toBe(7));
  expect(web.window.sessionStorage.getItem('knotu.pendingRun.a')).toBe('run-other');
});

test('fills multiple logs across reconnect without moving a historical page or repainting a switched session',async()=>{
  let offline=false;
  let stalePage:((value:unknown)=>void)|undefined;
  const web=await loadWeb({stream:true,handle:({path})=>{
    if(path==='/api/run-stream/a')return {epoch:'boot',revision:1,workflows:[],runs:[]};
    if(path==='/api/workflows/a/sessions/worker')return ['first','second'].map(id=>({id,cli:'codex',policy:'run'}));
    if(path==='/api/sessions/first/turns')return [{id:'one',status:'done'}];
    if(path==='/api/sessions/second/turns')return [{id:'two',status:'running'}];
    if(path==='/api/dispatches/one/events?tail=200')return {events:entries(...(offline?[8,9,10]:[4,5])),before:4,discarded:0};
    if(path==='/api/dispatches/one/events?tail=200&before=4')return {events:entries(1,2,3),before:null,discarded:0};
    if(path==='/api/dispatches/one/events?tail=200&after=5')return offline?
      {events:entries(6,7),after:7,discarded:0}:{events:[],after:null,discarded:0};
    if(path==='/api/dispatches/one/events?tail=200&after=7')return {events:entries(8,9,10),after:null,discarded:0};
    if(path==='/api/dispatches/one/events?tail=200&after=10')return new Promise(resolve=>{stalePage=resolve;});
    if(path==='/api/dispatches/two/events?tail=200')return {events:entries(30),before:null,discarded:0};
    if(path==='/api/dispatches/two/events?tail=200&after=30')return {events:entries(35,36),after:null,discarded:4,
      gap:{after:30,retainedFrom:35}};
  }});
  const ack=(socket:typeof web.socket)=>{
    socket.receive({type:'subscribed',generation:socket.sent.at(-1)!.generation,epoch:'boot'});
  };
  await web.socket.open();ack(web.socket);
  web.evaluate("openNodeSession(find('worker'),'unavailable-session')");
  const visible=()=>[...web.document.querySelectorAll('.sessionEventRow')].map(row=>Number((row as HTMLElement).dataset.seq));
  await vi.waitFor(()=>expect(visible()).toEqual([4,5]));
  web.select<HTMLButtonElement>('[data-earlier]').click();
  await vi.waitFor(()=>expect(visible()).toEqual([1,2,3]));
  web.socket.close();offline=true;
  await vi.waitFor(()=>expect(web.connections).toHaveLength(2),{timeout:2500});
  const socket=web.connections[1];await socket.open();ack(socket);
  const publish=(seq:number)=>socket.receive({type:'output',runId:'run-a',workflowId:'a',sessionId:'first',
    dispatchId:'one',seq,event:entries(seq)[0].event});
  publish(10);publish(9);publish(10);
  await vi.waitFor(()=>expect(web.evaluate("sessionPanel.rows.get('one').head")).toBe(10));
  expect(visible()).toEqual([1,2,3]);
  expect(web.requests.some(request=>request.path.endsWith('dispatches/one/events?tail=200&after=7'))).toBe(true);
  web.select<HTMLButtonElement>('[data-latest]').click();
  await vi.waitFor(()=>expect(visible()).toEqual([8,9,10]));
  await vi.waitFor(()=>expect(stalePage).toBeDefined());
  web.input('.sessionMenu','second');
  await vi.waitFor(()=>expect(visible()).toEqual([35,36]));
  stalePage?.({events:entries(11),after:null,discarded:0});
  await Promise.resolve();
  expect(visible()).toEqual([35,36]);
  expect(web.select('.sessionPageNote').textContent).toContain('断线期间');
});

test('appends a live burst on an animation frame and preserves existing event nodes and selection',async()=>{
  const web=await loadWeb({handle:({path})=>{
    if(path==='/api/workflows/a/sessions/worker')return [{id:'first',cli:'codex',policy:'run'}];
    if(path==='/api/sessions/first/turns')return [{id:'one',status:'running'}];
    if(path==='/api/dispatches/one/events?tail=200')return {events:entries(1,2),before:null,discarded:0};
  }});
  web.evaluate("openNodeSession(find('worker'))");
  await vi.waitFor(()=>expect(web.document.querySelectorAll('.sessionEventRow')).toHaveLength(2));
  const first=web.select('[data-seq="1"]');
  const text=first.querySelector('p')!.firstChild!;
  const selection=web.window.getSelection()!;
  selection.collapse(text,0);
  selection.extend(text,5);
  for(let seq=3;seq<=16;seq++)web.socket.receive({type:'output',workflowId:'a',
    sessionId:'first',dispatchId:'one',seq,event:entries(seq)[0].event});
  expect(web.document.querySelectorAll('.sessionEventRow')).toHaveLength(2);
  await vi.waitFor(()=>expect(web.document.querySelectorAll('.sessionEventRow')).toHaveLength(16));
  expect(web.select('[data-seq="1"]')).toBe(first);
  expect(selection.toString()).toBe('event');
});
