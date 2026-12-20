# Trading Assistant Chat History

Date range: 18 Aug 2026

## Maintenance Rule

Keep this file updated whenever a file is added, changed, renamed, or removed
inside the `Trading` folder as part of this project work.

## Initial Problem

**User:** I need to create an app/website for trading. The app should analyse stocks, but the webpage keeps showing insufficient data for all stocks.

**User:** Can I deploy again in Apps Script or use the same URL?

**Assistant:** Edit the existing deployment and deploy a new version. The `/exec` URL remains the same when the same deployment is updated.

## Duplicate CONFIG Error

**User:** Error while opening the URL: `SyntaxError: Identifier 'CONFIG' has already been declared (line 1, file "Config")`.

**Assistant:** The project contained more than one global `CONFIG` declaration, likely including old content in `Code.gs`. Keep one declaration only, in `Config.gs`, and remove or empty the old duplicate configuration code.

**User:** Same error: `Identifier 'CONFIG' has already been declared (line 1, file "Code")`.

**Assistant:** `Code.gs` still had a duplicate `CONFIG`. The app requires only the `CONFIG` declared in `Config.gs`.

## No Stock Data / NIFTY Unavailable

**User:** The app says no stocks could be analysed, and NIFTY is unavailable. Shared Apps Script web-app URL and manifest.

**Assistant:** Live API inspection showed every stock failed with:

```text
You do not have permission to call UrlFetchApp.fetchAll.
Required permissions: https://www.googleapis.com/auth/script.external_request
```

The `appsscript.json` manifest already contained the correct external-request scope. The missing step was authorizing the deployed Apps Script project.

**Assistant instructions:**

1. Open the Apps Script editor.
2. Run an authorization helper.
3. Accept Google's permission prompt.
4. Deploy a new version of the existing deployment.
5. Reuse the same `/exec` URL.

## DataProvider Authorization Helper

**User:** There is no file named `testDataProvider`; only `DataProvider` exists.

**Assistant:** `DataProvider` is a file. `testDataProvider` is a function inside `DataProvider.gs`.

**User:** Add the change in that file yourself.

**Assistant:** Added this function to `apps-script/DataProvider.gs`:

```javascript
function authorizeExternalRequests() {
  const url = 'https://query1.finance.yahoo.com/v8/finance/chart/TCS.NS' +
    '?interval=5m&range=5d&includePrePost=false';
  const response = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
  const status = response.getResponseCode();
  Logger.log('Yahoo Finance authorization check: HTTP ' + status);
  return status;
}
```

**User:** Running code produced:

```text
TypeError: Cannot read properties of undefined (reading 'length')
batch @ DataProvider.gs:139
fetchIntradayBatch @ DataProvider.gs:46
```

**Assistant:** `fetchIntradayBatch` is an internal function that requires a stock-symbol array. It must not be run directly from the Apps Script toolbar. Run `authorizeExternalRequests` or `testDataProvider` instead.

## Meaning of App Features

**User:** How can I use this app for intraday trading? What do Signals, Paper trading, and Backtest mean?

**Assistant:**

| Feature | Meaning |
| --- | --- |
| Signals | Technical scan results with BUY, SELL, WAIT, or AVOID labels, score, entry range, stop-loss, target, and warnings. A score is not a guarantee. |
| Paper trading | A simulated trade recorded in the spreadsheet. No real broker order or money is involved. |
| Backtest | Replays the strategy using historical candles to measure previous performance. It cannot predict future performance. |

Additional guidance:

- BUY means a long intraday setup.
- SELL means a short-selling setup, not selling shares already owned.
- Enter only inside the suggested entry range and place a broker-side stop loss immediately.
- Yahoo data is delayed, so it must not be used to execute real intraday orders.

## Near-Live Broker-Feed Update

**User:** How can I use this app for real-time trading? You can update it in the files.

**Assistant:** Updated the local project for near-live manual signal scanning. No automatic order-placement code was added.

Modified files:

- `apps-script/Config.gs`
- `apps-script/Setup.gs`
- `apps-script/DataProvider.gs`
- `apps-script/Scanner.gs`
- `apps-script/WebApp.gs`
- `apps-script/Index.html`

Changes included:

- Dashboard cache reduced to 45 seconds.
- Dashboard refresh set to 60 seconds while the market is open.
- Data-provider status now reports a delayed Yahoo fallback instead of incorrectly showing a broker feed as live.
- `testDataProvider` now tests the selected provider instead of always testing Yahoo.
- Pressing Rescan clears relevant cached provider settings.

Important limitation: this is near-live 5-minute scanning. It is not tick-by-tick streaming and it does not place orders.

## Kite Connect Integration

**User:** Can you use Kite? I have Kite credentials. How can I integrate the app with Kite credentials?

**Assistant:** Added Kite Connect near-live data support without adding order placement.

Modified files for Kite:

- `apps-script/Config.gs`
- `apps-script/Setup.gs`
- `apps-script/DataProvider.gs`
- `apps-script/WebApp.gs`
- `apps-script/Index.html`
- New file: `apps-script/Kite.gs`

Kite integration features:

- `KITE` becomes a selectable provider.
- Kite API key and secret are stored in Apps Script Script Properties only.
- The daily Kite access token is generated through the registered login callback and is stored in Script Properties.
- Kite quote snapshots and 5-minute candles are used for the scan.
- NIFTY context uses Kite quote and candle data when Kite is connected.
- The dashboard displays a `Kite login` button when a daily login is needed.
- No automatic BUY or SELL orders are sent to Kite.

### Kite Script Properties

In Apps Script Project Settings -> Script properties, add two rows:

| Property | Value |
| --- | --- |
| `KITE_API_KEY` | Actual Kite Connect API key from the Kite Developer Portal |
| `KITE_API_SECRET` | Actual Kite Connect API secret from the Kite Developer Portal |

Do not store a Kite password, PIN, TOTP, `request_token`, or `access_token` manually.

### Kite Redirect URL

After deploying the updated Apps Script project, run this Apps Script function:

```text
getKiteCallbackUrl
```

The function logs the exact callback URL. For the current deployment, the URL is:

```text
https://script.google.com/macros/s/AKfycbwG9TAEJQylzyJY6Osw_lUBWrkXX053zWoQF4CelS3OMfr9V3jCF4VRji8POxkl37TB/exec?action=kite_callback
```

Enter that exact URL as the Redirect URL in the Kite Developer Portal.

### Kite App Form Guidance

- **Zerodha Client ID:** Enter the user's own short alphanumeric Kite/Zerodha login ID. It is not the API key, email, or demat account number.
- **Redirect URL:** Use the callback URL above.
- **Postback URL:** Leave blank. The current app does not place orders or process order-status webhooks.
- **App type:** Select the paid `Kite Connect` / `Connect` option, not `Kite Personal` and not `Kite Publisher`.

Kite Personal is free but does not provide live market data or historical candles. The scanner needs both, so the paid Kite Connect market-data option is required.

## Free Real-Time Data Alternative

**User:** I need real-time data for free. How?

**Assistant:** The recommended free broker-supported route is Upstox, subject to having an active Upstox account and its currently available API access.

Steps after Upstox account activation:

1. Open Upstox Developer Apps.
2. Generate an Analytics Token from the Analytics section.
3. In Apps Script Project Settings -> Script properties, add:

```text
Property: UPSTOX_ACCESS_TOKEN
Value:    Your Upstox Analytics Token
```

4. In the spreadsheet `Settings` sheet, set:

```text
PROVIDER | UPSTOX
```

5. Open the dashboard and click Rescan.
6. Run `testDataProvider`; it should report `Active feed: UPSTOX`.

Notes:

- Upstox's Analytics Token is read-only and is designed for market data and analytics.
- The existing Apps Script dashboard scans near-live at one-minute intervals. It is not a tick-by-tick WebSocket trading terminal.
- Do not place real intraday orders using delayed Yahoo data.

**User:** I created an Upstox account, but activation will take nearly one working day.

**Assistant:** Keep `PROVIDER | YAHOO` until the Upstox account is active. Use only paper trading and backtesting during the wait. After activation, generate the token, set `UPSTOX_ACCESS_TOKEN`, change the provider to `UPSTOX`, rescan, and test the connection.

## Current Next Step

Wait for Upstox activation. Once active, generate the Upstox Analytics Token and configure it in Apps Script Script Properties. Do not share any API key, secret, access token, password, PIN, or TOTP in chat.

## Separate Branded Website

The user requested a separate, free branded website with a custom name/domain.
Created a new `website` folder containing a static branded dashboard shell:

- `website/index.html` embeds the existing Apps Script dashboard as the main
  workspace and includes direct-open, refresh, and full-screen controls.
- `website/styles.css` provides the responsive branded layout.
- `website/site-config.js` holds the brand name and the Apps Script `/exec`
  URL in one editable place. Its initial name is `Vinay Trade Desk`.
- `website/app.js` loads and refreshes the embedded dashboard and displays IST.
- `website/README.md` explains free Cloudflare Pages deployment and the custom
  domain limitation.

Suggested free address: `vinay-trade-desk.pages.dev` (availability is checked
when the user creates the Cloudflare Pages project). Free hosting can provide a
`*.pages.dev` address. A truly custom domain such as `vinaytradedesk.com`
normally requires a paid domain registration, then can be connected in
Cloudflare Pages.

## Git Repository Preparation

The user created a Git repository and asked how to add the Apps Script `.gs`
files. Added a root `.gitignore` that excludes local Clasp project metadata,
environment files, private keys, logs, and dependency folders. The source files
to commit are in `apps-script/`; adding that folder includes all `.gs`, `.html`,
and `appsscript.json` files. Apps Script Script Properties remain outside the
repository and must not be copied into code or committed.

When the whole project is stored in one repository, Git tracks both
`apps-script/` and `website/`. Cloudflare Pages should use `website` as its
build-output directory, so only the branded website is publicly served.

## Cloudflare Rescan Repair

The direct Apps Script API was checked on 19 Aug 2026 and returned a successful
scan: `18 / 18` requested stocks were scored with no data failures. The branded
site's `Could not load / Unknown error` during rescan was therefore caused by
embedding the interactive Apps Script HTML page inside a Cloudflare page.

The website was changed from an embedded Apps Script iframe to a native signal
dashboard. New file: `functions/api/dashboard.js`. It is a Cloudflare Pages
Function that reads the Apps Script `?page=api` JSON endpoint server-side and
exposes it to the branded site at `/api/dashboard`. `website/app.js` now calls
this same-origin endpoint for the initial load and rescan, giving readable
errors instead of the previous blank `Unknown error`. `website/index.html` and
`website/styles.css` were updated for the native signal cards and filters.

Cloudflare must remain connected through Git integration because Pages
Functions are not available with Direct Upload. Use `website` as the build
output directory; Cloudflare automatically discovers the root `functions/`
folder.

## Apps Script Dashboard Load Repair

The user reported that the direct Apps Script `/exec` dashboard showed
`Could not load / Unknown error` while **Executions** showed no errors. A direct
read-only request to `?page=api&refresh=1` succeeded with `HTTP 200` and an
`18 / 18` stock scan, showing that the scanner itself was healthy and the error
occurred in the browser-side `google.script.run` call.

Updated `apps-script/WebApp.gs` and `apps-script/Index.html` to load scanner
data through a read-only JSONP callback to the existing `?page=api` endpoint.
The API validates callback names before returning JavaScript. This bypasses the
failing browser-side scan call while leaving Paper Trading and Backtest actions
on their existing Apps Script calls. The Cloudflare Function was also updated
to explicitly follow Google's ContentService redirect and provide a meaningful
content-type error if the upstream response is not JSON.

## Upstox Default Activation

The user connected Upstox but the dashboard still reported delayed Yahoo data.
Updated `apps-script/Config.gs` and `apps-script/Setup.gs` so new setups default
to `UPSTOX`. Updated `apps-script/DataProvider.gs` so an existing Settings sheet
that still says `PROVIDER | YAHOO` automatically uses Upstox when the
`UPSTOX_ACCESS_TOKEN` Script Property is present. The dashboard note now states
that the broker feed was activated from the configured Upstox token. Yahoo stays
the fallback only when no Upstox token is configured, or when another provider
is explicitly selected. Updated `README.md` to reflect the new provider default
and Yahoo fallback behaviour.

## Upstox HTTP 400 Repair

After Upstox was activated, every stock failed with `HTTP 400`. The provider had
been calling Upstox's deprecated V2 candle route with an invalid `5minute` path
segment. Updated `apps-script/DataProvider.gs` to use Upstox V3 Historical
Candle API format: `/v3/historical-candle/{instrument_key}/minutes/5/{to}/{from}`.
The adapter now requests several days of 5-minute history, reports Upstox's
actual error message where available, and rebuilds the cached instrument map
under a new V3 cache version. Missing instrument keys now report a direct mapping
error instead of generating invalid `NSE_EQ|SYMBOL` requests.

The first V3 repair revealed that the map loader still downloaded Upstox's
deprecated `NSE.csv.gz` file, resulting in an empty map and `Upstox instrument
key not found` for every stock. Updated the loader to use the current
`NSE.json.gz` BOD instrument file, filter `NSE_EQ` entries, cache the new map
as V4, and log the equity count after a successful refresh.

## Cloudflare Scanner Fallback Repair

The branded Cloudflare site displayed `The scanner returned an invalid response`
even though the direct Apps Script API returned HTTP 200, used UPSTOX, and
analysed 18/18 symbols. That indicates the Pages `/api/dashboard` route was
returning an HTML/404 response rather than scanner JSON. Updated
`website/app.js` to prefer the same-origin Cloudflare API but automatically use
the Apps Script read-only CORS API, then its JSONP endpoint, when the
Cloudflare response fails or is not JSON. The dashboard can now load while the
Pages Function deployment is corrected. Updated `website/README.md` to state
that Cloudflare's Root directory must be the repository root because
`functions/` is located there.

## Settings Sheet Repair

`apps-script/Setup.gs` was updated so that running `setupTradingAssistant`
adds any missing default rows to the `Settings` sheet without overwriting
existing user-entered settings. This repairs a Settings tab that has a header
but no settings rows.

If the full setup function times out, run `setupSettingsOnly` instead. It
creates or repairs only the `Settings` sheet and does not touch stock data,
signals, paper trades, backtests, or triggers.

The setup functions now write their completion message to the Apps Script
Execution log instead of opening a spreadsheet alert, preventing a modal dialog
from blocking completion when the function is run from the Apps Script editor.

## Phone App, Stock Management and Trade Alerts

Added three features on top of the scanner:

- **Stocks tab** in the website: add stocks by NSE symbol (name auto-filled
  from the data feed, typos rejected unless "Add anyway"), paste a list copied
  from Excel, enable/disable, move to the top, remove, and edit
  `DASHBOARD_SCAN_LIMIT`. Writes go to the `Stocks` sheet.
- **My trades tab**: "I bought this" on intraday/swing signal cards, or a
  manual Add trade. Records intraday/swing, long/short, entry, quantity,
  target and stop loss in the new `MyTrades` sheet; shows live P&L, a
  stop-to-target progress bar, and lets you edit, close (with exit price) or
  delete.
- **Target / stop-loss alerts**: `myTradesScheduled` runs every minute in
  market hours (installed by Install auto triggers, or automatically on the
  first trade) and alerts once per level via Firebase push, Telegram and/or
  email. Undelivered alerts are retried up to five times.

New Apps Script files: `AppApi.gs` (key-protected `doPost` API),
`MyTrades.gs`, `Notify.gs`. The private API requires `APP_ACCESS_KEY`
(menu: Phone app & alerts > Show app access key).

The website is now an installable PWA (`manifest.webmanifest`, `sw.js`,
`icons/`) and can be deployed to Firebase Hosting with the new root
`firebase.json`; Cloudflare Pages still works. On hosts without the Cloudflare
`/api/dashboard` bridge the site switches to the direct Apps Script API for
the session.

Also fixed a display bug: elements marked `hidden` (the "Loading signals"
spinner and the empty error box) stayed visible because component CSS set
`display`; a global `[hidden] { display: none !important; }` rule fixes it.

Firebase: created project `vinay-trade-desk` (Spark plan) with web app
"Trade Desk"; its public web config is in `website/site-config.js` and
`.firebaserc` points the CLI at it. The website is live at
https://vinay-trade-desk.web.app (deploy: `npx firebase-tools deploy --only
hosting`). Push uses Firebase's default web-push (VAPID) key, so
`pushVapidKey` can stay blank. Still to do in the console: generate the
service-account key and paste it into the sheet menu (Connect Firebase push).

Apps Script is now linked with clasp (`.clasp.json`, git-ignored; rootDir
`apps-script`). Pushed the code and published web-app versions 32 and 33 on the
existing deployment, so the `/exec` URL is unchanged. Push sending uses the
service account `trade-desk-push@vinay-trade-desk.iam.gserviceaccount.com`
(role: Firebase Cloud Messaging API Admin only); its key is in the git-ignored
`apps-script/Secrets.gs` and is copied into the `FCM_SERVICE_ACCOUNT` Script
Property on first run. Opening My trades in the app now starts the price
monitor trigger if it is missing. The sheet menu's "Show app access key" also
shows a one-tap phone connect link (`https://vinay-trade-desk.web.app/#connect=...`).

## Documentation, Tests and Multi-Computer Workflow

README.md now starts with a system diagram, a repository map, setup steps for
working from any computer (clone, `clasp login`, `firebase login`, create
`.clasp.json`), a "where to change the logic" table pointing at the exact
files and functions, the deploy commands, and where every secret lives.
`tests/apps-script.test.js` runs the backend logic in Node with fake Google
services (`node tests/apps-script.test.js`). `.claspignore` keeps
`Secrets.gs` out of uploads; its push-sender key already lives in Script
Properties, and web-app version 34 removed the file from Apps Script.

## IPOs

Added an **IPOs** tab: open, closed-not-listed and upcoming NSE IPOs with price
band, lot size, cost per lot, category subscription, prospectus link, an
allotment chance (~1 / retail subscription) and a listing-profit chance from
`IpoModel.gs` (361 mainboard IPOs since 2023, by final subscription band).
"Apply on Upstox" opens the broker (`ipoApplyUrl` in `site-config.js`);
applications are stored in the new **MyIPOs** sheet and move through
Applied, Allotted, Not allotted, Withdrawn and Sold, with Undo, P&L and
"Track with alerts" into My trades. Allotment-due and listing-day reminders
run once a day from the My trades monitor.

NSE stalls requests from Google's servers (a single Apps Script fetch ran to
the 6-minute limit), so IPO data is relayed by GitHub Actions
(`tools/fetch-ipo-board.js`, `.github/workflows/ipo-data.yml`) to the
`ipo-data` branch and read from `CONFIG.IPO_DATA_URL`.
`tools/build-ipo-model.js` rebuilds the odds model.

## NexTrade: Accounts for Everyone

**User:** Make it an independent app anyone can use with their own stocks:
a login for each person (any email, or Continue with Google), stop using the
owner's Excel sheet as the app's storage, and rename it NexTrade with the new
logo.

Decisions: other users get the free NSE + Yahoo feed while the owner keeps
the Upstox feed; the owner's sheet data moves into the owner's account; the
app gets a new address, https://nextrade-in.web.app (the old address
forwards to it).

- **Sign-in:** Firebase Authentication (Google pop-up with redirect fallback;
  email + password with verification and password reset). Every API call
  carries the Firebase ID token; `Users.gs` verifies it with Identity Toolkit
  and caches the answer for 10 minutes. The access-key model is gone from the
  app; the key now only opens the owner's Apps Script dashboard.
- **Storage:** Cloud Firestore (asia-south1), reached only by Apps Script over
  REST with the existing service account (new role *Cloud Datastore User*).
  New `Firestore.gs`; per-user `users/{uid}/stocks|trades|ipos|devices`.
  `firestore.rules` denies all browser access; `firestore.indexes.json` adds
  collection-group indexes for the monitors.
- **Admin:** the signed-in user whose verified email is the script owner's.
  Their first sign-in copies the Stocks, MyTrades and MyIPOs sheets and push
  devices into their account. Only the admin sets the scan limit and gets
  Telegram.
- **Shared scan cache:** `UserDashboard.gs` caches each stock's scan per feed
  (2.5 min live, 6 h when closed) so users with the same stocks share fetches
  and the Apps Script quota lasts.
- **Monitors:** `checkAllTrades_` and `checkIpoReminders_` read every user's
  open trades / applications with collection-group queries and alert each
  owner on their own channels (push, verified email, Telegram for the admin).
  Trade updates use Firestore update-time preconditions so a user's edit is
  never overwritten by the monitor.
- **Website:** sign-in screen, account dialog (verification, email alerts,
  sign out, delete account), NexTrade branding and icons from the logo,
  navy/blue/green theme, service worker cache `nxt-shell-v1`.
- **Hosting:** two targets in `firebase.json` — `app` (site `nextrade-in`)
  and `legacy` (site `vinay-trade-desk`, 301 redirect).
- **Deployment:** Apps Script version 38 on a new deployment
  (`AKfycbxHsBE9…`), used by the NexTrade site. Version 37 stays on the old
  deployment for the old site until sign-in is switched on.
- **Tests:** `tests/apps-script.test.js` rewritten around an in-memory
  Firestore and fake Identity Toolkit: auth, migration, per-user isolation,
  feeds, shared cache, monitor, push, IPOs, account deletion.

Pending (owner, Firebase console): Authentication → Get started; enable
Email/Password and Google; add `nextrade-in.web.app` to the authorized
domains.

### Fix: owner not recognised, expired Upstox token

The owner's first sign-in created a normal account (free feed, 61 default
stocks, no sheet data): `Session.getEffectiveUser()` is blank for web-app
requests. `ownerEmail_` now falls back to the Google Sheet's owner and to an
`OWNER_EMAIL` Script Property recorded by the 1-minute trigger. An existing
account that turns out to be the owner's is upgraded on its next request: the
sheet's stocks replace the automatic defaults (stocks added in the app are
kept), and sheet trades, IPO applications and devices are copied in.
Sign-in check cache key bumped to `idt_v2_`.

An expired Upstox token used to keep showing "Upstox" while every request
failed with HTTP 401. Now, when Upstox refuses every request,
`UPSTOX_TOKEN_REJECTED` stores a fingerprint of that token, the scan falls
back to NSE + Yahoo at once, and the app's Market data box says the token was
rejected. Saving a new token switches Upstox back on. The scanner shows a
green "Upstox · live" or amber "NSE + Yahoo · delayed" badge, and Account
shows the feed in use. Apps Script versions 39–40.

### Fix: saved Upstox token ignored

PROVIDER in the Settings sheet defaults to NSE_PUBLIC, and the "saved token
means Upstox" rule only covered the older YAHOO default, so the owner's
Upstox token was never used. A saved `UPSTOX_ACCESS_TOKEN` now overrides
NSE_PUBLIC and YAHOO (OFFICIAL still forces the free feed). The owner's
scan cache is keyed by the feed in use (`sym_v1_cfg_<FEED>_<SYMBOL>`), and
a cached dashboard from another feed is rebuilt, so a feed change shows at
once. HTTP 401 or 403 from every Upstox request counts as a refused token.
Recommended token: Upstox Analytics Token (one year, read-only).
Apps Script version 41.

## Trade checks from india-trading-skills

**User:** Use the india-trading-skills (Claude plugin, v1.3.0, MIT,
© 2026 Shubham Kumar) in the trading app to get the most accurate answers.

The skills' fixed rules were ported into the app as code, with no AI calls
and no per-use cost. Each port is checked against the skills' own Python
scripts.

- **`website/trade-check.js` (new):**
  - exact NSE cash-equity charges per broker (trading-costs);
  - size from each user's plan, charges included (position-sizing);
  - R:R after costs (risk-reward-ratio);
  - the PASS / PASS-WITH-WARNINGS / BLOCK gate, loss limits and streak pauses (trading-discipline);
  - the trailing-stop ladder (trailing-stops).
- **`apps-script/Skills.gs` (new):**
  - NIFTY market regime from Yahoo daily bars (market-regime);
  - NSE holidays, holiday-shifted NIFTY expiry, long-weekend gap risk and results season (event-calendar);
  - per-user trading plan validation;
  - the server-side trailing stop.
- **Backend wiring:**
  - the dashboard carries `regime` and `calendar`;
  - profiles carry `plan`, and `updateProfile` saves it;
  - trades keep `initialStop`, `atr`, `bestPrice` and `trailStage`, and the monitor sends a "Trail your stop" alert at 1R and 2R;
  - a trailed stop may pass the entry;
  - `marketStatus` knows NSE holidays;
  - IPO working days skip them.
- **Website:**
  - market chips (regime, distribution days, expiry, holiday, gap risk);
  - card quantity from the user's plan and "After costs 1:x";
  - a **Check trade** dialog with an order ticket (NexTrade never places orders);
  - the Account → Trading plan form;
  - a live cost/risk line in the trade form;
  - a "Move stop" hint;
  - net P&L after charges on closed trades;
  - a "Next trade risk" stat;
  - service worker cache `nxt-shell-v2`.
- **Tests:**
  - `tests/make-skills-golden.py` writes `tests/fixtures/skills-golden.json` from the skill scripts;
  - `tests/trade-check.test.js` replays it;
  - `tests/apps-script.test.js` covers regime, trail, calendar, plan API, trail alerts and trailed-stop edits;
  - an IPO test date that failed on Sundays was fixed.
- **Fix found in the live test:** Apps Script asking nseindia.com for the
  holiday list stalled the first dashboard past 5 minutes. NSE stalls
  Google's servers, and Apps Script has no fetch timeout.
  - The list now travels in the IPO relay file (`holidays`, added by `tools/fetch-ipo-board.js`).
  - Apps Script reads it from GitHub at most every 12 hours.
  - The attempt is marked before fetching, so a slow source is tried at most once an hour.
  - Until the relay runs with the new script, the built-in 2026 list plus fixed dates are used.
  - After the fix, the first dashboard took 11 s.
- **Deployment:** Apps Script versions 42–43 on the NexTrade deployment;
  hosting `nextrade-in` redeployed.

These checks control risk and costs. They do not raise the signals'
hit rate; only a backtest can show whether a signal has an edge.

### Old deployment archived

The old access-key deployment `AKfycbwG9TAE…` (version 37) was archived on
20 Dec 2026, after the old address began redirecting to NexTrade. Before
that, the admin dashboard link, alert-email links and Kite callback stopped
using `ScriptApp.getService().getUrl()`. That call is unreliable when a
script has several deployments, so they now use the new
`CONFIG.WEB_APP_URL` (`webAppUrl_()` in `AppApi.gs`). A test checks it
matches `appUrl` in `website/site-config.js`. Apps Script version 44. The
retired Cloudflare bridge in `functions/` pointed at the archived
deployment.

### Cloudflare bridge removed

Deleted the retired `functions/` folder (the Cloudflare Pages bridge,
`functions/api/dashboard.js`). It called the archived deployment, and
NexTrade's per-user dashboard needs a sign-in, so it could not work.

## Backtest, swing rule and live track record

**Backtest (20 Dec 2026).** New `tools/backtest/`: `fetch-history.js`
(Yahoo: 10 years of daily bars, 60 days of 5-minute bars), `load-scanner.js`
(loads the real `.gs` files into Node), `scanner-signals.js` (the swing rule
replayed for every past session), `intraday-replay.js` (intraday calls at
every 5-minute close) and `backtest-scanner.py` (scores the swing calls with
the india-trading-skills backtest-lab engine: periods, independent check,
random baseline, stress, walk-forward, Monte Carlo). Results are in the README.
The old score-based swing setups showed no edge (+0.01 R; 2025-26 -0.22 R) and
intraday calls lost -0.40 R a call after charges.

**Swing calls now come from one rule, the 20-day breakout (Donchian 20/20):**
BUY on a close above the previous 20-day high, SELL on a close below the
20-day low or when the 2 x ATR stop is touched, no target. Labels SWING BUY,
SWING SELL, HOLD, WATCH, AVOID; the card number is the price's place in its
20-day range. Calls are provisional until the 15:30 close. Ten-year test on 60
stocks: +0.54 R a trade on 2017-2024, -0.10 R on the held-out 2025-2026; the
live code matched backtest-lab's own breakout on 99.8 % of entries. Intraday
BUY / SELL logic is unchanged, as asked.

- `Scanner.gs`: new `analyseSwingSymbol`, `swingRulePosition_`,
  `swingSessionOpen_`; the old swing scoring functions removed.
  `Config.gs`: `SWING_RULE` replaces the swing thresholds.
- New `SignalLog.gs`: logs every BUY / SELL call shown (Firestore
  `signalLog`, one document per stock, side and day) and scores it at most
  twice a day from the trade monitor; `signalStats/summary` keeps the latest
  400. New app action `signalRecord`. Stop-triggered swing sells are
  confirmed by the day's low. `Firestore.gs`: `fsCreateMany_` (create-only
  batch write).
- `MyTrades.gs`: a swing trade may have no target; from 15:20 one "Swing exit"
  alert when a swing buy trades under its 20-day low (`checkSwingExits_`).
- `UserDashboard.gs`, `WebApp.gs`, `Intelligence.gs`, `Index.html`: new
  labels and counts; `SWING_MIN_SCORE` removed (also from `Setup.gs`); scan
  cache key now `sym_v2_`.
- `AppApi.gs` / `Setup.gs`: ZOMATO is now ETERNAL; saved stocks move to the
  new symbol automatically (`RENAMED_SYMBOLS_`).
- `Backtest.gs`: round-trip cost 0.06 % -> 0.18 % (real MIS charges plus
  slippage).
- Website: new swing cards (entry, stop, "sell below", no target), filters
  Buy & sell / Buy / Sell / Holding / Watch / All, a track-record panel on the
  Intraday and Swing tabs (after the user's own broker charges), target
  optional for swing trades, the trade check accepts the 20-day-low exit plan,
  price ranges no longer cut off on phones, service worker cache v3.
- Tests: swing rule, track-record scoring, swing exit alert, rename; both
  suites pass.
- Deployed: Apps Script versions 45-48 on the NexTrade deployment; hosting
  `nextrade-in` redeployed.

### Swing exit moved to the 3-month low

The SELL now comes on a close below the previous **63-session (3-month) low**
instead of the 20-day low; the entry (a close above the 20-day high) and the
2 x ATR stop are unchanged. A walk-forward test chose the exit each year from
2020 to 2026 using only the 3 years before it: it picked the 3-month low in 5
of 7 years and made +966 R against +797 R for always using the 20-day low. A
200-day trend filter was tested the same way and rejected (+734 R); longer
entry windows did not help. Ten-year check of the live code: 1,263 trades,
27.5 % won, +1.35 R a trade on 2017-2024, -0.13 R on 2025-2026, held 72
sessions on average; backtest-lab's own 20/63 breakout matched 99.0 % of the
entries. Full numbers are in the README.

- `Config.gs`: `SWING_RULE.EXIT_N = 63` and `EXIT_NAME`; `DAILY_RANGE` is now
  a year so the rule has enough bars and HOLD replays a year;
  `INTRADAY_DAILY_BARS = 125` keeps intraday scoring on its old 6 months.
  `DataProvider.gs`: daily cache key `daily1y_`.
- `Scanner.gs`: the 3-month exit, `intradayDaily_`, a dated "hit the stop"
  reason, and `stopHit` on cards that sell because of the stop.
- `SignalLog.gs`: a swing SELL is logged at the 3-month low (confirmed by the
  close) or at the stop (`trigger: 'STOP'`, confirmed by the day's low); the
  swing exit alert fires under the 3-month low. The one existing stop sell in
  Firestore was corrected to match.
- `UserDashboard.gs`: scan cache key `sym_v3_`, so no old cards are served.
- Website: "Sell below" shows the 3-month low, a "Stop hit" row, the new
  backtest note, and a message when there is no new buy or sell (with the
  Holding and Watch counts). The trade check names the 3-month low.
- `tools/backtest`: `--entry-n` / `--exit-n` (default 20 / 63).
- Tests updated for the new exit; both suites pass.
- Deployed: Apps Script version 49 on the NexTrade deployment; hosting
  `nextrade-in` redeployed. Checked live with a throwaway account (deleted).

## NIFTY option calls (owner only)

A new **NIFTY options** tab, visible only to the owner, turns the NIFTY
intraday signal into an option buy: BUY or STRONG BUY means buy the
at-the-money call (CE), SELL or STRONG SELL means buy the at-the-money put
(PE). It shows buy calls only (no option selling, chain screen or orders).
It uses the owner's Upstox token. Details and the backtest are in the README
("NIFTY option calls").

- New `Options.gs`: Black-Scholes price, delta, theta and implied vol;
  expiry (the nearest one after today), ATM strike, premium stop and target
  (the live premium plus the model's change at NIFTY's own stop and target),
  Upstox option chain and contract list, the API action `optionCall` (owner
  only, cached a minute) and logging of the first CE and first PE call of
  each day (`signalLog/O_<date>_<CE|PE>`).
- `Scanner.gs`: `analyseSymbol(..., { index: true })` scores an index
  without the volume part (the other six parts scaled to 100);
  `analyseMarket` accepts NIFTY bars it is given. `Config.gs`:
  `CONFIG.OPTIONS`.
- `SignalLog.gs`: option calls are scored like an intraday buy on the
  option's own 5-minute prices. `signalRecord` hides them from other
  accounts. `AppApi.gs`: `optionCall` route; `signalRecord` gets the user.
- `DataProvider.gs`: the Upstox stock feed now also calls the intraday
  candle API and merges it into the historical bars (`mergeBars_`), because
  Upstox does not say the historical API includes today.
- `trade-check.js`: an options segment (STT 0.15 % of the sell premium, NSE
  0.03553 %, stamp 0.003 %, ₹20 an order) and whole-lot sizing (`lotSize`),
  checked against the skills' `charges.py` and `risk.py`.
- Website: the NIFTY options tab (call card with premium, bid / ask, stop,
  target, lot cost, risk a lot, lots for the user's plan, R:R after costs,
  delta, IV, time decay; a preview outside 09:15-14:30; a "no call" card; the
  option track record and the backtest note).
- New `tools/backtest/options-replay.js`: replays the real code on 60 sessions
  with modelled premiums. 78 calls, 46 % won, +0.21 R a call after charges
  (t = 1.4); random entries +0.14 R, so the edge is not proven.
- Tests: option maths, the API (owner only, preview, caching, logging,
  scoring), the Upstox merge, option charges and lot sizing in the golden
  fixture; both suites pass.
- Deployed: Apps Script version 50 on the NexTrade deployment; hosting
  `nextrade-in` redeployed. Checked live with a throwaway account: the option
  call is refused and no option rows are returned (account deleted). The live
  Upstox option chain still needs a check in market hours.
