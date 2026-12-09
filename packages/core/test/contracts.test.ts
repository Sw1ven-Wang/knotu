import { expect, test } from 'vitest';
import { ancestors, goalInput, hasInputSource, inputSources, matchesFieldType, protocolError, readInputs, schema, validFieldName } from '../src/index.js';
import { agent, edge, end, start, workflow } from './fixtures.js';

test('distinguishes JSON field types and rejects nonfinite contract values', () => {
  expect(matchesFieldType('array', [])).toBe(true);
  expect(matchesFieldType('object', [])).toBe(false);
  expect(matchesFieldType('object', null)).toBe(false);
  expect(matchesFieldType('object', {})).toBe(true);
  expect(matchesFieldType('number', Infinity)).toBe(false);
  expect(matchesFieldType('number', '1')).toBe(false);
  expect(matchesFieldType('boolean', false)).toBe(true);
  expect(matchesFieldType('string', '')).toBe(true);
  const node = agent('a', { fields: [{ name: 'score', type: 'number' }] });
  expect(protocolError(node, { score: 0 })).toBe('');
  expect(protocolError(node, Object.create({ score: 1 }))).toContain('score');
  expect(protocolError(node, null)).toContain('score');
  expect(schema(start).map(field => field.name)).toEqual(['output', 'score', 'round']);
});

test('accepts Unicode field names and rules out prototype names', () => {
  expect(validFieldName('来源_2')).toBe(true);
  for (const value of ['constructor', '__proto__', 'prototype', '1a', 'a.b', '', 'a'.repeat(65), null]) {
    expect(validFieldName(value)).toBe(false);
  }
});

test('catalogs direct and earlier sources and published variables even with cycles', () => {
  const a = agent('a', { fields: [{ name: 'result', type: 'string', publish: 'latest' }] });
  const b = agent('b');
  const graph = workflow([start, a, b, end], [edge('start', 'a'), edge('a', 'b'), edge('b', 'a'), edge('b', 'end')]);
  expect(ancestors(graph, 'b').map(node => node.id)).toEqual(['a', 'start']);
  const sources = inputSources(graph, b);
  expect(sources.get('a.result')?.earlier).toBe(false);
  expect(sources.get('start.output')?.earlier).toBe(true);
  expect(sources.get('var.latest')?.type).toBe('string');
  expect(hasInputSource(sources, goalInput())).toBe(true);
  expect(hasInputSource(sources, { ...goalInput(), type: 'array' })).toBe(false);
});

test('validates required phase, explicit overrides, and authoritative field maps', () => {
  const source = agent('a', { fields: [{ name: 'regular', type: 'string' }, { name: 'override', type: 'string' }] });
  const target = agent('b', { inputs: [goalInput(), { name: 'text', type: 'string', source: 'a.regular', first: false, rework: true }] });
  const link = edge('a', 'b', { inputMap: { text: 'override' } });
  const graph = workflow([source, target], [link]);
  const state = { 'var.goal': 'goal', 'a.regular': 'default', 'a.override': 'overridden', 'var.incoming': { text: 'mapped' } };
  expect(readInputs(graph, target, state, 1, link)).toEqual({ goal: 'goal', text: 'overridden' });
  expect(readInputs(graph, target, { 'var.goal': 'goal' }, 1, link)).toEqual({ goal: 'goal' });
  expect(() => readInputs(graph, target, { 'var.goal': 'goal' }, 2, link)).toThrow(/缺少必填输入 text/);
  link.fieldMap = { outputs: ['regular'], inputs: ['text'], links: [{ source: 'regular', target: 'text' }] };
  expect(readInputs(graph, target, state, 2, link)).toEqual({ goal: 'goal', text: 'mapped' });
  link.fieldMap.links = [];
  expect(() => readInputs(graph, target, state, 2, link)).toThrow(/连接该输入/);
});
