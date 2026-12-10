import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { projectConfigMatches, snapshotProjectConfig } from '../src/project-config.js';

test('includes repository-root and subproject config in a shared subdirectory snapshot',async()=>{
  const root=await mkdtemp(join(tmpdir(),'weave-subproject-config-'));
  try{
    const sub=join(root,'nested');
    await mkdir(join(root,'.git'));
    await mkdir(join(sub,'.claude'),{recursive:true});
    await writeFile(join(root,'CLAUDE.md'),'initial instructions');
    await writeFile(join(sub,'.claude','settings.local.json'),'{}');
    const snapshot=snapshotProjectConfig(sub);
    expect(snapshot).toContain('CLAUDE.md');
    expect(snapshot).toContain('nested/.claude/settings.local.json');
    expect(await projectConfigMatches(sub,null,snapshot,sub)).toBe(true);
    await writeFile(join(root,'CLAUDE.md'),'changed instructions');
    expect(await projectConfigMatches(sub,null,snapshot,sub)).toBe(false);
  }finally{await rm(root,{recursive:true,force:true});}
});
