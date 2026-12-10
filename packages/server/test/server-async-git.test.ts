import { hasLinuxProbeShim } from './platform-skips.js';
import { execFileSync } from 'node:child_process';
import { access, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { agent, api, connect, directory, event, initArtifactRepo, launch, linear, runStatus } from './server-fixture.js';

test.skipIf(!hasLinuxProbeShim)('HTTP and WebSocket continue while the worktree command is blocked',async()=>{
  await initArtifactRepo();
  await connect();
  const actual=execFileSync('which',['git'],{encoding:'utf8'}).trim();
  const reached=join(directory,'git-reached'), release=join(directory,'git-release');
  await writeFile(join(directory,'git'),`#!/bin/sh
case " $* " in
  *" worktree add "*)
    touch "$FAKE_FIXTURE_GIT_REACHED"
    while test ! -f "$FAKE_FIXTURE_GIT_RELEASE"; do sleep 0.02; done
    ;;
esac
exec "$FAKE_FIXTURE_REAL_GIT" "$@"
`,{mode:0o700});
  vi.stubEnv('FAKE_FIXTURE_REAL_GIT',actual);
  vi.stubEnv('FAKE_FIXTURE_GIT_REACHED',reached);
  vi.stubEnv('FAKE_FIXTURE_GIT_RELEASE',release);
  vi.stubEnv('PATH',directory+delimiter+process.env.PATH);
  const slow=await launch(linear('Slow git',agent('write','codex',{workspace:'worktree'})));
  try{
    await vi.waitFor(()=>access(reached),{timeout:6000});
    expect(await api('workflows')).toContainEqual(expect.objectContaining({id:slow.workflowId}));
    const quick=await launch(linear('No waiting for git',agent('read','codex',{permission:'read-only',workspace:'shared'})));
    await event(item=>item.type==='run'&&item.run.id===quick.id&&item.run.status==='done');
    expect((await api('runs/'+slow.id)).status).toBe('running');
  }finally{await writeFile(release,'released');}
  await runStatus(slow.id,'done');
},18000);
