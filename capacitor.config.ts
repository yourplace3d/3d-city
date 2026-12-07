import type { CapacitorConfig } from '@capacitor/cli';

// The iPhone app: the same web build (dist/) inside a native window.
// A test app id, so the final one stays open: an id is permanent once registered with Apple.
const config: CapacitorConfig = {
  appId: 'net.yourplace3d.yourplace.test',
  appName: 'Your Place',
  webDir: 'dist',
};

export default config;
