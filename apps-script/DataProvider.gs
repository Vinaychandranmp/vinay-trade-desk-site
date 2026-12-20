/**
 * DataProvider.gs — THE MISSING PIECE.
 *
 *   NSE/BSE  ->  market-data provider  ->  Apps Script  ->  Signals
 *
 * NSE public pages are useful, but not a complete intraday candle feed.
 * The official licensed data products are separate paid feeds. This app can
 * query public NSE quote pages for current price/volume context, then keeps
 * the candle engine pluggable so RSI/MACD/VWAP have enough history.
 *
 * What actually works from Apps Script:
 *   NSE_PUBLIC - NSE public quote endpoint for LTP/volume; uses Yahoo
 *                candles as a free technical-history fallback.
 *   YAHOO      - query1.finance.yahoo.com chart API. Real NSE OHLCV,
 *                5m and 1d candles, no API key, no signup.
 *                ~15 minute delay on intraday.
 *   DHAN       - real-time, free API for account holders.
 *   UPSTOX     - real-time, free API for account holders.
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
    case 'NSE_PUBLIC':
      return OfficialPublicProvider_.intradayBatch(symbols);
    case 'DHAN':   return DhanProvider_.intradayBatch(symbols);
    case 'UPSTOX': return UpstoxProvider_.intradayBatch(symbols);
    case 'KITE':   return KiteProvider_.intradayBatch(symbols);
    default:       return YahooProvider_.batch(
                     symbols, CONFIG.INTRADAY_INTERVAL, CONFIG.INTRADAY_RANGE);
  }
}

/**
 * Which feed this request may use. '' = the configured provider (the admin's
 * own Upstox / Dhan / Kite account); 'PUBLIC' = the free NSE + Yahoo feed.
 * Broker data is licensed for the account holder's own use, so NexTrade users
 * other than the admin always get the public feed.
 */
var FEED_OVERRIDE_ = '';

/** Runs fn with the feed this user is entitled to. */
function withFeed_(user, fn) {
  const previous = FEED_OVERRIDE_;
  FEED_OVERRIDE_ = user && user.isAdmin ? '' : 'PUBLIC';
  try {
    return fn();
  } finally {
    FEED_OVERRIDE_ = previous;
  }
}

/**
 * Resolves the feed that will really be used. This avoids presenting a
 * public/fallback feed as though it were a live broker connection.
 */
function providerStatus_() {
  if (FEED_OVERRIDE_ === 'PUBLIC') {
    return {
      selected: 'NSE_PUBLIC',
      active: 'NSE_PUBLIC',
      live: false,
      credentialsReady: true,
      note: 'Free NSE + Yahoo data (about 15 minutes delayed)',
      marketContextNote: 'NIFTY context uses delayed Yahoo Finance candles.'
    };
  }
  const configured = String(setting('PROVIDER', CONFIG.PROVIDER) || 'YAHOO')
    .trim().toUpperCase();
  const props = PropertiesService.getScriptProperties();
  const upstoxToken = props.getProperty('UPSTOX_ACCESS_TOKEN') || '';
  // Upstox tokens expire daily. Once Upstox rejects this exact token, use the
  // free feed until a new token is saved (a new token clears this by itself).
  const upstoxRejected = !!upstoxToken &&
    props.getProperty('UPSTOX_TOKEN_REJECTED') === upstoxTokenTag_(upstoxToken);
  const upstoxReady = !!upstoxToken && !upstoxRejected;
  // PROVIDER defaults to a free feed (NSE_PUBLIC; older sheets YAHOO). A saved
  // Upstox token means "use Upstox" unless another broker (DHAN, KITE) or
  // OFFICIAL (free feed on purpose) is chosen explicitly.
  const freeDefault = configured === 'YAHOO' || configured === 'NSE_PUBLIC';
  const selected = freeDefault && upstoxToken ? 'UPSTOX' : configured;

  if (selected === 'DHAN') {
    const ready = !!props.getProperty('DHAN_ACCESS_TOKEN') &&
                  !!props.getProperty('DHAN_CLIENT_ID');
    return {
      selected: selected,
      active: ready ? 'DHAN' : 'NSE_PUBLIC',
      live: ready,
      credentialsReady: ready,
      note: ready
        ? 'Dhan broker feed - refreshed from the broker on each scan'
        : 'Dhan credentials are missing - using NSE public quote + Yahoo candles fallback',
      marketContextNote: 'NIFTY context currently uses delayed Yahoo Finance data.'
    };
  }

  if (selected === 'UPSTOX') {
    const ready = upstoxReady;
    return {
      selected: selected,
      active: ready ? 'UPSTOX' : 'NSE_PUBLIC',
      live: ready,
      credentialsReady: ready,
      tokenRejected: upstoxRejected,
      note: ready
        ? (configured !== 'UPSTOX'
          ? 'Upstox broker feed - activated from the configured Upstox token'
          : 'Upstox broker feed - refreshed from the broker on each scan')
        : upstoxRejected
          ? 'Upstox rejected the access token (expired?) - using NSE public quote + Yahoo candles until a new token is added'
          : 'Upstox access token is missing - using NSE public quote + Yahoo candles fallback',
      marketContextNote: 'NIFTY context currently uses delayed Yahoo Finance data.'
    };
  }

  if (selected === 'KITE') {
    return kiteConnectionStatus_();
  }

  if (selected === 'NSE_PUBLIC' || selected === 'OFFICIAL') {
    return {
      selected: selected,
      active: 'NSE_PUBLIC',
      live: false,
      credentialsReady: true,
      note: 'NSE public quote + Yahoo candle fallback for indicators',
      marketContextNote: 'NIFTY context uses delayed Yahoo Finance candles.'
    };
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
var DAILY_CACHE_KEY_ = 'daily1y_';   // changes with CONFIG.DAILY_RANGE
function fetchDailyBatch(symbols) {
  const cache = CacheService.getScriptCache();
  const out = {};
  const missing = [];

  symbols.forEach(function (s) {
    const hit = cache.get(DAILY_CACHE_KEY_ + s);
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
          // Cache at most 260 bars (a year), well under the 100KB per-key
          // cache limit.
          const trimmed = Object.assign({}, fresh[s], {
            bars: fresh[s].bars.slice(-260)
          });
          cache.put(DAILY_CACHE_KEY_ + s, JSON.stringify(trimmed),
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
// NSE public quote provider + free candle fallback
// =====================================================================

var OfficialPublicProvider_ = {

  intradayBatch: function (symbols) {
    const candleSeries = YahooProvider_.batch(
      symbols, CONFIG.INTRADAY_INTERVAL, CONFIG.INTRADAY_RANGE);
    const quotes = this.quoteBatch(symbols);
    const out = {};

    (symbols || []).forEach(function (symbol) {
      const series = candleSeries[symbol] || {
        symbol: symbol, ok: false, error: 'no candle data', bars: []
      };
      const quote = quotes[symbol];

      if (series.ok) {
        const merged = Object.assign({}, series);
        if (quote && quote.ok) {
          if (quote.ltp != null) merged.ltp = quote.ltp;
          if (quote.prevClose != null) merged.prevClose = quote.prevClose;
          if (quote.totalTradedVolume != null) {
            merged.totalTradedVolume = quote.totalTradedVolume;
          }
          merged.source = 'NSE public quote + Yahoo candles';
          merged.quoteProvider = 'NSE_PUBLIC';
          merged.quoteTimestamp = quote.timestamp || '';
        } else {
          merged.source = 'Yahoo candle fallback';
          merged.quoteError = quote && quote.error ? quote.error : '';
        }
        out[symbol] = merged;
        return;
      }

      if (quote && quote.ok) {
        out[symbol] = {
          symbol: symbol,
          ok: false,
          ltp: quote.ltp,
          prevClose: quote.prevClose,
          totalTradedVolume: quote.totalTradedVolume,
          source: 'NSE public quote',
          quoteProvider: 'NSE_PUBLIC',
          error: 'NSE quote available but multi-day candles unavailable',
          bars: []
        };
        return;
      }

      out[symbol] = series;
    });

    return out;
  },

  quoteBatch: function (symbols) {
    const out = cachedNseQuoteBatch_(symbols);
    const mode = nsePublicQuoteMode_();
    if (mode === 'OFF' || mode === 'CACHE_ONLY') {
      (symbols || []).forEach(function (symbol) {
        if (!out[symbol]) {
          out[symbol] = {
            symbol: symbol,
            ok: false,
            provider: 'NSE_PUBLIC',
            source: 'NSE public quote',
            error: mode === 'OFF'
              ? 'live NSE quote fetch disabled'
              : 'no cached NSE quote; live fetch skipped'
          };
        }
      });
      return out;
    }

    const live = this.indexQuoteBatch(symbols);
    Object.keys(live).forEach(function (symbol) {
      out[symbol] = live[symbol];
    });
    const size = Math.max(1, Math.min(10, CONFIG.FETCH_BATCH_SIZE || 10));
    const cookie = nseCookie_();
    const missing = (symbols || []).filter(function (symbol) {
      return !out[symbol];
    });
    const extraLimit = nsePublicExtraQuoteLimit_();
    const fetchSymbols = missing.slice(0, extraLimit);

    missing.slice(extraLimit).forEach(function (symbol) {
      out[symbol] = {
        symbol: symbol,
        ok: false,
        provider: 'NSE_PUBLIC',
        source: 'NSE public quote',
        error: 'not found in NSE index snapshot; individual quote skipped'
      };
    });

    for (let i = 0; i < fetchSymbols.length; i += size) {
      const chunk = fetchSymbols.slice(i, i + size);
      const requests = chunk.map(function (symbol) {
        return {
          url: OfficialPublicProvider_.quoteUrl(symbol),
          method: 'get',
          muteHttpExceptions: true,
          followRedirects: true,
          headers: nseHeaders_(cookie, symbol)
        };
      });

      let responses;
      try {
        responses = UrlFetchApp.fetchAll(requests);
      } catch (e) {
        chunk.forEach(function (symbol) {
          out[symbol] = { symbol: symbol, ok: false, error: String(e) };
        });
        continue;
      }

      responses.forEach(function (resp, k) {
        out[chunk[k]] = OfficialPublicProvider_.parseQuote(chunk[k], resp);
      });
    }

    cacheNseQuotes_(out);
    return out;
  },

  indexQuoteBatch: function (symbols) {
    const out = {};
    const wanted = {};
    (symbols || []).forEach(function (symbol) {
      wanted[cleanSymbol_(symbol)] = symbol;
    });
    const cookie = nseCookie_();
    const indexes = ['NIFTY 50', 'NIFTY NEXT 50'];
    const requests = indexes.map(function (indexName) {
      return {
        url: OfficialPublicProvider_.indexUrl(indexName),
        method: 'get',
        muteHttpExceptions: true,
        followRedirects: true,
        headers: nseHeaders_(cookie, '')
      };
    });

    let responses;
    try {
      responses = UrlFetchApp.fetchAll(requests);
    } catch (e) {
      logLine('WARN', 'NSE index quote snapshot failed: ' + e);
      return out;
    }

    responses.forEach(function (resp) {
      try {
        if (resp.getResponseCode() !== 200) return;
        const json = JSON.parse(resp.getContentText());
        const rows = Array.isArray(json.data) ? json.data : [];
        rows.forEach(function (row) {
          const clean = cleanSymbol_(row.symbol);
          const original = wanted[clean];
          if (!original) return;
          out[original] = quoteFromNseRow_(original, row,
            'NSE public index snapshot');
        });
      } catch (e) {
        logLine('WARN', 'NSE index quote parse failed: ' + e);
      }
    });

    return out;
  },

  quoteUrl: function (symbol) {
    return 'https://www.nseindia.com/api/quote-equity?symbol=' +
      encodeURIComponent(cleanSymbol_(symbol));
  },

  indexUrl: function (indexName) {
    return 'https://www.nseindia.com/api/equity-stockIndices?index=' +
      encodeURIComponent(indexName);
  },

  parseQuote: function (symbol, resp) {
    const fail = function (msg) {
      return { symbol: symbol, ok: false, provider: 'NSE_PUBLIC',
        source: 'NSE public quote', error: msg };
    };

    try {
      if (resp.getResponseCode() !== 200) {
        return fail('HTTP ' + resp.getResponseCode());
      }
      const json = JSON.parse(resp.getContentText());
      const price = json.priceInfo || {};
      const trade = json.securityWiseDP || {};
      const marketDept = json.marketDeptOrderBook || {};
      const tradeInfo = marketDept.tradeInfo || {};
      const preOpen = json.preOpenMarket || {};
      const quote = quoteFromNseRow_(symbol, {
        lastPrice: price.lastPrice,
        previousClose: price.previousClose,
        totalTradedVolume: firstNumber_([
          trade.totalTradedVolume,
          tradeInfo.totalTradedVolume,
          preOpen.totalTradedVolume
        ]),
        vwap: firstNumber_([price.vwap, trade.vwap]),
        upperCP: price.upperCP,
        lowerCP: price.lowerCP,
        lastUpdateTime: price.lastUpdateTime || json.lastUpdateTime
      }, 'NSE public quote');

      if (quote.ltp == null && quote.prevClose == null &&
          quote.totalTradedVolume == null) {
        return fail('no recognised quote fields');
      }

      return quote;
    } catch (e) {
      return fail(String(e));
    }
  }
};

function quoteFromNseRow_(symbol, row, source) {
  return {
    symbol: symbol,
    ok: true,
    provider: 'NSE_PUBLIC',
    source: source || 'NSE public quote',
    ltp: numberOrNull_(row.lastPrice),
    prevClose: numberOrNull_(row.previousClose),
    totalTradedVolume: numberOrNull_(row.totalTradedVolume),
    vwap: numberOrNull_(row.vwap),
    upperCircuit: numberOrNull_(row.upperCP),
    lowerCircuit: numberOrNull_(row.lowerCP),
    timestamp: String(row.lastUpdateTime || row.metaTime || '')
  };
}

function nsePublicQuoteMode_() {
  const mode = String(setting('NSE_PUBLIC_QUOTE_MODE',
    CONFIG.NSE_PUBLIC_QUOTE_MODE || 'CACHE_ONLY') || 'CACHE_ONLY')
    .trim().toUpperCase();
  if (mode === 'LIVE' || mode === 'OFF') return mode;
  return 'CACHE_ONLY';
}

function cachedNseQuoteBatch_(symbols) {
  const cache = CacheService.getScriptCache();
  const out = {};
  (symbols || []).forEach(function (symbol) {
    const hit = cache.get('nse_quote_' + cleanSymbol_(symbol));
    if (!hit) return;
    try {
      out[symbol] = JSON.parse(hit);
    } catch (e) { /* ignore bad cache */ }
  });
  return out;
}

function cacheNseQuotes_(quotes) {
  const cache = CacheService.getScriptCache();
  const ttl = nsePublicQuoteCacheSeconds_();
  Object.keys(quotes || {}).forEach(function (symbol) {
    const quote = quotes[symbol];
    if (!quote || !quote.ok) return;
    try {
      cache.put('nse_quote_' + cleanSymbol_(symbol),
        JSON.stringify(quote), ttl);
    } catch (e) { /* cache is optional */ }
  });
}

function nsePublicQuoteCacheSeconds_() {
  let seconds = Number(setting('NSE_PUBLIC_QUOTE_CACHE_SECONDS',
    CONFIG.NSE_PUBLIC_QUOTE_CACHE_SECONDS || 60));
  if (!isFinite(seconds)) seconds = 60;
  return Math.max(30, Math.min(600, Math.round(seconds)));
}

function nsePublicExtraQuoteLimit_() {
  let limit = Number(setting('NSE_PUBLIC_EXTRA_QUOTE_LIMIT',
    CONFIG.NSE_PUBLIC_EXTRA_QUOTE_LIMIT || 6));
  if (!isFinite(limit)) limit = 6;
  return Math.max(0, Math.min(20, Math.round(limit)));
}

function nseCookie_() {
  const cache = CacheService.getScriptCache();
  const hit = cache.get('nse_public_cookie');
  if (hit) return hit;

  try {
    const resp = UrlFetchApp.fetch('https://www.nseindia.com/', {
      method: 'get',
      muteHttpExceptions: true,
      followRedirects: true,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ' +
          'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-IN,en;q=0.9'
      }
    });
    const headers = resp.getAllHeaders ? resp.getAllHeaders() : {};
    const raw = headers['Set-Cookie'] || headers['set-cookie'] || '';
    const cookie = cookieHeaderFromSetCookie_(raw);
    if (cookie) cache.put('nse_public_cookie', cookie, 300);
    return cookie;
  } catch (e) {
    logLine('WARN', 'NSE public cookie fetch failed: ' + e);
    return '';
  }
}

function nseHeaders_(cookie, symbol) {
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ' +
      'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36',
    'Accept': 'application/json,text/plain,*/*',
    'Accept-Language': 'en-IN,en;q=0.9',
    'Referer': 'https://www.nseindia.com/get-quotes/equity?symbol=' +
      encodeURIComponent(cleanSymbol_(symbol))
  };
  if (cookie) headers.Cookie = cookie;
  return headers;
}

function cookieHeaderFromSetCookie_(raw) {
  if (!raw) return '';
  const parts = Array.isArray(raw)
    ? raw
    : String(raw).split(/,(?=[^;,]+=)/);
  return parts.map(function (item) {
    return String(item).split(';')[0].trim();
  }).filter(Boolean).join('; ');
}

function firstNumber_(values) {
  for (let i = 0; i < values.length; i++) {
    const n = numberOrNull_(values[i]);
    if (n != null) return n;
  }
  return null;
}

function numberOrNull_(value) {
  if (value == null || value === '') return null;
  const n = Number(String(value).replace(/,/g, ''));
  return isFinite(n) ? n : null;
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
      YahooProvider_.fetchChunk_(symbols.slice(i, i + size), interval, range,
        isIndex, out);
    }

    // Yahoo intermittently rate-limits a handful of requests inside an
    // otherwise-successful concurrent batch. A short backoff and a single
    // retry recovers most of these instead of dropping the symbol for the
    // whole scan.
    const retryable = symbols.filter(function (s) {
      return out[s] && !out[s].ok &&
        /^HTTP (429|5\d\d)/.test(out[s].error || '');
    });
    if (retryable.length) {
      Utilities.sleep(800);
      YahooProvider_.fetchChunk_(retryable, interval, range, isIndex, out);
    }

    return out;
  },

  fetchChunk_: function (chunk, interval, range, isIndex, out) {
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
      return;
    }

    responses.forEach(function (resp, k) {
      out[chunk[k]] = YahooProvider_.parse(chunk[k], resp);
    });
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
        name: String(meta.longName || meta.shortName || '').trim(),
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
  const cachedText = getChunkedProperty_(props, 'DHAN_SECURITY_MAP', 'V2');
  if (cachedText) {
    try { return JSON.parse(cachedText); } catch (e) { /* rebuild */ }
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
    setChunkedProperty_(props, 'DHAN_SECURITY_MAP', JSON.stringify(map), 'V2');
  } catch (e) {
    logLine('ERROR', 'Dhan scrip master failed: ' + e);
  }
  return map;
}

// ---------------------------------------------------------------------
// PropertiesService caps every value at 9KB, but the Dhan/Upstox
// instrument maps run into the hundreds of KB. Without chunking,
// setProperty() on the full map throws on every call — silently, since
// callers wrap it in try/catch — so the "cache" never actually persists
// and every scan re-downloads and re-parses the whole instrument file.
// ---------------------------------------------------------------------
var PROPERTY_CHUNK_SIZE_ = 8000;

function setChunkedProperty_(props, baseKey, text, version) {
  clearChunkedProperty_(props, baseKey);
  const chunks = [];
  for (let i = 0; i < text.length; i += PROPERTY_CHUNK_SIZE_) {
    chunks.push(text.slice(i, i + PROPERTY_CHUNK_SIZE_));
  }
  const values = {};
  values[baseKey + '_VERSION'] = version;
  values[baseKey + '_CHUNKS'] = String(chunks.length);
  chunks.forEach(function (chunk, i) {
    values[baseKey + '_' + i] = chunk;
  });
  props.setProperties(values);
}

function getChunkedProperty_(props, baseKey, version) {
  if (props.getProperty(baseKey + '_VERSION') !== version) return null;
  const count = Number(props.getProperty(baseKey + '_CHUNKS'));
  if (!isFinite(count) || count <= 0) return null;
  const parts = [];
  for (let i = 0; i < count; i++) {
    const part = props.getProperty(baseKey + '_' + i);
    if (part == null) return null;
    parts.push(part);
  }
  return parts.join('');
}

function clearChunkedProperty_(props, baseKey) {
  const count = Number(props.getProperty(baseKey + '_CHUNKS'));
  if (isFinite(count) && count > 0) {
    for (let i = 0; i < count; i++) props.deleteProperty(baseKey + '_' + i);
  }
  props.deleteProperty(baseKey + '_CHUNKS');
  props.deleteProperty(baseKey + '_VERSION');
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
        const get = function (url) {
          return {
            url: url,
            method: 'get',
            muteHttpExceptions: true,
            headers: {
              'Authorization': 'Bearer ' + token,
              'Accept': 'application/json',
              'Content-Type': 'application/json'
            }
          };
        };
        // Two requests a stock: the past days, and today's session from the
        // intraday API (Upstox's docs do not say the historical API includes
        // the current day). parse() merges them on the candle time.
        return {
          symbol: s,
          request: get('https://api.upstox.com/v3/historical-candle/' + encodedKey +
                       '/minutes/' + interval + '/' + toDate + '/' + fromDate),
          today: get('https://api.upstox.com/v3/historical-candle/intraday/' + encodedKey +
                     '/minutes/' + interval)
        };
      });

      const usable = requestPairs.filter(function (pair) { return !!pair; });
      if (!usable.length) continue;
      const requests = [];
      usable.forEach(function (pair) { requests.push(pair.request, pair.today); });
      const responses = UrlFetchApp.fetchAll(requests);
      let unauthorised = 0;
      usable.forEach(function (pair, k) {
        const past = responses[2 * k];
        const code = past.getResponseCode();
        if (code === 401 || code === 403) unauthorised++;
        out[pair.symbol] = UpstoxProvider_.parse(pair.symbol, past, responses[2 * k + 1]);
      });
      if (unauthorised && unauthorised === usable.length) {
        // The token has expired or was revoked: every request was refused.
        PropertiesService.getScriptProperties()
          .setProperty('UPSTOX_TOKEN_REJECTED', upstoxTokenTag_(token));
        logLine('WARN', 'Upstox rejected the access token (HTTP 401/403). Using the free NSE + Yahoo feed until a new UPSTOX_ACCESS_TOKEN is saved.');
        return OfficialPublicProvider_.intradayBatch(symbols);
      }
    }
    return out;
  },

  /** resp: the historical candles; todayResp (optional): the intraday API's candles for today. */
  parse: function (symbol, resp, todayResp) {
    try {
      if (resp.getResponseCode() !== 200) {
        const body = safeJson_(resp.getContentText());
        const detail = body && body.errors && body.errors[0] &&
          (body.errors[0].message || body.errors[0].errorCode);
        return { symbol: symbol, ok: false,
                 error: 'HTTP ' + resp.getResponseCode() +
                   (detail ? ' - ' + detail : ''), bars: [] };
      }
      let bars = upstoxCandleBars_(safeJson_(resp.getContentText()));
      if (todayResp && todayResp.getResponseCode() === 200) {
        bars = mergeBars_(bars, upstoxCandleBars_(safeJson_(todayResp.getContentText())));
      }
      if (!bars.length) return { symbol: symbol, ok: false,
                                 error: 'no candles', bars: [] };
      return { symbol: symbol, ok: true, ltp: bars[bars.length - 1].c,
               prevClose: null, bars: bars };
    } catch (e) {
      return { symbol: symbol, ok: false, error: String(e), bars: [] };
    }
  }
};

/** Upstox candle JSON (newest first: [ts, o, h, l, c, v, oi]) to bars, oldest first. */
function upstoxCandleBars_(json) {
  const candles = (json && json.data && json.data.candles) || [];
  return candles.map(function (c) {
    return { t: new Date(c[0]), o: c[1], h: c[2], l: c[3], c: c[4], v: c[5] || 0 };
  }).filter(function (b) { return !isNaN(b.t.getTime()); })
    .sort(function (a, b) { return a.t - b.t; });
}

/** Two bar lists merged on the candle time (the second wins a tie), oldest first. */
function mergeBars_(a, b) {
  const byTime = {};
  (a || []).concat(b || []).forEach(function (bar) { byTime[bar.t.getTime()] = bar; });
  return Object.keys(byTime).map(Number).sort(function (x, y) { return x - y; })
    .map(function (t) { return byTime[t]; });
}

/** Short fingerprint of a token, so "this token was rejected" is stored without the token itself. */
function upstoxTokenTag_(token) {
  return Utilities.base64EncodeWebSafe(
    Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(token))).slice(0, 16);
}

function getUpstoxInstrumentMap_() {
  const props = PropertiesService.getScriptProperties();
  // V4 was stored as a single oversized property value and never actually
  // persisted (see setChunkedProperty_ above) — clear it so it doesn't
  // linger as dead state, then rebuild under the chunked V5 scheme.
  props.deleteProperty('UPSTOX_INSTRUMENT_MAP');
  props.deleteProperty('UPSTOX_INSTRUMENT_MAP_VERSION');

  const cachedText = getChunkedProperty_(props, 'UPSTOX_INSTRUMENT_MAP', 'V5');
  if (cachedText) {
    try { return JSON.parse(cachedText); } catch (e) { /* rebuild */ }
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
    setChunkedProperty_(props, 'UPSTOX_INSTRUMENT_MAP', JSON.stringify(map), 'V5');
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
