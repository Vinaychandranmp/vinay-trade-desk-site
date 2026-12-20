/**
 * Ipo.gs — IPOs: what is open now, the odds, and your own applications.
 *
 * Live data is NSE's public IPO data (open IPOs, upcoming IPOs, and per IPO
 * the lot size, prospectus link and consolidated NSE + BSE subscription by
 * category). NSE stalls requests from Google's servers, so Apps Script reads a
 * copy that a GitHub Actions job refreshes every 15 minutes on weekdays
 * (tools/fetch-ipo-board.js, .github/workflows/ipo-data.yml), published at
 * CONFIG.IPO_DATA_URL.
 *
 * Applying itself happens in your broker or UPI app (you must approve the UPI
 * mandate yourself), so the app opens your broker's IPO page and then records
 * and follows the application: APPLIED -> ALLOTTED / NOT_ALLOTTED / WITHDRAWN,
 * and ALLOTTED -> SOLD. Rows live in the MyIPOs sheet.
 *
 * Odds shown for each IPO:
 *   Allotment  about 1 / (retail subscription). When the retail portion is
 *              oversubscribed, SEBI rules allot one minimum lot per winning
 *              applicant by lottery, so the chance per application is roughly
 *              lots available / applications. 1/times is a slightly
 *              conservative estimate of that.
 *   Profit     the share of past mainboard IPOs with a similar FINAL
 *              subscription that opened above the issue price, plus their
 *              typical listing gain (IpoModel.gs, built by
 *              tools/build-ipo-model.js). Not a guarantee: no model can tell
 *              the exact listing price.
 */

var IPO_BOARD_CACHE_ = 'ipo_board_v2';

var MI_HEADER_ = [
  'Id', 'AddedAt', 'Symbol', 'Company', 'Segment', 'PriceLow', 'PriceHigh',
  'BidPrice', 'LotSize', 'Lots', 'Amount', 'CloseDate', 'AllotmentDate',
  'ListingDate', 'Status', 'StatusAt', 'SharesAllotted', 'AllotPrice',
  'SellPrice', 'PnL', 'Notes', 'Reminded'
];
var MI_COL = {};
MI_HEADER_.forEach(function (name, i) { MI_COL[name] = i + 1; });

var IPO_STATUSES_ = ['APPLIED', 'ALLOTTED', 'NOT_ALLOTTED', 'WITHDRAWN', 'SOLD'];

// =====================================================================
// Live IPO board (public, read-only)
// =====================================================================

/** Open, closed-but-not-listed and upcoming IPOs with lot size, subscription and odds. Cached 5 min. */
function getIpoBoard_(forceRefresh) {
  const cache = CacheService.getScriptCache();
  if (!forceRefresh) {
    const hit = cache.get(IPO_BOARD_CACHE_);
    if (hit) {
      try {
        const parsed = JSON.parse(hit);
        parsed.fromCache = true;
        return parsed;
      } catch (e) { /* rebuild */ }
    }
  }

  const relay = fetchIpoRelay_();
  const today = istDate_(new Date());
  const seen = {};
  const issues = [];
  relay.current.concat(relay.upcoming).forEach(function (raw) {
    const issue = normaliseIpo_(raw, today);
    if (!issue || seen[issue.symbol]) return;
    seen[issue.symbol] = true;
    const detail = relay.details && relay.details[issue.symbol];
    if (detail) {
      try { applyIpoDetail_(issue, detail); } catch (e) { /* the card still shows the basics */ }
    }
    addIpoOdds_(issue);
    issues.push(issue);
  });

  const order = { OPEN: 0, CLOSED: 1, UPCOMING: 2 };
  issues.sort(function (a, b) {
    return (order[a.status] - order[b.status]) ||
      String(a.status === 'UPCOMING' ? a.openDate : a.closeDate)
        .localeCompare(String(b.status === 'UPCOMING' ? b.openDate : b.closeDate));
  });

  const fetchedAt = asDate_(relay.fetchedAt);
  const board = {
    ok: true,
    generatedAt: Utilities.formatDate(new Date(), 'Asia/Kolkata', 'dd MMM yyyy, HH:mm'),
    dataAsOf: istLabel_(fetchedAt),
    dataAgeMin: fetchedAt ? Math.round((Date.now() - fetchedAt.getTime()) / 60000) : null,
    today: today,
    issues: issues,
    model: ipoModelInfo_()
  };
  try { cache.put(IPO_BOARD_CACHE_, JSON.stringify(board), 300); } catch (e) { /* optional */ }
  return board;
}

/** The relay file published by GitHub Actions (see the header of this file). */
function fetchIpoRelay_() {
  const base = String(CONFIG.IPO_DATA_URL || '').trim();
  if (!base) throw new Error('CONFIG.IPO_DATA_URL is empty, so there is no IPO data source.');
  // A per-minute query string gets past GitHub's 5-minute CDN cache.
  const res = UrlFetchApp.fetch(base + '?t=' + Math.floor(Date.now() / 60000),
    { muteHttpExceptions: true, followRedirects: true });
  const code = res.getResponseCode();
  if (code === 404) {
    throw new Error('IPO data is not published yet. It comes from the GitHub Actions job ' +
      '"IPO data relay" (README > IPOs). Your own applications still work.');
  }
  if (code !== 200) throw new Error('Could not load IPO data (HTTP ' + code + '). Try again in a minute.');
  const json = JSON.parse(res.getContentText());
  if (!json || !Array.isArray(json.current) || !Array.isArray(json.upcoming)) {
    throw new Error('The IPO data file has an unexpected format.');
  }
  return json;
}

/** status: UPCOMING before bidding opens, OPEN while bidding, CLOSED after (until it drops off NSE's list). */
function normaliseIpo_(raw, today) {
  const symbol = String(raw.symbol || '').trim().toUpperCase();
  if (!symbol) return null;
  // "Rs.774 to Rs.819": numbers must start with a digit, or "Rs." reads as ".774".
  const prices = String(raw.issuePrice || '').match(/\d+(?:\.\d+)?/g) || [];
  const low = prices.length ? Number(prices[0]) : null;
  const high = prices.length ? Number(prices[prices.length - 1]) : null;
  const openDate = nseDateIso_(raw.issueStartDate);
  const closeDate = nseDateIso_(raw.issueEndDate);
  // Consolidated NSE + BSE subscription; SME IPOs trade on NSE alone, so NSE's
  // own figure (noOfTime) is the whole picture when the consolidated one is missing.
  let consolidated = Number(raw.noOfTotalMeantcons);
  if (!(consolidated > 0)) consolidated = Number(raw.noOfTime);
  today = today || istDate_(new Date());
  const status = openDate && today < openDate ? 'UPCOMING'
    : closeDate && today > closeDate ? 'CLOSED' : 'OPEN';
  return {
    symbol: symbol,
    company: String(raw.companyName || symbol).trim(),
    segment: ipoSegment_(raw.series),
    issueType: String(raw.issueType || '').trim(),
    priceLow: isFinite(low) ? low : null,
    priceHigh: isFinite(high) ? high : null,
    openDate: openDate,
    closeDate: closeDate,
    status: status,
    sessions: workingDaysBetween_(openDate, closeDate),
    session: status === 'OPEN' ? workingDaysBetween_(openDate, today) : 0,
    allotmentDate: closeDate ? addWorkingDays_(closeDate, 1) : '',
    listingDate: closeDate ? addWorkingDays_(closeDate, 3) : '',
    lotSize: null,
    subscription: {
      total: isFinite(consolidated) && consolidated > 0 ? round2_(consolidated) : null,
      retail: null, qib: null, nii: null
    },
    prospectusUrl: ''
  };
}

function applyIpoDetail_(issue, detail) {
  const info = (detail.issueInfo && detail.issueInfo.dataList) || [];
  info.forEach(function (row) {
    const title = String(row.title || '');
    const value = String(row.value || '');
    if (/^Bid Lot/i.test(title)) {
      const m = value.match(/\d[\d,]*/);
      if (m) issue.lotSize = Number(m[0].replace(/,/g, ''));
    } else if (/Red Herring Prospectus/i.test(title) && /^https:\/\//.test(value.trim())) {
      issue.prospectusUrl = value.trim();
    }
  });
  const cats = (detail.activeCat && detail.activeCat.dataList) || [];
  const times = function (re) {
    const row = cats.filter(function (r) { return re.test(String(r.category || '')); })[0];
    const v = row ? Number(row.noOfTotalMeant) : NaN;
    return isFinite(v) && v > 0 ? round2_(v) : null;
  };
  issue.subscription.total = times(/^Total/i) || issue.subscription.total;
  issue.subscription.retail = times(/Retail Individual/i);
  issue.subscription.qib = times(/^Qualified Institutional/i);
  issue.subscription.nii = times(/^Non Institutional Investors$/i);
}

function addIpoOdds_(issue) {
  issue.allotment = allotmentOdds_(issue.subscription.retail);
  issue.listing = listingOdds_(issue.segment, issue.subscription.total);
}

function allotmentOdds_(retailTimes) {
  if (retailTimes == null) return null;
  if (retailTimes <= 1) {
    return { pct: 100, oneIn: 1, text: 'Retail portion not fully subscribed yet: every valid bid would get shares' };
  }
  const oneIn = Math.round(retailTimes);
  return {
    pct: Math.round(1000 / retailTimes) / 10,
    oneIn: oneIn,
    text: 'About 1 in ' + oneIn + ' retail applicants gets a lot (lottery)'
  };
}

function listingOdds_(segment, totalTimes) {
  if (segment !== 'Mainboard' || totalTimes == null || typeof IPO_MODEL_ === 'undefined') return null;
  const band = (IPO_MODEL_.bands || []).filter(function (b) {
    return totalTimes >= b.minTimes && (b.maxTimes == null || totalTimes < b.maxTimes);
  })[0];
  if (!band || band.n < 10) return null;
  return {
    band: band.minTimes + (band.maxTimes == null ? '×+' : '–' + band.maxTimes + '×'),
    n: band.n,
    pctProfit: band.pctProfit,
    pctLoss: band.pctLoss,
    medianGainPct: band.medianGainPct,
    p25GainPct: band.p25GainPct,
    p75GainPct: band.p75GainPct,
    pctProfitAtClose: band.pctProfitAtClose
  };
}

function ipoModelInfo_() {
  if (typeof IPO_MODEL_ === 'undefined') return null;
  return {
    generatedAt: IPO_MODEL_.generatedAt,
    since: IPO_MODEL_.since,
    sample: IPO_MODEL_.sample,
    overall: IPO_MODEL_.overall
  };
}

function ipoSegment_(series) {
  const s = String(series || '').toUpperCase();
  if (s === 'EQ' || s === 'EQUITY') return 'Mainboard';  // the upcoming list says "Equity"
  if (s === 'SME' || s === 'SM' || s === 'ST') return 'SME';
  if (s === 'IV') return 'InvIT';
  if (s === 'RR') return 'REIT';
  return s || 'Other';
}

// =====================================================================
// My IPO applications (each user's own: users/{uid}/ipos/{id})
// =====================================================================

var IPO_ID_PATTERN_ = /^[A-Za-z0-9&._-]{1,150}$/;

function ipoAppPath_(uid, id) {
  return 'users/' + uid + '/ipos/' + id;
}

function ipoAppFromDoc_(doc) {
  const d = doc.data || {};
  return {
    path: doc.path,
    uid: fsUidOf_(doc.path),
    updateTime: doc.updateTime,
    id: String(d.id || doc.id),
    addedAt: asDate_(d.addedAt),
    symbol: String(d.symbol || '').trim().toUpperCase(),
    company: String(d.company || '').trim(),
    segment: String(d.segment || '').trim(),
    priceLow: asNumber_(d.priceLow),
    priceHigh: asNumber_(d.priceHigh),
    bidPrice: asNumber_(d.bidPrice),
    lotSize: asNumber_(d.lotSize),
    lots: asNumber_(d.lots),
    amount: asNumber_(d.amount),
    closeDate: dateText_(d.closeDate),
    allotmentDate: dateText_(d.allotmentDate),
    listingDate: dateText_(d.listingDate),
    status: String(d.status || 'APPLIED').trim().toUpperCase(),
    statusAt: asDate_(d.statusAt),
    sharesAllotted: asNumber_(d.sharesAllotted),
    allotPrice: asNumber_(d.allotPrice),
    sellPrice: asNumber_(d.sellPrice),
    pnl: asNumber_(d.pnl),
    notes: String(d.notes || ''),
    reminded: String(d.reminded || '')
  };
}

function readUserIpos_(uid) {
  return fsList_('users/' + uid + '/ipos').map(ipoAppFromDoc_).filter(function (a) { return a.id; });
}

function findUserIpo_(uid, id) {
  const appId = String(id || '').trim();
  if (!IPO_ID_PATTERN_.test(appId)) return null;
  const doc = fsGet_(ipoAppPath_(uid, appId));
  return doc ? ipoAppFromDoc_(doc) : null;
}

/** The admin's old MyIPOs sheet (migration only). */
function readMyIpos_(sheet) {
  if (sheet.getLastRow() < 2) return [];
  return sheet.getRange(2, 1, sheet.getLastRow() - 1, MI_HEADER_.length).getValues()
    .map(function (r, i) {
      const v = function (name) { return r[MI_COL[name] - 1]; };
      return {
        row: i + 2,
        id: String(v('Id') || '').trim(),
        addedAt: asDate_(v('AddedAt')),
        symbol: String(v('Symbol') || '').trim().toUpperCase(),
        company: String(v('Company') || '').trim(),
        segment: String(v('Segment') || '').trim(),
        priceLow: asNumber_(v('PriceLow')),
        priceHigh: asNumber_(v('PriceHigh')),
        bidPrice: asNumber_(v('BidPrice')),
        lotSize: asNumber_(v('LotSize')),
        lots: asNumber_(v('Lots')),
        amount: asNumber_(v('Amount')),
        closeDate: dateText_(v('CloseDate')),
        allotmentDate: dateText_(v('AllotmentDate')),
        listingDate: dateText_(v('ListingDate')),
        status: String(v('Status') || 'APPLIED').trim().toUpperCase(),
        statusAt: asDate_(v('StatusAt')),
        sharesAllotted: asNumber_(v('SharesAllotted')),
        allotPrice: asNumber_(v('AllotPrice')),
        sellPrice: asNumber_(v('SellPrice')),
        pnl: asNumber_(v('PnL')),
        notes: String(v('Notes') || ''),
        reminded: String(v('Reminded') || '')
      };
    })
    .filter(function (a) { return a.id; });
}

function api_listMyIpos_(ctx) {
  const apps = readUserIpos_(ctx.uid);
  const today = istDate_(new Date());

  // Current price for allotted shares that have listed.
  const held = apps.filter(function (a) {
    return a.status === 'ALLOTTED' && a.listingDate && a.listingDate <= today;
  });
  let quotes = {};
  if (held.length) {
    try {
      quotes = fetchIntradayBatch(held.map(function (a) { return a.symbol; })
        .filter(function (s, i, all) { return all.indexOf(s) === i; }));
    } catch (e) { quotes = {}; }
  }

  let allotted = 0, notAllotted = 0, pending = 0, realised = 0, unrealised = 0;
  const out = apps.map(function (a) {
    const q = quotes[a.symbol];
    const ltp = q && q.ltp != null ? roundPrice(q.ltp) : null;
    const cost = a.allotPrice || a.bidPrice || a.priceHigh;
    let pnl = null;
    if (a.status === 'SOLD') pnl = a.pnl;
    else if (a.status === 'ALLOTTED' && ltp != null && cost && a.sharesAllotted) {
      pnl = roundPrice((ltp - cost) * a.sharesAllotted);
    }
    if (a.status === 'ALLOTTED' || a.status === 'SOLD') allotted++;
    if (a.status === 'NOT_ALLOTTED') notAllotted++;
    if (a.status === 'APPLIED') pending++;
    if (a.status === 'SOLD' && pnl != null) realised += pnl;
    if (a.status === 'ALLOTTED' && pnl != null) unrealised += pnl;
    return {
      id: a.id, symbol: a.symbol, company: a.company || a.symbol, segment: a.segment,
      priceLow: a.priceLow, priceHigh: a.priceHigh, bidPrice: a.bidPrice,
      lotSize: a.lotSize, lots: a.lots, amount: a.amount,
      closeDate: a.closeDate, allotmentDate: a.allotmentDate, listingDate: a.listingDate,
      status: a.status, statusAt: istLabel_(a.statusAt), addedAt: istLabel_(a.addedAt),
      sharesAllotted: a.sharesAllotted, allotPrice: cost, sellPrice: a.sellPrice,
      ltp: ltp, pnl: pnl,
      pnlPct: pnl != null && cost && a.sharesAllotted ? round2_(pnl / (cost * a.sharesAllotted) * 100) : null,
      listed: !!(a.listingDate && a.listingDate <= today),
      resultDue: a.status === 'APPLIED' && !!a.allotmentDate && a.allotmentDate <= today,
      notes: a.notes
    };
  }).sort(function (x, y) {
    const rank = { APPLIED: 0, ALLOTTED: 1, SOLD: 2, NOT_ALLOTTED: 3, WITHDRAWN: 4 };
    const r = function (s) { return rank[s] != null ? rank[s] : 5; };
    return (r(x.status) - r(y.status)) || String(y.closeDate).localeCompare(String(x.closeDate));
  });

  const decided = allotted + notAllotted;
  return {
    ok: true,
    today: today,
    applications: out,
    summary: {
      total: out.length,
      pending: pending,
      allotted: allotted,
      notAllotted: notAllotted,
      yourAllotmentRatePct: decided ? Math.round(allotted / decided * 1000) / 10 : null,
      realisedPnl: roundPrice(realised),
      unrealisedPnl: roundPrice(unrealised)
    }
  };
}

/** Records an application: body {symbol, company, segment, priceLow, priceHigh, bidPrice, lotSize, lots, closeDate, notes}. */
function api_addMyIpo_(ctx, body) {
  const symbol = cleanSymbol_(body.symbol);
  if (!symbol || !/^[A-Z0-9&-]{1,25}$/.test(symbol)) return { ok: false, error: 'Enter the IPO symbol, for example APPLCONTNR.' };
  const lotSize = positiveNumber_(body.lotSize);
  const lots = positiveNumber_(body.lots);
  const bidPrice = positiveNumber_(body.bidPrice);
  if (lotSize == null || Math.round(lotSize) !== lotSize) return { ok: false, error: 'Enter the lot size (shares per lot).' };
  if (lots == null || Math.round(lots) !== lots) return { ok: false, error: 'Lots must be a whole number, 1 or more.' };
  if (bidPrice == null) return { ok: false, error: 'Enter the price you bid (the upper price for a cut-off bid).' };
  const closeDate = isoDateOrBlank_(body.closeDate);
  if (body.closeDate && !closeDate) return { ok: false, error: 'Closing date must look like 2026-12-21.' };

  const existing = readUserIpos_(ctx.uid).filter(function (a) {
    return a.symbol === symbol && a.status === 'APPLIED';
  })[0];
  if (existing) return { ok: false, error: 'You already marked ' + symbol + ' as applied. Edit that application instead.' };

  const now = new Date();
  const id = 'IPO' + Utilities.formatDate(now, 'Asia/Kolkata', 'yyyyMMddHHmmss') + '-' + symbol;
  fsSet_(ipoAppPath_(ctx.uid, id), {
    id: id,
    addedAt: now,
    symbol: symbol,
    company: String(body.company || symbol).trim().slice(0, 100),
    segment: String(body.segment || '').trim().slice(0, 20),
    priceLow: positiveNumber_(body.priceLow),
    priceHigh: positiveNumber_(body.priceHigh),
    bidPrice: bidPrice,
    lotSize: lotSize,
    lots: lots,
    amount: roundPrice(bidPrice * lotSize * lots),
    closeDate: closeDate,
    allotmentDate: closeDate ? addWorkingDays_(closeDate, 1) : '',
    listingDate: closeDate ? addWorkingDays_(closeDate, 3) : '',
    status: 'APPLIED',
    statusAt: now,
    sharesAllotted: null,
    allotPrice: null,
    sellPrice: null,
    pnl: null,
    notes: String(body.notes || '').trim().slice(0, 300),
    reminded: ''
  });
  return api_listMyIpos_(ctx);
}

/**
 * Status changes: body {id, change, sharesAllotted, allotPrice, sellPrice, lots, bidPrice, notes}
 *   change: allotted | notAllotted | withdrawn | sold | reopen | edit
 * ("change", not "action": every request's "action" already names the API call.)
 */
function api_updateMyIpo_(ctx, body) {
  const a = findUserIpo_(ctx.uid, body.id);
  if (!a) return { ok: false, error: 'That IPO application no longer exists.' };
  const now = new Date();
  let changes;
  switch (String(body.change || '')) {
    case 'allotted': {
      const shares = positiveNumber_(body.sharesAllotted) || a.lotSize;
      const price = positiveNumber_(body.allotPrice) || a.bidPrice || a.priceHigh;
      if (!shares || Math.round(shares) !== shares) return { ok: false, error: 'Enter how many shares were allotted.' };
      if (!price) return { ok: false, error: 'Enter the allotment price.' };
      changes = { status: 'ALLOTTED', statusAt: now, sharesAllotted: shares, allotPrice: price, sellPrice: null, pnl: null };
      break;
    }
    case 'notAllotted':
      changes = { status: 'NOT_ALLOTTED', statusAt: now, sharesAllotted: 0, pnl: null };
      break;
    case 'withdrawn':
      changes = { status: 'WITHDRAWN', statusAt: now };
      break;
    case 'sold': {
      if (a.status !== 'ALLOTTED') return { ok: false, error: 'Only allotted shares can be marked as sold.' };
      const sell = positiveNumber_(body.sellPrice);
      if (!sell) return { ok: false, error: 'Enter the price you sold at.' };
      const cost = a.allotPrice || a.bidPrice || a.priceHigh;
      changes = { status: 'SOLD', statusAt: now, sellPrice: sell, pnl: roundPrice((sell - cost) * (a.sharesAllotted || 0)) };
      break;
    }
    case 'reopen':
      changes = { status: 'APPLIED', statusAt: now, sharesAllotted: null, allotPrice: null, sellPrice: null, pnl: null };
      break;
    case 'edit': {
      if (a.status !== 'APPLIED') return { ok: false, error: 'Only applications still waiting for allotment can be edited.' };
      const lots = body.lots == null ? a.lots : positiveNumber_(body.lots);
      const bid = body.bidPrice == null ? a.bidPrice : positiveNumber_(body.bidPrice);
      if (!lots || Math.round(lots) !== lots) return { ok: false, error: 'Lots must be a whole number, 1 or more.' };
      if (!bid) return { ok: false, error: 'Enter the price you bid.' };
      changes = { lots: lots, bidPrice: bid, amount: roundPrice(bid * (a.lotSize || 0) * lots) };
      if (body.notes != null) changes.notes = String(body.notes).trim().slice(0, 300);
      break;
    }
    default:
      return { ok: false, error: 'Unknown IPO action.' };
  }
  fsSet_(a.path, changes, { merge: true });
  return api_listMyIpos_(ctx);
}

function api_deleteMyIpo_(ctx, body) {
  const a = findUserIpo_(ctx.uid, body.id);
  if (!a) return { ok: false, error: 'That IPO application no longer exists.' };
  fsDelete_(a.path);
  return api_listMyIpos_(ctx);
}

// =====================================================================
// Reminders (run from the My trades monitor, once a day in market hours)
// =====================================================================

/**
 * Sends each user one phone alert when an allotment result is due ("A") and
 * one on listing day for allotted shares ("L"). Cheap: runs once per day.
 */
function checkIpoReminders_() {
  const props = PropertiesService.getScriptProperties();
  const today = istDate_(new Date());
  if (props.getProperty('IPO_REMINDERS_DATE') === today) return { ok: true, skipped: true };
  props.setProperty('IPO_REMINDERS_DATE', today);

  const due = [];
  fsQueryGroup_('ipos', 'status', 'IN', ['APPLIED', 'ALLOTTED']).map(ipoAppFromDoc_).forEach(function (a) {
    if (!a.uid) return;
    if (a.status === 'APPLIED' && a.allotmentDate && a.allotmentDate <= today && a.reminded.indexOf('A') === -1) {
      due.push({ app: a, flag: 'A', message: {
        title: '📋 IPO allotment out: ' + (a.company || a.symbol),
        body: 'The allotment result for ' + a.symbol + ' should be out. Check your broker or the registrar, then mark it in the app: allotted or not allotted.',
        tag: 'ipo-' + a.id + '-A', kind: 'IPO_ALLOTMENT'
      } });
    }
    if (a.status === 'ALLOTTED' && a.listingDate === today && a.reminded.indexOf('L') === -1) {
      due.push({ app: a, flag: 'L', message: {
        title: '🔔 Listing today: ' + (a.company || a.symbol),
        body: a.symbol + ' lists today. You hold ' + (a.sharesAllotted || '?') + ' shares at ' +
          rupees_(a.allotPrice || a.bidPrice) + '. Mark it sold in the app if you sell.',
        tag: 'ipo-' + a.id + '-L', kind: 'IPO_LISTING'
      } });
    }
  });

  const profiles = {};
  let sent = 0;
  due.forEach(function (d) {
    if (!(d.app.uid in profiles)) profiles[d.app.uid] = loadProfile_(d.app.uid);
    const delivery = notifyUser_(profiles[d.app.uid], d.message);
    if (delivery.delivered || !delivery.attempted) {
      fsSet_(d.app.path, { reminded: (d.app.reminded + d.flag).slice(0, 10) }, { merge: true });
      d.app.reminded += d.flag;
      if (delivery.delivered) sent++;
    }
  });
  return { ok: true, due: due.length, sent: sent };
}

// =====================================================================
// Date helpers (IST calendar dates as 'yyyy-MM-dd' strings)
// =====================================================================

function nseDateIso_(text) {
  const months = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 };
  const m = String(text || '').trim().match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
  if (!m || !months[m[2].toUpperCase()]) return '';
  return m[3] + '-' + pad2_(months[m[2].toUpperCase()]) + '-' + pad2_(Number(m[1]));
}

function isoDateOrBlank_(value) {
  if (value instanceof Date && !isNaN(value.getTime())) return istDate_(value);
  const s = String(value || '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : '';
}

function dateText_(value) {
  return isoDateOrBlank_(value);
}

/** Adds n exchange working days: weekdays that are not NSE trading holidays (Skills.gs). */
function addWorkingDays_(isoDate, n) {
  let hol = null;
  try { hol = nseHolidays_(); } catch (e) { hol = null; }
  const d = new Date(isoDate + 'T00:00:00Z');
  let added = 0;
  while (added < n) {
    d.setUTCDate(d.getUTCDate() + 1);
    const day = d.getUTCDay();
    const ymd = d.toISOString().slice(0, 10);
    if (day !== 0 && day !== 6 && !(hol && nseHolidayName_(ymd, hol))) added++;
  }
  return d.toISOString().slice(0, 10);
}

/** Working days from a to b inclusive (1 when a == b); 0 if either is missing. */
function workingDaysBetween_(a, b) {
  if (!a || !b || b < a) return 0;
  const d = new Date(a + 'T00:00:00Z');
  const end = new Date(b + 'T00:00:00Z');
  let count = 0;
  while (d <= end) {
    const day = d.getUTCDay();
    if (day !== 0 && day !== 6) count++;
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return count;
}
