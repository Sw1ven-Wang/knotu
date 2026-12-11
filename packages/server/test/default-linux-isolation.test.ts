import { execFileSync } from 'node:child_process';
import { symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { dynamicTeamGraph } from '@knotu/core';
import { expect, test, vi } from 'vitest';
import { probeBwrap } from '../src/member-isolation.js';
import { agent, api, fixtureRoot, initArtifactRepo, launch, linear, runStatus } from './server-fixture.js';

type Status={id:string;status:string;summary:string};

test.skipIf(process.platform!=='linux')('reports the host isolation policy and runs a read-only step with it',async()=>{
  const isolated=Boolean(probeBwrap().outer);
  const result=await api('environment');
  expect(result.checks.find((check:Status)=>check.id==='host.outer-isolation')).toMatchObject(isolated?
    {status:'ok',summary:expect.stringContaining('Bubblewrap 外层')}:
    {status:'warn',summary:expect.stringMatching(/隔离|沙箱|Bubblewrap/)});

  const run=await launch(linear('默认 Linux 策略',agent('read','codex',{permission:'read-only'})));
  expect(await runStatus(run.id,'done')).toMatchObject({status:'done'});
});

test.skipIf(process.platform!=='linux')('explains degraded isolation and rejects writable teams without a namespace',async()=>{
  await initArtifactRepo();
  const git=execFileSync('/bin/sh',['-c','command -v git'],{encoding:'utf8'}).trim();
  await symlink(git,join(fixtureRoot,'git'));
  vi.stubEnv('PATH',fixtureRoot);
  expect(probeBwrap().outer).toBeUndefined();
  const environment=await api('environment?refresh=1');
  expect(environment.checks.find((check:Status)=>check.id==='host.outer-isolation')).toMatchObject({
    status:'warn',summary:expect.stringMatching(/隔离|沙箱|Bubblewrap/),
  });

  const run=await launch(linear('外层不可用',agent('read','codex',{permission:'read-only'})));
  expect(await runStatus(run.id,'done')).toMatchObject({status:'done'});

  const design=dynamicTeamGraph({goal:'修正样例',supervisor:'codex',reviewer:'antigravity',
    allowedClis:['codex'],limit:20,deliverable:'修复提交'});
  const saved=await api('workflows','POST',{graph:design},201);
  const blocked=await api('workflows/'+saved.id+'/runs','POST',undefined,422);
  expect(blocked.error).toMatch(/可写团队.*Bubblewrap/);
});
