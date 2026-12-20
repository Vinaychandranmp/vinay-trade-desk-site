#!/usr/bin/env node
/**
 * Replays the NIFTY option BUY calls (apps-script/Options.gs) on the last ~60
 * sessions of NIFTY 5-minute bars (Node 20+, no installs).
 *
 *   node tools/backtest/options-replay.js <data-dir> [--broker upstox] [--slippage 0.5]
 *        [--seeds 20] [--json out.json]
 *
 * Needs <data-dir>/intraday/NIFTY.json, <data-dir>/daily/NIFTY.csv (fetch-history.js
 * --intraday) and <data-dir>/daily/INDIAVIX.csv (date,open,high,low,close).
 *
 * At every 5-minute close up to 14:30 IST, the real analyseSymbol() runs on NIFTY in
 * index mode with what it sees live (5 sessions of 5-minute bars, 6 months of daily
 * bars, analyseMarket() at that moment). A BUY / STRONG BUY buys the at-the-money CE, a
 * SELL / STRONG SELL the at-the-money PE, of the nearest weekly expiry after today
 * (Tuesday, moved to the previous trading day for a holiday).
 *
 * OPTION PRICES ARE A MODEL, NOT HISTORY: Upstox sells expired-option candles only
 * with Upstox Plus, so each premium is Black-Scholes (Options.gs optBs_) at the
 * previous day's India VIX close. Real premiums carry skew, intraday IV changes and
 * wider spreads on fast days; treat the result as an estimate.
 *
 * Trade rules: fill at the next bar's open plus --slippage premium points; NIFTY's stop
 * and target at the scanner's distances from that open; stop first if one bar touches
 * both; a bar that opens past a level exits at its open; square-off at 15:15; one
 * position at a time; one lot (CONFIG.OPTIONS.LOT_SIZE). R = rupee loss if NIFTY hit
 * the stop at once, charges included. Charges: website/trade-check.js options segment.
 * Baseline: random bars where NIFTY had a setup with risk:reward >= 1.5, in its
 * direction, with the same exits.
 *
 * About 60 sessions is a small sample: it can show that something does not work; it
 * cannot prove that it does. Educational analysis, not advice.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { loadScanner, override } = require('./load-scanner');
const TC = require('../../website/trade-check.js');

const IST = 5.5 * 3600e3;
const istDay = t => new Date(t + IST).toISOString().slice(0, 10);
const istMin = t => Math.floor(((t + IST) % 86400e3) / 60000);

// NSE weekday trading holidays (fno-options-analysis options.py, verified to 31 Dec 2026).
const HOLIDAYS = new Set(['2026-01-15', '2026-01-26', '2026-03-03', '2026-03-26', '2026-03-31',
  '2026-04-03', '2026-04-14', '2026-05-01', '2026-05-28', '2026-06-26', '2026-09-14', '2026-10-02',
  '2026-10-20', '2026-11-10', '2026-11-24', '2026-12-25']);

function arg(name, dflt) {
  const i = process.argv.indexOf('--' + name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}
function readCsv(file) {
  return fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).slice(1).map(line => {
    const [d, o, h, l, c, v] = line.split(',');
    return { d, t: new Date(d + 'T15:30:00+05:30'), o: +o, h: +h, l: +l, c: +c, v: +v || 0 };
  });
}
function readIntraday(file) {
  const bars = JSON.parse(fs.readFileSync(file, 'utf8'))
    .filter(b => [b.o, b.h, b.l, b.c].every(x => x > 0))
    .map(b => ({ t: new Date(b.t), ms: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: 0, d: istDay(b.t), m: istMin(b.t) }));
  const sessions = [];
  bars.forEach(b => {
    if (!sessions.length || sessions[sessions.length - 1].d !== b.d) sessions.push({ d: b.d, bars: [] });
    sessions[sessions.length - 1].bars.push(b);
  });
  return sessions;
}
function addDays(ymd, n) { const x = new Date(ymd + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); }
function monthsBefore(ymd, months) { const x = new Date(ymd + 'T00:00:00Z'); x.setUTCMonth(x.getUTCMonth() - months); return x.toISOString().slice(0, 10); }
const weekday = ymd => new Date(ymd + 'T00:00:00Z').getUTCDay();          // 0 Sunday
const tradingDay = ymd => weekday(ymd) % 6 !== 0 && !HOLIDAYS.has(ymd);

/** NIFTY weekly expiries (Tuesday, or the trading day before a Tuesday holiday). */
function expiriesBetween(from, to) {
  const out = [];
  let d = from;
  while (weekday(d) !== 2) d = addDays(d, 1);
  for (; d <= to; d = addDays(d, 7)) {
    let e = d;
    while (!tradingDay(e)) e = addDays(e, -1);
    out.push(e);
  }
  return out;
}

const dir = process.argv[2];
if (!dir || dir.startsWith('--')) { console.error('usage: options-replay.js <data-dir> [options]'); process.exit(2); }
const broker = arg('broker', 'upstox');
const slip = Number(arg('slippage', 0.5));
const seeds = Number(arg('seeds', 20));
const jsonOut = arg('json', '');

const G = loadScanner();
const CFG = require('vm').runInContext('CONFIG', G);
const CUTOFF = CFG.MARKET.NO_NEW_ENTRY_AFTER, SQUARE_OFF = CFG.MARKET.SQUARE_OFF, MIN_RR = CFG.RISK.MIN_RISK_REWARD;
const LOT = CFG.OPTIONS.LOT_SIZE;
const clock = { min: 600 };
let indexInput = null;
override(G, 'nowMinutesIST', () => clock.min);
override(G, 'marketStatus', () => ({ state: clock.min > CUTOFF ? 'LATE' : 'OPEN', label: 'replay' }));
override(G, 'providerStatus_', () => ({ active: 'YAHOO', live: false }));
override(G, 'fetchIndex', () => indexInput);

const sessions = readIntraday(path.join(dir, 'intraday', 'NIFTY.json'));
const daily = readCsv(path.join(dir, 'daily', 'NIFTY.csv'));
const vix = readCsv(path.join(dir, 'daily', 'INDIAVIX.csv'));
const expiries = expiriesBetween(sessions[0].d, addDays(sessions[sessions.length - 1].d, 21));
const vixBefore = d => { let v = null; vix.forEach(r => { if (r.d < d) v = r.c; }); return v; };

/** Daily bars the live feed returns during session d: `months` back plus today so far. */
function dailyContext(d, today, months) {
  const from = monthsBefore(d, months);
  const rows = daily.filter(r => r.d > from && r.d < d);
  rows.push({ d, t: today[0].t, o: today[0].o, h: Math.max(...today.map(b => b.h)), l: Math.min(...today.map(b => b.l)),
    c: today[today.length - 1].c, v: 0 });
  return rows;
}

// ---- NIFTY setups at every eligible 5-minute close (index mode, and the plain stock scoring for comparison) ----
const setups = { index: [], plain: [] };
sessions.forEach((s, k) => {
  const prior = sessions.slice(Math.max(0, k - 4), k).flatMap(x => x.bars);
  const prevClose = k > 0 ? sessions[k - 1].bars[sessions[k - 1].bars.length - 1].c : null;
  const lists = { index: [], plain: [] };
  for (let i = 0; i < s.bars.length - 1; i++) {
    const b = s.bars[i];
    const closeMin = b.m + 5;
    if (closeMin > CUTOFF || s.bars[i + 1].m > CUTOFF) break;
    clock.min = closeMin;
    const today = s.bars.slice(0, i + 1);
    const win = prior.concat(today);
    indexInput = { intraday: { ok: true, bars: win, ltp: b.c }, daily: { ok: true, bars: dailyContext(s.d, today, 3) } };
    const market = G.analyseMarket();
    const day = { ok: true, bars: dailyContext(s.d, today, 6) };
    for (const mode of ['index', 'plain']) {
      const r = G.analyseSymbol('NIFTY', 'NIFTY 50', { ok: true, bars: win, ltp: b.c, prevClose }, day, market, { index: mode === 'index' });
      if (!r || !(r.riskReward >= MIN_RR) || !(r.stopLoss > 0) || !(r.target > 0)) continue;
      lists[mode].push({ i, dir: r.direction === 'SHORT' ? -1 : 1, label: r.signal, score: r.score,
        risk: Math.abs(r.entry - r.stopLoss), reward: Math.abs(r.target - r.entry) });
    }
  }
  setups.index.push(lists.index);
  setups.plain.push(lists.plain);
});

// ---- Trade simulation on modelled premiums ----
function trade(k, setup) {
  const s = sessions[k];
  const bars = s.bars;
  const fill = bars[setup.i + 1];
  const sd = setup.dir, kind = sd === 1 ? 'CE' : 'PE';
  const expiry = G.optPickExpiry_(expiries, s.d);
  const iv = vixBefore(s.d) / 100;
  if (!expiry || !(iv > 0)) return null;
  const S0 = fill.o, K = G.optAtmStrike_(S0);
  const prem = (spot, ms) => G.optBs_(spot, K, G.optYears_(expiry, ms), iv, kind).price;
  const entry = prem(S0, fill.ms) + slip;
  const stopIdx = S0 - sd * setup.risk, targetIdx = S0 + sd * setup.reward;
  let exitIdx = null, exitAt = null, reason = null, exitMs = null;
  for (let j = setup.i + 1; j < bars.length; j++) {
    const b = bars[j];
    if (b.m >= SQUARE_OFF) { exitAt = b.o; reason = 'square-off'; exitIdx = j; exitMs = b.ms; break; }
    const first = j === setup.i + 1;
    const hitStop = sd === 1 ? b.l <= stopIdx : b.h >= stopIdx;
    const hitTarget = sd === 1 ? b.h >= targetIdx : b.l <= targetIdx;
    if (hitStop) { exitAt = !first && (sd === 1 ? b.o <= stopIdx : b.o >= stopIdx) ? b.o : stopIdx; reason = 'stop'; exitIdx = j; exitMs = b.ms + 150e3; break; }
    if (hitTarget) { exitAt = !first && (sd === 1 ? b.o >= targetIdx : b.o <= targetIdx) ? b.o : targetIdx; reason = 'target'; exitIdx = j; exitMs = b.ms + 150e3; break; }
  }
  if (exitAt == null) { exitIdx = bars.length - 1; exitAt = bars[exitIdx].c; reason = 'session end'; exitMs = bars[exitIdx].ms + 300e3; }
  const exit = Math.max(0.05, prem(exitAt, exitMs) - slip);
  const stopPrem = Math.max(0.05, prem(stopIdx, fill.ms) - slip);
  const ch = TC.charges('options', entry, exit, LOT, broker).totalCharges;
  const riskInr = (entry - stopPrem) * LOT + TC.charges('options', entry, stopPrem, LOT, broker).totalCharges;
  const gross = (exit - entry) * LOT;
  const net = gross - ch;
  const daysToExpiry = Math.round((Date.parse(expiry + 'T00:00:00Z') - Date.parse(s.d + 'T00:00:00Z')) / 864e5);
  return { day: s.d, entryMin: fill.m, kind, label: setup.label, expiry, daysToExpiry, strike: K, iv,
    niftyEntry: S0, niftyExit: exitAt, entry, exit, stopPrem, reason, gross, charges: ch, net, riskInr, r: net / riskInr,
    indexR: sd * (exitAt - S0) / setup.risk, minutes: bars[exitIdx].m - fill.m, exitIdx };
}

function run(list, pick) {
  const out = [];
  list.forEach((daySetups, k) => {
    let busyUntil = -1;
    daySetups.forEach(setup => {
      if (setup.i < busyUntil || !pick(setup)) return;
      const t = trade(k, setup);
      if (t) { out.push(t); busyUntil = t.exitIdx; }
    });
  });
  return out;
}

function stats(trades) {
  const n = trades.length;
  if (!n) return { trades: 0 };
  const rs = trades.map(t => t.r);
  const mean = rs.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(rs.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, n - 1));
  const pos = rs.filter(r => r > 0).reduce((a, b) => a + b, 0), neg = -rs.filter(r => r < 0).reduce((a, b) => a + b, 0);
  const reasons = {};
  trades.forEach(t => { reasons[t.reason] = (reasons[t.reason] || 0) + 1; });
  const sorted = trades.map(t => t.riskInr).sort((a, b) => a - b);
  return { trades: n, winRatePct: trades.filter(t => t.net > 0.005).length / n * 100, expectancyR: mean,
    tStat: sd ? mean / (sd / Math.sqrt(n)) : null, profitFactorR: neg ? pos / neg : null,
    indexR: trades.reduce((a, t) => a + t.indexR, 0) / n,
    grossR: trades.reduce((a, t) => a + t.gross / t.riskInr, 0) / n,
    netPnl: trades.reduce((a, t) => a + t.net, 0), charges: trades.reduce((a, t) => a + t.charges, 0),
    avgNetPerTrade: trades.reduce((a, t) => a + t.net, 0) / n, medianRiskPerLot: sorted[Math.floor(n / 2)],
    avgPremium: trades.reduce((a, t) => a + t.entry, 0) / n, avgMinutes: trades.reduce((a, t) => a + t.minutes, 0) / n, exits: reasons };
}

const f = (x, d = 2, s = '') => x == null || !isFinite(x) ? '-' : x.toFixed(d) + s;
const show = (label, s) => console.log('  ' + label.padEnd(30) + ' trades ' + String(s.trades).padStart(4) +
  '  win ' + f(s.winRatePct, 1, '%').padStart(6) + '  exp ' + f(s.expectancyR, 3, 'R').padStart(8) +
  '  before costs ' + f(s.grossR, 3, 'R').padStart(8) + '  NIFTY move ' + f(s.indexR, 3, 'R').padStart(8) +
  '  PF(R) ' + f(s.profitFactorR).padStart(5) + '  t ' + f(s.tStat, 1).padStart(5));

const isSignal = s => /^(STRONG )?(BUY|SELL)$/.test(s.label);
const calls = run(setups.index, isSignal);
const plain = run(setups.plain, isSignal);
const days = sessions.map(s => s.d);

console.log('NEXTRADE NIFTY OPTION BUY CALLS | 1 lot (' + LOT + ') | ' + TC.BROKERS[broker].name + ' charges | slippage ' + slip + ' premium points a side');
console.log(days[0] + ' -> ' + days[days.length - 1] + ' | ' + days.length + ' sessions | signal on a 5-minute close, fill next bar open | ' +
  'premiums MODELLED (Black-Scholes at the previous India VIX close) | charges as of ' + TC.RATES_AS_OF);
console.log('\n1) EVERY OPTION CALL THE APP WOULD HAVE SHOWN (NIFTY scored in index mode)');
const all = stats(calls);
show('all calls', all);
console.log('  avg premium ' + f(all.avgPremium, 1) + ' | median risk per lot ' + TC.inr(all.medianRiskPerLot, 0) + ' | avg hold ' + f(all.avgMinutes, 0) +
  ' min | exits ' + JSON.stringify(all.exits) + ' | net ' + TC.inr(all.netPnl, 0) + ' after ' + TC.inr(all.charges, 0) + ' charges (' + TC.inr(all.avgNetPerTrade, 0) + ' a trade)');
['STRONG BUY', 'BUY', 'SELL', 'STRONG SELL'].forEach(l => show(l + ' -> ' + (/BUY/.test(l) ? 'CE' : 'PE'), stats(calls.filter(t => t.label === l))));
[[1, 1, '1 day to expiry'], [2, 3, '2-3 days to expiry'], [4, 9, '4+ days to expiry']].forEach(([a, b, l]) =>
  show(l, stats(calls.filter(t => t.daysToExpiry >= a && t.daysToExpiry <= b))));
const byDay = days.map(d => calls.filter(t => t.day === d).reduce((a, t) => a + t.net, 0));
console.log('  sessions with a call: ' + byDay.filter((x, i) => calls.some(t => t.day === days[i])).length + '/' + days.length +
  ' | sessions with a net loss: ' + byDay.filter(x => x < 0).length + ' | best ' + TC.inr(Math.max(...byDay), 0) + ' | worst ' + TC.inr(Math.min(...byDay), 0));

console.log('\n2) SAME, WITH THE PLAIN STOCK SCORING (volume points missing, so fewer calls)');
show('all calls', stats(plain));

console.log('\n3) BASELINE: random NIFTY setup bars (risk:reward >= ' + MIN_RR + ', its direction), same exits, ' + seeds + ' seeds');
const setupCount = setups.index.reduce((a, l) => a + l.length, 0);
const rate = setups.index.reduce((a, l) => a + l.filter(isSignal).length, 0) / Math.max(1, setupCount);
let seed = 1;
const rng = () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };
const rand = [];
for (let k = 1; k <= seeds; k++) { seed = k * 7919; rand.push(stats(run(setups.index, () => rng() < rate))); }
const exps = rand.map(r => r.expectancyR).filter(x => x != null).sort((a, b) => a - b);
console.log('  random expectancy: median ' + f(exps[Math.floor(exps.length / 2)], 3, 'R') + '  range ' + f(exps[0], 3) + ' .. ' + f(exps[exps.length - 1], 3) +
  'R | calls ' + f(all.expectancyR, 3, 'R') + ': ' + exps.filter(e => e >= all.expectancyR).length + '/' + exps.length + ' random runs did as well or better');

if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ all, plain: stats(plain), random: rand, sessions: days.length, trades: calls }, null, 1));
console.log('\nModelled premiums and about 60 sessions: enough to show a rule does not work, not to prove that it does.');
console.log('Educational analysis, not investment advice. A backtest describes the past, not your next trade.');
