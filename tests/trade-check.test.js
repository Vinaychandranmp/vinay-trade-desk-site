// Tests for website/trade-check.js (the NexTrade trade check), runnable with
// plain Node.js:
//
//   node tests/trade-check.test.js
//
// The reference answers in tests/fixtures/skills-golden.json come from the
// india-trading-skills scripts themselves (tests/make-skills-golden.py), so
// these checks prove the port gives the same charges, breakevens, sizes,
// circuit-breaker results and trailing stops. Ends with "ALL TRADE CHECK
// TESTS PASSED".
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const TC = require(path.join(__dirname, '..', 'website', 'trade-check.js'));
const golden = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'skills-golden.json'), 'utf8'));

const near = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol, what + ': ' + a + ' vs ' + b);

// ---- charges.py calculate() ----
const FIELDS = { brokerage: 'brokerage', stt: 'stt', exchange_txn: 'exchangeTxn', sebi_fee: 'sebiFee', ipft: 'ipft',
  stamp_duty: 'stampDuty', gst: 'gst', dp_charges: 'dpCharges', total_charges: 'totalCharges', gross_pnl: 'grossPnl', net_pnl: 'netPnl' };
golden.charges.forEach(g => {
  const r = TC.charges(g.segment, g.buy, g.sell, g.qty, g.broker_key);
  Object.keys(FIELDS).forEach(k => near(r[FIELDS[k]], g[k], 1e-9, g.broker_key + ' ' + g.segment + ' ' + g.buy + '/' + g.sell + ' ' + k));
});

// ---- charges.py breakeven_sell() / breakeven_buy_for_short() ----
golden.breakeven.forEach(g => {
  const px = TC.breakevenExit(g.side === 'short' ? 'SELL' : 'BUY', g.segment, g.entry, g.qty, g.broker);
  if (g.price == null) assert.strictEqual(px, null, 'no breakeven ' + JSON.stringify(g));
  else near(px, g.price, 1e-6, 'breakeven ' + JSON.stringify(g));
});

// ---- sizing: largest quantity whose loss at the stop (exact charges) fits the budget ----
golden.sizing.forEach(g => {
  const r = TC.sizePosition({
    plan: { capital: g.capital, riskPct: g.riskPct, maxAllocPct: g.maxAllocPct, leverage: g.leverage, broker: g.broker },
    entry: g.entry, stop: g.stop, segment: g.segment, lotSize: g.lotSize
  });
  assert.ok(r.ok, JSON.stringify(r));
  assert.strictEqual(r.qty, g.qty, 'size ' + JSON.stringify(g));
  if (g.lotSize) assert.strictEqual(r.lots, g.lots, 'whole lots ' + JSON.stringify(g));
  assert.ok(r.riskAmount <= g.capital * g.riskPct / (g.segment === 'intraday' ? g.leverage : 1) / 100 + 0.005, 'risk inside budget');
});
assert.strictEqual(TC.sizePosition({ entry: 100, stop: 102, segment: 'delivery' }).ok, false, 'no delivery shorts');
assert.match(TC.sizePosition({ entry: 100, stop: 100 }).error, /entry and a stop/);
const tiny = TC.sizePosition({ plan: { capital: 5000, riskPct: 0.5 }, entry: 2450, stop: 2380, segment: 'delivery' });
assert.strictEqual(tiny.qty, 0);
assert.match(tiny.notes.join(' '), /Even 1 share risks/);
// Options: premium turnover, whole lots.
assert.strictEqual(TC.segmentOf('OPTION'), 'options');
const oneLot = TC.sizePosition({ plan: { capital: 100000, riskPct: 1, broker: 'upstox' }, entry: 110, stop: 80, segment: 'options', lotSize: 65 });
assert.strictEqual(oneLot.qty, 0);
assert.match(oneLot.notes.join(' '), /Even 1 lot \(65\) risks/);
assert.throws(() => TC.charges('futures', 100, 101, 1, 'upstox'), /delivery, intraday or options/);

// ---- discipline.py breaker() ----
golden.breaker.forEach(g => {
  // Journal rows -> NexTrade trades (pnl given directly, so no exit price: net = the journal pnl).
  const trades = g.rows.map((row, i) => {
    const [date, exitDate, symbol, side, entry, stop, qty, pnl] = row;
    const closed = pnl !== '';
    return { id: 'T' + i, symbol, side: side === 'short' ? 'SELL' : 'BUY', type: 'SWING', entry, stopLoss: stop, qty,
      status: closed ? 'CLOSED' : 'OPEN', pnl: closed ? pnl : null, closedDate: closed ? (exitDate || date) : '', closedMs: i };
  });
  const now = new Date(g.asOf + 'T12:00:00+05:30');
  const b = TC.breaker(trades, { capital: g.capital, riskPct: g.riskPct }, now);
  assert.strictEqual(b.status, g.status, g.name + ': status');
  near(b.allowedRisk, g.allowed_risk, 1e-6, g.name + ': allowed risk');
  assert.strictEqual(b.losingStreak, g.losing_streak, g.name + ': streak');
  assert.strictEqual(b.reducedTradesLeft, g.reduced_trades_left, g.name + ': reduced trades left');
  near(b.openRisk, g.open_risk, 1e-6, g.name + ': open risk');
  g.periods.forEach((p, i) => {
    near(b.periods[i].realisedPnl, p.realised_pnl, 1e-6, g.name + ' ' + p.period);
    assert.strictEqual(b.periods[i].tripped, p.tripped, g.name + ' ' + p.period + ' tripped');
  });
});

// ---- risk.py trail() ----
golden.trail.forEach(g => {
  const t = TC.trail({ entry: g.entry, initialStop: g.stop, best: g.best, atr: g.atr, side: g.side === 'short' ? 'SELL' : 'BUY' });
  near(t.rGained, g.R_gained, 1e-9, 'trail R');
  near(t.recommendedStop, g.recommended_stop, 0.025 + 1e-9, 'trail stop (0.05 tick) ' + JSON.stringify(g));
});

// ---- reward:risk after costs ----
const rr = TC.rrAfterCosts({ plan: { broker: 'upstox' }, entry: 1450, stop: 1410, target: 1530, qty: 13, type: 'SWING' });
near(rr.rGross, 2, 1e-12, 'gross R:R');
assert.ok(rr.rNet < rr.rGross, 'costs lower the R:R');
const atT = TC.charges('delivery', 1450, 1530, 13, 'upstox').totalCharges;
const atS = TC.charges('delivery', 1450, 1410, 13, 'upstox').totalCharges;
near(rr.rNet, (80 * 13 - atT) / (40 * 13 + atS), 1e-12, 'net R:R formula');
near(rr.breakevenWinRatePct, 100 / (1 + rr.rNet), 1e-12, 'breakeven win rate');
assert.strictEqual(TC.rrFilter(0.9), 'Skip (below 1:1)');
assert.strictEqual(TC.rrFilter(2.4), 'Good');

// ---- the gate ----
const PLAN = { capital: 100000, riskPct: 1, broker: 'upstox' };
const MON_11AM = new Date('2026-12-21T11:00:00+05:30');
const calendar = { ok: true, today: '2026-12-21', isTradingDay: true, gapRisk: 'The market is shut 3 days (Fri 25 Dec to Sun 27 Dec).', resultsSeason: '' };
const uptrend = { ok: true, label: 'Confirmed uptrend', exposureCeilingPct: 100 };
let g = TC.gate({ plan: PLAN, type: 'SWING', side: 'BUY', entry: 1450, stop: 1410, target: 1550, qty: 13, trades: [], regime: uptrend, calendar, now: MON_11AM });
assert.strictEqual(g.verdict, 'PASS-WITH-WARNINGS', JSON.stringify(g.items));
assert.deepStrictEqual(g.warnings, ['event-risk'], 'only the Christmas long weekend');
assert.strictEqual(g.blocks.length, 0);
g = TC.gate({ plan: PLAN, type: 'SWING', side: 'BUY', entry: 1450, stop: 1410, target: 1550, qty: 40, trades: [], regime: uptrend, now: MON_11AM });
assert.ok(g.blocks.indexOf('risk-size') !== -1, 'too many shares for 1% risk');
assert.match(g.items.find(i => i.check === 'risk-size').detail, /Cut the quantity to 13/);
g = TC.gate({ plan: PLAN, type: 'SWING', side: 'BUY', entry: 1450, stop: 1410, target: 1480, qty: 10, now: MON_11AM });
assert.ok(g.blocks.indexOf('target') !== -1, 'R:R below 1 after costs');
g = TC.gate({ plan: PLAN, type: 'SWING', side: 'BUY', entry: 1450, target: 1550, qty: 10, now: MON_11AM });
assert.ok(g.blocks.indexOf('stop-loss') !== -1, 'no stop');
g = TC.gate({ plan: PLAN, type: 'SWING', side: 'SELL', entry: 1450, stop: 1480, target: 1380, qty: 5, now: MON_11AM });
assert.ok(g.blocks.indexOf('short-delivery') !== -1, 'swing shorts are not possible in cash');
g = TC.gate({ plan: PLAN, type: 'INTRADAY', side: 'BUY', entry: 1000, stop: 995, target: 1012, qty: 20, now: new Date('2026-12-21T15:05:00+05:30') });
assert.ok(g.blocks.indexOf('intraday-cutoff') !== -1, 'too late for intraday');
g = TC.gate({ plan: PLAN, type: 'SWING', side: 'BUY', entry: 1450, stop: 1410, target: 1550, qty: 13,
  regime: { ok: true, label: 'Correction', stance: 'Protect capital.' }, now: MON_11AM });
assert.strictEqual(g.items.find(i => i.check === 'regime').status, 'WARN', 'a long in a correction');
g = TC.gate({ plan: PLAN, type: 'INTRADAY', side: 'SELL', entry: 1000, stop: 1005, target: 988, qty: 20,
  regime: { ok: true, label: 'Correction' }, now: MON_11AM });
assert.strictEqual(g.items.find(i => i.check === 'regime').status, 'PASS', 'a short with the tide');
// Revenge window and loss limits come from today's closed trades.
const lossTrades = [{ id: 'L1', symbol: 'A', side: 'BUY', type: 'INTRADAY', entry: 100, qty: 100, stopLoss: 98, status: 'CLOSED',
  pnl: -2100, exitPrice: 79, closedDate: '2026-12-21', closedMs: MON_11AM.getTime() - 10 * 60000 }];
g = TC.gate({ plan: PLAN, type: 'INTRADAY', side: 'BUY', entry: 1000, stop: 995, target: 1012, qty: 20, trades: lossTrades, now: MON_11AM });
assert.ok(g.blocks.indexOf('revenge-window') !== -1, '10 min after a loss');
assert.ok(g.blocks.indexOf('circuit-breaker') !== -1, 'daily 2% limit hit (net of charges)');
assert.strictEqual(g.breaker.status, 'RED');
// A holiday today: orders go to the next session.
g = TC.gate({ plan: PLAN, type: 'SWING', side: 'BUY', entry: 1450, stop: 1410, target: 1550, qty: 13,
  calendar: { ok: true, today: '2026-12-25', isTradingDay: false, holidayName: 'Christmas', nextSessionLabel: 'Mon 28 Dec' },
  now: new Date('2026-12-25T11:00:00+05:30') });
assert.match(g.items.find(i => i.check === 'session').detail, /Christmas: the market is closed today.*Mon 28 Dec/);

// ---- journal: closed trades are judged net of charges ----
const j = TC.journal([{ id: 'X', symbol: 'X', side: 'BUY', type: 'SWING', entry: 100, qty: 10, status: 'CLOSED', pnl: 2, exitPrice: 100.2, closedDate: '2026-12-21' }], 'upstox');
assert.strictEqual(j[0].outcome, 'loss', 'a Rs 2 gross gain is a loss after Upstox delivery charges');

// Swing rule: no target, a trailing exit level instead.
g = TC.gate({ plan: PLAN, type: 'SWING', side: 'BUY', entry: 1450, stop: 1410, qty: 13, exitBelow: 1380, now: MON_11AM });
let exitItem = g.items.find(i => i.check === 'target');
assert.strictEqual(exitItem.status, 'PASS', 'an exit level counts as the exit plan');
assert.match(exitItem.detail, /daily close below Rs 1,380\.00 \(the 3-month low, which rises/);
assert.match(TC.gate({ plan: PLAN, type: 'SWING', side: 'BUY', entry: 1450, stop: 1410, qty: 13, exitBelow: 1380, exitName: '40-day low', now: MON_11AM })
  .items.find(i => i.check === 'target').detail, /the 40-day low/);
g = TC.gate({ plan: PLAN, type: 'SWING', side: 'BUY', entry: 1450, stop: 1410, qty: 13, now: MON_11AM });
assert.strictEqual(g.items.find(i => i.check === 'target').status, 'WARN', 'no target and no exit level still warns');

assert.strictEqual(TC.inr(1234567.5), 'Rs 12,34,567.50');
assert.strictEqual(TC.inr(-950, 0), '-Rs 950');
console.log('\nALL TRADE CHECK TESTS PASSED');
