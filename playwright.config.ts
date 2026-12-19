import { defineConfig } from '@playwright/test';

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
  workers: 1,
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
