import { defineConfig } from '@playwright/test';

// Which set to run:
// - npm run test:gate (about 30 min at most): on every change, fix round and merge. tsc, vitest, then the e2e tests in
//   portrait, without the release-only ones (tagged FULL in helpers.ts: sweeps over more cameras, densities and
//   qualities of what the gate already runs, and the slowest sign-offs).
// - npm run test:full (about 80 min): for each APK and each stage's final review. tsc, vitest, then every e2e test in
//   both projects (landscape leaves out the tests tagged ASPECT_FREE, whose outcome cannot depend on the page's shape).
// A new spec or test is in the gate unless it is tagged FULL. Both use 4 workers (E2E_WORKERS overrides): the whole
// machine, so no other browser test job may run meanwhile.

/** Port of the preview server; set E2E_PORT to run beside another checkout's tests. Empty or not a port: 4173. */
const requestedPort = /^\d+$/.test(process.env.E2E_PORT ?? '') ? Number(process.env.E2E_PORT) : 0;
const PORT = requestedPort > 0 && requestedPort < 65536 ? requestedPort : 4173;

// Headless Chromium renders WebGL in software here: about a second a frame. Tests use ?still=1
// and render on demand through window.__garmisch.frame().
export default defineConfig({
  testDir: 'tests/e2e',
  globalSetup: './tests/e2e/globalSetup.ts',
  // Review screenshots are made on request only: REVIEW_DIR=<dir> npx playwright test review --trace off
  testIgnore: process.env.REVIEW_DIR ? [] : ['**/review.spec.ts'],
  // Spec files whose tests each have a page of their own run them in parallel (describe.configure); the tests that
  // share a map page run one after another in one worker, file by file, and the other tests of those files (pages of
  // their own) in parallel.
  workers: /^\d+$/.test(process.env.E2E_WORKERS ?? '') ? Number(process.env.E2E_WORKERS) : 4,
  timeout: 180_000,
  expect: { timeout: 60_000 },
  reporter: 'list',
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: 'off',
    deviceScaleFactor: 1,
    launchOptions: { args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] },
  },
  projects: [
    { name: 'portrait', use: { viewport: { width: 412, height: 915 } } },
    // Tests tagged ASPECT_FREE (helpers.ts) check nothing that reads the viewport; each says why. Portrait runs them.
    { name: 'landscape', use: { viewport: { width: 915, height: 412 } }, grepInvert: /@aspect-free/ },
  ],
  webServer: {
    command: `npm run build && npx vite preview --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}`,
    reuseExistingServer: false,
    timeout: 180_000,
  },
});
