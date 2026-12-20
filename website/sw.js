/* NexTrade service worker.
 *
 * 1. Makes the site an installable app that opens offline (the app shell is
 *    cached; market data and trades always come from the network).
 * 2. Receives Firebase Cloud Messaging pushes while the app is closed and
 *    shows them as phone notifications.
 *
 * Bump CACHE_VERSION when you want every installed copy to drop its cache. */

var CACHE_VERSION = 'nxt-shell-v2';
var APP_SHELL = [
  './',
  'index.html',
  'styles.css',
  'trade-check.js',
  'app.js',
  'site-config.js',
  'manifest.webmanifest',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/badge-72.png',
  'icons/logo-mark.png',
  'icons/signin-hero.jpg'
];
var FIREBASE_VERSION = '10.14.1';

importScripts('site-config.js');

(function setUpPush() {
  var config = self.SITE_CONFIG || {};
  var firebaseConfig = config.firebase || {};
  if (!firebaseConfig.apiKey || !firebaseConfig.projectId ||
      !firebaseConfig.messagingSenderId || !firebaseConfig.appId) {
    return; // push not configured; the offline app shell still works
  }
  try {
    var base = 'https://www.gstatic.com/firebasejs/' + FIREBASE_VERSION + '/';
    importScripts(base + 'firebase-app-compat.js', base + 'firebase-messaging-compat.js');
    self.firebase.initializeApp(Object.assign({}, firebaseConfig));
    // With a `notification` payload (what Apps Script sends), the Firebase
    // SDK shows the notification itself when no app window is visible.
    self.firebase.messaging();
  } catch (error) {
    // Firebase could not load (offline at install time). Push resumes after
    // the next service-worker update.
  }
}());

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE_VERSION)
      .then(function (cache) { return cache.addAll(APP_SHELL); })
      .then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (key) {
        return (key.indexOf('vtd-') === 0 || key.indexOf('nxt-') === 0) && key !== CACHE_VERSION;
      }).map(function (key) { return caches.delete(key); }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener('fetch', function (event) {
  var request = event.request;
  if (request.method !== 'GET') return;
  var url = new URL(request.url);

  if (url.origin === self.location.origin) {
    if (url.pathname.indexOf('/api/') === 0) return; // live scanner data
    event.respondWith(networkFirst(request));
    return;
  }
  // Versioned CDN files (icons library, Firebase SDK) never change.
  if (url.hostname === 'unpkg.com' || url.hostname === 'www.gstatic.com') {
    event.respondWith(cacheFirst(request));
  }
  // Everything else (Apps Script, market data) goes straight to the network.
});

/* Fresh files when online, the cached copy when offline. */
function networkFirst(request) {
  return fetch(request).then(function (response) {
    if (response && response.ok) {
      var copy = response.clone();
      caches.open(CACHE_VERSION).then(function (cache) { cache.put(request, copy); });
    }
    return response;
  }).catch(function () {
    return caches.match(request, { ignoreSearch: true }).then(function (hit) {
      if (hit) return hit;
      if (request.mode === 'navigate') return caches.match('index.html');
      return Response.error();
    });
  });
}

function cacheFirst(request) {
  return caches.match(request).then(function (hit) {
    if (hit) return hit;
    return fetch(request).then(function (response) {
      if (response && (response.ok || response.type === 'opaque')) {
        var copy = response.clone();
        caches.open(CACHE_VERSION).then(function (cache) { cache.put(request, copy); });
      }
      return response;
    });
  });
}

/* Taps on notifications the page showed itself (alerts that arrived while
 * the app was open). Firebase handles taps on its own notifications. */
self.addEventListener('notificationclick', function (event) {
  var data = event.notification.data || {};
  if (data.FCM_MSG) return;
  event.notification.close();
  var target = data.url || './#trades';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (windows) {
      for (var i = 0; i < windows.length; i++) {
        var client = windows[i];
        if ('focus' in client) {
          if ('navigate' in client) client.navigate(target).catch(function () {});
          return client.focus();
        }
      }
      return self.clients.openWindow(target);
    })
  );
});
