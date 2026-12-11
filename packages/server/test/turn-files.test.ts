import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { startServer } from '../src/server.js';
import { TurnFiles } from '../src/turn-files.js';

test('workspace startup revokes orphaned turn files without touching unrelated paths', async()=>{
  const workspace=await mkdtemp(join(tmpdir(),'knotu-turn-test-'));
  const database=join(workspace,'state.sqlite');
  const files=new TurnFiles(database+'.turns');
  const stale=files.create();
  await writeFile(join(stale,'api-key'),'temporary',{mode:0o600});
  const unrelated=join(workspace,'keep');
  await writeFile(unrelated,'safe');
  files.remove(unrelated);
  const app=await startServer({workspace,database,port:0});
  try{
    await expect(readFile(join(stale,'api-key'))).rejects.toMatchObject({code:'ENOENT'});
    expect(await readFile(unrelated,'utf8')).toBe('safe');
  }finally{await app.close();await rm(workspace,{recursive:true,force:true});}
});
