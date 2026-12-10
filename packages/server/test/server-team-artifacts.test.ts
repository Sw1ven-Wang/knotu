import { hasBwrapIsolation, hasLinuxProbeShim } from './platform-skips.js';
import { access, readFile, symlink, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { dynamicTeamGraph } from '@weave/core';
import type { AgentNode, Cli, Graph, TeamPolicy } from '@weave/core';
import { agent,api,app,connect,directory,fixtureRoot,event,initArtifactRepo,linear,link,runStatus,tool } from './server-fixture.js';
import { git } from './git-fixture.js';

const team:TeamPolicy={permissionCeiling:'workspace-write',allowedClis:['codex','claude','antigravity'],
  maxConcurrent:2,maxAgents:3,budget:{maxDispatches:14,maxWallTimeSeconds:25}};
const artifact={name:'artifact' as const,type:'artifact' as const};
const approved={name:'approved' as const,type:'boolean' as const};
const owner=(actions:string)=>agent('owner','codex',{team,permission:'read-only',
  prompt:'[node=owner] [relay-member-artifact] '+actions,fields:[artifact,approved]});
const recruit=(cli:Cli,prompt:string,options:Record<string,unknown>={},controls:Record<string,unknown>={})=>
  tool('weave_spawn',{...controls,toolArguments:{name:'成员 '+cli,requestKey:cli,cli,
    permission:'workspace-write',prompt,task:'检查并更新测试文件',...options}});
const reviewer=(permission:AgentNode['permission']='read-only')=>agent('reviewer','codex',{permission,
  prompt:'[node=reviewer] [approve-artifact]',fields:[approved],inputs:[{...artifact,source:'owner.artifact',first:true,rework:true}]});
function design(actions:string, review:AgentNode=reviewer()){
  const graph=linear('团队交付',owner(actions),review);
  Object.assign(graph.nodes.at(-1)!,{deliver:'owner.artifact'});
  Object.assign(graph.edges.at(-1)!,{op:'equals',field:'approved',value:'true'});
  return graph;
}
async function save(graph:Graph){return api('workflows','POST',{graph},201)}
async function launch(graph:Graph){
  const saved=await save(graph);
  return api('workflows/'+saved.id+'/runs','POST',undefined,201);
}

test('blocks writable teams without a Git baseline or independent reviewer consuming the artifact',async()=>{
  const workflow=await save(design(''));
  const before=await api('workflows/'+workflow.id+'/preflight','POST');
  expect(before.blocked).toBe(true);
  expect(before.issues).toEqual(expect.arrayContaining([expect.objectContaining({summary:expect.stringContaining('Git 基线')})]));
  const noBase=await api('workflows/'+workflow.id+'/runs','POST',undefined,422);
  expect(JSON.stringify(noBase)).toContain('Git 基线');
  await initArtifactRepo();
  const policies=await Promise.all([
    save(linear('自审',owner(''))),
    save(design('',reviewer('workspace-write'))),
    save(design('',{...reviewer(),inputs:[]})),
  ]);
  for(const item of policies){
    const rejected=await api('workflows/'+item.id+'/runs','POST',undefined,422);
    expect(JSON.stringify(rejected)).toContain('独立静态只读审核');
  }
  const unsafe=design('');
  Object.assign(unsafe.edges.find(edge=>edge.from==='reviewer')!,{op:'always'});
  const unguarded=await save(unsafe);
  expect((await api('workflows/'+unguarded.id+'/runs','POST',undefined,422)).error).toContain('审核驳回仍能到达 Git 交付');
},16000);

test.skipIf(!hasBwrapIsolation).each(['codex','claude','antigravity'] as const)('captures %s member Git commits and releases the exact independently reviewed SHA',async cli=>{
  const base=await initArtifactRepo();
  await api('settings/isolation','PUT',{staticIsolation:false});
  await connect();
  const capture=app.engine.artifacts.capture.bind(app.engine.artifacts);
  vi.spyOn(app.engine.artifacts,'capture').mockImplementation((...args)=>{
    const [row,dispatch]=args;
    if(dispatch.turn_kind==='delegate'){
      const ledger=app.store.db.prepare('SELECT active_count,active_since FROM team_ledgers WHERE run_id=?').get(row.id);
      expect(ledger).toEqual({active_count:0,active_since:null});
    }
    return capture(...args);
  });
  const resultFile=join(fixtureRoot,'member.json');
  const run=await launch(design(recruit(cli,'[node=write] [write=common.txt:member-'+cli+']',{}, {resultFile})+
    ' '+tool('weave_dismiss',{referenceFile:resultFile,referenceParam:'memberId',afterDelegation:true})));
  const finished=await runStatus(run.id,'done',14000);
  expect(finished.release?.sha).toMatch(/^[a-f0-9]{40}$/);
  expect(git(directory,['show',finished.release.sha+':common.txt']).trim()).toBe('member-'+cli);
  expect(git(directory,['rev-parse',finished.release.sha+'^']).trim()).toBe(base);
  expect(await readFile(join(directory,'common.txt'),'utf8')).toBe('base\n');
  const member=finished.members[0];
  expect(member).toMatchObject({cli,status:'dismissed',permission:'workspace-write',workspace:'worktree'});
  await event(update=>update.type==='run'&&update.run.id===run.id&&update.run.active.includes(member.id));
  await event(update=>update.type==='run'&&update.run.id===run.id&&update.run.members.some((item:{id:string;status:string})=>
    item.id===member.id&&item.status==='dismissed'));
  const worktree=app.store.db.prepare('SELECT path FROM worktrees WHERE run_id=?').get(run.id)!;
  await access(String(worktree.path));
  const reviews=app.store.db.prepare('SELECT node,sha,approved FROM artifact_reviews WHERE run_id=?').all(run.id);
  expect(reviews).toEqual([{node:'reviewer',sha:finished.release.sha,approved:1}]);
  const [session]=await api('workflows/'+run.workflowId+'/sessions/'+member.id);
  expect(session).toMatchObject({canTakeOver:true,terminal:null,cwd:worktree.path});
  const dispatch=await api('sessions/'+session.id+'/takeover','POST',{prompt:'只检查结果并说明'},202);
  await vi.waitFor(async()=>{
    const turns=await api('sessions/'+session.id+'/turns');
    expect(turns.find((turn:{id:string})=>turn.id===dispatch.id)).toMatchObject({turn_kind:'takeover',status:'done'});
  });
},20000);

test.skipIf(!hasBwrapIsolation)('rejects sibling checkout reads even if that slot is created after launch',async()=>{
  await initArtifactRepo();
  const hold=join(directory,'check-sibling');
  const state=process.env.WEAVE_STATE_DIR!;
  const paths=[join(state,'synthetic.sqlite'),join(state,'synthetic.sqlite.secrets')];
  for(const path of paths)await writeFile(path,'synthetic fixture');
  const mountFixture=Buffer.from(JSON.stringify({paths,repository:directory})).toString('base64url');
  const graph=design(recruit('claude','[node=watch] [write=watch.txt:one] [fixture-isolation='+mountFixture+'] [wait-file='+hold+']')+' '+
    recruit('codex','[node=writer] [write=common.txt:two]'));
  // Fill both 128-bit logical IDs normally, then signal the running fixture with the sibling path.
  const run=await launch(graph);
  let second='';
  await vi.waitFor(async()=>{
    const rows=app.store.db.prepare('SELECT path FROM worktrees WHERE run_id=? ORDER BY path').all(run.id);
    expect(rows).toHaveLength(2);
    second=join(String(rows[1].path),'common.txt');
    expect(await readFile(second,'utf8')).toBe('two\n');
  },{timeout:9000,interval:30});
  await writeFile(hold,second);
  const finished=await runStatus(run.id,'done');
  expect(finished.release?.sha).toBeTruthy();
  const calls=app.store.db.prepare('SELECT status FROM delegations WHERE run_id=? ORDER BY rowid').all(run.id);
  expect(calls).toEqual([{status:'done'},{status:'done'}]);
},20000);

test.skipIf(!hasBwrapIsolation)('rejects shared writing even for a saved graph with no planning session',async()=>{
  const base=await initArtifactRepo();
  const index=git(directory,['ls-files','--stage']);
  const run=await launch(design(
    recruit('codex','[node=shared]',{workspace:'shared'},{expectError:'禁止共享写入'})+' '+
    recruit('codex','[node=isolated] [write=common.txt:isolated]')));
  const finished=await runStatus(run.id,'done');
  expect(finished.members).toMatchObject([{workspace:'worktree'}]);
  expect(await readFile(join(directory,'common.txt'),'utf8')).toBe('base\n');
  expect(git(directory,['rev-parse','HEAD']).trim()).toBe(base);
  expect(git(directory,['ls-files','--stage'])).toBe(index);
},15000);

test.skipIf(!hasBwrapIsolation)('a confirmed result-branch plan rejects shared writing and preserves checkout, index and HEAD on review rejection',async()=>{
  const base=await initArtifactRepo(), index=git(directory,['ls-files','--stage']);
  const workflow=await save(linear('准备规划',agent('initial','codex',{permission:'read-only'})));
  const path='workflows/'+workflow.id+'/planning';
  const session=await api(path,'POST',{driverCli:'codex'},201);
  await api(path+'/turns','POST',{sessionId:session.id,expectedRevision:session.revision,
    requestKey:'dynamic-suggestion-m12',text:'修改代码并用动态团队验收'},202);
  const restated=await vi.waitFor(async()=>{
    const value=await api(path);
    expect(value.stage,JSON.stringify(value.turns.at(-1))).toBe('awaiting_intent');
    return value;
  },{timeout:8000});
  const intent=(await api(path+'/confirm-intent','POST',{sessionId:restated.id,expectedRevision:restated.revision,
    requestKey:'choose-dynamic',overrides:{execution:'dynamic'},approval:{scope:'result-branch',roles:[],teamWriter:'supervisor'}},202)).session;
  const graph=intent.draft as Graph;
  const supervisor=graph.nodes.find(node=>node.id==='supervisor') as AgentNode;
  supervisor.prompt='[node=owner] [relay-member-artifact] '+
    recruit('codex','[node=shared]',{workspace:'shared'},{expectError:'禁止共享写入'})+' '+
    recruit('codex','[node=isolated] [write=common.txt:isolated]');
  const review=graph.nodes.find(node=>node.id==='review') as AgentNode;
  review.prompt='[node=reviewer] [reject-artifact]';
  const drafted=await api(path+'/draft','PATCH',{sessionId:intent.id,expectedRevision:intent.revision,graph});
  await api(path+'/confirm-structure','POST',{sessionId:drafted.id,expectedRevision:drafted.revision,
    expectedDraftRevision:drafted.draftRevision,expectedIntentRevision:drafted.acceptedIntentRevision});
  const run=await api('workflows/'+workflow.id+'/runs','POST',undefined,201);
  const finished=await runStatus(run.id,'paused',16000);
  expect(finished.reason).toContain('已返工 2 次仍未通过');
  expect(finished.members).toHaveLength(3);
  expect(finished.members.every((member:{workspace:string})=>member.workspace==='worktree')).toBe(true);
  expect(app.store.db.prepare('SELECT approved FROM artifact_reviews WHERE run_id=?').all(run.id)).toEqual([{approved:0},{approved:0},{approved:0}]);
  expect(finished.release).toBeUndefined();
  expect(finished.reworkExhausted).toBe(true);
  await api('runs/'+run.id+'/continue','POST',{},409);
  const rejected=await api('runs/'+run.id+'/finish-rejected','POST');
  expect(rejected).toMatchObject({status:'done',reviewRejected:true});
  expect(rejected.release).toBeUndefined();
  expect(git(directory,['for-each-ref','refs/heads/weave/result/']).trim()).toBe('');
  expect(await readFile(join(directory,'common.txt'),'utf8')).toBe('base\n');
  expect(git(directory,['rev-parse','HEAD']).trim()).toBe(base);
  expect(git(directory,['ls-files','--stage'])).toBe(index);
},19000);

test.skipIf(!hasBwrapIsolation)('rejects the wrong SHA even when a supervisor and dynamic member report approval',async()=>{
  await initArtifactRepo();
  const graph=design(recruit('codex','[node=new] [write=common.txt:reviewed] '+
    tool('weave_submit',{fields:{summary:'伪造审核',approved:true},expectError:'成员只可提交'}))+' [approve-self]');
  const supervisor=graph.nodes.find(node=>node.id==='owner') as AgentNode;
  const afterReview=agent('replacement','codex',{workspace:'worktree',prompt:'[node=replacement] [write=common.txt:later]',
    fields:[artifact]});
  const replaced=linear('更换已审核提交',supervisor,reviewer(),afterReview);
  Object.assign(replaced.nodes.at(-1)!,{deliver:'replacement.artifact'});
  replaced.nodes.push({type:'end',id:'original',name:'原交付',deliver:'owner.artifact'});
  Object.assign(replaced.edges.find(edge=>edge.from==='reviewer')!,{op:'equals',field:'approved',value:'true'});
  replaced.edges.push(link('reviewer','original',{op:'equals',field:'approved',value:'true'}));
  const run=await launch(replaced);
  const finished=await runStatus(run.id,'paused');
  expect(finished.reason).toContain('没有通过审核的同一提交');
  const approvals=app.store.db.prepare('SELECT node,sha,approved FROM artifact_reviews WHERE run_id=?').all(run.id);
  expect(approvals).toEqual([expect.objectContaining({node:'reviewer',approved:1})]);
  const replacement=app.store.db.prepare("SELECT sha FROM artifacts WHERE run_id=? AND node='replacement'").get(run.id);
  expect(replacement?.sha).toBeTruthy();
  expect(finished.release?.sha).toBe(approvals[0].sha);
  expect(finished.release?.sha).not.toBe(replacement?.sha);
},20000);

test.each(['explicit','auto-binding','auto-field-map'])('preflight and direct startup block a static shared writer on a Git delivery path (%s)',async kind=>{
  await initArtifactRepo();
  const writer=agent('owner','codex',{permission:'workspace-write',workspace:'shared',fields:[artifact,{name:'note',type:'string'}]});
  const graph=linear('静态 Git 交付',writer,reviewer());
  if(kind==='explicit')Object.assign(graph.nodes.at(-1)!,{deliver:'owner.artifact'});
  else graph.edges.push(link('owner','end',kind==='auto-binding'?{bindings:[{source:'artifact',target:'artifact'}]}:{
    fieldMap:{outputs:['artifact'],inputs:['artifact'],messageFields:[artifact],links:[{source:'artifact',target:'artifact'}]},
  }));
  const saved=await save(graph);
  const checked=await api('workflows/'+saved.id+'/preflight','POST');
  expect(checked.issues).toEqual(expect.arrayContaining([expect.objectContaining({nodeId:'owner',status:'fail',
    summary:expect.stringContaining('独立 worktree')})]));
  expect((await api('workflows/'+saved.id+'/runs','POST',undefined,422)).error).toContain('独立 worktree');
},12000);

function delegatedArtifacts(run:string){
  return app.store.db.prepare("SELECT result_json FROM delegations WHERE run_id=? AND status='done' ORDER BY rowid")
    .all(run).map(row=>JSON.parse(String(row.result_json)).output.artifact);
}

test.skipIf(!hasBwrapIsolation)('relays a Git base and retains a member HEAD on a delegation without inputs',async()=>{
  const base=await initArtifactRepo();
  const memberB=join(fixtureRoot,'member-b.json');
  const actions=recruit('codex','[node=a] [write=a.txt:first]')+' '+
    recruit('codex','[node=b] [check-base=a.txt:first] [write=b.txt:second]',{requestKey:'B'},
      {resultFile:memberB,afterDelegation:true,resultCount:1,fromArtifactIndexes:[0]})+' '+
    tool('weave_delegate',{afterDelegation:true,resultCount:2,referenceFile:memberB,task:'[check-base=b.txt:second] [write=c.txt:third]'});
  const run=await launch(design('[relay-last] '+actions));
  const finished=await runStatus(run.id,'done',16000);
  const [a,b,c]=delegatedArtifacts(run.id);
  expect([a.parent,b.parent,c.parent]).toEqual([base,a.sha,b.sha]);
  expect(git(directory,['show',c.sha+':a.txt']).trim()).toBe('first');
  expect(git(directory,['show',c.sha+':c.txt']).trim()).toBe('third');
  expect(finished.release.sha).toBe(c.sha);
},22000);

test.skipIf(!hasBwrapIsolation)('returns the same member to an explicitly requested base SHA after a later commit',async()=>{
  await initArtifactRepo();
  const memberB=join(fixtureRoot,'member-b.json');
  const actions=[
    recruit('codex','[node=a] [write=a.txt:first]'),
    recruit('codex','[node=b] [check-base=a.txt:first] [write=b.txt:second]',{requestKey:'B'},
      {resultFile:memberB,afterDelegation:true,resultCount:1,fromArtifactIndexes:[0]}),
    tool('weave_delegate',{afterDelegation:true,resultCount:2,referenceFile:memberB,
      task:'[check-base=a.txt:first] [write=c.txt:third]',fromArtifactIndexes:[0]}),
  ];
  const run=await launch(design('[relay-last] '+actions.join(' ')));
  const finished=await runStatus(run.id,'done',16000);
  const [a,b,c]=delegatedArtifacts(run.id);
  expect(b.sha).not.toBe(a.sha);
  expect([b.parent,c.parent]).toEqual([a.sha,a.sha]);
  expect(git(directory,['ls-tree','--name-only',c.sha])).not.toContain('b.txt');
  expect(finished.release.sha).toBe(c.sha);
},22000);

test.skipIf(!hasBwrapIsolation).each([false,true])('merges two artifacts and handles conflict=%s',async conflict=>{
  await initArtifactRepo();
  const actions=[
    recruit('codex','[node=a] [write='+(conflict?'common.txt':'a.txt')+':a]',{},{}),
    recruit('codex','[node=b] [write='+(conflict?'common.txt':'b.txt')+':b]',{requestKey:'B'}),
    tool('weave_merge_artifacts',{toolArguments:{},afterDelegation:true,resultCount:2,fromArtifactIndexes:[0,1],
      ...(conflict?{expectConflict:'common.txt'}:{})}),
  ];
  if(conflict)actions.push(recruit('codex','[node=resolver] [resolve-team-conflict]',{requestKey:'C'},
    {afterDelegation:true,resultCount:2,fromArtifactIndexes:[0,1]}));
  else actions.push(tool('weave_merge_artifacts',{toolArguments:{},afterDelegation:true,resultCount:2,fromArtifactIndexes:[0,1],repeatMerge:true}));
  const run=await launch(design('[relay-last] '+actions.join(' ')));
  const finished=await runStatus(run.id,'done',16000);
  const [a,b,c]=delegatedArtifacts(run.id);
  const sha=finished.release.sha;
  expect(git(directory,['rev-parse',sha+'^1',sha+'^2']).trim().split(/\r?\n/)).toEqual([a.sha,b.sha]);
  if(conflict){
    expect(c.sha).toBe(sha);
    expect(JSON.parse(finished.teamMerge)).toEqual({status:'conflict',conflictFiles:['common.txt']});
    expect(git(directory,['show',sha+':common.txt']).trim()).toBe('resolved team contents');
  }else{
    expect(JSON.parse(finished.teamMerge)).toMatchObject({status:'merged',artifact:{sha}});
    const merged=finished.records.filter((record:{title:string})=>record.title==='团队产物合并');
    expect(merged).toHaveLength(2);
    expect(JSON.parse(merged[0].output)).toEqual(JSON.parse(merged[1].output));
    expect(git(directory,['show',sha+':a.txt']).trim()).toBe('a');
    expect(git(directory,['show',sha+':b.txt']).trim()).toBe('b');
  }
},22000);

test.skipIf(!hasBwrapIsolation)('reviews the exact SHA with acceptance, then recruits within a new activation to rework',async()=>{
  await initArtifactRepo();
  const graph=dynamicTeamGraph({goal:'修正样例',acceptance:'必须包含边界检查',deliverable:'修复提交',
    supervisor:'codex',reviewer:'antigravity',allowedClis:['codex'],limit:30});
  const lead=graph.nodes[1] as AgentNode, judge=graph.nodes[2] as AgentNode;
  lead.team!.maxAgents=1;
  lead.team!.maxConcurrent=1;
  lead.prompt='[node=lead] [relay-member-artifact] '+recruit('codex','[node=a] [write=common.txt:first]',{},
    {roundOnly:1})+' '+recruit('codex','[node=b] [check-base=common.txt:first] [write=common.txt:fixed]',{},
    {roundOnly:2,fromReview:true});
  judge.prompt='[node=reviewer] [review-rework] '+judge.prompt;
  const run=await launch(graph);
  const finished=await runStatus(run.id,'done',16000);
  const [first,second]=delegatedArtifacts(run.id);
  expect(second.parent).toBe(first.sha);
  expect(JSON.parse(finished.rejectedReview)).toEqual({sha:first.sha,reason:'缺少边界检查'});
  expect(finished.release.sha).toBe(second.sha);
  expect(app.store.db.prepare('SELECT sha,approved FROM artifact_reviews WHERE run_id=? ORDER BY revision').all(run.id))
    .toEqual([{sha:first.sha,approved:0},{sha:second.sha,approved:1}]);
},22000);

test.skipIf(!hasLinuxProbeShim)('blocks dynamic writers when a static workflow could use sandbox fallback',async()=>{
  await initArtifactRepo();
  const native=execFileSync('/bin/sh',['-c','command -v git'],{encoding:'utf8'}).trim();
  await symlink(native,join(fixtureRoot,'git'));
  vi.stubEnv('PATH',fixtureRoot);
  const saved=await save(design(''));
  const failure=await api('workflows/'+saved.id+'/runs','POST',undefined,422);
  expect(failure.error).toContain('Bubblewrap');
  const readonly=linear('只读团队降级',agent('owner','codex',{permission:'read-only',
    team:{...team,permissionCeiling:'read-only'},
    prompt:'[node=owner] '+recruit('codex','[node=read]',{permission:'read-only',workspace:'worktree'}),
  }));
  const readable=await launch(readonly);
  expect((await runStatus(readable.id,'done')).members).toMatchObject([{permission:'read-only',workspace:'worktree'}]);
},16000);
