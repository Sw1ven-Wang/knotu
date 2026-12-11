import { mkdtemp, mkdir, realpath, rename, rm, symlink, truncate, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { configChanges, configEntries, configRevision, configSnapshotIncomplete, configSnapshotIssue, hasProjectConfigScope, projectConfigMatches, projectConfigStatus, snapshotProjectConfig, trustProjectSnapshot } from '../src/project-config.js';

test('includes repository-root and subproject config in a shared subdirectory snapshot',async()=>{
  const root=await mkdtemp(join(tmpdir(),'knotu-subproject-config-'));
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
  const root=await mkdtemp(join(tmpdir(),'knotu-symlink-config-'));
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
  const root=await mkdtemp(join(tmpdir(),'knotu-config-budget-'));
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
  const root=await mkdtemp(join(tmpdir(),'knotu-external-config-'));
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

test('detects shared descendants, including untracked changes, moves and legacy scope',async()=>{
  const root=await mkdtemp(join(tmpdir(),'knotu-descendant-config-'));
  try{
    const docs=join(root,'docs'),guide=join(docs,'guide');
    await mkdir(guide,{recursive:true});
    await writeFile(join(docs,'AGENTS.override.md'),'before');
    await writeFile(join(guide,'CLAUDE.md'),'move me');
    const before=await snapshotProjectConfig(root);
    const legacy=JSON.stringify([...configEntries(before).values()]);
    expect(hasProjectConfigScope(before)).toBe(true);
    expect(configRevision(legacy)).not.toBe(configRevision(before));
    expect(await projectConfigStatus(root,null,legacy,root)).toMatchObject({matches:false,incomplete:false,issue:expect.stringContaining('旧项目配置')});
    await writeFile(join(docs,'AGENTS.override.md'),'after!');
    await rename(join(guide,'CLAUDE.md'),join(docs,'CLAUDE.md'));
    await writeFile(join(guide,'GEMINI.md'),'untracked');
    const after=await snapshotProjectConfig(root);
    expect(configChanges(before,after).map(({path,change})=>[path,change])).toEqual([
      ['docs/AGENTS.override.md','modified'],['docs/CLAUDE.md','added'],
      ['docs/guide/CLAUDE.md','removed'],['docs/guide/GEMINI.md','added'],
    ]);
    expect(configRevision(after)).not.toBe(configRevision(before));
  }finally{await rm(root,{recursive:true,force:true});}
});

test.skipIf(process.platform==='win32')('handles descendant file links while excluding private paths and directory aliases',async()=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'knotu-descendant-links-')));
  try{
    const workspace=join(root,'root'),docs=join(workspace,'docs'),control=join(root,'state');
    await mkdir(docs,{recursive:true});
    await mkdir(control);
    await mkdir(join(workspace,'.git','nested'),{recursive:true});
    await writeFile(join(workspace,'.git','nested','AGENTS.md'),'git');
    await writeFile(join(control,'GEMINI.md'),'private');
    await writeFile(join(root,'external'),'outside');
    await writeFile(join(workspace,'rules'),'internal');
    await symlink('../rules',join(docs,'AGENTS.override.md'));
    await symlink('missing',join(docs,'CLAUDE.local.md'));
    await symlink(join(root,'external'),join(docs,'GEMINI.md'));
    await symlink(control,join(docs,'alias'),'dir');
    let snapshot=await snapshotProjectConfig(workspace,[control]);
    expect([...configEntries(snapshot).keys()]).toEqual(['docs/AGENTS.override.md','docs/CLAUDE.local.md','docs/GEMINI.md','rules']);
    expect(configEntries(snapshot).get('docs/CLAUDE.local.md')?.[3]?.kind).toBe('broken');
    expect(configSnapshotIncomplete(snapshot)).toBe(false);
    await symlink(join(control,'GEMINI.md'),join(docs,'CLAUDE.md'));
    snapshot=await snapshotProjectConfig(workspace,[control]);
    expect(configSnapshotIncomplete(snapshot)).toBe(true);
    expect(snapshot).not.toContain('"text":"private"');
    expect(await projectConfigMatches(workspace,null,trustProjectSnapshot(snapshot),workspace,true,undefined,[control])).toBe(false);
  }finally{await rm(root,{recursive:true,force:true});}
});

test('detects a deleted Git instruction in the execution subtree and ignores siblings',async()=>{
  const {git}=await import('../src/worktrees.js');
  const root=await mkdtemp(join(tmpdir(),'knotu-git-descendant-config-'));
  try{
    await git(root,['init','-q']);
    const cwd=join(root,'product'),deep=join(cwd,'docs'),sibling=join(root,'sibling');
    await mkdir(deep,{recursive:true});
    await mkdir(sibling);
    await writeFile(join(deep,'AGENTS.override.md'),'tracked descendant');
    await writeFile(join(sibling,'CLAUDE.md'),'sibling instructions');
    await writeFile(join(root,'AGENTS.md'),'root instructions');
    await git(root,['add','.']);
    await git(root,['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','baseline']);
    const base=(await git(root,['rev-parse','HEAD'])).trim();
    await writeFile(join(sibling,'CLAUDE.md'),'different sibling');
    expect(await projectConfigStatus(cwd,base,null,cwd)).toMatchObject({matches:true,paths:[],incomplete:false});
    await rm(join(deep,'AGENTS.override.md'));
    await writeFile(join(deep,'GEMINI.md'),'untracked');
    expect(await projectConfigStatus(cwd,base,null,cwd)).toMatchObject({
      matches:false,paths:['product/docs/AGENTS.override.md','product/docs/GEMINI.md'],incomplete:false,
    });
  }finally{await rm(root,{recursive:true,force:true});}
});

test('fails closed when discovery exceeds the directory budget',async()=>{
  const root=await mkdtemp(join(tmpdir(),'knotu-broad-config-'));
  try{
    for(let start=0;start<2050;start+=50){
      await Promise.all(Array.from({length:50},(_,i)=>mkdir(join(root,String(start+i)))));
    }
    const snapshot=await snapshotProjectConfig(root);
    expect(configSnapshotIncomplete(snapshot)).toBe(true);
    expect(configSnapshotIssue(snapshot)).toMatch(/2048|时间上限/);
    expect(await projectConfigMatches(root,null,trustProjectSnapshot(snapshot),root,true)).toBe(false);
  }finally{await rm(root,{recursive:true,force:true});}
},12000);

test('skips dependency directories during descendant discovery and still checks explicit config',async()=>{
  const root=await mkdtemp(join(tmpdir(),'knotu-dependency-scan-'));
  try{
    const deps=join(root,'node_modules');
    await mkdir(deps);
    for(let i=0;i<2100;i++)await mkdir(join(deps,'dependency-'+i));
    const before=await snapshotProjectConfig(root);
    await writeFile(join(deps,'dependency-0','AGENTS.md'),'dependency fixture');
    expect(await snapshotProjectConfig(root)).toBe(before);
    await writeFile(join(root,'AGENTS.md'),'explicit project configuration');
    expect(await snapshotProjectConfig(root)).not.toBe(before);
  }finally{await rm(root,{recursive:true,force:true});}
});
