#!/usr/bin/env node
/**
 * Builds the IPO listing-gain model used by the app (apps-script/IpoModel.gs).
 *
 *   node tools/build-ipo-model.js            (from the repository root, Node 20+)
 *
 * For every mainboard IPO listed on NSE since SINCE, it fetches:
 *   - the final consolidated (NSE + BSE) subscription from NSE's public IPO API
 *   - the listing-day open and close from Yahoo Finance daily candles
 * and then measures, per subscription band, how often the stock opened above
 * its issue price and how big the listing gain usually was.
 *
 * Outputs:
 *   apps-script/IpoModel.gs   the model constant the app reads (upload with clasp)
 *   tools/ipo-history.csv     the raw per-IPO data, for checking or other analysis
 *
 * Re-run it every few months so the model reflects the current market, then
 * upload and publish the Apps Script (see README > Deploying changes).
 */
'use strict';
const fs = require('fs');
const path = require('path');

const SINCE = process.env.IPO_MODEL_SINCE || '2023-01-01';
const NSE = 'https://www.nseindia.in/api/';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36';
const BANDS = [[0, 1], [1, 3], [3, 10], [10, 30], [30, 100], [100, Infinity]];
const ROOT = path.join(__dirname, '..');
const MONTHS = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function parseNseDate(s) {                      // "18-DEC-2026" -> Date (UTC midnight)
  const m = String(s || '').trim().match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
  if (!m) return null;
  const mon = MONTHS[m[2].toUpperCase()];
  return mon == null ? null : new Date(Date.UTC(+m[3], mon, +m[1]));
}

async function getJson(url, headers, tries) {
  for (let a = 0; a < (tries || 3); a++) {
    try {
      const res = await fetch(url, { headers: Object.assign({ 'User-Agent': UA, Accept: 'application/json' }, headers || {}) });
      if (res.status === 200) return await res.json();
      if (res.status === 404) return null;
    } catch (e) { /* retry */ }
    await sleep(1200 * (a + 1));
  }
  return null;
}

async function pool(items, size, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }));
  return out;
}

function categoryTimes(rows, re) {
  const r = (rows || []).find(x => re.test(String(x.category || '')));
  const v = r ? Number(r.noOfTotalMeant != null ? r.noOfTotalMeant : r.noOfTime) : NaN;
  return isFinite(v) ? v : null;
}

async function subscription(symbol) {
  const d = await getJson(NSE + 'ipo-detail?symbol=' + encodeURIComponent(symbol) + '&series=EQ', { Referer: 'https://www.nseindia.in/' });
  if (!d) return null;
  const cons = d.activeCat && d.activeCat.dataList;       // consolidated NSE + BSE
  const total = categoryTimes(cons, /^Total/i);
  const retail = categoryTimes(cons, /Retail Individual/i);
  return total == null ? null : { total, retail };
}

async function listingPrices(symbol, listingDate) {
  const p1 = Math.floor(listingDate.getTime() / 1000) - 3 * 86400;
  const p2 = p1 + 14 * 86400;
  const url = 'https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(symbol + '.NS') +
    '?period1=' + p1 + '&period2=' + p2 + '&interval=1d';
  const j = await getJson(url);
  const r = j && j.chart && j.chart.result && j.chart.result[0];
  const q = r && r.indicators && r.indicators.quote && r.indicators.quote[0];
  if (!r || !q || !r.timestamp) return null;
  for (let i = 0; i < r.timestamp.length; i++) {
    // First session on or after the listing date (IST date of the candle).
    const day = new Date((r.timestamp[i] + 19800) * 1000);
    const dayUtc = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate());
    if (dayUtc >= listingDate.getTime() && q.open[i] != null && q.close[i] != null) {
      return { open: q.open[i], close: q.close[i] };
    }
  }
  return null;
}

function quantile(sorted, p) {
  if (!sorted.length) return null;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx), hi = Math.ceil(idx);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function bandStats(rows) {
  const gains = rows.map(r => r.openGainPct).sort((a, b) => a - b);
  const n = gains.length;
  const r1 = v => (v == null ? null : Math.round(v * 10) / 10);
  return {
    n,
    pctProfit: n ? r1(rows.filter(r => r.openGainPct > 0).length / n * 100) : null,
    pctLoss: n ? r1(rows.filter(r => r.openGainPct < 0).length / n * 100) : null,
    medianGainPct: r1(quantile(gains, 0.5)),
    p25GainPct: r1(quantile(gains, 0.25)),
    p75GainPct: r1(quantile(gains, 0.75)),
    pctProfitAtClose: n ? r1(rows.filter(r => r.closeGainPct > 0).length / n * 100) : null
  };
}

(async () => {
  const since = new Date(SINCE + 'T00:00:00Z');
  const today = new Date();
  const past = await getJson(NSE + 'public-past-issues', { Referer: 'https://www.nseindia.in/' });
  if (!Array.isArray(past)) throw new Error('Could not download NSE past issues');

  const candidates = past.filter(p => p.securityType === 'Equity').map(p => ({
    symbol: String(p.symbol || '').trim(),
    company: String(p.company || p.companyName || '').trim(),
    issuePrice: Number(String(p.issuePrice || '').replace(/[^0-9.]/g, '')),
    listingDate: parseNseDate(p.listingDate)
  })).filter(p => p.symbol && p.issuePrice > 0 && p.listingDate && p.listingDate >= since && p.listingDate < today);
  console.log('Mainboard IPOs listed since ' + SINCE + ': ' + candidates.length);

  let done = 0;
  const rows = await pool(candidates, 3, async c => {
    const [sub, px] = await Promise.all([subscription(c.symbol), listingPrices(c.symbol, c.listingDate)]);
    if (++done % 25 === 0) console.log('  ' + done + '/' + candidates.length);
    await sleep(250);
    if (!sub || !px) return null;
    return Object.assign({}, c, {
      totalTimes: sub.total, retailTimes: sub.retail, listOpen: px.open, listClose: px.close,
      openGainPct: (px.open - c.issuePrice) / c.issuePrice * 100,
      closeGainPct: (px.close - c.issuePrice) / c.issuePrice * 100
    });
  });
  const data = rows.filter(Boolean);
  console.log('Usable (subscription + listing price found): ' + data.length);

  const model = {
    generatedAt: new Date().toISOString().slice(0, 10),
    source: 'NSE public IPO data (final consolidated subscription) + Yahoo listing-day candles',
    segment: 'Mainboard (NSE Equity) IPOs',
    since: SINCE,
    sample: data.length,
    overall: bandStats(data),
    bands: BANDS.map(([lo, hi]) => Object.assign({ minTimes: lo, maxTimes: hi === Infinity ? null : hi },
      bandStats(data.filter(r => r.totalTimes >= lo && r.totalTimes < hi))))
  };

  const gs = '/**\n * IpoModel.gs — GENERATED by tools/build-ipo-model.js on ' + model.generatedAt + '. Do not edit by hand;\n' +
    ' * re-run the script to refresh it. Listing-day outcomes of ' + model.sample + ' mainboard IPOs listed on NSE\n' +
    ' * since ' + SINCE + ', grouped by final consolidated subscription (times).\n */\n' +
    'var IPO_MODEL_ = ' + JSON.stringify(model, null, 2) + ';\n';
  fs.writeFileSync(path.join(ROOT, 'apps-script', 'IpoModel.gs'), gs);

  const header = 'symbol,company,listingDate,issuePrice,totalTimes,retailTimes,listOpen,listClose,openGainPct,closeGainPct';
  const csv = data.map(r => [r.symbol, '"' + r.company.replace(/"/g, '""') + '"', r.listingDate.toISOString().slice(0, 10), r.issuePrice,
    r.totalTimes.toFixed(2), r.retailTimes == null ? '' : r.retailTimes.toFixed(2), r.listOpen.toFixed(2), r.listClose.toFixed(2),
    r.openGainPct.toFixed(2), r.closeGainPct.toFixed(2)].join(','));
  fs.writeFileSync(path.join(__dirname, 'ipo-history.csv'), [header].concat(csv).join('\n') + '\n');

  console.log('\nOverall: ' + JSON.stringify(model.overall));
  model.bands.forEach(b => console.log((b.minTimes + '-' + (b.maxTimes == null ? '∞' : b.maxTimes) + 'x').padEnd(9) + JSON.stringify(b)));
  console.log('\nWrote apps-script/IpoModel.gs and tools/ipo-history.csv');
})().catch(e => { console.error('Failed: ' + e.message); process.exit(1); });
