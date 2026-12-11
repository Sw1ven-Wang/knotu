import { access, mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { cleanOrphanTurnTemps } from '../src/turn-temp.js';

test.skipIf(process.platform==='win32')('cleans old and ownerless private turn directories while retaining active and legacy paths',async()=>{
  const root=await mkdtemp(join(tmpdir(),'knotu-sweep-fixture-'));
  try{
    const active=join(root,'knotu-step-active'),abandoned=join(root,'knotu-step-orphan'),
      legacy=join(root,'weave-step-legacy'),fresh=join(root,'knotu-step-fresh0'),old=join(root,'knotu-step-old000');
    for(const path of [active,abandoned,legacy,fresh,old])await mkdir(path,{mode:0o700});
    await symlink(legacy,join(root,'knotu-step-linked'));
    await writeFile(join(active,'.owner.json'),JSON.stringify({parent:process.pid}));
    await writeFile(join(abandoned,'.owner.json'),JSON.stringify({parent:2147483647}));
    const historical=new Date(Date.now()-48*60*60*1000);
    await utimes(legacy,historical,historical);
    await utimes(old,historical,historical);
    await cleanOrphanTurnTemps(root);
    for(const path of [active,legacy,fresh,join(root,'knotu-step-linked')])await expect(access(path)).resolves.toBeUndefined();
    for(const path of [abandoned,old])await expect(access(path)).rejects.toMatchObject({code:'ENOENT'});
  }finally{await rm(root,{recursive:true,force:true});}
});
