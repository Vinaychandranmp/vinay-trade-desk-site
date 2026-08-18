/**
 * PaperTrade.gs — forward testing with no money at risk.
 *
 * Backtesting tells you whether the idea worked on old data. Paper
 * trading tells you whether it works on data the model has never seen,
 * with real-world timing. Do both before going live.
 *
 * PaperTrades sheet columns:
 *   A Id | B OpenedAt | C Symbol | D Direction | E Entry | F StopLoss
 *   G Target | H Qty | I Score | J Status | K ClosedAt | L ExitPrice
 *   M ExitReason | N PnL | O PnLPct | P Notes
 */

var PT_COL = {
  ID: 1, OPENED: 2, SYMBOL: 3, DIR: 4, ENTRY: 5, SL: 6, TARGET: 7,
  QTY: 8, SCORE: 9, STATUS: 10, CLOSED: 11, EXIT: 12, REASON: 13,
  PNL: 14, PNL_PCT: 15, NOTES: 16
};

/** Opens a paper position from a signal object (or from the dashboard). */
function openPaperTrade(signal) {
  const sheet = ss_().getSheetByName(CONFIG.SHEETS.PAPER_TRADES);
  if (!sheet) return { ok: false, error: 'PaperTrades sheet missing' };

  if (signal.signal === 'AVOID' || signal.signal === 'WAIT') {
    return { ok: false, error: 'Cannot open a trade on a ' +
                               signal.signal + ' signal' };
  }
  if (hasOpenPosition_(sheet, signal.symbol)) {
    return { ok: false, error: 'Already holding ' + signal.symbol };
  }

  const id = 'PT' + Utilities.formatDate(new Date(), 'Asia/Kolkata',
                                         'yyyyMMddHHmmss') +
             '-' + signal.symbol;

  sheet.appendRow([
    id, new Date(), signal.symbol, signal.direction,
    signal.entry, signal.stopLoss, signal.target, signal.qty || 0,
    signal.score, 'OPEN', '', '', '', '', '',
    (signal.reasons || []).join('; ')
  ]);

  logLine('INFO', 'Paper trade opened: ' + id);
  return { ok: true, id: id };
}

/**
 * Marks open positions to market and closes any that hit their target,
 * stop or the square-off time. Run this on a 5-minute trigger.
 */
function updatePaperTrades() {
  const sheet = ss_().getSheetByName(CONFIG.SHEETS.PAPER_TRADES);
  if (!sheet || sheet.getLastRow() < 2) return { ok: true, updated: 0 };

  const lastRow = sheet.getLastRow();
  const data = sheet.getRange(2, 1, lastRow - 1, PT_COL.NOTES).getValues();

  const openRows = [];
  data.forEach(function (r, i) {
    if (String(r[PT_COL.STATUS - 1]).toUpperCase() === 'OPEN') {
      openRows.push({ rowIndex: i + 2, data: r });
    }
  });
  if (!openRows.length) return { ok: true, updated: 0, open: 0 };

  const symbols = openRows.map(function (o) {
    return String(o.data[PT_COL.SYMBOL - 1]).trim().toUpperCase();
  }).filter(function (v, i, a) { return a.indexOf(v) === i; });

  const quotes = fetchIntradayBatch(symbols);
  const mins = nowMinutesIST();
  const squareOff = mins >= CONFIG.MARKET.SQUARE_OFF;
  let closed = 0;

  openRows.forEach(function (o) {
    const sym = String(o.data[PT_COL.SYMBOL - 1]).trim().toUpperCase();
    const q = quotes[sym];
    if (!q || !q.ok) return;

    const bull = String(o.data[PT_COL.DIR - 1]) === 'LONG';
    const entry = Number(o.data[PT_COL.ENTRY - 1]);
    const sl = Number(o.data[PT_COL.SL - 1]);
    const tg = Number(o.data[PT_COL.TARGET - 1]);
    const qty = Number(o.data[PT_COL.QTY - 1]) || 0;
    const ltp = q.ltp;

    // Use the bar extremes since the trade was opened, not just the LTP —
    // a stop that was breached and recovered is still a stop hit.
    const openedAt = new Date(o.data[PT_COL.OPENED - 1]);
    const since = q.bars.filter(function (b) { return b.t >= openedAt; });
    const hi = since.length ? Math.max.apply(null, highs(since)) : ltp;
    const lo = since.length ? Math.min.apply(null, lows(since)) : ltp;

    let exitPrice = null, reason = null;
    if (bull) {
      if (lo <= sl)      { exitPrice = sl; reason = 'STOP_LOSS'; }
      else if (hi >= tg) { exitPrice = tg; reason = 'TARGET'; }
    } else {
      if (hi >= sl)      { exitPrice = sl; reason = 'STOP_LOSS'; }
      else if (lo <= tg) { exitPrice = tg; reason = 'TARGET'; }
    }
    if (!exitPrice && squareOff) { exitPrice = ltp; reason = 'SQUARE_OFF'; }

    if (exitPrice) {
      const pnlPct = bull ? (exitPrice - entry) / entry * 100
                          : (entry - exitPrice) / entry * 100;
      const pnl = bull ? (exitPrice - entry) * qty
                       : (entry - exitPrice) * qty;

      sheet.getRange(o.rowIndex, PT_COL.STATUS, 1, 6).setValues([[
        'CLOSED', new Date(), roundPrice(exitPrice), reason,
        roundPrice(pnl), round2_(pnlPct)
      ]]);
      closed++;
      logLine('INFO', 'Paper trade closed: ' + sym + ' ' + reason +
                      ' ' + round2_(pnlPct) + '%');
    } else {
      // Mark to market in the notes column so the sheet stays useful live.
      const unrealised = bull ? (ltp - entry) / entry * 100
                              : (entry - ltp) / entry * 100;
      sheet.getRange(o.rowIndex, PT_COL.NOTES).setValue(
        'LTP ' + roundPrice(ltp) + ' | MTM ' + round2_(unrealised) + '%');
    }
  });

  return { ok: true, open: openRows.length - closed, closed: closed };
}

function hasOpenPosition_(sheet, symbol) {
  if (sheet.getLastRow() < 2) return false;
  const rows = sheet.getRange(2, PT_COL.SYMBOL, sheet.getLastRow() - 1,
                              PT_COL.STATUS - PT_COL.SYMBOL + 1).getValues();
  return rows.some(function (r) {
    return String(r[0]).trim().toUpperCase() === symbol &&
           String(r[PT_COL.STATUS - PT_COL.SYMBOL]).toUpperCase() === 'OPEN';
  });
}

/** Aggregate performance of the paper book — the forward-test scorecard. */
function getPaperPerformance() {
  const sheet = ss_().getSheetByName(CONFIG.SHEETS.PAPER_TRADES);
  if (!sheet || sheet.getLastRow() < 2) {
    return { total: 0, open: 0, closed: 0, winRatePct: 0,
             profitFactor: 0, totalPnl: 0, trades: [] };
  }

  const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, PT_COL.NOTES)
                    .getValues();
  const closed = [], open = [];

  rows.forEach(function (r) {
    const rec = {
      id: r[PT_COL.ID - 1],
      openedAt: r[PT_COL.OPENED - 1],
      symbol: r[PT_COL.SYMBOL - 1],
      direction: r[PT_COL.DIR - 1],
      entry: r[PT_COL.ENTRY - 1],
      stopLoss: r[PT_COL.SL - 1],
      target: r[PT_COL.TARGET - 1],
      qty: r[PT_COL.QTY - 1],
      score: r[PT_COL.SCORE - 1],
      status: String(r[PT_COL.STATUS - 1]).toUpperCase(),
      exit: r[PT_COL.EXIT - 1],
      reason: r[PT_COL.REASON - 1],
      pnl: Number(r[PT_COL.PNL - 1]) || 0,
      pnlPct: Number(r[PT_COL.PNL_PCT - 1]) || 0,
      notes: r[PT_COL.NOTES - 1]
    };
    if (rec.status === 'CLOSED') closed.push(rec); else open.push(rec);
  });

  const wins = closed.filter(function (t) { return t.pnlPct > 0; });
  const losses = closed.filter(function (t) { return t.pnlPct <= 0; });
  const gp = wins.reduce(function (a, t) { return a + t.pnlPct; }, 0);
  const gl = Math.abs(losses.reduce(function (a, t) {
    return a + t.pnlPct; }, 0));

  return {
    total: rows.length,
    open: open.length,
    closed: closed.length,
    wins: wins.length,
    losses: losses.length,
    winRatePct: closed.length ? round2_(wins.length / closed.length * 100) : 0,
    profitFactor: gl > 0 ? round2_(gp / gl) : (gp > 0 ? 99 : 0),
    avgWinPct: wins.length ? round2_(gp / wins.length) : 0,
    avgLossPct: losses.length ? round2_(-gl / losses.length) : 0,
    totalPnl: round2_(closed.reduce(function (a, t) { return a + t.pnl; }, 0)),
    totalPnlPct: round2_(closed.reduce(function (a, t) {
      return a + t.pnlPct; }, 0)),
    openPositions: open,
    recent: closed.slice(-25).reverse()
  };
}

/**
 * Auto-books every signal at or above the alert threshold. Enable via
 * the Settings sheet (AUTO_PAPER_TRADE = TRUE) once you trust the
 * scanner enough to want an unbiased, hands-off forward test.
 */
function autoPaperTrade(scanResult) {
  if (!setting('AUTO_PAPER_TRADE', false)) return { ok: true, opened: 0 };

  const minScore = Number(setting('AUTO_PAPER_MIN_SCORE', 75));
  const maxOpen = Number(setting('MAX_OPEN_POSITIONS', 5));
  const perf = getPaperPerformance();
  let slots = Math.max(0, maxOpen - perf.open);
  let opened = 0;

  scanResult.results.forEach(function (r) {
    if (slots <= 0) return;
    if (r.score < minScore) return;
    if (r.signal === 'WAIT' || r.signal === 'AVOID') return;
    if (r.warnings && r.warnings.length >= 2) return;

    const res = openPaperTrade(r);
    if (res.ok) { opened++; slots--; }
  });

  return { ok: true, opened: opened };
}
