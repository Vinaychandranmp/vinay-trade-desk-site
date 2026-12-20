/**
 * TimingModel.gs — "what time should I buy / sell?"
 *
 * This is the part of your idea that is genuinely interesting, and the
 * part most easily faked. We do NOT hard-code "buy at 10:15". Instead we
 * measure, per stock, from its own recent 5-minute candles:
 *
 *   1. Which 15-minute slot of the day historically produces the largest
 *      favourable move in the signal's direction (a directional edge),
 *      weighted by how much volume actually trades in that slot.
 *   2. How many bars it historically takes, from a slot like that, for
 *      price to travel 1 ATR in the signal's direction — which becomes
 *      the expected holding period, and therefore the exit window.
 *
 * The output is a PREDICTED OPPORTUNITY WINDOW with a sample size
 * attached, not a promise. If the sample is thin, the caller sees it.
 */

var SLOT_MINUTES = 15;

/**
 * Builds a time-of-day profile from intraday bars.
 * @return {{slots:Array, days:number}}
 */
function buildTimeProfile(bars) {
  const days = groupByDay(bars);
  const slots = {};

  days.forEach(function (day) {
    day.bars.forEach(function (b) {
      const m = minutesIST_(b.t);
      if (m < CONFIG.MARKET.OPEN_MIN || m >= CONFIG.MARKET.CLOSE_MIN) return;

      const slot = Math.floor(
        (m - CONFIG.MARKET.OPEN_MIN) / SLOT_MINUTES);

      if (!slots[slot]) {
        slots[slot] = { slot: slot, up: 0, down: 0, range: 0,
                        vol: 0, n: 0 };
      }
      const s = slots[slot];
      const move = b.o ? (b.c - b.o) / b.o * 100 : 0;
      if (move > 0) s.up += move; else s.down += -move;
      s.range += b.o ? (b.h - b.l) / b.o * 100 : 0;
      s.vol += b.v || 0;
      s.n++;
    });
  });

  const list = Object.keys(slots).map(function (k) {
    const s = slots[k];
    s.avgUp    = s.n ? s.up / s.n : 0;
    s.avgDown  = s.n ? s.down / s.n : 0;
    s.avgRange = s.n ? s.range / s.n : 0;
    s.avgVol   = s.n ? s.vol / s.n : 0;
    s.startMin = CONFIG.MARKET.OPEN_MIN + s.slot * SLOT_MINUTES;
    s.endMin   = s.startMin + SLOT_MINUTES;
    s.label    = fmtMin_(s.startMin) + '-' + fmtMin_(s.endMin);
    return s;
  }).sort(function (a, b) { return a.slot - b.slot; });

  // Normalise volume so it can be blended with the move statistics.
  const maxVol = Math.max.apply(null,
    list.map(function (s) { return s.avgVol; }).concat([1]));
  list.forEach(function (s) { s.volScore = s.avgVol / maxVol; });

  return { slots: list, days: days.length };
}

/**
 * Picks the entry window: the best *upcoming* slot today, scored on
 * directional edge x liquidity. Falls back to the best slot of the day
 * (for tomorrow) if the session is over or too late for a new entry.
 */
function pickEntryWindow(profile, direction, nowMinutes) {
  const bullish = direction === 'LONG';

  const scored = profile.slots.map(function (s) {
    const edge = bullish ? (s.avgUp - s.avgDown) : (s.avgDown - s.avgUp);
    return {
      slot: s,
      // Liquidity matters as much as the raw edge: a big average move in
      // a slot nobody trades is slippage, not opportunity.
      score: edge * 0.65 + s.volScore * 0.35 * s.avgRange
    };
  });

  const upcoming = scored.filter(function (x) {
    return x.slot.startMin >= nowMinutes &&
           x.slot.startMin <= CONFIG.MARKET.NO_NEW_ENTRY_AFTER;
  });

  const pool = upcoming.length ? upcoming : scored.filter(function (x) {
    return x.slot.startMin <= CONFIG.MARKET.NO_NEW_ENTRY_AFTER;
  });

  if (!pool.length) {
    return { label: 'Next session 09:30-09:45', startMin: 570,
             endMin: 585, immediate: false, nextDay: true, samples: 0 };
  }

  pool.sort(function (a, b) { return b.score - a.score; });
  const best = pool[0].slot;

  // If we are already inside a slot that scores in the top third, the
  // window is now — waiting for a "better" slot would miss the move.
  const ranked = scored.slice().sort(function (a, b) {
    return b.score - a.score;
  });
  const currentSlot = scored.filter(function (x) {
    return nowMinutes >= x.slot.startMin && nowMinutes < x.slot.endMin;
  })[0];

  let immediate = false;
  if (currentSlot) {
    const rank = ranked.indexOf(currentSlot);
    immediate = rank >= 0 && rank < Math.ceil(ranked.length / 3);
  }

  const chosen = immediate ? currentSlot.slot : best;
  return {
    label: chosen.label,
    startMin: chosen.startMin,
    endMin: chosen.endMin,
    immediate: immediate,
    nextDay: !upcoming.length,
    samples: chosen.n,
    edgePct: round2_(bullish ? chosen.avgUp - chosen.avgDown
                             : chosen.avgDown - chosen.avgUp)
  };
}

/**
 * Measures, historically, how many bars it took price to reach the
 * target before hitting the stop — using THIS trade's actual target and
 * stop distances, both expressed in ATRs.
 *
 * Passing the real distances matters. If we measured against a generic
 * 1.5-ATR stop while the engine recommends a stop widened by the
 * minimum-stop clamp, the hit rate shown to the user would describe a
 * trade nobody is being told to take.
 *
 * @param {number} targetAtrMult target distance in ATRs
 * @param {number} stopAtrMult stop distance in ATRs
 */
function estimateHoldingBars(bars, direction, atrValue, targetAtrMult,
                             stopAtrMult, maxBars) {
  targetAtrMult = targetAtrMult || 2.5;
  stopAtrMult = stopAtrMult || CONFIG.RISK.SL_ATR_MULT;
  maxBars = maxBars || 40;
  if (!atrValue || bars.length < 30) {
    return { medianBars: 12, hitRate: null, samples: 0 };
  }

  const bullish = direction === 'LONG';
  const target = atrValue * targetAtrMult;
  const stop   = atrValue * stopAtrMult;
  const durations = [];
  let attempts = 0, hits = 0;

  for (let i = 0; i < bars.length - maxBars; i++) {
    const entry = bars[i].c;
    attempts++;
    for (let j = 1; j <= maxBars; j++) {
      const b = bars[i + j];
      const fav = bullish ? (b.h - entry) : (entry - b.l);
      const adv = bullish ? (entry - b.l) : (b.h - entry);

      if (adv >= stop) break;             // stopped out first
      if (fav >= target) {
        hits++;
        durations.push(j);
        break;
      }
    }
  }

  if (!durations.length) {
    return { medianBars: 12, hitRate: attempts ? 0 : null, samples: attempts };
  }

  durations.sort(function (a, b) { return a - b; });
  return {
    medianBars: durations[Math.floor(durations.length / 2)],
    hitRate: attempts ? hits / attempts : null,
    samples: attempts
  };
}

/** Turns a holding-period estimate into a clock exit window. */
function computeExitWindow(entryWindow, holding, barMinutes) {
  barMinutes = barMinutes || parseInt(CONFIG.INTRADAY_INTERVAL, 10) || 5;

  const start = entryWindow.endMin + holding.medianBars * barMinutes;
  // Widen the window by ~40% of the holding period on each side; a point
  // estimate would be false precision.
  const pad = Math.max(15, Math.round(holding.medianBars * barMinutes * 0.4));

  let from = Math.min(start - Math.round(pad / 2), CONFIG.MARKET.SQUARE_OFF);
  let to   = Math.min(start + pad, CONFIG.MARKET.SQUARE_OFF);
  from = Math.max(from, entryWindow.endMin);
  if (to <= from) to = Math.min(from + 30, CONFIG.MARKET.SQUARE_OFF);

  return {
    label: fmtMin_(from) + '-' + fmtMin_(to),
    startMin: from,
    endMin: to,
    expectedBars: holding.medianBars,
    expectedMinutes: holding.medianBars * barMinutes,
    historicalHitRate: holding.hitRate
  };
}

// ---------------------------------------------------------------------
// Time helpers
// ---------------------------------------------------------------------

function fmtMin_(mins) {
  const h = Math.floor(mins / 60), m = mins % 60;
  return pad2_(h) + ':' + pad2_(m);
}

function pad2_(n) { return (n < 10 ? '0' : '') + n; }

function round2_(n) {
  return n == null ? null : Math.round(n * 100) / 100;
}

function nowIST() {
  return new Date(Utilities.formatDate(
    new Date(), 'Asia/Kolkata', "yyyy/MM/dd HH:mm:ss"));
}

function nowMinutesIST() {
  const s = Utilities.formatDate(new Date(), 'Asia/Kolkata', 'HH:mm').split(':');
  return parseInt(s[0], 10) * 60 + parseInt(s[1], 10);
}

/** Market status for the dashboard header. */
function marketStatus() {
  const now = new Date();
  const dow = parseInt(Utilities.formatDate(now, 'Asia/Kolkata', 'u'), 10);
  const mins = nowMinutesIST();

  if (dow >= 6) {
    return { state: 'CLOSED', label: 'Weekend', minutes: mins };
  }
  // NSE trading holiday (Skills.gs): no live session, whatever the clock says.
  const holiday = typeof nseHolidayToday_ === 'function' ? nseHolidayToday_() : '';
  if (holiday) {
    return { state: 'CLOSED', label: 'Market holiday: ' + holiday, minutes: mins, holiday: holiday };
  }
  if (mins < CONFIG.MARKET.OPEN_MIN) {
    return { state: 'PRE_OPEN',
             label: 'Opens at 09:15 (' +
                    (CONFIG.MARKET.OPEN_MIN - mins) + ' min)',
             minutes: mins };
  }
  if (mins >= CONFIG.MARKET.CLOSE_MIN) {
    return { state: 'CLOSED', label: 'Closed at 15:30', minutes: mins };
  }
  if (mins >= CONFIG.MARKET.NO_NEW_ENTRY_AFTER) {
    return { state: 'LATE',
             label: 'Open — too late for new intraday entries',
             minutes: mins };
  }
  return { state: 'OPEN', label: 'Live', minutes: mins };
}
