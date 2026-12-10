import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { startServer } from '../src/server.js';
import { classifyFailure, retryDelay } from '../src/turn-failure.js';
import { agent, app, directory, launch, linear, replaceApp, runStatus } from './server-fixture.js';

test('distinguishes quota, rate limits, and other CLI failures',()=>{
  expect(classifyFailure('HTTP 429: insufficient_quota')).toBe('quota_exhausted');
  expect(classifyFailure('HTTP 429: too many requests')).toBe('rate_limit');
  expect(classifyFailure('HTTP 503: overloaded')).toBe('rate_limit');
  expect(classifyFailure('HTTP 401: unauthorized')).toBe('authentication');
  expect(classifyFailure('connect ECONNRESET')).toBe('network');
  expect(classifyFailure('CLI timed out')).toBe('timeout');
  expect(classifyFailure('exited 7')).toBe('other');
});

test('caps cumulative rate backoff at thirty seconds even with a large base delay',()=>{
  let total=0;
  const delays=Array.from({length:6},(_,attempt)=>{
    const wait=retryDelay(12000,attempt,total);
    total+=wait;
    return wait;
  });
  expect(delays).toEqual([12000,18000,0,0,0,0]);
  expect(retryDelay(60000,0,0)).toBe(30000);
});

test.each([
  ['temporary limit','[rate-limit]',3,/限流/],
  ['hard failure','',1,/fake failure/],
])('bounds retries for %s',async(_name,flag,attempts,reason)=>{
  await app.close();
  replaceApp(await startServer({workspace:directory,database:join(directory,'weave.sqlite'),port:0,rateRetries:2,retryDelayMs:20}));
  const probe=join(directory,'attempts');
  const run=await launch(linear('Attempt',agent('a','codex',{prompt:
    '[node=a] '+flag+' [fail-until='+join(directory,'never-create')+'] [probe='+probe+']',
  })));
  const finished=await runStatus(run.id,'paused');
  expect(finished.reason).toMatch(reason);
  expect(finished.records.filter((log:{title:string})=>log.title==='限流退避')).toHaveLength(attempts-1);
  const calls=(await readFile(probe,'utf8')).trim().split('\n').map(line=>JSON.parse(line).action);
  expect(calls.filter(action=>action==='start')).toHaveLength(attempts);
},16000);

test.each([
  [1,0,'超出等候时间上限'],
  [5,1,'长时间没有输出'],
])('enforces total and idle limits independently (%s, %s)',async(timeoutSeconds,idleTimeoutSeconds,reason)=>{
  const run=await launch(linear('Timeout',agent('a','codex',{prompt:'[delay=8000]',timeoutSeconds,idleTimeoutSeconds})));
  expect((await runStatus(run.id,'paused')).reason).toContain(reason);
},16000);
