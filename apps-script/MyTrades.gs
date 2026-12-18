/**
 * MyTrades.gs — your real intraday / swing positions and their alerts.
 *
 * Unlike PaperTrades (the scanner's own forward test), these are trades you
 * actually took with your broker and marked in the app. A time-driven
 * monitor (myTradesScheduled, every minute in market hours) checks each
 * open trade against its target and stop loss and sends a phone alert the
 * first time either level is reached. Trades are never closed for you:
 * close them in the app with your real exit price.
 *
 * MyTrades sheet columns:
 *   A Id | B AddedAt | C Symbol | D Name | E Type | F Side | G Entry | H Qty
 *   I Target | J StopLoss | K Status | L LastPrice | M LastChecked
 *   N WatchFrom | O TargetHitAt | P StopHitAt | Q ClosedAt | R ExitPrice
 *   S PnL | T Notes
 *
 * WatchFrom is when the current target/stop started being watched (the add
 * time, or the last edit). Candle highs/lows before it are ignored, so
 * editing a target never alerts on an old spike.
 */

var MT_COL = {
  ID: 1, ADDED: 2, SYMBOL: 3, NAME: 4, TYPE: 5, SIDE: 6, ENTRY: 7, QTY: 8,
  TARGET: 9, SL: 10, STATUS: 11, LTP: 12, CHECKED: 13, WATCH_FROM: 14,
  TARGET_HIT: 15, SL_HIT: 16, CLOSED: 17, EXIT: 18, PNL: 19, NOTES: 20
};

var MT_HEADER_ = [
  'Id', 'AddedAt', 'Symbol', 'Name', 'Type', 'Side', 'Entry', 'Qty',
  'Target', 'StopLoss', 'Status', 'LastPrice', 'LastChecked', 'WatchFrom',
  'TargetHitAt', 'StopHitAt', 'ClosedAt', 'ExitPrice', 'PnL', 'Notes'
];

var MT_MONITOR_HANDLER_ = 'myTradesScheduled';

function myTradesSheet_() {
  const ss = ss_();
  const sheet = ss.getSheetByName(CONFIG.SHEETS.MY_TRADES);
  if (sheet) return sheet;
  return createSheet_(ss, CONFIG.SHEETS.MY_TRADES, MT_HEADER_, []);
}

function readMyTrades_(sheet) {
  if (sheet.getLastRow() < 2) return [];
  return sheet.getRange(2, 1, sheet.getLastRow() - 1, MT_HEADER_.length)
    .getValues()
    .map(function (r, i) { return myTradeFromRow_(r, i + 2); })
    .filter(function (t) { return t.id && t.symbol; });
}

function myTradeFromRow_(r, row) {
  const c = function (col) { return r[col - 1]; };
  return {
    row: row,
    id: String(c(MT_COL.ID) || '').trim(),
    addedAt: asDate_(c(MT_COL.ADDED)),
    symbol: cleanSymbol_(c(MT_COL.SYMBOL)),
    name: String(c(MT_COL.NAME) || '').trim(),
    type: String(c(MT_COL.TYPE) || 'INTRADAY').trim().toUpperCase(),
    side: String(c(MT_COL.SIDE) || 'BUY').trim().toUpperCase(),
    entry: asNumber_(c(MT_COL.ENTRY)),
    qty: asNumber_(c(MT_COL.QTY)),
    target: asNumber_(c(MT_COL.TARGET)),
    stopLoss: asNumber_(c(MT_COL.SL)),
    status: String(c(MT_COL.STATUS) || 'OPEN').trim().toUpperCase(),
    ltp: asNumber_(c(MT_COL.LTP)),
    checkedAt: asDate_(c(MT_COL.CHECKED)),
    watchFrom: asDate_(c(MT_COL.WATCH_FROM)),
    targetHitAt: asDate_(c(MT_COL.TARGET_HIT)),
    stopHitAt: asDate_(c(MT_COL.SL_HIT)),
    closedAt: asDate_(c(MT_COL.CLOSED)),
    exitPrice: asNumber_(c(MT_COL.EXIT)),
    pnl: asNumber_(c(MT_COL.PNL)),
    notes: String(c(MT_COL.NOTES) || '')
  };
}

/** Shape sent to the app: dates become IST labels, P&L is precomputed. */
function myTradeForClient_(t) {
  const isOpen = t.status === 'OPEN';
  const mark = isOpen ? t.ltp : t.exitPrice;
  const pnl = isOpen ? tradePnl_(t, t.ltp) : t.pnl;
  const invested = t.entry && t.qty ? t.entry * t.qty : null;
  return {
    id: t.id,
    symbol: t.symbol,
    name: t.name || t.symbol,
    type: t.type,
    side: t.side,
    entry: t.entry,
    qty: t.qty,
    target: t.target,
    stopLoss: t.stopLoss,
    status: t.status,
    ltp: t.ltp,
    exitPrice: t.exitPrice,
    pnl: pnl == null ? null : roundPrice(pnl),
    pnlPct: pnl != null && invested ? round2_(pnl / invested * 100) : null,
    markPrice: mark,
    addedAt: istLabel_(t.addedAt),
    addedDate: istDate_(t.addedAt),
    checkedAt: istLabel_(t.checkedAt),
    targetHitAt: istLabel_(t.targetHitAt),
    stopHitAt: istLabel_(t.stopHitAt),
    closedAt: istLabel_(t.closedAt),
    notes: t.notes
  };
}

function tradePnl_(t, price) {
  if (price == null || t.entry == null || !t.qty) return null;
  return t.side === 'SELL' ? (t.entry - price) * t.qty : (price - t.entry) * t.qty;
}

// =====================================================================
// API actions
// =====================================================================

function api_listTrades_(body) {
  let check = null;
  if (body && body.refreshPrices) check = checkMyTrades_({ manual: true });

  const trades = readMyTrades_(myTradesSheet_());
  const open = trades.filter(function (t) { return t.status === 'OPEN'; })
    .sort(function (a, b) { return dateMs_(b.addedAt) - dateMs_(a.addedAt); });
  const closed = trades.filter(function (t) { return t.status !== 'OPEN'; })
    .sort(function (a, b) { return dateMs_(b.closedAt) - dateMs_(a.closedAt); })
    .slice(0, 100);

  const today = istDate_(new Date());
  let unrealised = 0;
  let realised = 0;
  let realisedToday = 0;
  open.forEach(function (t) { unrealised += tradePnl_(t, t.ltp) || 0; });
  closed.forEach(function (t) {
    realised += t.pnl || 0;
    if (istDate_(t.closedAt) === today) realisedToday += t.pnl || 0;
  });

  const lastCheck = PropertiesService.getScriptProperties()
    .getProperty('MYTRADES_LAST_CHECK');

  return {
    ok: true,
    today: today,
    trades: open.concat(closed).map(myTradeForClient_),
    summary: {
      open: open.length,
      closed: closed.length,
      unrealisedPnl: roundPrice(unrealised),
      realisedPnl: roundPrice(realised),
      realisedToday: roundPrice(realisedToday)
    },
    monitor: {
      // Opening My trades is enough to (re)start the price monitor.
      installed: hasProjectTrigger_(MT_MONITOR_HANDLER_) || ensureTradeMonitorTrigger_(),
      lastCheck: lastCheck ? istLabel_(new Date(lastCheck)) : '',
      everyMinutes: tradeCheckMinutes_()
    },
    marketStatus: safeMarketStatus_(),
    alerts: alertChannelStatus_(),
    check: check
  };
}

function api_addTrade_(body) {
  const fields = validateTradeFields_(body, null);
  if (!fields.ok) return fields;

  // One live quote: confirms the symbol is real and gives the first P&L.
  let quote = null;
  try { quote = fetchIntradayBatch([fields.symbol])[fields.symbol]; }
  catch (e) { quote = null; }
  const ltp = quote && quote.ltp != null ? roundPrice(quote.ltp) : null;
  const warning = ltp == null
    ? 'Could not get a price for ' + fields.symbol + ' right now. Check that ' +
      'it is the exact NSE symbol; alerts need live prices.'
    : '';

  const now = new Date();
  const id = 'MT' + Utilities.formatDate(now, 'Asia/Kolkata', 'yyyyMMddHHmmss') +
    '-' + fields.symbol + '-' + Utilities.getUuid().slice(0, 4);
  const name = fields.name || stockNameFor_(fields.symbol) ||
    (quote && quote.name) || fields.symbol;

  const row = [];
  row[MT_COL.ID - 1] = id;
  row[MT_COL.ADDED - 1] = now;
  row[MT_COL.SYMBOL - 1] = fields.symbol;
  row[MT_COL.NAME - 1] = name;
  row[MT_COL.TYPE - 1] = fields.type;
  row[MT_COL.SIDE - 1] = fields.side;
  row[MT_COL.ENTRY - 1] = fields.entry;
  row[MT_COL.QTY - 1] = fields.qty;
  row[MT_COL.TARGET - 1] = fields.target;
  row[MT_COL.SL - 1] = fields.stopLoss == null ? '' : fields.stopLoss;
  row[MT_COL.STATUS - 1] = 'OPEN';
  row[MT_COL.LTP - 1] = ltp == null ? '' : ltp;
  row[MT_COL.CHECKED - 1] = ltp == null ? '' : now;
  row[MT_COL.WATCH_FROM - 1] = now;
  for (let col = MT_COL.TARGET_HIT; col <= MT_COL.PNL; col++) row[col - 1] = '';
  row[MT_COL.NOTES - 1] = fields.notes;

  const sheet = myTradesSheet_();
  withScriptLock_(function () { sheet.appendRow(row); });
  logLine('INFO', 'My trade added: ' + id);

  const monitor = ensureTradeMonitorTrigger_();

  // If the price is already through a level, alert now rather than in a minute.
  if (ltp != null) checkMyTrades_({ ids: [id], quotes: { [fields.symbol]: quote } });

  const saved = findMyTrade_(sheet, id);
  return {
    ok: true,
    trade: saved ? myTradeForClient_(saved) : null,
    warning: warning,
    monitorInstalled: monitor
  };
}

function api_updateTrade_(body) {
  const sheet = myTradesSheet_();
  let result = null;
  withScriptLock_(function () {
    const t = findMyTrade_(sheet, body.id);
    if (!t) { result = { ok: false, error: 'That trade no longer exists.' }; return; }
    if (t.status !== 'OPEN') {
      result = { ok: false, error: 'Closed trades cannot be edited.' };
      return;
    }
    const fields = validateTradeFields_(body, t);
    if (!fields.ok) { result = fields; return; }

    const levelsChanged = fields.target !== t.target ||
      fields.stopLoss !== t.stopLoss || fields.side !== t.side ||
      fields.entry !== t.entry;
    sheet.getRange(t.row, MT_COL.NAME, 1, MT_COL.SL - MT_COL.NAME + 1).setValues([[
      fields.name || t.name, fields.type, fields.side, fields.entry, fields.qty,
      fields.target, fields.stopLoss == null ? '' : fields.stopLoss
    ]]);
    sheet.getRange(t.row, MT_COL.NOTES).setValue(fields.notes);
    if (levelsChanged) {
      // New levels: re-arm both alerts and only watch prices from now on.
      sheet.getRange(t.row, MT_COL.WATCH_FROM, 1, 3).setValues([[new Date(), '', '']]);
    }
    result = { ok: true, trade: myTradeForClient_(findMyTrade_(sheet, t.id)) };
  });
  return result;
}

function api_closeTrade_(body) {
  const sheet = myTradesSheet_();
  let result = null;
  withScriptLock_(function () {
    const t = findMyTrade_(sheet, body.id);
    if (!t) { result = { ok: false, error: 'That trade no longer exists.' }; return; }
    if (t.status !== 'OPEN') { result = { ok: false, error: 'This trade is already closed.' }; return; }

    const exit = body.exitPrice === '' || body.exitPrice == null
      ? t.ltp : Number(body.exitPrice);
    if (exit == null || !isFinite(exit) || exit <= 0) {
      result = { ok: false, error: 'Enter the price you exited at.' };
      return;
    }
    const pnl = tradePnl_(t, exit);
    sheet.getRange(t.row, MT_COL.STATUS).setValue('CLOSED');
    sheet.getRange(t.row, MT_COL.CLOSED, 1, 3).setValues([[
      new Date(), roundPrice(exit), pnl == null ? '' : roundPrice(pnl)
    ]]);
    result = { ok: true, trade: myTradeForClient_(findMyTrade_(sheet, t.id)) };
  });
  if (result && result.ok) logLine('INFO', 'My trade closed: ' + body.id);
  return result;
}

function api_deleteTrade_(body) {
  const sheet = myTradesSheet_();
  let deleted = false;
  withScriptLock_(function () {
    const t = findMyTrade_(sheet, body.id);
    if (!t) return;
    sheet.deleteRow(t.row);
    deleted = true;
  });
  if (!deleted) return { ok: false, error: 'That trade no longer exists.' };
  logLine('INFO', 'My trade deleted: ' + body.id);
  return { ok: true, id: body.id };
}

function findMyTrade_(sheet, id) {
  const wanted = String(id || '').trim();
  if (!wanted) return null;
  return readMyTrades_(sheet).filter(function (t) { return t.id === wanted; })[0] || null;
}

/**
 * Validates trade input. `existing` is the stored trade when editing, so
 * omitted fields keep their current values.
 */
function validateTradeFields_(body, existing) {
  const pick = function (key, fallback) {
    return body[key] === undefined ? fallback : body[key];
  };
  const symbol = existing ? existing.symbol : cleanSymbol_(body.symbol);
  if (!symbol || !STOCK_SYMBOL_PATTERN_.test(symbol)) {
    return { ok: false, error: 'Enter a valid NSE symbol, for example TATASTEEL.' };
  }
  const type = String(pick('type', existing ? existing.type : 'INTRADAY')).toUpperCase();
  if (type !== 'INTRADAY' && type !== 'SWING') {
    return { ok: false, error: 'Trade type must be Intraday or Swing.' };
  }
  const side = String(pick('side', existing ? existing.side : 'BUY')).toUpperCase();
  if (side !== 'BUY' && side !== 'SELL') {
    return { ok: false, error: 'Side must be Buy or Sell.' };
  }
  const entry = positiveNumber_(pick('entry', existing && existing.entry));
  const qty = positiveNumber_(pick('qty', existing && existing.qty));
  const target = positiveNumber_(pick('target', existing && existing.target));
  const rawStop = pick('stopLoss', existing ? existing.stopLoss : null);
  const stopLoss = rawStop === '' || rawStop == null ? null : positiveNumber_(rawStop);

  if (entry == null) return { ok: false, error: 'Enter your entry (buy/sell) price.' };
  if (qty == null || Math.round(qty) !== qty) {
    return { ok: false, error: 'Quantity must be a whole number of shares.' };
  }
  if (target == null) return { ok: false, error: 'Enter a target price for the alert.' };
  if (rawStop !== '' && rawStop != null && stopLoss == null) {
    return { ok: false, error: 'Stop loss must be a positive price, or leave it blank.' };
  }
  if (side === 'BUY') {
    if (target <= entry) return { ok: false, error: 'For a buy, the target must be above the entry price.' };
    if (stopLoss != null && stopLoss >= entry) {
      return { ok: false, error: 'For a buy, the stop loss must be below the entry price.' };
    }
  } else {
    if (target >= entry) return { ok: false, error: 'For a short sell, the target must be below the entry price.' };
    if (stopLoss != null && stopLoss <= entry) {
      return { ok: false, error: 'For a short sell, the stop loss must be above the entry price.' };
    }
  }

  return {
    ok: true,
    symbol: symbol,
    name: String(pick('name', existing ? existing.name : '') || '').trim().slice(0, 80),
    type: type,
    side: side,
    entry: roundPrice(entry),
    qty: qty,
    target: roundPrice(target),
    stopLoss: stopLoss == null ? null : roundPrice(stopLoss),
    notes: String(pick('notes', existing ? existing.notes : '') || '').trim().slice(0, 300)
  };
}

function stockNameFor_(symbol) {
  try {
    const match = readStockRows_(stocksSheet_()).filter(function (r) {
      return r.symbol === symbol;
    })[0];
    return match && match.name ? match.name : '';
  } catch (e) {
    return '';
  }
}

// =====================================================================
// Monitor
// =====================================================================

/** Time-driven entry point. Only works in market hours. */
function myTradesScheduled() {
  const status = marketStatus();
  if (status.state !== 'OPEN' && status.state !== 'LATE') return;
  // IPO allotment / listing-day reminders: once a day, never blocks trade alerts.
  try { checkIpoReminders_(); } catch (e) { logLine('WARN', 'IPO reminders failed: ' + e); }
  checkMyTrades_({});
}

/**
 * Marks open trades to market and alerts the first time a trade reaches
 * its target or stop loss.
 *
 * options.ids    only check these trade ids
 * options.quotes reuse quotes already fetched by the caller
 * options.manual a refresh from the app (records it the same way)
 */
function checkMyTrades_(options) {
  options = options || {};
  const sheet = ss_().getSheetByName(CONFIG.SHEETS.MY_TRADES);
  if (!sheet || sheet.getLastRow() < 2) return { ok: true, open: 0, alerts: 0 };

  let open = readMyTrades_(sheet).filter(function (t) { return t.status === 'OPEN'; });
  if (options.ids) {
    open = open.filter(function (t) { return options.ids.indexOf(t.id) !== -1; });
  }
  if (!open.length) return { ok: true, open: 0, alerts: 0 };

  const symbols = open.map(function (t) { return t.symbol; })
    .filter(function (s, i, all) { return all.indexOf(s) === i; });
  let quotes = options.quotes || null;
  if (!quotes) {
    try {
      quotes = fetchIntradayBatch(symbols);
    } catch (e) {
      logLine('ERROR', 'Trade monitor quote fetch failed: ' + e);
      return { ok: false, error: String(e) };
    }
  }

  const now = new Date();
  const alerts = [];
  let priced = 0;

  // Quotes were fetched outside the lock; re-read rows inside it and match
  // by id, because a trade may have been edited or deleted meanwhile.
  withScriptLock_(function () {
    const byId = {};
    readMyTrades_(sheet).forEach(function (t) { byId[t.id] = t; });

    open.forEach(function (snapshot) {
      const t = byId[snapshot.id];
      if (!t || t.status !== 'OPEN') return;
      const q = quotes[t.symbol];
      if (!q || q.ltp == null) return;

      const ltp = roundPrice(q.ltp);
      const range = priceRangeSince_(q, t.watchFrom || t.addedAt, ltp);
      const isShort = t.side === 'SELL';
      const targetHit = t.target != null &&
        (isShort ? range.low <= t.target : range.high >= t.target);
      const stopHit = t.stopLoss != null &&
        (isShort ? range.high >= t.stopLoss : range.low <= t.stopLoss);

      let targetHitAt = t.targetHitAt || '';
      let stopHitAt = t.stopHitAt || '';
      if (targetHit && !t.targetHitAt) {
        targetHitAt = now;
        alerts.push({ kind: 'TARGET', trade: t, ltp: ltp,
                      touched: isShort ? range.low : range.high });
      }
      if (stopHit && !t.stopHitAt) {
        stopHitAt = now;
        alerts.push({ kind: 'STOP', trade: t, ltp: ltp,
                      touched: isShort ? range.high : range.low });
      }

      sheet.getRange(t.row, MT_COL.LTP, 1, 5).setValues([[
        ltp, now, t.watchFrom || t.addedAt || now, targetHitAt, stopHitAt
      ]]);
      priced++;
    });
  });

  PropertiesService.getScriptProperties()
    .setProperty('MYTRADES_LAST_CHECK', now.toISOString());

  const undelivered = [];
  const cache = CacheService.getScriptCache();
  alerts.forEach(function (a) {
    const message = tradeAlertMessage_(a);
    const delivery = notifyPhone_(message);
    if (delivery.delivered || !delivery.attempted) return;
    // Every configured channel failed (network, quota). Retry a few times.
    const retryKey = 'alert_retry_' + message.tag;
    const retries = Number(cache.get(retryKey) || 0);
    if (retries < 5) {
      cache.put(retryKey, String(retries + 1), 3600);
      undelivered.push(a);
    }
  });

  // Nothing reached the phone: re-arm so the next run tries again.
  if (undelivered.length) {
    logLine('ERROR', 'Trade alerts not delivered on any channel: ' +
      undelivered.map(function (a) { return a.trade.symbol + ' ' + a.kind; }).join(', '));
    withScriptLock_(function () {
      undelivered.forEach(function (a) {
        const t = findMyTrade_(sheet, a.trade.id);
        if (!t) return;
        sheet.getRange(t.row, a.kind === 'TARGET' ? MT_COL.TARGET_HIT : MT_COL.SL_HIT)
          .setValue('');
      });
    });
  }

  return {
    ok: true,
    open: open.length,
    priced: priced,
    alerts: alerts.length,
    undelivered: undelivered.length,
    checkedAt: istLabel_(now)
  };
}

/**
 * High/low traded since `from`. Uses candle extremes, not just the last
 * price, so a target touched between two checks still counts.
 */
function priceRangeSince_(series, from, ltp) {
  const fromMs = dateMs_(from);
  let high = ltp;
  let low = ltp;
  (series.bars || []).forEach(function (b) {
    if (new Date(b.t).getTime() < fromMs) return;
    if (b.h != null && b.h > high) high = b.h;
    if (b.l != null && b.l < low) low = b.l;
  });
  return { high: high, low: low };
}

function tradeAlertMessage_(alert) {
  const t = alert.trade;
  const pnl = tradePnl_(t, alert.kind === 'TARGET' ? t.target : t.stopLoss);
  const level = alert.kind === 'TARGET' ? t.target : t.stopLoss;
  const kindLabel = t.type === 'SWING' ? 'Swing' : 'Intraday';
  const sideLabel = t.side === 'SELL' ? 'SELL' : 'BUY';
  const title = alert.kind === 'TARGET'
    ? '🎯 Target hit: ' + t.symbol
    : '⚠️ Stop loss hit: ' + t.symbol;
  const body = (alert.kind === 'TARGET' ? 'Target ' : 'Stop loss ') + rupees_(level) +
    ' reached · LTP ' + rupees_(alert.ltp) + '\n' +
    kindLabel + ' ' + sideLabel + ' ' + t.qty + ' @ ' + rupees_(t.entry) +
    (pnl != null ? ' · P&L at level ' + signedRupees_(pnl) : '') +
    (alert.kind === 'TARGET'
      ? '\nBook profit or trail your stop loss.'
      : '\nReview the position now.');
  return {
    title: title,
    body: body,
    tag: 'trade-' + t.id + '-' + alert.kind,
    kind: alert.kind,
    symbol: t.symbol
  };
}

// =====================================================================
// Trigger helpers
// =====================================================================

function tradeCheckMinutes_() {
  const allowed = [1, 5, 10, 15, 30];
  const value = Number(setting('TRADE_CHECK_MINUTES', 1));
  return allowed.indexOf(value) !== -1 ? value : 1;
}

function hasProjectTrigger_(handler) {
  try {
    return ScriptApp.getProjectTriggers().some(function (t) {
      return t.getHandlerFunction() === handler;
    });
  } catch (e) {
    return false;
  }
}

/** Creates the trade monitor trigger if it is missing. Returns true if present. */
function ensureTradeMonitorTrigger_() {
  try {
    if (hasProjectTrigger_(MT_MONITOR_HANDLER_)) return true;
    ScriptApp.newTrigger(MT_MONITOR_HANDLER_)
      .timeBased().everyMinutes(tradeCheckMinutes_()).create();
    logLine('INFO', 'Trade monitor trigger installed');
    return true;
  } catch (e) {
    logLine('WARN', 'Could not install the trade monitor trigger: ' + e);
    return false;
  }
}

// =====================================================================
// Small helpers
// =====================================================================

function asDate_(value) {
  if (value instanceof Date && !isNaN(value.getTime())) return value;
  if (value === '' || value == null) return null;
  const d = new Date(value);
  return isNaN(d.getTime()) ? null : d;
}

function asNumber_(value) {
  if (value === '' || value == null) return null;
  const n = Number(value);
  return isFinite(n) ? n : null;
}

function positiveNumber_(value) {
  const n = asNumber_(value);
  return n != null && n > 0 ? n : null;
}

function dateMs_(value) {
  const d = asDate_(value);
  return d ? d.getTime() : 0;
}

function istLabel_(date) {
  const d = asDate_(date);
  return d ? Utilities.formatDate(d, 'Asia/Kolkata', 'dd MMM yyyy, HH:mm') : '';
}

function istDate_(date) {
  const d = asDate_(date);
  return d ? Utilities.formatDate(d, 'Asia/Kolkata', 'yyyy-MM-dd') : '';
}

function rupees_(value) {
  if (value == null || !isFinite(value)) return '-';
  return '₹' + Number(value).toFixed(2);
}

function signedRupees_(value) {
  if (value == null || !isFinite(value)) return '-';
  return (value >= 0 ? '+' : '-') + rupees_(Math.abs(value));
}
