import { readFile } from 'node:fs/promises';
import { expect,test } from 'vitest';
import type { Cli, KnotuEvent } from '@knotu/core';
import { normalizeEvent } from '../src/cli-events.js';
import { Store } from '../src/store.js';
import { UsageLedger } from '../src/usage-ledger.js';

const fixtures=[
  ['codex',[4722,13952,0,13],[148,18560,0,13],[21593,0,0,7]],
  ['claude',[2,3502,3125,15],[2,649,3166,15],[2,649,3287,7]],
  ['antigravity',[10571,0,0,41],[10725,0,0,47],[10998,0,0,30]],
] as const;

async function sample(cli:Cli,phase:string){
  const text=await readFile(new URL('./fixtures/usage/'+cli+'-'+phase+'.jsonl',import.meta.url),'utf8');
  return text.trim().split('\n').flatMap(line=>normalizeEvent(cli,JSON.parse(line)).events)
    .find((event):event is Extract<KnotuEvent,{kind:'usage'}>=>event.kind==='usage')!;
}

test.each(fixtures)('replays the first and two resumed %s results with exact cache accounting',async(cli,first,resume,again)=>{
  const store=new Store(':memory:');
  try{
    const ledger=new UsageLedger(store);
    for(const [index,phase] of ['first','resume','again'].entries()){
      const context={id:phase,cli,scope:'profile',session:'native',resumed:index>0,source:'dispatch' as const};
      const raw=await sample(cli,phase), usage=ledger.record(context,raw);
      expect([usage.uncached,usage.cached??0,usage.cacheWrite??0,usage.output]).toEqual([first,resume,again][index]);
      ledger.record(context,raw);
    }
    expect(ledger.view()).toMatchObject({calls:3,measured:3,costStatus:'unknown',costUsd:null});
  }finally{store.db.close();}
});

test('includes reminder invocations, separates sources, and prices only covered models',async()=>{
  const store=new Store(':memory:');
  try{
    store.saveWorkflow({nodes:[],edges:[],name:'usage',goal:''},'workflow',true);
    const ledger=new UsageLedger(store);
    const codex=await sample('codex','first'), claude=await sample('claude','first');
    ledger.record({id:'first',cli:'codex',provider:'profile',model:'selected',scope:'profile',session:'native',resumed:false,
      workflowId:'workflow',node:'runner',source:'dispatch'},codex);
    const resumed={cli:'codex' as const,provider:'profile',model:'selected',scope:'profile',session:'native',resumed:true,
      workflowId:'workflow',node:'runner',source:'dispatch' as const};
    ledger.record({...resumed,id:'reminder-1'},{...codex,uncached:4730,output:17});
    ledger.record({...resumed,id:'reminder-2'},{...codex,uncached:4732,output:20});
    ledger.record({id:'plan',cli:'claude',scope:'default',resumed:false,workflowId:'workflow',source:'planning'},claude);
    const rates={uncached:1,cache_read:0,cache_write:0,output:2};
    ledger.setPricing([{cli:'codex',rates},{cli:'codex',provider:'profile',model:'selected',rates:{...rates,uncached:2}}]);
    const usage=ledger.view({workflowId:'workflow'});
    expect(usage).toMatchObject({calls:4,measured:4,costStatus:'partial',
      byNode:{runner:{calls:3,tokens:{uncached:4732,output:20}}},bySource:{planning:{calls:1}}});
    expect(usage.costUsd).toBeCloseTo((4732*2+20*2)/1e6);
    const anchored=ledger.record({...resumed,id:'external',session:'earlier-than-knotu'},codex);
    expect(anchored.input).toBeUndefined();
  }finally{store.db.close();}
});
