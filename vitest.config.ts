import { defineConfig } from 'vitest/config';
import { existsSync } from 'fs';
import { resolve } from 'path';

const zodCjs = resolve(__dirname, './sdk/ts/node_modules/zod/index.cjs');
const zodLib = resolve(__dirname, './sdk/ts/node_modules/zod/lib/index.mjs');
const zodAlias = existsSync(zodCjs)
  ? zodCjs
  : existsSync(zodLib)
    ? zodLib
    : resolve(__dirname, './sdk/ts/node_modules/zod');

export default defineConfig({
  css: {
    postcss: {},
  },
  test: {
    globals: true,
    environment: 'node',
    include: [
      'worker/**/tests/**/*.test.ts',
      'sdk/ts/tests/**/*.test.ts',
      'tests/**/*.test.ts',
    ],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html', 'lcov'],
      reportsDirectory: './coverage',
    },
    testTimeout: 10000,
  },
  resolve: {
    alias: {
      '@pai/email-shared': resolve(__dirname, './worker/shared/src'),
      'zod': zodAlias,
      'react': resolve(__dirname, './sdk/ts/node_modules/react'),
    },
  },
});