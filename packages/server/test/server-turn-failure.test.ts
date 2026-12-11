import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { startServer } from '../src/server.js';
import { classifyFailure, parseQuotaResetAt, retryDelay } from '../src/turn-failure.js';
import { agent,api,app,channel,directory,fixtureRoot,launch,linear,replaceApp,runStatus,tool } from './server-fixture.js';

test('distinguishes quota, rate limits, and other CLI failures',()=>{
  expect(classifyFailure('HTTP 429: insufficient_quota')).toBe('quota_exhausted');
  expect(classifyFailure('HTTP 429: too many requests')).toBe('rate_limit');
  expect(classifyFailure('HTTP 503: overloaded')).toBe('rate_limit');
  expect(classifyFailure('HTTP 401: unauthorized')).toBe('authentication');
  expect(classifyFailure('connect ECONNRESET')).toBe('network');
  expect(classifyFailure('CLI timed out')).toBe('timeout');
  expect(classifyFailure('exited 7')).toBe('other');
  expect(classifyFailure('socket ETIMEDOUT')).toBe('timeout');
  expect(classifyFailure('HTTP 504: gateway timed out')).toBe('timeout');
  expect(classifyFailure('ECONNABORTED')).toBe('network');
  expect(classifyFailure('error at line 502')).toBe('other');
  const now=Date.parse('2026-12-10T12:00:00Z');
  expect(parseQuotaResetAt('quota exhausted, Retry-After: 120',now)).toBe(now+120000);
  expect(parseQuotaResetAt('quota exhausted, resets at 2026-12-10T13:00:00Z',now)).toBe(now+3600000);
  expect(parseQuotaResetAt('quota exhausted',now)).toBeUndefined();
  expect(classifyFailure("You've hit your limit · resets 3pm (Asia/Shanghai)")).toBe('quota_exhausted');
  expect(parseQuotaResetAt("You've hit your limit · resets 3pm (Asia/Shanghai)",now)).toBe(Date.parse('2026-12-11T07:00:00Z'));
  expect(parseQuotaResetAt('Claude AI usage limit reached|1796907600',now)).toBe(1796907600000);
  expect(parseQuotaResetAt('Codex usage limit. Try again in 2 hours 15 minutes.',now)).toBe(now+8100000);
  expect(classifyFailure('Antigravity RESOURCE_EXHAUSTED: daily model quota reached')).toBe('quota_exhausted');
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
  replaceApp(await startServer({workspace:directory,database:join(directory,'knotu.sqlite'),port:0,rateRetries:2,retryDelayMs:20}));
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

async function reopen(options:Partial<Parameters<typeof startServer>[0]>={}){
  await app.close();
  replaceApp(await startServer({workspace:directory,database:join(directory,'knotu.sqlite'),port:0,retryDelayMs:20,...options}));
}

test('delivers the same queued mail on both transient attempts',async()=>{
  await reopen();
  const mail=join(fixtureRoot,'mail.ndjson');
  const sender=agent('sender','codex',{prompt:'[node=sender] '+tool('knotu_send',{to:'receiver',body:'测试邮件正文'})});
  const receiver=agent('receiver','codex',{prompt:'[node=receiver] [retry-once='+join(fixtureRoot,'retry')+'] [mail-check='+mail+']'});
  const design=linear('邮件续试',sender,receiver);
  design.channels=[channel('sender','receiver',['message'])];
  const run=await launch(design);
  await runStatus(run.id,'done');
  expect((await readFile(mail,'utf8')).trim().split('\n')).toEqual(['true','true']);
  expect(app.store.db.prepare('SELECT status FROM mailbox WHERE run_id=?').all(run.id)).toEqual([{status:'delivered'}]);
});

test('pauses after a write and command event before a transient error',async()=>{
  await reopen();
  const probe=join(fixtureRoot,'effect.ndjson');
  const run=await launch(linear('保留写入现场',agent('writer','codex',{
    prompt:'[effect-before-limit] [probe='+probe+']',permission:'workspace-write',
  })));
  const paused=await runStatus(run.id,'paused');
  expect(paused.reason).toContain('已有副作用');
  expect(await readFile(join(directory,'effect.txt'),'utf8')).toBe('fixture output\n');
  expect((await readFile(probe,'utf8')).match(/"action":"start"/g)).toHaveLength(1);
});

test('retries a takeover before any side effect',async()=>{
  await reopen();
  const run=await launch(linear('接管续试',agent('worker','codex')));
  await runStatus(run.id,'done');
  const session=app.store.dispatches(run.id)[0].session_id;
  const turn=await api('sessions/'+session+'/takeover','POST',{prompt:'继续 [retry-once='+join(fixtureRoot,'takeover')+']'},202);
  await vi.waitFor(()=>expect(app.store.dispatch(turn.id)?.status).toBe('done'),{timeout:6500});
  expect((await api('runs/'+run.id+'/logs')).some((record:{title:string})=>record.title==='限流退避')).toBe(true);
});

test('automatically continues after a reported quota reset',async()=>{
  await reopen();
  const run=await launch(linear('额度重置',agent('worker','codex',{prompt:'[quota-once='+join(fixtureRoot,'quota')+']'})));
  const paused=await runStatus(run.id,'paused');
  expect(paused.quotaPaused).toBe(true);
  expect(paused.autoResumeAt).toBeGreaterThan(Date.now());
  const done=await runStatus(run.id,'done');
  expect(done.autoResumeAt).toBeNull();
});

test('persists cancellation and supports explicit scheduled continuation',async()=>{
  await reopen();
  const run=await launch(linear('取消等待',agent('worker','codex',{prompt:'[quota-once='+join(fixtureRoot,'quota')+']'})));
  const paused=await runStatus(run.id,'paused');
  await api('runs/'+run.id+'/auto-resume','POST',{at:null});
  await reopen();
  await new Promise(resolve=>setTimeout(resolve,Math.max(0,paused.autoResumeAt-Date.now())+250));
  expect(await api('runs/'+run.id)).toMatchObject({status:'paused',autoResumeAt:null});
  const at=Date.now()+900;
  expect(await api('runs/'+run.id+'/auto-resume','POST',{at})).toMatchObject({autoResumeAt:at});
  await reopen();
  await runStatus(run.id,'done');
},16000);

test('bounds exponential quota probes without a reported time',async()=>{
  await reopen({workspace:directory,quotaDelayMs:180,quotaProbes:2});
  const probe=join(fixtureRoot,'quota-probes.ndjson');
  const run=await launch(linear('逐次额度探测',agent('worker','codex',{
    prompt:'[quota-always] [probe='+probe+']',
  })));
  await vi.waitFor(async()=>{
    expect(await api('runs/'+run.id)).toMatchObject({status:'paused',autoResumeAt:null});
    expect((await readFile(probe,'utf8')).match(/"action":"start"/g)).toHaveLength(3);
  },{timeout:9500});
});

test.each([['codex','partial'],['claude','partial'],['antigravity','partial'],['codex','malformed']] as const)(
  'blocks writable %s replay after a %s event',async(cli,event)=>{
    await reopen();
    const probe=join(fixtureRoot,'partial-events.ndjson');
    const run=await launch(linear('有在途工具活动',agent('worker',cli,{
      prompt:'[interrupted-event='+event+'] [probe='+probe+']',
    })));
    const paused=await runStatus(run.id,'paused');
    expect(paused.reason).toContain('已有副作用');
    expect((await readFile(probe,'utf8')).match(/"action":"start"/g)).toHaveLength(1);
  },12000);

test('quota pause retries the same delegated task without waking the parent early',async()=>{
  await reopen();
  const lead=agent('lead','codex',{prompt:'[node=lead] '+tool('knotu_delegate',{to:'member',task:'检查材料'})});
  const member=agent('member','codex',{prompt:'[node=member] [quota-once='+join(fixtureRoot,'delegation')+']'});
  const design=linear('委托额度',lead);
  design.nodes.push(member);
  design.channels=[channel('lead','member')];
  const run=await launch(design);
  const paused=await runStatus(run.id,'paused');
  expect(paused.autoResumeAt).toBeGreaterThan(Date.now());
  expect(app.store.dispatches(run.id).filter(turn=>turn.turn_kind==='workflow')).toHaveLength(1);
  await runStatus(run.id,'done');
  const jobs=app.store.db.prepare('SELECT status FROM delegations WHERE run_id=?').all(run.id);
  expect(jobs).toEqual([{status:'done'}]);
  expect(app.store.dispatches(run.id).filter(turn=>turn.turn_kind==='delegate').map(turn=>turn.status)).toEqual(['failed','done']);
},15000);

test.each(['codex','claude','antigravity'] as const)('keeps a writable %s submission reminder paused without automatic replay',async cli=>{
  await reopen({quotaDelayMs:100});
  const probe=join(fixtureRoot,'write-reminder.ndjson');
  const run=await launch(linear('写入后缺少提交',agent('worker',cli,{
    prompt:'[write-before-reminder] [probe='+probe+']',
  })));
  const paused=await runStatus(run.id,'paused');
  expect(paused).toMatchObject({autoResumeAt:null,quotaPaused:false,reason:expect.stringContaining('已有副作用')});
  expect(app.store.dispatches(run.id)).toMatchObject([{side_effects:1,status:'waiting',wait_reason:'submission'}]);
  await api('runs/'+run.id+'/auto-resume','POST',{at:Date.now()+500},409);
  expect((await readFile(probe,'utf8')).match(/"action":"start"/g)).toHaveLength(2);
  expect(await readFile(join(directory,'effect.txt'),'utf8')).toBe('written once\n');
});
