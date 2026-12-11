import { createHash } from 'node:crypto';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { decodeRunnerFrame, encodeRunnerFrame, RunnerSequence, wire } from '../src/runner-protocol.js';
import type { RunnerEvent, TurnEnvelope } from '../src/runner-protocol.js';
import { runProtocolTurn, turnAddress, TurnResources } from '../src/runner-channel.js';
import { makeAdapter } from '../src/runner.js';
import type { Cli } from '@weave/core';
import type { RunnerTurn } from '../src/execution-runner.js';
import { Store } from '../src/store.js';
import { ToolCallJournal } from '../src/engine/tool-call-journal.js';

async function collect<T>(source:AsyncIterable<T>){
  const result:T[]=[];
  for await(const item of source)result.push(item);
  return result;
}

test('strict encoding rejects unsupported versions, bad payloads, paths, functions, and oversized or deep frames',()=>{
  const address=turnAddress();
  const frame:TurnEnvelope={...address,type:'turn',cli:'codex',mode:'workflow',useMcp:false,
    lease:{runnerId:address.runnerId,id:'lease',generation:1,access:'read-only'},sections:[{kind:'task',text:'test'}],
    artifacts:[],isolation:{outerAvailable:false,nestedUnavailable:false,mountState:false}};
  expect(decodeRunnerFrame(encodeRunnerFrame(frame))).toEqual(frame);
  for(const extra of [{version:2},{cwd:'/private/path'},{signal:new AbortController().signal},{env:{KEY:'secret'}},
    {address:()=>{}},{lease:{...frame.lease,id:'/private/lease'}},
    {sections:[{kind:'task',text:'x'.repeat(8*1024*1024+1)}]},{sections:[{kind:'inputs',value:{deep:JSON.parse('['.repeat(50)+'0'+']'.repeat(50))}}]}]){
    expect(()=>decodeRunnerFrame(JSON.stringify({...frame,...extra,invalid:true}))).toThrow();
    expect(()=>encodeRunnerFrame({...frame,...extra} as TurnEnvelope)).toThrow();
  }
  expect(()=>decodeRunnerFrame('malformed-credential-sentinel')).toThrow('Runner 协议帧无效');
});

test('accepts events once per attempt and rejects gaps or a different owner',()=>{
  const address=turnAddress(2);
  const sequencer=new RunnerSequence(address);
  const first:RunnerEvent={...address,type:'event',seq:1,event:{kind:'message',text:'test'}};
  expect(sequencer.accept(wire(first))).toBe(true);
  expect(sequencer.accept(wire(first))).toBe(false);
  expect(()=>sequencer.accept({...first,seq:3})).toThrow('序号不连续');
  expect(()=>sequencer.accept({...first,seq:2,attempt:3})).toThrow('归属不匹配');
  expect(sequencer.accept({...first,seq:2})).toBe(true);
});

test('workspace and credential references are scoped, expiring, and revocable',()=>{
  const resources=new TurnResources(),owner=turnAddress(),other=turnAddress();
  const cwd=tmpdir();
  const ref=resources.lease(owner,'read-only',{cwd,readOnlyRoots:[]});
  expect(()=>resources.resolve(other,ref)).toThrow('租约无效');
  expect(()=>resources.resolve(owner,{...ref,generation:2})).toThrow('租约无效');
  expect(()=>resources.resolve(owner,{...ref,access:'full'})).toThrow('租约无效');
  expect(resources.resolve(owner,structuredClone(ref)).cwd).toBe(cwd);
  const profile={kind:'openai' as const,baseUrl:'http://localhost',model:'fixture',secret:'selected-secret-sentinel'};
  const credential=resources.issue(owner,profile,1000);
  expect(JSON.stringify(credential)).not.toContain(profile.secret);
  expect(()=>resources.redeem(other,credential,2000)).toThrow('凭据引用无效');
  expect(()=>resources.redeem(owner,credential,61000)).toThrow('已过期');
  expect(resources.redeem(owner,structuredClone(credential),2000)).toEqual(profile);
  expect(()=>resources.redeem(owner,credential,2000)).toThrow('凭据引用无效');
  resources.release(ref);
  expect(()=>resources.resolve(owner,ref)).toThrow('租约无效');
});

test('renders only authorized same-run attachments with validated content',async()=>{
  const cwd=await mkdtemp(join(tmpdir(),'weave-wire-artifact-'));
  const controller=new AbortController();
  try{
    const content=Buffer.from('inert artifact');
    const digest=createHash('sha256').update(content).digest('hex');
    const ref={runId:'current',id:'id',digest};
    const artifact={id:ref.id,sha:digest,kind:'file'};
    const runner={async *runTurn(_cli:Cli,request:RunnerTurn){yield {kind:'message' as const,text:request.prompt};}};
    const base={cwd,readOnlyRoots:[],useMcp:false,sections:[{kind:'inputs' as const,value:{artifact}}],redactions:[],
      isolation:{outerAvailable:false,nestedUnavailable:false,mountState:false},signal:controller.signal,
      turnDirectory:cwd,attachments:[{ref,artifact,content,name:'readable.txt'}]};
    await expect(collect(runProtocolTurn(runner,turnAddress(),'codex',{...base,runId:'different'}))).rejects.toThrow('产物归属');
    await expect(collect(runProtocolTurn(runner,turnAddress(),'codex',{...base,runId:'current',
      attachments:[{...base.attachments[0],content:Buffer.from('mismatch')}]}))).rejects.toThrow('摘要');
    const events=await collect(runProtocolTurn(runner,turnAddress(),'codex',{...base,runId:'current'}));
    expect(events[0]).toMatchObject({text:expect.stringContaining(JSON.stringify(join(cwd,'inputs','id','readable.txt')).slice(1,-1))});
    expect(await readFile(join(cwd,'inputs','id','readable.txt'))).toEqual(content);
  }finally{await rm(cwd,{recursive:true,force:true});}
});

test.skipIf(process.platform!=='linux'&&process.platform!=='win32')('holds the fake CLI process gate until startAck and independently acknowledges cleanup',async()=>{
  const cwd=await mkdtemp(join(tmpdir(),'weave-runner-gate-'));
  const controller=new AbortController();
  const release=Promise.withResolvers<void>(),entered=Promise.withResolvers<void>();
  try{
    const executable=join(cwd,'codex.mjs'),start=join(cwd,'started');
    await writeFile(executable,`import {writeFileSync} from 'node:fs';
      writeFileSync(${JSON.stringify(start)},'started');
      for await (const _ of process.stdin) {}
      console.log(JSON.stringify({type:'thread.started',thread_id:'gate-test'}));
      console.log(JSON.stringify({type:'turn.completed',usage:{}}));`);
    vi.stubEnv('WEAVE_TEST_CLI_CODEX',executable);
    const adapter=makeAdapter('codex',cwd);
    const runner={runTurn:(_cli:Cli,request:RunnerTurn)=>adapter.startTurn({...request,env:{}})};
    const clean=vi.fn();
    const pending=collect(runProtocolTurn(runner,turnAddress(),'codex',{
      cwd,readOnlyRoots:[],useMcp:false,sections:[{kind:'task',text:'inert'}],redactions:[],attachments:[],
      isolation:{outerAvailable:false,nestedUnavailable:false,mountState:false},signal:controller.signal,structured:false,
      onProcess:async()=>{entered.resolve();await release.promise;},onCleanup:clean,
    }));
    await Promise.race([entered.promise,pending.then(()=>{throw Error('processReady was not sent');})]);
    await expect(access(start)).rejects.toMatchObject({code:'ENOENT'});
    release.resolve();
    expect(await pending).toContainEqual({kind:'session',cliSessionId:'gate-test'});
    expect(await readFile(start,'utf8')).toBe('started');
    expect(clean).toHaveBeenCalledExactlyOnceWith(true);
  }finally{
    controller.abort();
    release.resolve();
    vi.unstubAllEnvs();
    await rm(cwd,{recursive:true,force:true});
  }
},10000);

test('tool replays share a committed result, roll back failed DB effects, and fence uncertain external effects',async()=>{
  const store=new Store(':memory:');
  try{
    store.db.exec('PRAGMA foreign_keys=OFF; CREATE TABLE effects(value TEXT);');
    const address=turnAddress(),journal=new ToolCallJournal(store,'test',address);
    const effect=vi.fn(()=>{store.db.exec("INSERT INTO effects VALUES('committed')");return {error:'business error preserved'};});
    expect(await journal.call('once','weave_submit',{},effect,false)).toEqual({replayed:false,result:{error:'business error preserved'}});
    expect(await journal.call('once','weave_submit',{},effect,false)).toEqual({replayed:true,result:{error:'business error preserved'}});
    expect(effect).toHaveBeenCalledOnce();
    await expect(journal.call('once','weave_submit',{different:1},effect,false)).rejects.toMatchObject({status:409});
    await expect(journal.call('failed','weave_submit',{},()=>{
      store.db.exec("INSERT INTO effects VALUES('rollback')");throw Error('rollback');
    },false)).rejects.toThrow('rollback');
    expect(store.db.prepare('SELECT value FROM effects').all()).toEqual([{value:'committed'}]);
    await expect(journal.call('git','weave_merge_artifacts',{},async()=>{throw Error('interrupted');},true)).rejects.toThrow('interrupted');
    expect(await journal.call('git','weave_merge_artifacts',{},effect,true)).toMatchObject({replayed:true,result:{error:expect.stringContaining('请检查现场')}});
    expect(effect).toHaveBeenCalledOnce();
  }finally{store.db.close();}
});

test('the encoded boundary carries leases and a single provider reference while redacting observed secrets',async()=>{
  const paths=join(tmpdir(),'physical-path-sentinel');
  const secrets=['management-key-sentinel','other-profile-sentinel','selected-profile-sentinel','tool-token-sentinel'];
  const publicFrames:string[]=[];
  const {InProcessWire}=await import('../src/runner-protocol.js');
  const link=new InProcessWire(bytes=>{publicFrames.push(bytes);return bytes;});
  const sentProfile={kind:'openai' as const,baseUrl:'http://localhost',model:'fixture',secret:secrets[2]};
  const runner={async *runTurn(_cli:Cli,request:RunnerTurn){
    expect(request.profile).toEqual(sentProfile);
    expect(request.secrets).toBeUndefined();
    expect(request.cwd).toBe(paths);
    expect(secrets.every(secret=>!request.prompt.includes(secret))).toBe(true);
    request.onPrompt?.(request.promptSections!,false);
    yield {kind:'message' as const,text:secrets.join(' ')};
  }};
  const events=await collect(runProtocolTurn(runner,turnAddress(),'codex',{
    cwd:paths,readOnlyRoots:[],useMcp:false,sections:[{kind:'task',text:secrets.join(' ')}],
    redactions:secrets,attachments:[],signal:new AbortController().signal,profile:sentProfile,permission:'read-only',
    isolation:{outerAvailable:false,nestedUnavailable:false,mountState:false},
  },new TurnResources(),link));
  expect(events).toEqual([{kind:'message',text:secrets.map(()=> '[已隐藏]').join(' ')}]);
  const envelope=JSON.parse(publicFrames[0]);
  expect(envelope).toMatchObject({type:'turn',lease:{access:'read-only'},credential:{purpose:'provider'}});
  expect(secrets.every(secret=>!publicFrames.join(' ').includes(secret))).toBe(true);
  expect(publicFrames.join(' ')).not.toContain(paths);
});

test.skipIf(process.platform!=='linux'&&process.platform!=='win32')('cancellation records cleanup even while the consumer is stopped at an event',async()=>{
  const cwd=await mkdtemp(join(tmpdir(),'weave-runner-cleanup-'));
  const controller=new AbortController();
  const cleaned=Promise.withResolvers<boolean>();
  try{
    const executable=join(cwd,'codex.mjs');
    await writeFile(executable,`console.log(JSON.stringify({type:'thread.started',thread_id:'paused-consumer'}));
      setInterval(()=>{},1000);`);
    vi.stubEnv('WEAVE_TEST_CLI_CODEX',executable);
    const adapter=makeAdapter('codex',cwd);
    const runner={runTurn:(_cli:Cli,request:RunnerTurn)=>adapter.startTurn({...request,env:{}})};
    const clean=vi.fn((value:boolean)=>cleaned.resolve(value));
    const iterator=runProtocolTurn(runner,turnAddress(),'codex',{
      cwd,readOnlyRoots:[],useMcp:false,sections:[{kind:'task',text:'fixture'}],redactions:[],attachments:[],
      isolation:{outerAvailable:false,nestedUnavailable:false,mountState:false},signal:controller.signal,
      structured:false,onProcess:()=>{},onCleanup:clean,
    });
    expect(await iterator.next()).toMatchObject({value:{kind:'session',cliSessionId:'paused-consumer'}});
    controller.abort();
    expect(await cleaned.promise).toBe(true);
    await iterator.return(undefined);
    expect(clean).toHaveBeenCalledOnce();
  }finally{
    controller.abort();vi.unstubAllEnvs();
    await rm(cwd,{recursive:true,force:true});
  }
},10000);
