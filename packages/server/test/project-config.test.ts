import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { configSnapshotIssue, projectConfigMatches, snapshotProjectConfig, trustProjectSnapshot } from '../src/project-config.js';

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

test.skipIf(process.platform==='win32')('hashes large targets and distinguishes resolved, broken and external links',async()=>{
  const root=await mkdtemp(join(tmpdir(),'weave-symlink-config-'));
  try{
    const target=join(root,'rules.md');
    await writeFile(target,Buffer.alloc(17*1024*1024,65));
    await symlink('rules.md',join(root,'CLAUDE.md'));
    const snapshot=snapshotProjectConfig(root);
    expect(snapshot).toContain('"size":17825792');
    expect(await projectConfigMatches(root,null,snapshot,root)).toBe(true);
    await writeFile(target,'changed');
    expect(await projectConfigMatches(root,null,snapshot,root)).toBe(false);
    await rm(target);
    const broken=snapshotProjectConfig(root);
    expect(broken).toContain('"kind":"broken"');
    expect(await projectConfigMatches(root,null,broken,root)).toBe(true);
    await symlink('../elsewhere',join(root,'AGENTS.md'));
    const external=snapshotProjectConfig(root);
    expect(configSnapshotIssue(external)).toContain('项目之外');
    expect(await projectConfigMatches(root,null,external,root)).toBe(false);
    expect(await projectConfigMatches(root,null,trustProjectSnapshot(external),root)).toBe(true);
  }finally{await rm(root,{recursive:true,force:true});}
});
