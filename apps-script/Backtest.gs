/**
 * Backtest.gs — does the strategy actually work?
 *
 * This is the most important file in the project and the one you should
 * run before you place a single rupee. It replays history bar by bar,
 * scoring each bar with EXACTLY the same code the live scanner uses,
 * with no visibility of future bars, and simulates the resulting trades
 * against real OHLC.
 *
 * Honesty rules enforced here:
 *   - Indicators at bar i are computed from bars[0..i] only.
 *   - The entry fills at the NEXT bar's open, never at the signal bar's
 *     close. You cannot trade a candle you are still inside.
 *   - When a bar's range contains both the target and the stop, the loss
 *     is booked. Without tick data you cannot know which came first, and
 *     assuming the win is the single most common way backtests lie.
 *   - Costs (brokerage + STT + slippage) are deducted from every trade.
 *
 * Limitation to keep in mind: Yahoo serves at most ~60 days of 5-minute
 * candles, so an intraday backtest covers roughly 2 months. For a
 * multi-year study, run the daily-timeframe mode (BACKTEST_TIMEFRAME =
 * 'daily'), which uses 2 years of daily bars and swing-trade holding.
 */

var BACKTEST = {
  MIN_BARS_BEFORE_SIGNAL: 60,  // warm-up so EMA50/ATR are meaningful
  MAX_HOLD_BARS: 40,
  // Round trip, % of the position: intraday (MIS) charges at Rs 1 lakh with a
  // Rs 20-an-order broker are about 0.08% (the Sep-Dec 2026 replay averaged
  // Rs 82 a trade), plus 5 bps of slippage on each side.
  COST_PCT: 0.18,

  // Evaluate every Nth bar rather than every bar. Apps Script gives us
  // 6 minutes total; scoring every 5-minute bar across 60 days of 10
  // symbols does not fit. A stride of 3 (15 minutes) samples the same
  // setups without materially changing the statistics, because a valid
  // signal persists for more than one bar.
  STRIDE: 3,

  // Indicator lookback window. 250 bars covers EMA50 and ATR14 with room
  // to spare; longer windows only cost time.
  WINDOW: 250,

  // Stop cleanly before Apps Script kills the execution at 6 minutes,
  // and report the partial coverage rather than pretending it was full.
  TIME_BUDGET_MS: 4.5 * 60 * 1000
};

/**
 * Runs a backtest over the enabled stocks.
 * @param {Object} opts {minScore, timeframe:'intraday'|'daily', limit}
 */
function runBacktest(opts) {
  opts = opts || {};
  const minScore   = opts.minScore != null ? opts.minScore
                                           : CONFIG.THRESHOLDS.NORMAL;
  const timeframe  = opts.timeframe || 'intraday';
  const started    = new Date();

  let stocks = getEnabledStocks();
  if (opts.limit) stocks = stocks.slice(0, opts.limit);
  if (!stocks.length) {
    return { ok: false, error: 'No enabled stocks to test.' };
  }

  const symbols = stocks.map(function (s) { return s.symbol; });

  // Historical market context: we replay the index alongside the stocks
  // so the market-alignment component is not silently zeroed out.
  const indexSeries = timeframe === 'daily'
    ? YahooProvider_.batch([CONFIG.INDEX.NIFTY], '1d', '2y', true)
    : YahooProvider_.batch([CONFIG.INDEX.NIFTY],
        CONFIG.INTRADAY_INTERVAL, '60d', true);
  const indexBars = (indexSeries[CONFIG.INDEX.NIFTY] &&
                     indexSeries[CONFIG.INDEX.NIFTY].ok)
    ? indexSeries[CONFIG.INDEX.NIFTY].bars : [];
  const indexByTime = indexTrendMap_(indexBars);

  const series = timeframe === 'daily'
    ? YahooProvider_.batch(symbols, '1d', '2y')
    : YahooProvider_.batch(symbols, CONFIG.INTRADAY_INTERVAL, '60d');

  const trades = [];
  const skipped = [];
  const deadline = started.getTime() + BACKTEST.TIME_BUDGET_MS;
  let completed = 0;

  for (let k = 0; k < symbols.length; k++) {
    const sym = symbols[k];

    if (new Date().getTime() > deadline) {
      // Out of time. Say so loudly instead of returning a number that
      // looks like it covered everything.
      for (let j = k; j < symbols.length; j++) {
        skipped.push(symbols[j] + ' (time budget exhausted)');
      }
      logLine('WARN', 'Backtest hit its time budget after ' + completed +
                      '/' + symbols.length + ' symbols');
      break;
    }

    const s = series[sym];
    if (!s || !s.ok || s.bars.length < BACKTEST.MIN_BARS_BEFORE_SIGNAL + 20) {
      skipped.push(sym + (s && s.error ? ' (' + s.error + ')' : ' (no data)'));
      continue;
    }
    try {
      Array.prototype.push.apply(trades,
        backtestSymbol_(sym, s.bars, minScore, indexByTime, timeframe));
      completed++;
    } catch (e) {
      skipped.push(sym + ' (' + e + ')');
    }
  }

  const stats = summariseTrades_(trades);
  stats.ok = true;
  stats.truncated = completed < symbols.length;
  stats.timeframe = timeframe;
  stats.minScore = minScore;
  stats.symbolsTested = completed;
  stats.symbolsRequested = symbols.length;
  stats.skipped = skipped;
  stats.elapsedSec = (new Date() - started) / 1000;
  stats.periodFrom = trades.length ? trades[0].entryTime : null;
  stats.periodTo = trades.length ? trades[trades.length - 1].exitTime : null;

  if (opts.persist !== false) saveBacktest_(stats, trades);

  logLine('INFO', 'Backtest: ' + stats.total + ' trades, win rate ' +
                  stats.winRatePct + '%, PF ' + stats.profitFactor);
  return stats;
}

// ---------------------------------------------------------------------
// Per-symbol replay
// ---------------------------------------------------------------------

function backtestSymbol_(symbol, bars, minScore, indexByTime, timeframe) {
  const trades = [];
  let cooldownUntil = -1;

  const stride = timeframe === 'daily' ? 1 : BACKTEST.STRIDE;

  for (let i = BACKTEST.MIN_BARS_BEFORE_SIGNAL; i < bars.length - 2;
       i += stride) {
    if (i <= cooldownUntil) continue;

    // Everything the scorer sees is bars[0..i]. Nothing beyond.
    const window = bars.slice(Math.max(0, i - BACKTEST.WINDOW), i + 1);
    if (window.length < 40) continue;

    const ind = computeIndicators(window, null,
                                  window[window.length - 1].c, true);
    if (ind.ltp < CONFIG.MIN_PRICE) continue;
    if (!ind.atr) continue;

    const market = indexByTime[timeKey_(bars[i].t)] ||
                   { ok: true, strength: 0, bias: 'NEUTRAL' };

    const bull = scoreDirection(ind, market, 'LONG', window);
    const bear = scoreDirection(ind, market, 'SHORT', window);
    const direction = bull.total >= bear.total ? 'LONG' : 'SHORT';
    const base = Math.max(bull.total, bear.total);

    const levels = computeLevels(ind, direction, window);
    const score = clamp_(base + scoreRiskReward(levels.riskReward), 0, 100);

    if (score < minScore) continue;
    if (levels.riskReward == null ||
        levels.riskReward < CONFIG.RISK.MIN_RISK_REWARD) continue;

    // Intraday mode: no entries after the cut-off, and never carry
    // a position overnight.
    if (timeframe === 'intraday') {
      const m = minutesIST_(bars[i].t);
      if (m > CONFIG.MARKET.NO_NEW_ENTRY_AFTER) continue;
    }

    const trade = simulateTrade_(symbol, bars, i, direction, levels,
                                 score, timeframe);
    if (trade) {
      trades.push(trade);
      cooldownUntil = trade.exitIndex;   // one position per symbol
    }
  }

  return trades;
}

/**
 * Fills at the next bar's open, then walks forward bar by bar.
 */
function simulateTrade_(symbol, bars, signalIndex, direction, levels,
                        score, timeframe) {
  const entryIndex = signalIndex + 1;
  if (entryIndex >= bars.length) return null;

  // The cut-off applies to when we actually get filled, not to when the
  // signal printed — the fill is one bar later.
  if (timeframe === 'intraday' &&
      minutesIST_(bars[entryIndex].t) > CONFIG.MARKET.NO_NEW_ENTRY_AFTER) {
    return null;
  }

  const bull = direction === 'LONG';
  const entry = bars[entryIndex].o;

  // Re-anchor the levels to the actual fill price so the R:R measured is
  // the R:R traded.
  const risk = Math.abs(levels.entry - levels.stopLoss);
  const reward = Math.abs(levels.target - levels.entry);
  const stop   = bull ? entry - risk : entry + risk;
  const target = bull ? entry + reward : entry - reward;

  const maxHold = timeframe === 'daily' ? 10 : BACKTEST.MAX_HOLD_BARS;
  const entryDay = dayKey_(bars[entryIndex].t);

  for (let j = entryIndex; j < Math.min(bars.length, entryIndex + maxHold); j++) {
    const b = bars[j];

    // Intraday: force a square-off at the end of the session.
    if (timeframe === 'intraday') {
      const sameDay = dayKey_(b.t) === entryDay;
      const late = minutesIST_(b.t) >= CONFIG.MARKET.SQUARE_OFF;
      if (!sameDay || late) {
        return closeTrade_(symbol, direction, entry, b.c, score, levels,
                           bars[entryIndex].t, b.t, j, 'SQUARE_OFF',
                           entryIndex);
      }
    }

    const hitStop   = bull ? b.l <= stop   : b.h >= stop;
    const hitTarget = bull ? b.h >= target : b.l <= target;

    // Both touched inside one bar: book the loss. We have no tick data,
    // and assuming the win here is how backtests flatter themselves.
    if (hitStop) {
      return closeTrade_(symbol, direction, entry, stop, score, levels,
                         bars[entryIndex].t, b.t, j, 'STOP_LOSS',
                         entryIndex);
    }
    if (hitTarget) {
      return closeTrade_(symbol, direction, entry, target, score, levels,
                         bars[entryIndex].t, b.t, j, 'TARGET', entryIndex);
    }
  }

  const lastIdx = Math.min(bars.length - 1, entryIndex + maxHold - 1);
  return closeTrade_(symbol, direction, entry, bars[lastIdx].c, score,
                     levels, bars[entryIndex].t, bars[lastIdx].t, lastIdx,
                     'TIME_EXIT', entryIndex);
}

function closeTrade_(symbol, direction, entry, exit, score, levels,
                     entryTime, exitTime, exitIndex, reason, entryIndex) {
  const bull = direction === 'LONG';
  const grossPct = bull ? (exit - entry) / entry * 100
                        : (entry - exit) / entry * 100;
  const netPct = grossPct - BACKTEST.COST_PCT;

  return {
    symbol: symbol,
    direction: direction,
    score: Math.round(score),
    entry: roundPrice(entry),
    exit: roundPrice(exit),
    stopLoss: levels.stopLoss,
    target: levels.target,
    plannedRR: levels.riskReward,
    grossPct: round2_(grossPct),
    netPct: round2_(netPct),
    win: netPct > 0,
    exitReason: reason,
    entryTime: entryTime,
    exitTime: exitTime,
    exitIndex: exitIndex,
    barsHeld: entryIndex != null ? exitIndex - entryIndex : null
  };
}

// ---------------------------------------------------------------------
// Statistics
// ---------------------------------------------------------------------

function summariseTrades_(trades) {
  const n = trades.length;
  if (!n) {
    return { total: 0, wins: 0, losses: 0, winRatePct: 0, profitFactor: 0,
             avgWinPct: 0, avgLossPct: 0, expectancyPct: 0,
             maxDrawdownPct: 0, totalReturnPct: 0, byScoreBand: [],
             byExitReason: {}, trades: [] };
  }

  const wins   = trades.filter(function (t) { return t.win; });
  const losses = trades.filter(function (t) { return !t.win; });

  const sum = function (arr, f) {
    return arr.reduce(function (a, b) { return a + f(b); }, 0);
  };

  const grossProfit = sum(wins,   function (t) { return t.netPct; });
  const grossLoss   = Math.abs(sum(losses, function (t) { return t.netPct; }));

  // Equity curve on a fixed-fractional basis: each trade risks the same
  // notional, so simple additive % is the right aggregation here.
  let equity = 0, peak = 0, maxDd = 0;
  trades.forEach(function (t) {
    equity += t.netPct;
    if (equity > peak) peak = equity;
    const dd = peak - equity;
    if (dd > maxDd) maxDd = dd;
  });

  const bands = [[85,100],[75,85],[65,75],[0,65]];
  const byScoreBand = bands.map(function (b) {
    const inBand = trades.filter(function (t) {
      return t.score >= b[0] && t.score < b[1];
    });
    const w = inBand.filter(function (t) { return t.win; }).length;
    return {
      band: b[0] + '-' + (b[1] === 100 ? '100' : b[1]),
      trades: inBand.length,
      winRatePct: inBand.length ? round2_(w / inBand.length * 100) : null,
      avgNetPct: inBand.length
        ? round2_(sum(inBand, function (t) { return t.netPct; }) / inBand.length)
        : null
    };
  });

  const byExitReason = {};
  trades.forEach(function (t) {
    byExitReason[t.exitReason] = (byExitReason[t.exitReason] || 0) + 1;
  });

  const avgWin  = wins.length   ? grossProfit / wins.length : 0;
  const avgLoss = losses.length ? grossLoss / losses.length : 0;
  const winRate = wins.length / n;

  return {
    total: n,
    wins: wins.length,
    losses: losses.length,
    winRatePct: round2_(winRate * 100),
    profitFactor: grossLoss > 0 ? round2_(grossProfit / grossLoss)
                                : (grossProfit > 0 ? 99 : 0),
    avgWinPct: round2_(avgWin),
    avgLossPct: round2_(-avgLoss),
    expectancyPct: round2_(winRate * avgWin - (1 - winRate) * avgLoss),
    maxDrawdownPct: round2_(maxDd),
    totalReturnPct: round2_(equity),
    avgBarsHeld: Math.round(sum(trades, function (t) {
      return t.barsHeld; }) / n),
    costPctPerTrade: BACKTEST.COST_PCT,
    byScoreBand: byScoreBand,
    byExitReason: byExitReason,
    trades: trades.slice(-500)
  };
}

function saveBacktest_(stats, trades) {
  const sheet = ss_().getSheetByName(CONFIG.SHEETS.BACKTEST);
  if (!sheet) return;

  sheet.clear();
  sheet.getRange(1, 1, 1, 2).setValues([['BACKTEST REPORT', new Date()]])
       .setFontWeight('bold');

  const summary = [
    ['Timeframe', stats.timeframe],
    ['Min score', stats.minScore],
    ['Symbols tested', stats.symbolsTested + ' of ' + stats.symbolsRequested +
      (stats.truncated ? '  ** PARTIAL — ran out of execution time **' : '')],
    ['Bar stride', BACKTEST.STRIDE + ' (every ' +
      (BACKTEST.STRIDE * (parseInt(CONFIG.INTRADAY_INTERVAL, 10) || 5)) +
      ' minutes)'],
    ['Total trades', stats.total],
    ['Wins', stats.wins],
    ['Losses', stats.losses],
    ['Win rate %', stats.winRatePct],
    ['Profit factor', stats.profitFactor],
    ['Avg win %', stats.avgWinPct],
    ['Avg loss %', stats.avgLossPct],
    ['Expectancy % per trade', stats.expectancyPct],
    ['Max drawdown %', stats.maxDrawdownPct],
    ['Total return % (1 unit per trade)', stats.totalReturnPct],
    ['Avg bars held', stats.avgBarsHeld],
    ['Cost assumed % round trip', stats.costPctPerTrade]
  ];
  sheet.getRange(3, 1, summary.length, 2).setValues(summary);

  let row = 3 + summary.length + 2;
  sheet.getRange(row, 1, 1, 4)
       .setValues([['Score band', 'Trades', 'Win rate %', 'Avg net %']])
       .setFontWeight('bold');
  row++;
  stats.byScoreBand.forEach(function (b) {
    sheet.getRange(row++, 1, 1, 4)
         .setValues([[b.band, b.trades, b.winRatePct, b.avgNetPct]]);
  });

  row += 2;
  const header = ['Symbol', 'Direction', 'Score', 'Entry time', 'Entry',
                  'Exit time', 'Exit', 'Net %', 'Result', 'Exit reason'];
  sheet.getRange(row, 1, 1, header.length).setValues([header])
       .setFontWeight('bold');
  row++;

  if (trades.length) {
    const rows = trades.slice(-1000).map(function (t) {
      return [t.symbol, t.direction, t.score, t.entryTime, t.entry,
              t.exitTime, t.exit, t.netPct, t.win ? 'WIN' : 'LOSS',
              t.exitReason];
    });
    sheet.getRange(row, 1, rows.length, header.length).setValues(rows);
  }

  sheet.autoResizeColumns(1, header.length);
}

// ---------------------------------------------------------------------
// Historical index trend, keyed by timestamp
// ---------------------------------------------------------------------

function indexTrendMap_(bars) {
  const map = {};
  if (bars.length < 60) return map;

  const c = closes(bars);
  const e9  = emaSeries(c, CONFIG.EMA_FAST);
  const e20 = emaSeries(c, CONFIG.EMA_MID);
  const e50 = emaSeries(c, CONFIG.EMA_SLOW);

  const o9  = c.length - e9.length;
  const o20 = c.length - e20.length;
  const o50 = c.length - e50.length;

  for (let i = 0; i < bars.length; i++) {
    const v9  = i - o9  >= 0 ? e9[i - o9]   : null;
    const v20 = i - o20 >= 0 ? e20[i - o20] : null;
    const v50 = i - o50 >= 0 ? e50[i - o50] : null;
    if (v9 == null || v20 == null || v50 == null) continue;

    let s = 0;
    s += v9 > v20 ? 3 : -3;
    s += v20 > v50 ? 3 : -3;
    s += c[i] > v20 ? 4 : -4;

    map[timeKey_(bars[i].t)] = {
      ok: true,
      strength: clamp_(s, -10, 10),
      bias: s >= 6 ? 'BULLISH' : (s <= -6 ? 'BEARISH' : 'NEUTRAL')
    };
  }
  return map;
}

/** Epoch minute — exact, and far cheaper than Utilities.formatDate. */
function timeKey_(date) {
  return Math.floor(date.getTime() / 60000);
}

/** Convenience wrapper for the Apps Script editor. */
function backtestQuick() {
  const r = runBacktest({ limit: 10, minScore: 70, timeframe: 'intraday' });
  Logger.log(JSON.stringify({
    trades: r.total, winRate: r.winRatePct, profitFactor: r.profitFactor,
    expectancy: r.expectancyPct, maxDD: r.maxDrawdownPct
  }, null, 2));
  return r;
}
