import { hasPosixToolLauncher, isWindows } from './platform-skips.js';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';
import { encodeToolArguments, fallbackCommand } from '../src/agent-tools.js';
import { streamEvents } from '../src/cli-events.js';
import { agent, app, channel, launch, linear, runStatus, tool } from './server-fixture.js';

test.skipIf(!isWindows&&!hasPosixToolLauncher)('round trips Unicode, apostrophes and newlines in all fallback tools from a spaced path',async()=>{
  const dir=await mkdtemp(join(tmpdir(),"knotu 工具 ' 空格 "));
  const messages:unknown[]=[];
  const receiver=createServer(async(request,response)=>{
    const chunks=[];
    for await(const chunk of request)chunks.push(chunk);
    messages.push(JSON.parse(Buffer.concat(chunks).toString()));
    response.setHeader('Content-Type','application/json');
    response.end('{"message":"ok"}');
  });
  try{
    await new Promise<void>(done=>receiver.listen(0,'127.0.0.1',done));
    const origin='http://127.0.0.1:'+(receiver.address() as {port:number}).port;
    const credential=join(dir,'credential.json');
    await writeFile(credential,JSON.stringify({origin,token:'a'.repeat(43)}),{mode:0o600});
    const names=['knotu_submit','knotu_delegate','knotu_send'];
    const launcher=fallbackCommand(credential,names)!;
    const text="don't\n中文";
    const payloads=[{fields:{result:text}},{to:'worker',task:text},{to:'worker',body:text}];
    const encodedArgs=payloads.map(payload=>encodeToolArguments(payload));
    const commands=names.map((name,index)=>launcher.command+' '+name+' --base64 '+encodedArgs[index]);
    if(isWindows){
      expect(launcher.rule).toBeUndefined();
      const result=await promisify(execFile)('powershell.exe',['-NoProfile','-NonInteractive','-Command',commands.join('\n')]);
      expect(result.stdout.trim().split(/\r?\n/).map(line=>JSON.parse(line))).toEqual(names.map(()=>({message:'ok'})));
    }else{
      for(const [index,command] of commands.entries()){
        expect(new RegExp(launcher.rule!.slice('command(regex:'.length,-1)).test(command)).toBe(true);
        expect(await promisify(execFile)(launcher.executable,[names[index],'--base64',encodedArgs[index]]))
          .toMatchObject({stdout:'{"message":"ok"}\n'});
      }
    }
    expect(messages).toEqual(names.map((name,index)=>({action:'call',name,arguments:payloads[index]})));
  }finally{
    receiver.closeAllConnections();
    await new Promise<void>(done=>receiver.close(()=>done()));
    await rm(dir,{recursive:true,force:true});
  }
},isWindows?45000:undefined);

test('joins many small chunks of a step before counting events',()=>{
  const stream=streamEvents('antigravity');
  for(let index=0;index<700;index++)
    expect(stream.accept({event:'step_update',step_update:{step_id:'one',step_type:'assistant',text_delta:'字'}}).events).toEqual([]);
  const reasoning={event:'step_update',step_update:{step_id:'two',step_type:'reasoning',text_delta:'过程'}};
  expect(stream.accept(reasoning).events).toEqual([{kind:'message',text:'字'.repeat(700)}]);
  expect(stream.accept({event:'result',result:{status:'SUCCESS',response:'OK'}}).events[0])
    .toEqual({kind:'reasoning',text:'过程'});
  expect(stream.flush()).toEqual([]);
});

test('keeps native Antigravity step indices and ignores empty lifecycle frames inside a thought',()=>{
  const stream=streamEvents('antigravity');
  const frame=(step_index:number,step_type:string,text_delta:string)=>({event:'step_update',step_update:{step_index,step_type,text_delta}});
  expect(stream.accept(frame(4,'assistant_thought','先查')).events).toEqual([]);
  expect(stream.accept(frame(99,'system_message','')).events).toEqual([]);
  expect(stream.accept(frame(4,'assistant_thought','资料')).events).toEqual([]);
  expect(stream.accept(frame(5,'assistant_thought','再核对')).events).toEqual([{kind:'reasoning',text:'先查资料'}]);
  expect(stream.flush()).toEqual([{kind:'reasoning',text:'再核对'}]);
});

test.skipIf(!isWindows&&!hasPosixToolLauncher)('uses the fallback for real Knotu submit, delegate and message calls carrying exact Unicode data',async()=>{
  const text="don't\n中文";
  const design=linear('Antigravity tools',agent('lead','antigravity',{prompt:'[node=lead] [fallback-submit] '+
    tool('knotu_send',{to:'child',body:text})+' '+tool('knotu_delegate',{to:'child',task:text})+' '+
    tool('knotu_submit',{fields:{result:text},afterDelegation:true})}));
  design.nodes.push(agent('child','codex'));
  design.channels=[channel('lead','child',['delegate','message'])];
  const run=await launch(design);
  await runStatus(run.id,'done');
  const delegated=app.store.db.prepare('SELECT task_json,status FROM delegations WHERE run_id=?').get(run.id);
  expect(delegated?.status).toBe('done');
  expect(JSON.parse(String(delegated?.task_json)).task).toBe(text);
  expect(app.store.db.prepare('SELECT body FROM mailbox WHERE run_id=?').get(run.id)?.body).toBe(text);
  const lead=app.store.dispatches(run.id).find(item=>item.node_key==='lead')!;
  const calls=app.engine.sessions.events(lead.id,0);
  expect(calls.some(item=>item.event.kind==='tool_result'&&item.event.id==='knotu_submit')).toBe(true);
  const records=app.store.logs(run.id);
  expect(records.some(item=>item.nodeId==='lead'&&item.output.includes(JSON.stringify(text)))).toBe(true);
},22000);
