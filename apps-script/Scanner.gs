/**
 * Scanner.gs — the signal engine.
 *
 * Scores every enabled stock on seven weighted components, separately
 * for the long and short case, and lets the stronger side win. The score
 * is a RANKING and a CONFIDENCE PROXY. It is not a probability of profit
 * until the backtester has validated it — see Backtest.gs.
 *
 *   Trend         20
 *   Momentum      20
 *   Volume        15
 *   Breakout      15
 *   Market/NIFTY  10
 *   Risk/Reward   10
 *   Price action  10
 *   -----------------
 *   TOTAL        100
 */

// =====================================================================
// Entry point
// =====================================================================

/**
 * Runs a scan and writes the results to the Signals sheet unless disabled.
 * @param {boolean} persist write to the sheet (default true)
 * @param {Object} options optional runtime controls, e.g. { limit: 30 }
 */
function runScan(persist, options) {
  options = options || {};
  const started = new Date();
  // options.stocks: an explicit [{symbol, name}] list (a NexTrade user's watchlist);
  // otherwise the admin's Stocks sheet.
  const allStocks = options.stocks || getEnabledStocks();
  const requestedTotal = allStocks.length;
  const limit = Number(options.limit);
  const stocks = isFinite(limit) && limit > 0
    ? allStocks.slice(0, Math.round(limit))
    : allStocks;

  if (!stocks.length) {
    return { ok: false, error: 'No enabled stocks to scan.',
             results: [] };
  }

  const symbols = stocks.map(function (s) { return s.symbol; });
  const nameOf = {};
  stocks.forEach(function (s) { nameOf[s.symbol] = s.name; });

  // 1. Market context first — a stock signal that fights the index is
  //    a materially worse signal, so this feeds into every score.
  const market = options.market || analyseMarket();

  // 2. Bulk-fetch candles.
  const intraday = fetchIntradayBatch(symbols);
  const daily    = fetchDailyBatch(symbols);

  // 3. Score intraday and swing setups.
  const results = [];
  const swingResults = [];
  const errors = [];
  const warnings = [];
  if (requestedTotal > symbols.length) {
    warnings.push('Dashboard scan limited to first ' + symbols.length +
      ' of ' + requestedTotal + ' enabled stocks. Use menu > Run scan now ' +
      'for the full universe.');
  }

  symbols.forEach(function (sym) {
    const intra = intraday[sym];
    const day   = daily[sym];

    if (day && day.ok) {
      try {
        const swing = analyseSwingSymbol(sym, nameOf[sym], day, market);
        if (swing) swingResults.push(swing);
      } catch (e) {
        errors.push(sym + ' swing: ' + e);
      }
    }

    if (!intra || !intra.ok) {
      errors.push(sym + ': ' + ((intra && intra.error) || 'no data'));
      return;
    }
    if (!intra.bars || intra.bars.length < CONFIG.MIN_INTRADAY_BARS) {
      errors.push(sym + ': insufficient intraday candles (' +
        ((intra.bars && intra.bars.length) || 0) + '/' +
        CONFIG.MIN_INTRADAY_BARS + ')');
      return;
    }
    try {
      const r = analyseSymbol(sym, nameOf[sym], intra, day, market);
      if (r) results.push(r);
    } catch (e) {
      errors.push(sym + ': ' + e);
    }
  });

  results.sort(function (a, b) { return b.score - a.score; });
  swingResults.sort(function (a, b) { return b.score - a.score; });

  if (persist !== false && results.length) {
    saveSignals(results);
  }

  const elapsed = (new Date() - started) / 1000;
  logLine('INFO', 'Scan: ' + results.length + '/' + symbols.length +
                  ' scored in ' + elapsed + 's; ' +
                  errors.length + ' errors');
  if (warnings.length) logLine('INFO', warnings.join(' | '));
  if (errors.length) logLine('WARN', errors.slice(0, 10).join(' | '));

  return {
    ok: true,
    scannedAt: new Date(),
    elapsedSec: elapsed,
    market: market,
    marketStatus: marketStatus(),
    provider: providerStatus_().active,
    providerStatus: providerStatus_(),
    counts: { requested: symbols.length, enabled: requestedTotal,
              limited: requestedTotal > symbols.length,
              scored: results.length,
              failed: errors.length, swingScored: swingResults.length },
    warnings: warnings,
    errors: errors.slice(0, 20),
    results: results,
    swingResults: swingResults
  };
}

// =====================================================================
// Market context
// =====================================================================

/** nifty: optional { intraday, daily } already fetched (the option call passes Upstox bars). */
function analyseMarket(nifty) {
  nifty = nifty || fetchIndex(CONFIG.INDEX.NIFTY);

  if (!nifty.intraday || !nifty.intraday.ok) {
    return { ok: false, bias: 'UNKNOWN', strength: 0,
             label: 'Index data unavailable' };
  }

  const bars = nifty.intraday.bars;
  const c = closes(bars);
  const e9  = ema(c, CONFIG.EMA_FAST);
  const e20 = ema(c, CONFIG.EMA_MID);
  const e50 = ema(c, CONFIG.EMA_SLOW);
  const vw  = vwap(bars);
  const ltp = nifty.intraday.ltp;
  const prev = previousSession(bars);

  let score = 0;
  if (e9 != null && e20 != null) score += e9 > e20 ? 2 : -2;
  if (e20 != null && e50 != null) score += e20 > e50 ? 2 : -2;
  if (vw != null) score += ltp > vw ? 2 : -2;
  if (prev) score += ltp > prev.close ? 2 : -2;

  if (nifty.daily && nifty.daily.ok) {
    const dc = closes(nifty.daily.bars);
    const d20 = ema(dc, 20), d50 = ema(dc, 50);
    if (d20 != null && d50 != null) score += d20 > d50 ? 2 : -2;
    var dailyTrend = d20 != null && d50 != null
      ? (d20 > d50 ? 'BULLISH' : 'BEARISH') : 'UNKNOWN';
    var dailyRsi = rsi(dc, 14);
  }

  const changePct = prev && prev.close
    ? (ltp - prev.close) / prev.close * 100 : 0;

  let bias = 'NEUTRAL';
  if (score >= 6) bias = 'BULLISH';
  else if (score >= 2) bias = 'MILDLY_BULLISH';
  else if (score <= -6) bias = 'BEARISH';
  else if (score <= -2) bias = 'MILDLY_BEARISH';

  return {
    ok: true,
    symbol: 'NIFTY 50',
    ltp: round2_(ltp),
    changePct: round2_(changePct),
    bias: bias,
    strength: score,          // -10 .. +10
    label: bias.replace('_', ' '),
    rsi: round2_(rsi(c)),
    dailyTrend: typeof dailyTrend !== 'undefined' ? dailyTrend : 'UNKNOWN',
    dailyRsi: typeof dailyRsi !== 'undefined' ? round2_(dailyRsi) : null,
    aboveVwap: vw != null ? ltp > vw : null
  };
}

// =====================================================================
// Per-symbol analysis
// =====================================================================

/**
 * Computes every indicator the scorer needs from a bar array.
 * Extracted so the backtester can call it on historical slices and get
 * exactly the readings the live scanner would have seen at that bar —
 * anything else is lookahead bias.
 *
 * @param {Array} bars intraday bars, oldest -> newest
 * @param {Object} day optional daily series for higher-timeframe context
 * @param {number} ltpOverride use the bar close instead of the live LTP
 * @param {boolean} light skip indicators the scorer does not read (ADX is
 *        display-only); the backtester sets this because it calls this
 *        function tens of thousands of times
 */
function computeIndicators(bars, day, ltpOverride, light) {
  const c = closes(bars);
  const ltp = ltpOverride != null ? ltpOverride : last(c);
  const curBar = bars[bars.length - 1];

  const ind = {
    ltp: ltp,
    ema9:   ema(c, CONFIG.EMA_FAST),
    ema20:  ema(c, CONFIG.EMA_MID),
    ema50:  ema(c, CONFIG.EMA_SLOW),
    rsi:    rsi(c, CONFIG.RSI_PERIOD),
    macd:   macd(c),
    atr:    atr(bars, CONFIG.ATR_PERIOD),
    vwap:   vwap(bars),
    relVol: relativeVolume(bars),
    avgVol: sma(volumes(bars), CONFIG.VOL_AVG_PERIOD) || 0,
    roc:    roc(c, 12),
    bb:     bollinger(c, 20, 2),
    adx:    light ? null : adx(bars, 14),
    prevSession: previousSession(bars),
    openRange:   openingRange(bars, 15),
    swingHigh:   swingHigh(bars, 40, 2),
    swingLow:    swingLow(bars, 40, 2),
    bodyRatio:   bodyRatio(curBar)
  };
  ind.pivots = pivots(ind.prevSession);

  // Daily-timeframe context — this is what stops the scanner from
  // buying a 5-minute bounce inside a collapsing daily downtrend.
  if (day && day.ok && day.bars.length > 50) {
    const dc = closes(day.bars);
    ind.daily = {
      close: last(dc),
      ema20: ema(dc, 20),
      ema50: ema(dc, 50),
      ema200: dc.length >= 200 ? ema(dc, 200) : null,
      rsi: rsi(dc, 14),
      atr: atr(day.bars, 14),
      high20: highest(highs(day.bars), 20),
      low20:  lowest(lows(day.bars), 20)
    };
  }

  return ind;
}

/**
 * opts.index: the bars are an index (NIFTY), which trades no volume of its
 * own. Its 15 volume points can never be earned, so the score is the other
 * six components rescaled from 85 to 100, and there is no thin-volume warning.
 */
function analyseSymbol(symbol, name, intra, day, market, opts) {
  const isIndex = !!(opts && opts.index);
  day = intradayDaily_(day);
  const bars = intra.bars;
  if (bars.length < CONFIG.MIN_INTRADAY_BARS) return null;

  const ltp = intra.ltp || last(closes(bars));
  if (ltp < CONFIG.MIN_PRICE) return null;

  const ind = computeIndicators(bars, day, ltp);
  const avgVol = ind.avgVol;

  const prevClose = intra.prevClose != null
    ? intra.prevClose
    : (ind.prevSession ? ind.prevSession.close : null);
  const changePct = prevClose ? (ltp - prevClose) / prevClose * 100 : null;

  // ----- score both directions --------------------------------------
  const bull = scoreDirection(ind, market, 'LONG', bars);
  const bear = scoreDirection(ind, market, 'SHORT', bars);

  const dominant = bull.total >= bear.total ? bull : bear;
  const direction = bull.total >= bear.total ? 'LONG' : 'SHORT';

  // ----- risk / levels ----------------------------------------------
  const levels = computeLevels(ind, direction, bars);

  // Fold the achieved risk/reward back into the score. A great-looking
  // setup with a 0.8 R:R is not a trade.
  const rrPoints = scoreRiskReward(levels.riskReward);
  dominant.components.riskReward = rrPoints;
  if (isIndex) dominant.components.volume = 0;
  const raw = dominant.components.trend +
    dominant.components.momentum +
    dominant.components.volume +
    dominant.components.breakout +
    dominant.components.market +
    dominant.components.priceAction +
    rrPoints;
  const total = clamp_(isIndex ? raw * 100 / 85 : raw, 0, 100);

  // ----- timing ------------------------------------------------------
  const profile = buildTimeProfile(bars);
  const entryWindow = pickEntryWindow(profile, direction, nowMinutesIST());
  // Measure the holding period for the target we are actually giving the
  // user, not for a generic ATR multiple.
  const holding = estimateHoldingBars(bars, direction, ind.atr,
                                      levels.rewardAtr, levels.riskAtr);
  const exitWindow = computeExitWindow(entryWindow, holding);

  // ----- signal ------------------------------------------------------
  const signal = decideSignal(total, direction, levels, ind, market,
                              isIndex ? Infinity : avgVol, holding);
  const provider = providerStatus_();
  const lastBar = bars[bars.length - 1];

  return {
    symbol: symbol,
    name: name || symbol,
    ltp: round2_(ltp),
    changePct: round2_(changePct),
    direction: direction,
    signal: signal.label,
    signalClass: signal.cls,
    score: Math.round(total),
    confidence: Math.round(total),
    breakdown: {
      trend:       Math.round(dominant.components.trend),
      momentum:    Math.round(dominant.components.momentum),
      volume:      Math.round(dominant.components.volume),
      breakout:    Math.round(dominant.components.breakout),
      market:      Math.round(dominant.components.market),
      riskReward:  Math.round(rrPoints),
      priceAction: Math.round(dominant.components.priceAction)
    },
    bullScore: Math.round(bull.total),
    bearScore: Math.round(bear.total),
    entry:      levels.entry,
    entryLow:   levels.entryLow,
    entryHigh:  levels.entryHigh,
    target:     levels.target,
    target2:    levels.target2,
    stopLoss:   levels.stopLoss,
    riskReward: levels.riskReward,
    expectedMovePct: levels.expectedMovePct,
    riskPct:    levels.riskPct,
    qty:        levels.qty,
    entryWindow: entryWindow.label,
    entryNow:    entryWindow.immediate,
    entryNextDay: entryWindow.nextDay,
    exitWindow:  exitWindow.label,
    expectedHoldMin: exitWindow.expectedMinutes,
    historicalHitRate: exitWindow.historicalHitRate != null
      ? Math.round(exitWindow.historicalHitRate * 100) : null,
    reasons: dominant.reasons,
    warnings: signal.warnings,
    dataQuality: {
      feed: provider.active,
      live: !!provider.live,
      intradayBars: bars.length,
      dailyBars: day && day.ok && day.bars ? day.bars.length : 0,
      lastCandleAt: lastBar ? lastBar.t : null,
      lastCandleTime: lastBar ? formatDateTimeIST_(lastBar.t) : '',
      lastCandleAgeMin: lastBar
        ? Math.max(0, Math.round((new Date().getTime() -
          lastBar.t.getTime()) / 60000)) : null,
      priceSource: intra.source ||
        (provider.live ? 'Broker feed' : 'Yahoo Finance delayed feed')
    },
    indicators: {
      rsi:   round2_(ind.rsi),
      ema9:  round2_(ind.ema9),
      ema20: round2_(ind.ema20),
      ema50: round2_(ind.ema50),
      vwap:  round2_(ind.vwap),
      atr:   round2_(ind.atr),
      macdHist: ind.macd ? round4_(ind.macd.hist) : null,
      relVol: round2_(ind.relVol),
      adx: ind.adx ? round2_(ind.adx.adx) : null,
      prevHigh: ind.prevSession ? round2_(ind.prevSession.high) : null,
      prevLow:  ind.prevSession ? round2_(ind.prevSession.low) : null
    }
  };
}

// =====================================================================
// Swing analysis: the 20-day breakout rule (delivery, long only)
// =====================================================================
//
// Picked by backtest (tools/backtest, Dec 2026) over the old 0-100 swing
// score, which showed no edge on ten years of NSE data. The rule:
//   BUY   a daily close above the highest high of the previous 20 sessions;
//         buy at the next open (or near the close).
//   SELL  a daily close below the lowest low of the previous 63 sessions
//         (the 3-month low, CONFIG.SWING_RULE.EXIT_N); sell at the next open.
//         A stop 2 x ATR(14) under the fill also rests in the market from
//         the first day.
// No target and no time limit: it won about one trade in four in the test
// and relies on the winners running. Cash-market shorts cannot be held
// overnight, so a SWING SELL means "sell if you hold it", never "short it".

/**
 * Intraday scoring reads the last ~6 months of daily bars, as it was
 * backtested; the swing rule needs the full year to follow its exit.
 */
function intradayDaily_(day) {
  const keep = CONFIG.INTRADAY_DAILY_BARS || 0;
  return keep && day && day.ok && day.bars && day.bars.length > keep
    ? Object.assign({}, day, { bars: day.bars.slice(-keep) }) : day;
}

function analyseSwingSymbol(symbol, name, day, market) {
  const R = CONFIG.SWING_RULE;
  const bars = day && day.bars ? day.bars : [];
  if (bars.length < R.ENTRY_N + R.EXIT_N) return null;      // enough history to replay the rule

  const n = bars.length;
  const lastBar = bars[n - 1];
  const ltp = lastBar.c;
  if (!(ltp >= CONFIG.MIN_PRICE)) return null;
  const maxPrice = swingMaxPrice_();
  if (maxPrice > 0 && ltp > maxPrice) return null;

  const atrs = atrSeries(bars, R.ATR_N);
  const atrAt = function (i) {
    const k = i - R.ATR_N;
    return k >= 0 && k < atrs.length ? atrs[k] : null;
  };
  const a = atrAt(n - 1) || ltp * 0.02;
  const high20 = highestBeforeLast_(highs(bars), R.ENTRY_N);
  const low20 = lowestBeforeLast_(lows(bars), R.ENTRY_N);   // the 20-day range: the card's number and WATCH
  const exitLow = lowestBeforeLast_(lows(bars), R.EXIT_N);  // the rule sells on a close below this
  const exitName = R.EXIT_NAME || R.EXIT_N + '-day low';
  const prevClose = bars[n - 2].c;
  const changePct = prevClose ? (ltp - prevClose) / prevClose * 100 : null;
  const rule = swingRulePosition_(bars, atrAt);
  const pos = rule.pos;
  const sessionDate = istYmd_(new Date(lastBar.t));

  // During market hours the last daily bar is still forming: the rule acts
  // on the closing price, so a BUY or SELL is provisional until 15:30.
  const forming = swingSessionOpen_() && sessionDate === istYmd_(new Date());

  const reasons = [];
  const warnings = [];
  let signal = 'AVOID', cls = 'avoid';
  let entry = null, stopLoss = null, triggerAbove = null, since = null;

  if (pos) {
    since = {
      date: istYmd_(new Date(pos.t)),
      entry: roundPrice(pos.entry),
      stop: roundPrice(pos.stop),
      gainR: pos.entry > pos.stop ? round2_((ltp - pos.entry) / (pos.entry - pos.stop)) : null
    };
    if (ltp < exitLow) {
      signal = 'SWING SELL'; cls = 'swing-sell';
      entry = ltp;
      reasons.push((forming ? 'Trading below' : 'Closed below') + ' the ' + exitName + ' ' + rupees_(exitLow) +
        ': sell if you hold it (at the next open, or near the close)');
    } else {
      signal = 'HOLD'; cls = 'hold';
      entry = pos.entry;
      stopLoss = roundPrice(Math.max(pos.stop, 0));
      reasons.push('Rule bought on ' + ymdLabel_(since.date) + ' at about ' + rupees_(pos.entry) +
        '; holding while it closes above the ' + exitName + ' ' + rupees_(exitLow));
      if (ltp > high20) reasons.push('New 20-day high');
    }
  } else if (ltp > high20) {
    signal = 'SWING BUY'; cls = 'swing-buy';
    entry = ltp;
    stopLoss = roundPrice(ltp - R.STOP_ATR * a);
    reasons.push((forming ? 'Trading above' : 'Closed above') + ' the 20-day high ' + rupees_(high20));
    reasons.push('Stop ' + rupees_(stopLoss) + ' (2 x ATR); sell on a close below the ' + exitName + ' ' + rupees_(exitLow) +
      ', which rises as the trend runs');
  } else if (ltp < exitLow || rule.stoppedLast) {
    signal = 'SWING SELL'; cls = 'swing-sell';
    entry = ltp;
    reasons.push(rule.stoppedLast ? 'Hit the rule\'s 2 x ATR stop ' + (forming ? 'today' : 'on ' + ymdLabel_(sessionDate)) +
        ' at ' + rupees_(rule.stopHit) + ': sell if you still hold it'
      : (forming ? 'Trading below' : 'Closed below') + ' the ' + exitName + ' ' + rupees_(exitLow) + ': sell if you hold it');
  } else if (high20 > 0 && (high20 - ltp) / ltp * 100 <= R.WATCH_PCT) {
    signal = 'WATCH'; cls = 'watch';
    triggerAbove = roundPrice(high20);
    reasons.push(round2_((high20 - ltp) / ltp * 100) + '% under the 20-day high: buys on a close above ' + rupees_(high20));
  } else {
    reasons.push('No setup: between the 20-day high ' + rupees_(high20) + ' and low ' + rupees_(low20));
  }

  if (forming && (signal === 'SWING BUY' || signal === 'SWING SELL')) {
    warnings.push('Not final until the 15:30 close: the rule acts on the closing price.');
  }
  if (signal === 'SWING BUY' && stopLoss && (ltp - stopLoss) / ltp * 100 > 8) {
    warnings.push('Wide stop: ' + round2_((ltp - stopLoss) / ltp * 100) + '% below the price. Size the position down.');
  }

  const range = high20 - low20;
  const position = range > 0 ? clamp_((ltp - low20) / range * 100, 0, 100) : 50;

  return {
    symbol: symbol,
    name: name || symbol,
    ltp: round2_(ltp),
    changePct: round2_(changePct),
    direction: 'LONG',
    signal: signal,
    signalClass: cls,
    // Where the price sits in its 20-day range (100 = at or above the high).
    // A position, not a probability: the rule has no score.
    score: Math.round(position),
    rule: '20-day breakout',
    horizon: signal === 'SWING BUY' || signal === 'HOLD' ? 'Open-ended: exits on the ' + exitName : '',
    sessionDate: sessionDate,
    provisional: forming,
    entry: roundPrice(entry),
    entryLow: signal === 'SWING BUY' ? roundPrice(ltp * 0.9975) : null,
    entryHigh: signal === 'SWING BUY' ? roundPrice(ltp * 1.0025) : null,
    target: null,
    target2: null,
    stopLoss: stopLoss,
    exitBelow: roundPrice(exitLow),
    exitName: exitName,
    triggerAbove: triggerAbove,
    // Set when this SELL comes from the rule's stop (touched during the bar), not a close.
    stopHit: signal === 'SWING SELL' && rule.stoppedLast ? roundPrice(rule.stopHit) : null,
    since: since,
    riskReward: null,
    expectedMovePct: null,
    riskPct: stopLoss && entry ? round2_((entry - stopLoss) / entry * 100) : null,
    reasons: reasons,
    warnings: warnings,
    dataQuality: {
      feed: 'Daily candles',
      live: false,
      dailyBars: n,
      lastCandleAt: lastBar.t,
      lastCandleTime: formatDateTimeIST_(lastBar.t),
      priceSource: 'Daily OHLCV'
    },
    indicators: {
      atr: round2_(a),
      high20: round2_(high20),
      low20: round2_(low20),
      exitLow: round2_(exitLow)
    }
  };
}

/** Is the market in session? Read once a minute per execution, not per symbol. */
var swingSessionMemo_ = null;
function swingSessionOpen_() {
  const minute = istYmd_(new Date()) + ' ' + nowMinutesIST();
  if (!swingSessionMemo_ || swingSessionMemo_.minute !== minute) {
    let open = false;
    try {
      const st = marketStatus();
      open = st.state === 'OPEN' || st.state === 'LATE';
    } catch (e) { open = false; }
    swingSessionMemo_ = { minute: minute, open: open };
  }
  return swingSessionMemo_.open;
}

/**
 * Replays the rule bar by bar, the way the backtest does: decide on each
 * close, act at the next open, with the stop resting from the fill. Returns
 * the position going into the last bar's close (null when flat), and whether
 * the last bar hit the stop. Positions opened before the window are unknown.
 */
function swingRulePosition_(bars, atrAt) {
  const R = CONFIG.SWING_RULE;
  const n = bars.length;
  const warm = Math.max(R.ENTRY_N, R.EXIT_N);
  let pos = null, pendEntry = null, pendExit = false, stoppedLast = false, stopHit = null;
  for (let i = 0; i < n; i++) {
    const b = bars[i];
    if (pos && pendExit) pos = null;
    pendExit = false;
    if (pendEntry && !pos) pos = { t: b.t, entry: b.o, stop: b.o - R.STOP_ATR * pendEntry.atr };
    pendEntry = null;
    if (pos && b.l <= pos.stop) {
      if (i === n - 1) { stoppedLast = true; stopHit = Math.min(pos.stop, b.o); }   // a gap down fills at the open
      pos = null;
    }
    if (i === n - 1 || i < warm) continue;
    let hh = -Infinity, ll = Infinity;
    for (let k = i - R.ENTRY_N; k < i; k++) hh = Math.max(hh, bars[k].h);
    for (let k = i - R.EXIT_N; k < i; k++) ll = Math.min(ll, bars[k].l);
    if (pos && b.c < ll) pendExit = true;
    else if (!pos && b.c > hh) {
      const a = atrAt(i);
      if (a) pendEntry = { atr: a };
    }
  }
  return { pos: pos, stoppedLast: stoppedLast, stopHit: stopHit };
}


// =====================================================================
// Scoring components
// =====================================================================

function scoreDirection(ind, market, direction, bars) {
  const bull = direction === 'LONG';
  const reasons = [];
  const cmp = {};

  // ---- 1. TREND (20) ------------------------------------------------
  let trend = 0;
  if (ind.ema9 != null && ind.ema20 != null) {
    if (bull ? ind.ema9 > ind.ema20 : ind.ema9 < ind.ema20) {
      trend += 5;
      reasons.push('EMA9 ' + (bull ? 'above' : 'below') + ' EMA20');
    }
  }
  if (ind.ema20 != null && ind.ema50 != null) {
    if (bull ? ind.ema20 > ind.ema50 : ind.ema20 < ind.ema50) {
      trend += 5;
      reasons.push('EMA20/50 stacked ' + (bull ? 'bullish' : 'bearish'));
    }
  }
  if (ind.ema20 != null) {
    if (bull ? ind.ltp > ind.ema20 : ind.ltp < ind.ema20) trend += 3;
  }
  if (ind.daily) {
    if (ind.daily.ema20 != null &&
        (bull ? ind.daily.close > ind.daily.ema20
              : ind.daily.close < ind.daily.ema20)) {
      trend += 4;
      reasons.push('Daily trend agrees');
    }
    if (ind.daily.ema20 != null && ind.daily.ema50 != null &&
        (bull ? ind.daily.ema20 > ind.daily.ema50
              : ind.daily.ema20 < ind.daily.ema50)) {
      trend += 3;
    }
  } else {
    trend += 3; // no daily data — stay neutral rather than penalise
  }
  cmp.trend = clamp_(trend, 0, 20);

  // ---- 2. MOMENTUM (20) --------------------------------------------
  let mom = 0;
  const r = ind.rsi;
  if (r != null) {
    if (bull) {
      if (r >= 55 && r <= 70) { mom += 9; reasons.push('RSI ' + r.toFixed(0) + ' in bullish zone'); }
      else if (r > 70 && r <= 78) mom += 5;
      else if (r >= 50 && r < 55) mom += 6;
      else if (r > 78) { mom += 1; }
      else if (r >= 45) mom += 2;
    } else {
      if (r <= 45 && r >= 30) { mom += 9; reasons.push('RSI ' + r.toFixed(0) + ' in bearish zone'); }
      else if (r < 30 && r >= 22) mom += 5;
      else if (r > 45 && r <= 50) mom += 6;
      else if (r < 22) mom += 1;
      else if (r <= 55) mom += 2;
    }
  }
  if (ind.macd && ind.macd.hist != null) {
    const h = ind.macd.hist;
    const favourable = bull ? h > 0 : h < 0;
    if (favourable && ind.macd.rising === bull) {
      mom += 7; reasons.push('MACD histogram expanding');
    } else if (favourable) {
      mom += 4;
    } else if (ind.macd.histPrev != null &&
               (bull ? h > ind.macd.histPrev : h < ind.macd.histPrev)) {
      mom += 2; // turning, not yet crossed
    }
  }
  if (ind.roc != null) {
    const favourable = bull ? ind.roc > 0 : ind.roc < 0;
    if (favourable) mom += Math.min(4, Math.abs(ind.roc) * 4);
  }
  cmp.momentum = clamp_(mom, 0, 20);

  // ---- 3. VOLUME (15) ----------------------------------------------
  let vol = 0;
  const rv = ind.relVol;
  const closeUp = bars[bars.length - 1].c >= bars[bars.length - 1].o;
  const volAligned = bull ? closeUp : !closeUp;

  if (rv != null) {
    if (rv >= 2.0)      vol = 15;
    else if (rv >= 1.5) vol = 12;
    else if (rv >= 1.2) vol = 9;
    else if (rv >= 1.0) vol = 6;
    else if (rv >= 0.7) vol = 3;
    else                vol = 1;

    if (!volAligned) vol = Math.round(vol * 0.5);
    if (rv >= 1.5 && volAligned) {
      reasons.push('Volume ' + rv.toFixed(1) + 'x average');
    }
  }
  if (ind.avgVol < CONFIG.MIN_AVG_VOLUME) {
    vol = Math.round(vol * 0.5); // illiquid — discount, don't reward
  }
  cmp.volume = clamp_(vol, 0, 15);

  // ---- 4. BREAKOUT (15) --------------------------------------------
  let brk = 0;
  const ps = ind.prevSession;
  if (ps) {
    if (bull && ind.ltp > ps.high) {
      brk += 7; reasons.push('Broke previous day high');
    } else if (!bull && ind.ltp < ps.low) {
      brk += 7; reasons.push('Broke previous day low');
    } else if (bull && ind.ltp > ps.close) {
      brk += 3;
    } else if (!bull && ind.ltp < ps.close) {
      brk += 3;
    }
  }
  if (ind.openRange) {
    if (bull && ind.ltp > ind.openRange.high) {
      brk += 4; reasons.push('Above opening range');
    } else if (!bull && ind.ltp < ind.openRange.low) {
      brk += 4; reasons.push('Below opening range');
    }
  }
  if (ind.pivots) {
    if (bull && ind.ltp > ind.pivots.pivot) brk += 2;
    if (!bull && ind.ltp < ind.pivots.pivot) brk += 2;
  }
  // Bollinger squeeze about to release is a genuine breakout precursor.
  if (ind.bb && ind.bb.widthPct != null && ind.bb.widthPct < 1.2) {
    brk += 2; reasons.push('Volatility squeeze');
  }
  cmp.breakout = clamp_(brk, 0, 15);

  // ---- 5. MARKET ALIGNMENT (10) -------------------------------------
  let mkt = 5;
  if (market && market.ok) {
    const s = market.strength; // -10..10
    mkt = bull ? 5 + s * 0.5 : 5 - s * 0.5;
    if (bull && s >= 6) reasons.push('NIFTY bullish — tailwind');
    if (!bull && s <= -6) reasons.push('NIFTY bearish — tailwind');
  }
  cmp.market = clamp_(mkt, 0, 10);

  // ---- 6. PRICE ACTION (10) -----------------------------------------
  let pa = 0;
  if (ind.vwap != null) {
    if (bull ? ind.ltp > ind.vwap : ind.ltp < ind.vwap) {
      pa += 4; reasons.push((bull ? 'Above' : 'Below') + ' VWAP');
    }
  }
  if (ind.bodyRatio >= 0.55) pa += 3;
  else if (ind.bodyRatio >= 0.35) pa += 1.5;

  // Structure: higher lows for longs, lower highs for shorts.
  const recent = bars.slice(-6);
  let structural = true;
  for (let i = 1; i < recent.length; i++) {
    if (bull  && recent[i].l < recent[i - 1].l * 0.997) structural = false;
    if (!bull && recent[i].h > recent[i - 1].h * 1.003) structural = false;
  }
  if (structural) {
    pa += 3;
    reasons.push(bull ? 'Higher lows holding' : 'Lower highs holding');
  }
  cmp.priceAction = clamp_(pa, 0, 10);

  // Risk/reward is filled in later, once levels exist.
  cmp.riskReward = 0;

  const total = cmp.trend + cmp.momentum + cmp.volume + cmp.breakout +
                cmp.market + cmp.priceAction;

  return { total: total, components: cmp, reasons: reasons.slice(0, 6) };
}

function scoreRiskReward(rr) {
  if (rr == null) return 0;
  if (rr >= 3.0) return 10;
  if (rr >= 2.5) return 9;
  if (rr >= 2.0) return 7.5;
  if (rr >= 1.5) return 5.5;
  if (rr >= 1.2) return 3;
  return 0;
}

// =====================================================================
// Levels
// =====================================================================

function computeLevels(ind, direction, bars) {
  const bull = direction === 'LONG';
  const ltp = ind.ltp;
  const a = ind.atr || (ltp * 0.004);   // fallback if ATR unavailable
  const R = CONFIG.RISK;

  const buffer = a * R.ENTRY_BUFFER_ATR;
  const entryLow  = bull ? ltp - buffer : ltp - buffer;
  const entryHigh = bull ? ltp + buffer : ltp + buffer;
  const entry = ltp;

  // Stop: the tighter of an ATR stop and market structure, then clamped
  // so it is neither absurdly wide nor unrealistically tight.
  let stop;
  if (bull) {
    const atrStop = entry - a * R.SL_ATR_MULT;
    const structStop = (ind.swingLow || atrStop) - a * 0.1;
    stop = Math.max(atrStop, structStop);
    stop = Math.min(stop, entry * (1 - R.MIN_SL_PCT / 100));
    stop = Math.max(stop, entry * (1 - R.MAX_SL_PCT / 100));
  } else {
    const atrStop = entry + a * R.SL_ATR_MULT;
    const structStop = (ind.swingHigh || atrStop) + a * 0.1;
    stop = Math.min(atrStop, structStop);
    stop = Math.max(stop, entry * (1 + R.MIN_SL_PCT / 100));
    stop = Math.min(stop, entry * (1 + R.MAX_SL_PCT / 100));
  }

  // Risk is now fixed, so the target is expressed as a multiple of it.
  // Deriving the target from ATR independently of the stop is what
  // breaks R:R whenever the stop clamps kick in.
  const risk = Math.abs(entry - stop);

  let target = bull ? entry + risk * R.TARGET_R_MULT
                    : entry - risk * R.TARGET_R_MULT;
  const target2 = bull ? entry + risk * R.TARGET2_R_MULT
                       : entry - risk * R.TARGET2_R_MULT;

  // Respect the nearest real obstacle — previous-day extremes and pivots
  // are where intraday moves actually stall. If an obstacle sits between
  // us and 2R, the honest result is a worse R:R and probably a WAIT, not
  // a target quietly moved past the resistance to flatter the number.
  const obstacles = [];
  if (ind.prevSession) {
    obstacles.push(bull ? ind.prevSession.high : ind.prevSession.low);
  }
  if (ind.pivots) {
    obstacles.push(bull ? ind.pivots.r1 : ind.pivots.s1);
    obstacles.push(bull ? ind.pivots.r2 : ind.pivots.s2);
  }
  const ahead = obstacles.filter(function (o) {
    return o != null && (bull ? o > entry * 1.002 : o < entry * 0.998);
  });

  let blockedBy = null;
  if (ahead.length) {
    const nearest = bull ? Math.min.apply(null, ahead)
                         : Math.max.apply(null, ahead);
    if (bull ? nearest < target : nearest > target) {
      target = nearest;
      blockedBy = roundPrice(nearest);
    }
  }

  const reward = Math.abs(target - entry);
  const rr = risk > 0 ? reward / risk : null;

  const capital = Number(setting('CAPITAL', R.CAPITAL));
  const riskPerTrade = capital * (R.RISK_PER_TRADE_PCT / 100);
  const qty = risk > 0 ? Math.max(0, Math.floor(riskPerTrade / risk)) : 0;

  return {
    entry:     roundPrice(entry),
    entryLow:  roundPrice(entryLow),
    entryHigh: roundPrice(entryHigh),
    target:    roundPrice(target),
    target2:   roundPrice(target2),
    stopLoss:  roundPrice(stop),
    riskReward: rr != null ? round2_(rr) : null,
    expectedMovePct: round2_(reward / entry * 100),
    riskPct: round2_(risk / entry * 100),
    qty: qty,
    blockedBy: blockedBy,
    // Target and stop distances expressed in ATRs, so the timing model
    // measures how long THIS trade has historically taken to resolve.
    rewardAtr: a > 0 ? reward / a : null,
    riskAtr: a > 0 ? risk / a : null
  };
}

// =====================================================================
// Signal decision
// =====================================================================

function decideSignal(score, direction, levels, ind, market, avgVol, holding) {
  const T = CONFIG.THRESHOLDS;
  const warnings = [];
  const bull = direction === 'LONG';
  const status = marketStatus();

  // The timing model already measured how often this stock has actually
  // travelled this far without stopping out first. If that almost never
  // happened, the setup does not deserve a BUY however good the
  // indicators look.
  const hitRate = holding ? holding.hitRate : null;
  const thinHistory = hitRate != null && holding.samples >= 100 &&
                      hitRate < 0.15;
  if (thinHistory) {
    warnings.push('This target was reached only ' +
                  Math.round(hitRate * 100) + '% of the time historically');
  }

  if (levels.riskReward != null &&
      levels.riskReward < CONFIG.RISK.MIN_RISK_REWARD) {
    warnings.push(levels.blockedBy != null
      ? ('Target blocked by ' + (bull ? 'resistance' : 'support') +
         ' at ₹' + levels.blockedBy + ' — only ' +
         levels.riskReward + 'R available')
      : ('Risk:reward below ' + CONFIG.RISK.MIN_RISK_REWARD));
  }
  if (avgVol < CONFIG.MIN_AVG_VOLUME) {
    warnings.push('Thin volume — slippage risk');
  }
  if (ind.rsi != null && bull && ind.rsi > 78) {
    warnings.push('RSI overbought — chasing risk');
  }
  if (ind.rsi != null && !bull && ind.rsi < 22) {
    warnings.push('RSI oversold — squeeze risk');
  }
  if (market && market.ok) {
    if (bull && market.strength <= -6) warnings.push('Fighting a bearish NIFTY');
    if (!bull && market.strength >= 6) warnings.push('Fighting a bullish NIFTY');
  }
  if (status.state === 'LATE') {
    warnings.push('After 14:30 — little time left for the move');
  }
  if (status.state !== 'OPEN' && status.state !== 'LATE') {
    warnings.push('Market closed — levels are indicative for next session');
  }

  // Hard disqualifiers demote regardless of score.
  const blocked = levels.riskReward == null ||
                  levels.riskReward < CONFIG.RISK.MIN_RISK_REWARD ||
                  thinHistory;

  let label, cls;
  if (blocked && score >= T.WAIT) {
    label = 'WAIT'; cls = 'wait';
  } else if (score >= T.STRONG) {
    label = bull ? 'STRONG BUY' : 'STRONG SELL';
    cls = bull ? 'strong-buy' : 'strong-sell';
  } else if (score >= T.NORMAL) {
    label = bull ? 'BUY' : 'SELL';
    cls = bull ? 'buy' : 'sell';
  } else if (score >= T.WAIT) {
    label = 'WAIT'; cls = 'wait';
  } else {
    label = 'AVOID'; cls = 'avoid';
  }

  return { label: label, cls: cls, warnings: warnings };
}

// =====================================================================
// Persistence
// =====================================================================

function getEnabledStocks() {
  const sheet = ss_().getSheetByName(CONFIG.SHEETS.STOCKS);
  if (!sheet || sheet.getLastRow() < 2) return [];

  const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, 3).getValues();
  const seen = {};
  const stocks = [];

  rows.forEach(function (r) {
    const enabled = r[2] === true || String(r[2]).toUpperCase() === 'TRUE';
    if (!r[0] || !enabled) return;

    const symbol = cleanSymbol_(r[0]);
    if (!symbol || seen[symbol]) return;

    seen[symbol] = true;
    stocks.push({
      symbol: symbol,
      name: String(r[1] || symbol).trim()
    });
  });

  return stocks;
}

function saveSignals(results) {
  const sheet = ss_().getSheetByName(CONFIG.SHEETS.SIGNALS);
  if (!sheet) return;

  const ts = new Date();
  const rows = results.map(function (r) {
    return [ts, r.symbol, r.name, r.signal, r.score, r.direction,
            r.ltp, r.entryLow, r.entryHigh, r.target, r.target2,
            r.stopLoss, r.riskReward, r.expectedMovePct, r.qty,
            r.entryWindow, r.exitWindow,
            r.historicalHitRate != null ? r.historicalHitRate + '%' : '',
            r.reasons.join('; '), r.warnings.join('; ')];
  });

  sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, rows[0].length)
       .setValues(rows);
}

// =====================================================================
// Small helpers
// =====================================================================

function roundPrice(p) {
  return p == null ? null : Math.round(p * 100) / 100;
}

function round4_(n) {
  return n == null ? null : Math.round(n * 10000) / 10000;
}

function formatDateTimeIST_(date) {
  return Utilities.formatDate(date, 'Asia/Kolkata', 'dd MMM HH:mm');
}

function highestBeforeLast_(values, period) {
  if (!values || values.length < 2) return null;
  return highest(values.slice(0, -1), Math.min(period, values.length - 1));
}

function lowestBeforeLast_(values, period) {
  if (!values || values.length < 2) return null;
  return lowest(values.slice(0, -1), Math.min(period, values.length - 1));
}

function clamp_(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

/** 0 disables the cap; a positive value excludes pricier swing setups. */
function swingMaxPrice_() {
  let value = Number(setting('SWING_MAX_PRICE', CONFIG.SWING_MAX_PRICE || 0));
  if (!isFinite(value) || value < 0) value = 0;
  return value;
}
