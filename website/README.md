# NexTrade website

*Navigate Markets. Discover Opportunities.*

The NexTrade app: a sign-in screen, then the Apps Script scanner in a native
workspace with Intraday, Swing, Results & news, IPOs, **My trades** and
**Stocks** views. It is an installable app (PWA): on a phone it can be added
to the home screen, opens full-screen like a native app, works offline for the
last-loaded screens, and receives push alerts when a trade reaches its target
or stop loss.

Live at **https://nextrade-in.web.app**. The old address
https://vinay-trade-desk.web.app forwards there.

The site contains no trading logic, no broker or paid-data credentials, and
does not place orders. Each user's stocks, trades and IPO applications live in
Cloud Firestore and are reached only through Apps Script.

## Files

```text
index.html             Sign-in screen, app layout, dialogs (trade, IPO, account)
styles.css             Look: NexTrade colours are the variables at the top and
                       in the "NexTrade brand" section
app.js                 All behaviour: sign-in, API calls, every screen
trade-check.js         Trade check maths (charges, sizing, net R:R, PASS/BLOCK
                       gate, loss limits, trailing stop), ported from the MIT
                       india-trading-skills pack; loaded before app.js and
                       tested by tests/trade-check.test.js
site-config.js         Name, tagline, Apps Script URL, Firebase web config
sw.js                  Service worker: offline cache + background push
manifest.webmanifest   Installed-app name, colours, icons, shortcuts
icons/                 App icons (from the NexTrade logo), logo-mark.png for
                       the header, signin-hero.jpg for the sign-in screen
```

## Change the name, tagline or backend URL

Edit `site-config.js`:

```javascript
brandName: 'NexTrade',
shortName: 'NexTrade',
tagline: 'Navigate Markets. Discover Opportunities.',
appUrl: 'https://script.google.com/macros/s/…/exec'
```

The name also appears in `index.html` (title, header wordmark, sign-in
screen) and in `manifest.webmanifest` (`name`, `short_name`) — change them
together.

## Publish (Firebase Hosting)

`firebase.json` defines two Hosting targets in project `vinay-trade-desk`:

| Target | Site | What it serves |
|---|---|---|
| `app` | `nextrade-in` | This folder |
| `legacy` | `vinay-trade-desk` | A permanent redirect to https://nextrade-in.web.app |

From the repository root (after `npx firebase-tools@13 login` once per
computer):

```text
npx firebase-tools@13 deploy --only hosting:app       publish the app
npx firebase-tools@13 deploy --only hosting:legacy    publish the redirect
```

Every file is served with `Cache-Control: no-cache`, so phones pick up a new
version on the next open. Bump `CACHE_VERSION` in `sw.js` when you want
installed copies to drop their offline cache at once.

## Sign-in (Firebase Authentication)

Users sign in with **Continue with Google** or an **email and password**
(with *Create an account*, email verification and *Forgot password?*). The
Firebase SDK (compat build 10.14.1 from gstatic) is loaded in `index.html`;
`initAuth` in `app.js` decides which screen to show.

One-time setup in the Firebase console (project vinay-trade-desk):

1. **Authentication → Get started.**
2. **Sign-in method:** enable **Email/Password** and **Google** (pick a
   support email for Google).
3. **Settings → Authorized domains:** add `nextrade-in.web.app` (and
   `localhost` for local testing).

The Google sign-in opens a pop-up; where pop-ups are blocked (some installed
apps), it falls back to a full-page redirect.

## How the website talks to Apps Script

Every call is a `POST` to the Apps Script web app (`doPost` → `AppApi.gs`)
with `{ action, idToken, … }`. `idToken` is the user's Firebase ID token;
Apps Script verifies it with Google (`userFromIdToken_` in `Users.gs`) and
acts only on that user's data. If a token is rejected the app refreshes it
once, and otherwise signs the user out.

The one public call is the IPO board (`GET ?page=ipos`), which holds no user
data.

After changing any `.gs` file, deploy a **new version** of the Apps Script web
app (see the root README), or these calls keep hitting the old code.

## Install it on your phone

The site must be opened over **https**.

- **Android (Chrome / Edge):** tap **Install app** in the header, or the
  browser menu → **Install app** / **Add to Home screen**.
- **iPhone / iPad (Safari):** tap **Share → Add to Home Screen**, and open the
  app from the Home Screen icon from then on; on iOS, push alerts only work in
  the installed app (iOS 16.4 or later).
- **Windows / Mac (Chrome / Edge):** click **Install app** in the header or
  the install icon in the address bar.

## Push alerts (Firebase Cloud Messaging)

Already set up for `vinay-trade-desk`: the web config is in `site-config.js`
and Apps Script holds the service-account key (Script Property
`FCM_SERVICE_ACCOUNT`). Each user turns alerts on per device: **My trades →
Turn on notifications → Allow**, then **Send test alert**.

Each device token is stored under that user's account; **Sign out** removes
the device, so a shared phone never shows the previous user's alerts. A device
that uninstalls the app or blocks notifications is removed automatically the
next time an alert is sent.

To use a new Firebase project instead: add a Web app in **Project settings →
General → Your apps** and copy its config into `firebase` in
`site-config.js`; create a service-account key (**Project settings → Service
accounts → Generate new private key**), give that account the roles *Firebase
Cloud Messaging Admin* and *Cloud Datastore User*, and paste the key JSON into
the sheet menu **📱 NexTrade app & alerts → Connect Firebase push**. Never put
that file in the website or in Git.

## The `functions/` folder

It holds the old Cloudflare Pages bridge for the public scanner feed. NexTrade
does not use it: the dashboard is per user now and needs a sign-in, and the
Apps Script deployment it calls was archived on 20 Dec 2026.

## Custom domain

A domain you own (for example `nextrade.in`) must be bought from a domain
registrar. Then add it in Firebase **Hosting → nextrade-in → Add custom
domain**, follow the DNS steps, and add it to **Authentication → Settings →
Authorized domains**.

## Privacy

The site contains only the public Apps Script URL and the public Firebase web
config. `firestore.rules` denies all browser access to the database, so the
web config cannot be used to read anyone's data. Do not add a broker API key,
Gemini key, service-account file, Telegram bot token, password, PIN or TOTP to
these static files. Secrets belong only in Apps Script Script Properties.
