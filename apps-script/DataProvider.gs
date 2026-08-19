/**
 * DataProvider.gs — THE MISSING PIECE.
 *
 *   NSE/BSE  ->  market-data provider  ->  Apps Script  ->  Signals
 *
 * Why not scrape NSE directly?
 *   www.nseindia.com rejects UrlFetchApp. It requires a browser TLS
 *   fingerprint plus a cookie handshake, and returns 401/403 to Apps
 *   Script. Anything you read online claiming otherwise stopped
 *   working years ago. Do not build on it.
 *
 * What actually works from Apps Script:
 *   YAHOO  - query1.finance.yahoo.com chart API. Real NSE OHLCV,
 *            5m and 1d candles, no API key, no signup.
 *            ~15 minute delay on intraday. Good enough to build,
 *            backtest and paper-trade the whole strategy.
 *   DHAN   - real-time, free API for account holders.
 *   UPSTOX - real-time, free API for account holders.
 *
 * Every provider returns the SAME normalised shape, so the scanner,
 * risk engine and dashboard never change when you upgrade the feed:
 *
 *   {
 *     symbol: 'TCS',
 *     ok: true,
 *     ltp: 3421.5,
 *     prevClose: 3390.2,
 *     bars: [ {t: Date, o, h, l, c, v}, ... ]   // oldest -> newest
 *   }
 */

// =====================================================================
// Public API
// =====================================================================

/**
 * Fetches intraday candles for many symbols in parallel batches.
 * @param {string[]} symbols e.g. ['TCS','INFY']
 * @return {Object} map of symbol -> normalised series
 */
function fetchIntradayBatch(symbols) {
  if (!Array.isArray(symbols)) {
    throw new Error('fetchIntradayBatch needs a symbol array. Run testDataProvider instead.');
  }
  if (!symbols.length) return {};

  const provider = providerStatus_().active;
  switch (provider) {
    case 'DHAN':   return DhanProvider_.intradayBatch(symbols);
    case 'UPSTOX': return UpstoxProvider_.intradayBatch(symbols);
    case 'KITE':   return KiteProvider_.intradayBatch(symbols);
    default:       return YahooProvider_.batch(
                     symbols, CONFIG.INTRADAY_INTERVAL, CONFIG.INTRADAY_RANGE);
  }
}

/**
 * Resolves the feed that will really be used. This avoids presenting a
 * delayed Yahoo fallback as though it were a live broker connection.
 */
function providerStatus_() {
  const configured = String(setting('PROVIDER', CONFIG.PROVIDER) || 'YAHOO')
    .trim().toUpperCase();
  const props = PropertiesService.getScriptProperties();
  const upstoxReady = !!props.getProperty('UPSTOX_ACCESS_TOKEN');
  // Existing sheets may still contain PROVIDER=YAHOO. Prefer the broker feed
  // once its token is configured, unless the user explicitly selects another broker.
  const selected = configured === 'YAHOO' && upstoxReady ? 'UPSTOX' : configured;

  if (selected === 'DHAN') {
    const ready = !!props.getProperty('DHAN_ACCESS_TOKEN') &&
                  !!props.getProperty('DHAN_CLIENT_ID');
    return {
      selected: selected,
      active: ready ? 'DHAN' : 'YAHOO',
      live: ready,
      credentialsReady: ready,
      note: ready
        ? 'Dhan broker feed - refreshed from the broker on each scan'
        : 'Dhan credentials are missing - using delayed Yahoo Finance instead',
      marketContextNote: 'NIFTY context currently uses delayed Yahoo Finance data.'
    };
  }

  if (selected === 'UPSTOX') {
    const ready = upstoxReady;
    return {
      selected: selected,
      active: ready ? 'UPSTOX' : 'YAHOO',
      live: ready,
      credentialsReady: ready,
      note: ready
        ? (configured === 'YAHOO'
          ? 'Upstox broker feed - activated from the configured Upstox token'
          : 'Upstox broker feed - refreshed from the broker on each scan')
        : 'Upstox access token is missing - using delayed Yahoo Finance instead',
      marketContextNote: 'NIFTY context currently uses delayed Yahoo Finance data.'
    };
  }

  if (selected === 'KITE') {
    return kiteConnectionStatus_();
  }

  return {
    selected: selected === 'YAHOO' ? selected : 'YAHOO',
    active: 'YAHOO',
    live: false,
    credentialsReady: selected === 'YAHOO',
    note: selected === 'YAHOO'
      ? 'Yahoo Finance - intraday data is delayed by roughly 15 minutes'
      : 'Unknown provider ' + selected + ' - using delayed Yahoo Finance instead',
    marketContextNote: 'NIFTY context uses delayed Yahoo Finance data.'
  };
}

/**
 * Fetches daily candles. Cached for the session because daily bars
 * only change once per day and this halves the network cost of a scan.
 */
function fetchDailyBatch(symbols) {
  const cache = CacheService.getScriptCache();
  const out = {};
  const missing = [];

  symbols.forEach(function (s) {
    const hit = cache.get('daily_' + s);
    if (hit) {
      try {
        out[s] = reviveSeries_(JSON.parse(hit));
        return;
      } catch (e) { /* fall through to refetch */ }
    }
    missing.push(s);
  });

  if (missing.length) {
    const fresh = YahooProvider_.batch(
      missing, CONFIG.DAILY_INTERVAL, CONFIG.DAILY_RANGE);

    Object.keys(fresh).forEach(function (s) {
      out[s] = fresh[s];
      if (fresh[s].ok) {
        try {
          // Cache only the last 220 bars — enough for EMA200, small enough
          // to stay under the 100KB per-key cache limit.
          const trimmed = Object.assign({}, fresh[s], {
            bars: fresh[s].bars.slice(-220)
          });
          cache.put('daily_' + s, JSON.stringify(trimmed),
                    CONFIG.DAILY_CACHE_MINUTES * 60);
        } catch (e) { /* cache is optional */ }
      }
    });
  }

  return out;
}

/** Fetches one index (NIFTY / BANKNIFTY) intraday + daily. */
function fetchIndex(indexSymbol) {
  if (providerStatus_().active === 'KITE') {
    return KiteProvider_.fetchIndex(indexSymbol);
  }
  const intra = YahooProvider_.batch(
    [indexSymbol], CONFIG.INTRADAY_INTERVAL, CONFIG.INTRADAY_RANGE, true);
  const daily = YahooProvider_.batch(
    [indexSymbol], CONFIG.DAILY_INTERVAL, '3mo', true);
  return {
    intraday: intra[indexSymbol],
    daily: daily[indexSymbol]
  };
}

// =====================================================================
// Yahoo Finance provider
// =====================================================================

var YahooProvider_ = {

  BASE: 'https://query1.finance.yahoo.com/v8/finance/chart/',

  /** Maps an NSE trading symbol to a Yahoo ticker. */
  ticker: function (symbol, isIndex) {
    symbol = cleanSymbol_(symbol);
    if (isIndex || symbol.charAt(0) === '^') return symbol;
    if (symbol.indexOf('.') !== -1) return symbol; // already suffixed
    return symbol + CONFIG.YAHOO_SUFFIX;
  },

  url: function (symbol, interval, range, isIndex) {
    return this.BASE + encodeURIComponent(this.ticker(symbol, isIndex)) +
      '?interval=' + interval +
      '&range=' + range +
      '&includePrePost=false' +
      '&events=div%2Csplit';
  },

  /**
   * Fetches many symbols using UrlFetchApp.fetchAll(), which issues the
   * requests concurrently. Sequential fetches would blow the 6-minute
   * execution limit at ~50 symbols; batched, 200 symbols is comfortable.
   */
  batch: function (symbols, interval, range, isIndex) {
    const out = {};
    const size = CONFIG.FETCH_BATCH_SIZE;

    for (let i = 0; i < symbols.length; i += size) {
      const chunk = symbols.slice(i, i + size);

      const requests = chunk.map(function (s) {
        return {
          url: YahooProvider_.url(s, interval, range, isIndex),
          method: 'get',
          muteHttpExceptions: true,
          followRedirects: true,
          headers: {
            // Yahoo returns 429/403 to the default Apps Script UA.
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ' +
                          'AppleWebKit/537.36 (KHTML, like Gecko) ' +
                          'Chrome/122.0 Safari/537.36',
            'Accept': 'application/json,text/plain,*/*',
            'Accept-Language': 'en-US,en;q=0.9'
          }
        };
      });

      let responses;
      try {
        responses = UrlFetchApp.fetchAll(requests);
      } catch (e) {
        logLine('ERROR', 'fetchAll failed: ' + e);
        chunk.forEach(function (s) {
          out[s] = { symbol: s, ok: false, error: String(e), bars: [] };
        });
        continue;
      }

      responses.forEach(function (resp, k) {
        out[chunk[k]] = YahooProvider_.parse(chunk[k], resp);
      });
    }

    return out;
  },

  parse: function (symbol, resp) {
    const fail = function (msg) {
      return { symbol: symbol, ok: false, error: msg, bars: [] };
    };

    try {
      if (resp.getResponseCode() !== 200) {
        return fail('HTTP ' + resp.getResponseCode());
      }

      const json = JSON.parse(resp.getContentText());
      const result = json && json.chart && json.chart.result &&
                     json.chart.result[0];
      if (!result) {
        const err = json && json.chart && json.chart.error;
        return fail(err ? (err.description || err.code) : 'empty result');
      }

      const ts = result.timestamp || [];
      const q  = result.indicators && result.indicators.quote &&
                 result.indicators.quote[0];
      if (!q || !ts.length) return fail('no candles');

      const bars = [];
      for (let i = 0; i < ts.length; i++) {
        const o = q.open[i], h = q.high[i], l = q.low[i], c = q.close[i];
        // Yahoo emits nulls for halted / no-trade slots. Drop them —
        // carrying them forward silently corrupts every indicator.
        if (o == null || h == null || l == null || c == null) continue;
        bars.push({
          t: new Date(ts[i] * 1000),
          o: o, h: h, l: l, c: c,
          v: q.volume && q.volume[i] != null ? q.volume[i] : 0
        });
      }

      if (!bars.length) return fail('all candles null');

      const meta = result.meta || {};
      return {
        symbol: symbol,
        ok: true,
        ltp: meta.regularMarketPrice != null
               ? meta.regularMarketPrice
               : bars[bars.length - 1].c,
        prevClose: meta.chartPreviousClose != null
               ? meta.chartPreviousClose
               : (meta.previousClose != null ? meta.previousClose : null),
        currency: meta.currency || 'INR',
        exchange: meta.exchangeName || 'NSI',
        bars: bars
      };

    } catch (e) {
      return fail(String(e));
    }
  }
};

// =====================================================================
// Dhan provider (real-time) — fill in a token to activate
// =====================================================================

var DhanProvider_ = {

  /**
   * Dhan needs a securityId per symbol, not the trading symbol. Load
   * the instrument master once and cache it in Script Properties:
   *   https://images.dhan.co/api-data/api-scrip-master.csv
   * Then set PROVIDER=DHAN in the Settings sheet.
   */
  intradayBatch: function (symbols) {
    const token = PropertiesService.getScriptProperties()
                    .getProperty('DHAN_ACCESS_TOKEN');
    const clientId = PropertiesService.getScriptProperties()
                    .getProperty('DHAN_CLIENT_ID');

    if (!token || !clientId) {
      logLine('WARN', 'DHAN selected but no token — falling back to Yahoo');
      return YahooProvider_.batch(
        symbols, CONFIG.INTRADAY_INTERVAL, CONFIG.INTRADAY_RANGE);
    }

    const map = getDhanSecurityMap_();
    const out = {};
    const size = CONFIG.FETCH_BATCH_SIZE;

    for (let i = 0; i < symbols.length; i += size) {
      const chunk = symbols.slice(i, i + size);

      const requests = chunk.map(function (s) {
        return {
          url: 'https://api.dhan.co/v2/charts/intraday',
          method: 'post',
          contentType: 'application/json',
          muteHttpExceptions: true,
          headers: { 'access-token': token, 'client-id': clientId },
          payload: JSON.stringify({
            securityId: map[s] || '',
            exchangeSegment: 'NSE_EQ',
            instrument: 'EQUITY',
            interval: String(parseInt(CONFIG.INTRADAY_INTERVAL, 10) || 5),
            fromDate: isoDaysAgo_(5),
            toDate: isoDaysAgo_(0)
          })
        };
      });

      UrlFetchApp.fetchAll(requests).forEach(function (resp, k) {
        out[chunk[k]] = DhanProvider_.parse(chunk[k], resp);
      });
    }
    return out;
  },

  parse: function (symbol, resp) {
    try {
      if (resp.getResponseCode() !== 200) {
        return { symbol: symbol, ok: false,
                 error: 'HTTP ' + resp.getResponseCode(), bars: [] };
      }
      const d = JSON.parse(resp.getContentText());
      const bars = [];
      for (let i = 0; i < (d.timestamp || []).length; i++) {
        bars.push({
          t: new Date(d.timestamp[i] * 1000),
          o: d.open[i], h: d.high[i], l: d.low[i], c: d.close[i],
          v: d.volume[i] || 0
        });
      }
      if (!bars.length) return { symbol: symbol, ok: false,
                                 error: 'no candles', bars: [] };
      return {
        symbol: symbol, ok: true,
        ltp: bars[bars.length - 1].c,
        prevClose: null,
        bars: bars
      };
    } catch (e) {
      return { symbol: symbol, ok: false, error: String(e), bars: [] };
    }
  }
};

function getDhanSecurityMap_() {
  const props = PropertiesService.getScriptProperties();
  const cached = props.getProperty('DHAN_SECURITY_MAP');
  if (cached) {
    try { return JSON.parse(cached); } catch (e) { /* rebuild */ }
  }

  const map = {};
  try {
    const csv = UrlFetchApp.fetch(
      'https://images.dhan.co/api-data/api-scrip-master.csv',
      { muteHttpExceptions: true }).getContentText();
    const rows = Utilities.parseCsv(csv);
    const head = rows[0].map(function (h) { return h.trim().toUpperCase(); });
    const iSeg = head.indexOf('SEM_EXM_EXCH_ID');
    const iSym = head.indexOf('SEM_TRADING_SYMBOL');
    const iId  = head.indexOf('SEM_SMST_SECURITY_ID');
    const iSer = head.indexOf('SEM_SERIES');

    for (let i = 1; i < rows.length; i++) {
      const r = rows[i];
      if (r[iSeg] !== 'NSE') continue;
      if (iSer !== -1 && r[iSer] && r[iSer].trim() !== 'EQ') continue;
      map[String(r[iSym]).trim()] = String(r[iId]).trim();
    }
    props.setProperty('DHAN_SECURITY_MAP', JSON.stringify(map));
  } catch (e) {
    logLine('ERROR', 'Dhan scrip master failed: ' + e);
  }
  return map;
}

// =====================================================================
// Upstox provider (real-time) — fill in a token to activate
// =====================================================================

var UpstoxProvider_ = {

  intradayBatch: function (symbols) {
    const token = PropertiesService.getScriptProperties()
                    .getProperty('UPSTOX_ACCESS_TOKEN');
    if (!token) {
      logLine('WARN', 'UPSTOX selected but no token — falling back to Yahoo');
      return YahooProvider_.batch(
        symbols, CONFIG.INTRADAY_INTERVAL, CONFIG.INTRADAY_RANGE);
    }

    const map = getUpstoxInstrumentMap_();
    const out = {};
    const size = CONFIG.FETCH_BATCH_SIZE;
    const interval = Math.max(1, parseInt(CONFIG.INTRADAY_INTERVAL, 10) || 5);
    const toDate = upstoxDate_(0);
    const fromDate = upstoxDate_(-Math.max(5, upstoxRangeDays_()));

    for (let i = 0; i < symbols.length; i += size) {
      const chunk = symbols.slice(i, i + size);
      const requestPairs = chunk.map(function (s) {
        const key = map[s];
        if (!key) {
          out[s] = { symbol: s, ok: false,
                     error: 'Upstox instrument key not found', bars: [] };
          return null;
        }
        const encodedKey = encodeURIComponent(key);
        return {
          symbol: s,
          request: {
            url: 'https://api.upstox.com/v3/historical-candle/' + encodedKey +
                 '/minutes/' + interval + '/' + toDate + '/' + fromDate,
            method: 'get',
            muteHttpExceptions: true,
            headers: {
              'Authorization': 'Bearer ' + token,
              'Accept': 'application/json',
              'Content-Type': 'application/json'
            }
          }
        };
      });

      const usable = requestPairs.filter(function (pair) { return !!pair; });
      if (!usable.length) continue;
      const requests = usable.map(function (pair) { return pair.request; });
      UrlFetchApp.fetchAll(requests).forEach(function (resp, k) {
        const symbol = usable[k].symbol;
        out[symbol] = UpstoxProvider_.parse(symbol, resp);
      });
    }
    return out;
  },

  parse: function (symbol, resp) {
    try {
      if (resp.getResponseCode() !== 200) {
        const body = safeJson_(resp.getContentText());
        const detail = body && body.errors && body.errors[0] &&
          (body.errors[0].message || body.errors[0].errorCode);
        return { symbol: symbol, ok: false,
                 error: 'HTTP ' + resp.getResponseCode() +
                   (detail ? ' - ' + detail : ''), bars: [] };
      }
      const d = JSON.parse(resp.getContentText());
      const candles = (d.data && d.data.candles) || [];
      // Upstox returns newest-first: [ts, o, h, l, c, v, oi]
      const bars = candles.slice().reverse().map(function (c) {
        return { t: new Date(c[0]), o: c[1], h: c[2], l: c[3],
                 c: c[4], v: c[5] || 0 };
      });
      if (!bars.length) return { symbol: symbol, ok: false,
                                 error: 'no candles', bars: [] };
      return { symbol: symbol, ok: true, ltp: bars[bars.length - 1].c,
               prevClose: null, bars: bars };
    } catch (e) {
      return { symbol: symbol, ok: false, error: String(e), bars: [] };
    }
  }
};

function getUpstoxInstrumentMap_() {
  const props = PropertiesService.getScriptProperties();
  const cached = props.getProperty('UPSTOX_INSTRUMENT_MAP');
  const cacheVersion = props.getProperty('UPSTOX_INSTRUMENT_MAP_VERSION');
  if (cached && cacheVersion === 'V4') {
    try { return JSON.parse(cached); } catch (e) { /* rebuild */ }
  }
  const map = {};
  try {
    const response = UrlFetchApp.fetch(
      'https://assets.upstox.com/market-quote/instruments/exchange/NSE.json.gz',
      { muteHttpExceptions: true });
    if (response.getResponseCode() !== 200) {
      throw new Error('HTTP ' + response.getResponseCode());
    }
    const instruments = JSON.parse(
      Utilities.ungzip(response.getBlob()).getDataAsString());
    if (!Array.isArray(instruments)) {
      throw new Error('instrument file is not an array');
    }
    instruments.forEach(function (item) {
      if (item.segment !== 'NSE_EQ' || !item.trading_symbol ||
          !item.instrument_key) return;
      map[String(item.trading_symbol).trim().toUpperCase()] =
        String(item.instrument_key).trim();
    });
    if (Object.keys(map).length < 100) {
      throw new Error('instrument file contained too few NSE equities');
    }
    props.setProperty('UPSTOX_INSTRUMENT_MAP', JSON.stringify(map));
    props.setProperty('UPSTOX_INSTRUMENT_MAP_VERSION', 'V4');
    logLine('INFO', 'Upstox NSE instrument map loaded: ' +
      Object.keys(map).length + ' equities');
  } catch (e) {
    logLine('ERROR', 'Upstox instrument master failed: ' + e);
  }
  return map;
}

function upstoxRangeDays_() {
  const value = String(CONFIG.INTRADAY_RANGE || '5d');
  const match = value.match(/(\d+)/);
  return match ? Number(match[1]) : 5;
}

function upstoxDate_(offsetDays) {
  const date = new Date();
  date.setDate(date.getDate() + offsetDays);
  return Utilities.formatDate(date, 'Asia/Kolkata', 'yyyy-MM-dd');
}

function safeJson_(text) {
  try { return JSON.parse(text); } catch (e) { return null; }
}

// =====================================================================
// Helpers
// =====================================================================

/** JSON round-trip turns Dates into strings; restore them. */
function reviveSeries_(series) {
  if (series && series.bars) {
    series.bars.forEach(function (b) { b.t = new Date(b.t); });
  }
  return series;
}

/**
 * Accept the symbol styles people commonly paste into the Stocks sheet:
 *   TCS, TCS.NS, NSE:TCS, NSE_EQ|TCS
 * The scanner works with plain NSE trading symbols internally.
 */
function cleanSymbol_(symbol) {
  let s = String(symbol || '').trim().toUpperCase();
  if (!s) return '';

  if (s.indexOf('|') !== -1) s = s.split('|').pop();
  s = s.replace(/^NSE:/, '')
       .replace(/^BSE:/, '')
       .replace(/^NSE-/, '')
       .replace(/^BSE-/, '')
       .replace(/\.NS$/, '')
       .replace(/\.NSE$/, '')
       .replace(/\s+/g, '');

  return s;
}

function isoDaysAgo_(n) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return Utilities.formatDate(d, 'Asia/Kolkata', 'yyyy-MM-dd');
}

/**
 * Connectivity smoke test. Run this from the Apps Script editor
 * before anything else — it tells you in one line whether the data
 * layer works from your account.
 */
function testDataProvider() {
  const minBars = CONFIG.MIN_INTRADAY_BARS || 40;
  const provider = providerStatus_();
  const r = fetchIntradayBatch(['TCS', 'INFY']);
  const out = Object.keys(r).map(function (s) {
    return s + ': ' + (r[s].ok
      ? (r[s].bars.length + ' candles, LTP ' + r[s].ltp +
         (r[s].bars.length >= minBars ? '' :
          ' - INSUFFICIENT, need ' + minBars))
      : ('FAILED — ' + r[s].error));
  }).join('\n');
  const report = 'Selected: ' + provider.selected + '\n' +
    'Active feed: ' + provider.active + '\n' +
    provider.note + '\n' + out;
  Logger.log(report);
  return report;
}

/**
 * One-time authorization helper for UrlFetchApp. Run this manually from the
 * Apps Script editor after adding the external-request OAuth scope.
 */
function authorizeExternalRequests() {
  const url = 'https://query1.finance.yahoo.com/v8/finance/chart/TCS.NS' +
    '?interval=5m&range=5d&includePrePost=false';
  const response = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
  const status = response.getResponseCode();
  Logger.log('Yahoo Finance authorization check: HTTP ' + status);
  return status;
}
