#!/usr/bin/env node
/**
 * Replays the live swing scanner on history (Node 20+, no installs).
 *
 *   node tools/backtest/scanner-signals.js <data-dir>
 *
 * Loads the real apps-script/*.gs code into a Node VM and calls
 * analyseSwingSymbol() (buy the 20-day high, sell the 3-month low) for every
 * stock on every past session, with exactly the bars the live scanner has
 * after that day's close: the period in CONFIG.DAILY_RANGE ('1y'). The rule's
 * position is rebuilt from those bars each day, as it is live.
 *
 * Reads <data-dir>/daily/*.csv (fetch-history.js) and writes
 * <data-dir>/signals/<SYMBOL>.json, aligned to the CSV rows:
 *   signal     SWING BUY | SWING SELL | HOLD | WATCH | AVOID (null while history is short)
 *   stop_frac  (close - stop) / close for a stop 2 x ATR(14) under the close
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { loadScanner } = require('./load-scanner');

function readCsv(file) {
  const lines = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).slice(1);
  return lines.map(line => {
    const [d, o, h, l, c, v] = line.split(',');
    return { d, t: new Date(d + 'T09:15:00+05:30'), o: +o, h: +h, l: +l, c: +c, v: +v };
  });
}

/** Months in a Yahoo range such as '6mo' or '1y'. */
function rangeMonths(range) {
  const m = /^(\d+)(mo|y)$/.exec(String(range));
  if (!m) throw new Error('unsupported DAILY_RANGE ' + range);
  return Number(m[1]) * (m[2] === 'y' ? 12 : 1);
}

/** Index of the first bar inside the `months` before bars[i] (Yahoo range). */
function windowStart(bars, i, from, months) {
  const cut = new Date(bars[i].d + 'T00:00:00Z');
  cut.setUTCMonth(cut.getUTCMonth() - months);
  const key = cut.toISOString().slice(0, 10);
  let j = from;
  while (j < i && bars[j].d <= key) j++;
  return j;
}

const dir = process.argv[2];
if (!dir) { console.error('usage: scanner-signals.js <data-dir>'); process.exit(2); }
const G = loadScanner();
const stopAtr = require('vm').runInContext('CONFIG.SWING_RULE.STOP_ATR', G);
const months = rangeMonths(require('vm').runInContext('CONFIG.DAILY_RANGE', G));
fs.mkdirSync(path.join(dir, 'signals'), { recursive: true });

const files = fs.readdirSync(path.join(dir, 'daily')).filter(f => f.endsWith('.csv') && f !== 'NIFTY.csv');
const summary = [];
for (const f of files) {
  const sym = f.replace(/\.csv$/, '');
  const bars = readCsv(path.join(dir, 'daily', f));
  const n = bars.length;
  const out = { symbol: sym, dates: bars.map(b => b.d), signal: Array(n).fill(null), stop_frac: Array(n).fill(null) };
  const counts = {};
  let from = 0;
  for (let i = 0; i < n; i++) {
    from = windowStart(bars, i, from, months);
    const r = G.analyseSwingSymbol(sym, sym, { bars: bars.slice(from, i + 1) }, null);
    if (!r) continue;
    out.signal[i] = r.signal;
    out.stop_frac[i] = r.indicators.atr > 0 ? stopAtr * r.indicators.atr / bars[i].c : null;
    counts[r.signal] = (counts[r.signal] || 0) + 1;
  }
  fs.writeFileSync(path.join(dir, 'signals', sym + '.json'), JSON.stringify(out));
  summary.push(sym + ': ' + Object.keys(counts).sort().map(k => k + ' ' + counts[k]).join(', '));
}
console.log(summary.join('\n'));
