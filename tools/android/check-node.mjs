// First step of `npm run android:build`: the Capacitor 9 command-line tool needs Node 24 or newer.
// Failing here saves running the whole web build first.
const major = Number(process.versions.node.split('.')[0]);
if (major < 24) {
  console.error(`npm run android:build needs Node 24 or newer (Capacitor 9 requires it); this is Node ${process.version}.`);
  console.error('See tools/android/README.md.');
  process.exit(1);
}
