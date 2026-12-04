import { defineConfig } from 'vite';

// The Android app loads the bundle from a file-like origin, so all asset URLs must be relative.
export default defineConfig({
  base: './',
  // The app ships as one offline bundle, three.js included (about 550 kB); nothing is loaded on demand.
  build: { chunkSizeWarningLimit: 800 },
});
