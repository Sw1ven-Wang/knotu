import { expect, test } from 'vitest';
import { invocation } from '../src/runner.js';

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
