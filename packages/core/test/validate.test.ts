import { expect, test } from 'vitest';
import { validateGraph } from '../src/index.js';
import { agent, edge, end, start, workflow } from './fixtures.js';

test('accepts connected workflow and allows editing a disconnected canvas', () => {
  const a = agent('a');
  const graph = workflow([start, a, end], [edge('start', 'a'), edge('a', 'end')]);
  expect(validateGraph(graph)).toEqual([]);
  graph.edges.pop();
  expect(validateGraph(graph).map(issue => issue.code)).toEqual(['undeliverable', 'undeliverable', 'unreachable']);
  expect(validateGraph(graph, { connected: false })).toEqual([]);
});

test('reports invalid deliveries, inputs, phase rules, bindings, overrides and endpoints', () => {
  const a = agent('a', { inputs: [{ name: 'missing', source: 'a.absent', type: 'number', first: true, rework: true }] });
  const graph = workflow([start, a, { ...end, type: 'end', deliver: 'a.absent' }], [
    edge('start', 'a', { phases: { first: { op: 'always' }, rework: { op: 'custom', expr: 'unknown' } },
      bindings: [{ source: 'invalid', target: 'input' }], inputMap: { missing: 'output' } }),
    edge('a', 'end', { fieldMap: { outputs: ['absent'], inputs: [], links: [], messageFields: [] } }),
    edge('gone', 'end'),
  ]);
  expect(validateGraph(graph).map(issue => issue.code)).toEqual([
    'delivery', 'input', 'condition', 'binding', 'input-map', 'field-map', 'endpoint',
  ]);
  expect(validateGraph(workflow([a], [])).map(issue => issue.code)).toEqual(['input', 'start', 'end']);
});
