import { defineConfig } from 'vitest/config';

// Data-track tests (npm run test:data). Bake checks can take minutes, and the machine is shared,
// so the files run one after another in a single worker. A child process rather than a worker thread: geotiff's
// web-worker dependency takes any worker thread for one of its own and fails on import.
export default defineConfig({
  test: {
    include: ['tests/data/**/*.test.ts'],
    testTimeout: 600_000,
    pool: 'forks',
    fileParallelism: false,
    maxWorkers: 1,
  },
});
