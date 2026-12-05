import type { CapacitorConfig } from '@capacitor/cli';

// Android shell around the web build in dist/. The app needs no network at run time: everything,
// map data included, is packed into the APK and served from https://localhost inside the WebView.
const config: CapacitorConfig = {
  appId: 'de.garmisch.map3d',
  appName: 'Garmisch 3D',
  webDir: 'dist',
  // Dark blue behind the WebView, so nothing flashes white before the first frame.
  backgroundColor: '#0b2545',
  android: {
    // The page sets the viewport itself (user-scalable=no); keep the WebView's own zoom off too.
    zoomEnabled: false,
  },
  plugins: {
    // The page asks for viewport-fit=cover: the map runs under the display cut-out and the page keeps
    // its controls clear of it with env(safe-area-inset-*). Saying so up front avoids a layout jump.
    SystemBars: { initialViewportFitValueHint: 'cover' },
  },
};

export default config;
