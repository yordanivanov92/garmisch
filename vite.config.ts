import { readFileSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';

/**
 * The bundle is minified without comments, so the licences of the software it carries (three.js)
 * and the Android shell it runs in (Capacitor) ship as LICENSES.txt next to index.html.
 */
function licences(): Plugin {
  const parts: [string, string][] = [
    ['three.js', 'node_modules/three/LICENSE'],
    ['Capacitor', 'node_modules/@capacitor/android/LICENSE'],
  ];
  return {
    name: 'licences',
    apply: 'build',
    generateBundle() {
      const source = parts.map(([name, file]) => `${name}\n${'='.repeat(name.length)}\n\n${readFileSync(file, 'utf8').trim()}\n`)
        .join('\n\n');
      this.emitFile({ type: 'asset', fileName: 'LICENSES.txt', source });
    },
  };
}

// The Android app loads the bundle from a file-like origin, so all asset URLs must be relative.
export default defineConfig({
  base: './',
  plugins: [licences()],
  // The app ships as one offline bundle, three.js included (about 550 kB); nothing is loaded on demand.
  build: { chunkSizeWarningLimit: 800 },
  // opendata.dwd.de sends no CORS headers: on the phone it goes through native HTTP, in the dev server through here.
  server: {
    proxy: { '/dwd': { target: 'https://opendata.dwd.de', changeOrigin: true, rewrite: (path) => path.replace(/^\/dwd/, '') } },
  },
});
