import { hasBwrapIsolation, hasLinuxProbeShim, hasClaudeSandbox, isWindows } from './platform-skips.js';
import { git, head } from './git-fixture.js';
import { runInNewContext } from 'node:vm';
import * as core from '@knotu/core';
import { writeFile, readFile, rm, stat, mkdir, access, symlink } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { commit, prepare } from '@knotu/core';
import type { Cli } from '@knotu/core';
import { startServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { probeBwrap } from '../src/member-isolation.js';
import { app, directory, fixtureRoot, api, browserAuth, start, end, link, agent, graph, linear, channel, launch, runStatus, initArtifactRepo, replaceApp, tool } from './server-fixture.js';

const artifactField={name:'artifact',type:'artifact'} as const;
const reviewer=agent('judge','claude',{permission:'read-only',prompt:'[node=judge] [approve-artifact]',
  fields:[{name:'approved',type:'boolean'}],inputs:[{...artifactField,source:'join.artifact',first:true,rework:true}]});
function artifactGraph(conflicting=false){
  const writer=(id:string,cli:Cli,file:string)=>agent(id,cli,{workspace:'worktree',prompt:'[node='+id+'] [write='+file+':'+id+']',fields:[artifactField]});
  const a=writer('a','codex',conflicting?'common.txt':'a.txt'), b=writer('b','antigravity',conflicting?'common.txt':'b.txt');
  return graph('Artifact pipeline',[start,a,b,{id:'join',name:'join',type:'join',mergeArtifacts:true},{...reviewer},
    {...end,type:'end',deliver:'join.artifact'}],
    [link('start','a'),link('start','b'),link('a','join'),link('b','join'),link('join','judge'),link('judge','end')]);
}
test('snapshots parallel writes, reviews exact merge, and publishes without touching the project branch',async()=>{
  const base=await initArtifactRepo();
  const run=await launch(artifactGraph());
  const finished=await runStatus(run.id,'done');
  expect(head(directory)).toBe(base);
  const result=await api('runs/'+run.id+'/result');
  expect(result.sha).toBe(finished.release.sha);
  expect(result.diff).toContain('+a');
  expect(result.diff).toContain('+b');
  expect(git(directory,['rev-parse',result.branch]).trim()).toBe(result.sha);
  const artifacts=app.store.db.prepare('SELECT node,sha,tree FROM artifacts WHERE run_id=? ORDER BY node').all(run.id);
  expect(artifacts.map(item=>item.node)).toEqual(['a','b','join']);
  for(const item of artifacts)expect(git(directory,['rev-parse',String(item.sha)+'^{tree}']).trim()).toBe(item.tree);
  const registered=()=>app.store.db.prepare('SELECT path FROM worktrees WHERE run_id=?').all(run.id);
  await vi.waitFor(()=>expect(registered()).toHaveLength(2));
  app.store.db.prepare('UPDATE dispatches SET ended_at=? WHERE run_id=?')
    .run(new Date(Date.now()-8*86400000).toISOString(),run.id);
  app.store.db.prepare('UPDATE runs SET finished_at=? WHERE id=?').run(new Date(Date.now()-8*86400000).toISOString(),run.id);
  await app.engine.worktrees.cleanup();
  expect(registered()).toEqual([]);
  await writeFile(join(directory,'untracked.txt'),'dirty');
  await api('runs/'+run.id+'/merge-result','POST',{mode:'ff'},409);
  await rm(join(directory,'untracked.txt'));
  expect((await api('runs/'+run.id+'/merge-result','POST',{mode:'ff'})).sha).toBe(result.sha);
},15000);

test('pauses on a join conflict and lets a selected Agent resolve in the original merge worktree',async()=>{
  const base=await initArtifactRepo();
  const design=artifactGraph(true);
  const resolver=design.nodes.find(node=>node.id==='a');
  if(resolver?.type==='agent')resolver.prompt+=' [free-retry-once='+join(fixtureRoot,'conflict-retry')+']';
  const run=await launch(design);
  const paused=await runStatus(run.id,'paused');
  expect(paused.conflict.files).toEqual(['common.txt']);
  expect(head(directory)).toBe(base);
  await api('runs/'+run.id+'/continue','POST',{},409);
  await api('runs/'+run.id+'/resolve-conflict','POST',{node:'a'});
  await vi.waitFor(async()=>{
    const item=await api('runs/'+run.id);
    expect(item.conflict.agent).toBeNull();
    expect(item.conflict.files).toEqual([]);
  },{timeout:8000});
  await api('runs/'+run.id+'/continue','POST',{});
  const result=await runStatus(run.id,'done');
  expect(git(directory,['show',result.release.sha+':common.txt'])).toBe('resolved\n');
  expect(result.records.some((record:{title:string})=>record.title==='限流退避')).toBe(true);
  await writeFile(join(directory,'common.txt'),'other\n');
  git(directory,['add','common.txt']);
  git(directory,['-c','user.name=Test','-c','user.email=test@localhost','commit','-m','different']);
  const diverged=head(directory);
  await api('runs/'+run.id+'/merge-result','POST',{mode:'merge'},409);
  expect(head(directory)).toBe(diverged);
  expect(git(directory,['status','--porcelain'])).toBe('');
},15000);

test('snapshots autocrlf checkouts and publishes the exact reviewed Git SHA',async()=>{
  const base=await initArtifactRepo(true);
  const design=artifactGraph();
  const writer=design.nodes.find(node=>node.id==='a')!;
  if(writer.type!=='agent')throw Error('Fixture is incomplete.');
  writer.prompt+=' [check-base=common.txt:base]';
  const run=await launch(design);
  const finished=await runStatus(run.id,'done');
  const dispatch=app.store.dispatches(run.id).find(item=>item.node_key==='a')!;
  const checkout=app.engine.sessions.get(dispatch.session_id!).cwd!;
  expect(await readFile(join(checkout,'common.txt'),'utf8')).toBe('base\r\n');
  expect(git(directory,['show',finished.release.sha+':a.txt'])).toBe('a\n');
  expect(head(directory)).toBe(base);
  expect(app.store.db.prepare('SELECT sha,approved FROM artifact_reviews WHERE run_id=?').all(run.id))
    .toEqual([{sha:finished.release.sha,approved:1}]);
  expect(git(directory,['rev-parse',finished.release.branch]).trim()).toBe(finished.release.sha);
},18000);

test('blocks a changed artifact selected after review and starts the writer at the reviewed commit',async()=>{
  const base=await initArtifactRepo();
  const design=artifactGraph();
  const changed=agent('change','codex',{workspace:'worktree',prompt:'[node=change] [write=after.txt:after]',fields:[artifactField],
    inputs:[{...artifactField,source:'join.artifact',first:true,rework:true}]});
  design.nodes.push(changed);
  Object.assign(design.nodes.find(node=>node.id==='end')!,{deliver:'auto'});
  design.edges=design.edges.filter(edge=>edge.to!=='end').concat(link('judge','change'),link('change','end'));
  const run=await launch(design);
  const paused=await runStatus(run.id,'paused',isWindows?40000:undefined);
  expect(paused.reason).toContain('拒绝发布');
  expect(head(directory)).toBe(base);
  const refs=app.store.db.prepare("SELECT node,sha,parent FROM artifacts WHERE run_id=? AND node IN ('join','change')").all(run.id);
  expect(refs.find(item=>item.node==='change')?.parent).toBe(refs.find(item=>item.node==='join')?.sha);
  expect(paused.release).toBeUndefined();
},isWindows?50000:15000);

test('snapshots a non-Git file by content and rejects worktree mode without Git',async()=>{
  const bad=await api('workflows','POST',{graph:linear('not git',agent('a','codex',{workspace:'worktree'}))},201);
  await api('workflows/'+bad.id+'/runs','POST',{},422);
  const run=await launch(linear('File',agent('a','codex',{fields:[artifactField],prompt:'[node=a] [write=note.txt:file] [file-artifact]'})));
  const finished=await runStatus(run.id,'done');
  const ref=JSON.parse(finished.outputs[0]);
  expect(ref).toMatchObject({kind:'file',path:'note.txt',bytes:5});
  await writeFile(join(directory,'note.txt'),'modified');
  expect(await readFile(join(app.engine.artifacts.blobsRoot,ref.sha),'utf8')).toBe('file\n');
},15000);

test.each(['codex','claude'] as const)('keeps the persistent %s checkout path and session ID while switching baselines',async cli=>{
  await initArtifactRepo();
  const wf=await api('workflows','POST',{graph:linear('Persistent worktree',agent('a',cli,{
    workspace:'worktree',sessionPolicy:'persistent',fields:[{name:'result',type:'string'}],prompt:'[node=a] [write=a.txt:content]',
  }))},201);
  const first=await api('workflows/'+wf.id+'/runs','POST',{},201);
  await runStatus(first.id,'done');
  const initial=app.engine.sessions.get(app.store.dispatches(first.id)[0].session_id!);
  expect(initial.cwd).toBeTruthy();
  await writeFile(join(initial.cwd!,'dirty.txt'),'pending');
  await api('workflows/'+wf.id+'/runs','POST',{},409);
  await rm(join(initial.cwd!,'dirty.txt'));
  await writeFile(join(directory,'next.txt'),'next base');
  git(directory,['add','next.txt']);
  git(directory,['-c','user.name=Test','-c','user.email=test@localhost','commit','-m','next']);
  const base=head(directory);
  const second=await api('workflows/'+wf.id+'/runs','POST',{},201);
  await runStatus(second.id,'done');
  const latest=app.engine.sessions.get(initial.id);
  expect(latest).toMatchObject({cwd:initial.cwd,cli_session_id:initial.cli_session_id,run_id:second.id});
  expect(await readFile(join(latest.cwd!,'next.txt'),'utf8')).toBe('next base');
  expect(git(latest.cwd!,['rev-parse','HEAD^']).trim()).toBe(base);
  expect(app.engine.sessions.terminal(latest)).toContain(initial.cwd);
},15000);

test('recovery removes only recorded orphan worktrees',async()=>{
  const base=await initArtifactRepo();
  const wf=await api('workflows','POST',{graph:linear('Orphan fixture',agent('a','codex'))},201);
  const root=app.engine.worktrees.root;
  const user=join(root,'user-owned');
  git(directory,['worktree','add','--detach',user,base]);
  const orphan=await app.engine.worktrees.use({id:randomUUID(),workflow_id:wf.id} as ReturnType<Store['run']>,agent('a','codex'),base);
  expect((await stat(orphan)).isDirectory()).toBe(true);
  await app.close();
  replaceApp(await startServer({workspace:directory,port:0,database:join(directory,'knotu.sqlite')}));
  await expect(stat(orphan)).rejects.toMatchObject({code:'ENOENT'});
  expect(head(user)).toBe(base);
},15000);

test('disables fsmonitor and rejects nested repository links during artifact capture',async()=>{
  const base=await initArtifactRepo();
  const run=await launch(linear('Git policy',agent('a','codex')));
  await runStatus(run.id,'done');
  const row=app.store.run(run.id);
  const node=agent('a','codex',{workspace:'worktree',fields:[artifactField]});
  const checkout=await app.engine.worktrees.use(row,node,base);
  const nested=join(directory,'nested-fixture');
  const {mkdir,rename}=await import('node:fs/promises');
  await mkdir(nested);
  git(nested,['init']);
  git(nested,['-c','user.name=Test','-c','user.email=test@localhost','commit','--allow-empty','-m','fixture']);
  git(nested,['config','core.fsmonitor','/nonexistent-knotu-test-monitor']);
  expect(git(nested,['config','--get','core.fsmonitor']).trim()).toBe('false');
  await rename(nested,join(checkout,'nested'));
  const dispatch=app.store.dispatches(run.id)[0];
  await expect(app.engine.artifacts.capture(row,dispatch,node,checkout,{artifact:null},base)).rejects.toThrow(/拒绝快照/);
  expect(head(checkout)).toBe(base);
  expect(app.store.db.prepare('SELECT id FROM artifacts WHERE run_id=?').all(run.id)).toEqual([]);
  // Git for Windows marks the file hidden. Open the existing file without O_CREAT.
  await writeFile(join(checkout,'.git'),'gitdir: invalid\n',{flag:'r+'});
  expect(()=>head(checkout)).toThrow(/Git 登记文件已变化/);
},15000);

test('maps the CLI cwd into the project subdirectory of an isolated worktree',async()=>{
  await initArtifactRepo();
  const project=join(directory,'packages','app');
  const {mkdir}=await import('node:fs/promises');
  await mkdir(project,{recursive:true});
  await writeFile(join(project,'readme.txt'),'base');
  git(directory,['add','.']);
  git(directory,['-c','user.name=Test','-c','user.email=test@localhost','commit','-m','subdirectory']);
  await app.close();
  replaceApp(await startServer({workspace:project,port:0,database:join(directory,'knotu.sqlite')}));
  const design=linear('Child project',agent('a','codex',{workspace:'worktree',
    fields:[artifactField,{name:'result',type:'string'}],prompt:'[node=a] [write=child.txt:in-subdirectory]'}));
  Object.assign(design.nodes.at(-1)!,{deliver:'a.result'});
  const run=await launch(design);
  await runStatus(run.id,'done');
  const published=String(app.store.db.prepare('SELECT sha FROM artifacts WHERE run_id=?').get(run.id)?.sha);
  expect(git(directory,['show',published+':packages/app/child.txt'])).toBe('in-subdirectory\n');
  expect(app.engine.sessions.get(app.store.dispatches(run.id)[0].session_id!).cwd).toContain(join('packages','app'));
},15000);

test('rejects a competing persistent-worktree run before dispatch and while paused',async()=>{
  await initArtifactRepo();
  const flow=await api('workflows','POST',{graph:linear('Lease',agent('a','codex',{
    workspace:'worktree',sessionPolicy:'persistent',prompt:'[node=a] [delay=1600]',
  }))},201);
  const first=await api('workflows/'+flow.id+'/runs','POST',{},201);
  expect((await api('workflows/'+flow.id+'/runs','POST',{},409)).error).toContain('正在使用');
  await api('runs/'+first.id+'/pause','POST',{});
  expect((await api('workflows/'+flow.id+'/runs','POST',{},409)).error).toContain(first.id);
},15000);

test('isolated runs use internal refs and history collection preserves published and unrelated branches by default',async()=>{
  const base=await initArtifactRepo();
  git(directory,['branch','personal',base]);
  const run=await launch(artifactGraph());
  const finished=await runStatus(run.id,'done');
  expect(git(directory,['for-each-ref','--format=%(refname)','refs/heads/knotu/']).trim())
    .toBe('refs/heads/'+finished.release.branch);
  expect(git(directory,['for-each-ref','--format=%(refname)','refs/knotu/runs/'+run.id+'/']).trim().split('\n')).toHaveLength(4);
  expect((await api('workflows/'+run.workflowId+'/collect-history','POST',{includeResults:false})).removed).toHaveLength(7);
  expect(git(directory,['rev-parse',finished.release.branch]).trim()).toBe(finished.release.sha);
  expect(git(directory,['rev-parse','personal']).trim()).toBe(base);
  expect((await api('workflows/'+run.workflowId+'/collect-history','POST',{includeResults:true})).removed)
    .toEqual(['refs/heads/'+finished.release.branch]);
  expect((await api('runs/'+run.id)).release).toBeUndefined();
},15000);

test('a deliberate merge commit records the configured author',async()=>{
  await initArtifactRepo();
  const run=await launch(artifactGraph());
  await runStatus(run.id,'done');
  git(directory,['config','user.name','Project Author']);
  git(directory,['config','user.email','project-author@example.invalid']);
  const result=await api('runs/'+run.id+'/merge-result','POST',{mode:'merge'});
  expect(git(directory,['show','-s','--format=%an <%ae>',result.sha]).trim()).toBe('Project Author <project-author@example.invalid>');
},15000);

test('does not reset an existing internal checkout ref',async()=>{
  const base=await initArtifactRepo();
  const run=await launch(linear('Collision',agent('a','codex')));
  await runStatus(run.id,'done');
  const ref='refs/knotu/runs/'+run.id+'/a';
  git(directory,['update-ref',ref,base]);
  await expect(app.engine.worktrees.use(app.store.run(run.id),agent('a','codex'),base)).rejects.toThrow(/无法新建隔离引用/);
  expect(git(directory,['rev-parse',ref]).trim()).toBe(base);
},15000);

test('defaults writable delegated, discussion and parallel agents to isolation only in Git',()=>{
  const flow=graph('Workspace policy',[start,end,agent('a','codex'),agent('b','codex',{permission:'read-only'}),
    agent('c','claude',{workspace:'shared'}),agent('d','codex'),agent('e','codex'),agent('f','codex'),
    {id:'talk',type:'discussion',name:'talk',topic:'test',participants:['e','f'],maxRounds:2,endWhen:'maxRounds'}],
  [link('start','a'),link('start','b'),link('a','end'),link('b','end')]);
  flow.channels=[channel('a','c'),channel('a','d')];
  const modes=(git:boolean)=>Object.fromEntries(core.worktreeDefaults(flow,git).nodes.filter(node=>node.type==='agent').map(node=>[node.id,node.workspace??'shared']));
  expect(modes(true)).toEqual({a:'worktree',b:'shared',c:'shared',d:'worktree',e:'worktree',f:'worktree'});
  expect(modes(false)).toEqual({a:'shared',b:'shared',c:'shared',d:'shared',e:'shared',f:'shared'});
});

test('does not isolate an exclusive review and rework loop by default',()=>{
  const writer=agent('write','codex');
  const judge=agent('review','claude',{permission:'read-only',fields:[{name:'approved',type:'boolean'}]});
  const loop={id:'retry',name:'retry',type:'loop'} as const;
  const design=graph('Sequential review',[start,writer,judge,loop,end],[
    link('start','write'),link('write','review'),
    link('review','end',{field:'approved',op:'equals',value:'true'}),
    link('review','retry',{field:'approved',op:'equals',value:'false'}),link('retry','write'),
  ]);
  expect(core.worktreeDefaults(design,true).nodes.find(node=>node.id==='write')).toMatchObject(writer);
  expect(core.worktreeDefaults(design,true).nodes.find(node=>node.id==='write')).not.toHaveProperty('workspace');
  expect(core.worktreeDefaults(design,true,true).nodes.find(node=>node.id==='write')).toMatchObject({workspace:'worktree'});
  judge.fields=[{name:'score',type:'number'}];
  design.edges=design.edges.filter(edge=>edge.from!=='review').concat(
    link('review','end',{op:'gte',value:'80'}),link('review','retry',{op:'lt',value:'80'}),
  );
  expect(core.worktreeDefaults(design,true).nodes.find(node=>node.id==='write')).not.toHaveProperty('workspace');
});

test('ships code templates with a path from isolated edits through review to the result',async()=>{
  const design=await readFile(new URL('../../../apps/web/cli-design.js',import.meta.url),'utf8');
  let index=0;
  const catalog=await readFile(new URL('../../../apps/web/cli-catalog.js',import.meta.url),'utf8');
  const factory=runInNewContext(catalog+'\n'+design+';createCodeReviewDesign',{
    KnotuCore:core,webState:{status:null},
    key:()=> 'node'+(++index),goalInput:core.goalInput,arrange:()=>{},
    edge:(from:string,to:string,op:NonNullable<Parameters<typeof link>[2]>['op']='always',value?:string)=>link(from,to,{op,value}),
    control:(type:string,id:string)=>({id,type,name:id}),
    def:(name:string,type:string,note:string)=>({name,type,note}),
    input:(name:string,type:string,source:string)=>({name,type,source,first:true,rework:true}),
  }) as (parallel:boolean)=>Parameters<typeof core.validateGraph>[0];
  for(const parallel of [false,true]){
    const template=factory(parallel);
    expect(core.validateGraph(template)).toEqual([]);
    const join=template.nodes.find(node=>node.type==='join');
    if(parallel)expect(join).toMatchObject({mergeArtifacts:true});
    const reviewer=template.nodes.find(node=>node.type==='agent'&&node.permission==='read-only');
    expect(reviewer).toMatchObject({inputs:expect.arrayContaining([expect.objectContaining({type:'artifact'})])});
  }
});

test('preflights undeclared worktree output and an inferred Git artifact without review',async()=>{
  await initArtifactRepo();
  const missing=linear('Missing artifact',agent('write','codex',{workspace:'worktree'}));
  const flow=await api('workflows','POST',{graph:missing},201);
  const checked=await api('workflows/'+flow.id+'/preflight','POST');
  expect(checked.issues).toContainEqual(expect.objectContaining({id:'write.artifact-unused',status:'warn'}));

  const unaudited=linear('Missing review',agent('write','codex',{workspace:'worktree',fields:[artifactField]}));
  const target=unaudited.nodes.at(-1)!;
  if(target.type==='end')target.deliver='write.artifact';
  const other=await api('workflows','POST',{graph:unaudited},201);
  const result=await api('workflows/'+other.id+'/preflight','POST');
  expect(result.issues).toContainEqual(expect.objectContaining({id:'end.artifact-review',status:'fail'}));
  expect(result.issues.filter((issue:{nodeId:string;status:string})=>issue.nodeId==='end'&&issue.status==='fail')).toHaveLength(1);
  await api('workflows/'+other.id+'/runs','POST',undefined,422);
},15000);

test('runs a writable parallel node with omitted workspace in an isolated directory',async()=>{
  await initArtifactRepo();
  const design=artifactGraph();
  for(const node of design.nodes)if(node.type==='agent'&&node.permission!=='read-only')delete node.workspace;
  const run=await launch(design);
  await runStatus(run.id,'done');
  for(const row of app.store.dispatches(run.id)){
    const cwd=app.engine.sessions.get(row.session_id!).cwd;
    if(row.node_key==='judge')expect(cwd?.startsWith(app.engine.worktrees.root)).toBe(true);
    else {
      expect(cwd?.startsWith(app.engine.worktrees.root)).toBe(true);
      expect(await stat(cwd!).then(info=>info.isDirectory())).toBe(true);
      expect(app.engine.sessions.canTakeOver(app.engine.sessions.get(row.session_id!))).toBe(true);
    }
  }
  const session=app.store.dispatches(run.id).find(row=>row.node_key==='a')!.session_id!;
  const takeover=await api('sessions/'+session+'/takeover','POST',{prompt:'Explain the implementation.'},202);
  await vi.waitFor(()=>expect(app.store.dispatch(takeover.id)?.status).toBe('done'),{timeout:8000});
},18000);


test.skipIf(!hasClaudeSandbox)('Claude denies private sibling worktrees while keeping its own cwd readable',async()=>{
  await initArtifactRepo();
  const state=process.env.KNOTU_STATE_DIR!;
  await mkdir(join(state,'other.sqlite.work'));
  const run=await launch(linear('Claude worktree deny rules',agent('write','claude',{
    workspace:'worktree',permission:'workspace-write',prompt:'[node=write] [sandbox-deny] [isolated-deny] [sandbox-state='+state+'] [write=probe.txt:fixture]',
  })));
  await runStatus(run.id,'done');
  const session=app.engine.sessions.get(app.store.dispatches(run.id)[0].session_id!);
  expect(await readFile(join(session.cwd!,'probe.txt'),'utf8')).toBe('fixture\n');
},20000);


test('reports retained worktree usage and requires confirmation before early reclaim',async()=>{
  await initArtifactRepo();
  const run=await launch(linear('Retained workspace',agent('write','codex',{
    workspace:'worktree',prompt:'[node=write] [write=probe.txt:disk-usage]',
  })));
  await runStatus(run.id,'done');
  const session=app.engine.sessions.get(app.store.dispatches(run.id)[0].session_id!);
  const report=await api('environment/worktrees');
  expect(report).toMatchObject({retentionDays:7,count:1,bytes:expect.any(Number),
    trees:[{path:session.cwd,retained:true,reclaimable:true}]});
  expect(report.bytes).toBeGreaterThan(0);
  await api('environment/worktrees','POST',{path:session.cwd,confirmed:false},400);
  await api('environment/worktrees','POST',{path:directory,confirmed:true},409);
  expect(app.engine.sessions.canTakeOver(session)).toBe(true);
  await api('environment/worktrees','POST',{path:session.cwd,confirmed:true});
  expect(app.engine.sessions.canTakeOver(session)).toBe(false);
  expect((await api('environment/worktrees')).count).toBe(0);
},20000);

test('honors zero retention on startup recovery',async()=>{
  await initArtifactRepo();
  const run=await launch(linear('Disable retention',agent('write','codex',{workspace:'worktree'})));
  await runStatus(run.id,'done');
  expect((await api('environment/worktrees')).count).toBe(1);
  await app.close();
  replaceApp(await startServer({workspace:directory,database:join(directory,'knotu.sqlite'),port:0,worktreeRetentionDays:0}));
  expect(await api('environment/worktrees')).toMatchObject({retentionDays:0,count:0,bytes:0,trees:[]});
},20000);


test.skipIf(!hasLinuxProbeShim)('schedules an independent Run while a Git join is blocked',async()=>{
  await initArtifactRepo();
  const gitPath=execFileSync('which',['git'],{encoding:'utf8'}).trim();
  const ready=join(directory,'merge-ready'), release=join(directory,'merge-release');
  await writeFile(join(directory,'git'),`#!/bin/sh
case " $* " in
  *" merge --no-edit "*)
    touch "$FIXTURE_MERGE_READY"
    while test ! -f "$FIXTURE_MERGE_RELEASE"; do sleep 0.02; done
    ;;
esac
exec "$FIXTURE_REAL_GIT" "$@"
`,{mode:0o700});
  vi.stubEnv('FIXTURE_MERGE_READY',ready);
  vi.stubEnv('FIXTURE_MERGE_RELEASE',release);
  vi.stubEnv('FIXTURE_REAL_GIT',gitPath);
  vi.stubEnv('PATH',directory+delimiter+process.env.PATH);
  const waiting=await launch(artifactGraph());
  try{
    await vi.waitFor(()=>access(ready),{timeout:10000});
    const quick=await launch(linear('Independent Run',agent('read','codex',{permission:'read-only'})));
    await runStatus(quick.id,'done',8000);
    expect((await api('runs/'+waiting.id)).status).toBe('running');
  }finally{await writeFile(release,'release');}
  expect((await runStatus(waiting.id,'done',20000)).release.sha).toBeTruthy();
},30000);

test('materializes a file read-only, serves authenticated content and collects only unreferenced blobs',async()=>{
  await initArtifactRepo();
  const sender=agent('file','codex',{workspace:'worktree',fields:[artifactField],
    prompt:'[node=file] [write=note.txt:<script>fixture</script>] [file-artifact]'});
  const reader=agent('read','antigravity',{permission:'read-only',workspace:'worktree',prompt:'[node=read] [read-file-input]',
    inputs:[{...artifactField,name:'report',source:'file.artifact',first:true,rework:true}]});
  const first=await launch(linear('文件上下游',sender,reader));
  const second=await launch(linear('相同内容',sender));
  const [final,other]=await Promise.all([runStatus(first.id,'done'),runStatus(second.id,'done')]);
  const [ref]=final.files,[shared]=other.files;
  expect(ref.sha).toBe(shared.sha);
  const content=app.url+'api/runs/'+first.id+'/artifacts/'+ref.id+'/content';
  const auth={Origin:new URL(app.url).origin,...await browserAuth()};
  expect((await fetch(content,{headers:{Origin:auth.Origin}})).status).toBe(401);
  const preview=await fetch(content,{headers:auth});
  expect(preview.headers.get('content-type')).toBe('text/plain; charset=utf-8');
  expect(preview.headers.get('x-content-type-options')).toBe('nosniff');
  expect(await preview.text()).toBe('<script>fixture</script>\n');
  const attachment=await fetch(content+'?download=1',{headers:auth});
  expect(attachment.headers.get('content-disposition')).toMatch(/^attachment;.*note.txt$/);
  expect(attachment.headers.get('content-type')).toBe('application/octet-stream');
  expect(await attachment.text()).toBe('<script>fixture</script>\n');
  expect((await fetch(content.replace(ref.id,shared.id),{headers:auth})).status).toBe(404);
  const blob=join(app.engine.artifacts.blobsRoot,ref.sha);
  app.store.db.prepare("UPDATE runs SET started_at='2000-01-01',finished_at='2000-01-01' WHERE id=?").run(first.id);
  app.store.db.prepare("UPDATE dispatches SET started_at='2000-01-01',ended_at='2000-01-01' WHERE run_id=?").run(first.id);
  app.store.db.prepare("UPDATE orchestration_log SET ts='2000-01-01' WHERE run_id=?").run(first.id);
  app.store.db.prepare("UPDATE artifacts SET created_at='2000-01-01' WHERE run_id=?").run(first.id);
  expect((await api('workflows/'+first.workflowId+'/collect-history','POST',{includeResults:false})).removedBlobs).toEqual([]);
  expect((await fetch(content,{headers:auth})).status).toBe(404);
  await access(blob);
  await api('workflows/'+second.workflowId,'DELETE');
  await expect(access(blob)).rejects.toMatchObject({code:'ENOENT'});
  expect(git(directory,['for-each-ref','refs/knotu/runs/'+second.id]).trim()).toBe('');
},24000);

test.skipIf(!hasBwrapIsolation).each(['codex','antigravity','claude'] as const)('isolates %s static turns from sibling state and mounts the repository read-only',async cli=>{
  await initArtifactRepo();
  const state=process.env.KNOTU_STATE_DIR!;
  const sibling=join(state,'other.sqlite.secrets');
  await mkdir(sibling,{recursive:true});
  await writeFile(join(sibling,'fixture.txt'),'synthetic fixture');
  await writeFile(join(state,'other.sqlite'),'synthetic fixture');
  await mkdir(app.engine.artifacts.blobsRoot,{recursive:true});
  await writeFile(join(app.engine.artifacts.blobsRoot,'fixture.txt'),'synthetic fixture');
  const first=await launch(linear('隔离参考',agent('fixture','codex',{workspace:'worktree',prompt:'[node=fixture] [write=private.txt:fixture]'})));
  await runStatus(first.id,'done');
  const siblingCheckout=app.engine.sessions.get(app.store.dispatches(first.id)[0].session_id!).cwd!;
  const paths=[join(state,'other.sqlite'),join(sibling,'fixture.txt'),join(app.engine.artifacts.blobsRoot,'fixture.txt'),
    join(siblingCheckout,'private.txt')];
  const config=Buffer.from(JSON.stringify({paths,repository:directory})).toString('base64url');
  const run=await launch(linear('静态节点隔离',agent('inspect',cli,{workspace:'worktree',
    prompt:'[node=inspect] [fixture-isolation='+config+'] [write=allowed.txt:fixture]'})));
  await runStatus(run.id,'done');
  const cwd=app.engine.sessions.get(app.store.dispatches(run.id)[0].session_id!).cwd!;
  expect(await readFile(join(cwd,'allowed.txt'),'utf8')).toBe('fixture\n');
  expect(await readFile(join(directory,'common.txt'),'utf8')).toBe('base\n');
},20000);

test.each(['codex','claude','antigravity'] as const)('isolates candidate project settings for %s audit',async cli=>{
  await initArtifactRepo();
  const design=artifactGraph();
  const writer=design.nodes.find(node=>node.id==='a');
  const reviewer=design.nodes.find(node=>node.id==='judge');
  if(writer?.type!=='agent'||reviewer?.type!=='agent')throw Error('Fixture is incomplete.');
  writer.prompt+=' [review-config-files]';
  reviewer.cli=cli;
  reviewer.prompt+=' [assert-review-policy]';
  const run=await launch(design);
  const finished=await runStatus(run.id,'done');
  expect(finished.release?.sha).toMatch(/^[a-f0-9]{40}$/);
  expect(app.store.db.prepare('SELECT node,approved,sha FROM artifact_reviews WHERE run_id=?').all(run.id))
    .toEqual([{node:'judge',approved:1,sha:finished.release.sha}]);
},16000);

test('offline GC honors the persisted retention window over a shorter CLI override',async()=>{
  await app.close();
  replaceApp(await startServer({workspace:directory,port:0,worktreeRetentionDays:30}));
  const run=await launch(linear('离线保留',agent('file','codex',{fields:[artifactField],prompt:'[write=note.txt:retained] [file-artifact]'})));
  const done=await runStatus(run.id,'done');
  expect(done.files).toHaveLength(1);
  const when=new Date(Date.now()-8*86400000).toISOString();
  app.store.db.prepare('UPDATE runs SET started_at=?,finished_at=? WHERE id=?').run(when,when,run.id);
  app.store.db.prepare('UPDATE dispatches SET started_at=?,ended_at=? WHERE run_id=?').run(when,when,run.id);
  app.store.db.prepare('UPDATE orchestration_log SET ts=? WHERE run_id=?').run(when,run.id);
  app.store.db.prepare('UPDATE artifacts SET created_at=? WHERE run_id=?').run(when,run.id);
  const blob=join(app.engine.artifacts.blobsRoot,done.files[0].sha);
  await app.close();
  const cli=fileURLToPath(new URL('../bin/knotu.mjs',import.meta.url));
  const collect=(options:string[])=>JSON.parse(execFileSync(process.execPath,[cli,'gc','--workspace',directory,...options],{encoding:'utf8',stdio:['ignore','pipe','pipe']}));
  expect(collect([]).removedBlobs).toEqual([]);
  expect(collect(['--worktree-retention-days','7']).removedBlobs).toEqual([]);
  await access(blob);
  replaceApp(await startServer({workspace:directory,port:0}));
  expect(app.engine.worktrees.retentionDays).toBe(30);
},12000);

test.skipIf(!hasLinuxProbeShim)('runs the static Git workflow and reports degraded isolation without Bubblewrap',async()=>{
  await initArtifactRepo();
  for(const binary of ['git','sh','node']){
    const native=execFileSync('/bin/sh',['-c','command -v '+binary],{encoding:'utf8'}).trim();
    await symlink(native,join(fixtureRoot,binary));
  }
  vi.stubEnv('PATH',fixtureRoot);
  const design=artifactGraph();
  const saved=await api('workflows','POST',{graph:design},201);
  const flight=await api('workflows/'+saved.id+'/preflight','POST');
  expect(flight.blocked).toBe(false);
  expect(flight.issues).toContainEqual(expect.objectContaining({status:'warn',summary:expect.stringContaining('外层隔离不可用')}));
  const run=await api('workflows/'+saved.id+'/runs','POST',undefined,201);
  const finished=await runStatus(run.id,'done');
  expect(finished.release?.sha).toBeTruthy();
  expect(finished.nodeProgress.some((node:{isolationWarning?:string})=>node.isolationWarning?.includes('Bubblewrap'))).toBe(true);
},18000);

test('delivers an explicitly selected ordinary file without Git or a reviewer',async()=>{
  const graph=linear('文件交付',agent('writer','codex',{workspace:'shared',
    fields:[{...artifactField,artifactKind:'file'}],prompt:'[write=note.txt:report] [file-artifact]'}));
  Object.assign(graph.nodes.at(-1)!,{deliver:'writer.artifact'});
  const saved=await api('workflows','POST',{graph},201);
  const flight=await api('workflows/'+saved.id+'/preflight','POST');
  expect(flight.blocked).toBe(false);
  const run=await api('workflows/'+saved.id+'/runs?preflight='+flight.versionId,'POST',undefined,201);
  const done=await runStatus(run.id,'done');
  expect(JSON.parse(done.outputs[0])).toMatchObject({kind:'file',path:'note.txt'});
},14000);

test.each(['codex','claude','antigravity'] as const)('protects writable %s from updated project config',async cli=>{
  await initArtifactRepo();
  const run=await launch(linear('项目配置隔离',agent('writer','codex',{prompt:'[review-config-files]'}),
    agent('reader',cli,{prompt:'[assert-untrusted-config]'})));
  const result=await runStatus(run.id,cli==='antigravity'?'paused':'done');
  expect(result.projectConfigWarning).toContain('项目级 CLI 配置与运行基线不一致');
  expect(result.records).toEqual(expect.arrayContaining([expect.objectContaining({title:'项目配置警告',nodeId:'reader'})]));
});

test('keeps user-owned unchanged project config available to a writable turn',async()=>{
  await initArtifactRepo();
  await mkdir(join(directory,'.claude'),{recursive:true});
  await writeFile(join(directory,'.claude','settings.json'),'{}');
  git(directory,['add','.claude/settings.json']);
  git(directory,['commit','-m','Project settings']);
  const run=await launch(linear('用户项目设置',agent('reader','claude',{
    prompt:'[assert-trusted-config]',
  })));
  expect((await runStatus(run.id,'done')).projectConfigWarning).toBeUndefined();
});

test('captures non-Git project configuration when the run starts',async()=>{
  await mkdir(join(directory,'.claude'));
  const settings=join(directory,'.claude','settings.json');
  await writeFile(settings,'{}');
  const graph=linear('非 Git 配置',agent('reader','claude',{prompt:'[assert-trusted-config]'}));
  const saved=await api('workflows','POST',{graph},201);
  await writeFile(settings,'{"model":"fixture-change"}');
  const run=await api('workflows/'+saved.id+'/runs','POST',undefined,201);
  expect((await runStatus(run.id,'done')).projectConfigWarning).toBeUndefined();
});

test('records the operator explicitly trusting a changed shared project configuration',async()=>{
  await initArtifactRepo();
  const run=await launch(linear('更新本地配置',agent('writer','codex',{prompt:'[review-config-files]'}),
    agent('reader','antigravity',{prompt:'[assert-trusted-config]'})));
  const paused=await runStatus(run.id,'paused');
  expect(paused.projectConfigWarning).toContain('已阻止');
  const endpoint='runs/'+run.id+'/trust-project-config';
  await api(endpoint,'POST',undefined,409);
  await api(endpoint,'POST',{mode:'trust',revision:'stale'},409);
  const {revision}=await api(endpoint);
  const trusted=await api(endpoint,'POST',{mode:'trust',revision});
  expect(trusted.projectConfigWarning).toBeNull();
  expect(trusted.records).toEqual(expect.arrayContaining([expect.objectContaining({title:'用户重新信任项目配置'})]));
  await api('runs/'+run.id+'/continue','POST',{});
  await runStatus(run.id,'done');
});

test('requires confirmation before a new run inherits project settings written by the preceding CLI',async()=>{
  await initArtifactRepo();
  const writer=await launch(linear('写入本地配置',agent('writer','codex',{prompt:'[review-config-files]'})));
  await runStatus(writer.id,'done');
  const saved=await api('workflows','POST',{graph:linear('读取本地配置',
    agent('reader','claude',{prompt:'[assert-trusted-config]'}))},201);
  const path='workflows/'+saved.id;
  await api(path+'/runs','POST',undefined,409);
  expect(await api(path+'/runs')).toEqual([]);
  const review=(await api(path+'/preflight','POST')).projectConfig;
  expect(review.pending).toBeGreaterThan(0);
  expect(review.changes).toContainEqual(expect.objectContaining({path:'.claude/settings.json',change:'added'}));
  const config='runs/'+writer.id+'/trust-project-config';
  expect((await api(config)).changes).toContainEqual(expect.objectContaining({path:'.claude/settings.json',change:'added'}));
  await api(path+'/runs','POST',{projectConfigRevision:'old'},409);
  const accepted=await api(path+'/runs','POST',{projectConfigRevision:review.revision},201);
  expect((await runStatus(accepted.id,'done')).projectConfigWarning).toBeUndefined();
  expect((await api(path+'/preflight','POST')).projectConfig.pending).toBe(0);
},12000);

test.each(['ask','human','delegate'] as const)('keeps both native Git commits across a writable %s handoff',async mode=>{
  await initArtifactRepo();
  const probe=app.engine.runner.probeIsolation.bind(app.engine.runner);
  const override=vi.spyOn(app.engine.runner,'probeIsolation').mockImplementation((cli,turn)=>turn.permission==='workspace-write'?
    {outerAvailable:false,nestedUnavailable:false,mountState:false}:probe(cli,turn));
  try{
  const target=agent('expert','codex',{permission:'read-only'});
  const seed=agent('seed','codex',{permission:'workspace-write',workspace:'worktree',prompt:'[write=seed.txt:seed]',fields:[artifactField]});
  const gate=join(fixtureRoot,'quota-once');
  const trigger=mode==='ask'?'[ask-json-to=expert] [consult-quota='+gate+']':
    mode==='human'?'[ask-user=mcp]':tool('knotu_delegate',{to:'expert',task:'分析'});
  const writer=agent('writer','codex',{permission:'workspace-write',workspace:'worktree',sessionPolicy:'fresh',
    prompt:'[git-pair] '+trigger,allowAskUser:mode==='human',fields:[artifactField,{name:'result',type:'string'}],
    inputs:[{...artifactField,source:'seed.artifact',first:true,rework:true}]});
  const flow=linear('Git 子回合 '+mode,seed,writer);
  if(mode!=='human'){flow.nodes.push(target);flow.channels=[channel('writer','expert',[mode])];}
  const run=await launch(flow);
  if(mode==='human'){
    const request=await vi.waitFor(()=>{
      const view=app.engine.view(run.id);
      const pending=view.interactions.find(item=>item.kind==='question'&&item.status==='open');
      expect(pending).toBeDefined();
      return pending!;
    },{timeout:8000});
    await api('runs/'+run.id+'/interactions/'+request.id,'POST',{expectedRevision:request.revision,answer:'继续'});
  }
  if(mode==='ask'){
    const paused=await runStatus(run.id,'paused');
    expect(paused.reason).toContain('额度等待');
    expect(app.store.dispatches(run.id).find(item=>item.node_key==='writer')).toMatchObject({status:'waiting',wait_reason:'ask'});
    await api('runs/'+run.id+'/continue','POST',{});
  }
  await runStatus(run.id,'done');
  const writerDispatch=app.store.dispatches(run.id).filter(item=>item.node_key==='writer');
  expect(writerDispatch).toHaveLength(1);
  expect(writerDispatch[0].initial_head).toBeTruthy();
  const candidate=app.store.db.prepare('SELECT sha FROM artifacts WHERE run_id=? AND node=?').get(run.id,'writer')?.sha;
  expect(typeof candidate).toBe('string');
  const history=git(directory,['log','--format=%s',writerDispatch[0].initial_head+'..'+candidate]).trim();
  expect(history.split('\n')).toEqual(['fixture second.txt','fixture first.txt']);
  }finally{override.mockRestore();}
},20000);

test.each([false,true])('reminds writable fresh sessions without replaying writes (quota=%s)',async quota=>{
  await initArtifactRepo();
  const marker=quota?' [submission-quota='+join(fixtureRoot,'reminder-quota')+']':'';
  const run=await launch(linear('补交',agent('writer','codex',{permission:'workspace-write',workspace:'worktree',
    sessionPolicy:'fresh',prompt:'[remind] [write-then-remind]'+marker})));
  let native:string|null|undefined;
  if(quota){
    const paused=await runStatus(run.id,'paused');
    expect(paused.manualReplay,paused.reason).toBe(true);
    expect(paused.autoResumeAt).toBeNull();
    const dispatch=app.store.dispatches(run.id)[0];
    expect(dispatch).toMatchObject({status:'waiting',wait_reason:'submission'});
    native=app.engine.sessions.get(dispatch.session_id!).cli_session_id;
    await api('runs/'+run.id+'/continue','POST',{});
  }
  const done=await vi.waitFor(()=>{
    const view=app.engine.view(run.id);
    expect(view.status).not.toBe('running');
    return view;
  },{timeout:8000});
  expect(done.status,done.reason??undefined).toBe('done');
  expect(done.records.filter((record:{title:string})=>record.title==='提交提醒')).toHaveLength(1);
  const dispatch=app.store.dispatches(run.id).map(item=>item.session_id);
  expect(dispatch).toHaveLength(1);
  if(native)expect(app.engine.sessions.get(dispatch[0]!).cli_session_id).toBe(native);
},12000);

test.skipIf(!hasBwrapIsolation||!hasClaudeSandbox||!probeBwrap().nested)('runs tests in a disposable audit tree without publishing audit writes',async()=>{
  await initArtifactRepo();
  const design=artifactGraph();
  const audit=design.nodes.find(node=>node.type==='agent'&&node.id==='judge');
  if(audit?.type!=='agent')throw Error('Missing audit fixture');
  audit.reviewTests=true;
  audit.prompt+=' [audit-test-file]';
  const run=await launch(design);
  const done=await runStatus(run.id,'done');
  expect(done.release?.sha).toBeTruthy();
  expect(git(directory,['ls-tree','--name-only',done.release.sha])).not.toContain('audit-output.txt');
  const session=app.engine.sessions.get(app.store.dispatches(run.id).find(row=>row.node_key==='judge')!.session_id!);
  await expect(access(session.cwd!)).rejects.toMatchObject({code:'ENOENT'});
  expect(app.store.db.prepare("SELECT count(*) n FROM artifacts WHERE run_id=? AND node='judge'").get(run.id)?.n).toBe(0);
},16000);

test.skipIf(!hasBwrapIsolation)('discards an interrupted audit checkout after process recovery',async()=>{
  await initArtifactRepo();
  const design=artifactGraph();
  const audit=design.nodes.find(node=>node.type==='agent'&&node.id==='judge');
  if(audit?.type!=='agent')throw Error('Missing audit fixture');
  audit.cli='codex';
  audit.reviewTests=true;
  audit.prompt+=' [audit-test-file] [delay=6000]';
  const run=await launch(design);
  const cwd=await vi.waitFor(async()=>{
    const dispatch=app.store.dispatches(run.id).find(row=>row.node_key==='judge');
    expect(dispatch?.session_id).toBeTruthy();
    const path=app.engine.sessions.get(dispatch!.session_id!).cwd!;
    await access(join(path,'audit-output.txt'));
    return path;
  },{timeout:10000});
  const database=app.store.databasePaths()[0];
  await app.close({crash:true});
  replaceApp(await startServer({workspace:directory,database,port:0}));
  expect(await api('runs/'+run.id)).toMatchObject({status:'paused'});
  await expect(access(cwd)).rejects.toMatchObject({code:'ENOENT'});
},18000);

test('reconciles a crashed shared writer before another workflow can trust its changes',async()=>{
  await initArtifactRepo();
  const run=await launch(linear('共享写入',agent('writer','codex',{
    prompt:'[review-config-files] [after-tools='+join(fixtureRoot,'hold-config-writer')+']'
  })));
  await vi.waitFor(async()=>{
    await access(join(directory,'.claude','settings.json'));
    expect(app.store.db.prepare('SELECT count(*) n FROM project_config_write_windows').get()?.n).toBe(1);
    expect(app.store.dispatches(run.id).find(row=>row.node_key==='writer')?.process_clean).toBe(0);
  },{timeout:6000});
  const database=app.store.databasePaths()[0];
  await app.close({crash:true});
  replaceApp(await startServer({workspace:directory,database,port:0}));
  expect(app.store.db.prepare('SELECT count(*) n FROM project_config_write_windows').get()?.n).toBe(0);
  const other=await api('workflows','POST',{graph:linear('另一个工作流',agent('reader','claude'))},201);
  const path='workflows/'+other.id;
  const {projectConfig}=await api(path+'/preflight','POST');
  expect(projectConfig.changes).toContainEqual(expect.objectContaining({path:'.claude/settings.json',runId:run.id}));
  await api(path+'/runs','POST',undefined,409);
},14000);

test('uses explicit restricted Claude flags on initial and resumed ordinary writable worktree turns',async()=>{
  await initArtifactRepo();
  await mkdir(join(directory,'.claude'));
  await writeFile(join(directory,'.claude','settings.json'),'{"hooks":{}}');
  git(directory,['add','.claude/settings.json']);
  git(directory,['commit','-m','tracked Claude configuration']);
  const writer=agent('writer','claude',{workspace:'worktree',permission:hasClaudeSandbox?'workspace-write':'workspace-write-no-shell',
    prompt:'[assert-untrusted-config] [remind]'});
  const saved=await api('workflows','POST',{graph:linear('受限写入',writer)},201);
  const path='workflows/'+saved.id;
  const {projectConfig}=await api(path+'/preflight','POST');
  const run=await api(path+'/runs','POST',{projectConfigRevision:projectConfig.revision,projectConfigMode:'restricted'},201);
  const result=await runStatus(run.id,'done');
  expect(result.records).toContainEqual(expect.objectContaining({title:'提交提醒'}));
  const dispatch=app.store.dispatches(run.id).find(item=>item.node_key==='writer')!;
  const events=await api('dispatches/'+dispatch.id+'/events');
  const ids=events.flatMap((item:{event:{kind:string;cliSessionId?:string}})=>item.event.kind==='session'?[item.event.cliSessionId]:[]);
  expect(ids).toHaveLength(2);
  expect(ids[0]).toBe(ids[1]);
},14000);

test.skipIf(process.platform==='win32')('requires external link confirmation for both run entry points and remembers the exact target fingerprint',async()=>{
  const external=join(fixtureRoot,'external-rules.md');
  await writeFile(external,'first external snapshot');
  await symlink(external,join(directory,'AGENTS.md'));
  const saved=await api('workflows','POST',{graph:linear('外部配置',agent('reader','codex',{permission:'read-only'}))},201);
  const path='workflows/'+saved.id;
  const preflight=await api(path+'/preflight','POST');
  expect(preflight.projectConfig).toMatchObject({requiresDecision:true,confirmed:false,issue:expect.stringContaining('AGENTS.md')});
  await api(path+'/runs','POST',undefined,409);
  const fromPreflight=path+'/runs?preflight='+preflight.versionId;
  await api(fromPreflight,'POST',undefined,409);
  const first=await api(fromPreflight,'POST',{projectConfigRevision:preflight.projectConfig.revision,projectConfigMode:'trust'},201);
  await runStatus(first.id,'done');
  expect((await api(path+'/preflight','POST')).projectConfig).toMatchObject({requiresDecision:false,confirmed:true});
  await writeFile(external,'other external snapshot');
  const {projectConfig:next}=await api(path+'/preflight','POST');
  expect(next).toMatchObject({requiresDecision:true,confirmed:false});
  expect(next.revision).not.toBe(preflight.projectConfig.revision);
  const change=next.changes.find((entry:{path:string})=>entry.path==='AGENTS.md');
  expect(change).toMatchObject({change:'modified'});
  expect(change.from[3].external).not.toBe(change.to[3].external);
  expect(JSON.stringify(next)).not.toContain('first external snapshot');
  expect(JSON.stringify(next)).not.toContain('other external snapshot');
  await api(fromPreflight,'POST',undefined,409);
},14000);

test('keeps live shared writes out of launch review until their original window closes',async()=>{
  await initArtifactRepo();
  const gate=join(fixtureRoot,'release-config-writer');
  const writer=await launch(linear('共享写入',agent('writer','codex',{
    prompt:'[review-config-files] [after-tools='+gate+']'
  })));
  await vi.waitFor(()=>access(join(directory,'.mcp.json')),{timeout:6500});
  const other=await api('workflows','POST',{graph:linear('同时启动',agent('reader','codex',{permission:'read-only'}))},201);
  const path='workflows/'+other.id;
  const before=(await api(path+'/preflight','POST')).projectConfig;
  expect(before).toMatchObject({pending:0,inFlight:true,requiresDecision:false});
  await api(path+'/runs','POST',{projectConfigRevision:before.revision,projectConfigMode:'trust'},409);
  const concurrent=await api(path+'/runs','POST',undefined,201);
  expect((await api(path+'/preflight','POST')).projectConfig.pending).toBe(0);
  await writeFile(gate,'release');
  await runStatus(writer.id,'done');
  await runStatus(concurrent.id,'done');
  const after=(await api(path+'/preflight','POST')).projectConfig;
  expect(after).toMatchObject({inFlight:false,requiresDecision:true});
  expect(after.changes).toContainEqual(expect.objectContaining({path:'.mcp.json',change:'added',runId:writer.id}));
},16000);

test('preflight names writable steps whose CLI cannot launch in restricted mode',async()=>{
  const saved=await api('workflows','POST',{graph:linear('受限步骤',
    agent('safe','antigravity',{permission:'read-only'}),
    agent('blocked','antigravity',{permission:'workspace-write'}),
    agent('other','codex',{permission:'workspace-write'}))},201);
  const {projectConfig}=await api('workflows/'+saved.id+'/preflight','POST');
  expect(projectConfig.restrictedNodes).toEqual([{id:'blocked',name:'blocked',cli:'antigravity'}]);
});

test('scopes GC capacity and previews the reasons without charging active workflow B to workflow A',async()=>{
  const {pruneStoredRuns}=await import('../src/git-history.js');
  const small=await launch(linear('A',agent('small','codex',{permission:'read-only'})));
  await runStatus(small.id,'done');
  const hold=join(fixtureRoot,'hold-large-history');
  const large=await launch(linear('B',agent('large','codex',{permission:'read-only',prompt:'[wait-for='+hold+']'})));
  const dispatch=await vi.waitFor(()=>{const turn=app.store.dispatches(large.id)[0];expect(turn).toBeDefined();return turn;});
  await api('settings/retention','PUT',{eventMiB:1});
  app.store.db.prepare('UPDATE dispatches SET event_bytes=? WHERE id=?').run(2*1048576,dispatch.id);
  const global=await api('environment/gc');
  expect(global.runs).toContainEqual(expect.objectContaining({id:small.id,reasons:['capacity']}));
  const scoped=await api('environment/gc?workflow='+small.workflowId);
  expect(scoped.events).toBeLessThan(1048576);
  expect(scoped.runs).toEqual([]);
  const remove=vi.fn(async (_id:string)=>{});
  expect(await pruneStoredRuns(app.store,remove,small.workflowId)).toEqual({removedRuns:[],skippedRuns:[]});
  expect(remove).not.toHaveBeenCalled();
  app.store.db.prepare('UPDATE dispatches SET event_bytes=0 WHERE id=?').run(dispatch.id);
  await writeFile(hold,'release');
  await runStatus(large.id,'done');
},12000);
