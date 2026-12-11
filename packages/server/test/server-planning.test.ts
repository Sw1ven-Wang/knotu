import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { compilePlan } from '@knotu/core';
import { startServer } from '../src/server.js';
import { invalidateSchemaSupport } from '../src/runner.js';
import { agent, api, app, connect, directory, fixtureRoot, initArtifactRepo, event, linear, replaceApp, runStatus } from './server-fixture.js';

type Session = ReturnType<typeof app.engine.planning.create>;

test('a test review patch falls back to read-only on an unsupported reviewer CLI',()=>{
  const reviewer=agent('review','codex',{permission:'read-only',fields:[{name:'approved',type:'boolean'}],
    inputs:[{name:'artifact',type:'artifact',source:'writer.artifact',first:true,rework:true}]});
  const writer=agent('writer','codex',{permission:'read-only',fields:[{name:'artifact',type:'artifact'}]});
  const base=linear('审核',writer,reviewer);
  const env={enabledClis:['codex'] as const,gitWorkspace:true,providerProfiles:[]};
  const patch={nodes:[{id:'review',reviewTests:true}]};
  expect(compilePlan(base,patch,env).nodes.find(node=>node.id==='review')).toMatchObject({permission:'read-only',reviewTests:false});
  expect(compilePlan(base,patch,{...env,reviewTests:{codex:true}}).nodes.find(node=>node.id==='review')).toMatchObject({reviewTests:true});
});
const revision = (session: Session) => ({ sessionId: session.id, expectedRevision: session.revision });
const structure = (session: Session) => ({
  ...revision(session), expectedDraftRevision: session.draftRevision, expectedIntentRevision: session.acceptedIntentRevision,
});
const counts = () => ['workflow_versions','runs','dispatches'].map(table =>
  Number(app.store.db.prepare('SELECT count(*) AS n FROM '+table).get()!.n));

async function begin(existing = false) {
  const saved = await api('workflows','POST',{
    graph: existing ? linear('原画布',agent('worker','codex',{permission:'read-only'})) : linear('原画布'),
  },201);
  const workflow = 'workflows/'+saved.id, url = workflow+'/planning';
  const session: Session = await api(url,'POST',{versionId:saved.versionId},201);
  return { workflow, url, session, versionId:saved.versionId };
}

async function finished(url: string, requestKey: string, status = 'done'): Promise<Session> {
  return vi.waitFor(async () => {
    const session: Session = await api(url);
    const turn = session.turns.find(turn => turn.requestKey === requestKey);
    expect(turn?.status,JSON.stringify(turn)).toBe(status);
    return session;
  },{timeout:6000,interval:30});
}

async function say(url: string, session: Session, requestKey: string, text: string, status = 'done') {
  await api(url+'/turns','POST',{...revision(session),requestKey,text},202);
  return finished(url,requestKey,status);
}

async function accept(url: string, session: Session, requestKey: string, extras: object = {}) {
  return api(url+'/confirm-intent','POST',{...revision(session),requestKey,...extras},202);
}

test('persists clarification, both confirmations and a hand-edited version before explicit preflight and run', async () => {
  await connect();
  const { workflow, url, session, versionId } = await begin();
  const before = counts();
  await api(url+'/confirm-intent','POST',{...revision(session),requestKey:'early'},409);
  await api(url+'/turns','POST',{...revision(session),requestKey:'early',text:'请求',change:{}},400);
  const asking = await say(url,session,'ask-one','帮我看看项目');
  expect(asking.clarifyRounds).toBe(1);
  expect(asking.turns.at(-1)?.output?.stage).toBe('clarify');
  expect(asking.draft).toBeNull();
  const stated = await say(url,asking,'restate','只读调查，交付报告');
  expect(stated.stage).toBe('awaiting_intent');
  expect(stated.restatement).toMatchObject({scope:'read-only',acceptance:'附证据'});
  expect(counts()).toEqual(before);
  const reply = await accept(url,stated,'outline');
  const replay = await accept(url,stated,'outline');
  expect(replay.turn.id).toBe(reply.turn.id);
  await api(url+'/confirm-intent','POST',{...revision(stated),requestKey:'outline',cli:'claude'},409);
  await api(workflow+'/runs','POST',undefined,422);
  const proposed = await finished(url,'outline');
  expect(proposed.stage).toBe('awaiting_structure');
  expect(proposed.diff?.nodes.added).toEqual(['worker']);
  expect(proposed.draft?.nodes.find(node => node.id === 'worker')).toMatchObject({permission:'read-only'});
  expect(await api(workflow+'/usage')).toMatchObject({bySource:{planning:{calls:3,tokens:{uncached:15,output:9}}}});
  expect((await api(workflow)).versionId).toBe(versionId);
  await api(workflow+'/runs?draft='+proposed.id,'POST',undefined,409);
  expect((await api(workflow+'/preflight','POST')).versionId).toBe(versionId);
  expect(counts()).toEqual(before);

  const graph = { ...proposed.draft!, name:'人工修改', nodes:proposed.draft!.nodes.map(node =>
    node.id === 'worker' ? {...node,x:87,y:35} : node) };
  const edited: Session = await api(url+'/draft','PATCH',{...revision(proposed),graph});
  await api(url+'/draft','PATCH',{...revision(proposed),graph:{...graph,name:'过期标签页'}},409);
  await api(url+'/confirm-structure','POST',structure(proposed),409);
  expect((await api(url)).draft).toEqual(edited.draft);
  expect(counts()).toEqual(before);
  await event(msg => msg.type === 'planning' && msg.sessionId === edited.id && msg.revision === edited.revision);
  const save = structure(edited);
  const [first, second] = await Promise.all([
    api(url+'/confirm-structure','POST',save),api(url+'/confirm-structure','POST',save),
  ]);
  expect(first.versionId).toBe(second.versionId);
  expect(first.session.stage).toBe('confirmed');
  expect(counts()).toEqual([before[0]+1,0,0]);
  expect((await api(workflow)).graph).toEqual(edited.draft);
  const preflight = await api(workflow+'/preflight','POST');
  expect(preflight.versionId).toBe(first.versionId);
  expect(preflight.blocked).toBe(false);
  const run = await api(workflow+'/runs?preflight='+preflight.versionId,'POST',undefined,201);
  await runStatus(run.id,'done');
  expect(app.store.run(run.id).workflow_version_id).toBe(first.versionId);
  const next: Session = await api(url,'POST',{versionId:first.versionId},201);
  expect(next.previousSessionId).toBe(first.session.id);
  const followup = await say(url,next,'iteration','沿用刚才的运行结果继续调整');
  expect(followup.baseVersionId).toBe(first.versionId);
  await accept(url,followup,'outline-next');
  const nextDraft = await finished(url,'outline-next');
  expect(nextDraft.draft?.nodes.find(node => node.id === 'worker')).toMatchObject({x:87,y:35});
  expect((await api(workflow)).versionId).toBe(first.versionId);
},12000);

test('rejects cross-stage patches, caps successful clarification at two and supports skipping', async () => {
  const { url, session } = await begin();
  const mixed = await say(url,session,'mixed','僭越的输出','failed');
  expect(mixed.clarifyRounds).toBe(0);
  expect(mixed.turns.at(-1)).toMatchObject({repairCount:1,error:expect.stringContaining('补丁')});
  const first = await say(url,mixed,'ask-first','不确定需求');
  const second = await say(url,first,'ask-second','继续补充');
  const third = await say(url,second,'ask-third','剩余问题按假设处理','failed');
  expect(third.clarifyRounds).toBe(2);
  expect(third.turns.at(-1)).toMatchObject({repairCount:1,error:expect.stringContaining('restate')});
  await api(url+'/turns','POST',{...revision(third),requestKey:'defaults',skipClarify:true},202);
  expect((await finished(url,'defaults')).stage).toBe('awaiting_intent');

  const other = await begin();
  const asked = await say(other.url,other.session,'ask-first','不确定需求');
  await api(other.url+'/turns','POST',{...revision(asked),requestKey:'escape',skipClarify:true},202);
  const skipped = await finished(other.url,'escape');
  expect(skipped.stage).toBe('awaiting_intent');
  expect(skipped.clarifyRounds).toBe(1);
},15000);

test.each([
  ['reject-full','节点权限'],['reject-disabled','执行工具'],['reject-provider','提供方'],['reject-write','写入范围'],
])('rejects a draft violating policy (%s)', async (requestKey, reason) => {
  const { workflow, url, session } = await begin();
  if (requestKey === 'reject-disabled') await api('settings/clis','PUT',{cli:'claude',enabled:false});
  const stated = await say(url,session,'restate','只读调查');
  await accept(url,stated,requestKey);
  const failed = await finished(url,requestKey,'failed');
  expect(failed.turns.at(-1)).toMatchObject({repairCount:1,error:expect.stringContaining(reason)});
  expect(failed.draft).toBeNull();
  expect(counts()).toEqual([1,0,0]);
  await api(workflow+'/runs','POST',undefined,422);
});

test.each(['repair-json','repair-policy'])('repairs invalid output once and rechecks policy at every boundary (%s)', async requestKey => {
  const { workflow, url, session } = await begin();
  const stated = await say(url,session,'restate','只读调查');
  await accept(url,stated,requestKey);
  const proposed = await finished(url,requestKey);
  expect(proposed.turns.at(-1)?.repairCount).toBe(1);
  const invalidGraph = { ...proposed.draft, nodes:proposed.draft!.nodes.map(node =>
    node.type === 'agent' ? {...node,permission:'full'} : node) };
  await api(url+'/draft','PATCH',{...revision(proposed),graph:invalidGraph},422);
  await api('settings/clis','PUT',{cli:'codex',enabled:false});
  await api(url+'/confirm-structure','POST',structure(proposed),422);
  expect(counts()).toEqual([1,0,0]);
  await api('settings/clis','PUT',{cli:'codex',enabled:true});
  await api(url+'/confirm-structure','POST',structure(proposed));
  await api('settings/clis','PUT',{cli:'codex',enabled:false});
  await api(workflow+'/runs','POST',undefined,422);
  expect(counts()).toEqual([2,0,0]);
});

test('requires a separate explicit grant for write permissions', async () => {
  const { url, session } = await begin();
  const stated = await say(url,session,'write-intent','修改文件');
  expect(stated.restatement?.scope).toBe('current-branch');
  const error=await api(url+'/confirm-intent','POST',{...revision(stated),requestKey:'no-approval'},422);
  expect(error).toMatchObject({code:'incomplete-intent',scope:{current:'current-branch'},
    missing:[{roleId:'worker',fields:['nodeType','cli','permission'],options:{nodeType:['agent']},
      recommended:{nodeType:'agent',cli:'codex',permission:'workspace-write'}}]});
  expect(error.missing[0].options.cli).toContainEqual({id:'codex',permissions:['read-only','workspace-write']});
  expect((await api(url)).revision).toBe(stated.revision);
  await accept(url,stated,'authorized-write',{
    approval:{scope:'current-branch',roles:[{id:'worker',cli:'codex',permission:'workspace-write'}]},
  });
  const draft = await finished(url,'authorized-write');
  expect(draft.draft?.nodes.find(node => node.id === 'worker')).toMatchObject({permission:'workspace-write'});
});

test.each(['claude','antigravity'])('supports the %s native planning output format', async cli => {
  const { url, session } = await begin();
  await api(url+'/turns','POST',{...revision(session),requestKey:'restate',text:'只读调查',cli},202);
  const stated = await finished(url,'restate');
  expect(stated.driverCli).toBe(cli);
  expect(stated.turns.at(-1)?.cli).toBe(cli);
  await accept(url,stated,'outline');
  expect((await finished(url,'outline')).stage).toBe('awaiting_structure');
});

test.each([false,true])('reconciles a parallel formal edit without losing it (overlap %s)', async overlap => {
  const { workflow, url, session, versionId } = await begin(true);
  const stated = await say(url,session,'restate','修订调查任务');
  const gate = join(directory,'release'), key = 'incremental [wait-for='+gate+']';
  const queued = await accept(url,stated,key);
  await vi.waitFor(() => expect(app.engine.planning.processes().map(row => row.id)).toContain(queued.turn.id));
  const previous = await api(workflow);
  const updated = { ...previous.graph, nodes:previous.graph.nodes.map((node: {id:string}) =>
    node.id === (overlap ? 'worker' : 'start') ? {...node,x:89} : node) };
  const saved = await api(workflow,'PUT',{versionId,graph:updated});
  await writeFile(gate,'');
  const response = await finished(url,key,overlap ? 'conflict' : 'done');
  expect((await api(workflow)).graph).toEqual(updated);
  expect(counts()).toEqual([2,0,0]);
  if (overlap) {
    expect(response.draft).toBeNull();
    expect(response.turns.at(-1)?.stashedDraft?.nodes.find(node => node.id === 'worker')).toMatchObject({prompt:'修订任务'});
    await api(url+'/turns','POST',{...revision(response),requestKey:'incremental-retry'},202);
    const retry = await finished(url,'incremental-retry');
    expect(retry.draft?.nodes.find(node => node.id === 'worker')).toMatchObject({x:89,prompt:'修订任务'});
  } else {
    expect(response.baseVersionId).toBe(saved.versionId);
    expect(response.turns.at(-1)?.output).toMatchObject({stage:'plan',merged:true});
    expect(response.draft?.nodes.find(node => node.id === 'start')).toMatchObject({x:89});
    expect(response.draft?.nodes.find(node => node.id === 'worker')).toMatchObject({prompt:'修订任务'});
  }
});

test('preserves the draft when formal editing wins the confirmation race and accepts a reviewed rebase', async () => {
  const { workflow, url, session, versionId } = await begin(true);
  const stated = await say(url,session,'restate','修订调查任务');
  await accept(url,stated,'incremental');
  const proposed = await finished(url,'incremental');
  const original = await api(workflow);
  const saved = await api(workflow,'PUT',{versionId,graph:{...original.graph,name:'另一个页面保存'}});
  await api(url+'/confirm-structure','POST',structure(proposed),409);
  const unchanged: Session = await api(url);
  expect(unchanged.draft).toEqual(proposed.draft);
  expect(counts()).toEqual([2,0,0]);
  const rebased = await api(url+'/draft','PATCH',{
    ...revision(unchanged),baseVersionId:saved.versionId,graph:{...unchanged.draft,name:'另一个页面保存'},
  });
  const confirmed = await api(url+'/confirm-structure','POST',structure(rebased));
  expect((await api(workflow)).versionId).toBe(confirmed.versionId);
  expect(confirmed.session.draft.nodes.find((node: {id:string}) => node.id === 'worker')).toMatchObject({prompt:'修订任务'});
  expect(counts()).toEqual([3,0,0]);
});

test('discards a stale job and preserves manual draft edits, including across restart', async () => {
  const { url, session } = await begin();
  const stated = await say(url,session,'restate','只读调查');
  await accept(url,stated,'outline');
  const proposed = await finished(url,'outline');
  const gate = join(directory,'release'), key = 'restate-late [wait-for='+gate+']';
  const queued = await api(url+'/turns','POST',{...revision(proposed),requestKey:key,text:'另一个会话在想修改'},202);
  await vi.waitFor(() => expect(app.engine.planning.processes().map(row => row.id)).toContain(queued.turn.id));
  const edited: Session = await api(url+'/draft','PATCH',{...revision(queued.session),graph:{...proposed.draft,name:'保留我的草稿'}});
  await writeFile(gate,'');
  await vi.waitFor(() => expect(app.engine.planning.processes()).toEqual([]));
  expect((await api(url)).turns.at(-1)).toMatchObject({status:'cancelled',output:null});

  const gate2 = join(directory,'release2'), key2 = 'restate-crash [wait-for='+gate2+']';
  const active = await api(url+'/turns','POST',{...revision(edited),requestKey:key2,text:'重启中的作业'},202);
  await vi.waitFor(() => expect(app.engine.planning.processes().map(row => row.id)).toContain(active.turn.id));
  await app.close({crash:true});
  replaceApp(await startServer({workspace:directory,database:join(directory,'knotu.sqlite'),port:0}));
  const restored: Session = await finished(url,key2,'interrupted');
  expect(restored.activeTurnId).toBeNull();
  expect(restored.draft).toEqual(edited.draft);
  expect(restored.draftRevision).toBe(edited.draftRevision);
  expect(restored.turns.at(-1)).toMatchObject({input:{text:'重启中的作业'},cleanupRequired:false,output:null});
  expect(app.engine.planning.processes()).toEqual([]);
  expect(counts()).toEqual([1,0,0]);
  await api(url+'/confirm-structure','POST',structure(restored));
  expect(counts()).toEqual([2,0,0]);
},12000);

test('runs the current saved version while a separate draft is awaiting structure confirmation', async () => {
  const { workflow, url, session, versionId } = await begin(true);
  const stated = await say(url,session,'restate','只读调查');
  await accept(url,stated,'outline');
  const draft = await finished(url,'outline');
  expect(draft.confirmedVersionId).toBeNull();
  await api(workflow+'/runs?version='+draft.id,'POST',undefined,409);
  const preflight = await api(workflow+'/preflight','POST');
  expect(preflight).toMatchObject({versionId,versionNumber:1,pendingDraft:true,blocked:false});
  const run = await api(workflow+'/runs?preflight='+versionId,'POST',undefined,201);
  expect(run).toMatchObject({versionId,versionNumber:1,usingCommittedVersion:true});
  const completed = await runStatus(run.id,'done');
  expect(completed.nodeProgress).toEqual(expect.arrayContaining([expect.objectContaining({id:'worker',status:'done'})]));
  expect((await api(url)).draft).toEqual(draft.draft);
  expect(counts()).toEqual([1,1,1]);
});

test.each(['outline','delivery-object','delivery-null','delivery-blank','delivery-short'])
  ('normalizes the delivery reference through the planning CLI (%s)', async key => {
    const {url,session}=await begin();
    const stated=await say(url,session,'restate','只读检查并交付结果');
    await accept(url,stated,key);
    const ready=await finished(url,key);
    expect(ready.draft?.nodes.find(node=>node.type==='end')).toMatchObject({deliver:'worker.result'});
    expect(ready.turns.at(-1)?.repairCount).toBe(0);
  });

test('keeps both diagnostic outputs when a delivery reference and its repair fail', async () => {
  const {url,session}=await begin();
  const stated=await say(url,session,'restate','只读检查并交付结果');
  await accept(url,stated,'reject-delivery');
  const failed=await finished(url,'reject-delivery','failed');
  const turn=failed.turns.at(-1)!;
  expect(turn.error).toContain('节点ID.字段名');
  expect(turn.repairCount).toBe(1);
  expect(turn).not.toHaveProperty('diagnostics');
  const row=app.store.db.prepare('SELECT initial_answer_json,repair_answer_json FROM planning_turns WHERE id=?').get(turn.id)!;
  for(const value of [row.initial_answer_json,row.repair_answer_json]){
    const raw=JSON.parse(String(value));
    expect(raw).toMatchObject({text:expect.stringContaining('"field":"missing"'),truncated:false});
  }
  await api(url+'/turns','POST',{...revision(failed),requestKey:'retry-draft'},202);
  const retry=await finished(url,'retry-draft');
  expect(retry.acceptedIntentRevision).toBe(failed.acceptedIntentRevision);
  expect(retry.stage).toBe('awaiting_structure');
});

test('captures and redacts malformed model text before JSON parsing and caps its byte size', async () => {
  const gate=join(fixtureRoot,'repair-planning-gate');
  vi.stubEnv('FAKE_PLANNING_REPAIR_GATE',gate);
  const {url,session}=await begin();
  const stated=await say(url,session,'restate','只读检查并交付结果');
  await accept(url,stated,'repair-diagnostic');
  await vi.waitFor(async()=>{
    expect(await readFile(gate+'.started','utf8')).toContain('repair received');
    const stored=app.store.db.prepare('SELECT initial_answer_json,repair_answer_json FROM planning_turns WHERE request_key=?').get('repair-diagnostic');
    expect(JSON.parse(String(stored?.initial_answer_json))).toMatchObject({truncated:true});
    expect(stored?.repair_answer_json).toBeNull();
  },{timeout:5000});
  await writeFile(gate,'continue');
  const retrieved=await finished(url,'repair-diagnostic');
  const response=await api(url+'?diagnosticTurnId='+retrieved.turns.at(-1)!.id);
  const {initial,repair}=response.turns.at(-1).diagnostics;
  expect(initial.truncated).toBe(true);
  expect(initial.text).toContain('[已隐藏]');
  expect(initial.text).not.toContain('fake-sensitive-credential');
  expect(Buffer.byteLength(initial.text)).toBeLessThanOrEqual(16*1024);
  expect(repair.text).toContain('"stage":"plan"');
});

test('replays the recorded Claude and Codex planning outputs with the observed protocol deviations', async()=>{
  const first=await begin();
  const claude=await say(first.url,first.session,'replay-claudeRestatement','帮我看一下这个项目的代码有没有问题');
  expect(claude.restatement).toMatchObject({
    scope:'read-only',summary:expect.stringContaining('只读代码审查'),
    changes:expect.arrayContaining([expect.stringContaining('synthesize')]),bounds:{limit:40,maxReworks:1},
  });
  expect(claude.turns.at(-1)?.repairCount).toBe(0);
  const second=await begin();
  const codex=await say(second.url,second.session,'replay-codexRestatement','帮我看一下这个项目的代码有没有问题');
  await accept(second.url,codex,'replay-codexDraft');
  const outlined=await finished(second.url,'replay-codexDraft');
  expect(outlined.turns.at(-1)?.repairCount).toBe(0);
  expect(outlined.draft?.nodes).toEqual(expect.arrayContaining([
    expect.objectContaining({id:'end',deliver:'code-review.report'}),
    expect.objectContaining({id:'code-review',fields:expect.arrayContaining([
      expect.objectContaining({name:'reviewState',publish:'reviewState'}),
    ])}),
  ]));
  expect(outlined.draft?.edges.find(edge=>edge.to==='review-loop')?.phases)
    .toMatchObject({first:{op:'equals',field:'needsRework',value:'true'},rework:{op:'never'}});
});

test('replays the recorded Claude draft and keeps its join error if the repair CLI exits', async()=>{
  const {url,session}=await begin();
  const stated=await say(url,session,'replay-claudeRestatement','帮我看一下这个项目的代码有没有问题');
  await accept(url,stated,'replay-claudeDraftRetry',{cli:'claude'});
  const failed=await finished(url,'replay-claudeDraftRetry','failed');
  const turn=failed.turns.at(-1)!;
  expect(turn.error).toContain('汇合配对方式无效，可选 task、arrival');
  expect(turn.error).toContain('repair fixture stopped before answering');
  expect(turn.repairCount).toBe(1);
  expect(failed.acceptedIntentRevision).not.toBeNull();
  expect(failed.draft).toBeNull();
  const response=await api(url+'?diagnosticTurnId='+turn.id);
  expect(response.turns.at(-1).diagnostics).toMatchObject({
    initial:{text:expect.stringContaining('"deliver": "synthesize.report"')},repair:null,
  });
});

function strictObjects(schema:unknown):number {
  if(!schema||typeof schema!=='object')return 0;
  if(Array.isArray(schema))return schema.reduce((count,item)=>count+strictObjects(item),0);
  const node=schema as Record<string,unknown>;
  for(const key of ['patternProperties','if','then','else','allOf','oneOf','dependentSchemas'])
    expect(node).not.toHaveProperty(key);
  let count=0;
  if(node.type==='object'){
    expect(node.additionalProperties).toBe(false);
    expect(node.properties).toBeTypeOf('object');
    expect([...(node.required as string[])].sort()).toEqual(Object.keys(node.properties as object).sort());
    count++;
  }
  return Object.entries(node).filter(([key])=>key!=='properties').reduce((sum,[,child])=>sum+strictObjects(child),
    count+Object.values(node.properties??{}).reduce((sum,child)=>sum+strictObjects(child),0));
}
test.each(['codex','claude','antigravity'])('sends strict schemas for each %s planning turn',async cli=>{
  const log=join(fixtureRoot,'schema.ndjson');
  vi.stubEnv('FAKE_SCHEMA_LOG',log);
  const {url,session}=await begin();
  await api(url+'/turns','POST',{...revision(session),requestKey:'ask-schema',text:'看项目',cli},202);
  const clarify=await finished(url,'ask-schema');
  await api(url+'/turns','POST',{...revision(clarify),requestKey:'schema-restate',text:'只读调查并输出报告',skipClarify:true},202);
  const restated=await finished(url,'schema-restate');
  await accept(url,restated,'schema-plan');
  expect((await finished(url,'schema-plan')).stage).toBe('awaiting_structure');
  const calls=(await readFile(log,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  expect(calls.map(call=>call.format)).toEqual([cli,cli,cli]);
  expect(calls[0].schema.properties.response.anyOf.map((variant:{properties:{stage:{enum:string[]}}})=>variant.properties.stage.enum[0]))
    .toEqual(['clarify','restate']);
  expect(calls.slice(1).map(call=>call.schema.properties.stage.enum)).toEqual([['restate'],['plan']]);
  expect(calls[1].schema.properties.restatement.properties).not.toHaveProperty('execution');
  expect(calls[1].schema.properties.restatement.properties.humanApproval.anyOf[0].enum)
    .toEqual(['none','before-publish','custom']);
  const branches=calls[2].schema.properties.change.properties.nodes.anyOf[0].items.anyOf;
  const end=branches.find((branch:{properties:{type:{enum:string[]}}})=>branch.properties.type.enum[0]==='end');
  expect(end.properties).not.toHaveProperty('cli');
  for(const call of calls)expect(strictObjects(call.schema)).toBeGreaterThan(2);
},16000);

test.each(['flag','schema','help'])('falls back to text planning when native support fails (%s)',async kind=>{
  invalidateSchemaSupport();
  const log=join(fixtureRoot,'fallback.ndjson');
  vi.stubEnv('FAKE_SCHEMA_LOG',log);
  if(kind==='help')vi.stubEnv('FAKE_SCHEMA_HELP','0');
  else vi.stubEnv('FAKE_SCHEMA_REJECTION',kind);
  const {url,session}=await begin();
  const restated=await say(url,session,'fallback','只读调查');
  expect(restated.stage).toBe('awaiting_intent');
  const calls=(await readFile(log,'utf8')).trim().split('\n').map(line=>JSON.parse(line).schema);
  expect(calls.at(-1)).toBeNull();
  expect(calls.length).toBe(kind==='help'?1:2);
});

test('retries a transient planning error within the same planning turn',async()=>{
  const {url,session}=await begin();
  const value=await say(url,session,'planning-retry','只读调查 [retry-once='+join(fixtureRoot,'planning')+']');
  expect(value.stage).toBe('awaiting_intent');
});


test('plans and persists a gated approval after intent and structure confirmations',async()=>{
  await initArtifactRepo();
  const {workflow,url,session,versionId}=await begin();
  const stated=await say(url,session,'human-approval-intent','修改代码，静态审核和人工批准后发布');
  expect(stated.restatement).toMatchObject({scope:'result-branch',humanApproval:'before-publish'});
  await api(url+'/confirm-intent','POST',{...revision(stated),requestKey:'no-human-approval-grant'},422);
  await accept(url,stated,'human-approval-outline',{
    approval:{scope:'result-branch',roles:[{id:'worker',cli:'codex',permission:'workspace-write'}]},
  });
  const draft=await finished(url,'human-approval-outline');
  expect((await api(workflow)).versionId).toBe(versionId);
  expect(draft.draft?.nodes.find(node=>node.id==='human')).toMatchObject({
    type:'approval',inputs:[{source:'worker.artifact',type:'artifact'}],
  });
  const confirmed=await api(url+'/confirm-structure','POST',structure(draft));
  expect(confirmed.versionId).not.toBe(versionId);
  expect((await api(workflow)).graph.nodes.find((node:{id:string})=>node.id==='end'))
    .toMatchObject({deliver:'worker.artifact',requiredHumanApproval:'human'});
},12000);

const releaseGrant={scope:'result-branch',roles:[{id:'worker',cli:'codex',permission:'workspace-write'}]};
test('repairs a model-proposed approval after the user explicitly declines human approval',async()=>{
  await initArtifactRepo();
  const {url,session}=await begin();
  const stated=await say(url,session,'human-approval-intent-none','发布结果分支，不需要人工审批');
  expect(stated.restatement?.humanApproval).toBe('none');
  await accept(url,stated,'human-approval-outline-repair',{approval:releaseGrant});
  const result=await finished(url,'human-approval-outline-repair');
  expect(result.turns.at(-1)?.repairCount).toBe(1);
  expect(result.draft?.nodes.some(node=>node.type==='approval'||node.type==='end'&&node.requiredHumanApproval)).toBe(false);
  const graph=structuredClone(result.draft!);
  graph.nodes.push({id:'unwanted',name:'额外审批',type:'approval'});
  const error=await api(url+'/draft','PATCH',{...revision(result),graph},422);
  expect(error).toMatchObject({code:'incomplete-human-approval',recommended:'none'});
  await api(url+'/confirm-structure','POST',structure(result));
},12000);

test('rejects a draft without a requested approval and lets the operator reaffirm or change that policy',async()=>{
  await initArtifactRepo();
  const {url,session}=await begin();
  const stated=await say(url,session,'human-approval-intent','静态审核和人工批准后发布');
  await accept(url,stated,'human-approval-outline-missing',{approval:releaseGrant});
  const failed=await finished(url,'human-approval-outline-missing','failed');
  expect(failed.draft).toBeNull();
  expect(failed.turns.at(-1)).toMatchObject({repairCount:1,output:{stage:'completion',
    completion:{code:'incomplete-human-approval',recommended:'before-publish'}}});
  await api(url+'/turns','POST',{...revision(failed),requestKey:'human-approval-outline-completed-missing',humanApproval:'none'},202);
  const rebuilt=await finished(url,'human-approval-outline-completed-missing');
  expect(rebuilt.intent?.restatement.humanApproval).toBe('none');
  expect(rebuilt.intent?.authorization).toEqual(releaseGrant);
  await api(url+'/confirm-structure','POST',structure(rebuilt));
},12000);

test('keeps an already authorized legacy draft confirmable without a stored approval preference',async()=>{
  await initArtifactRepo();
  const {url,session}=await begin();
  const stated=await say(url,session,'human-approval-intent','静态审核和人工批准后发布');
  await accept(url,stated,'human-approval-outline',{approval:releaseGrant});
  const planned=await finished(url,'human-approval-outline');
  app.store.db.prepare("UPDATE planning_sessions SET intent_json=json_remove(intent_json,'$.restatement.humanApproval') WHERE id=?").run(planned.id);
  expect((await api(url)).intent.restatement).not.toHaveProperty('humanApproval');
  expect((await api(url+'/confirm-structure','POST',structure(planned))).session.stage).toBe('confirmed');
},12000);

test('preserves the opt-in for a static read-only question through both planning confirmations',async()=>{
  const {workflow,url,session}=await begin();
  const stated=await say(url,session,'question-intent','先询问审查范围，再只读检查');
  await accept(url,stated,'question-outline');
  const draft=await finished(url,'question-outline');
  expect(draft.draft?.nodes.find(node=>node.id==='worker')).toMatchObject({allowAskUser:true,permission:'read-only'});
  const forbidden={...draft.draft!,nodes:draft.draft!.nodes.map(node=>
    node.id==='worker'?{...node,permission:'workspace-write'}:node)};
  await api(url+'/draft','PATCH',{...revision(draft),graph:forbidden},422);
  const confirmed=await api(url+'/confirm-structure','POST',structure(draft));
  expect((await api(workflow)).graph.nodes.find((node:{id:string})=>node.id==='worker')).toMatchObject({allowAskUser:true});
  expect(confirmed.versionId).toBeTruthy();
},12000);

test('round-trips an ask-only target and its independent consultation grant through planning',async()=>{
  const {workflow,url,session}=await begin();
  const stated=await say(url,session,'consultation-intent','安排只读审查与独立咨询');
  await accept(url,stated,'consultation-outline');
  const draft=await finished(url,'consultation-outline');
  expect(draft.draft?.channels).toEqual([{id:'consult',from:'worker',to:'consultant',kinds:['ask'],maxCalls:2}]);
  await api(url+'/confirm-structure','POST',structure(draft));
  const graph=(await api(workflow)).graph;
  expect(graph.channels).toEqual(draft.draft?.channels);
  expect(graph.edges.some((edge:{to:string})=>edge.to==='consultant')).toBe(false);
},12000);

test('confirms a pool using the approved static worker and persists the template without graph edges',async()=>{
  const {workflow,url,session}=await begin();
  const stated=await say(url,session,'pool-intent','只读处理清单');
  await accept(url,stated,'pool-outline');
  const draft=await finished(url,'pool-outline');
  expect(draft.draft?.nodes).toEqual(expect.arrayContaining([
    expect.objectContaining({type:'pool',worker:'worker',items:[{description:'只读检查'}],maxConcurrent:2,maxRetries:1}),
  ]));
  await api(url+'/confirm-structure','POST',structure(draft));
  const {graph}=await api(workflow);
  expect(graph.edges.some((edge:{to:string;from:string})=>edge.to==='worker'||edge.from==='worker')).toBe(false);
  expect(graph.nodes).toEqual(draft.draft?.nodes);
},12000);

test('rejects pool dispatch through a static role absent from the confirmed intent',async()=>{
  const {url,session}=await begin();
  const stated=await say(url,session,'pool-intent','只读处理清单');
  await accept(url,stated,'pool-outline-unapproved');
  const failed=await finished(url,'pool-outline-unapproved','failed');
  expect(failed.turns.at(-1)?.error).toContain('已确认的只读工人');
},12000);
