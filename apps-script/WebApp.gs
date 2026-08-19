/**
 * WebApp.gs — HTTP entry point and the API the dashboard calls.
 */

function doGet(e) {
  const params = (e && e.parameter) || {};

  if (params.action === 'kite_callback') {
    return handleKiteCallback_(e);
  }

  const page = params.page || 'dashboard';

  // Lightweight JSON endpoint, useful for a mobile app or a widget later.
  if (page === 'api') {
    const data = api_getDashboard(params.refresh === '1');
    const callback = jsonpCallback_(params.callback);
    if (callback) {
      return ContentService
        .createTextOutput(callback + '(' + JSON.stringify(data) + ');')
        .setMimeType(ContentService.MimeType.JAVASCRIPT);
    }
    return ContentService
      .createTextOutput(JSON.stringify(data))
      .setMimeType(ContentService.MimeType.JSON);
  }

  const template = HtmlService.createTemplateFromFile('Index');
  template.dashboardApiUrl = ScriptApp.getService().getUrl() || '';
  return template
    .evaluate()
    .setTitle('Trading Assistant')
    .setFaviconUrl('https://ssl.gstatic.com/docs/spreadsheets/favicon3.ico')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

function jsonpCallback_(value) {
  const name = String(value || '');
  return /^[A-Za-z_$][A-Za-z0-9_$]{0,99}$/.test(name) ? name : '';
}

function include(filename) {
  return HtmlService.createHtmlOutputFromFile(filename).getContent();
}

// =====================================================================
// Dashboard API
// =====================================================================

/**
 * Main dashboard payload.
 * @param {boolean} forceRefresh run a fresh scan instead of serving cache
 */
function api_getDashboard(forceRefresh) {
  const cache = CacheService.getScriptCache();

  if (forceRefresh) clearLiveDashboardCache_();

  if (!forceRefresh) {
    const hit = cache.get('dashboard');
    if (hit) {
      try {
        const parsed = JSON.parse(hit);
        parsed.fromCache = true;
        parsed.marketStatus = marketStatus();
        return parsed;
      } catch (e) { /* fall through to a fresh scan */ }
    }
  }

  try {
    const scan = runScan(true);
    if (!scan.ok) {
      return { ok: false, error: scan.error, marketStatus: marketStatus() };
    }

    const minScore = Number(setting('DASHBOARD_MIN_SCORE', 0));
    const results = scan.results.filter(function (r) {
      return r.score >= minScore;
    });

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
      errors: scan.errors,
      elapsedSec: round2_(scan.elapsedSec),
      results: results,
      summary: {
        buys: results.filter(function (r) {
          return r.signal.indexOf('BUY') !== -1; }).length,
        sells: results.filter(function (r) {
          return r.signal.indexOf('SELL') !== -1; }).length,
        waits: results.filter(function (r) {
          return r.signal === 'WAIT'; }).length,
        avoids: results.filter(function (r) {
          return r.signal === 'AVOID'; }).length
      },
      paper: getPaperPerformance(),
      fromCache: false
    };

    payload.providerNote = providerStatus.note;

    try {
      // Cache a trimmed payload — the full result set can exceed the
      // 100KB per-key cache limit at 60 symbols.
      const slim = Object.assign({}, payload, {
        results: payload.results.slice(0, 40)
      });
      cache.put('dashboard', JSON.stringify(slim), dashboardCacheSeconds_());
    } catch (e) { /* cache is optional */ }

    return payload;

  } catch (err) {
    logLine('ERROR', 'Dashboard failed: ' + err);
    return { ok: false, error: String(err), marketStatus: marketStatus() };
  }
}

function dashboardCacheSeconds_() {
  return boundedDashboardSetting_('DASHBOARD_CACHE_SECONDS',
    CONFIG.DASHBOARD_CACHE_SECONDS, 15, 240);
}

function dashboardRefreshSeconds_() {
  return boundedDashboardSetting_('LIVE_REFRESH_SECONDS',
    CONFIG.LIVE_REFRESH_SECONDS, 30, 300);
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

  // Last 80 closes, for the sparkline on the detail panel.
  detail.spark = s.bars.slice(-80).map(function (b) {
    return { t: Utilities.formatDate(b.t, 'Asia/Kolkata', 'HH:mm'),
             c: b.c };
  });
  detail.ok = true;
  return detail;
}

function api_getSheetUrl() {
  return ss_().getUrl();
}
