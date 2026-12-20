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

function analyseMarket() {
  const nifty = fetchIndex(CONFIG.INDEX.NIFTY);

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

function analyseSymbol(symbol, name, intra, day, market) {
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
  const total = clamp_(
    dominant.components.trend +
    dominant.components.momentum +
    dominant.components.volume +
    dominant.components.breakout +
    dominant.components.market +
    dominant.components.priceAction +
    rrPoints, 0, 100);

  // ----- timing ------------------------------------------------------
  const profile = buildTimeProfile(bars);
  const entryWindow = pickEntryWindow(profile, direction, nowMinutesIST());
  // Measure the holding period for the target we are actually giving the
  // user, not for a generic ATR multiple.
  const holding = estimateHoldingBars(bars, direction, ind.atr,
                                      levels.rewardAtr, levels.riskAtr);
  const exitWindow = computeExitWindow(entryWindow, holding);

  // ----- signal ------------------------------------------------------
  const signal = decideSignal(total, direction, levels, ind, market, avgVol,
                              holding);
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
// Swing analysis (delivery-style long setups)
// =====================================================================

function analyseSwingSymbol(symbol, name, day, market) {
  const bars = day && day.bars ? day.bars : [];
  if (bars.length < 60) return null;

  const c = closes(bars);
  const h = highs(bars);
  const l = lows(bars);
  const ltp = last(c);
  if (ltp < CONFIG.MIN_PRICE) return null;
  const maxPrice = swingMaxPrice_();
  if (maxPrice > 0 && ltp > maxPrice) return null;

  const e20Series = emaSeries(c, 20);
  const e50Series = emaSeries(c, 50);
  const e20 = last(e20Series);
  const e50 = last(e50Series);
  const e200 = c.length >= 200 ? ema(c, 200) : null;
  const r = rsi(c, 14);
  const m = macd(c);
  const a = atr(bars, 14) || ltp * 0.02;
  const rv = relativeVolume(bars, 20);
  const roc20 = roc(c, 20);
  const high20 = highestBeforeLast_(h, 20);
  const low20 = lowestBeforeLast_(l, 20);
  const high55 = highestBeforeLast_(h, 55);
  const prevClose = nth(c, 1);
  const changePct = prevClose ? (ltp - prevClose) / prevClose * 100 : null;

  const components = {
    trend: 0,
    momentum: 0,
    volume: 0,
    structure: 0,
    market: 0,
    riskReward: 0
  };
  const reasons = [];
  const warnings = [];

  if (e20 != null && e50 != null && e20 > e50) {
    components.trend += 8;
    reasons.push('Daily EMA20 above EMA50');
  }
  if (e20 != null && ltp > e20) components.trend += 5;
  if (seriesSlopeUp_(e20Series, 5)) components.trend += 4;
  if (seriesSlopeUp_(e50Series, 10)) components.trend += 4;
  if (e200 == null) components.trend += 2;
  else if (ltp > e200) {
    components.trend += 4;
    reasons.push('Price above EMA200');
  }
  components.trend = clamp_(components.trend, 0, 25);

  if (r != null) {
    if (r >= 52 && r <= 68) {
      components.momentum += 8;
      reasons.push('Daily RSI in swing zone');
    } else if (r > 68 && r <= 75) {
      components.momentum += 5;
    } else if (r >= 45 && r < 52) {
      components.momentum += 4;
    } else if (r > 75) {
      components.momentum += 1;
      warnings.push('Daily RSI is extended');
    }
  }
  if (m && m.hist != null) {
    if (m.hist > 0 && m.rising) {
      components.momentum += 6;
      reasons.push('Daily MACD improving');
    } else if (m.hist > 0) {
      components.momentum += 4;
    } else if (m.histPrev != null && m.hist > m.histPrev) {
      components.momentum += 2;
    }
  }
  if (roc20 != null && roc20 > 0) {
    components.momentum += Math.min(6, roc20 * 0.8);
  }
  components.momentum = clamp_(components.momentum, 0, 20);

  if (rv != null) {
    if (rv >= 2.0) components.volume = 15;
    else if (rv >= 1.5) components.volume = 12;
    else if (rv >= 1.2) components.volume = 9;
    else if (rv >= 1.0) components.volume = 6;
    else if (rv >= 0.7) components.volume = 3;
    else components.volume = 1;
    if (rv >= 1.2) reasons.push('Daily volume ' + rv.toFixed(1) + 'x average');
  }

  if (high20 != null && ltp > high20) {
    components.structure += 10;
    reasons.push('20-day breakout');
  } else if (e20 != null && ltp >= e20 &&
             Math.abs(ltp - e20) / ltp * 100 <= 2.5) {
    components.structure += 7;
    reasons.push('Pullback holding EMA20');
  }
  if (high55 != null && ltp > high55) {
    components.structure += 5;
    reasons.push('55-day high');
  }
  if (low20 != null && ltp > low20 * 1.04) components.structure += 3;
  if (bars[bars.length - 1].c > bars[bars.length - 1].o) {
    components.structure += 2;
  }
  components.structure = clamp_(components.structure, 0, 20);

  if (market && market.ok) {
    if (market.dailyTrend === 'BULLISH') {
      components.market += 5;
      reasons.push('NIFTY daily trend supportive');
    } else if (market.dailyTrend === 'BEARISH') {
      warnings.push('NIFTY daily trend is bearish');
    } else {
      components.market += 2;
    }
    components.market += clamp_((market.strength || 0) * 0.35 + 3, 0, 5);
  } else {
    components.market = 4;
  }
  components.market = clamp_(components.market, 0, 10);

  const levels = computeSwingLevels_(ltp, a, bars);
  components.riskReward = scoreSwingRiskReward_(levels.riskReward);
  if (levels.riskReward == null || levels.riskReward < 1.8) {
    warnings.push('Swing risk:reward below 1:1.8');
  }
  if (e20 != null && ltp > e20 * 1.08) {
    warnings.push('Price is stretched above EMA20');
  }

  const total = clamp_(
    components.trend +
    components.momentum +
    components.volume +
    components.structure +
    components.market +
    components.riskReward, 0, 100);

  let signal = 'AVOID', cls = 'avoid';
  if (total >= CONFIG.THRESHOLDS.SWING_BUY &&
      levels.riskReward != null && levels.riskReward >= 1.8) {
    signal = 'SWING BUY';
    cls = 'swing-buy';
  } else if (total >= CONFIG.THRESHOLDS.SWING_WATCH) {
    signal = 'WATCH';
    cls = 'watch';
  }

  return {
    symbol: symbol,
    name: name || symbol,
    ltp: round2_(ltp),
    changePct: round2_(changePct),
    direction: 'LONG',
    signal: signal,
    signalClass: cls,
    score: Math.round(total),
    confidence: Math.round(total),
    horizon: estimateSwingHorizon_(levels.rewardAtr),
    entry: levels.entry,
    entryLow: levels.entryLow,
    entryHigh: levels.entryHigh,
    target: levels.target,
    target2: levels.target2,
    stopLoss: levels.stopLoss,
    riskReward: levels.riskReward,
    expectedMovePct: levels.expectedMovePct,
    riskPct: levels.riskPct,
    reasons: reasons.slice(0, 6),
    warnings: warnings,
    breakdown: {
      trend: Math.round(components.trend),
      momentum: Math.round(components.momentum),
      volume: Math.round(components.volume),
      structure: Math.round(components.structure),
      market: Math.round(components.market),
      riskReward: Math.round(components.riskReward)
    },
    dataQuality: {
      feed: 'Yahoo Finance daily',
      live: false,
      dailyBars: bars.length,
      lastCandleAt: bars[bars.length - 1].t,
      lastCandleTime: formatDateTimeIST_(bars[bars.length - 1].t),
      priceSource: 'Daily OHLCV'
    },
    indicators: {
      rsi: round2_(r),
      ema20: round2_(e20),
      ema50: round2_(e50),
      ema200: round2_(e200),
      atr: round2_(a),
      relVol: round2_(rv),
      roc20: round2_(roc20),
      high20: round2_(high20),
      low20: round2_(low20)
    }
  };
}

function computeSwingLevels_(entry, atrValue, bars) {
  const recentLow = lowest(lows(bars.slice(-20)), 20);
  const atrStop = entry - atrValue * 2;
  const structStop = recentLow != null ? recentLow - atrValue * 0.2 : atrStop;
  let stop = Math.max(atrStop, structStop);

  stop = Math.min(stop, entry * 0.985);
  stop = Math.max(stop, entry * 0.92);
  if (stop >= entry) stop = entry * 0.96;

  const risk = Math.abs(entry - stop);
  let target = entry + risk * 2.5;
  const target2 = entry + risk * 3.5;
  const high55 = highestBeforeLast_(highs(bars), 55);

  if (high55 != null && high55 > entry * 1.01 && high55 < target) {
    target = high55;
  }

  const reward = Math.abs(target - entry);
  const rr = risk > 0 ? reward / risk : null;
  return {
    entry: roundPrice(entry),
    entryLow: roundPrice(entry * 0.9975),
    entryHigh: roundPrice(entry * 1.0025),
    target: roundPrice(target),
    target2: roundPrice(target2),
    stopLoss: roundPrice(stop),
    riskReward: rr != null ? round2_(rr) : null,
    expectedMovePct: round2_(reward / entry * 100),
    riskPct: round2_(risk / entry * 100),
    rewardAtr: atrValue > 0 ? reward / atrValue : null
  };
}

function scoreSwingRiskReward_(rr) {
  if (rr == null) return 0;
  if (rr >= 3.0) return 10;
  if (rr >= 2.5) return 8;
  if (rr >= 2.0) return 6;
  if (rr >= 1.8) return 4;
  return 0;
}

function estimateSwingHorizon_(rewardAtr) {
  const days = Math.max(5, Math.min(20, Math.round((rewardAtr || 3) * 3)));
  return days + '-' + Math.min(30, days + 5) + ' trading days';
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

function seriesSlopeUp_(series, back) {
  if (!series || series.length <= back) return false;
  return last(series) > series[series.length - 1 - back];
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
