import { expect, test } from 'vitest';
import { invocation } from '../src/runner.js';
import { hasPosixFileModes } from './platform-skips.js';

test('pins fresh and resumed Codex permissions via per-invocation overrides', () => {
  for (const session of [undefined, 'session-001']) {
    for (const permission of ['read-only','workspace-write'] as const) {
      const {args}=invocation('codex','prompt','output',false,session,[],permission);
      expect(args).toContain('sandbox_mode='+JSON.stringify(permission));
      expect(args).toContain('approval_policy="never"');
      expect(args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
    }
    expect(invocation('codex','prompt','output',false,session,[],'full').args)
      .toContain('--dangerously-bypass-approvals-and-sandbox');
  }
});

test('only explicit full permissions bypass the Claude and Antigravity modes', () => {
  expect(invocation('claude','prompt','output').args).toContain('acceptEdits');
  expect(invocation('claude','prompt','output',false,undefined,[],'read-only').args)
    .toEqual(expect.arrayContaining(['dontAsk','--tools','Read,Glob,Grep,LS']));
  expect(invocation('claude','prompt','output',false,undefined,[],'full').args)
    .toContain('--dangerously-skip-permissions');
  expect(invocation('antigravity','prompt','output').args)
    .toEqual(expect.arrayContaining(['accept-edits','--sandbox']));
  expect(invocation('antigravity','prompt','output',false,undefined,[],'read-only').args)
    .toEqual(expect.arrayContaining(['plan','--sandbox']));
  expect(invocation('antigravity','prompt','output',false,undefined,[],'full').args)
    .toContain('--dangerously-skip-permissions');
});

test('Claude passes large settings as a private temporary file and removes it after the turn',async()=>{
  const {mkdtemp,readFile,rm,writeFile,access}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const {makeAdapter}=await import('../src/runner.js');
  const {vi}=await import('vitest');
  const workspace=await mkdtemp(join(tmpdir(),'knotu-claude-settings-'));
  try{
    const executable=join(workspace,'claude.mjs');
    await writeFile(executable,`
      import {readFileSync,statSync,writeFileSync} from 'node:fs';
      const path=process.argv[process.argv.indexOf('--settings')+1],settings=JSON.parse(readFileSync(path,'utf8'));
      writeFileSync('proof.json',JSON.stringify({path,mode:statSync(path).mode&511,paths:settings.sandbox.filesystem.denyRead.length,
        example:settings.permissions.deny[0]}));
      console.log(JSON.stringify({type:'result',subtype:'success',result:'{}'}));
    `);
    vi.stubEnv('KNOTU_TEST_CLI_CLAUDE',executable);
    const denyRead=Array.from({length:1500},(_,i)=>'C:\\work\\retained\\'+i);
    for await(const _event of makeAdapter('claude',workspace).startTurn({cwd:workspace,prompt:'hello',env:{},
      permission:'workspace-write',denyRead,signal:new AbortController().signal})) { /* Drain the turn. */ }
    const proof=JSON.parse(await readFile(join(workspace,'proof.json'),'utf8'));
    expect(proof.path).toMatch(/claude-settings\.json$/);
    if(hasPosixFileModes)expect(proof.mode).toBe(0o600);
    expect(proof.paths).toBe(1500);
    expect(proof.example).toBe('Read(//C:/work/retained/0)');
    await expect(access(proof.path)).rejects.toMatchObject({code:'ENOENT'});
  }finally{vi.unstubAllEnvs();await rm(workspace,{recursive:true,force:true});}
});

test('labels the effective outer HOME policy without changing native permission fallback',async()=>{
  const {homeIsolationStatus,homeIsolationMessage,probeBwrap}=await import('../src/member-isolation.js');
  const nonLinux=probeBwrap({},'darwin');
  expect(homeIsolationStatus('claude','read-only',true,nonLinux)).toBe('no-outer');
  expect(homeIsolationMessage('no-outer')).toContain('CLI 自身沙箱');
  const outerOnly={outer:'/fixture/bwrap',nested:false};
  expect(homeIsolationStatus('claude','workspace-write',true,outerOnly)).toBe('no-nested');
  expect(homeIsolationStatus('claude','workspace-write-no-shell',true,outerOnly)).toBe('isolated');
  expect(homeIsolationStatus('claude','read-only',true,outerOnly)).toBe('read-only');
  expect(homeIsolationStatus('codex','workspace-write',false,outerOnly)).toBe('disabled');
  expect(homeIsolationStatus('codex','full',true,outerOnly)).toBe('full');
});
