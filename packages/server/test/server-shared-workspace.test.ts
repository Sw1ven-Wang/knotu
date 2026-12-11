import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { startServer } from '../src/server.js';
import { git } from './git-fixture.js';
import { agent, api, app, directory, fixtureRoot, initArtifactRepo, launch, linear, replaceApp, runStatus } from './server-fixture.js';

test('queues three runs that write to the shared workspace while allowing a read-only turn',async()=>{
  const probe=join(directory,'writers');
  const gates=['first','second','third'].map(name=>join(directory,name));
  const readWriters=async()=>{
    const rows=(await readFile(probe,'utf8')).trim().split('\n').map(line=>JSON.parse(line) as {action:string;pid:number});
    return rows.filter(row=>row.action==='start').map(row=>row.pid);
  };
  const writer=(index:number)=>launch(linear('Writer '+index,agent('write','codex',{
    permission:'workspace-write',workspace:'shared',prompt:'[node=write] [probe='+probe+'] [wait-for='+gates[index]+']',
  })));
  const first=await writer(0);
  await vi.waitFor(async()=>expect(await readWriters()).toHaveLength(1),{timeout:8000});
  const second=await writer(1);
  const third=await writer(2);
  expect(second.startWarning).toContain('共享工作区');
  expect(third.startWarning).toContain('共享工作区');
  for(const run of [second,third])await vi.waitFor(async()=>expect(await api('runs/'+run.id)).toMatchObject({
    status:'running',waitingSharedWorkspace:true,active:[],
  }),{timeout:8000});
  const reader=await launch(linear('Reader',agent('read','codex',{permission:'read-only',workspace:'shared'})));
  await runStatus(reader.id,'done');
  expect(await readWriters()).toHaveLength(1);
  await writeFile(gates[0],'release');
  await vi.waitFor(async()=>expect(await readWriters()).toHaveLength(2),{timeout:8000});
  expect(await api('runs/'+third.id)).toMatchObject({waitingSharedWorkspace:true,active:[]});
  await writeFile(gates[1],'release');
  await vi.waitFor(async()=>expect(await readWriters()).toHaveLength(3),{timeout:8000});
  await writeFile(gates[2],'release');
  for(const run of [first,second,third])await runStatus(run.id,'done');
  const actions=(await readFile(probe,'utf8')).trim().split('\n').map(line=>JSON.parse(line).action);
  expect(actions).toEqual(['start','exit','start','exit','start','exit']);
},30000);

test.each(['finished','crashed'])('requires another workflow to confirm descendants from a %s shared writer',async exit=>{
  const gate=exit==='crashed'?' [after-tools='+join(fixtureRoot,'hold-descendant-writer')+']':'';
  const writer=await launch(linear('共享后代指令',agent('writer','codex',{
    workspace:'shared',permission:'workspace-write',prompt:'[nested-instructions]'+gate,
  })));
  if(exit==='crashed'){
    await vi.waitFor(async()=>{
      await access(join(directory,'docs','AGENTS.override.md'));
      expect(app.store.db.prepare('SELECT count(*) n FROM project_config_write_windows').get()?.n).toBe(1);
    },{timeout:6500});
    const database=app.store.databasePaths()[0];
    await app.close({crash:true});
    replaceApp(await startServer({workspace:directory,database,port:0}));
  }else await runStatus(writer.id,'done');
  const saved=await api('workflows','POST',{graph:linear('下一个工作流',agent('reader','codex',{permission:'read-only'}))},201);
  const path='workflows/'+saved.id;
  const {projectConfig}=await api(path+'/preflight','POST');
  expect(projectConfig.changes).toContainEqual(expect.objectContaining({path:'docs/AGENTS.override.md',runId:writer.id}));
  await api(path+'/runs','POST',undefined,409);
  const accepted=await api(path+'/runs','POST',{projectConfigRevision:projectConfig.revision},201);
  expect((await runStatus(accepted.id,'done')).projectConfigWarning).toBeUndefined();
},16000);

test('flags a tracked instruction deleted by a writable worktree dispatch',async()=>{
  await initArtifactRepo();
  await mkdir(join(directory,'docs'));
  await writeFile(join(directory,'docs','AGENTS.override.md'),'trusted baseline');
  git(directory,['add','.']);
  git(directory,['commit','-qm','baseline']);
  const run=await launch(linear('工作树后代指令',
    agent('writer','codex',{workspace:'worktree',permission:'workspace-write',prompt:'[remove-nested-instructions] [remind]'})));
  expect((await runStatus(run.id,'done')).projectConfigWarning).toContain('docs/AGENTS.override.md');
},16000);

test('requires explicit confirmation before carrying a legacy workspace snapshot into a new run',async()=>{
  const workflow=await api('workflows','POST',{graph:linear('旧工作区确认',agent('reader','codex',{permission:'read-only'}))},201);
  const path='workflows/'+workflow.id;
  app.store.db.prepare("INSERT OR REPLACE INTO workspace_settings VALUES('trustedProjectConfig','[]')").run();
  const {projectConfig}=await api(path+'/preflight','POST');
  expect(projectConfig).toMatchObject({requiresDecision:true,incomplete:false,issue:expect.stringContaining('旧项目配置')});
  await api(path+'/runs','POST',undefined,409);
  const run=await api(path+'/runs','POST',{projectConfigMode:'trust',projectConfigRevision:projectConfig.revision},201);
  expect((await runStatus(run.id,'done')).projectConfigWarning).toBeUndefined();
  expect((await api(path+'/preflight','POST')).projectConfig.requiresDecision).toBe(false);
},15000);
