import { isolateCliLookup, writeFakeCliBinary } from './platform-skips.js';
import { randomUUID } from 'node:crypto';
import { writeFile, stat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { startServer } from '../src/server.js';
import { resolveCommand } from '../src/runner.js';
import { api, app, browserAuth, directory, fixtureRoot, replaceApp, linear, agent } from './server-fixture.js';

test('resolves a CLI from an absolute external bin directory',async()=>{
  isolateCliLookup(directory);
  vi.stubEnv('WEAVE_TEST_CLI_CODEX',undefined);
  const bin=join(fixtureRoot,'fake bin');
  const binary=await writeFakeCliBinary(bin,'codex','console.log("99.1.0");');
  vi.stubEnv('PATH',bin);
  expect(resolveCommand('codex',directory)).toBeUndefined();
  const command=resolveCommand('codex',directory,{...process.env,NODE_ENV:'production',VITEST:undefined});
  expect(command).toEqual(process.platform==='win32'?[process.execPath,join(bin,'node_modules','@openai','codex','bin','codex.js')]:[binary]);
  expect((await api('settings/clis')).enabledClis).not.toContain('codex');
  vi.stubEnv('NODE_ENV','production');
  await expect(startServer({workspace:directory,port:0})).rejects.toThrow('NODE_ENV=test');
});

test('defaults by installation until the workspace saves an explicit choice',async()=>{
  const fake=process.env.WEAVE_TEST_CLI_CLAUDE!;
  isolateCliLookup(directory);
  vi.stubEnv('WEAVE_TEST_CLI_CLAUDE',undefined);
  vi.stubEnv('WEAVE_TEST_CLI_ANTIGRAVITY',undefined);
  expect(await api('settings/clis')).toEqual({enabledClis:['codex']});
  vi.stubEnv('WEAVE_TEST_CLI_CLAUDE',fake);
  expect(await api('settings/clis')).toEqual({enabledClis:['codex','claude']});
  await api('settings/clis','PUT',{cli:'claude',enabled:false});
  await app.close();
  replaceApp(await startServer({workspace:directory,database:join(directory,'weave.sqlite'),port:0}));
  expect(await api('settings/clis')).toEqual({enabledClis:['codex']});
  await api('settings/clis','PUT',{cli:'antigravity',enabled:true});
  expect(await api('settings/clis')).toEqual({enabledClis:['codex','antigravity']});
  await api('settings/clis','PUT',{cli:'unknown',enabled:true},400);
  const crossOrigin=await fetch(app.url+'api/settings/clis',{method:'PUT',headers:{Origin:'https://example.invalid',
    ...await browserAuth(),'X-Weave-Request':'1','Content-Type':'application/json'},body:JSON.stringify({cli:'codex',enabled:false})});
  expect(crossOrigin.status).toBe(403);
});

test('keeps a formerly detected CLI enabled across restarts if it disappears',async()=>{
  isolateCliLookup(directory);
  expect((await api('settings/clis')).enabledClis).toContain('codex');
  vi.stubEnv('WEAVE_TEST_CLI_CODEX',undefined);
  await app.close();
  replaceApp(await startServer({workspace:directory,database:join(directory,'weave.sqlite'),port:0}));
  const snapshot=await api('environment?refresh=1');
  expect(snapshot.enabledClis).toContain('codex');
  expect(snapshot.checks).toContainEqual(expect.objectContaining({
    id:'codex.install',status:'fail',remedies:expect.arrayContaining([expect.objectContaining({tier:'manual'})]),
  }));
  const batch=await api('environment/batches','POST',{scope:'cli',cli:'codex'},201);
  expect(batch.steps).toContainEqual(expect.objectContaining({checkId:'codex.install',remedy:expect.objectContaining({id:'install-cli'})}));
  await api('settings/clis','PUT',{cli:'codex',enabled:false});
  expect((await api('environment/batches','POST',{scope:'cli',cli:'codex'},422)).error).toBe('CLI 已停用（codex）。');
});

test('omits a disabled CLI from probes, planner options, and newly issued repair offers',async()=>{
  const marker=join(directory,'probe-marker'), binary=join(directory,'probe.mjs');
  await writeFile(binary,"import {writeFileSync} from 'node:fs';writeFileSync("+JSON.stringify(marker)+",'called');");
  vi.stubEnv('WEAVE_TEST_CLI_CLAUDE',binary);
  await api('settings/clis','PUT',{cli:'claude',enabled:false});
  const snapshot=await api('environment?refresh=1');
  expect(snapshot.enabledClis).toEqual(['codex','antigravity']);
  expect(snapshot.checks.some((check:{id:string})=>check.id.startsWith('claude.'))).toBe(false);
  expect(snapshot.repairs.some((repair:{id:string})=>repair.id==='refresh-cli-paths')).toBe(false);
  await expect(stat(marker)).rejects.toMatchObject({code:'ENOENT'});
  expect((await api('status')).tools.claude).toBe(false);
  expect(await api('plans','POST',{id:randomUUID(),cli:'claude',task:'Test',inputs:{},fields:[{name:'reply',type:'string'}],round:1},422))
    .toMatchObject({error:expect.stringContaining('已停用')});
});

test('flags references to disabled CLI and enables it on confirmation without modifying the workflow',async()=>{
  const graph=linear('Keep an existing CLI node',agent('a','claude',{permission:'read-only'}));
  const flow=await api('workflows','POST',{graph},201);
  const deep=(await api('environment')).checks.find((check:{id:string})=>check.id==='claude.deep');
  await api('settings/clis','PUT',{cli:'claude',enabled:false});
  const checked=await api('workflows/'+flow.id+'/preflight','POST');
  expect(checked.blocked).toBe(true);
  const issue=checked.issues.find((item:{id:string})=>item.id==='a.claude.disabled');
  expect(issue).toMatchObject({status:'fail',nodeId:'a', summary:'该节点使用的 CLI 已停用。',remedies:[
    expect.objectContaining({id:'enable-cli',tier:'confirm'}),expect.objectContaining({tier:'manual'}),
  ]});
  expect((await api('workflows/'+flow.id+'/runs','POST',undefined,422)).error).toContain('已停用');
  await api('environment/repair','POST',{id:deep.remedy.id,checkId:deep.id,nonce:deep.remedy.nonce},422);
  const enabled=await api('environment/repair','POST',{id:issue.remedy.id,checkId:issue.id,nonce:issue.remedy.nonce});
  expect(enabled.outcome.status).toBe('done');
  expect((await api('workflows/'+flow.id)).versionId).toBe(checked.versionId);
  expect((await api('workflows/'+flow.id+'/preflight','POST')).blocked).toBe(false);
},15000);


test('pauses an active run before dispatching to a newly disabled CLI and can continue after re-enabling it',async()=>{
  const probe=join(directory,'first-probe'),barrier=join(directory,'release-first'),blocked=join(fixtureRoot,'second-probe');
  const graph=linear('Pause after disabling',agent('first','codex',{prompt:'[node=first] [probe='+probe+'] [wait-for='+barrier+']'}),
    agent('second','claude',{permission:'read-only',prompt:'[node=second] [probe='+blocked+']'}));
  const flow=await api('workflows','POST',{graph},201);
  const run=await api('workflows/'+flow.id+'/runs','POST',undefined,201);
  await vi.waitFor(async()=>expect(await readFile(probe,'utf8')).toContain('"action":"start"'),{timeout:7000});
  await api('settings/clis','PUT',{cli:'claude',enabled:false});
  expect((await api('runs/'+run.id)).status).toBe('running');
  await writeFile(barrier,'release');
  await vi.waitFor(async()=>expect(await api('runs/'+run.id)).toMatchObject({
    status:'paused',reason:expect.stringContaining('CLI 已停用（claude）'),
  }),{timeout:7000});
  await expect(stat(blocked)).rejects.toMatchObject({code:'ENOENT'});
  await api('runs/'+run.id+'/continue','POST',{},422);
  await api('settings/clis','PUT',{cli:'claude',enabled:true});
  await api('runs/'+run.id+'/continue','POST',{});
  await vi.waitFor(async()=>expect((await api('runs/'+run.id)).status).toBe('done'),{timeout:7000});
  expect(await readFile(blocked,'utf8')).toContain('"action":"start"');
},22000);
