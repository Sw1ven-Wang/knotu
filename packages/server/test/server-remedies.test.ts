import { hasPosixFileModes, hasDebianApt, isolateCliLookup } from './platform-skips.js';
import { chmod, mkdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { basename, join, normalize } from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { installCli, installSocat, dependencyCommand } from '../src/remedy-host.js';
import { git, head } from './git-fixture.js';
import { startServer } from '../src/server.js';
import { Environment } from '../src/environment.js';
import { Remedies } from '../src/remedies.js';
import { api, app, directory, initArtifactRepo, linear, agent, runStatus, replaceApp } from './server-fixture.js';

type Choice={id:string;nonce:string;tier:string};
type Item={id:string;remedy:Choice;remedies:Choice[]};
function approval(items:Item[],checkId:string,id:string){
  const remedy=items.find(item=>item.id===checkId)?.remedies.find(remedy=>remedy.id===id);
  expect(remedy?.tier).toBe('confirm');
  return {checkId,id,nonce:remedy!.nonce};
}

test('repairs only owned state permissions and expired unreferenced turn directories',async()=>{
  const stale=app.engine.turnFiles.create(), recent=app.engine.turnFiles.create();
  const legacy=join(app.engine.turnFiles.root,'unknown');
  await mkdir(legacy);
  await writeFile(join(stale,'api-key'),'unused');
  await writeFile(join(stale,'capability.json'),'invalid');
  await utimes(stale,0,0);
  const outside=join(directory,'foreign');
  await mkdir(outside);
  if(hasPosixFileModes){
    await symlink(outside,join(app.engine.turnFiles.root,randomUUID()));
    await chmod(join(directory,'knotu.sqlite'),0o644);
    await chmod(outside,0o755);
  }
  const snapshot=await api('environment');
  expect(snapshot.repairs).toContainEqual(expect.objectContaining({id:'clear-expired-turns',status:'done'}));
  expect(await stat(recent)).toBeTruthy();
  expect(await stat(legacy)).toBeTruthy();
  await expect(stat(stale)).rejects.toThrow();
  if(hasPosixFileModes){
    expect(snapshot.repairs).toContainEqual(expect.objectContaining({id:'fix-state-permissions',status:'done'}));
    expect((await stat(join(directory,'knotu.sqlite'))).mode&0o777).toBe(0o600);
    expect((await stat(outside)).mode&0o777).toBe(0o755);
  }
  expect(await api('environment/repairs')).toContainEqual(expect.objectContaining({action:'clear-expired-turns',trigger:'auto',result:'done'}));
});

test('audits writer lock recovery only after SQLite grants an exclusive lock',async()=>{
  const options={workspace:directory,database:join(directory,'knotu.sqlite'),port:0};
  await expect(startServer(options)).rejects.toThrow(/已有 Knotu 服务/);
  await app.close({crash:true});
  replaceApp(await startServer(options));
  const repaired=await api('environment');
  expect(repaired.repairs).toContainEqual(expect.objectContaining({id:'release-orphan-writer-lock',status:'done'}));
  expect(await api('environment/repairs')).toContainEqual(expect.objectContaining({action:'release-orphan-writer-lock',trigger:'auto'}));
  await app.close();
  replaceApp(await startServer(options));
  expect((await api('environment')).repairs.map((item:{id:string})=>item.id)).not.toContain('release-orphan-writer-lock');
});

test('keeps turn directories and busy sessions for live dispatches',async()=>{
  const flow=await api('workflows','POST',{graph:linear('临时资料',agent('main','codex',{prompt:'[node=main] [delay=9000]'}))},201);
  const run=await api('workflows/'+flow.id+'/runs','POST',undefined,201);
  try{
    const dispatch=await vi.waitFor(()=>{
      const row=app.store.db.prepare('SELECT turn_directory,session_id FROM dispatches WHERE run_id=?').get(run.id);
      expect(row?.turn_directory).toBeTruthy();return row!;
    });
    const extra=app.engine.turnFiles.create();
    await utimes(extra,0,0);
    const busy=await api('environment?refresh=1');
    expect(busy.repairs.map((result:{id:string})=>result.id)).not.toContain('clear-expired-turns');
    expect(await stat(String(dispatch.turn_directory))).toBeTruthy();
    expect(app.engine.sessions.get(String(dispatch.session_id)).status).toBe('busy');
    await api('runs/'+run.id+'/pause','POST');
    await vi.waitFor(()=>expect(app.engine.referencedProcesses()).toBe(false));
    app.store.db.prepare("UPDATE agent_sessions SET status='busy' WHERE id=?").run(dispatch.session_id);
    const repaired=await api('environment?refresh=1');
    expect(repaired.repairs.map((result:{id:string})=>result.id)).toEqual(expect.arrayContaining(['clear-expired-turns','reset-busy-sessions']));
    expect(app.engine.sessions.get(String(dispatch.session_id)).status).toBe('idle');
    await expect(stat(extra)).rejects.toThrow();
  }finally{if(app.store.run(run.id).status==='running')await api('runs/'+run.id+'/pause','POST');}
},15000);

test('deduplicates automatic PATH repair and only schedules related checks',async()=>{
  const environment=new Environment(directory,directory,app.engine.providers,2);
  const missing={id:'codex.install',label:'安装',status:'fail',summary:'not found',durationMs:0} as const;
  vi.spyOn(environment,'scan').mockImplementation(async()=>snapshot);
  const snapshot={checkedAt:new Date().toISOString(),checks:[missing]};
  const recheck=vi.spyOn(environment,'recheck').mockResolvedValue([{...missing,status:'ok',summary:'found'}]);
  const remedies=new Remedies(environment,app.engine,':memory:');
  const results=await Promise.all([remedies.scan(),remedies.scan()]);
  expect(recheck).toHaveBeenCalledTimes(1);
  expect([...recheck.mock.calls[0][0]].every(id=>id.startsWith('codex.'))).toBe(true);
  for(const result of results)expect(result.checks.find(check=>check.id==='codex.install')?.status).toBe('ok');
  expect(remedies.history().filter(row=>row.action==='refresh-cli-paths')).toHaveLength(1);
});

test('merges seven successful path refresh audits when a CLI stays missing',async()=>{
  isolateCliLookup(directory);
  vi.stubEnv('KNOTU_TEST_CLI_CODEX',undefined);
  await api('settings/clis','PUT',{cli:'codex',enabled:true});
  for(let attempt=0;attempt<7;attempt++){
    const scan=await api('environment?refresh=1');
    expect(scan.checks.find((item:Item)=>item.id==='codex.install').status).toBe('fail');
  }
  expect((await api('environment/repairs')).filter((row:{action:string})=>row.action==='refresh-cli-paths')).toEqual([
    expect.objectContaining({target:'codex',result:'done',occurrences:7}),
  ]);
},20000);

test('releases only expired free probe leases through their abort controller',async()=>{
  const environment=new Environment(directory,directory,app.engine.providers,2,100);
  const parent=new AbortController();
  const now=Date.now();
  const clock=vi.spyOn(Date,'now').mockReturnValue(now);
  try{
    const first=environment['child'](signal=>new Promise((_resolve,reject)=>
      signal.addEventListener('abort',()=>reject(signal.reason),{once:true})),parent.signal);
    const settled=expect(first).rejects.toThrow();
    expect(environment.stopStuckProbes()).toBe(0);
    clock.mockReturnValue(now+301);
    expect(environment.stopStuckProbes()).toBe(1);
    await settled;
    expect(environment.stopStuckProbes()).toBe(0);
    await expect(environment['child'](async()=>true,parent.signal)).resolves.toBe(true);
  }finally{clock.mockRestore();}
});

test('protects the confirm endpoint from tampering, unknown actions, expiry and replay',async()=>{
  const graph=linear('工作区修复',agent('main','codex',{workspace:'worktree'}));
  const flow=await api('workflows','POST',{graph},201);
  const path='workflows/'+flow.id+'/preflight';
  const initial=await api(path,'POST');
  const request=approval(initial.issues,'main.worktree','use-shared-workspace');
  await api('environment/repair','POST',{...request,id:'anything'},400);
  await api('environment/repair','POST',{...request,cwd:'/'},400);
  await api('environment/repair','POST',{...request,checkId:'host.head'},400);
  vi.spyOn(Date,'now').mockReturnValue(Date.now()+6*60*1000);
  try{await api('environment/repair','POST',request,409);}
  finally{vi.restoreAllMocks();}
  const checked=await api(path,'POST');
  const current=approval(checked.issues,'main.worktree','use-shared-workspace');
  const value=await api('environment/repair','POST',current);
  expect(value.outcome.status).toBe('done');
  expect(value.versionId).not.toBe(initial.versionId);
  expect(await api('environment/repairs')).toContainEqual(expect.objectContaining({
    action:'use-shared-workspace',target:'工作流 '+flow.id+' · 节点 main',
    summary:expect.stringContaining(value.versionId),
  }));
  expect((await api(path,'POST')).issues.map((issue:Item)=>issue.id)).not.toContain('main.worktree');
  expect((await api('workflows/'+flow.id)).graph.nodes.find((node:{id:string})=>node.id==='main').workspace).toBe('shared');
  await api('environment/repair','POST',current,409);
});

test('makes an empty initial commit with local Git identity and preserves the index',async()=>{
  git(directory,['init','--initial-branch=main']);
  git(directory,['config','user.name','Knotu Fixture']);
  git(directory,['config','user.email','knotu@example.invalid']);
  await writeFile(join(directory,'staged'),'keep this staged');
  git(directory,['add','staged']);
  const snapshot=await api('environment');
  const request=approval(snapshot.checks,'host.head','create-initial-commit');
  const fresh=await api('environment/repair','POST',request);
  expect(fresh.outcome.status).toBe('done');
  expect(fresh.after.status).toBe('ok');
  expect(git(directory,['show','-s','--format=%an',head(directory)]).trim()).toBe('Knotu Fixture');
  expect(git(directory,['ls-tree','--name-only','HEAD'])).toBe('');
  expect(git(directory,['diff','--cached','--name-only']).trim()).toBe('staged');
});

test('declines a second initial commit and audits the failure',async()=>{
  git(directory,['init','--initial-branch=main']);
  const request=approval((await api('environment')).checks,'host.head','create-initial-commit');
  await initArtifactRepo();
  const fail=await api('environment/repair','POST',request);
  expect(fail.outcome).toMatchObject({status:'failed',summary:expect.stringContaining('已有提交')});
  expect(await api('environment/repairs')).toContainEqual(expect.objectContaining({action:'create-initial-commit',result:'failed',trigger:'confirmed'}));
});

test('only changes the selected Claude node permission and rejects approvals for stale workflows',async()=>{
  vi.stubEnv('PATH','/no-knotu-dependencies');
  const graph=linear('权限',agent('main','claude',{permission:'workspace-write'}),agent('other','claude',{permission:'read-only'}));
  const flow=await api('workflows','POST',{graph},201), path='workflows/'+flow.id;
  const first=await api(path+'/preflight','POST');
  const request=approval(first.issues,'main.claude.permission.workspace-write','use-no-shell');
  await api(path,'PUT',{graph:{...graph,name:'确认前已改名'},versionId:first.versionId});
  await api('environment/repair','POST',request,409);
  const refreshed=await api(path+'/preflight','POST');
  const repair=approval(refreshed.issues,'main.claude.permission.workspace-write','use-no-shell');
  expect((await api('environment/repair','POST',repair)).outcome.status).toBe('done');
  const changed=await api(path);
  expect(changed.graph.nodes.find((node:{id:string})=>node.id==='main').permission).toBe('workspace-write-no-shell');
  expect(changed.graph.nodes.find((node:{id:string})=>node.id==='other').permission).toBe('read-only');
});

test('requires confirmation for deep checks and rejects a concurrent repeat',async()=>{
  vi.stubEnv('FAKE_DEEP','ok');
  const checks=(await api('environment')).checks;
  const other=(await api('environment')).checks;
  const a=approval(checks,'codex.deep','deep-check'), b=approval(other,'codex.deep','deep-check');
  await api('environment/deep/codex','POST',undefined,404);
  const start=await api('environment/repair','POST',a);
  expect(start.outcome.status).toBe('done');
  const duplicate=await api('environment/repair','POST',b);
  expect(duplicate.outcome).toMatchObject({status:'failed',summary:expect.stringContaining('正在进行')});
  await vi.waitFor(async()=>expect((await api('environment/deep')).codex.status).toBe('done'),{timeout:6000});
  expect(await api('environment/repairs')).toContainEqual(expect.objectContaining({
    action:'deep-check',target:'codex',summary:'深度检测已通过。',
  }));
},12000);

test('offers pinned installs only for missing CLI and reports the effective path if installed during confirmation',async()=>{
  vi.stubEnv('FAKE_PROBE_VERSION','99.1.0');
  const checks=(await api('environment')).checks;
  for(const cli of ['codex','claude']){
    expect(checks.find((item:Item)=>item.id===cli+'.version')).toMatchObject({status:'warn',summary:expect.stringContaining('可运行深度检测确认')});
    expect(checks.find((item:Item)=>item.id===cli+'.version').remedies).toBeUndefined();
  }
  const fake=process.env.KNOTU_TEST_CLI_CODEX!;
  isolateCliLookup(directory);
  vi.stubEnv('KNOTU_TEST_CLI_CODEX',undefined);
  await api('settings/clis','PUT',{cli:'codex',enabled:true});
  const missing=(await api('environment?refresh=1')).checks;
  const request=approval(missing,'codex.install','install-cli');
  const catalog=missing.find((item:Item)=>item.id==='codex.install');
  expect(catalog.remedy.effect).toContain('@openai/codex@latest');
  expect(catalog.remedies).toContainEqual(expect.objectContaining({id:'install-cli-verified',
    effect:expect.stringContaining('@openai/codex@0.172.0')}));
  const pinned=approval(missing,'codex.install','install-cli-verified');
  vi.stubEnv('KNOTU_TEST_CLI_CODEX',fake);
  const result=await api('environment/repair','POST',request);
  expect(result.outcome).toMatchObject({status:'skipped',summary:expect.stringContaining('无需安装')});
  expect(result.outcome.next).toBeUndefined();
  expect(await api('environment/repairs')).toContainEqual(expect.objectContaining({
    action:'install-cli',target:'@openai/codex@latest',result:'skipped',
  }));
  expect(result.after.summary).toContain(fake);
  expect(result.after.summary).toContain('Knotu 实际使用');
  expect((await api('environment/repair','POST',pinned)).outcome.status).toBe('skipped');
},15000);

test('npm install defaults to latest and allows the verified user-prefix package explicitly',async()=>{
  const runner=vi.fn(async()=>({stdout:'',stderr:''}));
  const npm=join(directory,'npm-cli.js');
  await installCli('codex',undefined,runner,Promise.resolve(npm));
  expect(runner).toHaveBeenCalledExactlyOnceWith(process.execPath,
    [npm,'install','--global','--prefix',expect.stringMatching(/\.local$/),'@openai/codex@latest'],
    expect.objectContaining({shell:false,env:expect.any(Object)}));
  runner.mockRejectedValueOnce(Object.assign(Error('failed'),{code:17}));
  await expect(installCli('claude','verified',runner,Promise.resolve(npm))).rejects.toMatchObject({code:17});
  expect(runner).toHaveBeenLastCalledWith(process.execPath,expect.arrayContaining(['@anthropic-ai/claude-code@2.1.326']),expect.any(Object));
  await expect(installCli('claude',undefined,runner,Promise.resolve(undefined))).rejects.toMatchObject({status:422});
});

test.skipIf(!hasDebianApt)('downloads and extracts the fixed socat package without invoking a shell or overwriting files',async()=>{
  const commands:string[][]=[];
  const run=(async (file:string,args:string[],opts:{cwd:string;shell:boolean})=>{
    expect(opts.shell).toBe(false);
    commands.push([basename(file),...args.map(arg=>basename(arg))]);
    if(args[0]==='download')await writeFile(join(opts.cwd,'socat_fixture.deb'),'fake');
    if(args[0]==='--extract'){
      const dest=join(opts.cwd,'extracted','usr','bin');
      await mkdir(dest,{recursive:true});
      await writeFile(join(dest,'socat'),'fake executable');
    }
    return {stdout:'',stderr:''};
  }) as NonNullable<Parameters<typeof installSocat>[0]>;
  const dest=join(directory,'dependency-bin');
  await installSocat(run,dest);
  expect(commands).toEqual([['apt-get','download','socat'],['dpkg-deb','--extract','socat_fixture.deb','extracted'],['socat','-V']]);
  expect(await readFile(join(dest,'socat'),'utf8')).toBe('fake executable');
  await expect(installSocat(run,dest)).rejects.toMatchObject({code:'EEXIST'});
  expect(dependencyCommand(['bwrap','socat'],'dnf')).toBe('sudo dnf install bubblewrap socat');
  expect(dependencyCommand(['socat'],'pacman')).toBe('sudo pacman -S socat');
  expect(dependencyCommand(['socat'],'apt')).toBe('sudo apt install socat');
});

test.skipIf(!hasDebianApt).each([['libwrap.so.0','libwrap0'],['libssl.so.3','socat']])(
  'reports the loader error for %s and offers a fixed system command',async(library,packageName)=>{
    const run:NonNullable<Parameters<typeof installSocat>[0]>=async(file,args,options)=>{
      expect(options.shell).toBe(false);
      if(file==='/usr/bin/apt-get')await writeFile(join(options.cwd,'socat_fixture.deb'),'fake');
      else if(file==='/usr/bin/dpkg-deb'){
        const dir=join(options.cwd,'extracted','usr','bin');
        await mkdir(dir,{recursive:true});
        await writeFile(join(dir,'socat'),'fake binary');
      }else{
        expect(args).toEqual(['-V']);
        throw Object.assign(Error('exited'),{code:127,stderr:file+': error while loading shared libraries: '+library+': cannot open shared object file'});
      }
    };
    const destination=join(directory,'library-check');
    await expect(installSocat(run,destination)).rejects.toMatchObject({
      status:422,message:expect.stringContaining(library),command:'sudo apt install '+packageName,
    });
    await expect(stat(destination)).rejects.toMatchObject({code:'ENOENT'});
  }
);

test('collects a completed registered tree and preserves a user worktree',async()=>{
  const base=await initArtifactRepo();
  const otherTree=join(directory,'manual-worktree');
  git(directory,['worktree','add','--detach',otherTree,base]);
  const flow=await api('workflows','POST',{graph:linear('Worktree audit',agent('main','codex',{workspace:'worktree',permission:'read-only'}))},201);
  const started=await api('workflows/'+flow.id+'/runs','POST',undefined,201);
  await runStatus(started.id,'done');
  const recorded=await app.engine.worktrees.use(app.store.run(started.id),{id:'cleanup-fixture',name:'Cleanup'},base);
  expect(await stat(recorded)).toBeTruthy();
  const untracked=join(recorded,'user-tmp');
  await writeFile(untracked,'pending user change');
  const failed=await api('environment?refresh=1');
  expect(failed.repairs).toContainEqual(expect.objectContaining({id:'collect-worktrees',status:'failed'}));
  await rm(untracked);
  await api('environment');
  expect(await stat(recorded)).toBeTruthy();
  const snapshot=await api('workflows/'+flow.id+'/preflight?refresh=1','POST');
  expect(snapshot.repairs).toContainEqual(expect.objectContaining({id:'collect-worktrees',status:'done'}));
  expect(app.store.db.prepare('SELECT 1 FROM remedy_backoff WHERE target=?').get(recorded)).toBeUndefined();
  await expect(stat(recorded)).rejects.toThrow();
  expect(await stat(otherTree)).toBeTruthy();
  const paths=git(directory,['worktree','list','--porcelain','-z']).split('\0')
    .filter(field=>field.startsWith('worktree ')).map(field=>normalize(field.slice(9)));
  expect(paths).toContain(otherTree);
  expect(paths).not.toContain(recorded);
},15000);


test('backs off an unsafe worktree per path across restarts and merges repeated failures',async()=>{
  const options={workspace:directory,database:join(directory,'knotu.sqlite'),port:0};
  const base=await initArtifactRepo();
  const failure=join(app.engine.worktrees.root,'first');
  const second=join(app.engine.worktrees.root,'second');
  const insert=async(path:string)=>{
    await mkdir(path,{recursive:true});
    await writeFile(join(path,'keep'),'user file');
    app.store.db.prepare('INSERT INTO worktrees(path,run_id,base,persistent,branch) VALUES(?,?,?,?,?)')
      .run(path,'absent',base,0,'refs/knotu/test');
  };
  await insert(failure);
  try{
    const failed=await api('environment?refresh=1');
    expect(failed.repairs).toContainEqual(expect.objectContaining({id:'collect-worktrees',status:'failed'}));
    expect(failed.checks.find((check:{detail?:string})=>check.detail===failure).remedy.title).toContain('需要手动处理');
    await app.close();
    replaceApp(await startServer(options));
    const later=await api('environment');
    expect(later.repairs.map((item:{id:string})=>item.id)).not.toContain('collect-worktrees');
    expect(later.checks.find((check:{detail?:string})=>check.detail===failure)).toMatchObject({
      status:'warn',summary:'自动修复未成功，需要手动处理',
      remedy:{tier:'manual',command:'git worktree list',effect:expect.stringContaining('无法验证 Git 工作区登记')},
    });
    const audit=()=>app.store.db.prepare("SELECT target,occurrences FROM remedy_audit WHERE action='collect-worktrees' ORDER BY target").all();
    expect(audit()).toEqual([{target:failure,occurrences:1}]);
    await insert(second);
    const forced=await api('environment?refresh=1');
    expect(forced.repairs.filter((item:{id:string})=>item.id==='collect-worktrees')).toHaveLength(2);
    expect(audit()).toEqual([{target:failure,occurrences:2},{target:second,occurrences:1}]);
    app.store.db.prepare('UPDATE remedy_backoff SET failed_at=0 WHERE target=?').run(failure);
    await app.close();
    replaceApp(await startServer(options));
    await api('environment');
    expect(audit()).toEqual([{target:failure,occurrences:3},{target:second,occurrences:1}]);
    expect(await readFile(join(failure,'keep'),'utf8')).toBe('user file');
  }finally{
    for(const path of [failure,second])await rm(path,{recursive:true,force:true});
  }
},20000);

test('caps the persisted audit history while keeping the newest repair',async()=>{
  app.store.db.exec("WITH RECURSIVE entries(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM entries WHERE n<1004) "+
    "INSERT INTO remedy_audit(at,action,tier,result,summary,trigger) SELECT '2000-01-01','old','auto','done','old','auto' FROM entries;");
  const old=app.engine.turnFiles.create();
  await utimes(old,0,0);
  if(hasPosixFileModes)await chmod(app.store.databasePaths()[0],0o644);
  await api('environment?refresh=1');
  expect(app.store.db.prepare('SELECT count(*) n FROM remedy_audit').get()?.n).toBe(1000);
  const latest=await api('environment/repairs');
  expect(latest).toHaveLength(100);
  expect(latest).toContainEqual(expect.objectContaining({action:'clear-expired-turns',result:'done'}));
  const oldest=app.store.db.prepare("SELECT min(row_id) AS id FROM remedy_audit").get();
  expect(Number(oldest!.id)).toBeGreaterThan(5);
});
