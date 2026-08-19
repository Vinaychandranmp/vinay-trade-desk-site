# Trading Assistant — NSE intraday scanner, signal engine & paper-trading dashboard

A Google Sheets + Apps Script web app that scans NSE stocks, scores each one
0–100 on seven technical dimensions, and produces an entry range, target,
stop loss, position size, and a **data-derived entry and exit time window** —
then lets you backtest and paper-trade the whole thing before risking money.

This repository contains the complete, working V1: the data layer, the
indicator library, the scoring engine, the risk engine, the timing model, the
backtester, the paper-trading book, the email alerts and the dashboard.

---

## The missing piece, solved

Your original plan stopped at `NSE/BSE → market-data provider → Apps Script`.
Here is how that is resolved.

**You cannot scrape NSE directly from Apps Script.** `www.nseindia.com`
requires a browser TLS fingerprint plus a cookie handshake and returns
401/403 to `UrlFetchApp`. Every tutorial claiming otherwise stopped working
years ago. Do not build on it.

`DataProvider.gs` therefore implements a **pluggable provider layer**. All
providers return the same normalised shape, so nothing downstream changes when
you upgrade the feed:

| Provider | Cost | Latency | Setup | Use it for |
|---|---|---|---|---|
| **Yahoo Finance** (default) | Free | ~15 min delay | None — works immediately | Building, backtesting, paper trading |
| **Dhan** | Free with an account | Real time | Account + API token | Live signals |
| **Upstox** | Free with an account | Real time | Account + API token | Live signals |

Yahoo's `query1.finance.yahoo.com/v8/finance/chart/TCS.NS` endpoint returns
genuine NSE OHLCV candles at 5-minute and daily resolution, with no key and no
signup. The 15-minute delay makes it unsuitable for live execution but
perfectly suitable for everything you need to do first — which is find out
whether the strategy has any edge at all.

Switch providers by changing one cell (`PROVIDER`) in the Settings sheet.

---

## Setup — about 10 minutes

### 1. Create the spreadsheet

Create a new Google Sheet named **Trading Assistant**. Do not create any tabs
by hand; the script builds them.

### 2. Open the script editor

**Extensions → Apps Script**. Delete the default `Code.gs` stub.

### 3. Add the files

Create each file below and paste in the matching contents from
[apps-script/](apps-script/). Names must match exactly.

| In Apps Script | Type | Source |
|---|---|---|
| `Config` | Script | [Config.gs](apps-script/Config.gs) |
| `DataProvider` | Script | [DataProvider.gs](apps-script/DataProvider.gs) |
| `Indicators` | Script | [Indicators.gs](apps-script/Indicators.gs) |
| `TimingModel` | Script | [TimingModel.gs](apps-script/TimingModel.gs) |
| `Scanner` | Script | [Scanner.gs](apps-script/Scanner.gs) — scoring + risk engine |
| `Backtest` | Script | [Backtest.gs](apps-script/Backtest.gs) |
| `PaperTrade` | Script | [PaperTrade.gs](apps-script/PaperTrade.gs) |
| `Alerts` | Script | [Alerts.gs](apps-script/Alerts.gs) |
| `WebApp` | Script | [WebApp.gs](apps-script/WebApp.gs) |
| `Setup` | Script | [Setup.gs](apps-script/Setup.gs) |
| `Index` | **HTML** | [Index.html](apps-script/Index.html) |

Then set the manifest: **Project Settings → tick "Show appsscript.json"**,
open `appsscript.json` in the editor, and replace it with
[appsscript.json](apps-script/appsscript.json). This sets the timezone to
`Asia/Kolkata`, which the entire timing model depends on.

*Faster alternative, if you have Node installed:* `npm i -g @google/clasp`,
then `clasp login`, `clasp clone <scriptId>`, copy the `apps-script/` files
into the cloned folder, and `clasp push`.

### 4. Build the sheets

In the Apps Script editor, select `setupTradingAssistant` from the function
dropdown and click **Run**. Authorise when prompted (it is your own script;
the "unverified app" warning is expected — click *Advanced → Go to project*).

This creates and formats six tabs and seeds 61 NSE stocks, 53 of them enabled:

- **Stocks** — your universe. Set `Enabled` to `FALSE` to skip one.
- **Signals** — every signal ever generated, appended.
- **PaperTrades** — the forward-testing book.
- **Backtest** — the latest backtest report.
- **Settings** — runtime configuration, no code edits needed.
- **Log** — diagnostics.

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
- Who has access: **Only myself** (change to *Anyone with the link* only if you
  genuinely want it public — it exposes your signals and your paper book)

Click **Deploy** and open the URL. First load runs a full scan and takes
30–90 seconds.

### 7. Automate it

Menu → **⏰ Install auto triggers**. This scans every 15 minutes during market
hours and marks open paper trades to market every 5 minutes.

---

## What the dashboard gives you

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
- 0.06% round-trip costs (brokerage + STT + slippage) come off every trade.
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
| `PROVIDER` | `UPSTOX` | `UPSTOX` \| `YAHOO` \| `DHAN` \| `KITE`. Upstox requires `UPSTOX_ACCESS_TOKEN`; Yahoo is the delayed fallback. |
| `CAPITAL` | `100000` | Paper capital used for position sizing |
| `ALERTS_ENABLED` | `TRUE` | Email on strong setups |
| `ALERT_MIN_SCORE` | `75` | Score that triggers an email |
| `ALERT_EMAIL` | *(blank)* | Blank = the account running the script |
| `AUTO_PAPER_TRADE` | `FALSE` | Auto-book paper trades on strong signals |
| `AUTO_PAPER_MIN_SCORE` | `78` | Minimum score for an auto paper trade |
| `MAX_OPEN_POSITIONS` | `5` | Cap on simultaneous open paper positions |
| `DASHBOARD_MIN_SCORE` | `0` | Hide weak results from the dashboard |

Risk parameters (stop ATR multiple, target R multiples, minimum and maximum
stop %, risk per trade) live in `CONFIG.RISK` in
[Config.gs](apps-script/Config.gs). Score thresholds are in
`CONFIG.THRESHOLDS`.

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

If the dashboard says no stocks could be analysed, run
**Trading Assistant > Setup / repair sheets** once, then run
**Trading Assistant > Test data connection**. The setup repair updates stale
2026 symbols such as `TATAMOTORS -> TMPV` and `LTIM -> LTM`. The scanner also
accepts common pasted formats such as `NSE:TCS` and `TCS.NS`, but the safest
Stocks sheet format is the plain NSE trading symbol: `TCS`, `INFY`,
`RELIANCE`.

---

## Known limits

- **Apps Script caps executions at 6 minutes.** Scans batch requests via
  `UrlFetchApp.fetchAll()`, which keeps ~200 symbols feasible. The backtester
  samples every 3rd bar and stops cleanly at 4.5 minutes, reporting partial
  coverage rather than pretending it covered everything.
- **Yahoo intraday is ~15 minutes delayed** and occasionally rate-limits the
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

Intraday data from the default provider is delayed by roughly 15 minutes, so
the levels displayed are indicative rather than executable.

This is not investment advice, and it is not produced by a SEBI-registered
investment adviser. Every signal can be wrong, including the high-scoring
ones. Intraday trading loses money for the large majority of retail
participants. Trade only with money you can afford to lose entirely, and use a
stop loss on every position.
