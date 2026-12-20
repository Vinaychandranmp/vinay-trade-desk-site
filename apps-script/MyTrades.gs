/**
 * MyTrades.gs — each user's real intraday / swing positions and their alerts.
 *
 * Trades are ones the user actually took with their broker and marked in the
 * app. They live in Firestore at users/{uid}/trades/{id}. A time-driven
 * monitor (myTradesScheduled, every minute in market hours) checks every open
 * trade of every user against its target and stop loss and alerts that user
 * the first time either level is reached. Trades are never closed for the
 * user: they close them in the app with their real exit price.
 *
 * watchFrom is when the current target/stop started being watched (the add
 * time, or the last edit). Candle highs/lows before it are ignored, so
 * editing a target never alerts on an old spike.
 *
 * The admin's old MyTrades sheet (MT_HEADER_ columns) is read only once, to
 * copy it into their account (Users.gs, migrateSheetToAccount_).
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
var TRADE_ID_PATTERN_ = /^[A-Za-z0-9&._-]{1,150}$/;

// =====================================================================
// Storage
// =====================================================================

function tradePath_(uid, id) {
  return 'users/' + uid + '/trades/' + id;
}

function tradeFromDoc_(doc) {
  const d = doc.data || {};
  return {
    path: doc.path,
    uid: fsUidOf_(doc.path),
    updateTime: doc.updateTime,
    id: String(d.id || doc.id),
    addedAt: asDate_(d.addedAt),
    symbol: cleanSymbol_(d.symbol),
    name: String(d.name || '').trim(),
    type: String(d.type || 'INTRADAY').trim().toUpperCase(),
    side: String(d.side || 'BUY').trim().toUpperCase(),
    entry: asNumber_(d.entry),
    qty: asNumber_(d.qty),
    target: asNumber_(d.target),
    stopLoss: asNumber_(d.stopLoss),
    status: String(d.status || 'OPEN').trim().toUpperCase(),
    ltp: asNumber_(d.ltp),
    checkedAt: asDate_(d.checkedAt),
    watchFrom: asDate_(d.watchFrom),
    targetHitAt: asDate_(d.targetHitAt),
    stopHitAt: asDate_(d.stopHitAt),
    closedAt: asDate_(d.closedAt),
    exitPrice: asNumber_(d.exitPrice),
    pnl: asNumber_(d.pnl),
    notes: String(d.notes || ''),
    // Trailing-stop ladder (Skills.gs): R is measured from the stop the trade started with.
    initialStop: asNumber_(d.initialStop),
    atr: asNumber_(d.atr),
    bestPrice: asNumber_(d.bestPrice),
    trailStage: asNumber_(d.trailStage) || 0,
    // Swing rule exit (SignalLog.gs checkSwingExits_): set once the price fell under the rule's 3-month low.
    exitSignalAt: asDate_(d.exitSignalAt)
  };
}

function readUserTrades_(uid) {
  return fsList_('users/' + uid + '/trades').map(tradeFromDoc_)
    .filter(function (t) { return t.id && t.symbol; });
}

function findUserTrade_(uid, id) {
  const tradeId = String(id || '').trim();
  if (!TRADE_ID_PATTERN_.test(tradeId)) return null;
  const doc = fsGet_(tradePath_(uid, tradeId));
  return doc ? tradeFromDoc_(doc) : null;
}

/** The admin's old MyTrades sheet (migration only). */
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
    exitSignalAt: istLabel_(t.exitSignalAt),
    closedAt: istLabel_(t.closedAt),
    closedDate: istDate_(t.closedAt),
    closedMs: t.closedAt ? asDate_(t.closedAt).getTime() : null,
    notes: t.notes,
    initialStop: t.initialStop != null ? t.initialStop : t.stopLoss,
    atr: t.atr,
    bestPrice: t.bestPrice,
    trailStage: t.trailStage || 0,
    trail: isOpen ? trailStop_(t, bestPriceOf_(t, t.ltp)) : null
  };
}

/** Best price since entry: highest checked price for a buy, lowest for a short. */
function bestPriceOf_(t, ltp) {
  const seen = [t.bestPrice, ltp, t.entry].filter(function (v) { return v != null && v > 0; });
  if (!seen.length) return null;
  return t.side === 'SELL' ? Math.min.apply(null, seen) : Math.max.apply(null, seen);
}

function tradePnl_(t, price) {
  if (price == null || t.entry == null || !t.qty) return null;
  return t.side === 'SELL' ? (t.entry - price) * t.qty : (price - t.entry) * t.qty;
}

// =====================================================================
// API actions
// =====================================================================

function api_listTrades_(ctx, body) {
  let check = null;
  if (body && body.refreshPrices) {
    check = checkTrades_(readUserTrades_(ctx.uid).filter(function (t) { return t.status === 'OPEN'; }),
      { profiles: profileMap_(ctx) });
  }

  const trades = readUserTrades_(ctx.uid);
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

  const lastCheck = PropertiesService.getScriptProperties().getProperty('MYTRADES_LAST_CHECK');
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
    alerts: alertChannelStatus_(ctx.profile),
    check: check
  };
}

function api_addTrade_(ctx, body) {
  const fields = validateTradeFields_(body, null);
  if (!fields.ok) return fields;

  // One live quote: confirms the symbol is real and gives the first P&L.
  let quote = null;
  try { quote = fetchIntradayBatch([fields.symbol])[fields.symbol]; } catch (e) { quote = null; }
  const ltp = quote && quote.ltp != null ? roundPrice(quote.ltp) : null;
  const warning = ltp == null
    ? 'Could not get a price for ' + fields.symbol + ' right now. Check that it is the exact NSE symbol; alerts need live prices.'
    : '';

  const now = new Date();
  const id = 'MT' + Utilities.formatDate(now, 'Asia/Kolkata', 'yyyyMMddHHmmss') +
    '-' + fields.symbol + '-' + Utilities.getUuid().slice(0, 4);
  const trade = {
    id: id,
    addedAt: now,
    symbol: fields.symbol,
    name: fields.name || userStockName_(ctx.uid, fields.symbol) || (quote && quote.name) || fields.symbol,
    type: fields.type,
    side: fields.side,
    entry: fields.entry,
    qty: fields.qty,
    target: fields.target,
    stopLoss: fields.stopLoss,
    status: 'OPEN',
    ltp: ltp,
    checkedAt: ltp == null ? null : now,
    watchFrom: now,
    targetHitAt: null,
    stopHitAt: null,
    closedAt: null,
    exitPrice: null,
    pnl: null,
    notes: fields.notes,
    initialStop: fields.stopLoss,
    atr: fields.atr,
    bestPrice: null,
    trailStage: 0
  };
  const saved = fsSet_(tradePath_(ctx.uid, id), trade);
  const monitor = ensureTradeMonitorTrigger_();

  // If the price is already through a level, alert now rather than in a minute.
  if (ltp != null && saved) {
    const q = {};
    q[fields.symbol] = quote;
    checkTrades_([tradeFromDoc_(saved)], { quotes: q, profiles: profileMap_(ctx) });
  }

  const fresh = findUserTrade_(ctx.uid, id);
  return { ok: true, trade: fresh ? myTradeForClient_(fresh) : null, warning: warning, monitorInstalled: monitor };
}

function api_updateTrade_(ctx, body) {
  const t = findUserTrade_(ctx.uid, body.id);
  if (!t) return { ok: false, error: 'That trade no longer exists.' };
  if (t.status !== 'OPEN') return { ok: false, error: 'Closed trades cannot be edited.' };
  const fields = validateTradeFields_(body, t);
  if (!fields.ok) return fields;

  const levelsChanged = fields.target !== t.target || fields.stopLoss !== t.stopLoss ||
    fields.side !== t.side || fields.entry !== t.entry;
  const changes = {
    name: fields.name || t.name, type: fields.type, side: fields.side, entry: fields.entry,
    qty: fields.qty, target: fields.target, stopLoss: fields.stopLoss, notes: fields.notes
  };
  if (levelsChanged) {
    // New levels: re-arm both alerts and only watch prices from now on.
    changes.watchFrom = new Date();
    changes.targetHitAt = null;
    changes.stopHitAt = null;
  }
  if (fields.side !== t.side || fields.entry !== t.entry) {
    // A different position: restart the trailing ladder from its new stop.
    changes.initialStop = fields.stopLoss;
    changes.bestPrice = null;
    changes.trailStage = 0;
  } else if (fields.stopLoss !== t.stopLoss && !t.trailStage) {
    // Corrected before any trailing advice: the new stop defines 1R.
    changes.initialStop = fields.stopLoss;
  } else if (t.initialStop == null && t.stopLoss != null) {
    changes.initialStop = t.stopLoss;   // trades saved before trailing existed
  }
  if (fields.atr != null) changes.atr = fields.atr;
  fsSet_(t.path, changes, { merge: true });
  return { ok: true, trade: myTradeForClient_(findUserTrade_(ctx.uid, t.id)) };
}

function api_closeTrade_(ctx, body) {
  const t = findUserTrade_(ctx.uid, body.id);
  if (!t) return { ok: false, error: 'That trade no longer exists.' };
  if (t.status !== 'OPEN') return { ok: false, error: 'This trade is already closed.' };
  const exit = body.exitPrice === '' || body.exitPrice == null ? t.ltp : Number(body.exitPrice);
  if (exit == null || !isFinite(exit) || exit <= 0) return { ok: false, error: 'Enter the price you exited at.' };
  const pnl = tradePnl_(t, exit);
  fsSet_(t.path, {
    status: 'CLOSED', closedAt: new Date(), exitPrice: roundPrice(exit),
    pnl: pnl == null ? null : roundPrice(pnl)
  }, { merge: true });
  return { ok: true, trade: myTradeForClient_(findUserTrade_(ctx.uid, t.id)) };
}

function api_deleteTrade_(ctx, body) {
  const t = findUserTrade_(ctx.uid, body.id);
  if (!t) return { ok: false, error: 'That trade no longer exists.' };
  fsDelete_(t.path);
  return { ok: true, id: t.id };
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
  // Swing trades may have no target: the swing rule exits on a close below the 3-month low.
  if (target == null && type !== 'SWING') return { ok: false, error: 'Enter a target price for the alert.' };
  if (rawStop !== '' && rawStop != null && stopLoss == null) {
    return { ok: false, error: 'Stop loss must be a positive price, or leave it blank.' };
  }
  // A trailed stop may pass the entry to lock in profit, but must stay on the
  // right side of the current price (or it would trigger at once) and the target.
  const ltp = existing && existing.ltp != null && existing.side === side ? existing.ltp : null;
  if (side === 'BUY') {
    if (target != null && target <= entry) return { ok: false, error: 'For a buy, the target must be above the entry price.' };
    if (stopLoss != null && stopLoss >= entry) {
      if (ltp == null) return { ok: false, error: 'For a buy, the stop loss must be below the entry price.' };
      if (stopLoss >= ltp || (target != null && stopLoss >= target)) {
        return { ok: false, error: 'A trailed stop must stay below the current price (' + rupees_(ltp) + ') and the target.' };
      }
    }
  } else {
    if (target != null && target >= entry) return { ok: false, error: 'For a short sell, the target must be below the entry price.' };
    if (stopLoss != null && stopLoss <= entry) {
      if (ltp == null) return { ok: false, error: 'For a short sell, the stop loss must be above the entry price.' };
      if (stopLoss <= ltp || (target != null && stopLoss <= target)) {
        return { ok: false, error: 'A trailed stop must stay above the current price (' + rupees_(ltp) + ') and the target.' };
      }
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
    notes: String(pick('notes', existing ? existing.notes : '') || '').trim().slice(0, 300),
    // ATR from the signal the trade came from (optional): sets the 2R trailing distance.
    atr: (function () {
      const a = positiveNumber_(body.atr);
      return a != null && a < entry ? Math.round(a * 100) / 100 : (existing ? existing.atr : null);
    })()
  };
}

function userStockName_(uid, symbol) {
  try {
    const doc = fsGet_(stockPath_(uid, symbol));
    return doc && doc.data.name ? doc.data.name : '';
  } catch (e) {
    return '';
  }
}

function profileMap_(ctx) {
  const map = {};
  map[ctx.uid] = ctx.profile;
  return map;
}

// =====================================================================
// Monitor
// =====================================================================

/** Time-driven entry point. Only works in market hours. */
function myTradesScheduled() {
  rememberOwnerEmail_();
  const status = marketStatus();
  if (status.state !== 'OPEN' && status.state !== 'LATE') return;
  // IPO allotment / listing-day reminders: once a day, never blocks trade alerts.
  try { checkIpoReminders_(); } catch (e) { logLine('WARN', 'IPO reminders failed: ' + e); }
  checkAllTrades_();
  // The app's live track record (SignalLog.gs): scores finished calls, at most twice a day.
  try { updateSignalLog_(); } catch (e) { logLine('WARN', 'Signal record update failed: ' + e); }
}

/** Every user's open trades; the admin's on their own feed, everyone else's on the public feed. */
function checkAllTrades_() {
  const open = fsQueryGroup_('trades', 'status', 'EQUAL', 'OPEN').map(tradeFromDoc_)
    .filter(function (t) { return t.uid && t.symbol; });
  const result = { ok: true, open: open.length, priced: 0, alerts: 0, undelivered: 0 };
  if (!open.length) {
    PropertiesService.getScriptProperties().setProperty('MYTRADES_LAST_CHECK', new Date().toISOString());
    return result;
  }

  const profiles = {};
  open.forEach(function (t) {
    if (!(t.uid in profiles)) profiles[t.uid] = loadProfile_(t.uid);
  });
  const isAdminTrade = function (t) { return !!(profiles[t.uid] && profiles[t.uid].isAdmin); };
  const exitsDue = swingExitsDue_();
  [[open.filter(isAdminTrade), { isAdmin: true }],
   [open.filter(function (t) { return !isAdminTrade(t); }), { isAdmin: false }]].forEach(function (group) {
    if (!group[0].length) return;
    try {
      const r = withFeed_(group[1], function () {
        // Swing exits first: checkTrades_ then reads each trade's fresh update time.
        if (exitsDue) {
          try { result.exitAlerts = (result.exitAlerts || 0) + checkSwingExits_(group[0], profiles); }
          catch (e) { logLine('WARN', 'Swing exit check failed: ' + e); }
        }
        return checkTrades_(group[0], { profiles: profiles });
      });
      result.priced += r.priced || 0;
      result.alerts += r.alerts || 0;
      result.undelivered += r.undelivered || 0;
    } catch (e) {
      logLine('ERROR', 'Trade monitor failed for a group: ' + e);
    }
  });
  return result;
}

/** Once a day, on the first trade check after 15:20 (the close decides the swing rule). */
function swingExitsDue_() {
  if (nowMinutesIST() < SIGNAL_EVAL_AFTER_MIN_) return false;
  const props = PropertiesService.getScriptProperties();
  const today = istYmd_(new Date());
  if (props.getProperty('SWING_EXIT_DAY') === today) return false;
  props.setProperty('SWING_EXIT_DAY', today);
  return true;
}

function loadProfile_(uid) {
  const doc = fsGet_('users/' + uid);
  if (!doc) return null;
  const profile = doc.data;
  profile.uid = uid;
  return profile;
}

/**
 * Marks open trades to market and alerts the first time a trade reaches its
 * target or stop loss. The caller picks the feed (withFeed_).
 *
 * options.quotes   reuse quotes already fetched by the caller
 * options.profiles uid -> profile, for alert delivery
 */
function checkTrades_(open, options) {
  options = options || {};
  if (!open.length) return { ok: true, open: 0, priced: 0, alerts: 0 };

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
  open.forEach(function (t) {
    const q = quotes[t.symbol];
    if (!q || q.ltp == null) return;
    const ltp = roundPrice(q.ltp);
    const range = priceRangeSince_(q, t.watchFrom || t.addedAt, ltp);
    const isShort = t.side === 'SELL';
    const targetHit = t.target != null && (isShort ? range.low <= t.target : range.high >= t.target);
    const stopHit = t.stopLoss != null && (isShort ? range.high >= t.stopLoss : range.low <= t.stopLoss);
    const newTarget = targetHit && !t.targetHitAt;
    const newStop = stopHit && !t.stopHitAt;

    const changes = { ltp: ltp, checkedAt: now, watchFrom: t.watchFrom || t.addedAt || now };
    if (newTarget) changes.targetHitAt = now;
    if (newStop) changes.stopHitAt = now;
    // Trailing-stop ladder: one alert each time the trade reaches 1R and 2R.
    const best = bestPriceOf_(t, ltp);
    if (best != null) changes.bestPrice = roundPrice(best);
    const trail = stopHit || t.stopHitAt ? null : trailStop_(t, best);
    const newTrail = !!(trail && trail.stage > (t.trailStage || 0));
    if (newTrail) changes.trailStage = trail.stage;
    // Only if the trade is unchanged since it was read (not edited or deleted meanwhile).
    const saved = fsSet_(t.path, changes, { merge: true, updateTime: t.updateTime });
    if (!saved) return;
    priced++;
    if (newTarget) alerts.push({ kind: 'TARGET', trade: t, ltp: ltp });
    if (newStop) alerts.push({ kind: 'STOP', trade: t, ltp: ltp });
    if (newTrail && trail.tighter && !newTarget) alerts.push({ kind: 'TRAIL', trade: t, ltp: ltp, trail: trail });
  });

  PropertiesService.getScriptProperties().setProperty('MYTRADES_LAST_CHECK', now.toISOString());

  let undelivered = 0;
  const cache = CacheService.getScriptCache();
  const profiles = options.profiles || {};
  alerts.forEach(function (a) {
    const message = tradeAlertMessage_(a);
    const profile = profiles[a.trade.uid] || loadProfile_(a.trade.uid);
    const delivery = notifyUser_(profile, message);
    if (delivery.delivered || !delivery.attempted) return;
    // Every channel failed (network, quota): re-arm so the next run retries, a few times.
    const retryKey = 'alert_retry_' + message.tag;
    const retries = Number(cache.get(retryKey) || 0);
    if (retries >= 5) return;
    cache.put(retryKey, String(retries + 1), 3600);
    const reset = {};
    if (a.kind === 'TRAIL') reset.trailStage = a.trade.trailStage || 0;
    else reset[a.kind === 'TARGET' ? 'targetHitAt' : 'stopHitAt'] = null;
    try { fsSet_(a.trade.path, reset, { merge: true }); } catch (e) { /* next run */ }
    undelivered++;
  });
  if (undelivered) logLine('ERROR', undelivered + ' trade alert(s) not delivered on any channel; will retry');

  return { ok: true, open: open.length, priced: priced, alerts: alerts.length, undelivered: undelivered, checkedAt: istLabel_(now) };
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
  if (alert.kind === 'TRAIL') {
    const tr = alert.trail;
    const how = tr.stage >= 2 ? '1.5 x ATR under the best price' : 'breakeven (your entry)';
    return {
      title: '📈 Trail your stop: ' + t.symbol,
      body: t.symbol + ' is up ' + tr.rGained.toFixed(1) + 'R · LTP ' + rupees_(alert.ltp) + '\n' +
        'Move the stop loss from ' + rupees_(t.stopLoss) + ' to ' + rupees_(tr.stop) + ' (' + how + ')' +
        ' and update it in NexTrade so alerts follow it.',
      tag: 'trade-' + t.id + '-TRAIL' + tr.stage,
      kind: 'TRAIL',
      symbol: t.symbol
    };
  }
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
