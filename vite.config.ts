import { defineConfig } from 'vite';

// The Android app loads the bundle from a file-like origin, so all asset URLs must be relative.
export default defineConfig({
  base: './',
});
