const { withAndroidManifest } = require('expo/config-plugins');

/**
 * Enables android:usesCleartextTraffic="true" so SiDrip can poll
 * local xDrip+ HTTP server (http://127.0.0.1:17580) on Android 9+.
 * Zero extra npm packages required.
 */
module.exports = function withCleartextTraffic(config) {
  return withAndroidManifest(config, (cfg) => {
    const app = cfg.modResults.manifest.application?.[0];
    if (app && app.$) {
      app.$['android:usesCleartextTraffic'] = 'true';
    }
    return cfg;
  });
};
