/**
 * SignalLog.gs — the app's live track record.
 *
 * Every BUY or SELL call a NexTrade dashboard shows is written once to
 * Firestore and scored later from real candles, the way the backtests in
 * tools/backtest score them:
 *   Intraday    fill at the open of the next 5-minute bar after the call,
 *               then the call's own stop and target (the stop first if one
 *               bar touches both), else out at the 15:15 bar's open.
 *   Swing BUY   counts only if that day closed above the 20-day high; fill
 *               at the next open; out at the 2 x ATR stop, or at the open
 *               after a close below the 3-month low (CONFIG.SWING_RULE.EXIT_N).
 *   Swing SELL  counts only if that day closed below the 3-month low (or
 *               touched the rule's stop, for a stop call); scored
 *               by the move from the next open over the next 10 sessions.
 *   Option      (owner only, Options.gs) scored like an intraday buy, on
 *               the option's own 5-minute premiums from Upstox.
 * Slippage is 5 bps a side. R (profit / risk to the stop) is stored before
 * charges; the app takes off each user's own broker charges.
 *
 *   signalLog/{id}       one call. Ids: I_<yyyymmdd>_<SYMBOL>_<L|S> (the first
 *                        intraday call per stock, side and day),
 *                        S_<yyyymmdd>_<SYMBOL>_<B|X> (swing buy / sell) and
 *                        O_<yyyymmdd>_<CE|PE> (the first NIFTY option call of
 *                        each kind and day)
 *   signalStats/summary  the latest closed calls, read by the app
 *
 * Recording happens in the dashboard request (one Firestore call, only for
 * calls not seen before); scoring runs from the 1-minute trade monitor
 * (myTradesScheduled) at most twice a day: on its first run of the day and
 * on its first run after 15:20.
 */

var SIGNAL_LOG_ = 'signalLog';
var SIGNAL_STATS_ = 'signalStats/summary';
var SIGNAL_STATS_CACHE_ = 'sigstats_v1';
var SIGNAL_SLIPPAGE_BPS_ = 5;
var SIGNAL_EVAL_AFTER_MIN_ = 15 * 60 + 20;   // intraday calls are scored after this (square-off is 15:15)
var SIGNAL_SELL_SESSIONS_ = 10;
var SIGNAL_RECENT_MAX_ = 400;

// ---------------------------------------------------------------------
// Recording (dashboard request path)
// ---------------------------------------------------------------------

/**
 * Logs the actionable calls in freshly scanned results. Intraday calls only
 * while the market is live; swing calls are dated by their daily bar, so they
 * are logged whenever seen. Never throws.
 */
function recordSignals_(results, swingResults, live) {
  try {
    const now = new Date();
    const today = istYmd_(now);
    const docs = [];
    if (live) {
      (results || []).forEach(function (r) {
        const label = String(r.signal || '');
        if (label.indexOf('BUY') === -1 && label.indexOf('SELL') === -1) return;
        if (!(r.ltp > 0 && r.stopLoss > 0 && r.target > 0) || !r.symbol) return;
        const side = label.indexOf('SELL') !== -1 ? 'SHORT' : 'LONG';
        docs.push({
          id: 'I_' + today.replace(/-/g, '') + '_' + r.symbol + '_' + side.charAt(0),
          data: { kind: 'INTRADAY', symbol: r.symbol, label: label, side: side, date: today, at: now,
                  price: r.ltp, stop: r.stopLoss, target: r.target, score: r.score == null ? null : r.score,
                  status: 'OPEN' }
        });
      });
    }
    (swingResults || []).forEach(function (r) {
      if ((r.signal !== 'SWING BUY' && r.signal !== 'SWING SELL') || !r.sessionDate || !r.symbol) return;
      const buy = r.signal === 'SWING BUY';
      const ind = r.indicators || {};
      const byStop = !buy && r.stopHit > 0;               // the rule's stop, touched during the bar
      const level = buy ? ind.high20 : byStop ? r.stopHit : (ind.exitLow || r.exitBelow);
      if (!(level > 0) || !(ind.atr > 0)) return;
      docs.push({
        id: 'S_' + r.sessionDate.replace(/-/g, '') + '_' + r.symbol + '_' + (buy ? 'B' : 'X'),
        data: { kind: 'SWING', symbol: r.symbol, label: r.signal, side: 'LONG', date: r.sessionDate, at: now,
                price: r.ltp, level: level, trigger: byStop ? 'STOP' : 'CLOSE', atr: ind.atr, status: 'PENDING' }
      });
    });
    if (!docs.length) return 0;

    const cache = CacheService.getScriptCache();
    let seen = {};
    try { seen = cache.getAll(docs.map(function (d) { return 'siglog_' + d.id; })) || {}; } catch (e) { seen = {}; }
    const fresh = docs.filter(function (d) { return !seen['siglog_' + d.id]; });
    if (!fresh.length) return 0;
    // Existing calls are left alone: the first sighting is the one that counts.
    fsCreateMany_(fresh.map(function (d) { return { path: SIGNAL_LOG_ + '/' + d.id, data: d.data }; }));
    const put = {};
    fresh.forEach(function (d) { put['siglog_' + d.id] = '1'; });
    try { cache.putAll(put, 6 * 3600); } catch (e) { /* the precondition still dedupes */ }
    return fresh.length;
  } catch (e) {
    logLine('WARN', 'Signal log not written: ' + e);
    return 0;
  }
}

// ---------------------------------------------------------------------
// Scoring (trigger)
// ---------------------------------------------------------------------

/** Scores the calls whose outcome is known. At most twice a day; see the header. */
function updateSignalLog_() {
  const props = PropertiesService.getScriptProperties();
  const today = istYmd_(new Date());
  const late = nowMinutesIST() >= SIGNAL_EVAL_AFTER_MIN_;
  const phase = today + (late ? 'b' : 'a');
  if (props.getProperty('SIGLOG_PHASE') === phase) return { ok: true, skipped: true };
  // Marked before the work, so a failing run waits for the next phase instead of retrying every minute.
  props.setProperty('SIGLOG_PHASE', phase);
  const swingDue = props.getProperty('SIGLOG_SWING_DAY') !== today;
  if (swingDue) props.setProperty('SIGLOG_SWING_DAY', today);

  const open = fsQuery_(SIGNAL_LOG_, 'status', 'OPEN').concat(fsQuery_(SIGNAL_LOG_, 'status', 'PENDING'));
  const intraday = open.filter(function (d) { return d.data.kind === 'INTRADAY' && (d.data.date < today || late); });
  const options = open.filter(function (d) { return d.data.kind === 'OPTION' && (d.data.date < today || late); });
  const swing = swingDue ? open.filter(function (d) { return d.data.kind === 'SWING' && d.data.date < today; }) : [];
  const writes = [];
  const closed = [];
  const apply = function (doc, change) {
    if (!change) return;
    writes.push({ set: doc.path, data: Object.assign({ checkedAt: new Date() }, change), merge: true });
    if (change.status !== 'OPEN' && change.status !== 'PENDING') closed.push(Object.assign({}, doc.data, change));
  };

  if (intraday.length) {
    const bars = fetchIntradayBatch(uniqueSymbols_(intraday));
    intraday.forEach(function (d) { apply(d, scoreIntradayCall_(d.data, bars[d.data.symbol], today, late)); });
  }
  options.forEach(function (d) { apply(d, scoreIntradayCall_(d.data, optCallSeries_(d.data, today), today, late)); });
  if (swing.length) {
    const daily = fetchDailyBatch(uniqueSymbols_(swing));
    swing.forEach(function (d) { apply(d, scoreSwingCall_(d.data, daily[d.data.symbol], today)); });
  }
  if (writes.length) fsCommit_(writes);
  const stillOpen = open.length - closed.length;
  if (closed.length || swingDue) updateSignalStats_(closed, stillOpen);
  return { ok: true, open: stillOpen, closed: closed.length };
}

function uniqueSymbols_(docs) {
  const out = [];
  docs.forEach(function (d) { if (out.indexOf(d.data.symbol) === -1) out.push(d.data.symbol); });
  return out;
}

function withSlippage_(price, long, entering) {
  const s = SIGNAL_SLIPPAGE_BPS_ / 10000;
  return long === entering ? price * (1 + s) : price * (1 - s);
}

function barMinutesIST_(t) {
  const hm = Utilities.formatDate(new Date(t), 'Asia/Kolkata', 'HH:mm').split(':');
  return Number(hm[0]) * 60 + Number(hm[1]);
}

/** One intraday call against that day's 5-minute bars. Null = not decided yet. */
function scoreIntradayCall_(c, series, today, late) {
  const at = c.at instanceof Date ? c.at.getTime() : new Date(c.at).getTime();
  const bars = (series && series.ok && series.bars ? series.bars : []).filter(function (b) {
    return istYmd_(new Date(b.t)) === c.date && new Date(b.t).getTime() > at;
  });
  const dayOver = c.date < today || late;
  if (!bars.length) return dayOver ? { status: 'NO_DATA' } : null;

  const long = c.side !== 'SHORT';
  const stop = c.stop, target = c.target;
  const fillRef = bars[0].o;
  let exitRef = null, reason = '', exitT = null;
  if (long ? fillRef <= stop : fillRef >= stop) {
    exitRef = fillRef; reason = 'STOP'; exitT = bars[0].t;            // opened through the stop
  } else if (long ? fillRef >= target : fillRef <= target) {
    exitRef = fillRef; reason = 'TARGET'; exitT = bars[0].t;          // opened through the target
  } else {
    for (let i = 0; i < bars.length; i++) {
      const b = bars[i];
      if (barMinutesIST_(b.t) >= CONFIG.MARKET.SQUARE_OFF) {
        exitRef = b.o; reason = 'SQUARE_OFF'; exitT = b.t;
        break;
      }
      // An order filled at this bar's open cannot have gapped through its own levels.
      if (long ? b.l <= stop : b.h >= stop) {
        exitRef = i > 0 && (long ? b.o < stop : b.o > stop) ? b.o : stop; reason = 'STOP'; exitT = b.t;
        break;
      }
      if (long ? b.h >= target : b.l <= target) {
        exitRef = i > 0 && (long ? b.o > target : b.o < target) ? b.o : target; reason = 'TARGET'; exitT = b.t;
        break;
      }
    }
    if (exitRef == null) {
      if (!dayOver) return null;
      const lastBar = bars[bars.length - 1];
      exitRef = lastBar.c; reason = 'SQUARE_OFF'; exitT = lastBar.t;   // no 15:15 bar in the data
    }
  }
  const fill = withSlippage_(fillRef, long, true);
  const exit = withSlippage_(exitRef, long, false);
  const riskUnit = Math.abs(fill - stop) || Math.abs(c.price - stop);
  const pnl = long ? exit - fill : fill - exit;
  return {
    status: 'CLOSED', fill: roundPrice(fill), exit: roundPrice(exit), exitAt: new Date(exitT),
    exitReason: reason, riskUnit: round4_(riskUnit), r: riskUnit > 0 ? round2_(pnl / riskUnit) : null
  };
}

/** One swing call against completed daily bars (sessions before today). Null = no change. */
function scoreSwingCall_(c, series, today) {
  const R = CONFIG.SWING_RULE;
  const bars = (series && series.ok && series.bars ? series.bars : []).map(function (b) {
    return { d: istYmd_(new Date(b.t)), o: b.o, h: b.h, l: b.l, c: b.c };
  }).filter(function (b) { return b.d < today; });
  const k = bars.map(function (b) { return b.d; }).indexOf(c.date);
  if (k < 0) {
    if (c.status === 'OPEN' && bars.length) {             // older than the data window
      const lastBar = bars[bars.length - 1];
      const exit = withSlippage_(lastBar.c, true, false);
      return { status: 'CLOSED', exit: roundPrice(exit), exitDate: lastBar.d, exitReason: 'DATA_END',
               r: c.riskUnit > 0 ? round2_((exit - c.fill) / c.riskUnit) : null };
    }
    return ymdAdd_(c.date, 10) < today ? { status: 'NO_DATA' } : null;
  }

  const buy = c.label === 'SWING BUY';
  const confirmed = buy ? bars[k].c > c.level : c.trigger === 'STOP' ? bars[k].l <= c.level : bars[k].c < c.level;
  if (c.status === 'PENDING' && !confirmed) {
    return { status: 'UNCONFIRMED', dayClose: roundPrice(bars[k].c) };   // the close did not confirm it
  }
  const e = k + 1;
  if (e >= bars.length) return null;                       // the next session is not complete yet
  const fillRef = bars[e].o;

  if (!buy) {
    const end = e + SIGNAL_SELL_SESSIONS_ - 1;
    if (end >= bars.length) return c.status === 'PENDING' ? { status: 'OPEN', fill: roundPrice(fillRef) } : null;
    return { status: 'CLOSED', fill: roundPrice(fillRef), exit: roundPrice(bars[end].c), exitDate: bars[end].d,
             exitReason: 'TEN_SESSIONS', movePct: round2_((bars[end].c - fillRef) / fillRef * 100) };
  }

  const fill = withSlippage_(fillRef, true, true);
  const stop = fill - R.STOP_ATR * c.atr;
  const riskUnit = fill - stop;
  let exitRef = null, exitIdx = -1, reason = '';
  for (let i = e; i < bars.length; i++) {
    const b = bars[i];
    if (b.l <= stop) {
      exitRef = i > e && b.o < stop ? b.o : stop; exitIdx = i; reason = 'STOP';
      break;
    }
    if (i >= R.EXIT_N && i + 1 < bars.length) {
      let ll = Infinity;
      for (let j = i - R.EXIT_N; j < i; j++) ll = Math.min(ll, bars[j].l);
      if (b.c < ll) { exitRef = bars[i + 1].o; exitIdx = i + 1; reason = 'TRAIL'; break; }
    }
  }
  const base = { fill: roundPrice(fill), stop: roundPrice(stop), entryDate: bars[e].d, riskUnit: round4_(riskUnit) };
  if (exitRef == null) {
    const lastC = bars[bars.length - 1].c;
    return Object.assign(base, { status: 'OPEN', lastClose: roundPrice(lastC), openR: round2_((lastC - fill) / riskUnit) });
  }
  const exit = withSlippage_(exitRef, true, false);
  return Object.assign(base, { status: 'CLOSED', exit: roundPrice(exit), exitDate: bars[exitIdx].d, exitReason: reason,
                               sessions: exitIdx - e + 1, r: round2_((exit - fill) / riskUnit) });
}

// ---------------------------------------------------------------------
// Summary (what the app reads)
// ---------------------------------------------------------------------

/** Compact form of a finished call for the summary document. */
function compactCall_(c) {
  return {
    k: c.kind === 'SWING' ? 'S' : c.kind === 'OPTION' ? 'O' : 'I', s: c.symbol, l: c.label, sd: c.side, d: c.date,
    q: c.lotSize == null ? null : c.lotSize,
    st: c.status, f: c.fill == null ? null : c.fill, x: c.exit == null ? null : c.exit,
    ru: c.riskUnit == null ? null : c.riskUnit, r: c.r == null ? null : c.r,
    w: c.exitReason || '', mv: c.movePct == null ? null : c.movePct
  };
}

function updateSignalStats_(closedNow, openCount) {
  const doc = fsGet_(SIGNAL_STATS_);
  const cur = doc ? doc.data : {};
  const fresh = (closedNow || []).map(compactCall_);
  const recent = fresh.concat(cur.recent || []).sort(function (a, b) {
    return a.d < b.d ? 1 : a.d > b.d ? -1 : 0;
  }).slice(0, SIGNAL_RECENT_MAX_);
  const firstDate = fresh.reduce(function (m, c) { return !m || c.d < m ? c.d : m; }, '');
  fsSet_(SIGNAL_STATS_, {
    since: cur.since && (!firstDate || cur.since <= firstDate) ? cur.since : (firstDate || cur.since || istYmd_(new Date())),
    updatedAt: new Date(),
    open: openCount == null ? (cur.open || 0) : openCount,
    closedTotal: (cur.closedTotal || 0) + fresh.length,
    recent: recent
  });
  try { CacheService.getScriptCache().remove(SIGNAL_STATS_CACHE_); } catch (e) { /* expires on its own */ }
}

/** API: the live record for the Intraday, Swing and Options tabs. */
function api_signalRecord_(ctx) {
  const out = signalRecordAll_();
  // Option calls are the owner's alone (Options.gs): other accounts never see them.
  if (ctx && ctx.user && ctx.user.isAdmin) return out;
  return Object.assign({}, out, { recent: out.recent.filter(function (c) { return c.k !== 'O'; }) });
}

function signalRecordAll_() {
  const cache = CacheService.getScriptCache();
  try {
    const hit = cache.get(SIGNAL_STATS_CACHE_);
    if (hit) return JSON.parse(hit);
  } catch (e) { /* rebuild */ }
  const doc = fsGet_(SIGNAL_STATS_);
  const d = doc ? doc.data : {};
  const out = {
    ok: true,
    since: d.since || '',
    updatedAt: d.updatedAt ? istLabel_(d.updatedAt) : '',
    open: d.open || 0,
    closedTotal: d.closedTotal || 0,
    slippageBps: SIGNAL_SLIPPAGE_BPS_,
    recent: d.recent || []
  };
  try { cache.put(SIGNAL_STATS_CACHE_, JSON.stringify(out), 600); } catch (e) { /* optional */ }
  return out;
}

// ---------------------------------------------------------------------
// Swing exit alerts for marked trades
// ---------------------------------------------------------------------

/**
 * Near the close: every open swing buy whose price is under the rule's exit low
 * gets one push, "the swing rule sells here". Runs in the late phase only.
 */
function checkSwingExits_(openTrades, profiles) {
  const trades = (openTrades || []).filter(function (t) {
    return t.type === 'SWING' && t.side === 'BUY' && !t.exitSignalAt;
  });
  if (!trades.length) return 0;
  const daily = fetchDailyBatch(trades.map(function (t) { return t.symbol; })
    .filter(function (s, i, all) { return all.indexOf(s) === i; }));
  const today = istYmd_(new Date());
  let sent = 0;
  trades.forEach(function (t) {
    const series = daily[t.symbol];
    const bars = series && series.ok && series.bars ? series.bars : [];
    if (bars.length < CONFIG.SWING_RULE.EXIT_N + 1 || istYmd_(new Date(bars[bars.length - 1].t)) !== today) return;
    const exitLow = lowestBeforeLast_(lows(bars), CONFIG.SWING_RULE.EXIT_N);
    const ltp = bars[bars.length - 1].c;
    if (!(exitLow > 0) || !(ltp < exitLow)) return;
    const saved = fsSet_(t.path, { exitSignalAt: new Date() }, { merge: true, updateTime: t.updateTime });
    if (!saved) return;
    t.updateTime = saved.updateTime;   // the price check that follows writes against this version
    notifyUser_(profiles[t.uid] || loadProfile_(t.uid), {
      title: '🔻 Swing exit: ' + t.symbol,
      body: t.symbol + ' ' + rupees_(ltp) + ' is under its ' + (CONFIG.SWING_RULE.EXIT_NAME || 'exit low') + ' ' + rupees_(exitLow) + '.\n' +
        'The swing rule sells on this close (or at the next open). Your entry ' + rupees_(t.entry) + '.',
      tag: 'trade-' + t.id + '-EXIT',
      kind: 'EXIT',
      symbol: t.symbol
    });
    sent++;
  });
  return sent;
}
