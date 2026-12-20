/**
 * AppApi.gs — the private JSON API behind the NexTrade app.
 *
 * The app POSTs { action, idToken, ...fields } as text/plain (a "simple"
 * CORS request: Apps Script cannot answer CORS preflights). idToken is the
 * signed-in user's Firebase ID token; Users.gs validates it, loads the user's
 * profile, and every action then works only on that user's data in Firestore
 * (users/{uid}/...). Market data is served on the feed the user is entitled
 * to (withFeed_ in DataProvider.gs).
 */

function handleAppApi_(e) {
  seedSecretProperties_();
  let body;
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return { ok: false, code: 'BAD_REQUEST', error: 'The request body must be JSON.' };
  }
  if (!body || typeof body !== 'object') {
    return { ok: false, code: 'BAD_REQUEST', error: 'The request body must be a JSON object.' };
  }

  const action = String(body.action || '');
  try {
    const user = userFromIdToken_(body.idToken);
    if (!user) return { ok: false, code: 'AUTH', error: 'Your sign-in has expired. Please sign in again.' };
    const profile = ensureUser_(user);
    const ctx = { uid: user.uid, user: user, profile: profile };
    const result = withFeed_(user, function () { return runAppAction_(action, body, ctx); });
    if (!result) return { ok: false, error: 'No response for ' + action };
    if (result.ok == null) result.ok = true;
    return serializableDashboardPayload_(result);
  } catch (err) {
    logLine('ERROR', 'App API ' + action + ' failed: ' + err);
    return { ok: false, error: dashboardErrorText_(err) };
  }
}

/**
 * Routing lives in a function, not a top-level object: Apps Script runs each
 * .gs file in order, so a top-level map would capture functions from later
 * files as undefined.
 */
function runAppAction_(action, body, ctx) {
  switch (action) {
    case 'ping':            return { ok: true, profile: clientProfile_(ctx.profile) };
    case 'getProfile':      return api_getProfile_(ctx);
    case 'updateProfile':   return api_updateProfile_(ctx, body);
    case 'deleteAccount':   return api_deleteAccount_(ctx);
    case 'dashboard':       return api_dashboard_(ctx, body);
    case 'listStocks':      return api_listStocks_(ctx);
    case 'addStocks':       return api_addStocks_(ctx, body);
    case 'setStockEnabled': return api_setStockEnabled_(ctx, body);
    case 'moveStockToTop':  return api_moveStockToTop_(ctx, body);
    case 'removeStock':     return api_removeStock_(ctx, body);
    case 'setScanLimit':    return api_setScanLimit_(ctx, body);
    case 'listTrades':      return api_listTrades_(ctx, body);
    case 'addTrade':        return api_addTrade_(ctx, body);
    case 'updateTrade':     return api_updateTrade_(ctx, body);
    case 'closeTrade':      return api_closeTrade_(ctx, body);
    case 'deleteTrade':     return api_deleteTrade_(ctx, body);
    case 'listMyIpos':      return api_listMyIpos_(ctx);
    case 'addMyIpo':        return api_addMyIpo_(ctx, body);
    case 'updateMyIpo':     return api_updateMyIpo_(ctx, body);
    case 'deleteMyIpo':     return api_deleteMyIpo_(ctx, body);
    case 'registerPush':    return api_registerPush_(ctx, body);
    case 'unregisterPush':  return api_unregisterPush_(ctx, body);
    case 'testAlert':       return api_testAlert_(ctx);
    case 'signalRecord':    return api_signalRecord_(ctx);
    case 'optionCall':      return api_optionCall_(ctx, body);
    default:
      return { ok: false, code: 'BAD_REQUEST', error: 'Unknown action: ' + action };
  }
}

// =====================================================================
// Admin key (only for the old Apps Script admin dashboard page)
// =====================================================================

/**
 * Copies values from the optional, never-committed Secrets.gs (uploaded with
 * clasp) into Script Properties. Existing properties always win.
 */
function seedSecretProperties_() {
  if (typeof LOCAL_SECRETS_ === 'undefined' || !LOCAL_SECRETS_) return;
  const props = PropertiesService.getScriptProperties();
  Object.keys(LOCAL_SECRETS_).forEach(function (key) {
    const value = LOCAL_SECRETS_[key];
    if (!value || props.getProperty(key)) return;
    props.setProperty(key, typeof value === 'string' ? value : JSON.stringify(value));
  });
}

function getOrCreateAppAccessKey_() {
  seedSecretProperties_();
  const props = PropertiesService.getScriptProperties();
  let key = props.getProperty('APP_ACCESS_KEY');
  if (!key) {
    key = newAppAccessKey_();
    props.setProperty('APP_ACCESS_KEY', key);
  }
  return key;
}

function newAppAccessKey_() {
  return 'vtd-' + Utilities.getUuid().replace(/-/g, '') +
    Utilities.getUuid().replace(/-/g, '').slice(0, 8);
}

function resetAppAccessKey_() {
  const key = newAppAccessKey_();
  PropertiesService.getScriptProperties().setProperty('APP_ACCESS_KEY', key);
  return key;
}

/** The web-app URL of this backend (CONFIG.WEB_APP_URL, else what Apps Script reports). */
function webAppUrl_() {
  return String(CONFIG.WEB_APP_URL || '').trim() || ScriptApp.getService().getUrl() || '';
}

function isAdminKey_(key) {
  const expected = PropertiesService.getScriptProperties().getProperty('APP_ACCESS_KEY');
  return !!expected && String(key || '') === expected;
}

/** The admin-only Apps Script dashboard (paper trading, backtest). */
function adminDashboardLink_() {
  const url = webAppUrl_();
  return url ? url + '?admin=' + encodeURIComponent(getOrCreateAppAccessKey_()) : '';
}

// =====================================================================
// Stocks (each user's own watchlist: users/{uid}/stocks/{SYMBOL})
// =====================================================================

var STOCK_SYMBOL_PATTERN_ = /^[A-Z0-9&-]{1,20}$/;

/** NSE symbols that changed: old -> [new, name]. Watchlists move over when read (userStocks_). */
var RENAMED_SYMBOLS_ = {
  TATAMOTORS: ['TMPV', 'Tata Motors Passenger Vehicles'],
  LTIM:       ['LTM', 'LTM Limited'],
  ZOMATO:     ['ETERNAL', 'Eternal']
};

function renamedSymbol_(symbol) {
  const to = RENAMED_SYMBOLS_[symbol];
  return to ? to[0] : symbol;
}

/** Moves watchlist entries off renamed symbols (keeping enabled and position). */
function moveRenamedStocks_(uid, docs) {
  const stale = docs.filter(function (d) { return RENAMED_SYMBOLS_[d.data.symbol || d.id]; });
  if (!stale.length) return docs;
  try {
    const have = {};
    docs.forEach(function (d) { have[d.data.symbol || d.id] = true; });
    const writes = [];
    stale.forEach(function (d) {
      const to = RENAMED_SYMBOLS_[d.data.symbol || d.id];
      writes.push({ del: d.path });
      if (!have[to[0]]) {
        writes.push({ set: stockPath_(uid, to[0]), data: Object.assign({}, d.data, { symbol: to[0], name: to[1] }) });
        have[to[0]] = true;
      } else if (d.data.enabled === true) {
        writes.push({ set: stockPath_(uid, to[0]), data: { enabled: true }, merge: true });   // already listed: keep it switched on
      }
    });
    fsCommit_(writes);
    return fsList_('users/' + uid + '/stocks');
  } catch (e) {
    logLine('WARN', 'Renamed-symbol move failed for ' + uid + ': ' + e);
    return docs;
  }
}

/** The user's stocks in display order. */
function userStocks_(uid) {
  return moveRenamedStocks_(uid, fsList_('users/' + uid + '/stocks')).map(function (d) {
    return {
      symbol: d.data.symbol || d.id,
      name: d.data.name || d.data.symbol || d.id,
      enabled: d.data.enabled === true,
      position: Number(d.data.position) || 0
    };
  }).sort(function (a, b) { return (a.position - b.position) || a.symbol.localeCompare(b.symbol); });
}

function stockPath_(uid, symbol) {
  return 'users/' + uid + '/stocks/' + symbol;
}

function api_listStocks_(ctx) {
  return stockListing_(userStocks_(ctx.uid));
}

function stockListing_(rows) {
  const limit = dashboardScanLimit_();
  let enabledCount = 0;
  const stocks = rows.map(function (r) {
    let inDashboard = false;
    if (r.enabled) {
      enabledCount++;
      inDashboard = enabledCount <= limit;
    }
    return { symbol: r.symbol, name: r.name, enabled: r.enabled, inDashboard: inDashboard, duplicate: false };
  });
  return { ok: true, stocks: stocks, total: rows.length, enabled: enabledCount, scanLimit: limit, maxStocks: MAX_STOCKS_PER_USER_ };
}

/**
 * Adds one or many stocks: body.stocks = [{ symbol, name }].
 * New symbols are checked against the market feed first, so a typo does not
 * become a "no data" row. body.skipCheck skips that check.
 */
function api_addStocks_(ctx, body) {
  const input = Array.isArray(body.stocks) ? body.stocks : [];
  if (!input.length) return { ok: false, error: 'Enter at least one NSE symbol.' };
  if (input.length > 100) return { ok: false, error: 'Add at most 100 stocks at a time.' };

  const invalid = [];
  const wanted = [];
  const wantedSeen = {};
  input.forEach(function (item) {
    const raw = String((item && item.symbol) || '').trim();
    const symbol = renamedSymbol_(cleanSymbol_(raw));
    if (!symbol) return;
    if (!STOCK_SYMBOL_PATTERN_.test(symbol)) {
      invalid.push({ symbol: raw, error: 'Not a valid NSE symbol' });
      return;
    }
    if (wantedSeen[symbol]) return;
    wantedSeen[symbol] = true;
    wanted.push({ symbol: symbol, name: String((item && item.name) || '').trim().slice(0, 80) });
  });

  const rows = userStocks_(ctx.uid);
  const existing = {};
  rows.forEach(function (r) { existing[r.symbol] = r; });

  const already = [];
  const reEnable = [];
  const fresh = [];
  wanted.forEach(function (w) {
    const row = existing[w.symbol];
    if (!row) fresh.push(w);
    else if (row.enabled) already.push(w.symbol);
    else reEnable.push(w.symbol);
  });

  const failed = invalid.slice();
  if (rows.length + fresh.length > MAX_STOCKS_PER_USER_) {
    return { ok: false, error: 'You can keep up to ' + MAX_STOCKS_PER_USER_ + ' stocks. Remove some first.' };
  }

  let toAdd = fresh;
  if (fresh.length && !body.skipCheck) {
    const series = fetchIntradayBatch(fresh.map(function (w) { return w.symbol; }));
    toAdd = [];
    fresh.forEach(function (w) {
      const s = series[w.symbol];
      if (s && (s.ok || s.ltp != null)) {
        if (!w.name && s.name) w.name = s.name;
        toAdd.push(w);
      } else {
        failed.push({ symbol: w.symbol, error: 'No market data: ' + ((s && s.error) || 'symbol not found') });
      }
    });
  }

  let position = rows.reduce(function (m, r) { return Math.max(m, r.position); }, 0);
  const now = new Date();
  const writes = [];
  reEnable.forEach(function (symbol) {
    writes.push({ set: stockPath_(ctx.uid, symbol), data: { enabled: true }, merge: true });
  });
  toAdd.forEach(function (w) {
    position++;
    writes.push({ set: stockPath_(ctx.uid, w.symbol),
      data: { symbol: w.symbol, name: w.name || w.symbol, enabled: true, position: position, addedAt: now } });
  });
  fsCommit_(writes);
  if (writes.length) forgetUserDashboard_(ctx.uid);

  const listing = api_listStocks_(ctx);
  listing.added = toAdd.map(function (w) { return w.symbol; });
  listing.reEnabled = reEnable;
  listing.already = already;
  listing.failed = failed;
  return listing;
}

function api_setStockEnabled_(ctx, body) {
  const symbol = requireStockSymbol_(body.symbol);
  if (!fsGet_(stockPath_(ctx.uid, symbol))) return { ok: false, error: symbol + ' is not in your list.' };
  fsSet_(stockPath_(ctx.uid, symbol), { enabled: body.enabled === true }, { merge: true });
  forgetUserDashboard_(ctx.uid);
  return api_listStocks_(ctx);
}

function api_moveStockToTop_(ctx, body) {
  const symbol = requireStockSymbol_(body.symbol);
  const rows = userStocks_(ctx.uid);
  if (!rows.some(function (r) { return r.symbol === symbol; })) {
    return { ok: false, error: symbol + ' is not in your list.' };
  }
  const top = rows.reduce(function (m, r) { return Math.min(m, r.position); }, Infinity);
  fsSet_(stockPath_(ctx.uid, symbol), { position: (isFinite(top) ? top : 1) - 1 }, { merge: true });
  forgetUserDashboard_(ctx.uid);
  return api_listStocks_(ctx);
}

function api_removeStock_(ctx, body) {
  const symbol = requireStockSymbol_(body.symbol);
  if (!fsGet_(stockPath_(ctx.uid, symbol))) return { ok: false, error: symbol + ' is not in your list.' };
  fsDelete_(stockPath_(ctx.uid, symbol));
  forgetUserDashboard_(ctx.uid);
  return api_listStocks_(ctx);
}

/** How many stocks every dashboard scans (global, admin only). */
function api_setScanLimit_(ctx, body) {
  if (!ctx.user.isAdmin) return { ok: false, error: 'Only the admin can change the scan limit.' };
  const value = Math.round(Number(body.limit));
  if (!isFinite(value) || value < 3 || value > 60) {
    return { ok: false, error: 'The dashboard scan limit must be between 3 and 60.' };
  }
  withScriptLock_(function () {
    setSettingValue_('DASHBOARD_SCAN_LIMIT', value,
      'Max enabled stocks scanned per NexTrade dashboard (3-60)');
  });
  CacheService.getScriptCache().removeAll(['setting_DASHBOARD_SCAN_LIMIT']);
  forgetUserDashboard_(ctx.uid);
  return api_listStocks_(ctx);
}

function forgetUserDashboard_(uid) {
  CacheService.getScriptCache().remove(USER_DASH_CACHE_ + uid);
}

function requireStockSymbol_(value) {
  const symbol = cleanSymbol_(value);
  if (!symbol || !STOCK_SYMBOL_PATTERN_.test(symbol)) {
    throw new Error('Not a valid NSE symbol: ' + String(value || ''));
  }
  return symbol;
}

// =====================================================================
// Admin Google Sheet helpers (engine settings; old data for migration)
// =====================================================================

function stocksSheet_() {
  const sheet = ss_().getSheetByName(CONFIG.SHEETS.STOCKS);
  if (!sheet) {
    throw new Error('The Stocks sheet is missing. Run Trading Assistant > Setup / repair sheets first.');
  }
  return sheet;
}

function readStockRows_(sheet) {
  if (sheet.getLastRow() < 2) return [];
  return sheet.getRange(2, 1, sheet.getLastRow() - 1, 3).getValues()
    .map(function (r, i) {
      return {
        row: i + 2,
        symbol: cleanSymbol_(r[0]),
        name: String(r[1] || '').trim(),
        enabled: r[2] === true || String(r[2]).toUpperCase() === 'TRUE'
      };
    });
}

/** Writes one Settings row, adding it when missing. */
function setSettingValue_(key, value, description) {
  const sheet = ss_().getSheetByName(CONFIG.SHEETS.SETTINGS);
  if (!sheet) throw new Error('The Settings sheet is missing. Run Setup / repair sheets.');
  const last = sheet.getLastRow();
  const keys = last > 1 ? sheet.getRange(2, 1, last - 1, 1).getValues() : [];
  for (let i = 0; i < keys.length; i++) {
    if (String(keys[i][0]).trim() === key) {
      sheet.getRange(i + 2, 2).setValue(value);
      return;
    }
  }
  sheet.appendRow([key, value, description || '']);
}

/** Serialises writes to the admin sheet between concurrent executions. */
function withScriptLock_(fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) {
    throw new Error('The sheet is busy with another update. Try again in a few seconds.');
  }
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}
