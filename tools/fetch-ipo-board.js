#!/usr/bin/env node
/**
 * IPO data relay: copies NSE's public IPO data into one JSON file.
 *
 *   node tools/fetch-ipo-board.js [output.json]      (Node 20+, no installs)
 *
 * Why a relay: NSE stalls requests from Google's servers, so Apps Script cannot
 * read www.nseindia.in itself, and NSE's CORS rules stop browsers from reading
 * it too. GitHub Actions (.github/workflows/ipo-data.yml) runs this script every
 * 15 minutes on weekdays and publishes the file on the `ipo-data` branch;
 * Apps Script reads it from raw.githubusercontent.com (CONFIG.IPO_DATA_URL).
 *
 * The file holds NSE's raw lists plus, per IPO, only the detail rows the app
 * uses (lot size, prospectus link, consolidated category subscription).
 * All odds are worked out in Apps Script (Ipo.gs), not here.
 *
 * It also carries NSE's trading-holiday list (`holidays`, the raw
 * holiday-master answer) for the market calendar in Skills.gs. A failed
 * holiday fetch leaves it out; the IPO data is still published.
 */
'use strict';
const fs = require('fs');

const NSE = 'https://www.nseindia.in/api/';
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36',
  Accept: 'application/json,text/plain,*/*',
  'Accept-Language': 'en-US,en;q=0.9',
  Referer: 'https://www.nseindia.in/'
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function nse(path, tries) {
  let last = '';
  for (let a = 0; a < (tries || 3); a++) {
    try {
      const res = await fetch(NSE + path, { headers: HEADERS, signal: AbortSignal.timeout(20000) });
      if (res.status === 200) return await res.json();
      last = 'HTTP ' + res.status;
    } catch (e) {
      last = e.name === 'TimeoutError' ? 'timed out' : e.message;
    }
    await sleep(1500 * (a + 1));
  }
  throw new Error(path + ': ' + last);
}

function trimDetail(d) {
  const info = ((d && d.issueInfo && d.issueInfo.dataList) || [])
    .filter(r => /^Bid Lot|Red Herring Prospectus|^Price Range|^Issue Period/i.test(String(r.title || '')))
    .map(r => ({ title: r.title, value: r.value }));
  const cats = ((d && d.activeCat && d.activeCat.dataList) || [])
    .filter(r => r.category && r.srNo !== 'Sr.No.')
    .map(r => ({ category: r.category, noOfTotalMeant: r.noOfTotalMeant }));
  return { issueInfo: { dataList: info }, activeCat: { dataList: cats } };
}

(async () => {
  const out = process.argv[2] || 'ipo-board.json';
  const [current, upcoming] = await Promise.all([
    nse('ipo-current-issue'),
    nse('all-upcoming-issues?category=ipo')
  ]);
  if (!Array.isArray(current) || !Array.isArray(upcoming)) throw new Error('NSE returned an unexpected format');

  const symbols = Array.from(new Set(current.concat(upcoming)
    .map(i => String(i.symbol || '').trim().toUpperCase()).filter(Boolean)));
  const details = {};
  for (const symbol of symbols) {
    try {
      details[symbol] = trimDetail(await nse('ipo-detail?symbol=' + encodeURIComponent(symbol) + '&series=EQ', 2));
    } catch (e) {
      console.warn('detail skipped: ' + e.message);  // the card still shows the basics
    }
    await sleep(300);
  }

  let holidays = null;
  try {
    const h = await nse('holiday-master?type=trading', 2);
    if (h && Array.isArray(h.CM) && h.CM.length) holidays = { CM: h.CM.map(r => ({ tradingDate: r.tradingDate, description: r.description })) };
  } catch (e) {
    console.warn('holiday list skipped: ' + e.message);
  }

  const board = { source: 'NSE public IPO data via tools/fetch-ipo-board.js', fetchedAt: new Date().toISOString(),
    current, upcoming, details, holidays };
  fs.writeFileSync(out, JSON.stringify(board));
  console.log('Wrote ' + out + ': ' + current.length + ' open, ' + upcoming.length + ' upcoming, ' +
    Object.keys(details).length + ' details, ' + (holidays ? holidays.CM.length + ' holidays' : 'no holiday list'));
})().catch(e => { console.error('IPO relay failed: ' + e.message); process.exit(1); });
