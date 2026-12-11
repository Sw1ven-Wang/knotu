import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { startServer } from '../src/server.js';
import { lockWorkspace } from '../src/store.js';

const bin=fileURLToPath(new URL('../bin/knotu.mjs',import.meta.url));

test.skipIf(process.platform==='win32')('serializes a project across service processes, aliases, and offline maintenance',async()=>{
  const root=await mkdtemp(join(tmpdir(),'knotu-lock-test-'));
  const project=join(root,'project'),alias=join(root,'alias'),other=join(root,'state-b');
  await mkdir(project);
  await symlink(project,alias,'dir');
  const fake=fileURLToPath(new URL('./fixtures/fake-cli.mjs',import.meta.url));
  const env={...process.env,KNOTU_STATE_DIR:join(root,'state-a'),KNOTU_TEST_CLI_CODEX:fake};
  const server=spawn(process.execPath,[bin,'start','--workspace',project,'--port','48761'],{env,stdio:['ignore','pipe','pipe']});
  const exit=once(server,'exit');
  let output='';
  server.stdout.on('data',chunk=>{output+=chunk.toString();});
  server.stderr.resume();
  try{
    await vi.waitFor(()=>expect(output).toContain('#bootstrap='),{timeout:5000});
    for(const workspace of [project,alias]){
      const result=spawn(process.execPath,[bin,'gc','--workspace',workspace,'--preview'],
        {env:{...env,KNOTU_STATE_DIR:other},stdio:['ignore','ignore','pipe']});
      let errors='';result.stderr.on('data',value=>{errors+=value.toString();});
      expect((await once(result,'exit'))[0]).toBe(1);
      expect(errors).toContain('占用此项目');
      await expect(startServer({workspace,database:join(root,'other.sqlite'),port:0})).rejects.toThrow('占用此项目');
    }
    server.kill();
    await exit;
    const reopened=await startServer({workspace:alias,database:join(root,'other.sqlite'),port:0});
    await reopened.close();
  }finally{
    if(server.exitCode===null&&server.signalCode===null){server.kill();await exit;}
    await rm(root,{recursive:true,force:true});
  }
});

test.skipIf(process.platform==='win32')('detects an existing legacy owner using a read-only check',async()=>{
  const root=await mkdtemp(join(tmpdir(),'knotu-old-owner-test-'));
  const workspace=join(root,'project'),old=join(root,'.local','state','weave');
  await mkdir(workspace);await mkdir(old,{recursive:true});
  vi.stubEnv('HOME',root);
  const identity=createHash('sha256').update(workspace).digest('hex');
  const database=join(old,identity+'.sqlite');
  const owner=database+'.owner';
  const hold=lockWorkspace(database);
  const contents=await readFile(owner);
  try{
    await expect(startServer({workspace,port:0})).rejects.toThrow('请停止旧版服务');
    expect(await readFile(owner)).toEqual(contents);
  }finally{hold();vi.unstubAllEnvs();await rm(root,{recursive:true,force:true});}
});
