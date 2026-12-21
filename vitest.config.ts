import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/unit/**/*.test.ts'],
    globalSetup: ['tests/unit/globalSetup.ts'],
    // Every core (the default leaves one for the main process, which waits): the gate runs vitest alone, before the e2e.
    maxWorkers: '100%',
  },
});
