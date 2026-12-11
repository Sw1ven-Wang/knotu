import { hasLinuxProcSocket } from './platform-skips.js';
import { spawn } from 'node:child_process';
import { request } from 'node:http';
import { once } from 'node:events';
import { expect, test } from 'vitest';
import { identifyProcess } from '../src/process-tree.js';
import { app, api, browserAuth, useProcessRunner } from './server-fixture.js';

test.skipIf(!hasLinuxProcSocket).each([false,true])('rejects management requests from a registered turn (process Runner %s)',async remote=>{
  if(remote)await useProcessRunner();
  const client=spawn(process.execPath,['-e',`
    process.once('message',async ({url,auth})=>{
      const response=await fetch(url+'api/workflows',{headers:{Origin:new URL(url).origin,...auth}});
      process.send({status:response.status,body:await response.json()});
    });
  `],{detached:true,stdio:['ignore','ignore','ignore','ipc']});
  const closed=once(client,'exit');
  await once(client,'spawn');
  try{
    const native=await identifyProcess(client.pid!);
    const identity=remote?{...native,runnerId:app.engine.runner.remote!.id,epoch:'test-epoch'}:native;
    app.store.db.prepare("INSERT INTO environment_deep(cli,result,process_json) VALUES('codex','{}',?)").run(JSON.stringify(identity));
    const response=once(client,'message');
    client.send({url:app.url,auth:await browserAuth()});
    expect((await response)[0]).toMatchObject({status:403,body:{error:'Agent 回合不可调用管理接口。'}});
    expect(app.store.db.prepare('SELECT source,event FROM security_events').all()).toEqual([
      {source:'deep:codex',event:'疑似 Agent 调用管理接口'},
    ]);
    expect(await api('workflows')).toEqual([]);
  }finally{
    client.kill();
    await closed;
    app.store.db.prepare('DELETE FROM environment_deep').run();
  }
},10000);


test.skipIf(!hasLinuxProcSocket)('requires the canonical loopback source for browser management',async()=>{
  const status=await new Promise<number>((resolve,reject)=>{
    const client=request(app.url+'api/workflows',{localAddress:'127.0.0.2',headers:{Origin:new URL(app.url).origin}},response=>{
      response.resume();
      resolve(response.statusCode!);
    });
    client.once('error',reject);
    client.end();
  });
  expect(status).toBe(403);
});

test('a separate local process with no browser session has no management credentials',async()=>{
  const child=spawn(process.execPath,['-e',`
    fetch(process.argv[1]+'api/workflows',{headers:{Origin:new URL(process.argv[1]).origin}})
      .then(response=>process.exitCode=response.status===401?0:1)
      .catch(()=>process.exitCode=1);
  `,app.url],{env:{},stdio:'ignore'});
  expect(await once(child,'exit')).toEqual([0,null]);
});
