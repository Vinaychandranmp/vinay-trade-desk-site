/* NexTrade site settings.
 * `self` (not `window`) so the service worker can read this file too. */
self.SITE_CONFIG = Object.freeze({
  brandName: 'NexTrade',
  shortName: 'NexTrade',
  tagline: 'Navigate Markets. Discover Opportunities.',
  /* The Apps Script backend (Deploy > Manage deployments > Web app URL).
   * Every request carries the signed-in user's Firebase ID token. */
  appUrl: 'https://script.google.com/macros/s/AKfycbxHsBE95AkpQ82YbYW2eaPppZMmKiLAl7P2mgMUs0chfiO6_tTk6XtSubMtE0xUNXrJ/exec',
  suggestedFreeAddress: 'nextrade-in.web.app',

  /* Where the IPO "Apply" button sends you. Applying needs your UPI mandate,
   * so it happens in your broker's app or site; change this to your broker's
   * IPO page. */
  ipoBrokerName: 'Upstox',
  ipoApplyUrl: 'https://upstox.com/ipo/',

  /* Firebase web-app config: sign-in (Google and email) and phone push.
   * Project settings > General > Your apps > Web app > SDK setup and config.
   * These values are public identifiers, not secrets; Firestore rules deny
   * all browser access, so only the Apps Script backend reads user data. */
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
