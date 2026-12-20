#!/usr/bin/env node
/**
 * Downloads price history for the scanner backtest (Node 20+, no installs).
 *
 *   node tools/backtest/fetch-history.js <data-dir> [daily-range] [--intraday]
 *
 * Daily bars (default range 10y) for every stock in DEFAULT_UNIVERSE_
 * (apps-script/Setup.gs) plus NIFTY 50 (^NSEI), from the same Yahoo chart
 * feed the scanner reads. Written as <data-dir>/daily/<SYMBOL>.csv with
 * columns date,open,high,low,close,volume: raw traded prices, split-adjusted
 * by Yahoo, dividends not added back (the scanner sees the same bars).
 *
 * --intraday also saves the last ~60 days of 5-minute bars (Yahoo's limit)
 * to <data-dir>/intraday/<SYMBOL>.json for the intraday replay.
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const HEADERS = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36' };
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** The scanner's default stock list, read from Setup.gs so the two never drift. */
function universe() {
  const src = fs.readFileSync(path.join(ROOT, 'apps-script', 'Setup.gs'), 'utf8');
  const block = src.slice(src.indexOf('var DEFAULT_UNIVERSE_'), src.indexOf('];', src.indexOf('var DEFAULT_UNIVERSE_')));
  return Array.from(block.matchAll(/\['([^']+)',/g)).map(m => m[1]);
}

async function chart(ticker, interval, range) {
  const url = 'https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(ticker) +
    '?interval=' + interval + '&range=' + range + '&includePrePost=false&events=div%2Csplit';
  let last = '';
  for (let a = 0; a < 3; a++) {
    try {
      const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(30000) });
      if (res.status === 200) {
        const r = (await res.json()).chart.result[0];
        const q = r.indicators.quote[0];
        return (r.timestamp || []).map((t, i) => ({ t: t * 1000, o: q.open[i], h: q.high[i], l: q.low[i], c: q.close[i], v: q.volume[i] }))
          .filter(b => [b.o, b.h, b.l, b.c].every(x => x != null && x > 0));
      }
      last = 'HTTP ' + res.status;
    } catch (e) { last = e.message; }
    await sleep(1500 * (a + 1));
  }
  throw new Error(ticker + ': ' + last);
}

const istDate = ms => new Date(ms + 5.5 * 3600e3).toISOString().slice(0, 10);

(async () => {
  const dir = process.argv[2];
  if (!dir) { console.error('usage: fetch-history.js <data-dir> [daily-range] [--intraday]'); process.exit(2); }
  const range = process.argv[3] && !process.argv[3].startsWith('--') ? process.argv[3] : '10y';
  const intraday = process.argv.includes('--intraday');
  fs.mkdirSync(path.join(dir, 'daily'), { recursive: true });
  if (intraday) fs.mkdirSync(path.join(dir, 'intraday'), { recursive: true });

  const list = [['NIFTY', '^NSEI']].concat(universe().map(s => [s, s + '.NS']));
  const report = [];
  for (const [sym, ticker] of list) {
    try {
      const bars = await chart(ticker, '1d', range);
      const byDay = new Map();
      bars.forEach(b => byDay.set(istDate(b.t), b));      // one row per session (last wins)
      const rows = Array.from(byDay.entries()).sort((a, b) => a[0] < b[0] ? -1 : 1)
        .map(([d, b]) => [d, b.o, b.h, b.l, b.c, b.v || 0].join(','));
      fs.writeFileSync(path.join(dir, 'daily', sym + '.csv'), 'date,open,high,low,close,volume\n' + rows.join('\n') + '\n');
      let note = rows.length + ' days from ' + rows[0].slice(0, 10);
      if (intraday) {
        const five = await chart(ticker, '5m', '60d');
        fs.writeFileSync(path.join(dir, 'intraday', sym + '.json'), JSON.stringify(five));
        note += ', ' + five.length + ' five-minute bars';
      }
      report.push(sym + ': ' + note);
    } catch (e) {
      report.push(sym + ': FAILED ' + e.message);
    }
    await sleep(400);
  }
  console.log(report.join('\n'));
})();
