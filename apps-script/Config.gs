/**
 * Config.gs — central configuration for the Trading Assistant.
 *
 * Apps Script shares one global scope across all .gs files, so CONFIG
 * declared here is visible everywhere.
 */

var CONFIG = {

  // ---------------------------------------------------------------
  // Sheet names
  // ---------------------------------------------------------------
  SHEETS: {
    STOCKS:       'Stocks',
    SIGNALS:      'Signals',
    PAPER_TRADES: 'PaperTrades',
    BACKTEST:     'Backtest',
    SETTINGS:     'Settings',
    LOG:          'Log'
  },

  // ---------------------------------------------------------------
  // Market data provider
  //   'YAHOO'  -> free, no key, ~15 min delayed. Works out of the box.
  //   'DHAN'   -> broker API, real time. Needs DHAN_ACCESS_TOKEN.
  //   'UPSTOX' -> broker API, real time. Needs UPSTOX_ACCESS_TOKEN.
  //   'KITE'   -> Kite Connect API, near-live REST scans. Needs daily login.
  // Change with: Trading Assistant > Settings, or edit Settings sheet.
  // ---------------------------------------------------------------
  PROVIDER: 'UPSTOX',

  // NSE symbol suffix used by Yahoo Finance
  YAHOO_SUFFIX: '.NS',

  // Benchmark indices
  INDEX: {
    NIFTY:      '^NSEI',
    BANKNIFTY:  '^NSEBANK'
  },

  // ---------------------------------------------------------------
  // Candle settings
  // ---------------------------------------------------------------
  INTRADAY_INTERVAL: '5m',    // 1m, 2m, 5m, 15m, 30m, 60m
  INTRADAY_RANGE:    '5d',    // Yahoo caps 5m data at ~60d, 1m at 7d
  DAILY_INTERVAL:    '1d',
  DAILY_RANGE:       '6mo',

  // ---------------------------------------------------------------
  // Network / throughput
  // Apps Script has a 6-minute execution cap, so symbols are fetched
  // in parallel batches via UrlFetchApp.fetchAll().
  // ---------------------------------------------------------------
  FETCH_BATCH_SIZE: 20,
  FETCH_TIMEOUT_MS: 20000,
  DAILY_CACHE_MINUTES: 360,   // daily candles change once a day
  DASHBOARD_CACHE_SECONDS: 45, // keep live scans fresh without over-polling
  LIVE_REFRESH_SECONDS: 60,    // browser rescan cadence while market is open

  // ---------------------------------------------------------------
  // Indicator periods
  // ---------------------------------------------------------------
  EMA_FAST: 9,
  EMA_MID:  20,
  EMA_SLOW: 50,
  EMA_LONG: 200,
  RSI_PERIOD: 14,
  MACD: { fast: 12, slow: 26, signal: 9 },
  ATR_PERIOD: 14,
  VOL_AVG_PERIOD: 20,
  MIN_INTRADAY_BARS: 40,

  // ---------------------------------------------------------------
  // Risk engine
  // ---------------------------------------------------------------
  RISK: {
    SL_ATR_MULT:       1.5,   // stop loss distance in ATRs

    // Targets are set in multiples of the risk ACTUALLY taken, not in
    // ATRs. This matters: the stop gets widened by MIN_SL_PCT on
    // low-volatility large caps, and an ATR-derived target does not
    // widen with it — which silently pins risk:reward below 1.0 and
    // demotes every such stock to WAIT forever.
    TARGET_R_MULT:     2.0,   // primary target = 2R
    TARGET2_R_MULT:    3.5,   // stretch target = 3.5R

    ENTRY_BUFFER_ATR:  0.20,  // entry range width
    MIN_RISK_REWARD:   1.5,   // below this a BUY is downgraded to WAIT
    MAX_SL_PCT:        2.5,   // never risk more than this % per trade
    MIN_SL_PCT:        0.35,  // never place an unrealistically tight SL
    CAPITAL:           100000,// paper capital for position sizing
    RISK_PER_TRADE_PCT: 1.0   // % of capital risked per trade
  },

  // ---------------------------------------------------------------
  // Signal thresholds (0-100 score)
  // ---------------------------------------------------------------
  THRESHOLDS: {
    STRONG: 75,
    NORMAL: 65,
    WAIT:   52
  },

  // Liquidity filter — skip illiquid counters
  MIN_AVG_VOLUME: 50000,
  MIN_PRICE: 20,

  // ---------------------------------------------------------------
  // Market hours (IST)
  // ---------------------------------------------------------------
  MARKET: {
    OPEN_MIN:  9 * 60 + 15,   // 09:15
    CLOSE_MIN: 15 * 60 + 30,  // 15:30
    NO_NEW_ENTRY_AFTER: 14 * 60 + 30, // 14:30 — too late for intraday
    SQUARE_OFF: 15 * 60 + 15  // 15:15
  },

  // ---------------------------------------------------------------
  // Alerts
  // ---------------------------------------------------------------
  ALERTS: {
    ENABLED: true,
    MIN_SCORE: 75,
    EMAIL: ''                 // blank = use the deploying account's email
  },

  VERSION: '1.0.0'
};

/**
 * Reads an override from the Settings sheet, falling back to the
 * hard-coded CONFIG value. Lets you retune without editing code.
 */
function setting(key, fallback) {
  const cache = CacheService.getScriptCache();
  const cached = cache.get('setting_' + key);
  if (cached !== null) {
    try { return JSON.parse(cached); } catch (e) { /* fall through */ }
  }

  const sheet = ss_().getSheetByName(CONFIG.SHEETS.SETTINGS);
  if (!sheet) return fallback;

  const rows = sheet.getDataRange().getValues();
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][0]).trim() === key) {
      let v = rows[i][1];
      if (v === 'TRUE' || v === true) v = true;
      if (v === 'FALSE' || v === false) v = false;
      cache.put('setting_' + key, JSON.stringify(v), 300);
      return v;
    }
  }
  return fallback;
}

/** Clears the short-lived settings used by a manual dashboard rescan. */
function clearLiveDashboardCache_() {
  const cache = CacheService.getScriptCache();
  cache.removeAll([
    'dashboard',
    'setting_PROVIDER',
    'setting_DASHBOARD_CACHE_SECONDS',
    'setting_LIVE_REFRESH_SECONDS',
    'setting_DASHBOARD_MIN_SCORE'
  ]);
}

/** Active spreadsheet handle. */
function ss_() {
  return SpreadsheetApp.getActiveSpreadsheet();
}

/** Appends a line to the Log sheet (best effort, never throws). */
function logLine(level, message) {
  try {
    const sheet = ss_().getSheetByName(CONFIG.SHEETS.LOG);
    if (!sheet) return;
    sheet.appendRow([new Date(), level, String(message).slice(0, 500)]);
    if (sheet.getLastRow() > 2000) {
      sheet.deleteRows(2, 1000);
    }
  } catch (e) { /* logging must never break the run */ }
}
