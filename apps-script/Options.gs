/**
 * Options.gs: NIFTY option BUY calls (owner only, Upstox data).
 *
 * The app's intraday analysis (Scanner.gs analyseSymbol, index mode) runs on
 * the NIFTY 50 index itself. A BUY or STRONG BUY on NIFTY becomes "buy the
 * at-the-money call (CE)"; a SELL or STRONG SELL becomes "buy the
 * at-the-money put (PE)". The app never suggests selling (writing) an option:
 * the loss is unlimited and the margin large.
 *
 *   Expiry   the nearest weekly expiry; on expiry day itself the next one
 *            (expiry-day gamma swings the premium wildly).
 *   Strike   the strike nearest to NIFTY (50-point steps).
 *   Levels   buy near the premium now; the stop and target are the premiums
 *            NIFTY's own stop and target would give, repriced with
 *            Black-Scholes at the option's implied volatility. Square off by
 *            15:15 (intraday).
 *
 * Not testable on real option prices: Upstox sells expired-option history
 * only with Upstox Plus. tools/backtest/options-replay.js prices the options
 * with Black-Scholes from India VIX instead. Every call shown is logged and
 * scored on the option's real 5-minute prices (SignalLog.gs).
 */

// =====================================================================
// Pricing (pure: no Google services, so the backtest runs this code)
// =====================================================================

/** Complementary error function (Numerical Recipes erfcc; fractional error under 1.2e-7). */
function optErfc_(x) {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const r = t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 +
    t * (0.09678418 + t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 +
    t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
  return x >= 0 ? r : 2 - r;
}

function optNormCdf_(x) { return 0.5 * optErfc_(-x / Math.SQRT2); }

/**
 * Black-Scholes price and Greeks of a European index option (no dividend).
 * years to expiry; iv as a decimal (0.14 = 14%); kind 'CE' or 'PE'.
 * Theta is per calendar day.
 */
function optBs_(spot, strike, years, iv, kind, rate) {
  const r = rate == null ? CONFIG.OPTIONS.RATE : rate;
  const call = kind === 'CE';
  if (!(years > 0) || !(iv > 0)) {
    const intrinsic = Math.max(0, call ? spot - strike : strike - spot);
    return { price: intrinsic, delta: intrinsic > 0 ? (call ? 1 : -1) : 0, theta: 0 };
  }
  const st = iv * Math.sqrt(years);
  const d1 = (Math.log(spot / strike) + (r + iv * iv / 2) * years) / st;
  const d2 = d1 - st;
  const disc = Math.exp(-r * years);
  const decay = -spot * Math.exp(-d1 * d1 / 2) / Math.sqrt(2 * Math.PI) * iv /
    (2 * Math.sqrt(years));
  if (call) {
    return {
      price: spot * optNormCdf_(d1) - strike * disc * optNormCdf_(d2),
      delta: optNormCdf_(d1),
      theta: (decay - r * strike * disc * optNormCdf_(d2)) / 365
    };
  }
  return {
    price: strike * disc * optNormCdf_(-d2) - spot * optNormCdf_(-d1),
    delta: optNormCdf_(d1) - 1,
    theta: (decay + r * strike * disc * optNormCdf_(-d2)) / 365
  };
}

/** Years from nowMs to 15:30 IST on expiry day (yyyy-MM-dd), at least one minute. */
function optYears_(expiryYmd, nowMs) {
  const close = Date.parse(expiryYmd + 'T15:30:00+05:30');
  return Math.max(1, (close - nowMs) / 60000) / (365 * 24 * 60);
}

/** The expiry to trade from a sorted yyyy-MM-dd list: the nearest one after today. */
function optPickExpiry_(expiries, todayYmd) {
  for (let i = 0; i < expiries.length; i++) {
    if (expiries[i] > todayYmd) return expiries[i];
  }
  return null;
}

function optAtmStrike_(spot, step) {
  const s = step || CONFIG.OPTIONS.STRIKE_STEP;
  return Math.round(spot / s) * s;
}

/** NSE option prices move in 5-paise ticks. */
function optTick_(p) { return Math.round(p * 20) / 20; }

/**
 * Turns NIFTY's intraday call (an analyseSymbol result in index mode) into an
 * option buy. Returns null when NIFTY has no BUY or SELL.
 * leg: { kind, strike, expiry, ltp, iv (decimal), lotSize, spot,
 *        instrumentKey, bid, ask, oi, delta } from the option chain.
 */
function optCallFromIndex_(r, leg, nowMs) {
  if (!r || !/^(STRONG )?(BUY|SELL)$/.test(r.signal)) return null;
  const kind = r.direction === 'LONG' ? 'CE' : 'PE';
  if (leg.kind !== kind) throw new Error('Option leg ' + leg.kind + ' does not match a ' + kind + ' call');
  const years = optYears_(leg.expiry, nowMs);
  const spot = leg.spot || r.ltp;
  const model = function (s) { return optBs_(s, leg.strike, years, leg.iv, kind).price; };
  const atSpot = optBs_(spot, leg.strike, years, leg.iv, kind);
  const premium = leg.ltp;
  // Market premium plus the model's change: keeps the quote's own level and
  // lets Black-Scholes supply only the move to NIFTY's stop and target.
  const stop = Math.max(0.05, optTick_(premium + model(r.stopLoss) - atSpot.price));
  const target = optTick_(premium + model(r.target) - atSpot.price);
  const lot = leg.lotSize || CONFIG.OPTIONS.LOT_SIZE;
  const risk = premium - stop;
  const reward = target - premium;
  const daysLeft = years * 365;
  const warnings = (r.warnings || []).slice();
  if (daysLeft < 2) {
    warnings.push('Expires ' + (daysLeft < 1.1 ? 'tomorrow' : 'in under 2 days') +
      ': time decay is fast, so a slow NIFTY move loses money even in the right direction');
  }
  if (!(risk > 0) || !(reward > 0)) warnings.push('Premium levels could not be worked out');
  return {
    signal: 'BUY ' + kind,
    strong: /^STRONG /.test(r.signal),
    kind: kind,
    contract: CONFIG.OPTIONS.UNDERLYING + ' ' + leg.strike + ' ' + kind,
    strike: leg.strike,
    expiry: leg.expiry,
    instrumentKey: leg.instrumentKey || '',
    premium: optTick_(premium),
    bid: leg.bid != null ? leg.bid : null,
    ask: leg.ask != null ? leg.ask : null,
    stop: stop,
    target: target,
    riskReward: risk > 0 ? round2_(reward / risk) : null,
    lotSize: lot,
    perLotRisk: round2_(risk * lot),
    perLotReward: round2_(reward * lot),
    lotCost: round2_(premium * lot),
    delta: round2_(leg.delta != null ? leg.delta : atSpot.delta),
    ivPct: round2_(leg.iv * 100),
    thetaPerDay: round2_(atSpot.theta),
    daysToExpiry: Math.round(daysLeft * 10) / 10,
    oi: leg.oi != null ? leg.oi : null,
    squareOff: '15:15',
    index: {
      signal: r.signal, score: r.score, ltp: r.ltp, entry: r.entry,
      stop: r.stopLoss, target: r.target, riskReward: r.riskReward
    },
    reasons: r.reasons || [],
    warnings: warnings
  };
}

/** Implied volatility (decimal) from a premium, by bisection; null if out of range. */
function optImpliedVol_(premium, spot, strike, years, kind) {
  if (!(premium > 0) || !(years > 0)) return null;
  let lo = 0.0001, hi = 5;
  if (premium < optBs_(spot, strike, years, lo, kind).price - 1e-9) return null;
  if (premium > optBs_(spot, strike, years, hi, kind).price) return null;
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    if (optBs_(spot, strike, years, mid, kind).price < premium) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

// =====================================================================
// Live data: Upstox, with the owner's own token
// =====================================================================

var OPT_CACHE_ = 'optcall_v1';
var OPT_META_CACHE_ = 'optmeta_v1';
var OPT_DAILY_CACHE_ = 'optdaily_v1';

/** The owner's Upstox token while the Upstox feed is active, else ''. */
function optUpstoxToken_() {
  if (providerStatus_().active !== 'UPSTOX') return '';
  return PropertiesService.getScriptProperties().getProperty('UPSTOX_ACCESS_TOKEN') || '';
}

/** GETs several Upstox API paths at once: [{ code, json }]. */
function upstoxGetAll_(paths, token) {
  return UrlFetchApp.fetchAll(paths.map(function (p) {
    return { url: 'https://api.upstox.com' + p, method: 'get', muteHttpExceptions: true,
             headers: { 'Authorization': 'Bearer ' + token, 'Accept': 'application/json' } };
  })).map(function (resp) {
    return { code: resp.getResponseCode(), json: safeJson_(resp.getContentText()) };
  });
}

function upstoxErrorText_(res, what) {
  const e = res && res.json && res.json.errors && res.json.errors[0];
  const detail = e ? (e.message || e.errorCode) : '';
  if (res && (res.code === 401 || res.code === 403)) {
    return 'Upstox refused the saved token for ' + what + ' (HTTP ' + res.code + '). Save a new UPSTOX_ACCESS_TOKEN.';
  }
  return 'Upstox ' + what + ' failed (HTTP ' + (res ? res.code : '?') + (detail ? ': ' + detail : '') + ').';
}

/**
 * 5-minute candles of one instrument: the last `days` calendar days from the
 * historical API plus today's session from the intraday API, merged on time.
 */
function upstoxFiveMinute_(instrumentKey, token, days) {
  const key = encodeURIComponent(instrumentKey);
  const res = upstoxGetAll_([
    '/v3/historical-candle/' + key + '/minutes/5/' + upstoxDate_(0) + '/' + upstoxDate_(-Math.max(1, days)),
    '/v3/historical-candle/intraday/' + key + '/minutes/5'
  ], token);
  if (res[0].code !== 200 && res[1].code !== 200) throw new Error(upstoxErrorText_(res[0], 'candles'));
  return mergeBars_(res[0].code === 200 ? upstoxCandleBars_(res[0].json) : [],
                    res[1].code === 200 ? upstoxCandleBars_(res[1].json) : []);
}

/** NIFTY's option expiries and lot size per expiry, from Upstox's contract list (cached 6 hours). */
function optContractsMeta_(token) {
  const cache = CacheService.getScriptCache();
  const hit = safeJson_(cache.get(OPT_META_CACHE_) || '');
  if (hit && hit.expiries && hit.expiries.length) return hit;
  const res = upstoxGetAll_(['/v2/option/contract?instrument_key=' +
    encodeURIComponent(CONFIG.OPTIONS.UNDERLYING_KEY)], token)[0];
  if (res.code !== 200 || !res.json || !Array.isArray(res.json.data)) {
    throw new Error(upstoxErrorText_(res, 'option contracts'));
  }
  const lots = {};
  res.json.data.forEach(function (c) {
    const e = String(c.expiry || '').slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(e) && !lots[e]) lots[e] = Number(c.lot_size) || CONFIG.OPTIONS.LOT_SIZE;
  });
  const meta = { expiries: Object.keys(lots).sort(), lots: lots };
  if (!meta.expiries.length) throw new Error('Upstox returned no NIFTY option contracts.');
  try { cache.put(OPT_META_CACHE_, JSON.stringify(meta), 6 * 3600); } catch (e) { /* optional */ }
  return meta;
}

/** The at-the-money CE or PE of one expiry, from Upstox's option chain. */
function optChainLeg_(token, expiry, kind, lotSize, nowMs) {
  const res = upstoxGetAll_(['/v2/option/chain?instrument_key=' +
    encodeURIComponent(CONFIG.OPTIONS.UNDERLYING_KEY) + '&expiry_date=' + expiry], token)[0];
  const rows = res.code === 200 && res.json && Array.isArray(res.json.data)
    ? res.json.data.filter(function (r) { return r && r.strike_price > 0; }) : [];
  if (!rows.length) throw new Error(upstoxErrorText_(res, 'option chain'));
  const spot = Number(rows[0].underlying_spot_price);
  const want = optAtmStrike_(spot);
  let row = rows[0];
  rows.forEach(function (r) {
    if (Math.abs(r.strike_price - want) < Math.abs(row.strike_price - want)) row = r;
  });
  const side = (kind === 'CE' ? row.call_options : row.put_options) || {};
  const md = side.market_data || {};
  const g = side.option_greeks || {};
  const strike = Number(row.strike_price);
  const years = optYears_(expiry, nowMs);
  // Upstox quotes IV in percent; accept a decimal too.
  let iv = Number(g.iv);
  if (iv > 1.5) iv = iv / 100;
  if (!(iv > 0)) iv = optImpliedVol_(Number(md.ltp), spot, strike, years, kind);
  if (!(Number(md.ltp) > 0) || !(iv > 0)) throw new Error('No live premium for NIFTY ' + strike + ' ' + kind + ' ' + expiry + '.');
  return {
    kind: kind, strike: strike, expiry: expiry, spot: spot, lotSize: lotSize,
    ltp: Number(md.ltp), bid: Number(md.bid_price) || null, ask: Number(md.ask_price) || null,
    oi: md.oi != null ? Number(md.oi) : null,
    delta: g.delta != null && isFinite(Number(g.delta)) ? Number(g.delta) : null,
    iv: iv, instrumentKey: side.instrument_key || ''
  };
}

function optMonthsBefore_(ymd, months) {
  const d = new Date(ymd + 'T00:00:00Z');
  d.setUTCMonth(d.getUTCMonth() - months);
  return d.toISOString().slice(0, 10);
}

/** NIFTY's daily bars for the past year (Yahoo, cached 30 minutes; only completed sessions are used). */
function optNiftyDaily_() {
  const cache = CacheService.getScriptCache();
  const hit = safeJson_(cache.get(OPT_DAILY_CACHE_) || '');
  if (hit && hit.bars && hit.bars.length) return reviveSeries_(hit);
  const s = YahooProvider_.batch([CONFIG.INDEX.NIFTY], CONFIG.DAILY_INTERVAL, '1y', true)[CONFIG.INDEX.NIFTY];
  if (!s || !s.ok) throw new Error('NIFTY daily bars are unavailable: ' + ((s && s.error) || 'no data'));
  try { cache.put(OPT_DAILY_CACHE_, JSON.stringify({ ok: true, bars: s.bars.slice(-260) }), 1800); } catch (e) { /* optional */ }
  return s;
}

/**
 * What the scanner sees for NIFTY, as tools/backtest/options-replay.js replays
 * it: the last 5 sessions of Upstox 5-minute bars, and daily bars before the
 * latest session plus that session so far (3 months for analyseMarket, the
 * rest for analyseSymbol, which keeps its last ~6 months).
 */
function optNiftyInputs_(token) {
  const bars = upstoxFiveMinute_(CONFIG.OPTIONS.UNDERLYING_KEY, token, 10);
  if (!bars.length) throw new Error('Upstox returned no NIFTY candles.');
  const days = [];
  bars.forEach(function (b) { const d = istYmd_(b.t); if (days.indexOf(d) === -1) days.push(d); });
  const keep = days.slice(-5);
  const session = keep[keep.length - 1];
  const intraBars = bars.filter(function (b) { return keep.indexOf(istYmd_(b.t)) !== -1; });
  const todayBars = intraBars.filter(function (b) { return istYmd_(b.t) === session; });
  const prevBars = intraBars.filter(function (b) { return istYmd_(b.t) < session; });
  const last = intraBars[intraBars.length - 1];
  const todayBar = {
    t: todayBars[0].t, o: todayBars[0].o, c: last.c, v: 0,
    h: Math.max.apply(null, todayBars.map(function (b) { return b.h; })),
    l: Math.min.apply(null, todayBars.map(function (b) { return b.l; }))
  };
  const past = optNiftyDaily_().bars.filter(function (b) { return istYmd_(new Date(b.t)) < session; });
  const from3m = optMonthsBefore_(session, 3);
  return {
    session: session,
    intraday: { ok: true, bars: intraBars, ltp: last.c,
                prevClose: prevBars.length ? prevBars[prevBars.length - 1].c : null, source: 'Upstox' },
    daily: { ok: true, bars: past.concat([todayBar]) },
    marketDaily: { ok: true, bars: past.filter(function (b) { return istYmd_(new Date(b.t)) > from3m; }).concat([todayBar]) }
  };
}

/** The option call for this moment (no caching or logging; see api_optionCall_). */
function buildOptionCall_(token, now) {
  now = now || new Date();
  const status = marketStatus();
  const nifty = optNiftyInputs_(token);
  const market = analyseMarket({ intraday: nifty.intraday, daily: nifty.marketDaily });
  const r = analyseSymbol('NIFTY', 'NIFTY 50', nifty.intraday, nifty.daily, market, { index: true });
  const meta = optContractsMeta_(token);
  const expiry = optPickExpiry_(meta.expiries, istYmd_(now));
  const lotSize = (expiry && meta.lots[expiry]) || CONFIG.OPTIONS.LOT_SIZE;
  const lastBar = nifty.intraday.bars[nifty.intraday.bars.length - 1];
  const out = {
    ok: true, available: true,
    generatedAt: istLabel_(now),
    marketStatus: status,
    session: nifty.session,
    lastCandleTime: lastBar ? formatDateTimeIST_(lastBar.t) : '',
    expiry: expiry, lotSize: lotSize,
    nifty: r ? {
      ltp: r.ltp, changePct: r.changePct, signal: r.signal, direction: r.direction, score: r.score,
      entry: r.entry, stop: r.stopLoss, target: r.target, riskReward: r.riskReward,
      reasons: r.reasons, warnings: r.warnings
    } : null,
    market: market && market.ok ? { label: market.label, bias: market.bias } : null,
    call: null
  };
  if (!r || !/^(STRONG )?(BUY|SELL)$/.test(r.signal) || !expiry) return out;
  const kind = r.direction === 'LONG' ? 'CE' : 'PE';
  const leg = optChainLeg_(token, expiry, kind, lotSize, now.getTime());
  out.call = optCallFromIndex_(r, leg, now.getTime());
  // Only a reading taken 09:15-14:30 on a trading day is a call; anything else is a preview.
  out.call.preview = status.state !== 'OPEN';
  return out;
}

/** API: the owner's NIFTY option call. Cached a minute while the market is open. */
function api_optionCall_(ctx, body) {
  if (!ctx.user.isAdmin) {
    return { ok: false, code: 'FORBIDDEN', error: 'Option calls are only for the account owner.' };
  }
  const token = optUpstoxToken_();
  if (!token) {
    const st = providerStatus_();
    return { ok: true, available: false, reason: st.tokenRejected
      ? 'Upstox rejected the saved token. Save a new UPSTOX_ACCESS_TOKEN in Script Properties.'
      : 'Option calls need your Upstox token (UPSTOX_ACCESS_TOKEN in Script Properties).' };
  }
  const cache = CacheService.getScriptCache();
  if (!body.refresh) {
    const hit = safeJson_(cache.get(OPT_CACHE_) || '');
    if (hit) return hit;
  }
  const out = buildOptionCall_(token);
  if (out.call && !out.call.preview) out.logged = recordOptionCall_(out.call) > 0;
  try {
    cache.put(OPT_CACHE_, JSON.stringify(out), out.marketStatus.state === 'OPEN' ? 60 : 600);
  } catch (e) { /* optional */ }
  return out;
}

/** Logs the first CE and the first PE call of each day for the track record (SignalLog.gs). */
function recordOptionCall_(call, now) {
  try {
    now = now || new Date();
    const today = istYmd_(now);
    const id = 'O_' + today.replace(/-/g, '') + '_' + call.kind;
    const cache = CacheService.getScriptCache();
    if (cache.get('siglog_' + id)) return 0;
    const created = fsCreateMany_([{ path: SIGNAL_LOG_ + '/' + id, data: {
      kind: 'OPTION', symbol: call.contract, instrumentKey: call.instrumentKey, expiry: call.expiry,
      label: call.signal, side: 'LONG', date: today, at: now,
      price: call.premium, stop: call.stop, target: call.target, lotSize: call.lotSize,
      niftyPrice: call.index.ltp, niftyStop: call.index.stop, niftyTarget: call.index.target,
      score: call.index.score, status: 'OPEN'
    } }]);
    try { cache.put('siglog_' + id, '1', 6 * 3600); } catch (e) { /* the precondition still dedupes */ }
    return created;
  } catch (e) {
    logLine('WARN', 'Option call not logged: ' + e);
    return 0;
  }
}

/** The option's own 5-minute candles for scoring a logged call (null when unavailable). */
function optCallSeries_(c, today) {
  const token = optUpstoxToken_();
  if (!token || !c.instrumentKey) return null;
  try {
    const days = Math.round((Date.parse(today) - Date.parse(c.date)) / 86400000) + 1;
    return { ok: true, bars: upstoxFiveMinute_(c.instrumentKey, token, days) };
  } catch (e) {
    logLine('WARN', 'Option candles for ' + c.symbol + ' failed: ' + e);
    return null;
  }
}
