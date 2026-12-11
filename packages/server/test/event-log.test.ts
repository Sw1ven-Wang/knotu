import { DatabaseSync } from 'node:sqlite';
import { expect,test,vi } from 'vitest';
import { api,app,agent,linear,launch,runStatus,initArtifactRepo,directory } from './server-fixture.js';
import { hasBwrapIsolation, isWindows } from './platform-skips.js';

test('paginates 1750 events through the actual CLI stream without dropping the tail',async()=>{
  const run=await launch(linear('完整日志',agent('a','codex',{prompt:'[node=a] [long-history]'})));
  // Check that the real writer keeps advancing, even on a slow CI volume.
  let observed=0;
  while(app.store.run(run.id).status==='running'){
    observed=await vi.waitFor(()=>{
      const dispatch=app.store.dispatches(run.id)[0];
      const latest=dispatch?app.engine.sessions.sequence(dispatch.id):0;
      expect(latest>observed||app.store.run(run.id).status!=='running').toBe(true);
      return latest;
    },{timeout:15000,interval:100});
  }
  expect(app.store.run(run.id).status).toBe('done');
  const [dispatch]=app.store.dispatches(run.id);
  const collected:number[]=[];
  let before:number|null=null,tail=true;
  do{
    const data:{events:{seq:number;event:{kind:string;text?:string}}[];before:number|null;discarded:number}=
      await api('dispatches/'+dispatch.id+'/events?tail=200'+(before===null?'':'&before='+before));
    expect(data.events.length).toBeLessThanOrEqual(200);
    expect(data.discarded).toBe(0);
    if(tail){
      // stderr diagnostics can arrive after the final stdout protocol frame.
      expect(data.events.findLast(row=>row.event.kind!=='stderr')?.event.kind).toBe('turn_end');
      expect(data.events.some(row=>row.event.text?.includes('检查记录 1750'))).toBe(true);
      tail=false;
    }
    collected.unshift(...data.events.map(row=>row.seq));
    before=data.before;
  }while(before!==null);
  expect(collected.length).toBeGreaterThan(1750);
  expect(collected).toEqual(collected.map((_,index)=>index+1));
  const forward:number[]=[];
  let after:number|null=0;
  while(after!==null){
    const page:{events:{seq:number}[];after:number|null;gap?:unknown}=await api(
      'dispatches/'+dispatch.id+'/events?tail=167&after='+after);
    expect(page.gap).toBeUndefined();
    expect(page.events.length).toBeLessThanOrEqual(167);
    forward.push(...page.events.map(row=>row.seq));
    after=page.after;
  }
  expect(forward).toEqual(collected);
  // Represent the retained prefix boundary without emitting thousands of extra CLI records.
  app.store.db.prepare('DELETE FROM events WHERE dispatch_id=? AND seq<14').run(dispatch.id);
  app.store.db.prepare('UPDATE dispatches SET event_discarded=13 WHERE id=?').run(dispatch.id);
  const retained=await api('dispatches/'+dispatch.id+'/events?tail=5&after=2');
  expect(retained).toMatchObject({gap:{after:2,retainedFrom:14},discarded:13,after:18});
  expect(retained.events.map((row:{seq:number})=>row.seq)).toEqual([14,15,16,17,18]);
  expect((await api('dispatches/'+dispatch.id+'/events?tail=5&after=18')).gap).toBeUndefined();
},isWindows?120000:18000);

test('keeps committed legacy rows after an interrupted transaction and stores only redacted diagnostics',async()=>{
  const run=await launch(linear('脱敏',agent('a','codex',{permission:'read-only'})));
  await runStatus(run.id,'done');
  const [dispatch]=app.store.dispatches(run.id);
  const next=app.engine.sessions.sequence(dispatch.id)+1;
  app.store.db.prepare('INSERT INTO events(dispatch_id,seq,kind,payload_json,ts) VALUES(?,?,?,?,?)')
    .run(dispatch.id,next,'message',JSON.stringify({kind:'message',text:'legacy row'}),new Date().toISOString());
  const db=new DatabaseSync(app.store.databasePaths()[0]);
  try{
    db.exec('BEGIN');
    db.prepare('INSERT INTO events(dispatch_id,seq,kind,payload_json,ts) VALUES(?,?,?,?,?)')
      .run(dispatch.id,next+1,'raw','{"incomplete":',new Date().toISOString());
  }finally{db.close();}
  const first=await api('dispatches/'+dispatch.id+'/events?tail=200');
  expect(first.events.at(-1)).toEqual({seq:next,event:{kind:'message',text:'legacy row'}});
  const secrets=['unrelated-provider-private-999','Bearer demo-private-bearer','sk-proj-fictitious123456789','ghp_xyz0123456789'];
  await api('providers','POST',{name:'Other',kind:'openai',baseUrl:'http://127.0.0.1:54321',model:'fake',secret:secrets[0]},201);
  const text=secrets.join(' ');
  app.engine.eventLog.append(dispatch,next+1,{kind:'message',text});
  app.engine.eventLog.prompt(dispatch.id,[{kind:'data',text}],true);
  const saved=JSON.stringify([
    app.store.db.prepare('SELECT payload_json FROM events WHERE dispatch_id=? AND seq=?').get(dispatch.id,next+1),
    await api('dispatches/'+dispatch.id+'/prompts'),
  ]);
  for(const secret of secrets)expect(saved).not.toContain(secret);
  expect(saved).toContain('[已隐藏');
  expect(saved).toContain('本步任务');
});

test('keeps the tail and classification of a greater-than-two-MiB tool event',async()=>{
  const run=await launch(linear('大型工具输出',agent('a','codex',{permission:'read-only',prompt:'[long-tool]'})));
  await runStatus(run.id,'done');
  const [dispatch]=app.store.dispatches(run.id);
  const {events}=await api('dispatches/'+dispatch.id+'/events?tail=200');
  const command=events.find(({event}:{event:{kind:string}})=>event.kind==='command').event;
  expect(command).toMatchObject({kind:'command',command:'fixture',output:expect.stringContaining('长工具输出结尾')});
  expect(Buffer.byteLength(JSON.stringify(command))).toBeLessThanOrEqual(256*1024);
  expect(events.findLast((row:{event:{kind:string}})=>row.event.kind!=='stderr')?.event.kind).toBe('turn_end');
},18000);

test.skipIf(!hasBwrapIsolation)('hides the observation database and WAL from the isolated agent',async()=>{
  await initArtifactRepo();
  const paths=app.store.databasePaths().slice(0,3);
  const fixture=Buffer.from(JSON.stringify({paths:[],masked:paths,repository:directory})).toString('base64url');
  const run=await launch(linear('日志保护',agent('a','codex',{workspace:'worktree',
    prompt:'[fixture-isolation='+fixture+'] [write=probe.txt:fixture]'})));
  await runStatus(run.id,'done');
  expect((await api('environment/storage')).events).toBeGreaterThan(0);
},16000);
