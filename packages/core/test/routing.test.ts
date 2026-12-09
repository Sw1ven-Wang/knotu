import { expect, test } from 'vitest';
import { bindings, conditionIssue, describe, envelope, phaseRule, routeMatches } from '../src/index.js';
import type { Condition, Data } from '../src/index.js';
import { agent, edge, end, workflow } from './fixtures.js';

const node = agent('a', { fields: [
  { name: 'approved', type: 'boolean' }, { name: 'score', type: 'number' }, { name: 'output', type: 'string' },
] });
const graph = workflow([node, end], []);
const data: Data = { score: 4, approved: true, output: '结果' };
const routes: [Condition, boolean][] = [
  [{ op: 'always' }, true], [{ op: 'never' }, false],
  [{ op: 'equals', field: 'approved', value: 'true' }, true],
  [{ op: 'gte', value: '4' }, true], [{ op: 'lt', value: '4' }, false],
  [{ op: 'contains', value: '果' }, true], [{ op: 'round', value: '2' }, false],
  [{ op: 'custom', expr: 'out.score >= 4 && out.approved' }, true],
];

test.each(routes)('evaluates routing condition %o', (rule, taken) => {
  expect(routeMatches(graph, edge('a', 'end', rule), data, 1)).toBe(taken);
  expect(conditionIssue(node, rule)).toBe('');
});

test('selects first and rework rules independently and describes them', () => {
  const link = edge('a', 'end', { phases: { first: { op: 'never' }, rework: { op: 'round', value: '2' } } });
  expect(routeMatches(graph, link, data, 1)).toBe(false);
  expect(routeMatches(graph, link, data, 2)).toBe(true);
  expect(describe(phaseRule(link, 'rework'))).toBe('轮次 ≥ 2');
  expect(conditionIssue(node, { op: 'round', value: '0' })).toContain('正整数');
  expect(conditionIssue(node, { op: 'gte', field: 'approved', value: '8' })).toContain('数字');
  expect(conditionIssue(node, { op: 'equals', field: 'approved', value: 'yes' })).toContain('不匹配');
  expect(conditionIssue(node, { op: 'custom', expr: 'out.unknown' })).toContain('unknown');
});

test('binding defaults, explicit renames, missing outputs, and field-map precedence', () => {
  const link = edge('a', 'end');
  expect(bindings(graph, link).map(binding => binding.source)).toEqual(['approved', 'score', 'output']);
  link.bindings = [{ source: 'output', target: 'renamed' }];
  expect(envelope(graph, link, data).fields).toEqual({ renamed: '结果' });
  expect(() => envelope(graph, link, {})).toThrow(/缺少约定字段 output/);
  link.inputMap = { ignored: 'score' };
  link.fieldMap = { outputs: ['output'], inputs: ['message'], links: [{ source: 'output', target: 'message' }],
    messageFields: [{ name: 'message', type: 'string' }] };
  expect(envelope(graph, link, data).fields).toEqual({ message: '结果' });
});

test('condition validation safely diagnoses untyped values from external graphs', () => {
  expect(conditionIssue(node, { op: 'gte', value: 80 } as unknown as Condition)).toBe('');
  expect(conditionIssue(node, { op: 'gte', value: null } as unknown as Condition)).toContain('数字');
});
