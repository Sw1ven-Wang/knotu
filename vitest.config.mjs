import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    setupFiles: ['./packages/server/test/state-setup.ts'],
    ...(process.platform==='win32'?{testTimeout:15000,hookTimeout:20000}:{}),
  },
  resolve: { alias: { '@knotu/core': fileURLToPath(new URL('./packages/core/src/index.ts', import.meta.url)) } },
});
