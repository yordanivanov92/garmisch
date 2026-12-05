import { defineConfig } from 'vitest/config';

// Data-track tests (npm run test:data). Bake checks can take minutes, and the machine is shared,
// so the files run one after another in a single worker.
export default defineConfig({
  test: {
    include: ['tests/data/**/*.test.ts'],
    testTimeout: 600_000,
    pool: 'threads',
    fileParallelism: false,
    maxWorkers: 1,
  },
});
