import { expect, test } from 'vitest';
import { packageName } from '../src/index.js';

test('exports the core package name', () => {
  expect(packageName).toBe('@weave/core');
});
