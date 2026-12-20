/**
 * Skills.gs: market regime, the NSE calendar, each user's trading plan and
 * the trailing-stop ladder.
 *
 * Ported from the india-trading-skills pack (MIT License, Copyright (c) 2026
 * Shubham Kumar):
 *   market-regime/scripts/regime.py      -> analyseRegime_() (distribution days,
 *       correction / rally attempt / follow-through cycle, trend and drawdown,
 *       0-100 risk score, regime label, exposure ceiling)
 *   event-calendar/scripts/events.py and fno-options-analysis/scripts/options.py
 *       -> marketCalendar_() (NSE holidays, NIFTY expiries, long weekends,
 *       SEBI LODR results seasons)
 *   position-sizing/scripts/risk.py trail -> trailStop_()
 *
 * The browser half (charges, sizing, the pre-trade gate) is website/trade-check.js.
 */

// ============================================================================
// NSE trading holidays
// ============================================================================

// Built-in list (NSE circular for 2026). Newer years come from NSE's own
// holiday feed; until NSE publishes a year, only the fixed-date holidays are known.
var NSE_HOLIDAYS_BUILT_IN_ = {
  '2026-01-15': 'Maharashtra municipal corporation elections',
  '2026-01-26': 'Republic Day',
  '2026-03-03': 'Holi',
  '2026-03-26': 'Shri Ram Navami',
  '2026-03-31': 'Shri Mahavir Jayanti',
  '2026-04-03': 'Good Friday',
  '2026-04-14': 'Dr. Baba Saheb Ambedkar Jayanti',
  '2026-05-01': 'Maharashtra Day',
  '2026-05-28': 'Bakri Id',
  '2026-06-26': 'Muharram',
  '2026-09-14': 'Ganesh Chaturthi',
  '2026-10-02': 'Mahatma Gandhi Jayanti',
  '2026-10-20': 'Dussehra',
  '2026-11-10': 'Diwali Balipratipada',
  '2026-11-24': 'Prakash Gurpurb Sri Guru Nanak Dev',
  '2026-12-25': 'Christmas'
};
var NSE_HOLIDAYS_BUILT_IN_UNTIL_ = '2026-12-31';
var NSE_FIXED_HOLIDAYS_ = {
  '01-26': 'Republic Day', '05-01': 'Maharashtra Day', '08-15': 'Independence Day',
  '10-02': 'Mahatma Gandhi Jayanti', '12-25': 'Christmas'
};
var NSE_HOLIDAY_PROP_ = 'NSE_HOLIDAYS_JSON';
var MONTH_NUM_ = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 };

/** { dates: {yyyy-mm-dd: name}, knownUntil, source } — built-in list merged with NSE's feed. */
function nseHolidays_() {
  const cache = CacheService.getScriptCache();
  const hit = cache.get('nse_holidays_v1');
  if (hit) {
    try { return JSON.parse(hit); } catch (e) { /* rebuild */ }
  }
  const props = PropertiesService.getScriptProperties();
  let saved = null;
  try { saved = JSON.parse(props.getProperty(NSE_HOLIDAY_PROP_) || 'null'); } catch (e) { saved = null; }

  // Refresh at most every 12 hours; a failure keeps the last good copy. The
  // attempt is marked before fetching, so a slow source is tried once an hour,
  // not on every request.
  const stale = !saved || !saved.fetchedAt || Date.now() - new Date(saved.fetchedAt).getTime() > 12 * 3600000;
  if (stale && !cache.get('nse_holidays_try')) {
    cache.put('nse_holidays_try', '1', 3600);
    const fresh = fetchNseHolidays_();
    if (fresh) {
      saved = fresh;
      try { props.setProperty(NSE_HOLIDAY_PROP_, JSON.stringify(saved)); } catch (e) { /* optional */ }
    }
  }

  const dates = Object.assign({}, NSE_HOLIDAYS_BUILT_IN_);
  let knownUntil = NSE_HOLIDAYS_BUILT_IN_UNTIL_;
  let source = 'built-in 2026 list';
  if (saved && saved.dates) {
    Object.keys(saved.dates).forEach(function (d) { dates[d] = saved.dates[d]; });
    if (saved.knownUntil && saved.knownUntil > knownUntil) knownUntil = saved.knownUntil;
    source = 'NSE holiday list';
  }
  const out = { dates: dates, knownUntil: knownUntil, source: source };
  try { cache.put('nse_holidays_v1', JSON.stringify(out), 6 * 3600); } catch (e) { /* optional */ }
  return out;
}

/**
 * NSE's capital-market (CM) trading holidays, or null if unavailable.
 * NSE stalls requests from Google's servers (no fetch timeout exists in Apps
 * Script), so the list comes from the GitHub Actions relay that already copies
 * NSE's IPO data (tools/fetch-ipo-board.js, `holidays` in CONFIG.IPO_DATA_URL).
 */
function fetchNseHolidays_() {
  const url = String(CONFIG.IPO_DATA_URL || '').trim();
  if (!url) return null;
  try {
    const resp = UrlFetchApp.fetch(url, { method: 'get', muteHttpExceptions: true, followRedirects: true });
    if (resp.getResponseCode() !== 200) {
      logLine('WARN', 'NSE holiday list: relay HTTP ' + resp.getResponseCode());
      return null;
    }
    const board = JSON.parse(resp.getContentText());
    return board && board.holidays ? parseNseHolidays_(board.holidays) : null;
  } catch (e) {
    logLine('WARN', 'NSE holiday list unavailable: ' + e);
    return null;
  }
}

/** { CM: [{tradingDate: '26-Jan-2027', description}] } -> { dates, knownUntil, fetchedAt }. */
function parseNseHolidays_(json) {
  const rows = json && (json.CM || json.cm);
  if (!Array.isArray(rows) || !rows.length) return null;
  const dates = {};
  let maxYear = 0;
  rows.forEach(function (r) {
    const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(String(r.tradingDate || '').trim());
    if (!m || !MONTH_NUM_[m[2]]) return;
    const ymd = m[3] + '-' + pad2_(MONTH_NUM_[m[2]]) + '-' + pad2_(Number(m[1]));
    dates[ymd] = String(r.description || 'Exchange holiday').trim();
    maxYear = Math.max(maxYear, Number(m[3]));
  });
  if (!maxYear) return null;
  return { dates: dates, knownUntil: maxYear + '-12-31', fetchedAt: new Date().toISOString() };
}

function pad2_(n) { return (n < 10 ? '0' : '') + n; }

function istYmd_(date) { return Utilities.formatDate(date || new Date(), 'Asia/Kolkata', 'yyyy-MM-dd'); }

function ymdAdd_(ymd, days) {
  const d = new Date(ymd + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** 0 = Monday ... 6 = Sunday. */
function ymdWeekday_(ymd) { return (new Date(ymd + 'T00:00:00Z').getUTCDay() + 6) % 7; }

function ymdLabel_(ymd) {
  const d = new Date(ymd + 'T00:00:00Z');
  return ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'][ymdWeekday_(ymd)] + ' ' + d.getUTCDate() + ' ' +
    ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()];
}

/** Holiday name for a weekday NSE is shut, else ''. */
function nseHolidayName_(ymd, hol) {
  hol = hol || nseHolidays_();
  if (hol.dates[ymd]) return hol.dates[ymd];
  if (ymd > hol.knownUntil) return NSE_FIXED_HOLIDAYS_[ymd.slice(5)] || '';
  return '';
}

function isNseTradingDay_(ymd, hol) {
  return ymdWeekday_(ymd) < 5 && !nseHolidayName_(ymd, hol);
}

function prevTradingDay_(ymd, hol) {
  let d = ymd;
  for (let i = 0; i < 15 && !isNseTradingDay_(d, hol); i++) d = ymdAdd_(d, -1);
  return d;
}

function nextTradingDay_(ymd, hol) {
  let d = ymdAdd_(ymd, 1);
  for (let i = 0; i < 15 && !isNseTradingDay_(d, hol); i++) d = ymdAdd_(d, 1);
  return d;
}

/** Last given weekday (0 = Monday) of a month. */
function lastWeekdayOfMonth_(year, month, weekday) {
  const last = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
  return ymdAdd_(last, -((ymdWeekday_(last) - weekday + 7) % 7));
}

/** Next NIFTY expiry on or after `from`: weekly on Tuesday, holiday-shifted to the previous session. */
function niftyExpiry_(from, hol) {
  let d = ymdAdd_(from, (1 - ymdWeekday_(from) + 7) % 7);
  for (let i = 0; i < 6; i++) {
    const e = prevTradingDay_(d, hol);
    if (e >= from) {
      const y = Number(d.slice(0, 4)), m = Number(d.slice(5, 7));
      const monthly = prevTradingDay_(lastWeekdayOfMonth_(y, m, 1), hol);
      return { date: e, label: ymdLabel_(e), type: e === monthly ? 'monthly' : 'weekly', shifted: e !== d };
    }
    d = ymdAdd_(d, 7);
  }
  return null;
}

/** SEBI LODR Reg 33 results windows: within 45 days of a quarter end, 60 days for Q4. */
function resultsSeason_(ymd) {
  const y = Number(ymd.slice(0, 4));
  const seasons = [
    { from: y + '-01-01', to: y + '-02-14', q: 'Oct-Dec quarter' },
    { from: y + '-04-01', to: y + '-05-30', q: 'Jan-Mar quarter (annual)' },
    { from: y + '-07-01', to: y + '-08-14', q: 'Apr-Jun quarter' },
    { from: y + '-10-01', to: y + '-11-14', q: 'Jul-Sep quarter' }
  ];
  for (let i = 0; i < seasons.length; i++) {
    if (ymd >= seasons[i].from && ymd <= seasons[i].to) {
      return 'Results season for the ' + seasons[i].q + ' runs until ' + ymdLabel_(seasons[i].to) + '.';
    }
  }
  return '';
}

/** Today's NSE calendar for the app: session, expiry, holidays and long weekends ahead. */
function marketCalendar_(now) {
  const hol = nseHolidays_();
  const today = istYmd_(now || new Date());
  const isTrading = isNseTradingDay_(today, hol);
  const holidayName = ymdWeekday_(today) < 5 ? nseHolidayName_(today, hol) : '';
  const next = nextTradingDay_(today, hol);
  const expiry = niftyExpiry_(today, hol);

  const upcoming = [];
  for (let d = ymdAdd_(today, 1); d <= ymdAdd_(today, 21); d = ymdAdd_(d, 1)) {
    const name = ymdWeekday_(d) < 5 ? nseHolidayName_(d, hol) : '';
    if (name) upcoming.push({ date: d, label: ymdLabel_(d), name: name, fixedOnly: d > hol.knownUntil });
  }

  // Next closure of 3+ days that includes an exchange holiday (a long weekend).
  let longBreak = null;
  for (let d = today; d <= ymdAdd_(today, 10) && !longBreak; d = ymdAdd_(d, 1)) {
    if (isNseTradingDay_(d, hol)) continue;
    let end = d, hasHoliday = false;
    while (!isNseTradingDay_(end, hol) && end <= ymdAdd_(d, 10)) {
      if (ymdWeekday_(end) < 5) hasHoliday = true;
      end = ymdAdd_(end, 1);
    }
    const last = ymdAdd_(end, -1);
    const days = Math.round((new Date(last + 'T00:00:00Z') - new Date(d + 'T00:00:00Z')) / 86400000) + 1;
    if (hasHoliday && days >= 2) longBreak = { from: d, to: last, days: days, label: ymdLabel_(d) + ' to ' + ymdLabel_(last) };
    d = last;
  }
  let gapRisk = '';
  if (longBreak && longBreak.from <= ymdAdd_(today, 7)) {
    gapRisk = 'The market is shut ' + longBreak.days + ' days (' + longBreak.label + ').';
  } else if (upcoming.length && upcoming[0].date <= ymdAdd_(today, 7)) {
    gapRisk = 'Market holiday on ' + upcoming[0].label + ' (' + upcoming[0].name + ').';
  }

  return {
    ok: true,
    today: today,
    todayLabel: ymdLabel_(today),
    isTradingDay: isTrading,
    holidayName: holidayName,
    nextSession: next,
    nextSessionLabel: ymdLabel_(next),
    expiry: expiry,
    expiryToday: expiry && expiry.date === today
      ? 'NIFTY ' + expiry.type + ' expiry today' + (expiry.type === 'monthly' ? ' (stock F&O too)' : '') : '',
    upcoming: upcoming.slice(0, 3),
    longBreak: longBreak,
    gapRisk: gapRisk,
    resultsSeason: resultsSeason_(today),
    holidaysKnownUntil: hol.knownUntil,
    holidaySource: hol.source,
    note: today > hol.knownUntil || ymdAdd_(today, 21) > hol.knownUntil
      ? 'NSE has not published its ' + (Number(hol.knownUntil.slice(0, 4)) + 1) +
        ' holiday list yet: only fixed-date holidays are known after ' + ymdLabel_(hol.knownUntil) + '.' : ''
  };
}

/** Exchange holiday today (weekday), '' otherwise. Never throws: market status must always answer. */
function nseHolidayToday_() {
  try {
    const today = istYmd_(new Date());
    return ymdWeekday_(today) < 5 ? nseHolidayName_(today) : '';
  } catch (e) {
    return '';
  }
}

// ============================================================================
// Market regime (market-regime/scripts/regime.py)
// ============================================================================

var REGIME_DEFAULTS_ = {
  ddPct: 0.2, ddWindow: 25, ddClearPct: 5.0, priceOnlyDdPct: 0.75,
  correctionPct: 5.0, ftdMinDay: 4, ftdFloor: 1.0, ftdCap: 2.0, ftdSigmaMult: 1.5,
  freshFtdSessions: 10, ftdWatchSessions: 25
};

/** NIFTY regime for the dashboard, cached for everyone (30 min in market hours, 3 h otherwise). */
function marketRegime_() {
  const cache = CacheService.getScriptCache();
  const hit = cache.get('regime_v1');
  if (hit) {
    try { return JSON.parse(hit); } catch (e) { /* recompute */ }
  }
  let out;
  try {
    out = computeMarketRegime_();
  } catch (e) {
    logLine('WARN', 'Market regime failed: ' + e);
    out = { ok: false, error: 'Market regime unavailable right now.' };
  }
  const open = ['OPEN', 'LATE'].indexOf(safeMarketStatus_().state) !== -1;
  try { cache.put('regime_v1', JSON.stringify(out), out.ok ? (open ? 1800 : 3 * 3600) : 600); } catch (e) { /* optional */ }
  return out;
}

function computeMarketRegime_() {
  const index = YahooProvider_.batch([CONFIG.INDEX.NIFTY], '1d', '2y', true)[CONFIG.INDEX.NIFTY];
  if (!index || !index.ok || !index.bars || index.bars.length < 30) {
    return { ok: false, error: 'NIFTY daily candles unavailable' + (index && index.error ? ' (' + index.error + ')' : '') };
  }
  let proxy = null;
  try { proxy = YahooProvider_.batch(['NIFTYBEES'], '1d', '2y', false).NIFTYBEES; } catch (e) { proxy = null; }

  const today = istYmd_(new Date());
  const status = safeMarketStatus_().state;
  const toRows = function (bars) {
    return bars.map(function (b) {
      return { date: istYmd_(b.t), open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v || 0 };
    });
  };
  let rows = toRows(index.bars);
  // Judge completed sessions only: today's bar is still forming until the close.
  if (rows.length && rows[rows.length - 1].date === today && status !== 'CLOSED') rows = rows.slice(0, -1);

  let mode = 'volume', volumeSource = 'own series';
  const notes = [];
  if (!regimeVolumeQuality_(rows).usable) {
    const merged = proxy && proxy.ok ? regimeAttachVolume_(rows, toRows(proxy.bars)) : null;
    if (merged && regimeVolumeQuality_(merged).usable) {
      rows = merged;
      volumeSource = 'NIFTYBEES ETF volume';
    } else {
      mode = 'price-only';
      volumeSource = 'none';
      notes.push('Price-only read: no usable NIFTY volume, so stricter price rules were used for distribution days.');
    }
  }
  const res = analyseRegime_(rows, mode);
  return Object.assign({ ok: true, volumeSource: volumeSource }, res, { notes: notes.concat(res.notes) });
}

function regimeVolumeQuality_(rows) {
  const tail = rows.slice(-250);
  let nonzero = 0;
  const distinct = {};
  tail.forEach(function (r) { if (r.volume > 0) { nonzero++; distinct[r.volume] = true; } });
  const pct = tail.length ? 100 * nonzero / tail.length : 0;
  return { nonzeroPct: pct, usable: pct >= 80 && Object.keys(distinct).length > 1 };
}

function regimeAttachVolume_(rows, volRows) {
  const byDay = {};
  volRows.forEach(function (r) { byDay[r.date] = r.volume; });
  return rows.map(function (r) { return Object.assign({}, r, { volume: Number(byDay[r.date] || 0) }); });
}

function regimeThinSessions_(rows) {
  const out = {};
  for (let i = 20; i < rows.length; i++) {
    const w = rows.slice(i - 20, i).map(function (r) { return r.volume; }).filter(function (v) { return v > 0; })
      .sort(function (a, b) { return a - b; });
    if (w.length && rows[i].volume > 0 && rows[i].volume < 0.4 * w[Math.floor(w.length / 2)]) out[i] = true;
  }
  return out;
}

function regimeVolUp_(rows, i, thin) {
  const a = rows[i - 1].volume, b = rows[i].volume;
  if (!a || !b || a <= 0 || b <= 0 || (thin && thin[i - 1])) return null;
  return b > a;
}

function regimeClosePosition_(r) {
  const rng = r.high - r.low;
  return rng <= 0 ? 0.5 : (r.close - r.low) / rng;
}

function regimeAutoFtdPct_(rows) {
  const c = rows.slice(-251).map(function (r) { return r.close; });
  const rets = [];
  for (let i = 1; i < c.length; i++) rets.push((c[i] / c[i - 1] - 1) * 100);
  if (rets.length < 20) return 1.2;
  const m = rets.reduce(function (s, x) { return s + x; }, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce(function (s, x) { return s + (x - m) * (x - m); }, 0) / (rets.length - 1));
  const D = REGIME_DEFAULTS_;
  return Math.round(Math.min(D.ftdCap, Math.max(D.ftdFloor, D.ftdSigmaMult * sd)) * 100) / 100;
}

function regimeDistribution_(rows, mode) {
  const D = REGIME_DEFAULTS_;
  const c = rows.map(function (r) { return r.close; });
  const t = rows.length - 1;
  const thin = mode === 'volume' ? regimeThinSessions_(rows) : {};
  const recs = [];
  let skipped = 0;
  for (let i = 1; i < rows.length; i++) {
    const chg = (c[i] / c[i - 1] - 1) * 100;
    let kind = null;
    if (mode === 'price-only') {
      if (chg <= -D.priceOnlyDdPct && regimeClosePosition_(rows[i]) <= 0.5) kind = 'distribution';
    } else if (chg <= -D.ddPct) {
      const up = regimeVolUp_(rows, i, thin);
      if (up == null) skipped++;
      else if (up) kind = 'distribution';
    }
    if (!kind) continue;
    const clearLevel = c[i] * (1 + D.ddClearPct / 100);
    let cleared = null;
    for (let j = i + 1; j <= t; j++) { if (c[j] >= clearLevel) { cleared = j; break; } }
    const age = t - i;
    const status = cleared != null ? 'cleared' : age >= D.ddWindow ? 'expired' : 'active';
    recs.push({ date: rows[i].date, changePct: Math.round(chg * 100) / 100, close: Math.round(c[i] * 100) / 100,
      age: age, status: status, sessionsLeft: status === 'active' ? Math.max(0, D.ddWindow - age) : 0,
      clearLevel: Math.round(clearLevel * 100) / 100 });
  }
  const active = recs.filter(function (r) { return r.status === 'active'; });
  const count = function (n) { return active.filter(function (r) { return r.age < n; }).length; };
  return { d5: count(5), d15: count(15), d25: count(D.ddWindow), active: active, skippedNoVolume: skipped, mode: mode };
}

function regimeFollowThrough_(rows, mode, ftdPct) {
  const D = REGIME_DEFAULTS_;
  const c = rows.map(function (r) { return r.close; });
  const lo = rows.map(function (r) { return r.low; });
  const thin = mode === 'volume' ? regimeThinSessions_(rows) : {};
  let state = 'uptrend', peakI = 0, lowI = null, day1I = null, ftdI = null;
  for (let i = 1; i < rows.length; i++) {
    const chg = (c[i] / c[i - 1] - 1) * 100;
    if (state === 'follow_through') {
      if (c[i] < lo[lowI]) { state = 'correction'; lowI = i; continue; }
      if (i - ftdI > D.ftdWatchSessions) state = 'uptrend';
    }
    if (state === 'uptrend' || state === 'follow_through') {
      if (c[i] > c[peakI]) peakI = i;
      if (c[i] <= c[peakI] * (1 - D.correctionPct / 100)) { state = 'correction'; lowI = i; }
      continue;
    }
    if (c[i] > c[peakI]) { state = 'uptrend'; peakI = i; continue; }
    if (state === 'correction') {
      if (lo[i] < lo[lowI]) lowI = i;
      if (chg > 0) { state = 'rally_attempt'; day1I = i; }
      continue;
    }
    // rally attempt
    if (lo[i] < lo[lowI]) { state = 'correction'; lowI = i; continue; }
    const day = i - day1I + 1;
    if (day < D.ftdMinDay || chg < ftdPct) continue;
    const ok = mode === 'price-only' ? regimeClosePosition_(rows[i]) >= 0.5 : regimeVolUp_(rows, i, thin) === true;
    if (ok) { state = 'follow_through'; ftdI = i; peakI = i; }
  }
  const t = rows.length - 1;
  const cur = { state: state, ftdPct: ftdPct, minDay: D.ftdMinDay, correctionPct: D.correctionPct,
    cyclePeak: Math.round(c[peakI] * 100) / 100, cyclePeakDate: rows[peakI].date,
    correctionTrigger: Math.round(c[peakI] * (1 - D.correctionPct / 100) * 100) / 100 };
  if (lowI != null && state !== 'uptrend') { cur.low = Math.round(lo[lowI] * 100) / 100; cur.lowDate = rows[lowI].date; }
  if (state === 'rally_attempt') {
    const day = t - day1I + 1;
    cur.rallyDay = day;
    cur.sessionsUntilWindow = Math.max(0, D.ftdMinDay - day - 1);
    cur.ftdCloseNeeded = Math.round(c[t] * (1 + ftdPct / 100) * 100) / 100;
  }
  if (state === 'follow_through') { cur.ftdDate = rows[ftdI].date; cur.sessionsSinceFtd = t - ftdI; }
  return cur;
}

function regimeSma_(values, n, at) {
  if (at - n + 1 < 0) return null;
  let s = 0;
  for (let i = at - n + 1; i <= at; i++) s += values[i];
  return s / n;
}

function regimeTrend_(rows) {
  const c = rows.map(function (r) { return r.close; });
  const t = rows.length - 1;
  const s50 = regimeSma_(c, 50, t), s200 = regimeSma_(c, 200, t);
  const s50Back = t >= 10 ? regimeSma_(c, 50, t - 10) : null;
  const yr = Math.min(rows.length, 252);
  let hiI = rows.length - yr, loI = rows.length - yr;
  for (let i = rows.length - yr; i <= t; i++) {
    if (rows[i].high > rows[hiI].high) hiI = i;
    if (rows[i].low < rows[loI].low) loI = i;
  }
  const pct = function (a, b) { return a == null || b == null ? null : Math.round((a / b - 1) * 10000) / 100; };
  const dd = pct(c[t], rows[hiI].high);
  const d = -(dd || 0);
  return {
    close: Math.round(c[t] * 100) / 100, sma50: s50 == null ? null : Math.round(s50 * 100) / 100,
    sma200: s200 == null ? null : Math.round(s200 * 100) / 100,
    vsSma50Pct: pct(c[t], s50), vsSma200Pct: pct(c[t], s200),
    sma50Slope: s50 != null && s50Back != null ? (s50 > s50Back ? 'rising' : 'falling') : null,
    goldenAlignment: s50 == null || s200 == null ? null : s50 > s200,
    high52w: Math.round(rows[hiI].high * 100) / 100, highDate: rows[hiI].date,
    drawdownPct: dd,
    depth: d < 3 ? 'at or near highs' : d < 5 ? 'pullback (3-5%)' : d < 10 ? 'correction (5-10%)'
      : d < 20 ? 'deep correction (10-20%)' : 'bear market (20%+)'
  };
}

function regimeRiskScore_(dist, trend, ftd) {
  const parts = { distribution: Math.min(35, Math.round(5 * dist.d25 + (dist.d5 >= 2 ? 5 : 0))) };
  let tp = 0;
  if (trend.vsSma50Pct != null && trend.vsSma50Pct < 0) tp += 10;
  if (trend.vsSma200Pct != null && trend.vsSma200Pct < 0) tp += 12;
  if (trend.sma50Slope === 'falling') tp += 4;
  if (trend.goldenAlignment === false) tp += 4;
  parts.trend = tp;
  const d = -(trend.drawdownPct || 0);
  parts.drawdown = d < 3 ? 0 : d < 5 ? 5 : d < 10 ? 10 : d < 20 ? 15 : 20;
  let score = (parts.distribution + parts.trend + parts.drawdown) / 85 * 100;
  if (ftd.state === 'follow_through' && ftd.sessionsSinceFtd <= REGIME_DEFAULTS_.ftdWatchSessions) score -= 10;
  return { score: Math.round(Math.max(0, Math.min(100, score))), components: parts };
}

function regimeLabel_(dist, trend, ftd, score) {
  const below50 = trend.vsSma50Pct != null && trend.vsSma50Pct < 0;
  const pressure = dist.d25 >= 5 || dist.d15 >= 4 || below50 || score >= 50;
  const fresh = ftd.state === 'follow_through' && ftd.sessionsSinceFtd <= REGIME_DEFAULTS_.freshFtdSessions;
  if (ftd.state === 'correction') {
    const deep = -(trend.drawdownPct || 0) >= 10;
    return { label: 'Correction', ceiling: deep ? 10 : 20, maxNew: 0,
      stance: 'Protect capital: no new swing longs, keep stops tight, build a watchlist of relative-strength leaders.' };
  }
  if (ftd.state === 'rally_attempt') {
    return { label: 'Rally attempt', ceiling: 25, maxNew: 1,
      stance: 'Wait for the follow-through. At most one pilot position at half size in a leader.' };
  }
  if (fresh) {
    return score < 60
      ? { label: 'Confirmed uptrend', ceiling: 50, maxNew: 3, stance: 'Fresh follow-through: start with starter positions and add only as they work.' }
      : { label: 'Uptrend under pressure', ceiling: 30, maxNew: 2,
          stance: 'Follow-through fired, but the damage is heavy: pilot positions only until NIFTY reclaims its 50 DMA.' };
  }
  if (pressure) {
    return { label: 'Uptrend under pressure', ceiling: score < 50 ? 60 : 40, maxNew: score < 50 ? 2 : 1,
      stance: 'Hold winners with trailed stops; be selective with new buys and book weak positions.' };
  }
  return { label: 'Confirmed uptrend', ceiling: score < 25 ? 100 : 80, maxNew: score < 25 ? 5 : 4,
    stance: 'Normal risk: take valid breakouts and pullback entries with full position sizes.' };
}

function regimeWhatChanges_(reg, dist, trend, ftd) {
  const out = [];
  const fmt = function (x) { return Number(x).toLocaleString('en-IN', { maximumFractionDigits: 2 }); };
  if (reg.label === 'Confirmed uptrend' || reg.label === 'Uptrend under pressure') {
    if (dist.d25 < 5) out.push((5 - dist.d25) + ' more distribution day(s) inside 25 sessions: Uptrend under pressure');
    else if (dist.active.length) {
      const oldest = dist.active.slice().sort(function (a, b) { return a.sessionsLeft - b.sessionsLeft; })[0];
      out.push('The count eases as the ' + oldest.date + ' distribution day drops out in ' + oldest.sessionsLeft +
        ' session(s), or on a close at or above ' + fmt(oldest.clearLevel));
    }
    if (trend.sma50 != null) {
      out.push('A close ' + ((trend.vsSma50Pct || 0) >= 0 ? 'below' : 'back above') + ' the 50 DMA (' + fmt(trend.sma50) + ') changes the pressure read');
    }
    out.push('A close at or below ' + fmt(ftd.correctionTrigger) + ' (5% off the ' + fmt(ftd.cyclePeak) + ' peak): Correction');
  } else if (reg.label === 'Correction') {
    out.push('First up close: Rally attempt day 1');
    out.push('From day ' + ftd.minDay + ', a gain of ' + ftd.ftdPct + '% or more' + (dist.mode === 'volume' ? ' on higher volume' : '') +
      ': follow-through, Confirmed uptrend');
  } else if (reg.label === 'Rally attempt') {
    out.push('Follow-through window opens ' + (ftd.sessionsUntilWindow === 0 ? 'next session' : 'in ' + ftd.sessionsUntilWindow + ' session(s)') +
      ': a close at or above ' + fmt(ftd.ftdCloseNeeded) + (dist.mode === 'volume' ? ' on higher volume' : ''));
    if (ftd.low != null) out.push('Undercutting the rally low ' + fmt(ftd.low) + ': back to Correction');
  }
  return out;
}

/** regime.py analyse() on daily rows [{date, open, high, low, close, volume}], oldest first. */
function analyseRegime_(rows, mode) {
  if (rows.length < 30) throw new Error('only ' + rows.length + ' sessions; need at least 30');
  const notes = [];
  const ftdPct = regimeAutoFtdPct_(rows);
  const dist = regimeDistribution_(rows, mode);
  const ftd = regimeFollowThrough_(rows, mode, ftdPct);
  const trend = regimeTrend_(rows);
  const risk = regimeRiskScore_(dist, trend, ftd);
  const reg = regimeLabel_(dist, trend, ftd, risk.score);
  if (rows.length < 200) notes.push('Only ' + rows.length + ' sessions: the 200 DMA is unavailable.');
  return {
    asOf: rows[rows.length - 1].date,
    sessions: rows.length,
    volumeMode: mode,
    label: reg.label,
    exposureCeilingPct: reg.ceiling,
    maxNewPositions: reg.maxNew,
    stance: reg.stance,
    riskScore: risk.score,
    riskComponents: risk.components,
    distributionDays: dist.d25,
    distributionDays5: dist.d5,
    state: ftd.state,
    cycle: ftd,
    trend: trend,
    whatWouldChange: regimeWhatChanges_(reg, dist, trend, ftd),
    notes: notes
  };
}

// ============================================================================
// Each user's trading plan (capital, risk per trade, broker, loss limits)
// ============================================================================

var PLAN_BROKERS_ = ['upstox', 'zerodha', 'groww', 'angelone', 'dhan'];
var PLAN_DEFAULTS_ = {
  capital: 100000, riskPct: 1, maxAllocPct: 20, leverage: 1, broker: 'upstox',
  dailyLossPct: 2, weeklyLossPct: 5, monthlyLossPct: 10
};
var PLAN_LIMITS_ = {
  capital: [1000, 1e10, 'Capital'], riskPct: [0.1, 5, 'Risk per trade'], maxAllocPct: [1, 100, 'Most in one stock'],
  leverage: [1, 5, 'Intraday leverage'], dailyLossPct: [0.5, 20, 'Daily loss limit'],
  weeklyLossPct: [1, 50, 'Weekly loss limit'], monthlyLossPct: [1, 100, 'Monthly loss limit']
};

/** The stored plan with defaults filled in. */
function tradePlan_(stored) {
  const p = Object.assign({}, PLAN_DEFAULTS_);
  if (stored && typeof stored === 'object') {
    Object.keys(PLAN_LIMITS_).forEach(function (k) {
      const v = Number(stored[k]);
      if (isFinite(v) && v >= PLAN_LIMITS_[k][0] && v <= PLAN_LIMITS_[k][1]) p[k] = v;
    });
    if (PLAN_BROKERS_.indexOf(stored.broker) !== -1) p.broker = stored.broker;
  }
  p.saved = !!(stored && stored.savedAt);
  return p;
}

/** Validates a plan from the app. Throws a readable message for bad input. */
function cleanTradePlan_(input) {
  if (!input || typeof input !== 'object') throw new Error('Enter your trading plan.');
  const out = {};
  Object.keys(PLAN_LIMITS_).forEach(function (k) {
    const lim = PLAN_LIMITS_[k];
    const v = Number(input[k] == null || input[k] === '' ? PLAN_DEFAULTS_[k] : input[k]);
    if (!isFinite(v) || v < lim[0] || v > lim[1]) {
      throw new Error(lim[2] + ' must be between ' + lim[0] + ' and ' + lim[1] + (k === 'capital' ? ' rupees.' : k === 'leverage' ? 'x.' : '%.'));
    }
    out[k] = k === 'capital' ? Math.round(v) : Math.round(v * 100) / 100;
  });
  if (out.weeklyLossPct < out.dailyLossPct) throw new Error('The weekly loss limit cannot be below the daily one.');
  if (out.monthlyLossPct < out.weeklyLossPct) throw new Error('The monthly loss limit cannot be below the weekly one.');
  const broker = String(input.broker || PLAN_DEFAULTS_.broker).toLowerCase();
  if (PLAN_BROKERS_.indexOf(broker) === -1) throw new Error('Choose your broker from the list.');
  out.broker = broker;
  out.savedAt = new Date();
  return out;
}

// ============================================================================
// Trailing-stop ladder (position-sizing/scripts/risk.py trail)
// ============================================================================

/**
 * Under 1R: hold the initial stop. 1R: breakeven. 2R: 1.5 x ATR under the
 * best price seen (when the ATR is known). Ratchets only: never loosens.
 */
function trailStop_(t, best) {
  const initial = t.initialStop != null ? t.initialStop : t.stopLoss;
  if (!(t.entry > 0) || !(initial > 0) || initial === t.entry || !(best > 0)) return null;
  const sign = t.side === 'SELL' ? -1 : 1;
  const r1 = Math.abs(t.entry - initial);
  const gained = sign * (best - t.entry) / r1;
  let stage = 0;
  const cands = [initial];
  if (gained >= 1) { cands.push(t.entry); stage = 1; }
  if (gained >= 2 && t.atr > 0) { cands.push(best - sign * 1.5 * t.atr); stage = 2; }
  let stop = sign > 0 ? Math.max.apply(null, cands) : Math.min.apply(null, cands);
  if (t.stopLoss > 0) stop = sign > 0 ? Math.max(stop, t.stopLoss) : Math.min(stop, t.stopLoss);
  stop = Math.round(stop * 20) / 20;   // NSE tick 0.05
  return { stage: stage, rGained: Math.round(gained * 100) / 100, stop: stop,
    tighter: t.stopLoss > 0 ? (sign > 0 ? stop > t.stopLoss + 0.001 : stop < t.stopLoss - 0.001) : true };
}

/** Runs a skill read for the dashboard; a failure must never break the dashboard. */
function skillSafe_(fn) {
  try {
    return fn();
  } catch (e) {
    logLine('WARN', 'Skill read failed: ' + e);
    return { ok: false, error: String(e && e.message || e) };
  }
}
