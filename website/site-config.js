/* Change these values before deploying the branded site.
 * `self` (not `window`) so the service worker can read this file too. */
self.SITE_CONFIG = Object.freeze({
  brandName: 'Vinay Trade Desk',
  shortName: 'VTD',
  appUrl: 'https://script.google.com/macros/s/AKfycbwG9TAEJQylzyJY6Osw_lUBWrkXX053zWoQF4CelS3OMfr9V3jCF4VRji8POxkl37TB/exec',
  suggestedFreeAddress: 'vinay-trade-desk.web.app',

  /* Where the IPO "Apply" button sends you. Applying needs your UPI mandate,
   * so it happens in your broker's app or site; change this to your broker's
   * IPO page. */
  ipoBrokerName: 'Upstox',
  ipoApplyUrl: 'https://upstox.com/ipo/',

  /* Phone push alerts (optional). Paste the web-app config from Firebase:
   * Project settings > General > Your apps > Web app > SDK setup and config.
   * These values are public identifiers, not secrets. Leave apiKey blank to
   * keep push off; email / Telegram alerts still work. */
  firebase: Object.freeze({
    apiKey: 'AIzaSyDEEdEDvPyIJIsbSvT7ZbU-Ay0yAcLyONY',
    authDomain: 'vinay-trade-desk.firebaseapp.com',
    projectId: 'vinay-trade-desk',
    storageBucket: 'vinay-trade-desk.firebasestorage.app',
    messagingSenderId: '754725642301',
    appId: '1:754725642301:web:a3f3a30ce4fc950c7e4a54'
  }),
  /* Optional. Blank uses Firebase's built-in web-push key, which is fine.
   * To use your own: Project settings > Cloud Messaging > Web Push
   * certificates > Key pair. */
  pushVapidKey: ''
});
