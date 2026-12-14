import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: [
      'apps/*/src/**/*.test.ts',
      'apps/api/evals/**/*.test.ts',
      'packages/*/src/**/*.test.ts',
    ],
    clearMocks: true,
  },
});
