/**
 * AppApi.gs — private JSON API for the website / installed phone app.
 *
 * The website POSTs { action, key, ...fields } as text/plain. That keeps it
 * a "simple" CORS request with no preflight, which matters because Apps
 * Script cannot answer an OPTIONS request.
 *
 * Every action here either changes your data (stocks, trades) or reveals
 * private data (your positions and P&L), so every call must carry the
 * access key stored in Script Properties as APP_ACCESS_KEY. Get it from the
 * sheet menu: Trading Assistant > Phone app & alerts > Show app access key.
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

  const auth = checkAppAccessKey_(body.key);
  if (!auth.ok) return auth;

  const action = String(body.action || '');
  try {
    const result = runAppAction_(action, body);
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
function runAppAction_(action, body) {
  switch (action) {
    case 'ping':            return { ok: true, message: 'Connected' };
    case 'listStocks':      return api_listStocks_();
    case 'addStocks':       return api_addStocks_(body);
    case 'setStockEnabled': return api_setStockEnabled_(body);
    case 'moveStockToTop':  return api_moveStockToTop_(body);
    case 'removeStock':     return api_removeStock_(body);
    case 'setScanLimit':    return api_setScanLimit_(body);
    case 'listTrades':      return api_listTrades_(body);
    case 'addTrade':        return api_addTrade_(body);
    case 'updateTrade':     return api_updateTrade_(body);
    case 'closeTrade':      return api_closeTrade_(body);
    case 'deleteTrade':     return api_deleteTrade_(body);
    case 'listMyIpos':      return api_listMyIpos_();
    case 'addMyIpo':        return api_addMyIpo_(body);
    case 'updateMyIpo':     return api_updateMyIpo_(body);
    case 'deleteMyIpo':     return api_deleteMyIpo_(body);
    case 'registerPush':    return api_registerPush_(body);
    case 'unregisterPush':  return api_unregisterPush_(body);
    case 'testAlert':       return api_testAlert_();
    default:
      return { ok: false, code: 'BAD_REQUEST', error: 'Unknown action: ' + action };
  }
}

// =====================================================================
// Access key
// =====================================================================

function checkAppAccessKey_(key) {
  const expected = PropertiesService.getScriptProperties()
    .getProperty('APP_ACCESS_KEY');
  if (!expected) {
    return { ok: false, code: 'NO_KEY',
      error: 'No app access key exists yet. In the Google Sheet open ' +
        'Trading Assistant > Phone app & alerts > Show app access key, ' +
        'then paste the key here.' };
  }
  if (!key || String(key).trim() !== expected) {
    return { ok: false, code: 'AUTH',
      error: 'That access key is not valid. Copy it again from ' +
        'Trading Assistant > Phone app & alerts > Show app access key.' };
  }
  return { ok: true };
}

/**
 * Copies values from the optional, never-committed Secrets.gs (uploaded with
 * clasp) into Script Properties. Existing properties always win, so a key
 * reset from the menu is never undone.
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

/** Link that connects a phone in one tap/scan (the key stays in the #hash, never sent to a server). */
function appConnectLink_(key) {
  const site = String(CONFIG.APP_SITE_URL || '').trim();
  return site ? site.replace(/\/?$/, '/') + '#connect=' + key : '';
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

// =====================================================================
// Stocks
// =====================================================================

var STOCK_SYMBOL_PATTERN_ = /^[A-Z0-9&-]{1,20}$/;

function stocksSheet_() {
  const sheet = ss_().getSheetByName(CONFIG.SHEETS.STOCKS);
  if (!sheet) {
    throw new Error('The Stocks sheet is missing. Run Trading Assistant > ' +
      'Setup / repair sheets first.');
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

function api_listStocks_() {
  const rows = readStockRows_(stocksSheet_());
  const limit = dashboardScanLimit_();
  const seen = {};
  let enabledCount = 0;

  // Mirrors getEnabledStocks(): the first copy of a symbol wins, and the
  // web dashboard scans the first `limit` enabled stocks in sheet order.
  const stocks = [];
  rows.forEach(function (r) {
    if (!r.symbol) return;
    const duplicate = !!seen[r.symbol];
    seen[r.symbol] = true;
    let inDashboard = false;
    if (r.enabled && !duplicate) {
      enabledCount++;
      inDashboard = enabledCount <= limit;
    }
    stocks.push({
      symbol: r.symbol,
      name: r.name || r.symbol,
      enabled: r.enabled,
      inDashboard: inDashboard,
      duplicate: duplicate
    });
  });

  return {
    ok: true,
    stocks: stocks,
    total: Object.keys(seen).length,
    enabled: enabledCount,
    scanLimit: limit
  };
}

/**
 * Adds one or many stocks: body.stocks = [{ symbol, name }].
 * Each new symbol is checked against the live data feed first so a typo
 * does not silently produce "no data" rows. body.skipCheck skips that.
 */
function api_addStocks_(body) {
  const input = Array.isArray(body.stocks) ? body.stocks : [];
  if (!input.length) return { ok: false, error: 'Enter at least one NSE symbol.' };
  if (input.length > 100) {
    return { ok: false, error: 'Add at most 100 stocks at a time.' };
  }

  const invalid = [];
  const wanted = [];
  const wantedSeen = {};
  input.forEach(function (item) {
    const raw = String((item && item.symbol) || '').trim();
    const symbol = cleanSymbol_(raw);
    if (!symbol) return;
    if (!STOCK_SYMBOL_PATTERN_.test(symbol)) {
      invalid.push({ symbol: raw, error: 'Not a valid NSE symbol' });
      return;
    }
    if (wantedSeen[symbol]) return;
    wantedSeen[symbol] = true;
    wanted.push({
      symbol: symbol,
      name: String((item && item.name) || '').trim().slice(0, 80)
    });
  });

  const sheet = stocksSheet_();
  const existing = {};
  readStockRows_(sheet).forEach(function (r) {
    if (r.symbol && !existing[r.symbol]) existing[r.symbol] = r;
  });

  const already = [];
  const reEnable = [];
  const fresh = [];
  wanted.forEach(function (w) {
    const row = existing[w.symbol];
    if (!row) fresh.push(w);
    else if (row.enabled) already.push(w.symbol);
    else reEnable.push(w.symbol);
  });

  // Validate new symbols against the data feed in one batched call.
  const failed = invalid.slice();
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
        failed.push({ symbol: w.symbol,
          error: 'No market data: ' + ((s && s.error) || 'symbol not found') });
      }
    });
  }

  withScriptLock_(function () {
    if (reEnable.length) {
      readStockRows_(sheet).forEach(function (r) {
        if (reEnable.indexOf(r.symbol) !== -1) sheet.getRange(r.row, 3).setValue(true);
      });
    }
    if (toAdd.length) {
      sheet.getRange(sheet.getLastRow() + 1, 1, toAdd.length, 3).setValues(
        toAdd.map(function (w) { return [w.symbol, w.name || w.symbol, true]; }));
    }
  });

  if (toAdd.length || reEnable.length) {
    CacheService.getScriptCache().remove('dashboard');
    logLine('INFO', 'App added stocks: ' + toAdd.map(function (w) {
      return w.symbol; }).concat(reEnable).join(', '));
  }

  const listing = api_listStocks_();
  listing.added = toAdd.map(function (w) { return w.symbol; });
  listing.reEnabled = reEnable;
  listing.already = already;
  listing.failed = failed;
  return listing;
}

function api_setStockEnabled_(body) {
  const symbol = requireStockSymbol_(body.symbol);
  const enabled = body.enabled === true;
  const sheet = stocksSheet_();
  let changed = 0;
  withScriptLock_(function () {
    readStockRows_(sheet).forEach(function (r) {
      if (r.symbol !== symbol) return;
      sheet.getRange(r.row, 3).setValue(enabled);
      changed++;
    });
  });
  if (!changed) return { ok: false, error: symbol + ' is not in the stock list.' };
  CacheService.getScriptCache().remove('dashboard');
  return api_listStocks_();
}

function api_moveStockToTop_(body) {
  const symbol = requireStockSymbol_(body.symbol);
  const sheet = stocksSheet_();
  let moved = false;
  withScriptLock_(function () {
    const match = readStockRows_(sheet).filter(function (r) {
      return r.symbol === symbol;
    })[0];
    if (!match) return;
    if (match.row > 2) sheet.moveRows(sheet.getRange(match.row + ':' + match.row), 2);
    moved = true;
  });
  if (!moved) return { ok: false, error: symbol + ' is not in the stock list.' };
  CacheService.getScriptCache().remove('dashboard');
  return api_listStocks_();
}

function api_removeStock_(body) {
  const symbol = requireStockSymbol_(body.symbol);
  const sheet = stocksSheet_();
  let removed = 0;
  withScriptLock_(function () {
    // Bottom-up so earlier row numbers stay valid while deleting.
    readStockRows_(sheet).reverse().forEach(function (r) {
      if (r.symbol !== symbol) return;
      sheet.deleteRow(r.row);
      removed++;
    });
  });
  if (!removed) return { ok: false, error: symbol + ' is not in the stock list.' };
  CacheService.getScriptCache().remove('dashboard');
  logLine('INFO', 'App removed stock: ' + symbol);
  return api_listStocks_();
}

function api_setScanLimit_(body) {
  const value = Math.round(Number(body.limit));
  if (!isFinite(value) || value < 3 || value > 60) {
    return { ok: false, error: 'The dashboard scan limit must be between 3 and 60.' };
  }
  withScriptLock_(function () {
    setSettingValue_('DASHBOARD_SCAN_LIMIT', value,
      'Max enabled stocks scanned by the web dashboard (3-60); menu scans always scan all');
  });
  CacheService.getScriptCache().removeAll(['setting_DASHBOARD_SCAN_LIMIT', 'dashboard']);
  return api_listStocks_();
}

function requireStockSymbol_(value) {
  const symbol = cleanSymbol_(value);
  if (!symbol || !STOCK_SYMBOL_PATTERN_.test(symbol)) {
    throw new Error('Not a valid NSE symbol: ' + String(value || ''));
  }
  return symbol;
}

// =====================================================================
// Shared helpers
// =====================================================================

/** Writes one Settings row, adding it when missing. */
function setSettingValue_(key, value, description) {
  let sheet = ss_().getSheetByName(CONFIG.SHEETS.SETTINGS);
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

/**
 * Serialises sheet writes between the web app and the time-driven trade
 * monitor, so a row deleted from the phone can't shift under a monitor write.
 */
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
