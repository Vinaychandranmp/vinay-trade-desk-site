/**
 * WebApp.gs — HTTP entry point and the API the dashboard calls.
 */

function doGet(e) {
  const params = (e && e.parameter) || {};

  if (params.action === 'kite_callback') {
    return handleKiteCallback_(e);
  }

  const page = params.page || 'dashboard';

  // Open and upcoming IPOs with subscription and odds (public NSE data).
  if (page === 'ipos') {
    const callback = jsonpCallback_(params.callback);
    const data = safeDashboardPayload_(function () {
      return getIpoBoard_(params.refresh === '1');
    });
    return dashboardApiOutput_(data, callback);
  }

  // Everything below runs on the admin's own sheet and broker feed, so it is
  // admin-only. NexTrade users use the app (doPost, with their sign-in).
  if (!isAdminKey_(params.admin)) {
    return HtmlService.createHtmlOutput(
      '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">' +
      '<title>' + CONFIG.APP_NAME + '</title><body style="font-family:system-ui,sans-serif;padding:32px">' +
      '<h1>' + CONFIG.APP_NAME + '</h1><p>This is the ' + CONFIG.APP_NAME + ' backend. Open the app at ' +
      '<a href="' + CONFIG.APP_SITE_URL + '">' + CONFIG.APP_SITE_URL + '</a>.</p></body>')
      .setTitle(CONFIG.APP_NAME);
  }

  if (page === 'diagnostic') {
    const callback = jsonpCallback_(params.callback);
    const data = safeDashboardPayload_(function () {
      return api_getDashboardDiagnostic();
    });
    return dashboardApiOutput_(data, callback);
  }

  // The admin dashboard's JSON (also its JSONP fallback).
  if (page === 'api') {
    const callback = jsonpCallback_(params.callback);
    const data = safeDashboardPayload_(function () {
      return api_getDashboard(params.refresh === '1');
    });
    return dashboardApiOutput_(data, callback);
  }

  const template = HtmlService.createTemplateFromFile('Index');
  template.dashboardApiUrl = ScriptApp.getService().getUrl() || '';
  template.adminKey = String(params.admin || '');
  return template
    .evaluate()
    .setTitle('Trading Assistant')
    .setFaviconUrl('https://ssl.gstatic.com/docs/spreadsheets/favicon3.ico')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

/**
 * The NexTrade app's private API (each request carries the user's Firebase
 * sign-in token). See AppApi.gs.
 */
function doPost(e) {
  return ContentService
    .createTextOutput(JSON.stringify(handleAppApi_(e)))
    .setMimeType(ContentService.MimeType.JSON);
}

function jsonpCallback_(value) {
  const name = String(value || '');
  return /^[A-Za-z_$][A-Za-z0-9_$]{0,99}$/.test(name) ? name : '';
}

function include(filename) {
  return HtmlService.createHtmlOutputFromFile(filename).getContent();
}

function dashboardApiOutput_(data, callback) {
  const payload = safeDashboardPayload_(function () { return data; });
  const json = JSON.stringify(payload);
  if (callback) {
    return ContentService
      .createTextOutput(callback + '(' + json + ');')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService
    .createTextOutput(json)
    .setMimeType(ContentService.MimeType.JSON);
}

function safeDashboardPayload_(producer) {
  try {
    const data = producer();
    if (!data || typeof data !== 'object') {
      return dashboardErrorPayload_('Dashboard returned no payload.');
    }
    if (data.ok !== true && !data.error) {
      data.error = 'Dashboard returned an invalid response: ' +
        JSON.stringify(data).slice(0, 500);
    }
    return serializableDashboardPayload_(data);
  } catch (err) {
    try { logLine('ERROR', 'Dashboard API boundary failed: ' + err); }
    catch (e) { /* best effort */ }
    return dashboardErrorPayload_(err);
  }
}

function serializableDashboardPayload_(payload) {
  try {
    return JSON.parse(JSON.stringify(payload));
  } catch (err) {
    return dashboardErrorPayload_(
      'Dashboard payload could not be serialized: ' + dashboardErrorText_(err),
      payload && payload.marketStatus);
  }
}

function dashboardErrorPayload_(err, status) {
  const providerStatus = safeProviderStatus_();
  return {
    ok: false,
    error: dashboardErrorText_(err),
    generatedAt: Utilities.formatDate(new Date(), 'Asia/Kolkata',
                                      'dd MMM yyyy, HH:mm:ss'),
    provider: providerStatus.active || providerStatus.selected || 'UNKNOWN',
    providerStatus: providerStatus,
    marketStatus: status || safeMarketStatus_(),
    counts: { requested: 0, enabled: 0, limited: false, scored: 0,
              failed: 0, swingScored: 0 },
    warnings: [],
    errors: [],
    results: [],
    swingResults: [],
    summary: { buys: 0, sells: 0, waits: 0, avoids: 0,
               swingBuys: 0, swingWatch: 0 }
  };
}

function dashboardErrorText_(err) {
  if (err == null) return 'Unknown dashboard error.';
  if (err.message) return String(err.message);
  return String(err);
}

function safeMarketStatus_() {
  try {
    if (typeof marketStatus === 'function') return marketStatus();
  } catch (e) { /* below */ }
  return { state: 'UNKNOWN', label: 'Market status unavailable', minutes: 0 };
}

function safeProviderStatus_() {
  try {
    if (typeof providerStatus_ === 'function') return providerStatus_();
  } catch (e) { /* below */ }
  return {
    selected: 'UNKNOWN',
    active: 'UNKNOWN',
    live: false,
    credentialsReady: false,
    note: 'Provider status unavailable'
  };
}

// =====================================================================
// Dashboard API
// =====================================================================

/**
 * Main dashboard payload.
 * @param {boolean} forceRefresh run a fresh scan instead of serving cache
 */
function api_getDashboard(forceRefresh) {
  return safeDashboardPayload_(function () {
    return buildDashboardPayload_(forceRefresh);
  });
}

function buildDashboardPayload_(forceRefresh) {
  let cache = null;
  let status = null;
  let marketLive = false;

  try {
    cache = CacheService.getScriptCache();
    status = marketStatus();
    marketLive = isLiveDashboardMarket_(status);

    if (forceRefresh) clearLiveDashboardCache_();

    if (!forceRefresh) {
      const cached = cachedDashboardPayload_(cache, 'dashboard');
      if (cached) return cached;

      if (!marketLive) {
        const stale = cachedDashboardPayload_(cache, 'dashboard_last_good');
        if (stale) {
          return markDashboardPaused_(stale, status,
            'Market is closed. Showing the last cached dashboard scan.');
        }
      }
    }

    const scan = runScan(false, { limit: dashboardScanLimit_() });
    if (!scan.ok) {
      if (!marketLive) {
        return closedMarketDashboardPayload_(status,
          'Market is closed, and the after-hours snapshot could not be built: ' +
          scan.error);
      }
      return { ok: false, error: scan.error, marketStatus: status };
    }

    const minScore = Number(setting('DASHBOARD_MIN_SCORE', 0));
    const results = scan.results.filter(function (r) {
      return r.score >= minScore;
    });
    const swingMinScore = Number(setting('SWING_MIN_SCORE', 0));
    const swingResults = (scan.swingResults || []).filter(function (r) {
      return r.score >= swingMinScore;
    });
    const intelligenceMode = dashboardIntelligenceMode_();
    const intelligence = buildDashboardIntelligence_(results, swingResults,
      { cacheOnly: intelligenceMode !== 'LIVE', mode: intelligenceMode });
    attachIntelligence_(results, intelligence.bySymbol);
    attachIntelligence_(swingResults, intelligence.bySymbol);

    const providerStatus = scan.providerStatus || providerStatus_();
    const payload = {
      ok: true,
      generatedAt: Utilities.formatDate(new Date(), 'Asia/Kolkata',
                                        'dd MMM yyyy, HH:mm:ss'),
      provider: providerStatus.active,
      providerStatus: providerStatus,
      refreshEverySeconds: dashboardRefreshSeconds_(),
      providerNote: scan.provider === 'YAHOO'
        ? 'Yahoo Finance — intraday data is delayed by roughly 15 minutes'
        : 'Real-time broker feed',
      marketStatus: scan.marketStatus,
      market: scan.market,
      counts: scan.counts,
      warnings: scan.warnings || [],
      errors: scan.errors,
      elapsedSec: round2_(scan.elapsedSec),
      results: results,
      swingResults: swingResults,
      intelligence: intelligence,
      intelligenceMode: intelligenceMode,
      summary: {
        buys: results.filter(function (r) {
          return r.signal.indexOf('BUY') !== -1; }).length,
        sells: results.filter(function (r) {
          return r.signal.indexOf('SELL') !== -1; }).length,
        waits: results.filter(function (r) {
          return r.signal === 'WAIT'; }).length,
        avoids: results.filter(function (r) {
          return r.signal === 'AVOID'; }).length,
        swingBuys: swingResults.filter(function (r) {
          return r.signal === 'SWING BUY'; }).length,
        swingWatch: swingResults.filter(function (r) {
          return r.signal === 'WATCH'; }).length
      },
      paper: getPaperPerformance(),
      fromCache: false
    };

    if (!marketLive) {
      const pausedMessage =
        'Market is closed. Showing the latest available candle snapshot.';
      payload.message = pausedMessage;
      payload.providerNote = providerStatus.note + ' - ' + pausedMessage;
      payload.warnings = (payload.warnings || []).concat([pausedMessage]);
      payload.marketStatus = status;
      if (payload.market && !payload.market.ok) {
        payload.market = Object.assign({}, payload.market, {
          label: 'Market closed'
        });
      }
    } else {
      payload.providerNote = providerStatus.note;
    }

    try {
      // Cache a trimmed payload — the full result set can exceed the
      // 100KB per-key cache limit at 60 symbols.
      const slim = Object.assign({}, payload, {
        results: payload.results.slice(0, 40),
        swingResults: payload.swingResults.slice(0, 30)
      });
      const cacheSeconds = marketLive
        ? dashboardCacheSeconds_()
        : dashboardClosedCacheSeconds_();
      cache.put('dashboard', JSON.stringify(slim), cacheSeconds);
      cache.put('dashboard_last_good', JSON.stringify(slim),
        Math.max(600, cacheSeconds));
    } catch (e) { /* cache is optional */ }

    return payload;

  } catch (err) {
    try { logLine('ERROR', 'Dashboard failed: ' + err); }
    catch (e) { /* best effort */ }
    return dashboardErrorPayload_(err, status);
  }
}

function api_getDashboardDiagnostic() {
  const status = safeMarketStatus_();
  const providerStatus = safeProviderStatus_();
  const errors = [];
  const stocks = safeEnabledStocks_(errors);
  const sample = stocks.slice(0, 2).map(function (s) { return s.symbol; });
  let market = null;
  let intraday = {};
  let daily = {};

  try {
    market = analyseMarket();
  } catch (err) {
    errors.push('Market analysis failed: ' + dashboardErrorText_(err));
  }

  if (sample.length) {
    try {
      intraday = fetchIntradayBatch(sample);
    } catch (err) {
      errors.push('Intraday fetch failed: ' + dashboardErrorText_(err));
    }
    try {
      daily = fetchDailyBatch(sample);
    } catch (err) {
      errors.push('Daily fetch failed: ' + dashboardErrorText_(err));
    }
  }

  return {
    ok: true,
    generatedAt: Utilities.formatDate(new Date(), 'Asia/Kolkata',
                                      'dd MMM yyyy, HH:mm:ss'),
    marketStatus: status,
    providerStatus: providerStatus,
    stocks: {
      enabled: stocks.length,
      sample: sample
    },
    market: summariseSeries_(market),
    intraday: summariseSeriesMap_(intraday, sample),
    daily: summariseSeriesMap_(daily, sample),
    errors: errors
  };
}

function safeEnabledStocks_(errors) {
  try {
    return getEnabledStocks();
  } catch (err) {
    if (errors) errors.push('Stocks sheet read failed: ' +
      dashboardErrorText_(err));
    return [];
  }
}

function summariseSeriesMap_(map, symbols) {
  const out = {};
  (symbols || Object.keys(map || {})).forEach(function (symbol) {
    out[symbol] = summariseSeries_(map && map[symbol]);
  });
  return out;
}

function summariseSeries_(series) {
  if (!series) return { ok: false, error: 'no response' };
  const bars = series.bars || [];
  return {
    ok: !!series.ok,
    symbol: series.symbol || '',
    label: series.label || '',
    ltp: series.ltp == null ? null : round2_(series.ltp),
    bars: bars.length,
    firstBar: bars.length && bars[0].t ? formatDateTimeIST_(new Date(bars[0].t)) : '',
    lastBar: bars.length && bars[bars.length - 1].t
      ? formatDateTimeIST_(new Date(bars[bars.length - 1].t)) : '',
    source: series.source || '',
    error: series.error || ''
  };
}

function cachedDashboardPayload_(cache, key) {
  const hit = cache.get(key);
  if (!hit) return null;
  try {
    const parsed = JSON.parse(hit);
    parsed.fromCache = true;
    parsed.marketStatus = marketStatus();
    return parsed;
  } catch (e) {
    return null;
  }
}

function markDashboardPaused_(payload, status, message) {
  payload.busy = false;
  payload.retryAfterSeconds = 0;
  payload.marketStatus = status || marketStatus();
  payload.providerNote = (payload.providerNote || 'Scanner connected') +
    ' - ' + message;
  payload.warnings = (payload.warnings || []).concat([message]);
  return payload;
}

function closedMarketDashboardPayload_(status, message) {
  const providerStatus = providerStatus_();
  return {
    ok: true,
    busy: false,
    message: message,
    generatedAt: Utilities.formatDate(new Date(), 'Asia/Kolkata',
                                      'dd MMM yyyy, HH:mm:ss'),
    provider: providerStatus.active,
    providerStatus: providerStatus,
    refreshEverySeconds: dashboardRefreshSeconds_(),
    retryAfterSeconds: 0,
    providerNote: message,
    marketStatus: status || marketStatus(),
    market: { ok: false, label: 'Market closed' },
    counts: { requested: 0, enabled: 0, limited: false, scored: 0,
              failed: 0, swingScored: 0 },
    warnings: [message],
    errors: [],
    elapsedSec: 0,
    results: [],
    swingResults: [],
    intelligence: emptyDashboardIntelligence_('Market closed'),
    intelligenceMode: 'CACHE_ONLY',
    summary: { buys: 0, sells: 0, waits: 0, avoids: 0,
               swingBuys: 0, swingWatch: 0 },
    paper: getPaperPerformance(),
    fromCache: false
  };
}

function isLiveDashboardMarket_(status) {
  const state = status && status.state;
  return state === 'OPEN' || state === 'LATE';
}

function dashboardCacheSeconds_() {
  return boundedDashboardSetting_('DASHBOARD_CACHE_SECONDS',
    CONFIG.DASHBOARD_CACHE_SECONDS, 15, 240);
}

function dashboardRefreshSeconds_() {
  return boundedDashboardSetting_('LIVE_REFRESH_SECONDS',
    CONFIG.LIVE_REFRESH_SECONDS, 30, 300);
}

function dashboardClosedCacheSeconds_() {
  return boundedDashboardSetting_('DASHBOARD_CLOSED_CACHE_SECONDS',
    CONFIG.DASHBOARD_CLOSED_CACHE_SECONDS || 21600, 300, 21600);
}

function dashboardScanLimit_() {
  return boundedDashboardSetting_('DASHBOARD_SCAN_LIMIT',
    CONFIG.DASHBOARD_SCAN_LIMIT || 40, 3, 60);
}

function dashboardIntelligenceMode_() {
  const mode = String(setting('DASHBOARD_INTELLIGENCE_MODE',
    CONFIG.DASHBOARD_INTELLIGENCE_MODE || 'CACHE_ONLY') || 'CACHE_ONLY')
    .trim().toUpperCase();
  if (mode === 'OFF') return mode;
  return 'CACHE_ONLY';
}

function api_refreshCompanyIntelligence() {
  const cache = CacheService.getScriptCache();
  let dashboard = cachedDashboardPayload_(cache, 'dashboard') ||
    cachedDashboardPayload_(cache, 'dashboard_last_good');
  if (!dashboard) {
    const scan = runScan(false, { limit: dashboardScanLimit_() });
    if (!scan.ok) return { ok: false, error: scan.error };

    const minScore = Number(setting('DASHBOARD_MIN_SCORE', 0));
    const swingMinScore = Number(setting('SWING_MIN_SCORE', 0));
    dashboard = {
      results: scan.results.filter(function (r) { return r.score >= minScore; }),
      swingResults: (scan.swingResults || []).filter(function (r) {
        return r.score >= swingMinScore;
      })
    };
  }

  const results = dashboard.results || [];
  const swingResults = dashboard.swingResults || [];
  const intelligence = buildDashboardIntelligence_(results, swingResults, {
    cacheOnly: false,
    mode: 'LIVE'
  });
  return {
    ok: true,
    generatedAt: Utilities.formatDate(new Date(), 'Asia/Kolkata',
                                      'dd MMM yyyy, HH:mm:ss'),
    coverage: intelligence.coverage,
    symbols: intelligence.symbols
  };
}

/** Returns the Kite login URL without exposing the API secret. */
function api_getKiteLoginUrl() {
  return getKiteLoginUrl();
}

function boundedDashboardSetting_(key, fallback, min, max) {
  let value = Number(setting(key, fallback));
  if (!isFinite(value)) value = fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

/** Called by the "Paper trade" button on a signal card. */
function api_openPaperTrade(symbol) {
  const cache = CacheService.getScriptCache();
  const hit = cache.get('dashboard');
  let signal = null;

  if (hit) {
    try {
      const d = JSON.parse(hit);
      signal = (d.results || []).filter(function (r) {
        return r.symbol === symbol; })[0];
    } catch (e) { /* rescan below */ }
  }

  if (!signal) {
    const scan = runScan(false);
    signal = scan.results.filter(function (r) {
      return r.symbol === symbol; })[0];
  }
  if (!signal) return { ok: false, error: 'No current signal for ' + symbol };

  const res = openPaperTrade(signal);
  res.performance = getPaperPerformance();
  return res;
}

function api_getPaperPerformance() {
  updatePaperTrades();
  return getPaperPerformance();
}

function api_runBacktest(minScore, limit) {
  return runBacktest({
    minScore: Number(minScore) || 70,
    limit: Number(limit) || 10,
    timeframe: 'intraday',
    persist: true
  });
}

function api_getDetail(symbol) {
  const intraday = fetchIntradayBatch([symbol]);
  const daily = fetchDailyBatch([symbol]);
  const market = analyseMarket();
  const s = intraday[symbol];
  if (!s || !s.ok) {
    return { ok: false, error: (s && s.error) || 'no data' };
  }

  const detail = analyseSymbol(symbol, symbol, s, daily[symbol], market);
  if (!detail) return { ok: false, error: 'Not enough candles to analyse' };
  const swing = analyseSwingSymbol(symbol, symbol, daily[symbol], market);
  const intelligence = buildDashboardIntelligence_([detail],
    swing ? [swing] : [], { cacheOnly: true, mode: 'CACHE_ONLY' });
  attachIntelligence_([detail], intelligence.bySymbol);
  if (swing) attachIntelligence_([swing], intelligence.bySymbol);

  // Last 80 closes, for the sparkline on the detail panel.
  detail.spark = s.bars.slice(-80).map(function (b) {
    return { t: Utilities.formatDate(b.t, 'Asia/Kolkata', 'HH:mm'),
             c: b.c };
  });
  detail.swing = swing;
  detail.intelligence = intelligence.bySymbol[symbol] || detail.intelligence;
  detail.ok = true;
  return detail;
}

function api_getSheetUrl() {
  return ss_().getUrl();
}
