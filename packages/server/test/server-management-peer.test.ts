import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { expect, test } from 'vitest';
import { identifyProcess } from '../src/process-tree.js';
import { app, api } from './server-fixture.js';

test.skipIf(process.platform!=='linux')('rejects normal management requests from a registered turn process',async()=>{
  const client=spawn(process.execPath,['-e',`
    process.once('message',async ({url,token})=>{
      const response=await fetch(url+'api/workflows',{headers:{Origin:new URL(url).origin,Authorization:'Bearer '+token}});
      process.send({status:response.status,body:await response.json()});
    });
  `],{detached:true,stdio:['ignore','ignore','ignore','ipc']});
  const closed=once(client,'exit');
  await once(client,'spawn');
  try{
    const identity=await identifyProcess(client.pid!);
    app.store.db.prepare("INSERT INTO environment_deep(cli,result,process_json) VALUES('codex','{}',?)").run(JSON.stringify(identity));
    const response=once(client,'message');
    client.send({url:app.url,token:app.token});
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
