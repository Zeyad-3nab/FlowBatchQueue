import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.spec.ts'],
    exclude: ['**/*.perf.spec.ts', '**/node_modules/**'],   // performance tests run only via `npm run perf` (AD-9)
    environment: 'node',
    setupFiles: ['src/test/setup.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/core/**'],
      exclude: ['**/*.spec.ts', 'src/core/types.ts', 'src/core/engine/events.ts'],   // type-only modules
      reporter: ['text'],
      // docs/implementation/acceptance-tests.md §14: core/ >= 95 % branch coverage
      thresholds: { branches: 95, statements: 95, functions: 95, lines: 95 },
    },
  },
});
