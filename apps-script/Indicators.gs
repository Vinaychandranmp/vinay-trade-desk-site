/**
 * Indicators.gs — technical analysis primitives.
 *
 * Every function takes plain number arrays (or bar arrays) and returns
 * either a single latest value or a full series. Series variants are
 * needed by the backtester, which must see what an indicator read at
 * each historical bar — never just the final value.
 */

// ---------------------------------------------------------------------
// Extraction helpers
// ---------------------------------------------------------------------

function closes(bars)  { return bars.map(function (b) { return b.c; }); }
function highs(bars)   { return bars.map(function (b) { return b.h; }); }
function lows(bars)    { return bars.map(function (b) { return b.l; }); }
function volumes(bars) { return bars.map(function (b) { return b.v; }); }

function last(arr) { return arr.length ? arr[arr.length - 1] : null; }

function nth(arr, back) {
  const i = arr.length - 1 - (back || 0);
  return i >= 0 ? arr[i] : null;
}

// ---------------------------------------------------------------------
// Moving averages
// ---------------------------------------------------------------------

function sma(values, period) {
  if (values.length < period) return null;
  let sum = 0;
  for (let i = values.length - period; i < values.length; i++) sum += values[i];
  return sum / period;
}

/** Full EMA series. Seeded with an SMA, which is the standard. */
function emaSeries(values, period) {
  const out = [];
  if (values.length < period) return out;

  const k = 2 / (period + 1);
  let seed = 0;
  for (let i = 0; i < period; i++) seed += values[i];
  let prev = seed / period;
  out.push(prev);

  for (let i = period; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    out.push(prev);
  }
  return out;
}

function ema(values, period) {
  return last(emaSeries(values, period));
}

// ---------------------------------------------------------------------
// RSI — Wilder's smoothing
// ---------------------------------------------------------------------

function rsiSeries(values, period) {
  const out = [];
  if (values.length < period + 1) return out;

  let gain = 0, loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = values[i] - values[i - 1];
    if (d >= 0) gain += d; else loss -= d;
  }
  let avgGain = gain / period;
  let avgLoss = loss / period;
  out.push(rsiFrom_(avgGain, avgLoss));

  for (let i = period + 1; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    const g = d > 0 ? d : 0;
    const l = d < 0 ? -d : 0;
    avgGain = (avgGain * (period - 1) + g) / period;
    avgLoss = (avgLoss * (period - 1) + l) / period;
    out.push(rsiFrom_(avgGain, avgLoss));
  }
  return out;
}

function rsiFrom_(avgGain, avgLoss) {
  if (avgLoss === 0) return avgGain === 0 ? 50 : 100;
  const rs = avgGain / avgLoss;
  return 100 - (100 / (1 + rs));
}

function rsi(values, period) {
  return last(rsiSeries(values, period || CONFIG.RSI_PERIOD));
}

// ---------------------------------------------------------------------
// MACD
// ---------------------------------------------------------------------

/**
 * @return {{macd:number[], signal:number[], hist:number[]}} aligned series
 */
function macdSeries(values, fast, slow, signalPeriod) {
  fast = fast || CONFIG.MACD.fast;
  slow = slow || CONFIG.MACD.slow;
  signalPeriod = signalPeriod || CONFIG.MACD.signal;

  const emaFast = emaSeries(values, fast);
  const emaSlow = emaSeries(values, slow);
  if (!emaFast.length || !emaSlow.length) {
    return { macd: [], signal: [], hist: [] };
  }

  // emaFast starts (slow - fast) bars earlier; trim so both align to the
  // same underlying bars before subtracting.
  const offset = emaFast.length - emaSlow.length;
  const macd = [];
  for (let i = 0; i < emaSlow.length; i++) {
    macd.push(emaFast[i + offset] - emaSlow[i]);
  }

  const signal = emaSeries(macd, signalPeriod);
  const sOffset = macd.length - signal.length;
  const hist = [];
  for (let i = 0; i < signal.length; i++) {
    hist.push(macd[i + sOffset] - signal[i]);
  }

  return { macd: macd, signal: signal, hist: hist };
}

function macd(values) {
  const s = macdSeries(values);
  return {
    macd:   last(s.macd),
    signal: last(s.signal),
    hist:   last(s.hist),
    histPrev: nth(s.hist, 1),
    rising: (last(s.hist) != null && nth(s.hist, 1) != null)
              ? last(s.hist) > nth(s.hist, 1) : false
  };
}

// ---------------------------------------------------------------------
// ATR — Wilder
// ---------------------------------------------------------------------

function trueRanges(bars) {
  const tr = [];
  for (let i = 1; i < bars.length; i++) {
    const h = bars[i].h, l = bars[i].l, pc = bars[i - 1].c;
    tr.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
  }
  return tr;
}

function atrSeries(bars, period) {
  period = period || CONFIG.ATR_PERIOD;
  const tr = trueRanges(bars);
  const out = [];
  if (tr.length < period) return out;

  let sum = 0;
  for (let i = 0; i < period; i++) sum += tr[i];
  let prev = sum / period;
  out.push(prev);

  for (let i = period; i < tr.length; i++) {
    prev = (prev * (period - 1) + tr[i]) / period;
    out.push(prev);
  }
  return out;
}

function atr(bars, period) {
  return last(atrSeries(bars, period));
}

// ---------------------------------------------------------------------
// VWAP — resets each session, which is what makes it an intraday tool
// ---------------------------------------------------------------------

function vwapSeries(bars) {
  const out = [];
  let day = null, cumPV = 0, cumV = 0;

  for (let i = 0; i < bars.length; i++) {
    const d = dayKey_(bars[i].t);
    if (d !== day) { day = d; cumPV = 0; cumV = 0; }

    const tp = (bars[i].h + bars[i].l + bars[i].c) / 3;
    const v = bars[i].v || 0;
    cumPV += tp * v;
    cumV  += v;
    out.push(cumV > 0 ? cumPV / cumV : bars[i].c);
  }
  return out;
}

function vwap(bars) { return last(vwapSeries(bars)); }

// ---------------------------------------------------------------------
// Volatility / range
// ---------------------------------------------------------------------

function stdev(values, period) {
  if (values.length < period) return null;
  const slice = values.slice(-period);
  const mean = slice.reduce(function (a, b) { return a + b; }, 0) / period;
  const varc = slice.reduce(function (a, b) {
    return a + (b - mean) * (b - mean);
  }, 0) / period;
  return Math.sqrt(varc);
}

function bollinger(values, period, mult) {
  period = period || 20;
  mult = mult || 2;
  const mid = sma(values, period);
  const sd = stdev(values, period);
  if (mid == null || sd == null) return null;
  return {
    mid: mid,
    upper: mid + mult * sd,
    lower: mid - mult * sd,
    widthPct: (4 * sd) / mid * 100   // squeeze detector
  };
}

function highest(values, period) {
  if (!values.length) return null;
  return Math.max.apply(null, values.slice(-period));
}

function lowest(values, period) {
  if (!values.length) return null;
  return Math.min.apply(null, values.slice(-period));
}

function roc(values, period) {
  if (values.length < period + 1) return null;
  const then = values[values.length - 1 - period];
  if (!then) return null;
  return (values[values.length - 1] - then) / then * 100;
}

// ---------------------------------------------------------------------
// ADX — trend strength (not direction)
// ---------------------------------------------------------------------

function adx(bars, period) {
  period = period || 14;
  if (bars.length < period * 2 + 1) return null;

  const plusDM = [], minusDM = [], tr = [];
  for (let i = 1; i < bars.length; i++) {
    const up = bars[i].h - bars[i - 1].h;
    const dn = bars[i - 1].l - bars[i].l;
    plusDM.push(up > dn && up > 0 ? up : 0);
    minusDM.push(dn > up && dn > 0 ? dn : 0);
    const h = bars[i].h, l = bars[i].l, pc = bars[i - 1].c;
    tr.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
  }

  const wilder = function (arr) {
    let sum = 0;
    for (let i = 0; i < period; i++) sum += arr[i];
    const out = [sum];
    for (let i = period; i < arr.length; i++) {
      sum = sum - sum / period + arr[i];
      out.push(sum);
    }
    return out;
  };

  const trS = wilder(tr), pS = wilder(plusDM), mS = wilder(minusDM);
  const dx = [];
  for (let i = 0; i < trS.length; i++) {
    if (!trS[i]) { dx.push(0); continue; }
    const pdi = 100 * pS[i] / trS[i];
    const mdi = 100 * mS[i] / trS[i];
    const denom = pdi + mdi;
    dx.push(denom ? 100 * Math.abs(pdi - mdi) / denom : 0);
  }
  if (dx.length < period) return null;

  const adxSeries = emaSeries(dx, period);
  const lastTr = last(trS), lastP = last(pS), lastM = last(mS);
  return {
    adx: last(adxSeries),
    plusDI:  lastTr ? 100 * lastP / lastTr : 0,
    minusDI: lastTr ? 100 * lastM / lastTr : 0
  };
}

// ---------------------------------------------------------------------
// Structure: sessions, pivots, swings, opening range
// ---------------------------------------------------------------------

/**
 * IST is a fixed UTC+05:30 with no daylight saving, so the session date
 * and the minute-of-day can be derived arithmetically.
 *
 * This matters more than it looks: Utilities.formatDate is a slow
 * bridged call, and the backtester evaluates these on the order of a
 * million times. Doing it with arithmetic turns a backtest that blows
 * the 6-minute execution limit into one that finishes in about a minute.
 */
var IST_OFFSET_MS_ = 5.5 * 60 * 60 * 1000;
var DAY_MS_ = 24 * 60 * 60 * 1000;

/** Session date as an integer day number — cheap to compare and to key. */
function dayKey_(date) {
  return Math.floor((date.getTime() + IST_OFFSET_MS_) / DAY_MS_);
}

/** Minutes since IST midnight, e.g. 09:15 -> 555. */
function minutesIST_(date) {
  const t = (date.getTime() + IST_OFFSET_MS_) % DAY_MS_;
  return Math.floor(t / 60000);
}

/** Splits an intraday bar array into sessions, oldest first. */
function groupByDay(bars) {
  const days = [];
  let cur = null, key = null;
  bars.forEach(function (b) {
    const k = dayKey_(b.t);
    if (k !== key) {
      key = k;
      cur = { date: k, bars: [] };
      days.push(cur);
    }
    cur.bars.push(b);
  });
  return days;
}

/** OHLC of the previous completed session. */
function previousSession(bars) {
  const days = groupByDay(bars);
  if (days.length < 2) return null;
  const prev = days[days.length - 2].bars;
  return {
    date: days[days.length - 2].date,
    open:  prev[0].o,
    high:  Math.max.apply(null, highs(prev)),
    low:   Math.min.apply(null, lows(prev)),
    close: prev[prev.length - 1].c,
    volume: volumes(prev).reduce(function (a, b) { return a + b; }, 0)
  };
}

function currentSession(bars) {
  const days = groupByDay(bars);
  if (!days.length) return null;
  const cur = days[days.length - 1].bars;
  return {
    date: days[days.length - 1].date,
    bars: cur,
    open:  cur[0].o,
    high:  Math.max.apply(null, highs(cur)),
    low:   Math.min.apply(null, lows(cur)),
    close: cur[cur.length - 1].c,
    volume: volumes(cur).reduce(function (a, b) { return a + b; }, 0)
  };
}

/** Opening range = first N minutes of the current session. */
function openingRange(bars, minutes) {
  const session = currentSession(bars);
  if (!session) return null;
  const cutoff = CONFIG.MARKET.OPEN_MIN + (minutes || 15);
  const inRange = session.bars.filter(function (b) {
    return minutesIST_(b.t) < cutoff;
  });
  if (!inRange.length) return null;
  return {
    high: Math.max.apply(null, highs(inRange)),
    low:  Math.min.apply(null, lows(inRange)),
    bars: inRange.length
  };
}

/** Classic floor-trader pivots from the previous session. */
function pivots(prevSession) {
  if (!prevSession) return null;
  const p = (prevSession.high + prevSession.low + prevSession.close) / 3;
  const range = prevSession.high - prevSession.low;
  return {
    pivot: p,
    r1: 2 * p - prevSession.low,
    r2: p + range,
    r3: prevSession.high + 2 * (p - prevSession.low),
    s1: 2 * p - prevSession.high,
    s2: p - range,
    s3: prevSession.low - 2 * (prevSession.high - p)
  };
}

/**
 * Recent swing low/high — the last local extreme with `strength` bars
 * on each side. Used to anchor stops at real structure rather than at
 * an arbitrary ATR distance.
 */
function swingLow(bars, lookback, strength) {
  lookback = lookback || 40;
  strength = strength || 2;
  const slice = bars.slice(-lookback);
  for (let i = slice.length - 1 - strength; i >= strength; i--) {
    let isLow = true;
    for (let j = 1; j <= strength; j++) {
      if (slice[i].l > slice[i - j].l || slice[i].l > slice[i + j].l) {
        isLow = false; break;
      }
    }
    if (isLow) return slice[i].l;
  }
  return Math.min.apply(null, lows(slice));
}

function swingHigh(bars, lookback, strength) {
  lookback = lookback || 40;
  strength = strength || 2;
  const slice = bars.slice(-lookback);
  for (let i = slice.length - 1 - strength; i >= strength; i--) {
    let isHigh = true;
    for (let j = 1; j <= strength; j++) {
      if (slice[i].h < slice[i - j].h || slice[i].h < slice[i + j].h) {
        isHigh = false; break;
      }
    }
    if (isHigh) return slice[i].h;
  }
  return Math.max.apply(null, highs(slice));
}

/** Relative volume: current bar vs the average of the prior N bars. */
function relativeVolume(bars, period) {
  period = period || CONFIG.VOL_AVG_PERIOD;
  if (bars.length < period + 1) return null;
  const vols = volumes(bars);
  const cur = vols[vols.length - 1];
  const prior = vols.slice(-(period + 1), -1);
  const avg = prior.reduce(function (a, b) { return a + b; }, 0) / prior.length;
  return avg > 0 ? cur / avg : null;
}

/** Candle body as a fraction of its full range — conviction proxy. */
function bodyRatio(bar) {
  const range = bar.h - bar.l;
  return range > 0 ? Math.abs(bar.c - bar.o) / range : 0;
}
