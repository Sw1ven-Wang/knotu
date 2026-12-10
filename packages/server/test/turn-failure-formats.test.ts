import { expect,test } from 'vitest';
import { classifyFailure,parseQuotaResetAt } from '../src/turn-failure.js';

test.each([
  ['5-hour limit reached ∙ resets 3pm',undefined],
  ["You've hit your limit · resets 3pm (Asia/Shanghai)",'2026-12-11T07:00:00.000Z'],
  ['usage limit reached|1797000000','2026-12-11T14:40:00.000Z'],
  ["You've hit your usage limit. Try again in 2 hours 15 minutes.",'2026-12-10T14:15:00.000Z'],
] as const)('detects quota reset in %s',(reason,expected)=>{
  const now=Date.parse('2026-12-10T12:00:00Z');
  expect(classifyFailure(reason)).toBe('quota_exhausted');
  const at=parseQuotaResetAt(reason,now)!;
  expect(at).toBeGreaterThan(now);
  if(expected)expect(new Date(at).toISOString()).toBe(expected);
});
