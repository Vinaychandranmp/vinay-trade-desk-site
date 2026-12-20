/*
 * trade-check.js: NexTrade's trade check.
 *
 * Exact Indian trading charges, position sizing from the user's own capital,
 * reward:risk after costs, a pre-trade gate with an account circuit breaker,
 * and the trailing-stop ladder.
 *
 * Ported from the india-trading-skills pack (MIT License, Copyright (c) 2026
 * Shubham Kumar):
 *   trading-costs/scripts/charges.py          -> charges(), tradeCharges(), breakevenExit()
 *   position-sizing/scripts/risk.py           -> sizePosition(), rrAfterCosts(), trail()
 *   trading-discipline/scripts/discipline.py  -> breaker(), gate()
 *
 * Differences from the scripts, on purpose:
 *   - Sizing and R:R use the exact charges for the actual quantity instead of
 *     a flat "0.25% of entry" estimate, so small Upstox delivery trades (flat
 *     Rs 20 per order plus the DP charge) are not undercosted.
 *   - The gate's reward:risk check is judged AFTER costs.
 *
 * Statutory rates and broker tariffs are as of RATES_AS_OF. Brokers change
 * pricing: always confirm against your contract note.
 *
 * Runs in the browser (window.NexTradeCheck) and in Node (require) for tests.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.NexTradeCheck = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var RATES_AS_OF = '2026-10-31';
  var EPS = 0.005;   // half a paisa: anything smaller is a breakeven

  // Statutory and exchange charges (fractions of turnover). Options apply to
  // PREMIUM turnover: buy and sell are premiums per unit, qty is lots x lot size.
  // STT on options sold rose from 0.10% to 0.15% of premium on 1 Apr 2026.
  var STT = {
    delivery: { buy: 0.001, sell: 0.001 },
    intraday: { buy: 0.0, sell: 0.00025 },
    options: { buy: 0.0, sell: 0.0015 }
  };
  var EXCHANGE_TXN = {
    NSE: { delivery: 0.0000307, intraday: 0.0000307, options: 0.0003553 },
    BSE: { delivery: 0.0000375, intraday: 0.0000375, options: 0.000325 }
  };
  var SEBI_FEE = 10 / 1e7;        // Rs 10 per crore of turnover
  var IPFT_NSE = 0.01 / 1e7;      // Rs 0.01 per crore (NSE Investor Protection Fund Trust)
  var GST = 0.18;                 // on brokerage + exchange txn + SEBI fee + IPFT (+ DP charge)
  var STAMP = { delivery: 0.00015, intraday: 0.00003, options: 0.00003 };   // buy side only
  var SEBI_BROKERAGE_CAP_CASH = 0.025;                     // 2.5% of contract value

  // Broker pricing per executed order (pct of order value, cap/min in Rs, or flat Rs).
  // dp: depository charge per scrip per delivery-sell day, before GST.
  var BROKERS = {
    upstox:   { name: 'Upstox', delivery: { flat: 20 }, intraday: { pct: 0.001, cap: 20 }, options: { flat: 20 }, dp: 20.0 },
    zerodha:  { name: 'Zerodha', delivery: { pct: 0 }, intraday: { pct: 0.0003, cap: 20 }, options: { flat: 20 }, dp: 13.0 },
    groww:    { name: 'Groww', delivery: { pct: 0.001, cap: 20, min: 5 }, intraday: { pct: 0.001, cap: 20, min: 5 }, options: { flat: 20 }, dp: 20.0 },
    angelone: { name: 'Angel One', delivery: { pct: 0.001, cap: 20, min: 5 }, intraday: { pct: 0.001, cap: 20, min: 5 }, options: { flat: 20 }, dp: 20.0 },
    dhan:     { name: 'Dhan', delivery: { pct: 0 }, intraday: { pct: 0.0003, cap: 20 }, options: { flat: 20 }, dp: 12.5 }
  };

  var DEFAULT_PLAN = {
    capital: 100000,     // Rs
    riskPct: 1,          // % of capital risked per trade
    maxAllocPct: 20,     // most of capital in one stock
    leverage: 1,         // intraday (MIS) leverage multiple you actually use
    broker: 'upstox',
    dailyLossPct: 2,
    weeklyLossPct: 5,
    monthlyLossPct: 10
  };

  function num(v) { var n = Number(v); return isFinite(n) ? n : null; }

  /** Rs 12,34,567.89 (Indian digit grouping). */
  function inr(x, decimals) {
    if (x == null || !isFinite(x)) return '-';
    var d = decimals == null ? 2 : decimals;
    var neg = x < 0;
    var s = Math.abs(x).toFixed(d);
    var whole = s.split('.')[0];
    var frac = s.split('.')[1];
    if (whole.length > 3) {
      var head = whole.slice(0, -3);
      var tail = whole.slice(-3);
      var groups = [];
      while (head.length > 2) { groups.unshift(head.slice(-2)); head = head.slice(0, -2); }
      if (head) groups.unshift(head);
      whole = groups.concat([tail]).join(',');
    }
    return (neg ? '-' : '') + 'Rs ' + whole + (frac ? '.' + frac : '');
  }

  function plan(p) {
    var out = {};
    Object.keys(DEFAULT_PLAN).forEach(function (k) {
      var v = p && p[k] != null && p[k] !== '' ? p[k] : DEFAULT_PLAN[k];
      out[k] = k === 'broker' ? (BROKERS[v] ? v : DEFAULT_PLAN.broker) : (num(v) != null ? num(v) : DEFAULT_PLAN[k]);
    });
    return out;
  }

  function segmentOf(type) {
    var t = String(type || '').toUpperCase();
    return t === 'SWING' ? 'delivery' : t === 'OPTION' || t === 'OPTIONS' ? 'options' : 'intraday';
  }

  // ---------------------------------------------------------------- charges

  function orderBrokerage(profile, orderValue, segment) {
    if (!(orderValue > 0)) return 0;
    var b;
    if (profile.flat != null) b = profile.flat;
    else {
      b = orderValue * (profile.pct || 0);
      if (profile.cap != null) b = Math.min(b, profile.cap);
      if (b > 0 && profile.min != null) b = Math.max(b, profile.min);
    }
    if (segment === 'delivery' || segment === 'intraday') b = Math.min(b, orderValue * SEBI_BROKERAGE_CAP_CASH);
    return b;
  }

  /**
   * Every charge for a round trip (one buy side + one sell side), as
   * charges.py calculate(). Pass buy=0 or sell=0 to price one leg.
   */
  function charges(segment, buy, sell, qty, brokerKey, exchange) {
    if (!STT[segment]) throw new Error('segment must be delivery, intraday or options');
    var ex = String(exchange || 'NSE').toUpperCase();
    if (!EXCHANGE_TXN[ex]) throw new Error('exchange must be NSE or BSE');
    var key = BROKERS[brokerKey] ? brokerKey : 'upstox';
    var bk = BROKERS[key];
    var profile = bk[segment];
    var buyValue = buy * qty;
    var sellValue = sell * qty;
    var turnover = buyValue + sellValue;
    var brokerage = 0;
    [buyValue, sellValue].forEach(function (v) { if (v > 0) brokerage += orderBrokerage(profile, v, segment); });
    var stt = buyValue * STT[segment].buy + sellValue * STT[segment].sell;
    var exch = turnover * EXCHANGE_TXN[ex][segment];
    var sebi = turnover * SEBI_FEE;
    var ipft = ex === 'NSE' ? turnover * IPFT_NSE : 0;
    var stamp = buyValue * STAMP[segment];
    var gst = GST * (brokerage + exch + sebi + ipft);
    var dp = 0;
    if (segment === 'delivery' && sellValue > 0) {
      var dpBase = key === 'groww' && sellValue < 100 ? 0 : bk.dp;
      dp = dpBase * (1 + GST);
    }
    var total = brokerage + stt + exch + sebi + ipft + stamp + gst + dp;
    var gross = buy > 0 && sell > 0 ? (sell - buy) * qty : 0;
    return {
      segment: segment, exchange: ex, broker: bk.name, brokerKey: key,
      buy: buy, sell: sell, qty: qty, buyValue: buyValue, sellValue: sellValue, turnover: turnover,
      brokerage: brokerage, stt: stt, exchangeTxn: exch, sebiFee: sebi, ipft: ipft,
      stampDuty: stamp, gst: gst, dpCharges: dp, totalCharges: total,
      grossPnl: gross, netPnl: gross - total,
      chargesPctOfTurnover: turnover ? total / turnover * 100 : 0,
      ratesAsOf: RATES_AS_OF
    };
  }

  /** Charges for a trade entered at `entry` and exited at `exit`, long or short. */
  function tradeCharges(side, segment, entry, exit, qty, brokerKey) {
    var short = String(side || '').toUpperCase() === 'SELL' || side === 'short';
    return short ? charges(segment, exit, entry, qty, brokerKey) : charges(segment, entry, exit, qty, brokerKey);
  }

  /** Exit price at which the round trip nets exactly zero (null if none exists). */
  function breakevenExit(side, segment, entry, qty, brokerKey) {
    if (!(entry > 0) || !(qty > 0)) return null;
    var short = String(side || '').toUpperCase() === 'SELL' || side === 'short';
    var net = function (px) { return tradeCharges(side, segment, entry, px, qty, brokerKey).netPnl; };
    var lo, hi, i;
    if (!short) {
      lo = entry; hi = Math.max(entry * 1.5, entry + 1);
      for (i = 0; i < 64 && net(hi) < 0; i++) { lo = hi; hi *= 2; }
      if (net(hi) < 0) return null;
      for (i = 0; i < 200; i++) { var mid = (lo + hi) / 2; if (net(mid) < 0) lo = mid; else hi = mid; }
      return hi;
    }
    if (net(entry * 1e-6) < 0) return null;
    lo = 0; hi = entry;
    for (i = 0; i < 200; i++) { var m = (lo + hi) / 2; if (net(m) < 0) hi = m; else lo = m; }
    return lo;
  }

  // ---------------------------------------------------------------- sizing and R:R

  function sideOf(entry, stop) { return stop > entry ? 'SELL' : 'BUY'; }

  function lossAtStop(side, segment, entry, stop, qty, brokerKey) {
    if (!(qty > 0)) return 0;
    return Math.abs(entry - stop) * qty + tradeCharges(side, segment, entry, stop, qty, brokerKey).totalCharges;
  }

  /**
   * Fixed-fractional sizing: the largest whole quantity whose loss at the stop,
   * charges included, stays inside the risk budget, and whose value stays
   * inside the single-stock allocation cap. Intraday leverage lets the
   * position outgrow the cash, so (as risk.py does) the risk budget is divided
   * by the leverage as a safety haircut. o.lotSize (options) sizes in whole
   * lots: qty is then a multiple of the lot size.
   */
  function sizePosition(o) {
    var p = plan(o.plan);
    var entry = num(o.entry), stop = num(o.stop);
    var segment = o.segment || segmentOf(o.type);
    var side = o.side || sideOf(entry, stop);
    var notes = [];
    if (!(entry > 0) || !(stop > 0) || entry === stop) return { ok: false, error: 'Set an entry and a stop loss.' };
    if ((side === 'BUY' && stop > entry) || (side === 'SELL' && stop < entry)) {
      return { ok: false, error: 'The stop loss is on the wrong side of the entry.' };
    }
    if (side === 'SELL' && segment === 'delivery') {
      return { ok: false, error: 'Cash-market shorts must be squared off the same day (intraday only).' };
    }
    var lev = segment === 'intraday' ? Math.max(1, p.leverage) : 1;
    var effRiskPct = p.riskPct / lev;
    if (lev > 1) notes.push('Leverage ' + lev + 'x: risk budget cut from ' + p.riskPct + '% to ' + effRiskPct.toFixed(2) + '%.');
    var budget = p.capital * effRiskPct / 100;
    var limitedBy = 'risk';
    if (o.allowedRisk != null && o.allowedRisk < budget - EPS) {
      budget = Math.max(0, o.allowedRisk);
      limitedBy = 'breaker';
      notes.push('Risk capped at ' + inr(budget, 0) + ' so a stop-out cannot breach a loss limit.');
    }
    var perUnit = Math.abs(entry - stop);
    var lot = Math.max(1, Math.round(num(o.lotSize) || 1));
    var allocCap = p.capital * p.maxAllocPct / 100 * lev;
    var maxByAlloc = Math.floor(allocCap / (entry * lot));          // in lots (shares when lot = 1)
    var hi = Math.min(maxByAlloc, Math.floor(budget / (perUnit * lot)));
    var lo = 0;
    while (lo < hi) {
      var mid = Math.ceil((lo + hi) / 2);
      if (lossAtStop(side, segment, entry, stop, mid * lot, p.broker) <= budget + EPS) lo = mid; else hi = mid - 1;
    }
    var units = Math.max(0, lo);
    var qty = units * lot;
    if (units > 0 && units === maxByAlloc && lossAtStop(side, segment, entry, stop, (units + 1) * lot, p.broker) <= budget + EPS) {
      limitedBy = 'allocation';
      notes.push('Capped by your ' + p.maxAllocPct + '% single-' + (lot > 1 ? 'position' : 'stock') + ' limit.');
    }
    if (qty === 0) {
      notes.push('Even 1 ' + (lot > 1 ? 'lot (' + lot + ')' : 'share') + ' risks ' + inr(lossAtStop(side, segment, entry, stop, lot, p.broker)) +
        ', more than the ' + inr(budget, 0) + ' budget. Skip it or tighten the stop.');
    }
    var positionValue = qty * entry;
    var risk = lossAtStop(side, segment, entry, stop, qty, p.broker);
    var gapLoss = null;
    if (segment === 'delivery' && qty > 0) {
      // Overnight a stop can be jumped: price drifts to the stop, then opens a further 3% beyond it.
      gapLoss = risk + qty * stop * 0.03;
      notes.push('Gap risk: a 3% gap beyond the stop would lose ' + inr(gapLoss, 0) + ' (' +
        (gapLoss / p.capital * 100).toFixed(2) + '% of capital). Stop orders fill at the open after a gap.');
    }
    return {
      ok: true, side: side, segment: segment, qty: qty, lots: lot > 1 ? units : null, lotSize: lot, entry: entry, stop: stop,
      budget: budget, riskAmount: risk, riskPctOfCapital: risk / p.capital * 100,
      positionValue: positionValue, capitalNeeded: positionValue / lev,
      allocationPct: positionValue / p.capital * 100, limitedBy: limitedBy,
      stopDistancePct: perUnit / entry * 100, gapLoss: gapLoss, notes: notes
    };
  }

  function rrFilter(r) {
    return r < 1 ? 'Skip (below 1:1)' : r < 1.5 ? 'Only with a 55%+ win rate' : r < 2 ? 'Acceptable'
      : r < 3 ? 'Good' : 'Excellent';
  }

  /** Reward:risk before and after the actual round-trip charges for this quantity. */
  function rrAfterCosts(o) {
    var p = plan(o.plan);
    var entry = num(o.entry), stop = num(o.stop), target = num(o.target);
    var qty = Math.max(1, Math.round(num(o.qty) || 0));
    var segment = o.segment || segmentOf(o.type);
    var side = o.side || sideOf(entry, stop);
    if (!(entry > 0) || !(stop > 0) || !(target > 0) || entry === stop) return null;
    var long = side !== 'SELL';
    var reward = long ? target - entry : entry - target;
    if (reward <= 0) return null;
    var atStop = tradeCharges(side, segment, entry, stop, qty, p.broker);
    var atTarget = tradeCharges(side, segment, entry, target, qty, p.broker);
    var riskAmt = Math.abs(entry - stop) * qty + atStop.totalCharges;
    var rewardAmt = reward * qty - atTarget.totalCharges;
    var rNet = rewardAmt / riskAmt;
    var rGross = reward / Math.abs(entry - stop);
    return {
      qty: qty, rGross: rGross, rNet: rNet, riskAmount: riskAmt, rewardAmount: rewardAmt,
      chargesAtTarget: atTarget, chargesAtStop: atStop,
      breakevenWinRatePct: rNet > 0 ? 100 / (1 + rNet) : 100,
      breakevenPrice: breakevenExit(side, segment, entry, qty, p.broker),
      filter: rrFilter(rNet)
    };
  }

  // ---------------------------------------------------------------- journal and breaker

  /** IST calendar date (yyyy-mm-dd) and minutes after midnight. */
  function istNow(date) {
    var d = date || new Date();
    var ist = new Date(d.getTime() + 330 * 60000);
    var pad = function (n) { return (n < 10 ? '0' : '') + n; };
    return {
      date: ist.getUTCFullYear() + '-' + pad(ist.getUTCMonth() + 1) + '-' + pad(ist.getUTCDate()),
      minutes: ist.getUTCHours() * 60 + ist.getUTCMinutes(),
      weekday: (ist.getUTCDay() + 6) % 7,   // 0 = Monday
      ms: d.getTime()
    };
  }

  function addDays(ymd, n) {
    var d = new Date(ymd + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  }
  function weekdayOf(ymd) { return (new Date(ymd + 'T00:00:00Z').getUTCDay() + 6) % 7; }
  function nextWeekday(ymd) {
    var d = addDays(ymd, 1);
    while (weekdayOf(d) >= 5) d = addDays(d, 1);
    return d;
  }
  var WEEKDAY = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  var MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function dayLabel(ymd) {
    var d = new Date(ymd + 'T00:00:00Z');
    return WEEKDAY[weekdayOf(ymd)] + ' ' + d.getUTCDate() + ' ' + MONTH[d.getUTCMonth()];
  }

  /**
   * NexTrade trades (as listTrades returns them) to journal rows: net P&L
   * after charges, the rupee risk at entry, and the outcome.
   */
  function journal(trades, brokerKey) {
    return (trades || []).map(function (t) {
      var segment = segmentOf(t.type);
      var closed = t.status !== 'OPEN';
      var exit = num(t.exitPrice);
      var gross = num(t.pnl);
      var net = null;
      if (closed && gross != null) {
        net = gross;
        if (exit > 0 && t.entry > 0 && t.qty > 0) {
          net = gross - tradeCharges(t.side, segment, t.entry, exit, t.qty, brokerKey).totalCharges;
        }
      }
      var stop = num(t.initialStop) || num(t.stopLoss);
      var risk = t.entry > 0 && stop > 0 && t.qty > 0 ? Math.abs(t.entry - stop) * t.qty : null;
      return {
        id: t.id, symbol: t.symbol, side: t.side, segment: segment, closed: closed,
        closeDate: closed ? (t.closedDate || '') : '', closedMs: num(t.closedMs),
        pnl: net, risk: risk,
        outcome: !closed || net == null ? null : net > EPS ? 'win' : net < -EPS ? 'loss' : 'breakeven'
      };
    });
  }

  /** Account-level circuit breaker (discipline.py breaker). */
  function breaker(trades, planIn, now) {
    var p = plan(planIn);
    var n = istNow(now);
    var asOf = n.date;
    var rows = journal(trades, p.broker);
    var past = rows.filter(function (t) { return t.closed && t.pnl != null && t.closeDate && t.closeDate <= asOf; })
      .sort(function (a, b) { return (a.closeDate < b.closeDate ? -1 : a.closeDate > b.closeDate ? 1 : 0) || ((a.closedMs || 0) - (b.closedMs || 0)); });
    var open = rows.filter(function (t) { return !t.closed; });

    var weekStart = addDays(asOf, -weekdayOf(asOf));
    var monthStart = asOf.slice(0, 8) + '01';
    var nextMonth = (function () {
      var y = Number(asOf.slice(0, 4)), m = Number(asOf.slice(5, 7));
      return m === 12 ? (y + 1) + '-01-01' : y + '-' + (m < 9 ? '0' : '') + (m + 1) + '-01';
    }());
    var periods = [
      ['day', asOf, p.dailyLossPct, nextWeekday(asOf)],
      ['week', weekStart, p.weeklyLossPct, addDays(weekStart, 7)],
      ['month', monthStart, p.monthlyLossPct, nextMonth]
    ].map(function (x) {
      var pnl = past.filter(function (t) { return t.closeDate >= x[1]; }).reduce(function (s, t) { return s + t.pnl; }, 0);
      var limit = p.capital * x[2] / 100;
      var used = Math.max(0, -pnl);
      return { period: x[0], from: x[1], realisedPnl: pnl, limit: limit, limitPct: x[2],
        usedPctOfLimit: limit ? used / limit * 100 : 0, room: Math.max(0, limit - used),
        tripped: used >= limit - EPS, resumes: x[3] };
    });

    var streak = 0, anchor = null;
    past.forEach(function (t, i) {
      if (t.outcome === 'loss') { streak++; if (streak >= 5) anchor = i; }
      else if (t.outcome === 'win') streak = 0;
    });
    var sinceAnchor = anchor != null ? past.length - 1 - anchor : null;
    var reduceLeft = anchor != null ? Math.max(0, 5 - sinceAnchor) : 0;
    var lastDecided = null;
    for (var i = past.length - 1; i >= 0; i--) { if (past[i].outcome !== 'breakeven') { lastDecided = past[i]; break; } }
    var streakToday = streak >= 3 && lastDecided && lastDecided.closeDate === asOf;

    var openRisk = open.reduce(function (s, t) { return s + (t.risk || 0); }, 0);
    var openNoStop = open.filter(function (t) { return !t.risk; }).map(function (t) { return t.symbol; });
    var base = p.capital * p.riskPct / 100;
    var mult = reduceLeft > 0 ? 0.5 : 1;
    var room = Math.min.apply(null, periods.map(function (x) { return x.room; }));
    var allowed = Math.max(0, Math.min(base * mult, room - openRisk));

    var red = [], amber = [];
    periods.forEach(function (x) {
      var name = x.period === 'day' ? 'Daily' : x.period === 'week' ? 'Weekly' : 'Monthly';
      if (x.tripped) {
        red.push(name + ' loss limit hit: ' + inr(x.realisedPnl, 0) + ' against a limit of -' + inr(x.limit, 0) +
          ' (' + x.limitPct + '% of capital). No new trades until ' + dayLabel(x.resumes) + '.');
      } else if (x.usedPctOfLimit >= 50) {
        amber.push(name + ' loss is ' + Math.round(x.usedPctOfLimit) + '% of its limit (' + inr(x.room, 0) + ' room left).');
      }
    });
    if (streakToday) red.push(streak + ' losses in a row, the latest today. Stop for the day and review them; resume ' + dayLabel(nextWeekday(asOf)) + '.');
    else if (streak >= 3) amber.push('Losing streak of ' + streak + ' is still open. First trade back: only your best setup.');
    if (reduceLeft > 0) amber.push('After a 5+ loss streak, risk is halved for ' + reduceLeft + ' more trade(s).');
    if (openRisk && allowed < base * mult) amber.push('Open trades already risk ' + inr(openRisk, 0) + ' of the remaining room.');
    if (openNoStop.length) amber.push('Open trade(s) without a stop: ' + openNoStop.join(', ') + '. Their risk is unknown.');
    if (!red.length && allowed <= EPS) red.push('No loss room left once open-trade risk is counted.');
    if (!red.length && allowed < base * mult - EPS) amber.push('Next-trade risk capped at ' + inr(allowed, 0) + ' so a stop-out cannot breach a limit.');
    var status = red.length ? 'RED' : amber.length ? 'AMBER' : 'GREEN';
    if (status === 'RED') allowed = 0;
    var lastLoss = null;
    past.forEach(function (t) { if (t.outcome === 'loss' && t.closeDate === asOf) lastLoss = t; });
    var lastToday = past.filter(function (t) { return t.closeDate === asOf; }).pop() || null;
    return {
      status: status, asOf: asOf, baseRisk: base, sizeMultiplier: mult, allowedRisk: allowed,
      periods: periods, losingStreak: streak, reducedTradesLeft: reduceLeft,
      openTrades: open.length, openRisk: openRisk, openWithoutStop: openNoStop,
      closedCounted: past.length, reasons: red.concat(amber),
      lastTradeTodayWasLoss: !!(lastToday && lastToday.outcome === 'loss'),
      minutesSinceLastLoss: lastLoss && lastLoss.closedMs ? Math.max(0, Math.round((n.ms - lastLoss.closedMs) / 60000)) : null
    };
  }

  // ---------------------------------------------------------------- pre-trade gate

  var REGIME_BLOCK = ['crash', 'panic', 'capitulation', 'no-trade', 'notrade', 'cash'];
  var REGIME_BEAR = ['risk-off', 'riskoff', 'bear', 'downtrend', 'correction', 'distribution', 'defensive'];
  var REGIME_BULL = ['risk-on', 'riskon', 'bull', 'uptrend', 'expansion'];
  var REGIME_CHOP = ['sideways', 'range', 'chop', 'volatile', 'high-vol', 'transition', 'mixed', 'neutral',
    'cautious', 'under-pressure', 'rally-attempt'];
  function hasWord(label, words) { return words.some(function (w) { return label.indexOf(w) !== -1; }); }

  function item(items, check, title, status, detail) { items.push({ check: check, title: title, status: status, detail: detail }); }

  /**
   * The pre-trade checklist (discipline.py gate) for one planned trade.
   * o: { type, side, entry, stop, target, qty, plan, trades, regime, calendar, now, exitBelow, exitName }
   * exitBelow: a trailing exit level instead of a target (the swing rule's 3-month low);
   * exitName names it (default '3-month low').
   * Verdict: PASS, PASS-WITH-WARNINGS or BLOCK.
   */
  function gate(o) {
    var p = plan(o.plan);
    var entry = num(o.entry), stop = num(o.stop), target = num(o.target), qty = num(o.qty);
    var segment = o.segment || segmentOf(o.type);
    var side = o.side || (stop > entry ? 'SELL' : 'BUY');
    var long = side !== 'SELL';
    var n = istNow(o.now);
    var items = [];
    if (!(entry > 0)) throw new Error('entry must be a positive price');

    // 1. Stop loss
    var unitRisk = null;
    if (!(stop > 0)) item(items, 'stop-loss', 'Stop loss', 'BLOCK', 'No stop loss. Decide the exit-if-wrong price before entry.');
    else if (stop === entry || (long && stop > entry) || (!long && stop < entry)) {
      item(items, 'stop-loss', 'Stop loss', 'BLOCK', 'Stop ' + stop + ' is on the wrong side of entry ' + entry + ' for a ' + (long ? 'buy' : 'short') + '.');
    } else {
      unitRisk = Math.abs(entry - stop);
      item(items, 'stop-loss', 'Stop loss', 'PASS', 'Stop ' + inr(stop) + ' is ' + (unitRisk / entry * 100).toFixed(2) + '% from entry.');
    }
    if (!long && segment === 'delivery') {
      item(items, 'short-delivery', 'Short in delivery', 'BLOCK', 'Cash-market shorts must be squared off the same day: mark it as intraday.');
    }

    // 2. Rupee risk (charges included) vs the per-trade limit
    var risk = null, chargesAtStop = 0;
    if (unitRisk != null && qty > 0) {
      chargesAtStop = tradeCharges(side, segment, entry, stop, qty, p.broker).totalCharges;
      risk = unitRisk * qty + chargesAtStop;
      var rp = risk / p.capital * 100;
      var limitPct = p.riskPct / (segment === 'intraday' ? Math.max(1, p.leverage) : 1);
      if (rp > limitPct + 1e-9) {
        var fit = sizePosition({ plan: p, entry: entry, stop: stop, side: side, segment: segment });
        item(items, 'risk-size', 'Risk per trade', 'BLOCK', 'Risk ' + inr(risk, 0) + ' = ' + rp.toFixed(2) + '% of capital, above your ' +
          +limitPct.toFixed(2) + '% limit. Cut the quantity to ' + (fit.ok ? fit.qty : 0) + '.');
      } else {
        item(items, 'risk-size', 'Risk per trade', 'PASS', 'Risk ' + inr(risk, 0) + ' = ' + rp.toFixed(2) + '% of capital, charges included (limit ' + +limitPct.toFixed(2) + '%).');
      }
      var value = entry * qty;
      var cap = p.capital * p.maxAllocPct / 100 * (segment === 'intraday' ? Math.max(1, p.leverage) : 1);
      if (value > cap + EPS) {
        item(items, 'allocation', 'Position size', 'WARN', 'Position ' + inr(value, 0) + ' is ' + (value / p.capital * 100).toFixed(0) +
          '% of capital, above your ' + p.maxAllocPct + '% single-stock limit.');
      }
    } else if (unitRisk != null) {
      item(items, 'risk-size', 'Risk per trade', 'BLOCK', 'Rupee risk unknown: set the quantity.');
    }

    // 3. Target and reward:risk after costs
    var rr = null;
    var exitBelow = num(o.exitBelow);
    if (!(target > 0) && long && exitBelow > 0 && exitBelow < entry) {
      item(items, 'target', 'Exit plan', 'PASS', 'No fixed target: sell on a daily close below ' + inr(exitBelow) +
        ' (the ' + (o.exitName || '3-month low') + ', which rises as the trend runs).');
    } else if (!(target > 0)) item(items, 'target', 'Reward to risk', 'WARN', 'No target or exit plan for the winning case.');
    else if (unitRisk) {
      var reward = long ? target - entry : entry - target;
      if (reward <= 0) item(items, 'target', 'Reward to risk', 'BLOCK', 'Target ' + target + ' is not beyond entry for a ' + (long ? 'buy' : 'short') + '.');
      else {
        rr = rrAfterCosts({ plan: p, entry: entry, stop: stop, target: target, qty: qty, side: side, segment: segment });
        var st = rr.rNet < 1 ? 'BLOCK' : rr.rNet < 1.5 ? 'WARN' : 'PASS';
        item(items, 'target', 'Reward to risk', st, 'After charges 1:' + rr.rNet.toFixed(2) + ' (before 1:' + rr.rGross.toFixed(2) + ')' +
          (rr.rNet < 1 ? ': below 1:1.' : rr.rNet < 1.5 ? ': thin after costs.' : '.') +
          ' You need to win ' + Math.round(rr.breakevenWinRatePct) + '% of such trades to break even.');
      }
    }

    // 4. Revenge-trade window, from today's closed trades
    var br = o.trades ? breaker(o.trades, p, o.now) : null;
    if (br) {
      if (br.minutesSinceLastLoss != null && br.minutesSinceLastLoss < 30) {
        item(items, 'revenge-window', 'Cool-off after a loss', 'BLOCK', 'Only ' + br.minutesSinceLastLoss +
          ' min since your last loss (cool-off 30 min). Step away before the next order.');
      } else if (br.lastTradeTodayWasLoss) {
        item(items, 'revenge-window', 'Cool-off after a loss', 'WARN', 'Your last trade today was a loss. Make sure this is a planned setup, not a recovery trade.');
      }
    }

    // 5. Market regime (market-regime label from the server)
    var reg = o.regime && o.regime.ok ? o.regime : null;
    if (reg) {
      var lab = String(reg.label || '').trim().toLowerCase().replace(/[_ ]+/g, '-');
      var name = 'Market: ' + reg.label;
      if (hasWord(lab, REGIME_BLOCK)) item(items, 'regime', name, long ? 'BLOCK' : 'WARN', 'Stand aside from new longs; protect capital.');
      else if (hasWord(lab, REGIME_BEAR)) item(items, 'regime', name, long ? 'WARN' : 'PASS',
        long ? 'Long against the tide: halve size, fewer trades.' + (reg.stance ? ' ' + reg.stance : '') : 'Short with the tide.');
      else if (hasWord(lab, REGIME_CHOP)) item(items, 'regime', name, 'WARN', 'Breakouts fail more often: be selective, smaller size.' + (reg.stance ? ' ' + reg.stance : ''));
      else if (hasWord(lab, REGIME_BULL)) item(items, 'regime', name, long ? 'PASS' : 'WARN', long ? 'Long with the tide.' : 'Short against the tide: halve size.');
      else item(items, 'regime', name, 'WARN', 'Regime not recognised; judge it manually.');
      if (reg.exposureCeilingPct != null && qty > 0 && o.trades) {
        var openValue = (o.trades || []).filter(function (t) { return t.status === 'OPEN' && t.entry > 0 && t.qty > 0; })
          .reduce(function (s, t) { return s + t.entry * t.qty; }, 0);
        var after = (openValue + entry * qty) / p.capital * 100;
        if (segment === 'delivery' && after > reg.exposureCeilingPct + 0.5) {
          item(items, 'exposure', 'Total exposure', 'WARN', 'With this trade ' + Math.round(after) + '% of capital is invested; the ' +
            reg.label.toLowerCase() + ' ceiling is ' + reg.exposureCeilingPct + '%.');
        }
      }
    }

    // 6. Calendar: session, intraday cut-off, holidays ahead
    var cal = o.calendar || null;
    if (cal && cal.today === n.date && cal.isTradingDay === false) {
      item(items, 'session', 'Market session', 'WARN', (cal.holidayName ? cal.holidayName + ': ' : '') +
        'the market is closed today. An order now is an after-market order for ' + (cal.nextSessionLabel || 'the next session') + '.');
    } else if (segment === 'intraday') {
      if (n.weekday >= 5) item(items, 'intraday-cutoff', 'Intraday time', 'WARN', 'Weekend: the market is closed.');
      else if (n.minutes >= 15 * 60) item(items, 'intraday-cutoff', 'Intraday time', 'BLOCK', 'Past 15:00 IST: brokers square off intraday positions around 15:15-15:20. Too little time for the trade to work.');
      else if (n.minutes < 9 * 60 + 15) item(items, 'intraday-cutoff', 'Intraday time', 'WARN', 'Before the 09:15 open.');
      else item(items, 'intraday-cutoff', 'Intraday time', 'PASS', 'Before the 15:00 cut-off.');
    }
    if (cal && segment === 'delivery' && cal.gapRisk) {
      item(items, 'event-risk', 'Holiday gap risk', 'WARN', cal.gapRisk + ' A long break can gap the price past your stop; consider a smaller size.');
    }
    if (cal && cal.resultsSeason && segment === 'delivery') {
      item(items, 'results-season', 'Results season', 'WARN', cal.resultsSeason + ' Check this company\'s results date: an overnight gap on results can jump the stop.');
    }
    if (cal && cal.expiryToday && segment === 'intraday') {
      item(items, 'expiry-day', 'Expiry day', 'WARN', cal.expiryToday + ': index and F&O stocks can swing sharply into the close.');
    }

    // 7. Account circuit breaker
    if (br) {
      var reason = br.reasons.slice(0, 2).join(' ') || 'No loss limit is near.';
      if (br.status === 'RED') item(items, 'circuit-breaker', 'Loss limits', 'BLOCK', reason);
      else if (risk != null && risk > br.allowedRisk + EPS) {
        item(items, 'circuit-breaker', 'Loss limits', 'BLOCK', 'Your limits allow ' + inr(br.allowedRisk, 0) + ' of risk now; this trade risks ' + inr(risk, 0) + '. ' + reason);
      } else {
        item(items, 'circuit-breaker', 'Loss limits', br.status === 'AMBER' ? 'WARN' : 'PASS',
          (br.status === 'AMBER' ? '' : 'Within your daily, weekly and monthly loss limits. ') + reason.replace('No loss limit is near.', ''));
      }
    }

    var statuses = items.map(function (x) { return x.status; });
    var verdict = statuses.indexOf('BLOCK') !== -1 ? 'BLOCK' : statuses.indexOf('WARN') !== -1 ? 'PASS-WITH-WARNINGS' : 'PASS';
    return {
      verdict: verdict, side: side, segment: segment, entry: entry, stop: stop, target: target, qty: qty,
      risk: risk, riskPct: risk != null ? risk / p.capital * 100 : null, rr: rr, breaker: br, items: items,
      blocks: items.filter(function (x) { return x.status === 'BLOCK'; }).map(function (x) { return x.check; }),
      warnings: items.filter(function (x) { return x.status === 'WARN'; }).map(function (x) { return x.check; })
    };
  }

  // ---------------------------------------------------------------- trailing stop

  /**
   * Trailing-stop ladder (risk.py trail): under 1R hold the initial stop, at
   * 1R move it to breakeven, at 2R trail 1.5 x ATR under the best close.
   * Ratchets only: never loosens the current stop.
   */
  function trail(o) {
    var entry = num(o.entry), initial = num(o.initialStop), best = num(o.best);
    var atr = num(o.atr), current = num(o.currentStop);
    if (!(entry > 0) || !(initial > 0) || initial === entry || !(best > 0)) return null;
    var long = String(o.side || 'BUY').toUpperCase() !== 'SELL';
    var sign = long ? 1 : -1;
    var r1 = Math.abs(entry - initial);
    var gained = sign * (best - entry) / r1;
    var stage = 0, label = 'Under 1R: hold the initial stop';
    var candidates = [initial];
    if (gained >= 1) { candidates.push(entry); stage = 1; label = '1R reached: move the stop to breakeven'; }
    if (gained >= 2 && atr > 0) {
      candidates.push(best - sign * 1.5 * atr);
      stage = 2; label = '2R reached: trail 1.5 x ATR under the best price';
    }
    var pick = long ? Math.max : Math.min;
    var stop = pick.apply(null, candidates);
    if (current > 0) stop = pick(stop, current);
    stop = Math.round(stop * 20) / 20;   // NSE tick size 0.05
    return {
      rGained: gained, stage: stage, label: label, recommendedStop: stop,
      rLocked: sign * (stop - entry) / r1,
      tighter: current > 0 ? (long ? stop > current + EPS : stop < current - EPS) : true
    };
  }

  return {
    RATES_AS_OF: RATES_AS_OF, BROKERS: BROKERS, DEFAULT_PLAN: DEFAULT_PLAN,
    inr: inr, plan: plan, segmentOf: segmentOf, istNow: istNow, dayLabel: dayLabel,
    charges: charges, tradeCharges: tradeCharges, breakevenExit: breakevenExit,
    sizePosition: sizePosition, rrAfterCosts: rrAfterCosts, rrFilter: rrFilter,
    journal: journal, breaker: breaker, gate: gate, trail: trail
  };
}));
