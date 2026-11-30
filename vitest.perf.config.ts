import { defineConfig } from 'vitest/config';

/** Performance suite only (AD-9): `npm run perf`. Never retries; failures are reported as measured. */
export default defineConfig({
  test: {
    include: ['src/**/*.perf.spec.ts'],
    environment: 'node',
    setupFiles: ['src/test/setup.ts'],
    retry: 0,
    fileParallelism: false,
  },
});
