import { readFile } from 'node:fs/promises';
import { expect, test } from 'vitest';
import { streamEvents } from '../src/cli-events.js';

test.each(['codex','claude','antigravity'] as const)('replays %s native protocol frames without a model call',async cli=>{
  const source=await readFile(new URL('./fixtures/protocol/'+cli+'.jsonl',import.meta.url),'utf8');
  const decoder=streamEvents(cli);
  const frames=source.trim().split('\n').map(line=>decoder.accept(JSON.parse(line)));
  const events=frames.flatMap(frame=>frame.events).concat(decoder.flush());
  expect(events[0]).toEqual({kind:'session',cliSessionId:'fixture-'+cli});
  expect(events.at(-1)).toEqual({kind:'turn_end',ok:true});
  expect(events.some(event=>event.kind==='usage')).toBe(true);
  expect(frames.map(frame=>frame.answer).filter(Boolean)).toContain('协议回放');
  if(cli==='antigravity')expect(events.filter(event=>event.kind==='message')).toEqual([{kind:'message',text:'协议回放'}]);
  expect(frames.every(frame=>!frame.failure)).toBe(true);
});
