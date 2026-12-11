import { mkdtemp, mkdir, rm, symlink, truncate, utimes, writeFile } from 'node:fs/promises';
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
    const snapshot=await snapshotProjectConfig(sub);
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
    const snapshot=await snapshotProjectConfig(root);
    expect(snapshot).toContain('"size":17825792');
    expect(await projectConfigMatches(root,null,snapshot,root)).toBe(true);
    await writeFile(target,'changed');
    expect(await projectConfigMatches(root,null,snapshot,root)).toBe(false);
    await rm(target);
    const broken=await snapshotProjectConfig(root);
    expect(broken).toContain('"kind":"broken"');
    expect(await projectConfigMatches(root,null,broken,root)).toBe(true);
    await symlink('../elsewhere',join(root,'AGENTS.md'));
    const external=await snapshotProjectConfig(root);
    expect(configSnapshotIssue(external)).toContain('项目之外');
    expect(await projectConfigMatches(root,null,external,root)).toBe(false);
    expect(await projectConfigMatches(root,null,trustProjectSnapshot(external),root)).toBe(true);
  }finally{await rm(root,{recursive:true,force:true});}
});

test('coalesces active scans, invalidates cached digests, and yields to the event loop within the byte budget',async()=>{
  const root=await mkdtemp(join(tmpdir(),'weave-config-budget-'));
  try{
    const path=join(root,'AGENTS.md');
    await writeFile(path,'first');
    const scan=snapshotProjectConfig(root);
    expect(snapshotProjectConfig(root)).toBe(scan);
    const before=await scan;
    await writeFile(path,'other');
    await utimes(path,new Date(0),new Date(0));
    expect(await snapshotProjectConfig(root)).not.toBe(before);
    await truncate(path,65*1024*1024);
    let yielded=false;
    setImmediate(()=>{yielded=true});
    const oversized=await snapshotProjectConfig(root);
    expect(yielded).toBe(true);
    expect(configSnapshotIssue(oversized)).toContain('上限');
    expect(await projectConfigMatches(root,null,oversized,root,true)).toBe(false);
  }finally{await rm(root,{recursive:true,force:true});}
});

test.skipIf(process.platform==='win32')('uses metadata for large external files and does not scan external directories',async()=>{
  const root=await mkdtemp(join(tmpdir(),'weave-external-config-'));
  try{
    const workspace=join(root,'workspace'),external=join(root,'external');
    await mkdir(workspace);
    await mkdir(external);
    const large=join(external,'rules.md');
    await writeFile(large,'placeholder');
    await truncate(large,1024*1024+1);
    await symlink(large,join(workspace,'AGENTS.md'));
    await symlink(external,join(workspace,'.claude'));
    const before=await snapshotProjectConfig(workspace);
    expect(before).not.toContain('placeholder');
    await utimes(large,1,1);
    expect(await snapshotProjectConfig(workspace)).not.toBe(before);
    const child=join(external,'child.md');
    await writeFile(child,'a');
    const stable=await snapshotProjectConfig(workspace);
    await writeFile(child,'contents ignored');
    expect(await snapshotProjectConfig(workspace)).toBe(stable);
  }finally{await rm(root,{recursive:true,force:true});}
});
