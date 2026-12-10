import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { agent, api, directory, launch, linear, runStatus } from './server-fixture.js';

test('queues three runs that write to the shared workspace while allowing a read-only turn',async()=>{
  const probe=join(directory,'writers');
  const gates=['first','second','third'].map(name=>join(directory,name));
  const readWriters=async()=>{
    const rows=(await readFile(probe,'utf8')).trim().split('\n').map(line=>JSON.parse(line) as {action:string;pid:number});
    return rows.filter(row=>row.action==='start').map(row=>row.pid);
  };
  const writer=(index:number)=>launch(linear('Writer '+index,agent('write','codex',{
    permission:'workspace-write',workspace:'shared',prompt:'[node=write] [probe='+probe+'] [wait-for='+gates[index]+']',
  })));
  const first=await writer(0);
  await vi.waitFor(async()=>expect(await readWriters()).toHaveLength(1),{timeout:8000});
  const second=await writer(1);
  const third=await writer(2);
  expect(second.startWarning).toContain('共享工作区');
  expect(third.startWarning).toContain('共享工作区');
  for(const run of [second,third])await vi.waitFor(async()=>expect(await api('runs/'+run.id)).toMatchObject({
    status:'running',waitingSharedWorkspace:true,active:[],
  }),{timeout:8000});
  const reader=await launch(linear('Reader',agent('read','codex',{permission:'read-only',workspace:'shared'})));
  await runStatus(reader.id,'done');
  expect(await readWriters()).toHaveLength(1);
  await writeFile(gates[0],'release');
  await vi.waitFor(async()=>expect(await readWriters()).toHaveLength(2),{timeout:8000});
  expect(await api('runs/'+third.id)).toMatchObject({waitingSharedWorkspace:true,active:[]});
  await writeFile(gates[1],'release');
  await vi.waitFor(async()=>expect(await readWriters()).toHaveLength(3),{timeout:8000});
  await writeFile(gates[2],'release');
  for(const run of [first,second,third])await runStatus(run.id,'done');
  const actions=(await readFile(probe,'utf8')).trim().split('\n').map(line=>JSON.parse(line).action);
  expect(actions).toEqual(['start','exit','start','exit','start','exit']);
},30000);
