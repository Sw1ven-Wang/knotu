import { RunnerDiagnostics, runnerLogLimit } from '../src/runner-diagnostics.js';
import { access, readFile, readdir, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { startServer } from '../src/server.js';
import { expect, test, vi } from 'vitest';
import { ProcessExecutionRunner } from '../src/process-runner.js';
import { runnerEnvironment, StdioLink } from '../src/runner-stdio.js';
import { agent, api, app, channel, directory, end, fixtureRoot, initArtifactRepo, launch, linear, replaceApp, runStatus, start, tool, useProcessRunner } from './server-fixture.js';

test('forwards only explicitly allowed Runner environment and fails closed without test CLI configuration',()=>{
  const filtered=runnerEnvironment({HOME:'/fixture',PATH:'/fixture/bin',OPENAI_API_KEY:'ambient',NODE_OPTIONS:'--inspect',
    HTTP_PROXY:'secret',https_proxy:'lower',NODE_EXTRA_CA_CERTS:'/fixture/ca',KNOTU_TEST_UNKNOWN:'bad',ORCA_SECRET:'secret',VITEST:'1',NODE_ENV:'test',KNOTU_TEST_CLI_CODEX:'/fixture/codex'},['OPENAI_API_KEY']);
  expect(filtered).toEqual({HOME:'/fixture',PATH:'/fixture/bin',NODE_ENV:'test',KNOTU_TEST_CLI_CODEX:'/fixture/codex',
    HTTP_PROXY:'secret',https_proxy:'lower',OPENAI_API_KEY:'ambient',NODE_EXTRA_CA_CERTS:'/fixture/ca'});
  expect(()=>runnerEnvironment({},['NODE_OPTIONS'])).toThrow('保留');
  expect(()=>runnerEnvironment({NODE_ENV:'test'})).toThrow('显式提供假 CLI');
  expect(()=>runnerEnvironment({VITEST:'1',KNOTU_TEST_CLI_CODEX:'/fixture/codex'})).toThrow('显式提供假 CLI');
  expect(()=>runnerEnvironment({KNOTU_TEST_UNKNOWN:'fake'})).not.toThrow();
});

test('writes private bounded redacted Runner diagnostics',async()=>{
  const file=join(fixtureRoot,'runner.stderr.log');
  const log=new RunnerDiagnostics(file,['fixture-proxy-secret']);
  log.write(Buffer.from('x'.repeat(runnerLogLimit)+'\nnetwork: fixture-proxy-'));
  log.write(Buffer.from('secret\n'));
  const result=await readFile(file);
  expect(result.length).toBeLessThanOrEqual(runnerLogLimit);
  expect(result.toString()).toContain('network: [已隐藏]');
  expect(result.toString()).not.toContain('fixture-proxy-secret');
});

test.each([false,true])('starts a read-only workflow and records its native session (process Runner %s)',async remote=>{
  if(remote)await useProcessRunner();
  const run=await launch(linear('只读往返',agent('reader','codex',{permission:'read-only',sessionPolicy:'run'})));
  const done=await runStatus(run.id,'done');
  expect(done.outputs).toHaveLength(1);
  const dispatch=app.store.dispatches(run.id).find(row=>row.node_key==='reader')!;
  const session=app.engine.sessions.get(dispatch.session_id!);
  expect(session.cli_session_id).toBeTruthy();
  const takeover=await api('sessions/'+session.id+'/takeover','POST',{prompt:'follow-up'},202);
  await vi.waitFor(()=>expect(app.store.dispatch(takeover.id)?.status).toBe('done'),{timeout:7000});
  expect(app.engine.sessions.get(session.id).cli_session_id).toBe(session.cli_session_id);
  expect(app.store.dispatch(takeover.id)?.process_clean).toBe(1);
  if(remote){
    expect(app.engine.runner).toBeInstanceOf(ProcessExecutionRunner);
    expect((app.engine.runner as ProcessExecutionRunner).childPid).not.toBe(process.pid);
  }
},16000);

test.each([false,true])('preserves writable isolated output and one-at-a-time coordination (process Runner %s)',async remote=>{
  await initArtifactRepo();
  if(remote)await useProcessRunner();
  const run=await launch(linear('独立写入',agent('writer','codex',{
    workspace:'worktree',permission:'workspace-write',prompt:'[write=runner-proof.txt:isolated writes]',
  })));
  await runStatus(run.id,'done');
  const dispatch=app.store.dispatches(run.id)[0];
  const cwd=app.engine.sessions.get(dispatch.session_id!).cwd!;
  expect(await readFile(join(cwd,'runner-proof.txt'),'utf8')).toBe('isolated writes\n');
  await expect(access(join(directory,'runner-proof.txt'))).rejects.toMatchObject({code:'ENOENT'});
  const status=await api('status');
  expect(status.runnerMode).toBe(remote?'process':'in-process');
  expect(status.maxCli).toBe(remote?1:2);
},12000);

test.each([false,true])('completes delegation and returns to the same supervisor session (process Runner %s)',async remote=>{
  if(remote)await useProcessRunner();
  const leader=agent('lead','codex',{permission:'read-only',sessionPolicy:'run',prompt:tool('knotu_delegate',{to:'child',task:'检查'})});
  const delegate=agent('child','claude',{permission:'read-only'});
  const run=await launch({...linear('委托',leader),nodes:[start,leader,delegate,end],channels:[channel('lead','child')]});
  await runStatus(run.id,'done');
  const lease=app.store.db.prepare('SELECT status FROM delegations WHERE run_id=?').all(run.id);
  expect(lease).toEqual([{status:'done'}]);
  const leaderTurns=app.store.dispatches(run.id).filter(row=>row.node_key==='lead');
  expect(new Set(leaderTurns.map(row=>row.session_id)).size).toBe(1);
  expect(leaderTurns.every(row=>row.process_clean===1)).toBe(true);
},15000);

test.each([false,true])('cleans an ask-user turn before answering and resumes its native session (process Runner %s)',async remote=>{
  if(remote)await useProcessRunner();
  const run=await launch(linear('问答',agent('asker','codex',{
    permission:'read-only',sessionPolicy:'fresh',allowAskUser:true,prompt:'[node=asker] [ask-user=mcp]',
  })));
  const item=await vi.waitFor(async()=>{
    const result=(await api('runs/'+run.id)).interactions[0];
    expect(result).toMatchObject({kind:'question',status:'open'});
    expect(app.store.dispatch(result.dispatchId)).toMatchObject({status:'waiting',process_clean:1});
    return result;
  },{timeout:7500});
  const native=app.engine.sessions.get(item.sessionId).cli_session_id;
  await api('runs/'+run.id+'/interactions/'+item.id,'POST',{expectedRevision:item.revision,answer:'只看测试'});
  expect((await runStatus(run.id,'done')).outputs).toEqual(['只看测试']);
  expect(app.engine.sessions.get(item.sessionId).cli_session_id).toBe(native);
},14000);

test.each([false,true])('cancels an in-flight CLI and releases its process on the same backend (process Runner %s)',async remote=>{
  if(remote)await useProcessRunner();
  const hold=join(fixtureRoot,'cancel-gate');
  const run=await launch(linear('取消',agent('reader','codex',{permission:'read-only',prompt:'[after-tools='+hold+']'})));
  const dispatch=await vi.waitFor(()=>{
    const row=app.store.dispatches(run.id).find(item=>item.node_key==='reader');
    expect(row).toMatchObject({process_clean:0});
    return row!;
  },{timeout:6500});
  await api('runs/'+run.id+'/pause','POST',{});
  await runStatus(run.id,'paused');
  await vi.waitFor(()=>expect(app.store.dispatch(dispatch.id)?.process_clean).toBe(1),{timeout:6500});
  expect(app.store.dispatch(dispatch.id)?.cleanup_error).toBeNull();
},14000);

test('records diagnostic process and cleanup on the subprocess backend',async()=>{
  await useProcessRunner();
  app.engine.startDeep('codex');
  const result=await app.engine.waitDeep('codex');
  expect(result.status).toBe('done');
  expect(app.store.db.prepare("SELECT process_json FROM environment_deep WHERE cli='codex'").get())
    .toEqual({process_json:null});
},14000);

const linux=process.platform==='linux';
const runner=()=>app.engine.runner as ProcessExecutionRunner;
async function waitGone(pid:number){
  return vi.waitFor(async()=>{
    const state=await readFile('/proc/'+pid+'/stat','utf8').catch(error=>{
      if((error as NodeJS.ErrnoException).code==='ENOENT')return '';
      throw error;
    });
    expect(!state||state.slice(state.lastIndexOf(') ')+2).startsWith('Z ')).toBe(true);
  },{timeout:8000});
}
async function gate(name:string){
  const path=join(fixtureRoot,name);
  vi.stubEnv(name,path);
  return path;
}
function waiting(path:string){
  return vi.waitFor(async()=>JSON.parse(await readFile(path+'.waiting','utf8')),{timeout:8000});
}
async function reopen(remote:boolean){
  const database=app.store.databasePaths()[0];
  await app.close({crash:true});
  replaceApp(await startServer({workspace:directory,database,port:0,runnerProcess:remote}));
}

test.skipIf(!linux)('kills a Runner before processReady without letting the gated CLI start',async()=>{
  const path=await gate('FAKE_RUNNER_BEFORE_READY');
  await useProcessRunner();
  const run=await launch(linear('启动前断连',agent('reader','codex',{permission:'read-only'})));
  const mark=await waiting(path);
  expect(app.store.dispatches(run.id)[0].process_json).toBeNull();
  process.kill(runner().childPid!,'SIGKILL');
  await runStatus(run.id,'paused');
  await waitGone(mark.pid);
  expect(app.store.dispatches(run.id)).toHaveLength(1);
  expect(app.store.dispatches(run.id)[0].process_clean).toBe(1);
  expect(app.store.db.prepare('SELECT 1 FROM events WHERE kind=\'session\'').get()).toBeUndefined();
},14000);

test.skipIf(!linux)('holds a committed tool effect after losing the reply and refuses wrong Runner ownership',async()=>{
  const path=await gate('FAKE_RUNNER_TOOL_REPLY');
  await useProcessRunner();
  const run=await launch(linear('回复丢失',agent('writer','codex',{permission:'workspace-write',prompt:'[node=writer]'})));
  await waiting(path);
  const first=app.store.dispatches(run.id)[0];
  const identity=JSON.parse(first.process_json!);
  expect(identity).toMatchObject({runnerId:runner().id,epoch:expect.any(String)});
  expect(await runner().stopOrphanProcess({...identity,runnerId:'wrong-host'})).toBe(false);
  const [boot,tick]=identity.birth.split(':');
  expect(await runner().stopOrphanProcess({...identity,birth:boot+':'+(BigInt(tick)+1n)})).toBe(false);
  expect(()=>process.kill(identity.pid,0)).not.toThrow();
  expect(app.store.db.prepare('SELECT count(*) n FROM submissions WHERE dispatch_id=?').get(first.id)).toEqual({n:1});
  const directoryForTurn=()=>app.store.db.prepare('SELECT turn_directory FROM dispatches WHERE id=?').get(first.id)?.turn_directory;
  const privateDirectory=String(directoryForTurn());
  process.kill(runner().childPid!,'SIGKILL');
  await runStatus(run.id,'paused');
  expect(app.store.dispatch(first.id)?.process_clean).toBe(0);
  await reopen(false);
  expect(app.store.dispatch(first.id)?.cleanup_error).toEqual(expect.stringContaining('人工确认'));
  expect(directoryForTurn()).toBe(privateDirectory);
  await access(privateDirectory);
  await api('runs/'+run.id+'/continue','POST',{},409);
  vi.stubEnv('FAKE_RUNNER_TOOL_REPLY',undefined);
  await reopen(true);
  expect(app.store.dispatch(first.id)).toMatchObject({process_clean:1,cleanup_error:null});
  expect(app.store.dispatches(run.id)).toHaveLength(1);
  expect(app.store.db.prepare('SELECT count(*) n FROM submissions WHERE dispatch_id=?').get(first.id)).toEqual({n:1});
  expect(app.engine.view(run.id).status).toBe('paused');
  await waitGone(identity.pid);
},19000);

test.skipIf(!linux)('does not complete a result while cleanup proof is held back',async()=>{
  const path=await gate('FAKE_RUNNER_CLEANUP');
  await useProcessRunner();
  const run=await launch(linear('结果等待清理',agent('reader','codex',{permission:'read-only'})));
  await waiting(path);
  const first=app.store.dispatches(run.id)[0];
  expect(first).toMatchObject({process_clean:0,status:'running'});
  expect(app.engine.view(run.id).status).toBe('running');
  process.kill(runner().childPid!,'SIGKILL');
  await runStatus(run.id,'paused');
  expect(app.store.dispatch(first.id)?.cleanup_error).toEqual(expect.stringContaining('人工确认'));
  expect(app.store.dispatches(run.id)).toHaveLength(1);
},14000);

test.skipIf(!linux)('parent SIGKILL closes private stdio, cleans the CLI subtree, and restores the interrupted dispatch',async()=>{
  const database=app.store.databasePaths()[0],tag=randomUUID();
  const hold=join(fixtureRoot,'keep-parent-child-running');
  await app.close();
  const entry=fileURLToPath(new URL('./fixtures/runner-ipc-parent.mjs',import.meta.url));
  const parent=spawn(process.execPath,[entry,directory,database],{stdio:['ignore','pipe','pipe']});
  parent.stderr.resume();
  const stopped=once(parent,'exit');
  const lines=createInterface({input:parent.stdout});
  let runnerPid:number|undefined;
  try{
    const ready=await Promise.race([
      once(lines,'line').then(([line])=>JSON.parse(line)),
      stopped.then(([code])=>{throw Error('Test parent exited: '+code);}),
    ]);
    runnerPid=ready.runnerPid;
    const origin=new URL(ready.url).origin;
    const nonce=new URL(ready.bootstrapUrl).hash.slice(11);
    const auth=await fetch(ready.url+'bootstrap',{method:'POST',headers:{Origin:origin,
      'Content-Type':'application/json','X-Knotu-Request':'1'},body:JSON.stringify({nonce})});
    expect(auth.status).toBe(200);
    const cookie=auth.headers.get('set-cookie')!.split(';')[0],{sessionKey}=await auth.json();
    async function post(endpoint:string,input?:unknown){
      const reply=await fetch(ready.url+'api/'+endpoint,{method:'POST',headers:{Origin:origin,
        Cookie:cookie,'X-Knotu-Session':sessionKey,'Content-Type':'application/json','X-Knotu-Request':'1'},
        ...(input===undefined?{}:{body:JSON.stringify(input)})});
      const value=await reply.json();
      expect(reply.status,JSON.stringify(value)).toBe(201);
      return value;
    }
    const flow=await post('workflows',{graph:linear('父进程中断',agent('reader','codex',{
      permission:'read-only',prompt:'[runner-descendant='+tag+'] [after-tools='+hold+']',
    }))});
    const run=await post('workflows/'+flow.id+'/runs');
    const db=new DatabaseSync(database,{readOnly:true});
    let identity:{pid:number}|undefined;
    let descendant:number|undefined;
    try{
      await vi.waitFor(async()=>{
        const row=db.prepare('SELECT process_json,process_clean FROM dispatches WHERE run_id=?').get(run.id);
        expect(row).toMatchObject({process_clean:0,process_json:expect.any(String)});
        identity=JSON.parse(String(row!.process_json));
        for(const pid of (await readdir('/proc')).filter(name=>/^\d+$/.test(name))){
          const argv=await readFile('/proc/'+pid+'/cmdline','utf8').catch(()=> '');
          if(argv.split('\0').includes('knotu-inert-'+tag)){descendant=Number(pid);break;}
        }
        expect(descendant).toBeTruthy();
      },{timeout:8000});
    }finally{db.close();}
    parent.kill('SIGKILL');
    await stopped;
    await Promise.all([waitGone(runnerPid!),waitGone(identity!.pid),waitGone(descendant!)]);
    replaceApp(await startServer({workspace:directory,database,port:0,runnerProcess:true}));
    expect((await runStatus(run.id,'paused')).status).toBe('paused');
    const dispatches=app.store.dispatches(run.id);
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]).toMatchObject({process_clean:1,cleanup_error:null});
  }finally{
    lines.close();
    if(parent.exitCode===null&&parent.signalCode===null)parent.kill('SIGKILL');
    await stopped;
    if(runnerPid)await waitGone(runnerPid);
  }
},22000);

test.skipIf(!linux)('retains the durable process handle when the Runner dies before startAck',async()=>{
  await useProcessRunner();
  const held=Promise.withResolvers<void>();
  const record=app.store.recordProcess.bind(app.store);
  vi.spyOn(app.store,'recordProcess').mockImplementation((id,identity)=>{
    record(id,identity);
    return held.promise;
  });
  try{
    const run=await launch(linear('开始确认丢失',agent('reader','codex',{permission:'read-only'})));
    const dispatch=await vi.waitFor(()=>{
      const row=app.store.dispatches(run.id)[0];
      expect(row).toMatchObject({process_clean:0});
      return row;
    },{timeout:6500});
    const identity=JSON.parse(dispatch.process_json!);
    process.kill(runner().childPid!,'SIGKILL');
    await runStatus(run.id,'paused');
    expect(app.store.dispatch(dispatch.id)?.process_json).toBe(dispatch.process_json);
    expect(app.store.db.prepare("SELECT 1 FROM events WHERE dispatch_id=? AND kind='session'").get(dispatch.id)).toBeUndefined();
    await waitGone(identity.pid);
    await reopen(true);
    expect(app.store.dispatch(dispatch.id)).toMatchObject({process_clean:1,cleanup_error:null});
    expect(app.store.dispatches(run.id)).toHaveLength(1);
  }finally{held.resolve();}
},16000);

test.each([false,true])('preserves typed quota failure and cleans the process (process Runner %s)',async remote=>{
  if(remote)await useProcessRunner();
  const run=await launch(linear('额度错误',agent('reader','codex',{permission:'read-only',prompt:'[quota-always]'})));
  expect((await runStatus(run.id,'paused')).reason).toContain('额度耗尽');
  expect(app.store.dispatches(run.id)[0]).toMatchObject({process_clean:1,cleanup_error:null});
},12000);

test('the private stdio reader reassembles split frames and rejects an oversized header before allocating',()=>{
  const input=new PassThrough(),output=new PassThrough();
  const frames:unknown[]=[];
  const stopped=vi.fn();
  const channel=new StdioLink(output,input,frame=>frames.push(frame),stopped);
  const body=Buffer.from(JSON.stringify({type:'test',value:'partial UTF-8 分帧'}));
  const header=Buffer.alloc(4);
  header.writeUInt32BE(body.length);
  input.write(header.subarray(0,2));
  input.write(Buffer.concat([header.subarray(2),body.subarray(0,body.length-1)]));
  expect(frames).toEqual([]);
  input.write(body.subarray(body.length-1));
  expect(frames).toEqual([{type:'test',value:'partial UTF-8 分帧'}]);
  header.writeUInt32BE(20*1024*1024);
  input.write(header);
  expect(stopped).toHaveBeenCalledOnce();
  expect(()=>channel.send({type:'test'})).toThrow('通道已断开');
});

test('materializes an authorized file for a reader in the subprocess Runner',async()=>{
  await initArtifactRepo();
  await useProcessRunner();
  const artifact={name:'artifact',type:'artifact'} as const;
  const writer=agent('file','codex',{workspace:'worktree',fields:[artifact],
    prompt:'[node=file] [write=note.txt:<script>fixture</script>] [file-artifact]'});
  const reader=agent('read','antigravity',{permission:'read-only',workspace:'worktree',prompt:'[node=read] [read-file-input]',
    inputs:[{...artifact,name:'report',source:'file.artifact',first:true,rework:true}]});
  const run=await launch(linear('文件上下游',writer,reader));
  const result=await runStatus(run.id,'done');
  expect(result.files).toHaveLength(1);
  expect(app.store.dispatches(run.id).every(row=>row.process_clean===1)).toBe(true);
},13000);
