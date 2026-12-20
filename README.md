# NexTrade — NSE scanner, trade alerts and IPOs for everyone

A Google Sheets + Apps Script web app that scans NSE stocks, scores each one
0–100 on seven technical dimensions, and produces an entry range, target,
stop loss, position size, and a **data-derived entry and exit time window** —
then lets you backtest and paper-trade the whole thing before risking money.

On top of the scanner there is an installable phone app, **NexTrade**
(https://nextrade-in.web.app, *Navigate Markets. Discover Opportunities.*).
Anyone can sign in with Google or with an email and password and gets their
own stock list, trades, IPO applications and alerts. Nobody else's data, and
not the owner's Google Sheet, is visible to them.

This repository contains everything: the data layer, the indicator library,
the scoring engine, the risk engine, the timing model, the backtester, the
paper-trading book, the alerts, the Apps Script dashboard and the phone app.

**Contents:** [How it fits together](#how-it-fits-together) ·
[Repository layout](#repository-layout) ·
[Work on it from any computer](#work-on-it-from-any-computer) ·
[Where to change the logic](#where-to-change-the-logic) ·
[Deploying changes](#deploying-changes) ·
[Secrets and IDs](#secrets-and-ids) ·
[Setup from scratch](#setup--about-10-minutes) ·
[Phone app](#phone-app-accounts-stocks-trades-and-target-alerts) ·
[IPOs](#ipos-open-issues-odds-and-your-applications) ·
[Settings reference](#settings-reference) ·
[Troubleshooting](#troubleshooting)

---

## How it fits together

```mermaid
flowchart LR
  subgraph phone["Phone / browser"]
    APP["NexTrade app (PWA)<br/>website/ on Firebase Hosting<br/>nextrade-in.web.app"]
  end
  AUTH["Firebase Authentication<br/>Google · email + password"]
  subgraph gas["Google Apps Script — apps-script/"]
    POST["doPost — AppApi.gs<br/>checks the ID token, then:<br/>dashboard · stocks · trades · IPOs · alerts"]
    TRIG["Time triggers (Setup.gs)<br/>scan 15 min · trades + IPO reminders 1 min"]
  end
  FS[("Cloud Firestore<br/>users/{uid}/stocks · trades · ipos · devices")]
  SHEET[("Owner's Google Sheet<br/>Settings · Signals · Log<br/>owner's own tools only")]
  DATA["Market data<br/>free: NSE public + Yahoo<br/>owner only: Upstox / Dhan / Kite"]
  FCM["Firebase Cloud Messaging"]
  OTHER["Email (verified) · Telegram (owner)"]
  APP -- "sign in" --> AUTH
  APP -- "request + ID token" --> POST
  POST -- "verify token" --> AUTH
  POST --> FS
  TRIG --> FS
  POST --> DATA
  TRIG --> DATA
  POST -. "settings" .-> SHEET
  TRIG -- "target / stop hit" --> FCM
  FCM -- "phone notification" --> APP
  TRIG -. "same alert" .-> OTHER
```

- **Every user has an account.** The app signs people in with Firebase
  Authentication (Continue with Google, or email + password with email
  verification and password reset). Each request to Apps Script carries the
  user's Firebase ID token; Apps Script verifies it with Google and only then
  touches that user's data.
- **Cloud Firestore is the database.** Each account's stock list, trades, IPO
  applications and phone devices live under `users/{uid}`. Only Apps Script
  can read or write it (through the service account); `firestore.rules`
  denies every browser.
- **The Google Sheet is no longer used by the app.** It still holds the
  scanner settings (Settings tab), the owner's scanner dashboard, the paper
  trading book and the logs. Its Stocks, MyTrades and MyIPOs tabs were copied
  into the owner's NexTrade account on the owner's first sign-in.
- **The owner is the admin.** Whoever signs in with the same Google account
  that owns the Apps Script project is the admin (no email is written in the
  code). The admin's scans use the paid broker feed configured in the sheet
  (e.g. Upstox), can change the scan limit for everyone and can get Telegram
  alerts. Everyone else uses the free NSE + Yahoo feed (about 15 minutes
  delayed) because a personal broker licence must not be shared.
- **Apps Script is the backend.** All trading logic runs there: scanning,
  scoring, levels, alerts. Scans of a stock are cached and shared between
  users (2.5 minutes while the market is open), so many users with the same
  stocks do not use up Google's daily fetch quota.
- **The website is only a screen.** It holds no trading logic and no secrets.
- **Alerts** are sent by Apps Script triggers through Firebase Cloud
  Messaging (phone notifications), email (only to verified addresses) and,
  for the admin, Telegram.

## Repository layout

```text
apps-script/            Backend: Google Apps Script code (uploaded with clasp)
  Config.gs               CONFIG: risk, thresholds, market hours, providers
  DataProvider.gs         Market data: NSE public, Yahoo, Upstox, Dhan, Kite
  Indicators.gs           EMA, RSI, MACD, ATR, VWAP, Bollinger, ...
  Scanner.gs              Intraday scoring + risk engine; the swing rule (20-day high in, 3-month low out)
  SignalLog.gs            Live track record: logs every BUY / SELL call and scores it later
  Options.gs              NIFTY option calls for the owner: ATM CE / PE buys from the NIFTY signal (Upstox)
  TimingModel.gs          Entry / exit time windows, market status
  Intelligence.gs         Results (Screener.in), news, sentiment, announcements
  Backtest.gs             Backtester
  PaperTrade.gs           Paper-trading book
  Alerts.gs               Email for strong scanner signals
  WebApp.gs               doGet / doPost entry points, owner's scanner dashboard
  AppApi.gs               The app's API: sign-in check, per-user stocks, action list
  Users.gs                Accounts: ID-token check, profiles, admin, sheet migration
  UserDashboard.gs        Per-user dashboard with the shared per-stock scan cache
  Firestore.gs            Small Firestore REST client (get, set, query, batch)
  MyTrades.gs             Trades per user + target / stop-loss monitor for everyone
  Notify.gs               Alert delivery per user: Firebase push, email, Telegram
  Ipo.gs                  IPO board, allotment / listing odds, your applications, reminders
  IpoModel.gs             GENERATED listing-gain history (tools/build-ipo-model.js)
  Skills.gs               india-trading-skills ports: NSE calendar, NIFTY regime, plan, trailing stops
  Setup.gs                Sheet setup, default settings + stocks, menu, triggers
  Kite.gs                 Kite Connect login helpers
  Index.html              The owner's scanner dashboard served by Apps Script (admin link)
  appsscript.json         Manifest: timezone, web-app access, OAuth scopes
website/                Frontend: the installable phone app (static files)
  index.html, styles.css  Layout, dialogs, look
  app.js                  All behaviour (see "Where to change the logic")
  trade-check.js          Trade check maths: charges, sizing, net R:R, gate, loss limits, trail
  site-config.js          Name, Apps Script URL, public Firebase web config
  sw.js                   Service worker: offline cache + background push
  manifest.webmanifest    Installed-app name, icon, colours
  icons/                  App icons, logo, sign-in picture
tests/
  apps-script.test.js     Backend tests (run with Node, no install needed)
  trade-check.test.js     trade-check.js against the skills' own Python results
  make-skills-golden.py   Regenerates fixtures/skills-golden.json from the skill scripts
  fixtures/               skills-golden.json (expected charges, sizes, regimes, trails)
tools/
  fetch-ipo-board.js      IPO data relay: copies NSE's IPO data to one JSON file
  build-ipo-model.js      Rebuilds IpoModel.gs from past IPOs (NSE + Yahoo)
  ipo-history.csv         The per-IPO data behind IpoModel.gs
  backtest/               Replays the real scanner on history and scores it with backtest-lab
.github/workflows/
  ipo-data.yml            Runs the IPO relay every 15 min on weekdays (GitHub Actions)
firebase.json           Firebase Hosting (two sites) + Firestore rules/indexes
.firebaserc             Firebase project vinay-trade-desk; hosting targets app, legacy
firestore.rules         Denies all browser access (only Apps Script uses Firestore)
firestore.indexes.json  Indexes for the trade / IPO monitors (collection-group queries)
.claspignore            Files clasp must never upload
Trading.md              Change history
```

Not in Git (each computer creates its own): `.clasp.json` (links the folder
to the Apps Script project) and `apps-script/Secrets.gs` (old one-time key
seed; no longer needed).

## Work on it from any computer

You need **Git** and **Node.js 20 or newer** (https://nodejs.org). Everything
else runs through `npx`, so nothing has to be installed globally.

1. **Get the code**

   ```text
   git clone https://github.com/Vinaychandranmp/vinay-trade-desk-site.git
   cd vinay-trade-desk-site
   ```

2. **Sign in once per computer** (each opens a browser; pick
   vinaychandranmp@gmail.com and click Allow)

   ```text
   npx @google/clasp@2.4.2 login
   npx firebase-tools@13 login
   ```

   The Apps Script API must be ON for the Google account at
   https://script.google.com/home/usersettings (already done; it is a
   per-account switch).

3. **Link the folder to the Apps Script project.** Create a file named
   `.clasp.json` in the repository root:

   ```json
   {"scriptId": "PASTE_SCRIPT_ID_HERE", "rootDir": "apps-script"}
   ```

   The Script ID is in the Google Sheet → **Extensions → Apps Script → ⚙
   Project Settings → IDs → Script ID**. This file is git-ignored on purpose.

4. **Check it works**

   ```text
   node tests/apps-script.test.js           ends with: ALL BACKEND CHECKS PASSED
   node tests/trade-check.test.js           ends with: ALL TRADE CHECK TESTS PASSED
   npx @google/clasp@2.4.2 status           lists the files that would be uploaded
   ```

**Golden rule:** edit code in this folder, not in the Apps Script browser
editor. If someone did edit in the browser, run
`npx @google/clasp@2.4.2 pull` first: it overwrites `apps-script/` with the
live code, and `git diff` then shows what changed. Commit that before your
own edits.

## Where to change the logic

| To change… | File | Look for |
|---|---|---|
| Which stocks are scanned | each user's **Stocks** tab in the app | — |
| Stocks a new account starts with | `apps-script/Users.gs` + `Setup.gs` | `seedDefaultStocks_`, `DEFAULT_ENABLED_STOCKS_`, `DEFAULT_UNIVERSE_` |
| Most stocks one account may keep | `apps-script/Users.gs` | `MAX_STOCKS_PER_USER_` |
| Sign-in check, who is admin, new-account setup | `apps-script/Users.gs` | `userFromIdToken_`, `isOwnerEmail_`, `ensureUser_` |
| Copying the old sheet into the owner's account | `apps-script/Users.gs` | `migrateSheetToAccount_` |
| Free feed for users, broker feed for the admin | `apps-script/DataProvider.gs` | `withFeed_`, `FEED_OVERRIDE_` |
| Per-user dashboard and shared scan cache | `apps-script/UserDashboard.gs` | `buildUserDashboard_`, `scanSymbolsCached_` |
| Where user data is stored | `apps-script/Firestore.gs` + `firestore.rules` | `fsGet_`, `fsSet_`, `fsQueryGroup_` |
| Indicator maths (EMA, RSI, MACD, ATR, VWAP…) | `apps-script/Indicators.gs` | one function per indicator |
| Intraday score (the seven components) | `apps-script/Scanner.gs` | `scoreDirection`, `scoreRiskReward` |
| BUY / SELL / WAIT / AVOID decision | `Scanner.gs` + `Config.gs` | `decideSignal`, `CONFIG.THRESHOLDS` |
| Entry range, stop loss, target, quantity | `Scanner.gs` + `Config.gs` | `computeLevels`, `CONFIG.RISK` |
| Swing rule (BUY / SELL / HOLD / WATCH; entry and exit windows) | `Scanner.gs` + `Config.gs` | `analyseSwingSymbol`, `swingRulePosition_`, `CONFIG.SWING_RULE` |
| How much daily history is loaded (swing needs a year) | `Config.gs` + `DataProvider.gs` | `CONFIG.DAILY_RANGE`, `INTRADAY_DAILY_BARS`, `DAILY_CACHE_KEY_` |
| Live track record of every BUY / SELL call | `apps-script/SignalLog.gs` | `recordSignals_`, `updateSignalLog_`, `scoreIntradayCall_`, `scoreSwingCall_` |
| Swing exit alert (close under the 3-month low) | `SignalLog.gs` + `MyTrades.gs` | `checkSwingExits_`, `swingExitsDue_` |
| NIFTY option calls (owner only): contract, premium stop / target | `apps-script/Options.gs` + `Config.gs` | `buildOptionCall_`, `optCallFromIndex_`, `optPickExpiry_`, `CONFIG.OPTIONS` |
| NIFTY options tab | `website/app.js` | `renderOptions`, `renderOptionCard`, `loadOptionCall` |
| Renamed NSE symbols (ZOMATO → ETERNAL, …) | `apps-script/AppApi.gs` | `RENAMED_SYMBOLS_`, `moveRenamedStocks_` |
| Entry / exit time windows | `apps-script/TimingModel.gs` | `pickEntryWindow`, `computeExitWindow` |
| Market hours, no-new-entry time, square-off | `apps-script/Config.gs` | `CONFIG.MARKET` |
| Price data source / adding a broker | `apps-script/DataProvider.gs` | `fetchIntradayBatch`, `*Provider_` objects |
| Results, news, sentiment | `apps-script/Intelligence.gs` | `buildDashboardIntelligence_` |
| What the dashboard JSON contains | `apps-script/WebApp.gs` | `buildDashboardPayload_` |
| Email for strong scanner signals | `apps-script/Alerts.gs` | `sendAlerts` |
| **When a trade alert fires** | `apps-script/MyTrades.gs` | `checkAllTrades_`, `checkTrades_`, `priceRangeSince_` |
| Trade alert wording | `apps-script/MyTrades.gs` | `tradeAlertMessage_` |
| Trade validation (target above entry, …) | `MyTrades.gs` + `website/app.js` | `validateTradeFields_` / `tradeProblem` |
| Alert channels (push, email, Telegram) | `apps-script/Notify.gs` | `notifyUser_`, `fcmMessage_` |
| Actions the app may call | `apps-script/AppApi.gs` | `runAppAction_` |
| IPO allotment / listing-profit odds | `apps-script/Ipo.gs` | `allotmentOdds_`, `listingOdds_` |
| IPO history behind the profit odds | `tools/build-ipo-model.js` (then upload) | `BANDS`, `SINCE` |
| IPO applications (applied → allotted / not → sold) | `apps-script/Ipo.gs` | `api_addMyIpo_`, `api_updateMyIpo_` |
| IPO reminders (allotment due, listing day) | `apps-script/Ipo.gs` | `checkIpoReminders_` |
| Where IPO data comes from | `tools/fetch-ipo-board.js`, `.github/workflows/ipo-data.yml`, `CONFIG.IPO_DATA_URL` | — |
| IPO screens | `website/app.js` | `renderIpoCard`, `renderMyIpoCard`, `handleIpoAction` |
| IPO "Apply" button target | `website/site-config.js` | `ipoApplyUrl`, `ipoBrokerName` |
| Trading charges (STT, stamp, GST, brokerage per broker) | `website/trade-check.js` | `RATES_AS_OF`, `BROKERS`, `charges` |
| Trade size from a user's plan | `website/trade-check.js` | `sizePosition`, `DEFAULT_PLAN` |
| Trade check verdict (PASS / warnings / BLOCK) | `website/trade-check.js` | `gate`, `rrFilter` |
| Loss limits and losing-streak pauses | `website/trade-check.js` | `breaker` |
| Plan limits a user may save | `apps-script/Skills.gs` | `PLAN_DEFAULTS_`, `PLAN_LIMITS_`, `cleanTradePlan_` |
| NIFTY market regime | `apps-script/Skills.gs` | `computeMarketRegime_`, `analyseRegime_`, `regimeLabel_` |
| NSE holidays, expiry, results season | `apps-script/Skills.gs` | `NSE_HOLIDAYS_BUILT_IN_`, `marketCalendar_`, `niftyExpiry_` |
| Trailing-stop ladder and its alert | `Skills.gs` + `MyTrades.gs` | `trailStop_`, `checkTrades_` (TRAIL) |
| Check-trade dialog, plan form, market chips | `website/app.js` | `openCheckDialog`, `renderCheck`, `savePlan`, `renderMarketSkills` |
| How often things run | `apps-script/Setup.gs` | `installTriggers` (+ `TRADE_CHECK_MINUTES`) |
| Settings rows and their defaults | `apps-script/Setup.gs` | `DEFAULT_SETTINGS_` |
| Sheet menu | `apps-script/Setup.gs` | `onOpen` |
| Sign-in screen, account menu | `website/index.html`, `website/app.js` | `initAuth`, `setAuthMode`, `openAccountDialog` |
| App screens: signal cards | `website/app.js` | `renderSignalCard`, `renderSwingCard` |
| App screens: track-record panel | `website/app.js` | `renderTrackRecord`, `BACKTEST_NOTE` |
| App screens: My trades | `website/app.js` | `renderTrades`, `renderTradeCard`, `openTradeDialog` |
| App screens: Stocks | `website/app.js` | `renderStocks`, `parseStockList`, `addStocks` |
| Install button, offline, push sign-up | `website/app.js`, `website/sw.js` | `registerServiceWorker`, `enablePush` |
| Look and colours | `website/styles.css` | CSS variables at the top |
| App name, tagline | `website/site-config.js`, `website/index.html`, `website/manifest.webmanifest` | `brandName`, `tagline` |
| Installed app icon | `website/icons/` | — |
| Which Apps Script / Firebase project the app uses | `website/site-config.js` | `appUrl`, `firebase` |

Tips:

- `Config.gs` is the place for numbers you are likely to tune. Values in the
  **Settings** sheet override it at runtime without a code change.
- After changing anything in `website/`, bump `CACHE_VERSION` in
  `website/sw.js` if you want installed phones to drop old files at once
  (they refresh on the next open anyway).
- Add a test to `tests/apps-script.test.js` when you change alert or trade
  logic; it fakes prices, so you can replay "price goes to the target".

## Deploying changes

Run from the repository root.

| What changed | Command | Result |
|---|---|---|
| `apps-script/` | `npx @google/clasp@2.4.2 push --force` | Uploads code to the Apps Script editor (menu functions and triggers use it right away) |
| | `npx @google/clasp@2.4.2 deploy --deploymentId AKfycbxHsBE95AkpQ82YbYW2eaPppZMmKiLAl7P2mgMUs0chfiO6_tTk6XtSubMtE0xUNXrJ --description "what changed"` | Publishes a new version on the NexTrade web-app link (the `appUrl` in `website/site-config.js`) |
| `website/` | `npx firebase-tools@13 deploy --only hosting:app` | Publishes https://nextrade-in.web.app |
| Old address redirect | `npx firebase-tools@13 deploy --only hosting:legacy` | Makes https://vinay-trade-desk.web.app forward to the NexTrade address |
| `firestore.rules`, `firestore.indexes.json` | `npx firebase-tools@13 deploy --only firestore` | Publishes the database rules and indexes |
| IPO history (every few months) | `node tools/build-ipo-model.js`, then the two clasp commands | Refreshes the listing-profit odds |
| Anything | `git add -A`, `git commit -m "…"`, `git push` | Saves it to GitHub (and updates the IPO relay if its files changed) |

The `/exec` link keeps serving the previous version until the `deploy`
command runs, so always run both clasp commands. To preview the website
locally first: `npx firebase-tools@13 serve --only hosting:app`, then open
http://localhost:5000 (it uses the live Apps Script; add `localhost` to
Firebase **Authentication → Settings → Authorized domains** if sign-in
complains).

There is one web-app deployment, NexTrade's (`AKfycbxHsBE9…`); always deploy
to it with `--deploymentId` so its URL never changes. Its URL is in two
places that must match (a test checks): `appUrl` in `website/site-config.js`
and `CONFIG.WEB_APP_URL` in `Config.gs` (admin dashboard link, alert-email
links). The old access-key deployment `AKfycbwG9TAE…` was archived on
20 Dec 2026, and the old site address redirects to NexTrade.

Use `npx @google/clasp@2.4.2 deployments` to list versions. To roll back,
deploy an older version: open Apps Script → **Deploy → Manage deployments →
✏️ Edit → Version** and pick it.

## Secrets and IDs

| Item | Where it lives | How to view or change |
|---|---|---|
| `APP_ACCESS_KEY` (opens the owner's Apps Script dashboard) | Script Properties | Sheet menu **📱 NexTrade app & alerts → Admin dashboard link / Reset admin link** |
| `FCM_SERVICE_ACCOUNT` (phone notifications **and** Firestore access) | Script Properties | Sheet menu **Connect Firebase push** (paste a key JSON) |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` (admin only) | Script Properties | Sheet menu **Connect Telegram alerts (you only)** |
| Firebase web API key (checks sign-ins) | `apps-script/Config.gs` `FIREBASE_WEB_API_KEY`, `website/site-config.js` | Public by design |
| `UPSTOX_ACCESS_TOKEN`, `DHAN_*`, Kite keys, `GEMINI_API_KEY` | Script Properties | Apps Script → ⚙ Project Settings → Script Properties |
| Apps Script Script ID | `.clasp.json` (git-ignored) | Apps Script → ⚙ Project Settings |
| Web-app link (`/exec`) | `website/site-config.js` | Public by design; useless without a valid sign-in |
| Firebase web config | `website/site-config.js` | Public by design; Firebase console → Project settings → Your apps |

Never commit Script Property values, service-account key files, or
`.clasp.json`. The `.gitignore` already blocks `Secrets.gs`, `.clasp.json`,
`*.pem`, `*.key` and `.env*`.

**Firebase project:** `vinay-trade-desk` (free Spark plan). Hosting sites:
`nextrade-in` (the app, https://nextrade-in.web.app) and `vinay-trade-desk`
(old address, forwards to the app). Authentication: Google and
Email/Password providers. Firestore: `(default)` database in asia-south1.
The backend uses the service account
`trade-desk-push@vinay-trade-desk.iam.gserviceaccount.com` with two roles
only: *Firebase Cloud Messaging Admin* (send notifications) and *Cloud
Datastore User* (read/write Firestore). To replace its key: Google Cloud console
→ project vinay-trade-desk → **IAM & Admin → Service accounts →
trade-desk-push → Keys → Add key → JSON**, then paste the file's contents into
the sheet menu **Connect Firebase push**, and delete the old key there.

---

## Data-source stack

The default build now follows the free-source plan:

| Layer | Default source | Used for |
|---|---|---|
| Indian market quote context | `NSE_PUBLIC` | NSE public LTP, previous close, traded volume where reachable |
| Technical candles | Yahoo fallback candles | 5-minute and daily OHLCV for RSI, MACD, SMA, EMA, VWAP, ATR |
| Fundamentals | Screener.in | Sales/revenue, net profit, EPS, margin, P/E, ROE, ROCE |
| News | Google News RSS | Recent Indian company/stock headlines |
| Extra news context | Google News RSS queries biased to Moneycontrol and Economic Times | Indian financial context |
| Sentiment | Gemini API, when `GEMINI_API_KEY` is configured | Positive/negative/neutral headline classification |
| Sentiment fallback | Keyword scan | Keeps the dashboard working without Gemini |
| Optional live trading feed | Upstox, Dhan, Kite | Real-time broker candles after you add credentials |

`DataProvider.gs` keeps the market-data layer pluggable. With
`PROVIDER=NSE_PUBLIC`, the scanner first tries NSE public quote data for current
price/volume context, then uses the existing free candle provider for the
multi-day bars needed by the indicator engine. That fallback is important:
public NSE pages are useful for quotes and announcements, but they are not a
complete, stable multi-day intraday OHLCV feed.

Switch providers by changing one cell (`PROVIDER`) in the Settings sheet.

---

## Setup — about 10 minutes

This section builds a brand-new copy from nothing. The live system is already
set up; to work on it, see [Work on it from any computer](#work-on-it-from-any-computer).

### 1. Create the spreadsheet

Create a new Google Sheet named **Trading Assistant**. Do not create any tabs
by hand; the script builds them.

### 2. Open the script editor

**Extensions → Apps Script**. Delete the default `Code.gs` stub.

### 3. Add the files

**Easiest:** copy the Script ID (⚙ Project Settings), create `.clasp.json`
as in [Work on it from any computer](#work-on-it-from-any-computer), and run
`npx @google/clasp@2.4.2 push --force`. That uploads every file below plus
the manifest in one go.

**By hand:** create each file below and paste in the matching contents from
[apps-script/](apps-script/). Names must match exactly.

| In Apps Script | Type | Source |
|---|---|---|
| `Config` | Script | [Config.gs](apps-script/Config.gs) |
| `DataProvider` | Script | [DataProvider.gs](apps-script/DataProvider.gs) |
| `Intelligence` | Script | [Intelligence.gs](apps-script/Intelligence.gs) |
| `Indicators` | Script | [Indicators.gs](apps-script/Indicators.gs) |
| `TimingModel` | Script | [TimingModel.gs](apps-script/TimingModel.gs) |
| `Scanner` | Script | [Scanner.gs](apps-script/Scanner.gs) — scoring + risk engine |
| `Backtest` | Script | [Backtest.gs](apps-script/Backtest.gs) |
| `PaperTrade` | Script | [PaperTrade.gs](apps-script/PaperTrade.gs) |
| `Alerts` | Script | [Alerts.gs](apps-script/Alerts.gs) |
| `WebApp` | Script | [WebApp.gs](apps-script/WebApp.gs) |
| `AppApi` | Script | [AppApi.gs](apps-script/AppApi.gs) — private API for the app (stocks, trades) |
| `MyTrades` | Script | [MyTrades.gs](apps-script/MyTrades.gs) — your real trades + target alerts |
| `Notify` | Script | [Notify.gs](apps-script/Notify.gs) — push / Telegram / email delivery |
| `Setup` | Script | [Setup.gs](apps-script/Setup.gs) |
| `Index` | **HTML** | [Index.html](apps-script/Index.html) |

Then set the manifest: **Project Settings → tick "Show appsscript.json"**,
open `appsscript.json` in the editor, and replace it with
[appsscript.json](apps-script/appsscript.json). This sets the timezone to
`Asia/Kolkata`, which the entire timing model depends on.

### 4. Build the sheets

In the Apps Script editor, select `setupTradingAssistant` from the function
dropdown and click **Run**. Authorise when prompted (it is your own script;
the "unverified app" warning is expected — click *Advanced → Go to project*).

This creates and formats eight tabs and seeds 61 NSE stocks, 53 of them enabled:

- **Stocks** — your universe. Set `Enabled` to `FALSE` to skip one.
- **Signals** — every signal ever generated, appended.
- **PaperTrades** — the forward-testing book.
- **Backtest** — the latest backtest report.
- **Settings** — runtime configuration, no code edits needed.
- **Log** — diagnostics.
- **MyTrades** — trades you marked in the app (target / stop-loss alerts).
- **MyIPOs** — your IPO applications and their results.

### 5. Verify the data connection

Reload the spreadsheet. A **📈 Trading Assistant** menu appears.
Click **🔌 Test data connection**. You want:

```
TCS: 300+ candles, LTP 3421.5
INFY: 300+ candles, LTP 1520.3
```

If you get `FAILED — HTTP 429`, Yahoo is rate-limiting the shared Google IP.
Wait a few minutes and retry.

### 6. Deploy the dashboard

**Deploy → New deployment → Web app**
- Execute as: **Me**
- Who has access: **Anyone** (the app calls this URL directly; this is also
  what `appsscript.json` sets). Every app request must carry a valid
  NexTrade sign-in, so the link alone shows nothing private. Without one it
  only serves the public IPO board and a short landing page.

Click **Deploy** and open the URL. Put the URL in `website/site-config.js`
(`appUrl`) and note the deployment ID (the part after `/macros/s/`) for the
`clasp deploy` command. First load scans the dashboard subset
(`DASHBOARD_SCAN_LIMIT`, default 15 stocks) and should complete much faster
than a full sheet scan. Use **Trading Assistant > Run scan now** when you want
to scan and save the complete enabled universe.

### 7. Automate it

Menu → **⏰ Install auto triggers**. This scans every 15 minutes during market
hours, marks open paper trades to market every 5 minutes, and checks your
**My trades** for target / stop-loss alerts every minute.

> **After updating any `.gs` file**, upload *and* publish it — see
> [Deploying changes](#deploying-changes). The `/exec` URL keeps serving the
> old code until you publish a new version.

---

## Phone app: accounts, stocks, trades and target alerts

The website (see [website/README.md](website/README.md)) is an installable
app (PWA). It opens on a sign-in screen:

- **Continue with Google**, or
- **email and password**: *Create an account* sends a verification email;
  *Forgot password?* sends a reset link.

Signed-in users get these private tabs on top of the scanner:

- **Stocks** — the user's own watchlist. A new account starts with the
  default NSE list (the first 20 switched on). Add a stock by
  NSE symbol (its name is filled in automatically), paste a whole list copied
  from Excel, switch stocks on/off, move one to the top, remove one. The
  dashboard scans the first enabled stocks up to the scan limit (the admin
  sets the limit for everyone).
- **My trades** — tap **I bought this** on any signal (or **Add trade**) to
  record a real position: intraday or swing, bought or short sold, entry,
  quantity, target and stop loss. Cards show live P&L and how far the price is
  between stop and target. Close a trade with the actual exit price. A swing
  trade may leave the target empty: the swing rule has none and exits on a
  close under the 3-month low.
- **Account** (the round initial at the top right) — shows the email and
  whether it is verified, which **market data** the account uses (Upstox live
  or NSE + Yahoo delayed; also the green / amber badge at the top right of the
  scanner), switches email alerts on/off, signs out, or deletes
  the account and all its data. Signing out also turns off phone alerts on
  that device, so a shared phone never shows the previous user's alerts.

**Alerts.** Every minute in market hours, `myTradesScheduled` checks every
user's open trades (one shared price lookup per symbol). The first time the
price reaches the target (or stop loss) it sends one alert to each channel the
owner of the trade has on. It uses candle highs/lows, so a target touched
between two checks still counts. Editing a target or stop re-arms its alert.
On the free feed prices can lag by about 15 minutes; the admin's trades use
the broker feed. From 15:20, a swing BUY trade trading under its 3-month low
gets one **swing exit** alert: the rule sells on that close.

| Channel | Who | Set up |
|---|---|---|
| Push (phone notification) | Everyone | In the app: My trades → **Turn on notifications** → Allow. On iPhone, add the app to the Home Screen first (iOS 16.4+). |
| Email | Everyone with a verified email | On by default; switch off in Account. Google sign-ins are already verified. |
| Telegram | Admin only | Sheet menu **📱 NexTrade app & alerts → Connect Telegram alerts (you only)** |

Use **Send test alert** in the app to check delivery.

**Admin.** The owner signs in to NexTrade with the Google account that owns
the Apps Script project. On that first sign-in the Stocks, MyTrades and
MyIPOs sheets and the registered push devices are copied into the owner's
account (once; the sheets are left untouched as a backup). The owner's
Apps Script dashboard (paper trading, backtest) is still available from the
sheet menu **📱 NexTrade app & alerts → Admin dashboard link**.

**Switching sign-in on (one time, Firebase console).** Firebase console →
project vinay-trade-desk → **Authentication → Get started**, then on the
**Sign-in method** tab enable **Email/Password** and **Google** (pick the
support email). Under **Settings → Authorized domains** add
`nextrade-in.web.app`.

---

## IPOs: open issues, odds and your applications

The app's **IPOs** tab has three views:

- **Open now** – every IPO open for bidding on NSE (plus ones that just
  closed and have not listed): price band, lot size, cost of one lot,
  subscription by category (total, retail, QIB, NII), the prospectus, and two
  odds (below). **Apply on Upstox** opens your broker's IPO page and then asks
  you to record the application; **I applied** records one you placed
  elsewhere.
- **Upcoming** – IPOs announced for the coming days.
- **My applications** – everything you applied for, stored in your account: **Got shares** (allotted), **Not allotted**, **Withdrawn**, **Sold**
  (with your sell price, for the listing P&L), **Undo** for a wrong mark, and
  **Track with alerts** to move allotted shares into My trades with a target.
  The summary shows your own allotment rate and listing profit.

The app cannot place the bid itself: an IPO application needs your UPI
mandate, which only you can approve in your UPI app.

**Odds shown on each IPO**

- *Allotment chance (1 lot)* ≈ 1 ÷ retail subscription. When retail is
  oversubscribed, SEBI rules give one minimum lot to each winning applicant
  by lottery. Retail 20× ⇒ about 1 in 20 (5%).
- *Chance of listing profit* – of past mainboard IPOs with the same **final**
  subscription, the share that opened above the issue price, with the typical
  opening gain in rupees for one lot. From `IpoModel.gs`, built from 361
  mainboard IPOs listed on NSE since January 2023:

  | Final subscription | IPOs | Opened above issue price | Typical opening gain |
  |---|---|---|---|
  | under 1× | 12 | 42% | 0% |
  | 1–3× | 70 | 37% | 0% |
  | 3–10× | 44 | 64% | +4.7% |
  | 10–30× | 52 | 64% | +7.0% |
  | 30–100× | 119 | 87% | +17.6% |
  | 100× and more | 64 | 97% | +35.0% |

  Subscription usually jumps on the last day, so the odds firm up only near
  the close. SME IPOs have no model (NSE publishes no category data or lot
  size for them, and they are riskier). Past results are not a guarantee, and
  nobody can predict the exact listing price.

**Reminders.** The My trades monitor sends one phone alert when an allotment
result is due (one working day after bidding closes) and one on listing day
(three working days after), through the same push / Telegram / email
channels. Dates skip weekends but not exchange holidays, so they are marked
"~".

**Where the data comes from.** NSE stalls requests from Google's servers, and
its CORS rules block browsers, so neither Apps Script nor the phone can read
NSE directly. A GitHub Actions job (`.github/workflows/ipo-data.yml`) runs
`tools/fetch-ipo-board.js` every 15 minutes on weekdays (08:30–19:15 IST) and
publishes the result on the `ipo-data` branch; Apps Script reads it from
`CONFIG.IPO_DATA_URL`. To run it at once: GitHub → **Actions → IPO data relay →
Run workflow**. GitHub pauses scheduled jobs in a repository with no commits
for 60 days; push any commit (or run it by hand) to restart it. If the relay
is down, the IPO list shows an error but **My applications** keeps working.

**Refresh the odds** every few months: `node tools/build-ipo-model.js`
rewrites `apps-script/IpoModel.gs` and `tools/ipo-history.csv`; then upload
and publish (see [Deploying changes](#deploying-changes)).

---

## Trade checks: costs, size, discipline, regime, calendar

The rules of the **india-trading-skills** pack (v1.3.0, MIT licence,
© 2026 Shubham Kumar) are built into the app as plain code. No AI calls, no
per-use cost, and the numbers match the skills' own Python scripts exactly
(`tests/trade-check.test.js` replays their results).

| Skill | In NexTrade |
|---|---|
| trading-costs | Exact charges for NSE cash equity (delivery and intraday): brokerage for Upstox, Zerodha, Groww, Angel One or Dhan, STT, exchange fee, SEBI fee, IPFT, stamp duty, GST, DP charge. Rates as of `RATES_AS_OF` in `trade-check.js`. |
| position-sizing | **Qty** on every signal card comes from *your* plan: the largest quantity whose loss at the stop, charges included, stays within your risk per trade and your per-stock cap. |
| risk-reward-ratio | "After costs 1:x" on cards; the check blocks a trade under 1:1 after charges and warns under 1:1.5. |
| trading-discipline | **Check trade** gives PASS / PASS-WITH-WARNINGS / BLOCK with reasons. Loss limits (daily 2 %, weekly 5 %, monthly 10 % by default), a pause after 3 losses in a day, half size after 5 losses in a row and a 30-minute cool-off after a loss, read from your closed trades. My trades shows "Next trade risk". |
| market-regime | NIFTY's regime (Correction, Rally attempt, Confirmed uptrend, Uptrend under pressure), distribution days, the most to invest; shown above the tabs and used by the check. |
| event-calendar | NSE holidays, the next NIFTY expiry (Tuesday, moved earlier for holidays), long-weekend gap risk and results season. The market status says "Market holiday" on NSE holidays; IPO dates skip them. |
| trailing-stops | Open trades show "Trail the stop" at 1R (to breakeven) and 2R (1.5 × ATR under the best price); a push alert says when. The stop only ever tightens. |

**Your plan:** Account → **Trading plan** (capital, risk per trade, most in
one stock, broker, intraday leverage, loss limits). Each account has its
own; the defaults are ₹1,00,000 and 1 % risk.

**Check trade** (on every signal card): the verdict, the reason for each
check, charges, breakeven exit, and an order ticket to copy into your
broker. **NexTrade never places orders.** "I placed it" adds the trade to
My trades so alerts follow it.

**Holidays:** a built-in 2026 list plus fixed dates (26 Jan, 1 May, 15 Aug,
2 Oct, 25 Dec) for later years. NSE's full list arrives through the IPO
relay (`holidays` in the relay file, read every 12 hours), because NSE
stalls requests made from Google's servers. Update `NSE_HOLIDAYS_BUILT_IN_`
in `Skills.gs` each year anyway as a fallback.

**These checks control risk and costs; they do not make signals more
accurate.** To measure whether a signal has an edge, backtest it (the
pack's backtest-lab skill).

**After a budget or broker price change:** update `BROKERS` and the rates in
`website/trade-check.js`, then regenerate the expected results from the
skill scripts and re-run the tests:

```text
python -I tests/make-skills-golden.py <path-to>/india-trading-skills/1.3.0/skills
node tests/trade-check.test.js
node tests/apps-script.test.js
```

---

## What the dashboard gives you

The branded website / phone app has six tabs (seven for the owner):

- **Intraday** - current 5-minute technical setups with feed/freshness checks.
- **Swing** - BUY and SELL calls from one mechanical rule on daily candles,
  buy on a 20-day high, sell on a 3-month low (see [How swing calls are made](#how-swing-calls-are-made)).
- **NIFTY options** (owner only) - the NIFTY intraday signal as a buy of the
  at-the-money CE or PE, with premium stop and target and lot size (see
  [NIFTY option calls](#nifty-option-calls-owner-only)).
- **Track record** - the Intraday, Swing and NIFTY options tabs show how this
  app's own past calls actually did, after the user's broker charges.
- **Results & news** - Screener.in financial status, Google News RSS headlines
  with Moneycontrol/ET context, Gemini sentiment when configured, and NSE
  public corporate-announcement checks.
- **IPOs** - see [IPOs](#ipos-open-issues-odds-and-your-applications).
- **My trades** and **Stocks** - see [Phone app](#phone-app-accounts-stocks-trades-and-target-alerts).

For each stock:

```
TCS                                    ₹3,421.50  +0.92%
STRONG BUY                             Score 84/100

Entry          ₹3,418.20 – ₹3,424.80
Target         ₹3,485.70
Stop loss      ₹3,389.40

Entry window   10:15-10:30 ⚡          Exit window  11:30-12:15
R:R 1:2   Move 1.88%   Risk 0.94%   Qty 31   Hist. hit 61%   RSI 62

EMA9 above EMA20 · EMA20/50 stacked bullish · Volume 1.8x average ·
Broke previous day high · Above VWAP · Daily trend agrees
```

Click **Why?** on any card to expand the full score breakdown.

### How the score is built

| Component | Max | What it measures |
|---|---|---|
| Trend | 20 | EMA 9/20/50 stacking on 5-min **and** daily agreement |
| Momentum | 20 | RSI zone, MACD histogram expansion, rate of change |
| Volume | 15 | Current bar vs 20-bar average, direction-aligned |
| Breakout | 15 | Previous-day high/low, opening range, pivots, BB squeeze |
| Market | 10 | Alignment with the NIFTY 50 trend |
| Risk/reward | 10 | Achieved R:R after the stop is placed at real structure |
| Price action | 10 | VWAP side, candle body ratio, higher lows / lower highs |

Both a long case and a short case are scored independently; the stronger side
wins. A setup that scores well but only achieves a 0.9 R:R is demoted to
**WAIT**, because it is not a trade regardless of how pretty the chart is.

### How the time windows are derived

This is the part of your idea that is most easily faked, so it is worth being
precise about what it does.

Nothing is hard-coded. For each stock, `TimingModel.gs` reads that stock's own
last five days of 5-minute candles and:

1. Buckets the session into 15-minute slots and measures, per slot, the
   average favourable move in the signal's direction and the average volume.
   The **entry window** is the highest-scoring upcoming slot, weighting the
   directional edge at 65% and liquidity at 35% — because a large average move
   in a slot nobody trades is slippage, not opportunity.
2. Replays history to measure how many bars it typically took, from a setup
   like this one, for price to reach **this trade's actual target** before
   hitting **this trade's actual stop** — both measured in ATRs, so the
   number describes the trade you are being shown rather than some generic
   ATR multiple. The median of the successful attempts becomes the expected
   holding period, and therefore the **exit window**. The success rate of
   those attempts is shown directly as **Hist. hit**.

Treat both as *predicted opportunity windows with a sample size attached*, not
as instructions. A ⚡ marker means the current slot already ranks in the top
third, so waiting would likely mean missing the move.

That hit rate is not decorative — it feeds back into the signal. If a target
has been reached under 15% of the time across 100+ historical attempts, the
signal is demoted to **WAIT** no matter how good the indicators look, and the
reason is printed on the card.

### How entry, stop and target are set

The stop comes first, from volatility and structure: the tighter of a
1.5×ATR stop and the last swing low (or high), then clamped so it is never
tighter than 0.35% or wider than 2.5%.

The target is then set as a **multiple of the risk actually taken** (2R, with
a 3.5R stretch target), not as an independent ATR projection. This is
deliberate and it matters: on low-volatility large caps the minimum-stop clamp
widens the stop, and an ATR-derived target does not widen with it — which
silently pins risk:reward below 1.0 and demotes every such stock to WAIT
forever. Sizing the target off the real risk keeps R:R meaningful.

Finally the target is capped at the nearest genuine obstacle (previous-day
extremes, floor-trader pivots). If an obstacle sits between the entry and 2R,
the R:R shown gets worse and the trade is probably demoted — with the blocking
level named on the card. The target is never pushed *past* resistance to
flatter the number.

### How swing calls are made

Swing calls come from one fixed rule (a Donchian breakout: in on a 20-day
high, out on a 63-session low), not a score. The 20-day entry was the only
swing entry with a measurable edge in the ten-year backtest (below), and the
score-based setups it replaced had none. The 3-month exit replaced a 20-day
exit on 20 Dec 2026 after a walk-forward test (below). The rule decides on
the **daily close** and acts at the **next open**:

| Label | When | What to do |
|---|---|---|
| **SWING BUY** | Flat, and the close is above the highest high of the previous 20 sessions | Buy at the next open. Stop 2 × ATR(14) under the fill. **No target.** |
| **HOLD** | The rule bought earlier and is still in (the card shows when, at what price, and the gain in R) | Keep it. The stop stays where it was set. |
| **SWING SELL** | A close below the lowest low of the previous 63 sessions (about 3 months), or the 2 × ATR stop touched | Sell at the next open (or near the close) if you hold it. Not a short: a cash-market short cannot be held overnight. |
| **WATCH** | Within 3 % under the 20-day high | Buys on a close above the level shown. |
| **AVOID** | Anything else | Nothing to do. |

- The number on the card is **where the price sits in its 20-day range**
  (0 = at the low, 100 = at or above the high), not a quality score.
- During market hours the last daily bar is still forming, so a BUY or
  SELL is marked **provisional until the 15:30 close**.
- The exit trails: "Sell below" is the 3-month low, which rises as the
  trend runs. A dip under the 20-day low does not sell. Most trades lose a
  little; a few long trends pay for them (about 3 trades in 10 win, held
  about 72 sessions, 3½ months, on average). Size small: 0.5 % of capital at risk per
  trade (see the Monte Carlo row below).
- HOLD is the rule's own position, replayed from the last year of daily
  bars (`CONFIG.DAILY_RANGE = '1y'`; intraday scoring still reads only the
  last ~6 months, as it was tested). It does not know what you bought: your
  trades are in **My trades**.

### Live track record

`SignalLog.gs` logs every BUY / SELL call the dashboard shows (one Firestore
document per stock, side and day in `signalLog`; the first sighting counts)
and scores it from the price data afterwards. Scoring runs from the
one-minute trade monitor, at most twice a day (first run of the day, and
after 15:20).

- **Intraday** calls are logged only while the market is live. Fill at the
  next 5-minute open, then the call's own stop and target, out at 15:15.
  A gap through a level fills at the open.
- **Swing BUY** counts only if the day's close confirms it. Fill at the next
  open, then the 2 × ATR stop or the next open after a close under the
  3-month low, the same as the backtest.
- **Swing SELL** is scored by the move over the next 10 sessions (lower =
  right).
- 5 bps of slippage on each fill. R is stored before charges; the app takes
  off each user's own broker charges (at ₹1 lakh a call) when it shows the
  record. `signalStats/summary` keeps the latest 400 closed calls.

### NIFTY option calls (owner only)

The **NIFTY options** tab appears only for the owner account (`isAdmin`),
and the `optionCall` action refuses everyone else. It runs on the owner's
Upstox token (`UPSTOX_ACCESS_TOKEN`); without a working token the tab says so.
It shows buy calls only. It never sells options, keeps no option chain screen
and places no orders.

How a call is made (`Options.gs`):

- NIFTY 50 5-minute bars come from Upstox (the historical and the intraday
  candle APIs, merged) and daily bars from Yahoo (`^NSEI`). The stock cards'
  intraday scoring runs on the index (`analyseSymbol(..., { index: true })`).
  NIFTY has no volume, so the volume part is left out and the other six parts
  are scaled up to 100.
- BUY or STRONG BUY → buy the at-the-money call (CE). SELL or STRONG SELL →
  buy the at-the-money put (PE). WAIT → no call.
- Contract: the nearest expiry after today (never the expiry day itself) and
  the strike nearest the spot (50-point steps). Expiries and the lot size come
  from Upstox's contract list. Premium, bid / ask, IV, delta and OI come from
  its option chain.
- Premium stop and target: the live premium plus the Black-Scholes change in
  the option's value if NIFTY reaches its own stop or target (at the chain's
  IV), rounded to 0.05. Square off by 15:15.
- A reading counts as a call only from 09:15 to 14:30 on a trading day.
  Outside those hours the tab shows it as a preview. The first CE call and the
  first PE call of each day are logged (`signalLog/O_<date>_<CE|PE>`) and
  scored after the close like an intraday buy, on the option's own Upstox
  5-minute prices. `signalRecord` leaves these rows out for every other
  account.
- The app sizes the call in whole lots from the owner's trading plan, using
  `trade-check.js` with option charges: STT 0.15 % of the sell premium, NSE
  0.03553 %, stamp duty 0.003 % on the buy, ₹20 an order. It warns when one lot
  risks more than the plan allows.

Settings: `CONFIG.OPTIONS` in `Config.gs` (underlying, Upstox instrument
key, strike step, a fallback lot size and the risk-free rate for
Black-Scholes).

**Backtest (modelled premiums).** Upstox serves candles only for live
contracts (expired ones need Upstox Plus), so past option prices are
modelled. `node tools/backtest/options-replay.js <data-dir>` replays the real
`Options.gs` and `Scanner.gs` on 60 sessions of NIFTY 5-minute bars
(22 Sep – 18 Dec 2026). Each call is priced with Black-Scholes at the previous
day's India VIX close and filled at the next bar's open with 0.5 premium
points of slippage each side, on 1 lot with Upstox charges. The replay also
runs random entries for comparison.

| Calls | Result |
|---|---|
| All | 78 calls, 46 % won, +0.21 R a call after charges (+0.24 R before; t = 1.4, profit factor 1.49) |
| CE (BUY, STRONG BUY) | 39 calls, 56 % won, +0.35 R |
| PE (SELL, STRONG SELL) | 39 calls, 36 % won, +0.08 R |
| Random entries, same exits | median +0.14 R; 3 of 20 runs did as well |
| More slippage | 1 point a side +0.18 R; 2 points +0.13 R |
| Days to expiry | 1 day: 14 calls +0.23 R; 2–3 days: 5 calls +1.79 R; 4 or more: 59 calls +0.08 R |

Median risk of one lot was ₹2,619 (average premium 157.8), and 24 of the 60
sessions lost money. The result is positive in the model but not
statistically significant. The model also leaves out IV changes, skew and
real bid-ask spreads. Treat the tab's live record as the real test before
trading more than one lot.

---

## Before you trade this with real money

The Backtest tab is not optional. Run it.

It replays the last ~60 days of 5-minute candles and scores every sampled bar
with **exactly the same code the live scanner uses**, with no visibility of
future bars. The honesty rules it enforces:

- Indicators at bar *i* come from bars 0…*i* only — no lookahead.
- Entries fill at the **next bar's open**, never the signal bar's close. You
  cannot trade a candle you are still inside.
- When one bar's range contains both the target and the stop, **the loss is
  booked.** Without tick data you cannot know which came first, and assuming
  the win is the single most common way backtests lie.
- 0.18% round-trip costs come off every trade: about 0.08% of MIS charges
  at ₹1 lakh (brokerage, STT, exchange, GST, stamp) plus 5 bps of slippage
  on each side.
- Intraday trades are squared off at 15:15; nothing carries overnight.

Read the **score-band table** first, before the headline win rate. It shows
win rate and average return bucketed by score. *If the 85–100 band does not
beat the 0–65 band, the score is not ranking anything real*, and raising your
threshold will not help you.

Rough interpretation of the headline numbers:

| Metric | Meaningful if |
|---|---|
| Trades | ≥ 100 (below 30, conclude nothing) |
| Profit factor | ≥ 1.3 |
| Expectancy | positive after costs |
| Max drawdown | you could actually sit through it |

Note the honest limit: Yahoo serves at most ~60 days of 5-minute candles, so
an intraday backtest covers about two months — one market regime. That is
enough to reject a bad strategy, not enough to confirm a good one. For a
longer study, call `runBacktest({timeframe: 'daily'})`, which uses two years
of daily bars.

### Ten-year backtest with backtest-lab (run on your computer)

`tools/backtest/` replays the **real scanner code** (the `.gs` files, loaded
into Node) on history, then judges the trades with the india-trading-skills
**backtest-lab** engine. That engine handles next-open fills, gap-through
stops, exact charges, sweeps, walk-forward tests and Monte Carlo runs.

```text
node tools/backtest/fetch-history.js <data-dir> 10y --intraday   # Yahoo: 10y daily + 60 days of 5-minute bars
node tools/backtest/scanner-signals.js <data-dir>                 # swing rule, every past session (about 7 minutes)
python -I tools/backtest/backtest-scanner.py --skills <...>/india-trading-skills/1.3.0/skills \
    --data <data-dir> --json <data-dir>/report.json --trades-csv <data-dir>/trades.csv   # --entry-n 20 --exit-n 63 by default
node tools/backtest/intraday-replay.js <data-dir> --json <data-dir>/intraday.json
```

- **Swing:** `analyseSwingSymbol` runs on each day's last year of bars
  (`CONFIG.DAILY_RANGE`), as live. A SWING BUY fills at the next open; the
  position ends at the next open after a SWING SELL close, or at the 2 × ATR
  stop (resting from the first day). No target, no time exit. It is compared
  with random entry days using the same exits, and with backtest-lab's own
  `donchian-breakout` with the same windows as an independent check of the
  code. Keep `--entry-n` / `--exit-n` equal to `CONFIG.SWING_RULE`.
- **Intraday:** `analyseSymbol` runs at every 5-minute close up to 14:30.
  It sees the last 5 sessions of 5-minute bars, 6 months of daily bars and
  NIFTY's `analyseMarket` at that moment. Each BUY / SELL fills at the next
  bar's open, with exact MIS charges and a 15:15 square-off.
- Re-run all four commands after changing the scanner. Data stays in
  `<data-dir>` (not in Git).

**Results, 20 Dec 2026**: the app's 60 default stocks, Upstox charges, 5 bps
slippage. The 20-day entry was chosen on 2017–2024 only. The 3-month exit
was chosen afterwards by a walk-forward test that ran to Dec 2026 (below), so
the 2025–2026 column is no longer an untouched hold-out.

| Swing rule (live: in on a 20-day high, out on a 3-month low) | 2017 – 2024 | 2025 – Dec 2026 | Whole period |
|---|---|---|---|
| Trades | 923 | 340 | 1,263 |
| Win rate | 28.0 % | 26.5 % | 27.5 % |
| Expectancy after costs | +1.35 R (t = 6.4) | −0.13 R (t = −1.1) | +0.93 R (t = 5.9), profit factor 2.21 |
| Stocks that made money | 54 of 59 | 21 of 60 | 50 of 60 |
| Median CAGR per stock vs buy & hold | 7.9 % vs 14.3 % | −3.4 % vs 6.6 % | 5.1 % vs 11.6 % |
| Max drawdown (median stock) vs buy & hold | −40.0 % vs −53.6 % | −23.6 % vs −26.9 % | −41.4 % vs −55.3 % |

- **Same code as live:** backtest-lab's own 20/63 breakout entered on the
  same day for 1,251 of the 1,263 trades (99.0 %), +0.97 R.
- **Years** (by exit year): 2017 −0.96 R, 2018 +0.14, 2019 −0.34,
  2020 −0.29, 2021 +4.10, 2022 +1.74, 2023 +0.83, 2024 +4.48,
  2025 −0.09, 2026 +0.55. Trend years carry it; sideways years lose a little.
- **Random entries with the same exits:** +0.64 R (median of 20 runs); none
  of the 20 matched the rule, so the 20-day entry adds about 0.3 R a trade.
- **Stress:** 15 bps slippage +0.89 R; Zerodha charges +0.94 R; NIFTY
  200-day filter +0.70 R (worse). Charges are about 3 % of gross profit.
  Average hold 72 sessions; 834 of the 1,263 trades end at the stop (the
  median trade is −1.05 R).
- **Walk-forward per stock** (3 years in, 1 out, entry 20/40/55 × exit
  20/40/63): median efficiency 0.50, the pass mark; it holds up on 29
  stocks, degrades on 20 and fails on 10.
- **Monte Carlo** at 0.5 % risk a trade: median worst drawdown 18.6 %,
  1 run in 20 worse than 28.4 %, and a 12 % chance of a 25 % drawdown.
- It does not beat buying and holding these stocks; it holds cash part of the
  time. The list is today's large caps, which flatters any long strategy.

**Why the exit is the 3-month low (walk-forward, 20 Dec 2026).** Each year
from 2020 to 2026 used whichever exit (the 20-day, 40-day or 3-month low)
had made the most over the 3 years before it, then was judged on that year:

| 2020 – 2026, chosen without hindsight | Trades | Won | Avg | Total |
|---|---|---|---|---|
| Exit re-chosen each year (the 3-month low in 5 of 7 years) | 929 | 32 % | +1.04 R | +966 R |
| Always the 20-day low | 1,400 | 35 % | +0.57 R | +797 R |
| 200-day trend filter on the stock, re-chosen each year | 1,358 | 35 % | +0.54 R | +734 R (rejected) |

The longer exit was better in 4 of the 7 years and worse in 2021 and 2025.
Longer **entry** windows did worse on 2017–2024 with every exit. On
2025–2026 (20-day low exit) a 40-day high was level with the 20-day high
(−0.10 R against −0.11 R a trade), and a 3-month or 6-month high was worse
(−0.21 R and −0.26 R).

| Replaced / unchanged | Result |
|---|---|
| 20-day high in, 20-day low out (live on 20 Dec 2026, replaced the same day) | 1,936 trades, 33 % won, +0.39 R (t = 5.0); 2017–2024 +0.54 R; 2025–2026 −0.10 R |
| Old score-based swing setups (2,815 trades) | +0.01 R (t = 0.3); 2025–2026 −0.22 R (t = −3.9); walk-forward efficiency 0.12: fails |
| Intraday calls, 22 Sep – 18 Dec 2026 (8,432 trades) | 32.7 % won; −0.19 R before costs, −0.40 R after (t = −29); random entries −0.44 R; 57 of 60 sessions lost |
| NIFTY option buys, same sessions (78 calls, modelled premiums) | 46 % won, +0.21 R after charges (t = 1.4); random entries +0.14 R. See "NIFTY option calls" |

Intraday: every label (STRONG BUY, BUY, SELL, STRONG SELL) loses money even
before charges, and charges take 41 % of gross profit. The calls are still
shown, as asked, with the backtest line and the live track record above
them, so their real results are visible before anyone acts on them.

### Then forward-test

A backtest tells you the idea worked on data the model was tuned against.
Paper trading tells you it works on data nobody has seen. Set
`AUTO_PAPER_TRADE` to `TRUE` in Settings and let it run hands-off for at least
a month, then compare the paper win rate against the backtested win rate. If
paper is materially worse, the backtest was overfitted.

**Only after both look good should broker integration even be discussed.**

---

## Settings reference

Edit values in the **Settings** sheet; they take effect within 5 minutes.

| Key | Default | Meaning |
|---|---|---|
| `PROVIDER` | `NSE_PUBLIC` | `NSE_PUBLIC` \| `YAHOO` \| `UPSTOX` \| `DHAN` \| `KITE`. Public NSE quote context with Yahoo candle fallback is the free default. |
| `CAPITAL` | `100000` | Paper capital used for position sizing |
| `ALERTS_ENABLED` | `TRUE` | Email on strong setups |
| `ALERT_MIN_SCORE` | `75` | Score that triggers an email |
| `ALERT_EMAIL` | *(blank)* | Blank = the account running the script |
| `TRADE_ALERT_EMAIL` | `TRUE` | Also email My trades target / stop-loss alerts |
| `TRADE_CHECK_MINUTES` | `1` | My trades check interval: 1, 5, 10, 15 or 30 (re-run Install auto triggers after changing) |
| `AUTO_PAPER_TRADE` | `FALSE` | Auto-book paper trades on strong signals |
| `AUTO_PAPER_MIN_SCORE` | `78` | Minimum score for an auto paper trade |
| `MAX_OPEN_POSITIONS` | `5` | Cap on simultaneous open paper positions |
| `DASHBOARD_SCAN_LIMIT` | `40` | Max enabled stocks scanned by the web dashboard (3–60; also editable in the app's Stocks tab); menu scans still scan all |
| `DASHBOARD_MIN_SCORE` | `0` | Hide weak results from the dashboard |
| `DASHBOARD_INTELLIGENCE_LIMIT` | `8` | Top symbols enriched with company results and recent news |
| `DASHBOARD_INTELLIGENCE_MODE` | `CACHE_ONLY` | `CACHE_ONLY` keeps page loads fast; run the menu refresh for live Screener/news |
| `NSE_PUBLIC_EXTRA_QUOTE_LIMIT` | `6` | Individual NSE quote calls for symbols missing from the NIFTY index snapshot |
| `NSE_PUBLIC_QUOTE_MODE` | `CACHE_ONLY` | `CACHE_ONLY` avoids live NSE website quote calls during dashboard scans |
| `NSE_PUBLIC_QUOTE_CACHE_SECONDS` | `60` | How long cached NSE public quote snapshots are reused |
| `CORPORATE_ANNOUNCEMENT_LIMIT` | `6` | Top symbols checked for NSE public corporate announcements per scan |
| `FINANCIAL_STATUS_PROVIDER` | `SCREENER` | `SCREENER` public fundamentals by default; `REUTERS` remains optional paid |
| `FINANCIAL_FALLBACK_PROVIDER` | `YAHOO` | Use Yahoo fundamentals only when the primary financial provider fails |
| `SCREENER_MODE` | `CONSOLIDATED` | Try Screener consolidated page first, then standalone |
| `NEWS_PROVIDER` | `GOOGLE_NEWS` | Google News RSS for company headlines |
| `GOOGLE_NEWS_DAYS` | `7` | News lookback window in days |
| `SENTIMENT_PROVIDER` | `GEMINI` | Gemini headline sentiment when `GEMINI_API_KEY` is configured |
| `GEMINI_MODEL` | `gemini-2.0-flash` | Gemini model used for sentiment classification |
| `REUTERS_FINANCIALS_ENDPOINT` | *(blank)* | Optional paid Reuters/LSEG endpoint/proxy URL |
| `REUTERS_FINANCIALS_METHOD` | `GET` | `GET` or `POST` for the optional endpoint/proxy |
| `REUTERS_RIC_SUFFIX` | `.NS` | Default Reuters RIC suffix for NSE equities |

Risk parameters (stop ATR multiple, target R multiples, minimum and maximum
stop %, risk per trade) live in `CONFIG.RISK` in
[Config.gs](apps-script/Config.gs). Score thresholds are in
`CONFIG.THRESHOLDS`.

### Free intelligence setup

Screener.in fundamentals, Google News RSS, NSE public announcements, and the
keyword sentiment fallback need no API key.

Gemini sentiment is optional. To enable it, add this Apps Script
**Script Property**:

| Property | Meaning |
|---|---|
| `GEMINI_API_KEY` | Google AI Studio/Gemini API key used only for headline sentiment |

If the key is missing, the dashboard still classifies headlines using the
built-in keyword scan and labels that fallback clearly.

### Optional Reuters/LSEG setup

Reuters/LSEG remains in the code as an optional paid integration. Set
`FINANCIAL_STATUS_PROVIDER=REUTERS` only after you have a licensed endpoint or
private proxy in Script Properties. Without that endpoint, a stale Reuters
setting automatically falls back to Screener.in.

---

## Upgrading to a real-time feed

Once the strategy has earned it:

**Dhan** — open an account, generate an access token, then in Apps Script go to
**Project Settings → Script Properties** and add `DHAN_ACCESS_TOKEN` and
`DHAN_CLIENT_ID`. Set `PROVIDER` to `DHAN` in Settings. The instrument master
is downloaded and cached automatically on first use.

**Upstox** — same, with `UPSTOX_ACCESS_TOKEN` and `PROVIDER` = `UPSTOX`. Note
that Upstox tokens expire daily and must be refreshed through their OAuth flow.

Both adapters fall back to Yahoo with a warning in the Log sheet if the token
is missing, so a expired token degrades the app rather than breaking it.

---

## Troubleshooting

**Sign-in says "not switched on yet" or "not allowed from this web
address".** Do the one-time Firebase console steps in
[Phone app](#phone-app-accounts-stocks-trades-and-target-alerts): start
Authentication, enable Email/Password and Google, and add
`nextrade-in.web.app` to the authorized domains.

**The owner's account shows "NSE + Yahoo" instead of Upstox.** Open
Account (top right). If the *Market data* box says Upstox rejected the token,
Upstox tokens expire every day: save a fresh one in Apps Script → Project
Settings → Script Properties → `UPSTOX_ACCESS_TOKEN`; the next scan uses
Upstox again. A saved token is used even when the Settings sheet says
`PROVIDER = NSE_PUBLIC` (the default) or `YAHOO`; set `OFFICIAL` to stay on
the free feed on purpose. Use Upstox's **Analytics Token** (Upstox → Apps →
My Apps → Analytics; valid one year, read-only) instead of the daily access
token. If there is no **Admin** tag, the account was not recognised as
the owner's: the backend compares the sign-in email with the script owner
(`Session.getEffectiveUser()`, blank in some web-app requests), then the
Google Sheet's owner, then the `OWNER_EMAIL` Script Property that the
1-minute trigger records (`ownerEmail_` in `Users.gs`). An account that
becomes the admin later is upgraded on its next request and gets the sheet
data copied in.

**A user says their verification email never came.** Account → **Send
verification link**, and check the spam folder. Firebase sends it from
`noreply@vinay-trade-desk.firebaseapp.com`.

If the dashboard says no stocks could be analysed, run
**Trading Assistant > Setup / repair sheets** once, then run
**Trading Assistant > Test data connection**. The setup repair updates stale
2026 symbols such as `TATAMOTORS -> TMPV` and `LTIM -> LTM`. The scanner also
accepts common pasted formats such as `NSE:TCS` and `TCS.NS`, but the safest
Stocks sheet format is the plain NSE trading symbol: `TCS`, `INFY`,
`RELIANCE`.

If the dashboard says **"The scanner data endpoint could not be reached"** or
**"Exceeded maximum execution time"**:

1. In Apps Script, use **Deploy > Manage deployments > Edit > New version >
   Deploy** so the web app serves the latest files.
2. Reload the spreadsheet and run **Trading Assistant > Setup / repair sheets**
   once. This adds the free-source settings and migrates old empty Upstox or
   Reuters defaults to `NSE_PUBLIC` and `SCREENER`.
3. In the Settings sheet, confirm these fast dashboard values:

   ```text
   PROVIDER=NSE_PUBLIC
   DASHBOARD_SCAN_LIMIT=15
   DASHBOARD_INTELLIGENCE_MODE=CACHE_ONLY
   DASHBOARD_INTELLIGENCE_LIMIT=8
   NSE_PUBLIC_QUOTE_MODE=CACHE_ONLY
   NSE_PUBLIC_EXTRA_QUOTE_LIMIT=6
   CORPORATE_ANNOUNCEMENT_LIMIT=6
   FINANCIAL_STATUS_PROVIDER=SCREENER
   NEWS_PROVIDER=GOOGLE_NEWS
   ```

4. Run **Trading Assistant > Test data connection** and **Test financial
   status** before opening the dashboard again.
5. After the dashboard loads, use **Trading Assistant > Refresh company
   intelligence** when you want fresh Screener.in, Google News RSS, NSE
   announcement, and optional Gemini sentiment data. If that manual refresh
   times out, reduce `DASHBOARD_INTELLIGENCE_LIMIT` to `3` and retry.

If the dashboard says **"A scanner request is already running"**, another
Apps Script execution is still scanning. The dashboard now waits briefly for
that scan and then retries automatically. If it repeats for several minutes,
open Apps Script **Executions**, wait for the old run to finish, then lower
`DASHBOARD_SCAN_LIMIT` to `10` before retrying.

---

## Known limits

- **Apps Script caps executions at 6 minutes.** Scans batch requests via
  `UrlFetchApp.fetchAll()`, which keeps ~200 symbols feasible. The backtester
  samples every 3rd bar and stops cleanly at 4.5 minutes, reporting partial
  coverage rather than pretending it covered everything.
- **NSE public endpoints can rate-limit or block Apps Script** because they are
  public website endpoints, not a contracted data feed. The scanner keeps
  working from fallback candles when that happens.
- **Fallback intraday candles are delayed** and occasionally rate-limit the
  shared Google IP range with HTTP 429.
- **No corporate-action adjustment** on intraday data. A stock that has just
  gone ex-dividend or split will produce a spurious gap signal for a day.
- **No options, futures, or short-selling constraints** are modelled. A SHORT
  signal on a stock outside the F&O ban list still may not be shortable
  intraday in your account.
- **The backtest cannot resolve intra-bar sequence.** It always books the
  pessimistic outcome, which understates results slightly. That is the correct
  direction to be wrong in.

---

## Disclaimer

This software ranks technical setups computed from historical price data. It
does not predict the future. No score it produces is a probability of profit
until you have validated it yourself in the Backtest tab and then
forward-tested it on paper.

Public/free data can be delayed, rate-limited, or incomplete, so levels shown
by the default setup are indicative rather than executable.

This is not investment advice, and it is not produced by a SEBI-registered
investment adviser. Every signal can be wrong, including the high-scoring
ones. Intraday trading loses money for the large majority of retail
participants. Trade only with money you can afford to lose entirely, and use a
stop loss on every position.
