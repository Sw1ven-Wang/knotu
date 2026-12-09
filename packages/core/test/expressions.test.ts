import { expect, test } from 'vitest';
import { compileCondition } from '../src/index.js';
import type { Field } from '../src/index.js';

const fields: Field[] = [
  { name: '数字', type: 'number' }, { name: 'approved', type: 'boolean' },
  { name: 'text', type: 'string' }, { name: 'items', type: 'array' },
];
const output = { 数字: -1.5, approved: false, text: '带"引号', items: [1, 'x'] };

test.each([
  ['out.数字 > -2 && out.数字 >= -1.5 && out.数字 < 0 && out.数字 <= -1.5', true],
  ['!out.approved && out.数字 != 0 && round == 2', true],
  ['true || false && false', true],
  ['(true || false) && false', false],
  ['contains(out.text, "带\\"") && length(out.text) == 4', true],
  ['contains(out.items, 1) && length(out.items) == 2', true],
  ['contains(out.items, "1")', false],
  ['false && out.text == "unreachable"', false],
])('evaluates %s', (expression, result) => {
  expect(compileCondition(expression, fields)({ round: 2, output })).toBe(result);
});

test.each(['', 'out.missing == 1', 'out.数字 == "1"', 'out.数字', 'contains(1, 2)',
  'length(out.text)', 'true == []', 'true; globalThis', 'true false',
  'constructor("return true")', 'x'.repeat(1601), '!'.repeat(321) + 'true',
])('rejects invalid expression %s', expression => {
  expect(() => compileCondition(expression, fields)).toThrow();
});

test('checks missing runtime fields and short circuits', () => {
  const read = compileCondition('round == 1 || out.approved', fields);
  expect(read({ round: 1, output: {} })).toBe(true);
  expect(() => read({ round: 2, output: {} })).toThrow(/approved/);
  expect(() => read({ round: 2, output: { approved: null } })).toThrow(/approved/);
});
