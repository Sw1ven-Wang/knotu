import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { adapters } from '../src/adapters/index.js';
import { homeIsolationStatus } from '../src/member-isolation.js';
import { startServer } from '../src/server.js';
import { git } from './git-fixture.js';
import { hasBwrapIsolation, hasClaudeSandbox } from './platform-skips.js';
import { agent, api, app, directory, fixtureHome, fixtureRoot, initArtifactRepo, launch, linear, replaceApp, runStatus } from './server-fixture.js';

test.skipIf(!hasBwrapIsolation).each(['codex','claude','antigravity'] as const)(
  'binds only the permitted HOME state for writable %s worktrees and preserves it on resume',async cli=>{
    await initArtifactRepo();
    const outside=await mkdtemp(join(tmpdir(),'weave-external-home-'));
    try{
      const stateDirectory=adapters[cli].writableHome[0];
      const auth=join(fixtureHome,stateDirectory.split('/')[0],'fixture-credential');
      const external=join(outside,'linked-config.md');
      const ordinary=join(fixtureHome,'fixture-home-data');
      await mkdir(dirname(auth),{recursive:true,mode:0o700});
      await writeFile(auth,'inert credential');
      await writeFile(ordinary,'ordinary home content');
      await writeFile(external,'external content');
      const plan=join(fixtureRoot,'home-probe.json');
      await writeFile(plan,JSON.stringify({stateDirectory,paths:{
        auth,ordinary,external,newHome:join(fixtureHome,'unexpected'),database:join(directory,'weave.sqlite'),
        gitMetadata:join(directory,'.git','HEAD')
      }}));
      const node=agent('writer',cli,{workspace:'worktree',sessionPolicy:'persistent',
        permission:cli==='claude'&&!hasClaudeSandbox?'workspace-write-no-shell':'workspace-write',
        prompt:'[home-boundary='+plan+']'});
      const first=await launch(linear('有限 HOME',node));
      const result=await runStatus(first.id,'done');
      const initial=JSON.parse(result.outputs[0]);
      expect(initial.retained).toBe(false);
      for(const key of ['auth','ordinary','external','newHome','database','gitMetadata'])
        expect(initial[key]).toMatch(/^(EROFS|EACCES|EPERM|ENOENT)$/);
      const firstDispatch=app.store.dispatches(first.id).find(item=>item.node_key===node.id)!;
      const session=app.engine.sessions.get(firstDispatch.session_id!);
      expect(session.cli_session_id).toBeTruthy();
      expect(await readFile(join(session.cwd!,'weave-fixture-output'),'utf8')).toBe('workspace writable');
      expect(await readFile(auth,'utf8')).toBe('inert credential');
      expect(await readFile(ordinary,'utf8')).toBe('ordinary home content');
      expect(await readFile(external,'utf8')).toBe('external content');
      await expect(access(join(fixtureHome,'unexpected'))).rejects.toMatchObject({code:'ENOENT'});
      const second=await api('workflows/'+first.workflowId+'/runs','POST',undefined,201);
      const done=await runStatus(second.id,'done');
      expect(JSON.parse(done.outputs[0]).retained).toBe(true);
      expect(app.engine.sessions.get(session.id).cli_session_id).toBe(session.cli_session_id);
      expect(await readFile(join(fixtureHome,stateDirectory,'weave-fixture-marker'),'utf8')).toBe('retained');
    }finally{await rm(outside,{recursive:true,force:true});}
  },22000);

test.skipIf(!hasBwrapIsolation)('rebinds a shared project under HOME while protecting acknowledged configuration links',async()=>{
  const workspace=join(fixtureHome,'project');
  await mkdir(workspace);
  const externalRoot=await mkdtemp(join(tmpdir(),'weave-linked-state-'));
  try{
    const homeTarget=join(fixtureHome,'home-instructions.md'),outsideTarget=join(externalRoot,'outside-instructions.md');
    await writeFile(homeTarget,'inside HOME');
    await writeFile(outsideTarget,'outside HOME');
    await symlink(homeTarget,join(workspace,'AGENTS.md'));
    await symlink(outsideTarget,join(workspace,'CLAUDE.md'));
    await app.close();
    replaceApp(await startServer({workspace,database:join(directory,'weave.sqlite'),port:0}));
    const fixture=join(fixtureRoot,'shared-home-probe.json');
    await writeFile(fixture,JSON.stringify({stateDirectory:adapters.codex.writableHome[0],paths:{homeTarget,outsideTarget}}));
    const flow=linear('HOME 下项目',agent('writer','codex',{workspace:'shared',prompt:'[home-boundary='+fixture+']'}));
    const saved=await api('workflows','POST',{graph:flow},201);
    const endpoint='workflows/'+saved.id;
    const review=(await api(endpoint+'/preflight','POST')).projectConfig;
    const run=await api(endpoint+'/runs','POST',{projectConfigMode:'trust',projectConfigRevision:review.revision},201);
    const done=await runStatus(run.id,'done');
    expect(JSON.parse(done.outputs[0])).toMatchObject({homeTarget:'EROFS',outsideTarget:'EROFS'});
    expect(await readFile(join(workspace,'weave-fixture-output'),'utf8')).toBe('workspace writable');
    expect(await readFile(homeTarget,'utf8')).toBe('inside HOME');
    expect(await readFile(outsideTarget,'utf8')).toBe('outside HOME');
  }finally{await rm(externalRoot,{recursive:true,force:true});}
},15000);

test.skipIf(!hasBwrapIsolation)('rejects symlinked state allowlist entries and unsupported configuration roots before dispatch',async()=>{
  const codex=join(fixtureHome,'.codex');
  await mkdir(codex,{mode:0o700});
  await symlink(fixtureRoot,join(codex,'sessions'));
  const graph=linear('拒绝危险挂载',agent('writer','codex',{workspace:'shared'}));
  const first=await launch(graph);
  expect((await runStatus(first.id,'paused')).reason).toContain('.codex/sessions');
  expect(app.store.dispatches(first.id).find(turn=>turn.node_key==='writer')?.process_json).toBeNull();
  vi.stubEnv('CODEX_HOME',fixtureRoot);
  const other=await launch(graph);
  expect((await runStatus(other.id,'paused')).reason).toContain('CODEX_HOME');
  expect(app.store.dispatches(other.id).find(turn=>turn.node_key==='writer')?.process_json).toBeNull();
},13000);

test('exposes the applied HOME policy and differentiates full access, disabled isolation and missing namespaces',async()=>{
  expect(homeIsolationStatus('codex','workspace-write',true,{nested:false})).toBe('no-outer');
  expect(homeIsolationStatus('claude','workspace-write',true,{outer:'/fixture/bwrap',nested:false})).toBe('no-nested');
  expect(homeIsolationStatus('claude','workspace-write-no-shell',true,{outer:'/fixture/bwrap',nested:false})).toBe('isolated');
  const status=await api('status');
  expect(status.homeIsolation.codex.full.status).toBe('full');
  if(hasBwrapIsolation){
    await api('settings/isolation','PUT',{staticIsolation:false});
    expect((await api('status')).homeIsolation.codex['workspace-write'].status).toBe('disabled');
  }
});

test.skipIf(!hasBwrapIsolation)('rejects an acknowledged external target inside a writable CLI home directory',async()=>{
  const target=join(fixtureHome,'.codex','sessions','inert-rule.md');
  await mkdir(dirname(target),{recursive:true,mode:0o700});
  await writeFile(target,'inert configuration');
  await symlink(target,join(directory,'AGENTS.md'));
  const flow=linear('避免外链获得写权限',agent('writer','codex',{workspace:'shared'}));
  const saved=await api('workflows','POST',{graph:flow},201);
  const path='workflows/'+saved.id;
  const review=(await api(path+'/preflight','POST')).projectConfig;
  const run=await api(path+'/runs','POST',{projectConfigMode:'trust',projectConfigRevision:review.revision},201);
  expect((await runStatus(run.id,'paused')).reason).toContain('与可写区域重叠');
  expect(app.store.dispatches(run.id).find(turn=>turn.node_key==='writer')?.process_json).toBeNull();
  expect(await readFile(target,'utf8')).toBe('inert configuration');
},12000);

test.skipIf(!hasBwrapIsolation)('rejects HOME itself as a writable shared project',async()=>{
  await app.close();
  replaceApp(await startServer({workspace:fixtureHome,database:join(directory,'weave.sqlite'),port:0}));
  const run=await launch(linear('HOME 本身',agent('writer','codex',{workspace:'shared'})));
  expect((await runStatus(run.id,'paused')).reason).toMatch(/HOME.*可写项目|配置目录与受保护路径相交/);
  expect(app.store.dispatches(run.id).find(turn=>turn.node_key==='writer')?.process_json).toBeNull();
},12000);

test.skipIf(!hasBwrapIsolation)('applies the same HOME protections to a no-shell writable checkout',async()=>{
  await initArtifactRepo();
  const path=join(fixtureRoot,'no-shell-home.json'),credential=join(fixtureHome,'.claude','fixture-credential');
  await mkdir(dirname(credential),{mode:0o700});
  await writeFile(credential,'inert login material');
  await writeFile(path,JSON.stringify({stateDirectory:adapters.claude.writableHome[0],paths:{credential}}));
  const run=await launch(linear('无终端 HOME 边界',agent('writer','claude',{
    workspace:'worktree',permission:'workspace-write-no-shell',prompt:'[home-boundary='+path+']',
  })));
  expect(JSON.parse((await runStatus(run.id,'done')).outputs[0])).toMatchObject({retained:false,credential:'EROFS'});
  expect(await readFile(credential,'utf8')).toBe('inert login material');
},15000);

test.skipIf(!hasBwrapIsolation)('rejects a shared project inside a different CLI configuration root',async()=>{
  const workspace=join(fixtureHome,'.claude','pretend-project');
  await mkdir(workspace,{recursive:true,mode:0o700});
  await app.close();
  replaceApp(await startServer({workspace,database:join(directory,'weave.sqlite'),port:0}));
  const run=await launch(linear('受保护的配置目录',agent('writer','codex',{workspace:'shared'})));
  expect((await runStatus(run.id,'paused')).reason).toContain('CLI 配置目录作为可写项目');
  expect(app.store.dispatches(run.id).find(turn=>turn.node_key==='writer')?.process_json).toBeNull();
},12000);

test.skipIf(!hasBwrapIsolation)('retains private Codex state in the read-only repository fallback',async()=>{
  await initArtifactRepo();
  await api('settings/isolation','PUT',{staticIsolation:false});
  const run=await launch(linear('仅仓库保护',agent('reader','codex',{
    workspace:'shared',permission:'read-only',prompt:'[assert-codex-home-state]',
  })));
  await runStatus(run.id,'done');
  const sqlite=join(app.engine.worktrees.root,'codex-readonly');
  expect(await readFile(join(sqlite,'weave-fixture-fallback'),'utf8')).toBe('private');
},14000);

test.skipIf(!hasBwrapIsolation)('keeps the Git pointer and administrative directories read-only in a shared linked worktree',async()=>{
  await initArtifactRepo();
  const root=await mkdtemp(join(tmpdir(),'weave-linked-home-boundary-'));
  try{
    const workspace=join(root,'linked-workspace');
    git(directory,['worktree','add','-q','--detach',workspace,'HEAD']);
    const pointer=join(workspace,'.git'),pointerValue=await readFile(pointer,'utf8');
    const metadata=join(git(workspace,['rev-parse','--absolute-git-dir']).trim(),'HEAD');
    const metadataValue=await readFile(metadata,'utf8');
    const path=join(fixtureRoot,'linked-worktree-home.json');
    await writeFile(path,JSON.stringify({stateDirectory:adapters.codex.writableHome[0],paths:{pointer,metadata}}));
    await app.close();
    replaceApp(await startServer({workspace,database:join(directory,'weave.sqlite'),port:0}));
    const run=await launch(linear('保护共享 Git 工作树',agent('writer','codex',{workspace:'shared',prompt:'[home-boundary='+path+']'})));
    expect(JSON.parse((await runStatus(run.id,'done')).outputs[0])).toMatchObject({pointer:'EROFS',metadata:'EROFS'});
    expect(await readFile(pointer,'utf8')).toBe(pointerValue);
    expect(await readFile(metadata,'utf8')).toBe(metadataValue);
  }finally{await rm(root,{recursive:true,force:true});}
},14000);
