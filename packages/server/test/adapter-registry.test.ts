import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLI_CATALOG, CLI_IDS } from '@weave/core';
import { expect, test } from 'vitest';
import { adapters } from '../src/adapters/index.js';
import type { CliAdapterSpec } from '../src/adapters/types.js';
import { makeAdapter } from '../src/runner.js';

test('every CLI catalog entry has a matching runtime adapter',()=>{
  expect(Object.keys(adapters)).toEqual(CLI_IDS);
  for(const id of CLI_IDS){
    expect(adapters[id].providerKind).toBe(CLI_CATALOG[id].providerKind);
    expect(Boolean(adapters[id].sandbox)).toBe(CLI_CATALOG[id].sandboxedWrite);
  }
});

test('a test-only adapter runs through the existing process and event pipeline',async()=>{
  const example:CliAdapterSpec={
    command:'weave-example',label:'Example CLI',verifiedVersion:'1.0.0',
    resumeCommand:'weave-example continue ',mcp:false,streamJson:true,
    providerSummary:'Local credentials',login:{manualCommand:'weave-example login',summary:'Manual login'},
    writableHome:[],schema:{flag:'--example-schema',helpArgs:['--help'],inline:true},
    invocation(prompt,_output,_planning,sessionId){return {args:['continue',sessionId??'new'],input:prompt};},
    normalize(value){
      if(typeof value!=='object'||!value||!('echo' in value))return {events:[]};
      return {events:[{kind:'message',text:String(value.echo)}],answer:value};
    },
    readAnswer(stdout){return JSON.parse(stdout);},
  };
  const cwd=await mkdtemp(join(tmpdir(),'weave-test-adapter-'));
  const previous=process.env.WEAVE_TEST_CLI_EXAMPLE;
  try{
    const script=join(cwd,'example.mjs');
    await writeFile(script,[
      "let input='';",
      "for await (const chunk of process.stdin) input+=chunk;",
      "console.log(JSON.stringify({echo:input, args:process.argv.slice(2)}));",
    ].join('\n'));
    process.env.WEAVE_TEST_CLI_EXAMPLE=script;
    const adapter=makeAdapter('example',cwd,5000,0,5000,{...adapters,example});
    expect(await adapter.detect()).toEqual({installed:true,path:process.execPath});
    const events=[];
    for await(const event of adapter.startTurn({
      prompt:'example request',cwd,env:{},signal:new AbortController().signal,sessionId:'sample',
    }))events.push(event);
    expect(events).toEqual([
      {kind:'message',text:'example request'},
      {kind:'result',output:{echo:'example request',args:['continue','sample']}},
    ]);
  }finally{
    if(previous===undefined)delete process.env.WEAVE_TEST_CLI_EXAMPLE;
    else process.env.WEAVE_TEST_CLI_EXAMPLE=previous;
    await rm(cwd,{recursive:true,force:true});
  }
});
