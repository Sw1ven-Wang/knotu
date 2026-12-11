import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { adapters } from '../src/adapters/index.js';
import { startServer } from '../src/server.js';
import { stateReadPaths } from '../src/state-read-paths.js';
import { hasBwrapIsolation, hasClaudeSandbox } from './platform-skips.js';
import { agent, app, directory, initArtifactRepo, launch, linear, replaceApp, runStatus } from './server-fixture.js';

test.skipIf(!hasBwrapIsolation||!hasClaudeSandbox)('keeps Claude settings bounded and protects sibling state with over 10000 entries',async()=>{
  const state=await mkdtemp(join(tmpdir(),'weave-many-state-files-'));
  try{
    await initArtifactRepo();
    const sibling=join(state,'other.sqlite.work');
    await mkdir(sibling);
    await writeFile(join(sibling,'retained.txt'),'private checkout');
    for(let start=0;start<10000;start+=100){
      await Promise.all(Array.from({length:100},(_,i)=>writeFile(join(state,String(start+i).padStart(64,'0')+'.sqlite'),'private')));
    }
    const database=join(directory,'weave.sqlite');
    vi.stubEnv('WEAVE_STATE_DIR',state);
    await app.close();
    replaceApp(await startServer({workspace:directory,database,port:0}));
    const paths=[sibling,join(sibling,'retained.txt'),join(state,'0'.repeat(64)+'.sqlite')];
    const proof=Buffer.from(JSON.stringify({paths})).toString('base64url');
    const run=await launch(linear('状态隔离',agent('writer','claude',{
      workspace:'worktree',permission:'workspace-write',
      prompt:'[bounded-claude-settings='+proof+'] [write=proof.txt:current checkout]',
    })));
    const result=JSON.parse((await runStatus(run.id,'done')).outputs[0]);
    expect(result.bytes).toBeLessThan(8192);
    expect(result.denyRead).toBeLessThan(20);
    expect(result.accessible).toEqual([false,false,false]);
    expect(await readFile(join(result.cwd,'proof.txt'),'utf8')).toBe('current checkout\n');
    expect(()=>stateReadPaths(state,join(state,'current.sqlite.work'),[])).toThrow('原生规则上限');
  }finally{await rm(state,{recursive:true,force:true});}
},20000);

test('rejects a settings document exceeding the native CLI byte limit before launching',async()=>{
  const root=await mkdtemp(join(tmpdir(),'weave-large-settings-'));
  try{
    const args={cwd:root,prompt:'fixture',env:{},signal:new AbortController().signal,
      denyRead:['/'+ '甲'.repeat(80000)]};
    await expect(adapters.claude.prepareLaunch!(args,root,false,()=>({args:[],env:{}})))
      .rejects.toThrow('回合设置超过 2 MiB');
    await expect(readFile(join(root,'claude-settings.json'))).rejects.toMatchObject({code:'ENOENT'});
  }finally{await rm(root,{recursive:true,force:true});}
});
