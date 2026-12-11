import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Graph } from '@weave/core';
import { expect, test, vi } from 'vitest';
import { Engine } from '../src/engine.js';
import type { ExecutionRunner, RunnerTurn } from '../src/execution-runner.js';
import { Providers } from '../src/providers.js';
import { Store } from '../src/store.js';
import { TurnFiles } from '../src/turn-files.js';

test('the engine drives a workflow through an injected runner without a CLI process',async()=>{
  const cwd=await mkdtemp(join(tmpdir(),'weave-runner-test-'));
  const store=new Store(':memory:');
  const turns:RunnerTurn[]=[];
  const close=vi.fn();
  const runner:ExecutionRunner={
    available:()=>true,
    needsPrivateProviderKey:()=>false,
    stopOrphanProcess:async()=>true,
    connectionOwner:()=>undefined,
    probeIsolation:()=>({outerAvailable:false,nestedUnavailable:false,mountState:false}),
    isolationWarning:()=>undefined,
    createTurnDirectory:()=> 'test-turn',
    removeTurnDirectory:()=>{},
    sweepTurnDirectories:()=>{},
    materializeInputs:async(_id,inputs)=>inputs,
    openTools:()=>({close,fallbackExample:()=>({example:'test-tool',encoded:false})}),
    runDeepTurn:async()=>{throw Error('Unexpected deep turn');},
    async *runTurn(cli,request){
      expect(cli).toBe('antigravity');
      turns.push(request);
      yield {kind:'session',cliSessionId:'in-memory-session'};
      yield {kind:'message',text:'Observed response'};
      yield {kind:'result',output:{message:'{"result":"complete"}'}};
    },
  };
  const engine=new Engine(store,cwd,1,()=>{},new Providers(store,join(cwd,'secrets')),
    new TurnFiles(join(cwd,'turns')),undefined,join(cwd,'state'),[],undefined,undefined,7,runner);
  engine.clis.set('antigravity',true);
  try{
    const graph:Graph={
      name:'Injected runner',goal:'Finish',material:'',limit:10,dispatch:'pipeline',
      nodes:[
        {id:'start',name:'Start',type:'start'},
        {id:'work',name:'Work',type:'agent',cli:'antigravity',permission:'read-only',prompt:'Produce a result',fields:[{name:'result',type:'string'}]},
        {id:'end',name:'End',type:'end'},
      ],
      edges:[
        {id:'a',from:'start',to:'work',op:'always'},
        {id:'b',from:'work',to:'end',op:'always'},
      ],
    };
    store.saveWorkflow(graph,'injected',true);
    const {id}=await engine.start('injected');
    await vi.waitFor(()=>expect(engine.view(id).status).toBe('done'));
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({cwd,useMcp:false,permission:'read-only'});
    expect(turns[0].prompt).toContain('Produce a result');
    const dispatch=store.dispatches(id)[0];
    expect(engine.sessions.get(dispatch.session_id!).cli_session_id).toBe('in-memory-session');
    expect(engine.view(id).nodeProgress[0].summary).toBe('Observed response');
    expect(close).toHaveBeenCalledOnce();
  }finally{
    await engine.close();
    store.db.close();
    await rm(cwd,{recursive:true,force:true});
  }
});
