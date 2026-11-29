# Vinay Trade Desk Website

This separate branded website displays the Apps Script scanner in a native
workspace with Intraday, Swing, Results & news, **My trades** and **Stocks**
views. It is an installable app (PWA): on a phone it can be added to the home
screen, opens full-screen like a native app, works offline for the last-loaded
screens, and can receive push alerts when one of your trades reaches its
target or stop loss.

It does not contain broker, Gemini, or paid-data credentials and does not send
orders; the scanner, your stock list and your trades all live in Apps Script
and the Google Sheet.

## Change the name or dashboard URL

Open `site-config.js` and edit:

```javascript
brandName: 'Vinay Trade Desk',
shortName: 'VTD',
appUrl: 'YOUR_APPS_SCRIPT_EXEC_URL'
```

The installed app's name and colours come from `manifest.webmanifest`; edit
`name` / `short_name` there too if you rename the site.

## Keep the full project in one Git repository

```text
apps-script/       Google Apps Script source (.gs, .html, appsscript.json)
website/           Public branded website (the PWA)
functions/         Cloudflare Pages API bridge for the scanner (Cloudflare only)
firebase.json      Firebase Hosting configuration
Trading.md         Project history and change record
README.md          Project documentation
```

Both hosts publish only `website/`. The Apps Script source remains in Git for
backup and version history, but it is not served publicly.

## Publish free with Firebase Hosting

**Already set up:** project `vinay-trade-desk`, live at
https://vinay-trade-desk.web.app. To publish a change, run this from the
repository root (after `npx firebase-tools@13 login` once per computer):

```text
npx firebase-tools@13 deploy --only hosting
```

To set up hosting for a different copy from scratch (Firebase Hosting's free
Spark plan is enough; you need Node.js installed once):

1. Create a project at https://console.firebase.google.com (Analytics is not
   needed). Note its **project ID**, for example `vinay-trade-desk`.
2. In a terminal at the repository root:

   ```text
   npm install -g firebase-tools
   firebase login
   firebase use --add          (pick your project, alias: default)
   firebase deploy --only hosting
   ```

3. Firebase prints the address, for example
   `https://vinay-trade-desk.web.app`. Open it on your phone.

`firebase.json` already points Hosting at `website/` and serves every file with
`Cache-Control: no-cache`, so phones pick up a new version on the next open.
`firebase use --add` writes `.firebaserc`; commit it so the project ID is
remembered.

To redeploy after a change, run `firebase deploy --only hosting` again. For
automatic deploys on every push to GitHub, run `firebase init hosting:github`
once; it creates the GitHub Action and its secret for you.

There is no `/api/dashboard` bridge on Firebase (that would need paid Cloud
Functions). The site detects this on the first load and talks to the Apps
Script web app directly for the rest of the session, so nothing needs to be
configured.

## Publish free with Cloudflare Pages (alternative)

1. Create a free Cloudflare account and open **Workers & Pages**.
2. Select **Create application** then **Pages**, and connect the Git
   repository (**Git integration**, not Direct Upload, because Pages Functions
   are used for the API bridge).
3. Use:

   ```text
   Framework preset: None
   Build command:    exit 0
   Build output:     website
   Root directory:   (blank = repository root)
   ```

4. Click **Deploy**. Cloudflare provides an address similar to
   `vinay-trade-desk.pages.dev`.

The `functions/` folder must be at the repository root for Cloudflare to create
`/api/dashboard`. Official guide:
https://developers.cloudflare.com/pages/framework-guides/deploy-anything/

## Install it on your phone

The site must be opened over **https** (both Firebase and Cloudflare do this).

- **Android (Chrome / Edge):** open the site and tap **Install app** in the
  header, or the browser menu → **Install app** / **Add to Home screen**.
- **iPhone / iPad (Safari):** tap **Share → Add to Home Screen**. Open the app
  from the Home Screen icon from then on; on iOS, push alerts only work in the
  installed app (iOS 16.4 or later).
- **Windows / Mac (Chrome / Edge):** click **Install app** in the header or
  the install icon in the address bar.

The app shell (page, styles, scripts, icons) is cached by `sw.js`, so the app
opens without a connection. Market data, stocks and trades always come live
from Apps Script. When you change the site, bump `CACHE_VERSION` in `sw.js` if
you want installed copies to clear their old cache immediately.

## Connect a device to My trades and Stocks

These two tabs change your Google Sheet, so each phone or browser must be
connected once with the **app access key**:

1. In the Google Sheet: **📈 Trading Assistant → 📱 Phone app & alerts →
   🔑 Show app access key**.
2. In the app, open **My trades** or **Stocks**, paste the key and tap
   **Connect**.

The key is stored only in that browser. **Disconnect this device** (in My
trades) removes it. **Reset app access key** in the sheet menu signs every
device out.

## Turn on push alerts (Firebase Cloud Messaging)

**Already set up** for `vinay-trade-desk`: the web config is in
`site-config.js` and Apps Script holds the sender key (Script Property
`FCM_SERVICE_ACCOUNT`, service account
`trade-desk-push@vinay-trade-desk.iam.gserviceaccount.com`). Only step 5
below is needed, once per phone. The steps are for a new Firebase project.

Push is optional; Telegram and email alerts work without it. It uses the
same free Firebase project as Hosting.

1. **Web app config.** Firebase console → **Project settings → General → Your
   apps → Add app → Web (</>)**. Copy the values from the `firebaseConfig`
   snippet into `firebase` in `site-config.js`. These are public identifiers,
   not secrets.
2. **VAPID key (optional).** Leave `pushVapidKey` blank to use Firebase's
   built-in key. To use your own: **Project settings → Cloud Messaging → Web
   Push certificates → Generate key pair**, and paste it into `pushVapidKey`.
3. **Server key for Apps Script.** **Project settings → Service accounts →
   Generate new private key.** Open the downloaded `.json` file, copy all of
   it, and in the Google Sheet run **📱 Phone app & alerts → Connect Firebase
   push** and paste it. It is stored only in Apps Script Script Properties
   (`FCM_SERVICE_ACCOUNT`). Never put this file in the website or in Git.
4. Redeploy the website (`firebase deploy --only hosting`).
5. On your phone, open the installed app → **My trades → Enable phone
   alerts** → allow notifications, then tap **Send test alert**.

Repeat step 5 on every phone or browser that should get alerts. A device that
uninstalls the app or blocks notifications is removed automatically the next
time an alert is sent.

## How the website talks to Apps Script

- **Scanner data (public, read-only):** the same-origin `/api/dashboard`
  bridge on Cloudflare, otherwise the Apps Script `?page=api` JSON endpoint,
  then a JSONP fallback.
- **Stocks, trades and alert setup (private):** `POST` requests to the Apps
  Script web app (`doPost` in `AppApi.gs`), each carrying the app access key.
  After changing any `.gs` file, deploy a **new version** of the Apps Script
  web app or these calls keep hitting the old code.

## About a true custom domain

Hosting this website can be free. A domain you own, such as
`vinaytradedesk.com`, must normally be registered with a domain registrar and
is not included with free hosting. After buying one, add it in Firebase
Hosting (**Hosting → Add custom domain**) or under the Cloudflare Pages
project's **Custom domains** section and follow the DNS instructions.

## Privacy

The site itself contains only the public Apps Script URL and the public
Firebase web config. Do not add a broker API key, Gemini key, Reuters/LSEG
token, Firebase service-account file, Telegram bot token, password, PIN, or
TOTP to these static website files. Secrets belong only in Apps Script Script
Properties or in your private financial-data proxy.
