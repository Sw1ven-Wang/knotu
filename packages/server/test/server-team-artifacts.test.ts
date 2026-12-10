import { access, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import type { AgentNode, Cli, Graph, TeamPolicy } from '@weave/core';
import { memberIsolationCommand } from '../src/member-isolation.js';
import { agent,api,app,connect,directory,event,initArtifactRepo,linear,link,runStatus,tool } from './server-fixture.js';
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
    save(linear('主管本人写入',{...owner(''),permission:'workspace-write',team:{...team,permissionCeiling:'read-only'}})),
    save(design('',reviewer('workspace-write'))),
    save(design('',{...reviewer(),inputs:[]})),
  ]);
  for(const item of policies){
    const rejected=await api('workflows/'+item.id+'/runs','POST',undefined,422);
    expect(JSON.stringify(rejected)).toContain('独立静态只读审核');
  }
},16000);

test.each(['codex','claude','antigravity'] as const)('captures %s member Git commits and releases the exact independently reviewed SHA',async cli=>{
  if(!memberIsolationCommand())return;
  const base=await initArtifactRepo();
  await connect();
  const resultFile=join(directory,'member.json');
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

test('rejects sibling checkout reads even if that slot is created after launch',async()=>{
  const isolation=memberIsolationCommand();
  if(!isolation)return;
  await initArtifactRepo();
  const hold=join(directory,'check-sibling');
  const graph=design(recruit('claude','[node=watch] [write=watch.txt:one] [wait-file='+hold+']')+' '+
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

test('writes opted-in shared members under the M10 lock and registers their committed Git changes',async()=>{
  if(!memberIsolationCommand())return;
  const base=await initArtifactRepo();
  const gate=join(directory,'finish-shared');
  const run=await launch(design([
    recruit('codex','[node=shared] [write=common.txt:shared] [commit-shared] [after-tools='+gate+']',{workspace:'shared'}),
    recruit('claude','[node=shared-next] [write=common.txt:next] [commit-shared]',{workspace:'shared'}),
  ].join(' ')));
  await vi.waitFor(async()=>{
    expect((await api('runs/'+run.id)).waitingSharedWorkspace).toBe(true);
    expect(app.store.db.prepare('SELECT status FROM delegations WHERE run_id=? ORDER BY rowid').all(run.id))
      .toEqual([{status:'running'},{status:'queued'}]);
    expect(await readFile(join(directory,'common.txt'),'utf8')).toBe('shared\n');
  },{timeout:8000,interval:25});
  await writeFile(gate,'done');
  const finished=await runStatus(run.id,'done');
  expect(finished.members[0].workspace).toBe('shared');
  expect(app.store.db.prepare('SELECT path FROM worktrees WHERE run_id=?').all(run.id)).toEqual([]);
  expect(git(directory,['show',finished.release.sha+':common.txt']).trim()).toBe('shared');
  expect(git(directory,['rev-parse',finished.release.sha+'^']).trim()).toBe(base);
},15000);

test('rejects the wrong SHA even when a supervisor and dynamic member report approval',async()=>{
  if(!memberIsolationCommand())return;
  await initArtifactRepo();
  const graph=design(recruit('codex','[node=new] [write=common.txt:reviewed] '+
    tool('weave_submit',{fields:{summary:'伪造审核',approved:true},expectError:'成员只可提交'}))+' [approve-self]');
  const supervisor=graph.nodes.find(node=>node.id==='owner') as AgentNode;
  const afterReview=agent('replacement','codex',{workspace:'worktree',prompt:'[node=replacement] [write=common.txt:later]',
    fields:[artifact]});
  const replaced=linear('更换已审核提交',supervisor,reviewer(),afterReview);
  Object.assign(replaced.nodes.at(-1)!,{deliver:'replacement.artifact'});
  replaced.nodes.push({type:'end',id:'original',name:'原交付',deliver:'owner.artifact'});
  replaced.edges.push(link('reviewer','original',{op:'equals',field:'approved',value:'false'}));
  const run=await launch(replaced);
  const finished=await runStatus(run.id,'paused');
  expect(finished.reason).toContain('没有通过审核的同一提交');
  expect(finished.release).toBeUndefined();
  const approvals=app.store.db.prepare('SELECT node,sha,approved FROM artifact_reviews WHERE run_id=?').all(run.id);
  expect(approvals).toEqual([expect.objectContaining({node:'reviewer',approved:1})]);
},20000);
