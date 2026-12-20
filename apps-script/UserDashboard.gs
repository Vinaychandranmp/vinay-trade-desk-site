/**
 * UserDashboard.gs — each NexTrade user's market dashboard.
 *
 * A user's dashboard scans the first DASHBOARD_SCAN_LIMIT enabled stocks of
 * their own watchlist (users/{uid}/stocks). To keep many users inside Apps
 * Script's daily UrlFetch quota, scan results are cached PER STOCK and shared
 * by everyone on the same feed: if ten users follow TCS, TCS is fetched once
 * per cache window (2.5 min while the market is open, 6 h when it is closed).
 * The admin's broker feed and the public feed are cached separately.
 */

var USER_DASH_CACHE_ = 'udash_v1_';
var SYMBOL_SCAN_CACHE_ = 'sym_v3_'; // v3: swing rule sells on the 3-month low

function api_dashboard_(ctx, body) {
  return buildUserDashboard_(ctx, !!(body && body.refresh));
}

function buildUserDashboard_(ctx, forceRefresh) {
  const cache = CacheService.getScriptCache();
  const dashKey = USER_DASH_CACHE_ + ctx.uid;
  const status = marketStatus();
  const live = isLiveDashboardMarket_(status);

  if (!forceRefresh) {
    const hit = cache.get(dashKey);
    if (hit) {
      try {
        const cached = JSON.parse(hit);
        // A feed change (new / expired broker token) must not show old-feed results.
        if (cached.provider === providerStatus_().active) {
          cached.fromCache = true;
          cached.marketStatus = status;
          return cached;
        }
      } catch (e) { /* rebuild */ }
    }
  }

  const all = userStocks_(ctx.uid).filter(function (s) { return s.enabled; });
  const limit = dashboardScanLimit_();
  const chosen = all.slice(0, limit);
  const providerStatus = providerStatus_();
  const base = {
    ok: true,
    generatedAt: Utilities.formatDate(new Date(), 'Asia/Kolkata', 'dd MMM yyyy, HH:mm:ss'),
    provider: providerStatus.active,
    providerStatus: providerStatus,
    providerNote: providerStatus.note,
    refreshEverySeconds: Math.max(120, dashboardRefreshSeconds_()),
    marketStatus: status,
    user: clientProfile_(ctx.profile),
    // india-trading-skills reads shared by every user (Skills.gs).
    regime: skillSafe_(marketRegime_),
    calendar: skillSafe_(marketCalendar_),
    fromCache: false
  };

  if (!chosen.length) {
    return Object.assign(base, {
      message: 'Your watchlist has no stocks switched on. Add or enable stocks in the Stocks tab.',
      market: { ok: false, label: '' },
      counts: { requested: 0, enabled: 0, limited: false, scored: 0, failed: 0, swingScored: 0 },
      warnings: [], errors: [], results: [], swingResults: [],
      intelligence: emptyDashboardIntelligence_('No stocks'),
      summary: { buys: 0, sells: 0, waits: 0, avoids: 0, swingBuys: 0, swingSells: 0, swingHolds: 0, swingWatch: 0 }
    });
  }

  const scan = scanSymbolsCached_(chosen, { live: live, force: forceRefresh });
  const after = providerStatus_();
  if (after.active !== providerStatus.active) {
    // The broker refused the token during this scan and it fell back.
    base.provider = after.active;
    base.providerStatus = after;
    base.providerNote = after.note;
  }
  const minScore = Number(setting('DASHBOARD_MIN_SCORE', 0));
  const results = scan.results.filter(function (r) { return r.score >= minScore; });
  // Swing calls come from the 20-day breakout rule; its score is a range position, not a quality filter.
  const swingResults = scan.swingResults;
  const intelligenceMode = dashboardIntelligenceMode_();
  const intelligence = buildDashboardIntelligence_(results, swingResults,
    { cacheOnly: true, mode: intelligenceMode });
  attachIntelligence_(results, intelligence.bySymbol);
  attachIntelligence_(swingResults, intelligence.bySymbol);

  const warnings = scan.warnings.slice();
  if (all.length > chosen.length) {
    warnings.push('Scanning your first ' + chosen.length + ' of ' + all.length +
      ' switched-on stocks. Move the ones you care about to the top in the Stocks tab.');
  }
  if (!live) warnings.push('Market is closed. Showing the latest available candle snapshot.');

  const payload = Object.assign(base, {
    market: scan.market && scan.market.ok ? scan.market : Object.assign({}, scan.market || {}, { label: live ? '' : 'Market closed' }),
    counts: {
      requested: chosen.length, enabled: all.length, limited: all.length > chosen.length,
      scored: results.length, failed: scan.errors.length, swingScored: swingResults.length
    },
    warnings: warnings,
    errors: scan.errors.slice(0, 20),
    elapsedSec: round2_(scan.elapsedSec),
    results: results,
    swingResults: swingResults,
    intelligence: intelligence,
    intelligenceMode: intelligenceMode,
    summary: {
      buys: results.filter(function (r) { return r.signal.indexOf('BUY') !== -1; }).length,
      sells: results.filter(function (r) { return r.signal.indexOf('SELL') !== -1; }).length,
      waits: results.filter(function (r) { return r.signal === 'WAIT'; }).length,
      avoids: results.filter(function (r) { return r.signal === 'AVOID'; }).length,
      swingBuys: swingResults.filter(function (r) { return r.signal === 'SWING BUY'; }).length,
      swingSells: swingResults.filter(function (r) { return r.signal === 'SWING SELL'; }).length,
      swingHolds: swingResults.filter(function (r) { return r.signal === 'HOLD'; }).length,
      swingWatch: swingResults.filter(function (r) { return r.signal === 'WATCH'; }).length
    }
  });
  if (!live) payload.message = 'Market is closed. Showing the latest available candle snapshot.';

  try {
    cache.put(dashKey, JSON.stringify(payload), live ? dashboardCacheSeconds_() : 600);
  } catch (e) { /* large payloads skip the per-user cache; per-stock cache still applies */ }
  return payload;
}

/**
 * Scan results for these stocks, from the shared per-stock cache where fresh,
 * scanning only the rest. Same shape as runScan's result.
 */
function scanSymbolsCached_(stocks, options) {
  options = options || {};
  const started = Date.now();
  // Cached per feed actually in use, so switching feeds never shows stale results.
  const feedActive = FEED_OVERRIDE_ === 'PUBLIC' ? '' : providerStatus_().active;
  const feed = FEED_OVERRIDE_ === 'PUBLIC' ? 'pub' : 'cfg_' + feedActive;
  const ttl = options.live ? 150 : 6 * 3600;
  const cache = CacheService.getScriptCache();
  const keyOf = function (symbol) { return SYMBOL_SCAN_CACHE_ + feed + '_' + symbol; };

  let hits = {};
  try { hits = cache.getAll(stocks.map(function (s) { return keyOf(s.symbol); })) || {}; } catch (e) { hits = {}; }
  const entries = {};
  const missing = [];
  stocks.forEach(function (s) {
    let entry = null;
    try { entry = hits[keyOf(s.symbol)] ? JSON.parse(hits[keyOf(s.symbol)]) : null; } catch (e) { entry = null; }
    // A manual rescan re-fetches anything older than a minute.
    if (entry && !(options.force && started - entry.at > 60000)) entries[s.symbol] = entry;
    else missing.push(s);
  });

  let market = cachedMarket_(feed, ttl, options.force);
  const warnings = [];
  if (missing.length) {
    const scan = runScan(false, { stocks: missing, market: market });
    if (scan.ok) {
      market = scan.market || market;
      // The live track record (SignalLog.gs): each new BUY/SELL call is logged once.
      recordSignals_(scan.results, scan.swingResults, !!options.live);
      const toPut = {};
      missing.forEach(function (s) {
        const entry = {
          at: started,
          intraday: (scan.results || []).filter(function (r) { return r.symbol === s.symbol; })[0] || null,
          swing: (scan.swingResults || []).filter(function (r) { return r.symbol === s.symbol; })[0] || null,
          error: (scan.errors || []).filter(function (e) { return e.indexOf(s.symbol + ':') === 0; })[0] || ''
        };
        entries[s.symbol] = entry;
        toPut[keyOf(s.symbol)] = JSON.stringify(entry);
      });
      const feedChanged = !!feedActive && providerStatus_().active !== feedActive;
      if (!feedChanged) {
        try { cache.putAll(toPut, ttl); } catch (e) { /* cache is optional */ }
      }
      (scan.warnings || []).forEach(function (w) { warnings.push(w); });
    } else {
      warnings.push(scan.error || 'Scan failed');
    }
  }

  // Each user sees their own name for a stock.
  const withName = function (r, name) { return r ? Object.assign({}, r, { name: name || r.name }) : null; };
  const results = [];
  const swingResults = [];
  const errors = [];
  stocks.forEach(function (s) {
    const e = entries[s.symbol];
    if (!e) return;
    if (e.intraday) results.push(withName(e.intraday, s.name));
    if (e.swing) swingResults.push(withName(e.swing, s.name));
    if (e.error) errors.push(e.error);
  });
  results.sort(function (a, b) { return b.score - a.score; });
  swingResults.sort(function (a, b) { return b.score - a.score; });

  return {
    ok: true,
    market: market,
    results: results,
    swingResults: swingResults,
    errors: errors,
    warnings: warnings,
    scanned: missing.length,
    fromCache: stocks.length - missing.length,
    elapsedSec: (Date.now() - started) / 1000
  };
}

/** NIFTY context, cached per feed alongside the stock results. */
function cachedMarket_(feed, ttl, force) {
  const cache = CacheService.getScriptCache();
  const key = 'mkt_v1_' + feed;
  if (!force) {
    const hit = cache.get(key);
    if (hit) {
      try { return JSON.parse(hit); } catch (e) { /* refetch */ }
    }
  }
  const market = analyseMarket();
  try { cache.put(key, JSON.stringify(market), Math.min(ttl, 600)); } catch (e) { /* optional */ }
  return market;
}
