import { expect, test } from 'vitest';
import { defaultFieldMap, fieldMapIssue, mappedMessage } from '../src/index.js';
import { agent, edge, end, workflow } from './fixtures.js';
import type { FieldMap } from '../src/index.js';

const from = agent('a', { fields: [
  { name: 'x', type: 'number' }, { name: 'y', type: 'number' }, { name: 's', type: 'string' },
  { name: 'u', type: 'boolean' }, { name: 'v', type: 'boolean' },
] });
const result = { x: 2, y: 4, s: 'str', u: true, v: false };

test('combines ordered output fields with reducers, arrays and object keys', () => {
  const map: FieldMap = {
    outputs: ['y', 's', 'x', 'u', 'v'], inputs: ['mean', 'list', 'object', 'some'],
    messageFields: [{ name: 'mean', type: 'number' }, { name: 'list', type: 'array' },
      { name: 'object', type: 'object' }, { name: 'some', type: 'boolean' }],
    links: [{ source: 'x', target: 'mean' }, { source: 'y', target: 'mean' },
      { source: 'x', target: 'list' }, { source: 's', target: 'list' },
      { source: 's', target: 'object', key: 'text' }, { source: 'u', target: 'some' }, { source: 'v', target: 'some' }],
    reducers: { mean: 'mean', some: 'any' },
  };
  const link = edge('a', 'end', { fieldMap: map }), graph = workflow([from, end], [link]);
  expect(mappedMessage(graph, link, result)).toEqual({ mean: 3, list: ['str', 2], object: { text: 'str' }, some: true });
  expect(() => mappedMessage(graph, link, { ...result, x: null })).toThrow(/类型不匹配/);
  map.reducers = { mean: 'any' };
  expect(fieldMapIssue(graph, link)).toContain('合并方式无效');
  map.reducers = {};
  map.links.push({ source: 'x', target: 'object', key: 'text' });
  expect(fieldMapIssue(graph, link)).toContain('重复');
});

test('derives a draft mapping from inputMap before direct source and bindings for handoff', () => {
  const to = agent('b', { inputs: [
    { name: 'num', type: 'number', source: 'a.x', first: true, rework: true },
    { name: 'handoff', type: 'object', source: 'var.incoming', first: true, rework: true },
  ] });
  const link = edge('a', 'b', { inputMap: { num: 'y' }, bindings: [{ source: 's', target: 'text' }] });
  const map = defaultFieldMap(link, from, to);
  expect(map.links).toEqual([{ source: 'y', target: 'num' }, { source: 's', target: 'handoff', key: 'text' }]);
});
