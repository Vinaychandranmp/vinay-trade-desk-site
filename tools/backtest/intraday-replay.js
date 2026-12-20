#!/usr/bin/env node
/**
 * Replays the live INTRADAY scanner on the last ~60 sessions of 5-minute bars
 * (Yahoo's limit) and books every BUY / STRONG BUY / SELL / STRONG SELL as an
 * MIS trade with exact intraday charges (Node 20+, no installs).
 *
 *   node tools/backtest/intraday-replay.js <data-dir> [--broker upstox] [--capital 100000]
 *        [--slippage-bps 5] [--seeds 20] [--limit N] [--json out.json]
 *
 * Needs <data-dir>/intraday/*.json and <data-dir>/daily/*.csv (fetch-history.js --intraday).
 *
 * At every 5-minute close up to 14:30 IST, the real analyseSymbol() sees what it
 * sees live: the last 5 sessions of 5-minute bars (CONFIG.INTRADAY_RANGE '5d'),
 * 6 months of daily bars plus today's bar so far, and the real analyseMarket()
 * run on NIFTY's 5-minute and 3-month daily bars up to that moment. The clock
 * and market status are the replayed bar's, not the computer's.
 *
 * Trade rules (as Backtest.gs, which this replaces for intraday):
 *   fill at the next bar's open (+ slippage), stop and target at the scanner's
 *   distances from that fill; stop first if one bar touches both; a bar that
 *   opens past a level fills at its open; square-off at 15:15; one position per
 *   stock at a time; position = capital / price, whole shares.
 * Charges: website/trade-check.js (the trading-costs skill's rates, golden-tested).
 * Baseline: random bars where the scanner had a setup with risk:reward >= 1.5,
 * in the scanner's direction, with the same exits.
 *
 * About 60 sessions is a small sample: it can show that something does not
 * work; it cannot prove that it does. Educational analysis, not advice.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { loadScanner, override } = require('./load-scanner');
const TC = require('../../website/trade-check.js');

const IST = 5.5 * 3600e3;
const istDay = t => new Date(t + IST).toISOString().slice(0, 10);
const istMin = t => Math.floor(((t + IST) % 86400e3) / 60000);

function arg(name, dflt) {
  const i = process.argv.indexOf('--' + name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}

function readDaily(file) {
  return fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).slice(1).map(line => {
    const [d, o, h, l, c, v] = line.split(',');
    return { d, t: new Date(d + 'T15:30:00+05:30'), o: +o, h: +h, l: +l, c: +c, v: +v };
  });
}

function readIntraday(file) {
  const bars = JSON.parse(fs.readFileSync(file, 'utf8'))
    .filter(b => [b.o, b.h, b.l, b.c].every(x => x > 0))
    .map(b => ({ t: new Date(b.t), ms: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v || 0, d: istDay(b.t), m: istMin(b.t) }));
  const sessions = [];
  bars.forEach(b => {
    if (!sessions.length || sessions[sessions.length - 1].d !== b.d) sessions.push({ d: b.d, bars: [] });
    sessions[sessions.length - 1].bars.push(b);
  });
  return sessions;
}

function monthsBefore(d, months) {
  const x = new Date(d + 'T00:00:00Z');
  x.setUTCMonth(x.getUTCMonth() - months);
  return x.toISOString().slice(0, 10);
}

/** Daily bars the live feed would return during session `d`: `months` back, plus today so far. */
function dailyContext(daily, d, today) {
  const from = monthsBefore(d, 6);
  const rows = daily.filter(r => r.d > from && r.d < d);
  if (today.length) {
    rows.push({ d, t: today[0].t, o: today[0].o, h: Math.max(...today.map(b => b.h)), l: Math.min(...today.map(b => b.l)),
      c: today[today.length - 1].c, v: today.reduce((a, b) => a + b.v, 0) });
  }
  return rows;
}

const dir = process.argv[2];
if (!dir || dir.startsWith('--')) { console.error('usage: intraday-replay.js <data-dir> [options]'); process.exit(2); }
const broker = arg('broker', 'upstox');
const capital = Number(arg('capital', 100000));
const slip = Number(arg('slippage-bps', 5)) / 1e4;
const seeds = Number(arg('seeds', 20));
const jsonOut = arg('json', '');

const G = loadScanner();
const CFG = require('vm').runInContext('CONFIG', G);
const CUTOFF = CFG.MARKET.NO_NEW_ENTRY_AFTER, SQUARE_OFF = CFG.MARKET.SQUARE_OFF, MIN_RR = CFG.RISK.MIN_RISK_REWARD;
const clock = { min: 600 };
let indexInput = null;
override(G, 'nowMinutesIST', () => clock.min);
override(G, 'marketStatus', () => ({ state: clock.min > CUTOFF ? 'LATE' : 'OPEN', label: 'replay' }));
override(G, 'providerStatus_', () => ({ active: 'YAHOO', live: false }));
override(G, 'fetchIndex', () => indexInput);

// ---- NIFTY market object at every 5-minute close ----
const niftySessions = readIntraday(path.join(dir, 'intraday', 'NIFTY.json'));
const niftyDaily = readDaily(path.join(dir, 'daily', 'NIFTY.csv'));
const marketAt = new Map();
niftySessions.forEach((s, k) => {
  const prior = niftySessions.slice(Math.max(0, k - 4), k).flatMap(x => x.bars);
  const from3m = monthsBefore(s.d, 3);
  const base = niftyDaily.filter(r => r.d > from3m && r.d < s.d);
  s.bars.forEach((b, i) => {
    const today = s.bars.slice(0, i + 1);
    const win = prior.concat(today);
    indexInput = {
      intraday: { ok: true, bars: win, ltp: b.c },
      daily: { ok: true, bars: base.concat([{ t: today[0].t, o: today[0].o, h: Math.max(...today.map(x => x.h)), l: Math.min(...today.map(x => x.l)), c: b.c, v: 0 }]) }
    };
    marketAt.set(b.ms, G.analyseMarket());
  });
});
const niftyTimes = Array.from(marketAt.keys()).sort((a, b) => a - b);
function market(ms) {
  if (marketAt.has(ms)) return marketAt.get(ms);
  let lo = 0, hi = niftyTimes.length - 1, best = null;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (niftyTimes[mid] <= ms) { best = niftyTimes[mid]; lo = mid + 1; } else hi = mid - 1; }
  return best != null ? marketAt.get(best) : { ok: false };
}

// ---- Scanner setups at every eligible 5-minute close ----
const files = fs.readdirSync(path.join(dir, 'intraday')).filter(f => f.endsWith('.json') && f !== 'NIFTY.json')
  .slice(0, Number(arg('limit', 0)) || undefined);
const stocks = [];
for (const f of files) {
  const sym = f.replace(/\.json$/, '');
  const dailyFile = path.join(dir, 'daily', sym + '.csv');
  if (!fs.existsSync(dailyFile)) continue;
  const sessions = readIntraday(path.join(dir, 'intraday', f));
  const daily = readDaily(dailyFile);
  const setups = [];                               // per session: [{i, dir, label, score, risk, reward}]
  sessions.forEach((s, k) => {
    const prior = sessions.slice(Math.max(0, k - 4), k).flatMap(x => x.bars);
    const prevClose = k > 0 ? sessions[k - 1].bars[sessions[k - 1].bars.length - 1].c : null;
    const list = [];
    for (let i = 0; i < s.bars.length - 1; i++) {
      const b = s.bars[i];
      const closeMin = b.m + 5;
      if (closeMin > CUTOFF || s.bars[i + 1].m > CUTOFF) break;
      clock.min = closeMin;
      const today = s.bars.slice(0, i + 1);
      const day = { ok: true, bars: dailyContext(daily, s.d, today) };
      const r = G.analyseSymbol(sym, sym, { ok: true, bars: prior.concat(today), ltp: b.c, prevClose }, day, market(b.ms));
      if (!r || !(r.riskReward >= MIN_RR) || !(r.stopLoss > 0) || !(r.target > 0)) continue;
      list.push({ i, dir: r.direction === 'SHORT' ? -1 : 1, label: r.signal, score: r.score,
        risk: Math.abs(r.entry - r.stopLoss), reward: Math.abs(r.target - r.entry) });
    }
    setups.push(list);
  });
  stocks.push({ sym, sessions, setups });
}

// ---- Trade simulation ----
function trade(stock, k, setup) {
  const bars = stock.sessions[k].bars;
  const fillBar = bars[setup.i + 1];
  const sd = setup.dir;
  const entry = fillBar.o * (1 + sd * slip);
  const stop = entry - sd * setup.risk, target = entry + sd * setup.reward;
  let exitRef = null, reason = null, exitIdx = null;
  for (let j = setup.i + 1; j < bars.length; j++) {
    const b = bars[j];
    if (b.m >= SQUARE_OFF) { exitRef = b.o; reason = 'square-off'; exitIdx = j; break; }
    const first = j === setup.i + 1;                         // the fill bar cannot gap through its own levels
    const hitStop = sd === 1 ? b.l <= stop : b.h >= stop;
    const hitTarget = sd === 1 ? b.h >= target : b.l <= target;
    if (hitStop) { exitRef = !first && (sd === 1 ? b.o <= stop : b.o >= stop) ? b.o : stop; reason = 'stop'; exitIdx = j; break; }
    if (hitTarget) { exitRef = !first && (sd === 1 ? b.o >= target : b.o <= target) ? b.o : target; reason = 'target'; exitIdx = j; break; }
  }
  if (exitRef == null) { exitIdx = bars.length - 1; exitRef = bars[exitIdx].c; reason = 'session end'; }
  const exit = exitRef * (1 - sd * slip);
  const qty = Math.floor(capital / entry);
  if (qty < 1) return null;
  const ch = TC.tradeCharges(sd === 1 ? 'BUY' : 'SELL', 'intraday', entry, exit, qty, broker).totalCharges;
  const gross = sd * (exit - entry) * qty;
  const net = gross - ch;
  return { symbol: stock.sym, day: stock.sessions[k].d, entryMin: fillBar.m, dir: sd === 1 ? 'LONG' : 'SHORT', label: setup.label,
    score: setup.score, entry, exit, qty, reason, gross, charges: ch, net, riskInr: setup.risk * qty, r: net / (setup.risk * qty),
    minutes: (bars[exitIdx].m - fillBar.m), exitIdx };
}

function run(pick) {
  const out = [];
  stocks.forEach(stock => stock.setups.forEach((list, k) => {
    let busyUntil = -1;
    list.forEach(setup => {
      if (setup.i < busyUntil || !pick(setup, stock, k)) return;
      const t = trade(stock, k, setup);
      if (t) { out.push(t); busyUntil = t.exitIdx; }
    });
  }));
  return out;
}

function stats(trades) {
  const n = trades.length;
  if (!n) return { trades: 0 };
  const rs = trades.map(t => t.r);
  const mean = rs.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(rs.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, n - 1));
  const pos = rs.filter(r => r > 0).reduce((a, b) => a + b, 0), neg = -rs.filter(r => r < 0).reduce((a, b) => a + b, 0);
  const grossProfit = trades.reduce((a, t) => a + Math.max(0, t.gross), 0);
  const reasons = {};
  trades.forEach(t => { reasons[t.reason] = (reasons[t.reason] || 0) + 1; });
  return { trades: n, winRatePct: trades.filter(t => t.net > 0.005).length / n * 100, expectancyR: mean,
    tStat: sd ? mean / (sd / Math.sqrt(n)) : null, profitFactorR: neg ? pos / neg : null,
    grossExpectancyR: trades.reduce((a, t) => a + t.gross / t.riskInr, 0) / n,
    netPnl: trades.reduce((a, t) => a + t.net, 0), charges: trades.reduce((a, t) => a + t.charges, 0),
    chargesPctOfGrossProfit: grossProfit ? trades.reduce((a, t) => a + t.charges, 0) / grossProfit * 100 : null,
    avgMinutes: trades.reduce((a, t) => a + t.minutes, 0) / n, exits: reasons };
}

const f = (x, d = 2, s = '') => x == null || !isFinite(x) ? '-' : x.toFixed(d) + s;
const show = (label, s) => console.log('  ' + label.padEnd(30) + ' trades ' + String(s.trades).padStart(5) +
  '  win ' + f(s.winRatePct, 1, '%').padStart(6) + '  exp ' + f(s.expectancyR, 3, 'R').padStart(8) +
  '  before costs ' + f(s.grossExpectancyR, 3, 'R').padStart(8) + '  PF(R) ' + f(s.profitFactorR).padStart(5) + '  t ' + f(s.tStat, 1).padStart(5));

const isSignal = s => /^(STRONG )?(BUY|SELL)$/.test(s.label);
const scanner = run(isSignal);
const allDays = new Set(stocks.flatMap(s => s.sessions.map(x => x.d)));
const days = Array.from(allDays).sort();
const setupCount = stocks.reduce((a, s) => a + s.setups.reduce((b, l) => b + l.length, 0), 0);
const signalCount = stocks.reduce((a, s) => a + s.setups.reduce((b, l) => b + l.filter(isSignal).length, 0), 0);
const rate = signalCount / Math.max(1, setupCount);

console.log('NEXTRADE INTRADAY SCANNER | MIS on NSE via ' + TC.BROKERS[broker].name + ' | ' + TC.inr(capital) + ' per trade | slippage ' + (slip * 1e4) + ' bps');
console.log(days[0] + ' -> ' + days[days.length - 1] + ' | ' + days.length + ' sessions | ' + stocks.length +
  ' stocks | signal on a 5-minute close, fill next bar open | charges as of ' + TC.RATES_AS_OF);
console.log('\n1) EVERY SIGNAL THE APP SHOWED');
const all = stats(scanner);
show('all signals', all);
console.log('  avg hold ' + f(all.avgMinutes, 0) + ' min | charges ' + f(all.chargesPctOfGrossProfit, 0) + '% of gross profit | exits ' + JSON.stringify(all.exits) +
  ' | net ' + TC.inr(all.netPnl) + ' after ' + TC.inr(all.charges) + ' charges');
['STRONG BUY', 'BUY', 'SELL', 'STRONG SELL'].forEach(l => show(l, stats(scanner.filter(t => t.label === l))));
console.log('  by entry hour: ' + [9, 10, 11, 12, 13, 14].map(h => {
  const s = stats(scanner.filter(t => Math.floor(t.entryMin / 60) === h));
  return h + 'h ' + s.trades + ' tr ' + f(s.expectancyR, 2, 'R');
}).join('  '));
const byDay = days.map(d => scanner.filter(t => t.day === d).reduce((a, t) => a + t.r, 0));
console.log('  sessions with a net loss in R: ' + byDay.filter(x => x < 0).length + '/' + days.length +
  ' | best session ' + f(Math.max(...byDay), 1, 'R') + ' | worst ' + f(Math.min(...byDay), 1, 'R'));

console.log('\n2) BASELINE: random setup bars (risk:reward >= ' + MIN_RR + ', scanner direction), same exits, ' + seeds + ' seeds');
let seed = 1;
const rng = () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };
const rand = [];
for (let k = 1; k <= seeds; k++) { seed = k * 7919; rand.push(stats(run(() => rng() < rate))); }
const exps = rand.map(r => r.expectancyR).sort((a, b) => a - b);
console.log('  random expectancy: median ' + f(exps[Math.floor(exps.length / 2)], 3, 'R') + '  range ' + f(exps[0], 3) + ' .. ' + f(exps[exps.length - 1], 3) +
  'R | scanner ' + f(all.expectancyR, 3, 'R') + ': ' + exps.filter(e => e >= all.expectancyR).length + '/' + seeds + ' random runs did as well or better');

if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ all, byLabel: Object.fromEntries(['STRONG BUY', 'BUY', 'SELL', 'STRONG SELL'].map(l => [l, stats(scanner.filter(t => t.label === l))])),
  random: rand, sessions: days.length, stocks: stocks.length, trades: scanner }, null, 1));
console.log('\nAbout 60 sessions: enough to show a rule does not work, not to prove that it does.');
console.log('Educational analysis, not investment advice. A backtest describes the past, not your next trade.');
