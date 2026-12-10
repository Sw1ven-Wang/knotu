import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, test, vi } from 'vitest';
import { databasePath } from '../src/store.js';

test('computes the database path without creating a file or the state directory',async()=>{
  const root=await mkdtemp(join(tmpdir(),'weave-state-path-'));
  const state=join(root,'never-created');
  vi.stubEnv('WEAVE_STATE_DIR',state);
  try{
    expect(dirname(databasePath(root))).toBe(state);
    expect(existsSync(state)).toBe(false);
    expect(await readdir(root)).toEqual([]);
  }finally{
    vi.unstubAllEnvs();
    await rm(root,{recursive:true,force:true});
  }
});

test('state audit only reports demonstrable orphan candidates and preserves every source file',async()=>{
  const temp=await realpath(tmpdir()), state=await mkdtemp(join(temp,'weave-state-fixture-'));
  const workspace=join(temp,'weave-test-'+randomBytes(3).toString('hex'));
  const identity=process.platform==='win32'?workspace.toLowerCase():workspace;
  const filename=createHash('sha256').update(identity).digest('hex')+'.sqlite';
  const file=join(state,filename), unknown='0'.repeat(64)+'.sqlite', paired='f'.repeat(64)+'.sqlite';
  try{
    const db=new DatabaseSync(file);
    db.exec('CREATE TABLE agent_sessions(cwd TEXT)');
    db.prepare('INSERT INTO agent_sessions(cwd) VALUES(?)').run(workspace);
    db.close();
    await writeFile(file+'.token','mock-token');
    await writeFile(join(state,unknown),'');
    await writeFile(join(state,paired),'');
    await writeFile(join(state,paired+'.owner'),'mock companion');
    const script=fileURLToPath(new URL('../../../scripts/weave-state-audit.mjs',import.meta.url));
    const {stdout}=await promisify(execFile)(process.execPath,[script,'--dry-run','--state-dir',state]);
    expect(JSON.parse(stdout)).toMatchObject({
      dryRun:true,scanned:3,unproven:1,candidates:1,files:2,
      emptyUnattributed:{count:1,examples:[join(state,unknown)]},examples:[{
      workspace,files:[file,file+'.token'],
    }]});
    expect((await readdir(state)).sort()).toEqual([filename,filename+'.token',unknown,paired,paired+'.owner'].sort());
  }finally{await rm(state,{recursive:true,force:true});}
});
