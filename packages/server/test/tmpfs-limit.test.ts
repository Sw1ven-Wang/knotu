import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { codexSystemTmpLimit, isolateTurn } from '../src/member-isolation.js';

test.skipIf(process.platform!=='linux')('requests a size for only the private system tmpfs on a capable Bubblewrap',async()=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'knotu-tmpfs-')));
  try{
    const workspace=join(root,'project');
    await mkdir(workspace);
    const options={workspace,state:join(root,'state'),readOnly:false,blocked:[],readOnlyRoots:[],
      privateDirs:[],systemTmpResources:[]};
    const older=isolateTurn('fixture-bwrap',options);
    const capable=isolateTurn('fixture-bwrap',{...options,systemTmpLimited:true});
    const index=capable.indexOf('--size');
    expect(index).toBeGreaterThan(0);
    expect(capable.slice(index,index+6)).toEqual(['--size',String(codexSystemTmpLimit),'--perms','01777','--tmpfs','/tmp']);
    expect(older).toEqual([...capable.slice(0,index),...capable.slice(index+2)]);
  }finally{await rm(root,{recursive:true,force:true});}
});
