// Backend tests for the NexTrade Apps Script code, runnable on any computer
// with Node.js (no npm install needed):
//
//   node tests/apps-script.test.js
//
// Loads every apps-script/*.gs file into a Node VM with in-memory fakes of the
// Google services the code uses (Sheets, Properties, Cache, Lock, UrlFetch,
// Mail, ScriptApp, Session) and of Firestore (the fs* functions in
// Firestore.gs are swapped for an in-memory store). Firebase sign-in checks
// (Identity Toolkit), Cloud Messaging, Telegram and market prices are faked
// too. Nothing touches real services. Ends with "ALL BACKEND CHECKS PASSED".
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const crypto = require('crypto');

const SRC = process.argv[2] || path.join(__dirname, '..', 'apps-script');

// ---------------- Fake spreadsheet (admin sheet: settings, logs, old data) ----------------
// Like Google Sheets, a leading apostrophe forces text and is not stored.
const cell = v => (typeof v === 'string' && v.charAt(0) === "'" ? v.slice(1) : v);
class FakeRange {
  constructor(sheet, row, col, nr, nc) { Object.assign(this, { sheet, row, col, nr, nc }); }
  getValues() {
    const out = [];
    for (let r = 0; r < this.nr; r++) {
      const line = [];
      for (let c = 0; c < this.nc; c++) {
        const v = (this.sheet.rows[this.row - 1 + r] || [])[this.col - 1 + c];
        line.push(v === undefined ? '' : v);
      }
      out.push(line);
    }
    return out;
  }
  setValues(values) {
    values.forEach((line, r) => {
      const target = this.sheet.ensureRow(this.row + r);
      line.forEach((v, c) => { target[this.col - 1 + c] = cell(v); });
    });
    return this;
  }
  setValue(v) { this.sheet.ensureRow(this.row)[this.col - 1] = cell(v); return this; }
  setFontWeight() { return this; }
  setBackground() { return this; }
  setFontColor() { return this; }
}
class FakeSheet {
  constructor(name) { this.name = name; this.rows = []; }
  ensureRow(n) { while (this.rows.length < n) this.rows.push([]); return this.rows[n - 1]; }
  getLastRow() {
    for (let i = this.rows.length - 1; i >= 0; i--) {
      if ((this.rows[i] || []).some(v => v !== '' && v !== undefined && v !== null)) return i + 1;
    }
    return 0;
  }
  getRange(a, b, c, d) { return new FakeRange(this, a, b, c || 1, d || 1); }
  getDataRange() { return new FakeRange(this, 1, 1, this.getLastRow(), Math.max(1, ...this.rows.map(r => r.length))); }
  appendRow(values) { this.rows[this.getLastRow()] = values.map(cell); }
  deleteRow(n) { this.rows.splice(n - 1, 1); }
  setFrozenRows() {}
  autoResizeColumns() {}
}
class FakeSpreadsheet {
  constructor() { this.sheets = {}; }
  getSheetByName(n) { return this.sheets[n] || null; }
  insertSheet(n) { return (this.sheets[n] = new FakeSheet(n)); }
  getSheets() { return Object.values(this.sheets); }
  setActiveSheet() {}
  deleteSheet(s) { delete this.sheets[s.name]; }
  getUrl() { return 'https://docs.google.com/fake'; }
  getOwner() { return sheetOwner ? { getEmail: () => sheetOwner } : null; }
}

// ---------------- Fake Google services ----------------
const store = {};
const PropertiesService = { getScriptProperties: () => ({
  getProperty: k => (k in store ? store[k] : null),
  setProperty: (k, v) => { store[k] = String(v); },
  deleteProperty: k => { delete store[k]; }
}) };
const cacheStore = {};
const CacheService = { getScriptCache: () => ({
  get: k => (k in cacheStore ? cacheStore[k] : null),
  getAll: ks => { const o = {}; ks.forEach(k => { if (k in cacheStore) o[k] = cacheStore[k]; }); return o; },
  put: (k, v) => { cacheStore[k] = v; },
  putAll: m => Object.assign(cacheStore, m),
  remove: k => { delete cacheStore[k]; },
  removeAll: ks => ks.forEach(k => delete cacheStore[k])
}) };
let lockHeld = false;
const LockService = { getScriptLock: () => ({
  tryLock: () => { assert.ok(!lockHeld, 'nested script lock'); lockHeld = true; return true; },
  releaseLock: () => { lockHeld = false; }
}) };
const triggers = [];
const ScriptApp = {
  getProjectTriggers: () => triggers,
  newTrigger: handler => ({ timeBased: () => ({ everyMinutes: m => ({ create: () => { triggers.push({ getHandlerFunction: () => handler, minutes: m }); } }) }) }),
  deleteTrigger: t => triggers.splice(triggers.indexOf(t), 1),
  getService: () => ({ getUrl: () => 'https://script.google.com/macros/s/x/exec' })
};
const mails = [];
let mailDown = false;
const MailApp = { sendEmail: m => { if (mailDown) throw new Error('mail down'); mails.push(m); }, getRemainingDailyQuota: () => 100 };
const OWNER = 'owner@example.com';
let sessionEmail = OWNER;   // what Session.getEffectiveUser() reports (blank in some web-app requests)
let sheetOwner = OWNER;     // the Google Sheet's owner
const Session = { getEffectiveUser: () => ({ getEmail: () => sessionEmail }) };
const pad = n => String(n).padStart(2, '0');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const Utilities = {
  getUuid: () => crypto.randomUUID(),
  formatDate: (d, tz, fmt) => {
    const ist = new Date(d.getTime() + 330 * 60000);
    const map = { yyyy: ist.getUTCFullYear(), MMM: MONTHS[ist.getUTCMonth()], MM: pad(ist.getUTCMonth() + 1), dd: pad(ist.getUTCDate()),
      HH: pad(ist.getUTCHours()), mm: pad(ist.getUTCMinutes()), ss: pad(ist.getUTCSeconds()), u: ((ist.getUTCDay() + 6) % 7) + 1 };
    return fmt.replace(/yyyy|MMM|MM|dd|HH|mm|ss|u/g, t => map[t]);
  },
  base64EncodeWebSafe: v => Buffer.from(typeof v === 'string' ? v : Buffer.from(v)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_'),
  computeRsaSha256Signature: (input, key) => Array.from(crypto.createSign('RSA-SHA256').update(input).sign(key)),
  DigestAlgorithm: { SHA_256: 'sha256' },
  computeDigest: (alg, value) => Array.from(crypto.createHash('sha256').update(String(value)).digest()).map(b => (b > 127 ? b - 256 : b)),
  sleep() {}
};

// Network: Firebase sign-in checks, OAuth, FCM, Telegram, IPO relay.
const accounts = {};   // idToken -> Identity Toolkit user record
function signIn(uid, email, verified, provider) {
  const token = 'tok-' + uid + '-' + 'x'.repeat(120);
  accounts[token] = { localId: uid, email, emailVerified: verified, displayName: uid,
    providerUserInfo: [{ providerId: provider || 'password' }] };
  return token;
}
let ipoRelay = null;
let fcmMode = 'ok';
let telegramSent = [];
const fetchLog = [];
function response(code, body) { return { getResponseCode: () => code, getContentText: () => (typeof body === 'string' ? body : JSON.stringify(body)) }; }
const UrlFetchApp = {
  fetch: (url, opts) => {
    fetchLog.push({ url, opts });
    if (url.indexOf('identitytoolkit.googleapis.com/v1/accounts:lookup') !== -1) {
      const user = accounts[JSON.parse(opts.payload).idToken];
      return user ? response(200, { users: [user] }) : response(400, { error: { message: 'INVALID_ID_TOKEN' } });
    }
    if (url.indexOf('oauth2.googleapis.com/token') !== -1) return response(200, { access_token: 'ya29.fake', expires_in: 3599 });
    if (url.indexOf('api.telegram.org') !== -1) { telegramSent.push(JSON.parse(opts.payload)); return response(200, { ok: true, result: {} }); }
    if (url.indexOf('raw.githubusercontent.com') !== -1) return ipoRelay ? response(200, ipoRelay) : response(404, {});
    throw new Error('unexpected fetch ' + url);
  },
  fetchAll: reqs => reqs.map(r => {
    fetchLog.push({ url: r.url, opts: r });
    if (r.url.indexOf('fcm.googleapis.com') !== -1) {
      const body = JSON.parse(r.payload);
      if (fcmMode === 'down') return response(503, { error: 'unavailable' });
      if (body.message.token.indexOf('stale') !== -1) return response(404, { error: { status: 'NOT_FOUND' } });
      return response(200, { name: 'projects/p/messages/1' });
    }
    throw new Error('unexpected fetchAll ' + r.url);
  })
};

const ss = new FakeSpreadsheet();
const SpreadsheetApp = { getActiveSpreadsheet: () => ss, getUi: () => { throw new Error('no ui in tests'); } };
const ContentService = { createTextOutput: t => ({ text: t, setMimeType() { return this; } }), MimeType: { JSON: 'json', JAVASCRIPT: 'js' } };
const HtmlService = { createHtmlOutput: h => ({ html: h, setTitle() { return this; } }) };

const context = vm.createContext({
  console, Date, Math, JSON, Object, Array, String, Number, Boolean, RegExp, Error, isFinite, isNaN, encodeURIComponent,
  PropertiesService, CacheService, LockService, ScriptApp, MailApp, Session, Utilities, UrlFetchApp, SpreadsheetApp,
  ContentService, HtmlService, Logger: { log() {} }
});
for (const f of fs.readdirSync(SRC).filter(f => f.endsWith('.gs') && f !== 'Secrets.gs').sort()) {
  vm.runInContext(fs.readFileSync(path.join(SRC, f), 'utf8'), context, { filename: f });
}
const G = context;

// ---------------- Firestore codec (the real REST encoding) ----------------
{
  const when = new Date('2026-12-19T04:40:42.732Z');
  const data = { s: 'TCS', i: 42, d: 1.5, b: true, n: null, t: when, a: [1, 'x'], m: { k: 'v', z: 0 } };
  const enc = G.fsEncodeFields_(data);
  assert.strictEqual(enc.i.integerValue, '42');
  assert.strictEqual(enc.d.doubleValue, 1.5);
  assert.strictEqual(enc.t.timestampValue, when.toISOString());
  assert.strictEqual(G.fsEncode_(NaN).nullValue, null, 'NaN is stored as null');
  const dec = G.fsDecodeFields_(enc);
  assert.strictEqual(JSON.stringify(dec), JSON.stringify(data), 'encode/decode round trip');
  assert.ok(dec.t instanceof Date);
  const doc = G.fsDoc_({ name: 'projects/p/databases/(default)/documents/users/u1/trades/T1', updateTime: 'x', fields: enc });
  assert.strictEqual(doc.path, 'users/u1/trades/T1');
  assert.strictEqual(doc.id, 'T1');
  assert.strictEqual(G.fsUidOf_(doc.path), 'u1');
  assert.strictEqual(G.fsPath_('users/u1/stocks/M&M'), 'users/u1/stocks/M%26M', 'ids with & are escaped per segment');
}

// ---------------- In-memory Firestore (replaces the REST calls) ----------------
const db = new Map();   // path -> { data, updateTime }
let tick = 0;
const clone = v => (v instanceof Date ? new Date(v.getTime()) : Array.isArray(v) ? v.map(clone)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)])) : v);
const docOut = p => ({ path: p, id: p.split('/').pop(), updateTime: db.get(p).updateTime, data: clone(db.get(p).data) });
const parentOf = p => p.slice(0, p.lastIndexOf('/'));
G.fsGet_ = p => (db.has(p) ? docOut(p) : null);
G.fsSet_ = (p, data, opts) => {
  opts = opts || {};
  if (opts.updateTime && (!db.has(p) || db.get(p).updateTime !== opts.updateTime)) return null;
  const base = opts.merge && db.has(p) ? db.get(p).data : {};
  db.set(p, { data: Object.assign({}, opts.merge ? base : {}, clone(data)), updateTime: 'v' + (++tick) });
  return docOut(p);
};
G.fsDelete_ = p => { db.delete(p); };
G.fsList_ = coll => [...db.keys()].filter(p => parentOf(p) === coll).sort().map(docOut);
G.fsQueryGroup_ = (collectionId, field, op, value) => [...db.keys()].filter(p => {
  const parts = p.split('/');
  if (parts[parts.length - 2] !== collectionId) return false;
  const v = db.get(p).data[field];
  return op === 'IN' ? value.indexOf(v) !== -1 : v === value;
}).map(docOut);
G.fsQuery_ = (coll, field, value) => G.fsList_(coll).filter(d => d.data[field] === value);
G.fsCommit_ = writes => writes.forEach(w => (w.del ? G.fsDelete_(w.del) : G.fsSet_(w.set, w.data, { merge: w.merge })));
G.fsCreateMany_ = docs => docs.filter(d => !db.has(d.path)).map(d => G.fsSet_(d.path, d.data)).length;
const userDocs = (uid, coll) => G.fsList_('users/' + uid + '/' + coll).map(d => d.data);

// ---------------- Market stubs (prices are set per feed) ----------------
const quotes = { cfg: {}, pub: {} };   // feed -> symbol -> series
const feedOf = () => (G.FEED_OVERRIDE_ === 'PUBLIC' ? 'pub' : 'cfg');
const feedCalls = [];
function quote(sym, ltp, bars, name, feeds) {
  (feeds || ['cfg', 'pub']).forEach(f => { quotes[f][sym] = { symbol: sym, ok: true, ltp, name: name || '', bars: bars || [] }; });
}
G.fetchIntradayBatch = symbols => {
  feedCalls.push({ feed: feedOf(), symbols: symbols.slice() });
  const out = {};
  symbols.forEach(s => { out[s] = quotes[feedOf()][s] || { symbol: s, ok: false, error: 'symbol not found', bars: [] }; });
  return out;
};
let market = { state: 'OPEN', label: 'Live' };
G.marketStatus = () => Object.assign({ minutes: 600 }, market);
let clockMin = 600;   // IST minutes since midnight, for the code that schedules by time of day
G.nowMinutesIST = () => clockMin;
const dailyQuotes = {};
G.fetchDailyBatch = symbols => {
  const out = {};
  symbols.forEach(s => { out[s] = dailyQuotes[s] || { symbol: s, ok: false, error: 'no daily data', bars: [] }; });
  return out;
};
const scans = [];
G.runScan = (persist, opts) => {
  scans.push({ feed: feedOf(), symbols: opts.stocks.map(s => s.symbol) });
  return { ok: true, market: { ok: true, ltp: 24000, label: 'Bullish' }, warnings: [], errors: [],
    results: opts.stocks.map((s, i) => ({ symbol: s.symbol, name: s.name, signal: i % 2 ? 'SELL' : 'BUY', score: 70 + i, feed: feedOf() })),
    swingResults: [] };
};
G.analyseMarket = () => ({ ok: true, ltp: 24000, label: 'Bullish' });
G.buildDashboardIntelligence_ = () => ({ coverage: {}, bySymbol: {}, symbols: [] });

function post(token, body) {
  return G.handleAppApi_({ postData: { contents: JSON.stringify(Object.assign({ idToken: token }, body)) } });
}

// ---------------- Admin sheet with old single-user data ----------------
G.setupTradingAssistant();
assert.ok(!ss.getSheetByName('MyTrades'), 'setup no longer creates per-user sheets');
const oldTrades = ss.insertSheet('MyTrades');
oldTrades.appendRow(G.MT_HEADER_);
oldTrades.appendRow(['MT-OLD-1', new Date(Date.now() - 86400e3), 'SBIN', 'State Bank', 'SWING', 'BUY', 800, 10, 850, 780, 'OPEN',
  810, '', '', '', '', '', '', '', 'from sheet']);
const oldIpos = ss.insertSheet('MyIPOs');
oldIpos.appendRow(G.MI_HEADER_);
oldIpos.appendRow(['IPO-OLD-1', new Date(), 'OLDIPO', 'Old Ipo Ltd', 'Mainboard', 100, 105, 105, 142, 1, 14910, "'2026-12-01",
  "'2026-12-02", "'2026-12-04", 'NOT_ALLOTTED', new Date(), 0, '', '', '', '', '']);
store.PUSH_DEVICES = JSON.stringify([{ token: 'admin-phone-token-aaaaaaaaaaaaaaaaaaaa', link: 'https://nextrade-in.web.app/', label: 'Admin phone' }]);
store.TELEGRAM_BOT_TOKEN = '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij';
store.TELEGRAM_CHAT_ID = '42';
const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
store.FCM_SERVICE_ACCOUNT = JSON.stringify({ type: 'service_account', project_id: 'vinay-trade-desk',
  client_email: 'backend@vinay-trade-desk.iam.gserviceaccount.com', private_key: privateKey });

// ---------------- Sign-in ----------------
assert.strictEqual(post('', { action: 'ping' }).code, 'AUTH', 'no token');
assert.strictEqual(post('tok-nobody-' + 'x'.repeat(120), { action: 'ping' }).code, 'AUTH', 'unknown token');
assert.strictEqual(G.handleAppApi_({ postData: { contents: 'not json' } }).code, 'BAD_REQUEST');

const ADMIN = signIn('uAdmin', OWNER, true, 'google');
const ALICE = signIn('uAlice', 'alice@example.com', true, 'password');
const BOB = signIn('uBob', 'bob@example.com', false, 'password');   // email not verified
const MALLORY = signIn('uMal', OWNER, false, 'password');           // owner's email, unverified: NOT admin

let r = post(ALICE, { action: 'ping' });
assert.ok(r.ok);
assert.strictEqual(r.profile.isAdmin, false);
assert.strictEqual(r.profile.email, 'alice@example.com');
assert.strictEqual(post(MALLORY, { action: 'ping' }).profile.isAdmin, false, 'admin needs a verified owner email');
assert.strictEqual(post(ADMIN, { action: 'ping' }).profile.isAdmin, true);
assert.strictEqual(fetchLog.filter(f => f.url.indexOf('accounts:lookup') !== -1 && JSON.parse(f.opts.payload).idToken === ALICE).length, 1,
  'sign-in checks are cached');

// New user: default watchlist. Admin: old sheet data copied once.
const aliceStocks = userDocs('uAlice', 'stocks');
assert.strictEqual(aliceStocks.length, G.DEFAULT_UNIVERSE_.length);
assert.strictEqual(aliceStocks.filter(s => s.enabled).length, 20, 'new users start with 20 stocks on');
const adminStocks = userDocs('uAdmin', 'stocks');
assert.strictEqual(adminStocks.length, G.DEFAULT_UNIVERSE_.length, 'admin gets the Stocks sheet');
assert.strictEqual(adminStocks.filter(s => s.enabled).length, G.DEFAULT_UNIVERSE_.filter(x => x[2]).length, 'with its on/off flags');
assert.strictEqual(userDocs('uAdmin', 'trades')[0].notes, 'from sheet', 'MyTrades sheet migrated');
assert.ok(userDocs('uAdmin', 'trades')[0].addedAt instanceof Date);
assert.strictEqual(userDocs('uAdmin', 'ipos')[0].closeDate, '2026-12-01', 'MyIPOs migrated with text dates');
assert.strictEqual(userDocs('uAdmin', 'devices')[0].label, 'Admin phone', 'push devices migrated');
assert.ok(G.fsGet_('users/uAdmin').data.migratedFromSheetAt);
assert.strictEqual(userDocs('uAlice', 'trades').length, 0, 'other users get none of the admin data');

// ---------------- Stocks: per user, feed per user ----------------
quote('ZENTEC', 1500, [], 'Zen Technologies Limited');
feedCalls.length = 0;
r = post(ALICE, { action: 'addStocks', stocks: [{ symbol: 'nse:zentec' }, { symbol: 'TCS' }, { symbol: 'PNB' }, { symbol: 'NOTREAL' }, { symbol: 'bad!' }] });
assert.strictEqual(r.added.join(), 'ZENTEC');
assert.strictEqual(r.reEnabled.join(), 'PNB');
assert.strictEqual(r.already.join(), 'TCS');
assert.strictEqual(r.failed.map(f => f.symbol).sort().join(), 'NOTREAL,bad!');
assert.strictEqual(feedCalls[0].feed, 'pub', 'other users validate on the public feed');
assert.strictEqual(r.stocks.find(s => s.symbol === 'ZENTEC').name, 'Zen Technologies Limited');
assert.ok(!userDocs('uBob', 'stocks').some(s => s.symbol === 'ZENTEC'), 'Bob does not see Alice\'s stock');
r = post(ALICE, { action: 'moveStockToTop', symbol: 'ZENTEC' });
assert.strictEqual(r.stocks[0].symbol, 'ZENTEC');
assert.strictEqual(r.stocks[0].inDashboard, true);
r = post(ALICE, { action: 'setStockEnabled', symbol: 'ZENTEC', enabled: false });
assert.strictEqual(r.stocks[0].enabled, false);
r = post(ALICE, { action: 'removeStock', symbol: 'ZENTEC' });
assert.ok(!r.stocks.some(s => s.symbol === 'ZENTEC'));
assert.strictEqual(post(ALICE, { action: 'removeStock', symbol: 'ZENTEC' }).ok, false);
assert.match(post(ALICE, { action: 'setScanLimit', limit: 50 }).error, /Only the admin/);
assert.strictEqual(post(ADMIN, { action: 'setScanLimit', limit: 25 }).scanLimit, 25);
feedCalls.length = 0;
post(ADMIN, { action: 'addStocks', stocks: [{ symbol: 'ZENTEC' }] });
assert.strictEqual(feedCalls[0].feed, 'cfg', 'the admin uses the configured broker feed');

// ---------------- Dashboard: per user, cached per stock and feed ----------------
post(BOB, { action: 'ping' });
scans.length = 0;
let dash = post(ALICE, { action: 'dashboard' });
assert.ok(dash.ok, JSON.stringify(dash).slice(0, 300));
assert.strictEqual(dash.counts.requested, 21, '20 default stocks + PNB re-enabled (ZENTEC was removed)');
assert.strictEqual(dash.results.length, 21);
assert.strictEqual(dash.user.email, 'alice@example.com');
assert.strictEqual(scans.length, 1);
assert.strictEqual(scans[0].feed, 'pub');
const bobDash = post(BOB, { action: 'dashboard' });
assert.strictEqual(bobDash.results.length, 20);
assert.strictEqual(scans.length, 1, 'Bob\'s overlapping stocks come from the shared per-stock cache');
assert.ok(bobDash.results.every(x => x.feed === 'pub'));
const adminDash = post(ADMIN, { action: 'dashboard' });
assert.strictEqual(scans.length, 2, 'the admin feed has its own cache');
assert.strictEqual(scans[1].feed, 'cfg');
assert.strictEqual(adminDash.counts.requested, 25);
assert.strictEqual(post(ALICE, { action: 'dashboard' }).fromCache, true, 'repeat requests use the per-user cache');
Object.keys(cacheStore).filter(k => /^udash_v1_/.test(k)).forEach(k => delete cacheStore[k]);
userDocs('uAlice', 'stocks').filter(s => s.enabled).forEach(s => G.fsSet_('users/uAlice/stocks/' + s.symbol, { enabled: false }, { merge: true }));
dash = post(ALICE, { action: 'dashboard' });
assert.match(dash.message, /no stocks switched on/);
assert.strictEqual(dash.results.length, 0);
G.fsSet_('users/uAlice/stocks/TCS', { enabled: true }, { merge: true });

// ---------------- Trades: per user ----------------
const tBase = { action: 'addTrade', symbol: 'TATASTEEL', type: 'INTRADAY', side: 'BUY', entry: 150, qty: 100, target: 156, stopLoss: 148 };
assert.match(post(ALICE, Object.assign({}, tBase, { target: 149 })).error, /target must be above/);
assert.match(post(ALICE, Object.assign({}, tBase, { side: 'SELL' })).error, /short sell, the target must be below/);
const t0 = Date.now();
quote('TATASTEEL', 151, [{ t: new Date(t0 - 3600e3), o: 150, h: 160, l: 140, c: 151 }], 'Tata Steel');
r = post(ALICE, tBase);
assert.ok(r.ok, JSON.stringify(r));
assert.strictEqual(r.trade.name, 'Tata Steel');
assert.strictEqual(r.trade.targetHitAt, '', 'pre-add spike ignored');
assert.ok(triggers.some(t => t.getHandlerFunction() === 'myTradesScheduled'), 'monitor trigger auto-installed');
const aliceTradeId = r.trade.id;
assert.ok(G.fsGet_('users/uAlice/trades/' + aliceTradeId), 'stored under Alice');
assert.match(post(BOB, { action: 'updateTrade', id: aliceTradeId, target: 170 }).error, /no longer exists/, 'Bob cannot edit Alice\'s trade');
assert.match(post(BOB, { action: 'deleteTrade', id: aliceTradeId }).error, /no longer exists/);
assert.strictEqual(post(BOB, { action: 'listTrades' }).trades.length, 0);
assert.strictEqual(post(ALICE, { action: 'updateTrade', id: '../../users/uBob' }).ok, false, 'path tricks rejected');

// Admin trade on the broker feed; Bob's on the public feed.
quote('INFY', 1500, [], 'Infosys', ['cfg']);
quote('INFY', 1490, [], 'Infosys', ['pub']);
r = post(ADMIN, { action: 'addTrade', symbol: 'INFY', type: 'SWING', side: 'SELL', entry: 1500, qty: 10, target: 1450, stopLoss: '' });
assert.strictEqual(r.trade.ltp, 1500, 'admin trade priced on the broker feed');
const adminTradeId = r.trade.id;
quote('WIPRO', 300, [], 'Wipro');
r = post(BOB, { action: 'addTrade', symbol: 'WIPRO', type: 'INTRADAY', side: 'BUY', entry: 300, qty: 5, target: 310, stopLoss: 295 });
const bobTradeId = r.trade.id;

// Monitor: every user's trades, alerts only to their owners.
post(ADMIN, { action: 'registerPush', token: 'admin-phone-token-aaaaaaaaaaaaaaaaaaaa', link: 'https://nextrade-in.web.app/', label: 'Admin phone' });
post(ALICE, { action: 'registerPush', token: 'alice-phone-token-bbbbbbbbbbbbbbbbbbbb', link: 'https://nextrade-in.web.app/index.html', label: 'Alice phone' });
assert.match(post(ALICE, { action: 'registerPush', token: 'x', link: 'https://a/' }).error, /invalid push token/);
mails.length = 0; fetchLog.length = 0; telegramSent = [];
quote('TATASTEEL', 155.8, [{ t: new Date(Date.now() + 1000), o: 154, h: 156.4, l: 153.9, c: 155.8 }], 'Tata Steel');
quote('INFY', 1460, [{ t: new Date(Date.now() + 1000), o: 1470, h: 1471, l: 1449, c: 1460 }], 'Infosys', ['cfg']);
quote('WIPRO', 294, [{ t: new Date(Date.now() + 1000), o: 299, h: 299, l: 294, c: 294 }], 'Wipro');
G.myTradesScheduled();
const pushes = fetchLog.filter(f => f.url.indexOf('fcm.googleapis.com') !== -1).map(f => JSON.parse(f.opts.payload).message);
assert.strictEqual(pushes.length, 2, 'one push each to Alice and the admin');
assert.ok(pushes.some(m => m.token.indexOf('alice') === 0 && /TATASTEEL/.test(m.notification.title)), 'Alice gets her TATASTEEL target');
assert.ok(pushes.some(m => m.token.indexOf('admin') === 0 && /INFY/.test(m.notification.title)), 'admin gets INFY');
assert.ok(!pushes.some(m => m.token.indexOf('alice') === 0 && /INFY|WIPRO/.test(m.notification.title)), 'no cross-user pushes');
assert.strictEqual(pushes.find(m => m.token.indexOf('alice') === 0).webpush.fcm_options.link, 'https://nextrade-in.web.app/#trades');
assert.ok(mails.some(m => m.to === 'alice@example.com' && /TATASTEEL/.test(m.subject)), 'Alice gets email (verified)');
assert.ok(mails.some(m => m.to === OWNER && /INFY/.test(m.subject)), 'admin gets email');
assert.ok(!mails.some(m => m.to === 'bob@example.com'), 'Bob has no verified email: no email');
assert.strictEqual(telegramSent.length, 1, 'Telegram only for the admin');
assert.match(telegramSent[0].text, /INFY/);
assert.ok(G.fsGet_('users/uBob/trades/' + bobTradeId).data.stopHitAt, 'Bob\'s stop recorded (no channel set up)');
assert.ok(G.fsGet_('users/uAdmin/trades/' + adminTradeId).data.targetHitAt);
mails.length = 0;
G.myTradesScheduled();
assert.strictEqual(mails.length, 0, 'no duplicate alerts');

// Edit re-arms; an edit made between read and write wins (no stale overwrite).
r = post(ALICE, { action: 'updateTrade', id: aliceTradeId, target: 158 });
assert.strictEqual(r.trade.targetHitAt, '', 're-armed');
assert.strictEqual(r.trade.stopLoss, 148, 'omitted fields kept');
const stale = G.readUserTrades_('uAlice')[0];
G.fsSet_(stale.path, { notes: 'edited meanwhile' }, { merge: true });
const res = G.checkTrades_([stale], { profiles: { uAlice: G.loadProfile_('uAlice') } });
assert.strictEqual(res.priced, 0, 'stale snapshot not written');
assert.strictEqual(G.fsGet_(stale.path).data.notes, 'edited meanwhile');

// All channels down: alert re-armed for a retry.
fcmMode = 'down'; mailDown = true;
quote('TATASTEEL', 147, [{ t: new Date(Date.now() + 5000), o: 149, h: 149, l: 147, c: 147 }], 'Tata Steel');
G.myTradesScheduled();
assert.ok(!G.fsGet_('users/uAlice/trades/' + aliceTradeId).data.stopHitAt, 'undelivered stop alert re-armed');
fcmMode = 'ok'; mailDown = false;
G.myTradesScheduled();
assert.ok(G.fsGet_('users/uAlice/trades/' + aliceTradeId).data.stopHitAt, 'delivered on retry');

r = post(ALICE, { action: 'closeTrade', id: aliceTradeId, exitPrice: 147 });
assert.strictEqual(r.trade.pnl, -300);
r = post(ALICE, { action: 'listTrades' });
assert.strictEqual(r.summary.realisedPnl, -300);
assert.strictEqual(r.alerts.telegram, null, 'Telegram not offered to other users');
assert.strictEqual(r.alerts.email.verified, true);
assert.strictEqual(r.alerts.push.devices.length, 1);
assert.ok(post(ADMIN, { action: 'listTrades' }).alerts.telegram.configured);

// ---------------- Profile settings, test alert, push cleanup ----------------
r = post(ALICE, { action: 'updateProfile', emailAlerts: false });
assert.strictEqual(r.profile.emailAlerts, false);
mails.length = 0;
r = post(ALICE, { action: 'testAlert' });
assert.strictEqual(r.delivered, true);
assert.strictEqual(r.results.push.sent, 1);
assert.strictEqual(mails.length, 0, 'email alerts off');
post(ALICE, { action: 'registerPush', token: 'stale-token-cccccccccccccccccccccc', link: 'https://nextrade-in.web.app/' });
r = post(ALICE, { action: 'testAlert' });
assert.strictEqual(r.results.push.removed, 1, 'uninstalled device forgotten');
assert.strictEqual(userDocs('uAlice', 'devices').length, 1);
r = post(ALICE, { action: 'unregisterPush', token: 'alice-phone-token-bbbbbbbbbbbbbbbbbbbb' });
assert.strictEqual(r.alerts.push.devices.length, 0);

// ---------------- IPOs ----------------
const nseDay = offset => {
  const ist = new Date(Date.now() + offset * 86400e3 + 330 * 60000);
  return pad(ist.getUTCDate()) + '-' + MONTHS[ist.getUTCMonth()] + '-' + ist.getUTCFullYear();
};
ipoRelay = null;
assert.throws(() => G.getIpoBoard_(true), /not published yet/);
const noData = JSON.parse(G.doGet({ parameter: { page: 'ipos' } }).text);
assert.match(noData.error, /not published yet/);
ipoRelay = {
  fetchedAt: new Date(Date.now() - 7 * 60000).toISOString(),
  current: [
    { symbol: 'TESTIPO', companyName: 'Test Industries Limited', series: 'EQ', issuePrice: 'Rs.100 to Rs.105',
      issueStartDate: nseDay(-1), issueEndDate: nseDay(1), noOfTotalMeantcons: '45.5' },
    { symbol: 'SMALLCO', companyName: 'Small Co Limited', series: 'SME', issuePrice: 'Rs.50 to Rs.52',
      issueStartDate: nseDay(-1), issueEndDate: nseDay(1), noOfTotalMeantcons: '', noOfTime: '3.1' },
    { symbol: 'DONEIPO', companyName: 'Done Bidding Limited', series: 'EQ', issuePrice: 'Rs.60 to Rs.64',
      issueStartDate: nseDay(-5), issueEndDate: nseDay(-2), noOfTotalMeantcons: '120.4' }
  ],
  upcoming: [{ symbol: 'NEXTIPO', companyName: 'Next Big Limited', series: 'Equity', issuePrice: 'Rs.200 to Rs.210',
    issueStartDate: nseDay(3), issueEndDate: nseDay(5) }],
  details: { TESTIPO: {
    issueInfo: { dataList: [{ title: 'Bid Lot', value: '142 Equity Shares and in multiples thereof' },
      { title: 'Red Herring Prospectus', value: 'https://nsearchives.nseindia.com/content/ipo/RHP_TESTIPO.zip' }] },
    activeCat: { dataList: [{ category: 'Qualified Institutional Buyers(QIBs)', noOfTotalMeant: '80.2' },
      { category: 'Non Institutional Investors', noOfTotalMeant: '30.4' },
      { category: 'Retail Individual Investors(RIIs)', noOfTotalMeant: '20' }, { category: 'Total', noOfTotalMeant: '45.5' }] } } }
};
const board = G.getIpoBoard_(true);
assert.strictEqual(board.issues.map(i => i.symbol + ':' + i.status).join(' '), 'TESTIPO:OPEN SMALLCO:OPEN DONEIPO:CLOSED NEXTIPO:UPCOMING');
const testIpo = board.issues.find(i => i.symbol === 'TESTIPO');
assert.strictEqual(testIpo.priceLow, 100, '"Rs.100" is 100, not .100');
assert.strictEqual(testIpo.lotSize, 142);
assert.strictEqual(testIpo.allotment.oneIn, 20);
assert.strictEqual(testIpo.listing.pctProfit, G.IPO_MODEL_.bands.find(b => b.minTimes === 30).pctProfit);
assert.strictEqual(board.issues.find(i => i.symbol === 'SMALLCO').subscription.total, 3.1, 'SME uses NSE-only subscription');
assert.strictEqual(board.issues.find(i => i.symbol === 'NEXTIPO').segment, 'Mainboard', '"Equity" is mainboard');
assert.strictEqual(board.dataAgeMin, 7);
assert.strictEqual(G.addWorkingDays_('2026-12-18', 1), '2026-12-21', 'Friday + 1 working day = Monday');

const isoDay = offset => G.istDate_(new Date(Date.now() + offset * 86400e3));
let mine = post(ALICE, { action: 'addMyIpo', symbol: 'TESTIPO', company: 'Test Industries Limited', segment: 'Mainboard',
  priceLow: 100, priceHigh: 105, bidPrice: 105, lotSize: 142, lots: 1, closeDate: isoDay(-10) });
assert.ok(mine.ok, JSON.stringify(mine));
let app = mine.applications.find(a => a.symbol === 'TESTIPO');
assert.strictEqual(app.amount, 14910);
assert.strictEqual(app.resultDue, true);
assert.match(post(ALICE, { action: 'addMyIpo', symbol: 'TESTIPO', bidPrice: 105, lotSize: 142, lots: 1 }).error, /already marked/);
assert.strictEqual(post(BOB, { action: 'listMyIpos' }).applications.length, 0, 'Bob does not see Alice\'s IPOs');
assert.match(post(BOB, { action: 'updateMyIpo', id: app.id, change: 'allotted' }).error, /no longer exists/);
assert.match(post(ALICE, { action: 'updateMyIpo', id: app.id, change: 'bogus' }).error, /Unknown IPO action/);
mine = post(ALICE, { action: 'updateMyIpo', id: app.id, change: 'allotted' });
quote('TESTIPO', 130, []);
mine = post(ALICE, { action: 'listMyIpos' });
app = mine.applications.find(a => a.symbol === 'TESTIPO');
assert.strictEqual(app.pnl, 3550, '(130 - 105) x 142 on the public feed');
mine = post(ALICE, { action: 'updateMyIpo', id: app.id, change: 'sold', sellPrice: 128 });
assert.strictEqual(mine.applications.find(a => a.symbol === 'TESTIPO').pnl, 3266);
// Closed 4 days ago: its allotment day (the next working day) has passed on any day of the week.
mine = post(ALICE, { action: 'addMyIpo', symbol: 'SMALLCO', bidPrice: 52, lotSize: 2400, lots: 1, closeDate: isoDay(-4) });
const small = mine.applications.find(a => a.symbol === 'SMALLCO');
mine = post(ALICE, { action: 'updateMyIpo', id: small.id, change: 'notAllotted' });
assert.strictEqual(mine.summary.yourAllotmentRatePct, 50);
mine = post(ALICE, { action: 'updateMyIpo', id: small.id, change: 'reopen' });
assert.strictEqual(mine.applications.find(a => a.symbol === 'SMALLCO').status, 'APPLIED');

// Reminders go to each application's owner, once.
post(ALICE, { action: 'updateProfile', emailAlerts: true });
post(BOB, { action: 'addMyIpo', symbol: 'BOBIPO', bidPrice: 300, lotSize: 50, lots: 1, closeDate: isoDay(-5) });
mails.length = 0;
delete store.IPO_REMINDERS_DATE;
const rem = G.checkIpoReminders_();
assert.strictEqual(rem.due, 2, 'SMALLCO (Alice) and BOBIPO (Bob) are due');
assert.ok(mails.some(m => m.to === 'alice@example.com' && /SMALLCO|Small Co/.test(m.subject)));
assert.ok(!mails.some(m => /BOBIPO/.test(m.body) && m.to !== 'bob@example.com'), 'Bob\'s reminder never goes to someone else');
delete store.IPO_REMINDERS_DATE;
const before = mails.length;
G.checkIpoReminders_();
assert.strictEqual(mails.length, before, 'each reminder once');
assert.strictEqual(G.checkIpoReminders_().skipped, true, 'once per day');

// ---------------- Account deletion ----------------
assert.match(post(ADMIN, { action: 'deleteAccount' }).error, /admin account/);
assert.ok(post(BOB, { action: 'deleteAccount' }).ok);
assert.ok(![...db.keys()].some(p => p.indexOf('users/uBob') === 0), 'all of Bob\'s data deleted');
assert.ok(G.fsGet_('users/uAlice'), 'others untouched');

// ---------------- Owner not reported to the web app ----------------
// Live bug: Session.getEffectiveUser() was blank for web-app requests, so the
// owner's first sign-in made a normal account (free feed, default stocks).
function forgetOwner() {
  delete cacheStore.owner_email_v1;
  delete store.OWNER_EMAIL;
  Object.keys(cacheStore).filter(k => k.indexOf('idt_v2_') === 0 || k.indexOf('prof_v1_') === 0).forEach(k => delete cacheStore[k]);
}
const LATE_EMAIL = 'late.owner@example.com';
const LATE = signIn('uLate', LATE_EMAIL, true, 'google');
sessionEmail = ''; sheetOwner = ''; forgetOwner();
assert.strictEqual(post(LATE, { action: 'ping' }).profile.isAdmin, false, 'nobody can be admin when the owner is unknown');
assert.strictEqual(userDocs('uLate', 'stocks').length, G.DEFAULT_UNIVERSE_.length, 'got the automatic default list');
quote('ZZCUSTOM', 99, [], 'Custom Pick Ltd');
assert.deepStrictEqual(post(LATE, { action: 'addStocks', stocks: [{ symbol: 'ZZCUSTOM' }] }).added, ['ZZCUSTOM']);
const stocksSheet = ss.getSheetByName('Stocks');
const droppedSymbol = G.readStockRows_(stocksSheet).pop().symbol;
assert.ok(G.DEFAULT_UNIVERSE_.some(x => x[0] === droppedSymbol));
stocksSheet.deleteRow(stocksSheet.getLastRow());   // a default stock the owner removed from the sheet
const sheetOn = G.readStockRows_(stocksSheet).filter(x => x.enabled).length;

sheetOwner = LATE_EMAIL; forgetOwner();
r = post(LATE, { action: 'ping' });
assert.strictEqual(r.profile.isAdmin, true, 'the sheet owner is the admin even when Session is blank');
assert.strictEqual(store.OWNER_EMAIL, LATE_EMAIL, 'owner remembered');
const late = userDocs('uLate', 'stocks');
assert.ok(G.fsGet_('users/uLate').data.migratedFromSheetAt, 'existing account upgraded: sheet data copied');
assert.ok(!late.some(s => s.symbol === droppedSymbol), 'automatic defaults not in the sheet are removed');
assert.strictEqual(late.filter(s => s.enabled).length, sheetOn + 1, 'on/off flags come from the sheet (+ the kept custom stock)');
const custom = late.find(s => s.symbol === 'ZZCUSTOM');
assert.ok(custom && custom.position === late.length, 'a stock the owner added in the app is kept, at the end');
assert.ok(userDocs('uLate', 'trades').some(t => t.notes === 'from sheet'), 'sheet trades copied into the existing account');
feedCalls.length = 0;
post(LATE, { action: 'addStocks', stocks: [{ symbol: 'ZENTEC' }] });
assert.strictEqual(feedCalls[0].feed, 'cfg', 'and it now uses the broker feed');

sheetOwner = ''; delete cacheStore.owner_email_v1;
Object.keys(cacheStore).filter(k => k.indexOf('idt_v2_') === 0).forEach(k => delete cacheStore[k]);
assert.strictEqual(post(LATE, { action: 'ping' }).profile.isAdmin, true, 'remembered owner used when nothing else answers');
sessionEmail = OWNER; delete cacheStore.owner_email_v1;
G.rememberOwnerEmail_();
assert.strictEqual(store.OWNER_EMAIL, OWNER, 'a trigger run records the owner reported by Google');
assert.match(G.myTradesScheduled.toString(), /rememberOwnerEmail_()/, 'the 1-minute trigger does that');

// Put the shared fakes back.
sessionEmail = OWNER; sheetOwner = OWNER; forgetOwner();

// ---------------- Expired Upstox token ----------------
{
  const saved = { publicBatch: G.OfficialPublicProvider_.intradayBatch, map: G.getUpstoxInstrumentMap_ };
  const savedSetting = G.setting;
  G.setting = (k, d) => (k === 'PROVIDER' ? 'UPSTOX' : savedSetting(k, d));
  store.UPSTOX_ACCESS_TOKEN = 'upstox-token-1';
  delete store.UPSTOX_TOKEN_REJECTED;
  G.FEED_OVERRIDE_ = '';
  let st = G.providerStatus_();
  assert.strictEqual(st.active, 'UPSTOX');
  assert.strictEqual(st.tokenRejected, false);
  G.getUpstoxInstrumentMap_ = () => ({ TCS: 'NSE_EQ|TCS', INFY: 'NSE_EQ|INFY' });
  let fellBack = null;
  G.OfficialPublicProvider_.intradayBatch = syms => { fellBack = syms; return {}; };
  const savedFetchAll = UrlFetchApp.fetchAll;
  UrlFetchApp.fetchAll = reqs => reqs.map(() => response(401, { errors: [{ errorCode: 'UDAPI100050', message: 'Invalid token used to access API' }] }));
  G.UpstoxProvider_.intradayBatch(['TCS', 'INFY']);
  assert.deepStrictEqual(fellBack, ['TCS', 'INFY'], 'a rejected token falls back to the free feed at once');
  st = G.providerStatus_();
  assert.strictEqual(st.active, 'NSE_PUBLIC', 'and stays on it');
  assert.strictEqual(st.selected, 'UPSTOX');
  assert.strictEqual(st.tokenRejected, true, 'the app is told the token was rejected');
  assert.ok(store.UPSTOX_TOKEN_REJECTED && store.UPSTOX_TOKEN_REJECTED.indexOf('upstox') === -1, 'the token itself is not stored again');
  store.UPSTOX_ACCESS_TOKEN = 'upstox-token-2';
  assert.strictEqual(G.providerStatus_().active, 'UPSTOX', 'a new token switches Upstox back on');
  // Live bug: PROVIDER was the default NSE_PUBLIC, so a saved token was ignored.
  G.setting = (k, d) => (k === 'PROVIDER' ? 'NSE_PUBLIC' : savedSetting(k, d));
  assert.strictEqual(G.providerStatus_().active, 'UPSTOX', 'a saved token overrides the NSE_PUBLIC default');
  G.setting = (k, d) => (k === 'PROVIDER' ? 'OFFICIAL' : savedSetting(k, d));
  assert.strictEqual(G.providerStatus_().active, 'NSE_PUBLIC', 'OFFICIAL keeps the free feed on purpose');
  G.setting = (k, d) => (k === 'PROVIDER' ? 'UPSTOX' : savedSetting(k, d));
  delete store.UPSTOX_ACCESS_TOKEN;
  assert.strictEqual(G.providerStatus_().tokenRejected, false, 'no token: missing, not rejected');
  UrlFetchApp.fetchAll = savedFetchAll;
  G.setting = savedSetting;
  G.OfficialPublicProvider_.intradayBatch = saved.publicBatch;
  G.getUpstoxInstrumentMap_ = saved.map;
  delete store.UPSTOX_TOKEN_REJECTED;
}

assert.ok(Object.keys(cacheStore).some(k => /^sym_v3_cfg_[A-Z_]+_/.test(k)), 'admin scans are cached per feed in use');
assert.ok(!Object.keys(cacheStore).some(k => /^sym_v3_cfg_[A-Z0-9&-]+$/.test(k) && !/^sym_v3_cfg_(UPSTOX|NSE_PUBLIC|YAHOO|DHAN|KITE)_/.test(k)), 'no feed-less admin cache keys');

// ---------------- india-trading-skills ports (Skills.gs) ----------------
{
  const golden = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'skills-golden.json'), 'utf8'));

  // Market regime: same label, exposure ceiling, risk score and counts as regime.py.
  golden.regime.forEach(g => {
    const rows = golden.regime_bars[g.bars].map(b => ({ date: b[0], open: b[1], high: b[2], low: b[3], close: b[4], volume: b[5] }));
    const res = G.analyseRegime_(rows, g.mode);
    const what = g.bars + ' ' + g.mode;
    assert.strictEqual(res.label, g.label, what + ': label');
    assert.strictEqual(res.exposureCeilingPct, g.ceiling, what + ': exposure ceiling');
    assert.strictEqual(res.riskScore, g.score, what + ': risk score');
    assert.strictEqual(res.distributionDays, g.d25, what + ': distribution days');
    assert.strictEqual(res.state, g.state, what + ': cycle state');
    assert.ok(Math.abs(res.trend.drawdownPct - g.drawdown_pct) < 0.011, what + ': drawdown');
    assert.ok(res.whatWouldChange.length >= 1, what + ': what would change');
  });

  // Trailing-stop ladder: same stop as risk.py trail (to the 0.05 tick).
  golden.trail.forEach(g => {
    const t = { entry: g.entry, initialStop: g.stop, stopLoss: g.stop, atr: g.atr, side: g.side === 'short' ? 'SELL' : 'BUY' };
    const tr = G.trailStop_(t, g.best);
    assert.ok(Math.abs(tr.rGained - g.R_gained) < 0.006, 'trail R ' + JSON.stringify(g));
    assert.ok(Math.abs(tr.stop - g.recommended_stop) <= 0.025 + 1e-9, 'trail stop ' + JSON.stringify(g) + ' got ' + tr.stop);
  });

  // NSE holiday feed (format of nseindia.com/api/holiday-master?type=trading).
  const parsed = G.parseNseHolidays_({ CM: [{ tradingDate: '26-Jan-2027', weekDay: 'Tuesday', description: 'Republic Day', Sr_no: 1 },
    { tradingDate: '22-Mar-2027', weekDay: 'Monday', description: 'Holi', Sr_no: 2 }, { tradingDate: 'bad' }] });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(parsed.dates)), { '2027-01-26': 'Republic Day', '2027-03-22': 'Holi' });
  assert.strictEqual(parsed.knownUntil, '2027-12-31');
  assert.strictEqual(G.parseNseHolidays_({ CM: [] }), null);
  assert.strictEqual(G.parseNseHolidays_({}), null);

  const forgetHolidays = () => { delete cacheStore.nse_holidays_v1; delete cacheStore.nse_holidays_try; delete store.NSE_HOLIDAYS_JSON; };
  forgetHolidays();
  // Apps Script never asks NSE for holidays itself (NSE stalls Google's servers past the 6-minute limit).
  const fetchBeforeHolidays = UrlFetchApp.fetch;
  const holidayUrls = [];
  UrlFetchApp.fetch = (url, opts) => { holidayUrls.push(url); return fetchBeforeHolidays(url, opts); };
  // No holiday list in the relay: the built-in 2026 list and the fixed-date holidays still work, and NSE is not retried for an hour.
  const ist = (ymd, hhmm) => new Date(ymd + 'T' + (hhmm || '10:00') + ':00+05:30');
  let cal = G.marketCalendar_(ist('2026-12-24'));
  assert.strictEqual(cal.isTradingDay, true);
  assert.strictEqual(cal.upcoming[0].name, 'Christmas');
  assert.strictEqual(cal.longBreak.days, 3, 'Fri 25 Dec to Sun 27 Dec');
  assert.match(cal.gapRisk, /shut 3 days \(Fri 25 Dec to Sun 27 Dec\)/);
  assert.ok(cacheStore.nse_holidays_try, 'a failed holiday fetch is not retried at once');
  assert.ok(!holidayUrls.some(u => /nseindia/.test(u)), 'no direct NSE request: ' + holidayUrls.join(', '));
  UrlFetchApp.fetch = fetchBeforeHolidays;
  cal = G.marketCalendar_(ist('2026-12-25'));
  assert.strictEqual(cal.isTradingDay, false);
  assert.strictEqual(cal.holidayName, 'Christmas');
  assert.strictEqual(cal.nextSessionLabel, 'Mon 28 Dec');
  cal = G.marketCalendar_(ist('2026-12-21'));
  assert.strictEqual(cal.expiry.date, '2026-12-22');
  assert.strictEqual(cal.expiry.type, 'weekly');
  cal = G.marketCalendar_(ist('2026-12-29'));
  assert.strictEqual(cal.expiry.type, 'monthly', 'last Tuesday of December');
  assert.match(cal.expiryToday, /NIFTY monthly expiry today/);
  assert.match(cal.note, /has not published its 2027 holiday list/);
  cal = G.marketCalendar_(ist('2027-01-25'));
  assert.strictEqual(cal.upcoming[0].name, 'Republic Day', 'fixed-date holidays are known before NSE publishes the year');
  assert.match(G.marketCalendar_(ist('2027-01-12')).resultsSeason, /Oct-Dec quarter/);
  assert.strictEqual(G.marketCalendar_(ist('2026-12-21')).resultsSeason, '');
  // NIFTY expiry moves to the previous session when Tuesday is a holiday (Diwali Balipratipada, 10 Nov 2026).
  assert.strictEqual(G.niftyExpiry_('2026-11-09', G.nseHolidays_()).date, '2026-11-09');

  // The relay carries NSE's list: it is used and kept as the last good copy.
  forgetHolidays();
  const savedFetch = UrlFetchApp.fetch;
  UrlFetchApp.fetch = (url, opts) => {
    if (/\/ipo-data\/ipo-board\.json$/.test(url)) {
      return response(200, { current: [], upcoming: [], details: {}, holidays: { CM: [{ tradingDate: '26-Jan-2027', description: 'Republic Day' }, { tradingDate: '23-Mar-2027', description: 'Holi' }] } });
    }
    if (/nseindia/.test(url)) throw new Error('unexpected NSE request ' + url);
    return savedFetch(url, opts);
  };
  cal = G.marketCalendar_(ist('2027-03-22'));
  assert.strictEqual(cal.upcoming[0].name, 'Holi');
  assert.strictEqual(cal.holidaySource, 'NSE holiday list');
  assert.strictEqual(cal.holidaysKnownUntil, '2027-12-31');
  assert.strictEqual(cal.note, '');
  assert.ok(JSON.parse(store.NSE_HOLIDAYS_JSON).dates['2027-03-23'], 'last good copy saved');
  UrlFetchApp.fetch = savedFetch;
  assert.strictEqual(G.addWorkingDays_('2026-12-24', 1), '2026-12-28', 'IPO dates skip exchange holidays');
  forgetHolidays();

  // Each user's trading plan.
  let p = post(ALICE, { action: 'getProfile' }).profile.plan;
  assert.strictEqual(p.capital, 100000, 'default plan');
  assert.strictEqual(p.broker, 'upstox');
  assert.strictEqual(p.saved, false);
  assert.match(post(ALICE, { action: 'updateProfile', plan: { capital: 50, riskPct: 1 } }).error, /Capital must be between/);
  assert.match(post(ALICE, { action: 'updateProfile', plan: { capital: 200000, riskPct: 9 } }).error, /Risk per trade/);
  assert.match(post(ALICE, { action: 'updateProfile', plan: { capital: 200000, dailyLossPct: 6, weeklyLossPct: 5 } }).error, /weekly loss limit/);
  assert.match(post(ALICE, { action: 'updateProfile', plan: { capital: 200000, broker: 'robinhood' } }).error, /broker/);
  r = post(ALICE, { action: 'updateProfile', plan: { capital: '250000', riskPct: 0.75, maxAllocPct: 25, leverage: 2, broker: 'zerodha', dailyLossPct: 2, weeklyLossPct: 5, monthlyLossPct: 10 } });
  assert.ok(r.ok, JSON.stringify(r));
  assert.strictEqual(r.profile.plan.capital, 250000);
  assert.strictEqual(r.profile.plan.broker, 'zerodha');
  assert.strictEqual(r.profile.plan.saved, true);
  assert.strictEqual(post(ALICE, { action: 'getProfile' }).profile.plan.riskPct, 0.75, 'plan persists');
  assert.strictEqual(post(BOB, { action: 'getProfile' }).profile.plan.capital, 100000, 'plans are per user');

  // Trailing-stop alerts from the trade monitor: once at 1R, once at 2R.
  quote('HDFCBANK', 1600, [], 'HDFC Bank');
  r = post(ALICE, { action: 'addTrade', symbol: 'HDFCBANK', type: 'SWING', side: 'BUY', entry: 1600, qty: 10, target: 1720, stopLoss: 1570, atr: 18 });
  assert.ok(r.ok, JSON.stringify(r));
  const hdfcId = r.trade.id;
  assert.strictEqual(r.trade.initialStop, 1570);
  assert.strictEqual(r.trade.atr, 18);
  // Alice removed her phone earlier, so her alerts arrive by email.
  const trailPushes = () => mails.filter(m => /Trail your stop: HDFCBANK/.test(m.subject)).map(m => ({ notification: { body: m.body || m.htmlBody || '' } }));
  mails.length = 0;
  quote('HDFCBANK', 1625, [{ t: new Date(Date.now() + 1000), o: 1610, h: 1626, l: 1609, c: 1625 }], 'HDFC Bank');
  G.myTradesScheduled();
  assert.strictEqual(trailPushes().length, 0, 'under 1R: no advice');
  quote('HDFCBANK', 1631, [{ t: new Date(Date.now() + 2000), o: 1625, h: 1632, l: 1624, c: 1631 }], 'HDFC Bank');
  G.myTradesScheduled();
  let tp = trailPushes();
  assert.strictEqual(tp.length, 1, '1R: one alert');
  assert.match(tp[0].notification.body, /to ₹1600\.00 \(breakeven/);
  mails.length = 0;
  G.myTradesScheduled();
  assert.strictEqual(trailPushes().length, 0, 'not repeated');
  quote('HDFCBANK', 1600, [{ t: new Date(Date.now() + 3000), o: 1620, h: 1620, l: 1600, c: 1600 }], 'HDFC Bank');
  G.myTradesScheduled();
  quote('HDFCBANK', 1664, [{ t: new Date(Date.now() + 4000), o: 1650, h: 1665, l: 1649, c: 1664 }], 'HDFC Bank');
  G.myTradesScheduled();
  tp = trailPushes();
  assert.strictEqual(tp.length, 1, '2R: one more alert');
  assert.match(tp[0].notification.body, /to ₹1637\.00 \(1\.5 x ATR/, '1664 - 1.5 x 18');
  r = post(ALICE, { action: 'listTrades' });
  const hdfc = r.trades.find(t => t.id === hdfcId);
  assert.strictEqual(hdfc.bestPrice, 1664);
  assert.strictEqual(hdfc.trailStage, 2);
  assert.strictEqual(hdfc.trail.stop, 1637);
  // The user moves the stop as advised (above the entry, below the price): 1R stays measured from the first stop.
  assert.match(post(ALICE, { action: 'updateTrade', id: hdfcId, stopLoss: 1670 }).error, /trailed stop must stay below the current price/);
  r = post(ALICE, { action: 'updateTrade', id: hdfcId, stopLoss: 1637 });
  assert.ok(r.ok, JSON.stringify(r));
  assert.strictEqual(r.trade.initialStop, 1570);
  assert.strictEqual(r.trade.trail.tighter, false, 'already at the advised stop');
  r = post(ALICE, { action: 'closeTrade', id: hdfcId, exitPrice: 1650 });
  assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(r.trade.closedDate) && r.trade.closedMs > 0, 'close date for the loss limits');
  post(ALICE, { action: 'deleteTrade', id: hdfcId });

  // The dashboard carries the regime and the calendar; failures never break it.
  forgetHolidays();
  delete cacheStore.regime_v1;
  dash = post(ALICE, { action: 'dashboard', refresh: true });
  assert.ok(dash.ok);
  assert.strictEqual(dash.regime.ok, false, 'no NIFTY candles in tests: reported, not thrown');
  assert.strictEqual(dash.calendar.ok, true);
  delete cacheStore.regime_v1;
  forgetHolidays();
}

// ---------------- Swing rule (Scanner.gs: buy the 20-day high, sell the 3-month low) ----------------
{
  const day = i => new Date(Date.UTC(2026, 6, 1, 3, 45) + i * 86400000);   // 09:15 IST
  // 100 quiet days; the older half dipped to 95, so the 3-month (63-session) low is 95 and the 20-day low 99.
  const flat = n => Array.from({ length: n }, (_, i) => ({ t: day(i), o: 100, h: 101, l: i < 50 ? 95 : 99, c: 100, v: 1e6 }));
  const run = b => G.analyseSwingSymbol('TEST', 'Test', { bars: b }, null);
  G.swingSessionMemo_ = null; market = { state: 'CLOSED', label: 'Closed' };
  assert.strictEqual(run(flat(80)), null, 'too little history to replay the rule');
  const bars = flat(100);
  bars.push({ t: day(100), o: 100.5, h: 103, l: 100.4, c: 102.5, v: 2e6 });
  let s = run(bars);
  assert.strictEqual(s.signal, 'SWING BUY', 'close above the 20-day high');
  assert.strictEqual(s.indicators.high20, 101);
  assert.strictEqual(s.indicators.low20, 99);
  assert.strictEqual(s.indicators.exitLow, 95);
  assert.strictEqual(s.exitBelow, 95, 'the exit is the 3-month low');
  assert.strictEqual(s.exitName, '3-month low');
  assert.match(s.reasons[1], /sell on a close below the 3-month low/);
  assert.strictEqual(s.target, null, 'the rule has no target');
  assert.ok(Math.abs(s.stopLoss - (102.5 - 2 * s.indicators.atr)) < 0.02, '2 x ATR stop (both rounded to the paisa)');
  assert.strictEqual(s.provisional, false);
  assert.strictEqual(s.score, 100, 'at the top of its 20-day range');
  bars.push({ t: day(101), o: 102.6, h: 103.5, l: 101.8, c: 103, v: 1e6 });
  s = run(bars);
  assert.strictEqual(s.signal, 'HOLD', 'the rule bought at the open and is holding');
  assert.strictEqual(s.since.entry, 102.6);
  assert.ok(s.stopLoss > 98 && s.stopLoss < 98.8, 'stop 2 x ATR under the fill');
  const dip = bars.concat([{ t: day(102), o: 101, h: 101, l: 98.8, c: 98.9, v: 1e6 }]);
  s = run(dip);
  assert.strictEqual(s.signal, 'HOLD', 'a close under the 20-day low but above the 3-month low keeps the position');
  assert.match(s.reasons[0], /holding while it closes above the 3-month low/);
  // A long trend lifts the 3-month low above the first stop; a close under it sells.
  const trend = bars.slice();
  let p = 103;
  for (let k = 0; k < 70; k++) { p += 0.5; trend.push({ t: day(102 + k), o: p - 0.2, h: p + 0.5, l: p - 0.5, c: p, v: 1e6 }); }
  s = run(trend);
  assert.strictEqual(s.signal, 'HOLD', 'still in the trend');
  const exitLow = s.exitBelow;
  assert.strictEqual(exitLow, 106, 'the 3-month low rose with the trend (from 95)');
  assert.ok(exitLow > s.stopLoss, 'now above the first stop');
  trend.push({ t: day(172), o: p - 1, h: p - 1, l: exitLow - 1, c: exitLow - 0.5, v: 2e6 });
  s = run(trend);
  assert.strictEqual(s.signal, 'SWING SELL', 'a close below the 3-month low');
  assert.match(s.reasons[0], /Closed below the 3-month low .*sell if you hold it/);
  assert.strictEqual(s.stopHit, null, 'not the stop');
  const broke = flat(100).concat([{ t: day(100), o: 96, h: 96, l: 94, c: 94.5, v: 1e6 }]);
  assert.strictEqual(run(broke).signal, 'SWING SELL', 'flat but closed below the 3-month low: sell if you hold it');
  const near = flat(100).concat([{ t: day(100), o: 100, h: 100.6, l: 99.5, c: 100.5, v: 1e6 }]);
  s = run(near);
  assert.strictEqual(s.signal, 'WATCH');
  assert.strictEqual(s.triggerAbove, 101);
  const wide = flat(100).map((b, i) => Object.assign({}, b, { h: i % 2 ? 110 : 101, l: i % 2 ? 90 : 99 }));
  wide.push({ t: day(100), o: 95, h: 96, l: 94, c: 95, v: 1e6 });
  assert.strictEqual(run(wide).signal, 'AVOID');
  // During the session the last daily bar is still forming: provisional.
  G.swingSessionMemo_ = null; market = { state: 'OPEN', label: 'Live' };
  const live = flat(100).concat([{ t: new Date(), o: 100.5, h: 103, l: 100.4, c: 102.5, v: 2e6 }]);
  s = run(live);
  assert.strictEqual(s.signal, 'SWING BUY');
  assert.strictEqual(s.provisional, true);
  assert.ok(s.warnings.some(w => /Not final until the 15:30 close/.test(w)));
  assert.match(s.reasons[0], /^Trading above/);
  // A SELL from the rule's stop, touched during the bar while the close stays above both lows.
  G.swingSessionMemo_ = null; market = { state: 'CLOSED', label: 'Closed' };
  const held = bars.slice(0, 102);
  const stop = run(held).stopLoss;
  held.push({ t: day(102), o: 101, h: 101.5, l: stop - 0.2, c: 100, v: 1e6 });
  s = run(held);
  assert.strictEqual(s.signal, 'SWING SELL', 'the stop was hit');
  assert.strictEqual(s.stopHit, stop);
  assert.match(s.reasons[0], /^Hit the rule's 2 x ATR stop on .* at .*sell if you still hold it/);
  assert.ok(!/today/.test(s.reasons[0]), 'a closed bar is not "today"');
  // Intraday scoring still reads only the last ~6 months of daily bars.
  const year = { ok: true, bars: flat(250) };
  assert.strictEqual(G.intradayDaily_(year).bars.length, G.CONFIG.INTRADAY_DAILY_BARS);
  assert.strictEqual(year.bars.length, 250, 'the swing rule keeps the whole year');
  // The track record confirms a stop call by the bar's low, a close call by the close.
  const ymd = i => G.istYmd_(day(i));
  const series = { ok: true, bars: Array.from({ length: 13 }, (_, i) => ({ t: day(80 + i).getTime(), o: 100, h: 101, l: i ? 99 : stop - 0.2, c: 100 })) };
  const later = ymd(100);
  const viaStop = G.scoreSwingCall_({ label: 'SWING SELL', trigger: 'STOP', level: stop, date: ymd(80), status: 'PENDING' }, series, later);
  assert.strictEqual(viaStop.status, 'CLOSED', 'stop touched: the sell counts');
  assert.strictEqual(viaStop.exitReason, 'TEN_SESSIONS');
  const viaClose = G.scoreSwingCall_({ label: 'SWING SELL', trigger: 'CLOSE', level: 99, date: ymd(80), status: 'PENDING' }, series, later);
  assert.strictEqual(viaClose.status, 'UNCONFIRMED', 'closed above the level: does not count');
}

// ---------------- Live track record (SignalLog.gs) ----------------
{
  const today = G.istYmd_(new Date());
  const ymd = today.replace(/-/g, '');
  const clearLog = () => [...db.keys()].filter(p => /^signal(Log|Stats)\//.test(p)).forEach(p => db.delete(p));
  const clearSeen = () => Object.keys(cacheStore).filter(k => k.indexOf('siglog_') === 0 || k === 'sigstats_v1').forEach(k => delete cacheStore[k]);
  clearLog(); clearSeen();

  // Recording: intraday calls only while live, the first sighting wins; swing calls by their bar date.
  const intra = [{ symbol: 'TCS', signal: 'BUY', ltp: 3000, stopLoss: 2980, target: 3040, score: 70 },
    { symbol: 'INFY', signal: 'STRONG SELL', ltp: 1500, stopLoss: 1510, target: 1480, score: 80 },
    { symbol: 'WIPRO', signal: 'WAIT', ltp: 300, stopLoss: 295, target: 310, score: 50 }];
  const swingCalls = [{ symbol: 'SBIN', signal: 'SWING BUY', ltp: 800, sessionDate: '2026-12-18', indicators: { high20: 790, low20: 740, atr: 12 } },
    { symbol: 'ITC', signal: 'HOLD', ltp: 400, sessionDate: '2026-12-18', indicators: { high20: 410, low20: 380, atr: 6 } },
    { symbol: 'HDFCBANK', signal: 'SWING SELL', ltp: 700, sessionDate: '2026-12-18', indicators: { high20: 760, low20: 720, exitLow: 705, atr: 10 } }];
  assert.strictEqual(G.recordSignals_(intra, swingCalls, false), 2, 'market closed: only the swing buy and sell are logged');
  assert.strictEqual(G.recordSignals_(intra, swingCalls, true), 2, 'live: the two intraday calls; the swing call is already in');
  assert.strictEqual(G.recordSignals_(intra, swingCalls, true), 0, 'seen before: no writes');
  assert.strictEqual(G.fsGet_('signalLog/I_' + ymd + '_TCS_L').data.status, 'OPEN');
  assert.strictEqual(G.fsGet_('signalLog/I_' + ymd + '_INFY_S').data.side, 'SHORT');
  assert.strictEqual(G.fsGet_('signalLog/S_20261218_SBIN_B').data.level, 790);
  assert.strictEqual(G.fsGet_('signalLog/S_20261218_HDFCBANK_X').data.level, 705, 'a sell is judged against the 3-month low');
  assert.strictEqual(G.fsGet_('signalLog/S_20261218_HDFCBANK_X').data.trigger, 'CLOSE');
  assert.ok(!G.fsGet_('signalLog/I_' + ymd + '_WIPRO_L'), 'WAIT is not a call');
  clearSeen();
  G.recordSignals_([Object.assign({}, intra[0], { ltp: 3010 })], [], true);
  assert.strictEqual(G.fsGet_('signalLog/I_' + ymd + '_TCS_L').data.price, 3000, 'a later sighting never overwrites the first');
  clearLog(); clearSeen();

  // Scoring intraday calls from 5-minute bars (a past session, so any phase scores it).
  const d = '2026-12-17';
  const t = (hh, mm, date) => new Date((date || d) + 'T' + pad(hh) + ':' + pad(mm) + ':00+05:30');
  const bar = (hh, mm, o, h, l, c, date) => ({ t: t(hh, mm, date), o, h, l, c, v: 1000 });
  const call = (id, data) => G.fsSet_('signalLog/' + id, Object.assign({ kind: 'INTRADAY', date: d, status: 'OPEN' }, data));
  call('I_20261217_TCS_L', { symbol: 'TCS', label: 'BUY', side: 'LONG', at: t(10, 2), price: 3000, stop: 2980, target: 3040 });
  call('I_20261217_INFY_S', { symbol: 'INFY', label: 'SELL', side: 'SHORT', at: t(11, 0), price: 1500, stop: 1510, target: 1480 });
  call('I_20261217_WIPRO_L', { symbol: 'WIPRO', label: 'BUY', side: 'LONG', at: t(14, 0), price: 300, stop: 297, target: 306 });
  call('I_' + ymd + '_LT_L', { symbol: 'LT', label: 'STRONG BUY', side: 'LONG', date: today, at: t(10, 0, today), price: 3500, stop: 3480, target: 3540 });
  quote('TCS', 3044, [bar(10, 0, 2995, 3001, 2994, 3000), bar(10, 5, 3001, 3010, 2999, 3008), bar(10, 10, 3008, 3045, 3005, 3044)]);
  quote('INFY', 1511, [bar(11, 0, 1500, 1501, 1499, 1499), bar(11, 5, 1499, 1512, 1498, 1511)]);
  quote('WIPRO', 300.7, [bar(14, 5, 300, 301, 299.5, 300.5), bar(15, 10, 300.5, 301, 300, 300.8), bar(15, 15, 300.9, 301, 300.5, 300.7)]);
  quote('LT', 3520, [bar(10, 5, 3501, 3510, 3499, 3505, today), bar(15, 15, 3520, 3521, 3519, 3520, today)]);

  // Swing calls from daily bars (150 weekdays from 25 May 2026, all before today); the calls are on day K.
  const K = 70;
  const days = [];
  for (let x = new Date(Date.UTC(2026, 4, 25)); days.length < 150; x = new Date(x.getTime() + 86400000)) {
    if (x.getUTCDay() % 6) days.push(x.toISOString().slice(0, 10));
  }
  const dbar = (i, o, h, l, c) => ({ t: new Date(days[i] + 'T09:15:00+05:30'), o, h, l, c, v: 1e6 });
  const series = edit => ({ ok: true, bars: days.map((x, i) => edit(i) || dbar(i, 100, 101, 99, 100)) });
  // SBIN: a breakout, then a steady 70-session rise (with one dip under its 20-day low that must not sell),
  // then a close under the 3-month low, which by then sits far above the first stop.
  const up = i => 103 + 0.5 * (i - K);
  dailyQuotes.SBIN = series(i => i === K ? dbar(i, 100.5, 103, 100.4, 102.5)
    : i === K + 1 ? dbar(i, 102.6, 104, 102.1, 103.5)
    : i === K + 40 ? dbar(i, up(i) - 0.2, up(i), 110.5, 111)
    : i > K + 1 && i <= K + 70 ? dbar(i, up(i) - 0.2, up(i) + 0.5, up(i) - 0.5, up(i))
    : i === K + 71 ? dbar(i, 137, 137, 105.5, 106) : i === K + 72 ? dbar(i, 105.8, 106, 105, 105.5) : null);
  dailyQuotes.ITC = series(i => i === K ? dbar(i, 100.5, 103, 100.4, 102.5) : null);
  dailyQuotes.HDFCBANK = series(i => i === K ? dbar(i, 99.5, 99.6, 96.5, 97) : i === K + 1 ? dbar(i, 96.8, 97, 95, 95.5)
    : i > K + 1 ? dbar(i, 95, 96, 94, 94 - (i - K - 1) * 0.1) : null);
  const swing = (id, data) => G.fsSet_('signalLog/' + id, Object.assign({ kind: 'SWING', side: 'LONG', date: days[K], status: 'PENDING', atr: 2 }, data));
  swing('S_SBIN_B', { symbol: 'SBIN', label: 'SWING BUY', level: 101, price: 102.5 });
  swing('S_ITC_B', { symbol: 'ITC', label: 'SWING BUY', level: 105, price: 102.5 });
  swing('S_HDFCBANK_X', { symbol: 'HDFCBANK', label: 'SWING SELL', level: 99, price: 97 });

  delete store.SIGLOG_PHASE; delete store.SIGLOG_SWING_DAY;
  clockMin = 600;
  let res = G.updateSignalLog_();
  assert.strictEqual(res.closed, 6, JSON.stringify(res));
  const doc = id => G.fsGet_('signalLog/' + id).data;
  assert.deepStrictEqual([doc('I_20261217_TCS_L').exitReason, doc('I_20261217_TCS_L').fill, doc('I_20261217_TCS_L').r], ['TARGET', 3002.5, 1.6],
    'fill at the next bar open + 5 bps; target hit');
  assert.deepStrictEqual([doc('I_20261217_INFY_S').exitReason, doc('I_20261217_INFY_S').r], ['STOP', -1.06], 'short stopped in the fill bar');
  assert.deepStrictEqual([doc('I_20261217_WIPRO_L').exitReason, doc('I_20261217_WIPRO_L').exit], ['SQUARE_OFF', 300.75], 'out at the 15:15 open');
  assert.strictEqual(doc('I_' + ymd + '_LT_L').status, 'OPEN', "today's call waits for 15:20");
  assert.deepStrictEqual([doc('S_SBIN_B').status, doc('S_SBIN_B').exitReason, doc('S_SBIN_B').entryDate, doc('S_SBIN_B').sessions, doc('S_SBIN_B').r],
    ['CLOSED', 'TRAIL', days[K + 1], 72, 0.77], 'confirmed, next-open fill, held through the dip, out at the open after a close below the 3-month low');
  assert.strictEqual(doc('S_ITC_B').status, 'UNCONFIRMED', 'did not close above the level');
  assert.strictEqual(doc('S_HDFCBANK_X').status, 'CLOSED');
  assert.strictEqual(doc('S_HDFCBANK_X').exitReason, 'TEN_SESSIONS');
  assert.ok(doc('S_HDFCBANK_X').movePct < 0, 'price lower 10 sessions after the sell call');
  assert.ok(G.updateSignalLog_().skipped, 'at most once per phase');
  clockMin = 15 * 60 + 25;
  res = G.updateSignalLog_();
  assert.strictEqual(doc('I_' + ymd + '_LT_L').exitReason, 'SQUARE_OFF', 'after 15:20 today\'s calls are scored too');

  // What the app reads.
  let rec = post(ALICE, { action: 'signalRecord' });
  assert.ok(rec.ok);
  assert.strictEqual(rec.recent.length, 7);
  assert.strictEqual(rec.since, d < days[K] ? d : days[K], 'since the earliest scored call');
  assert.strictEqual(rec.recent[0].d, today, 'newest first');
  assert.ok(rec.recent.some(c => c.k === 'S' && c.st === 'UNCONFIRMED'));
  const tcs = rec.recent.find(c => c.s === 'TCS');
  assert.deepStrictEqual([tcs.k, tcs.sd, tcs.f, tcs.x, tcs.w], ['I', 'LONG', 3002.5, 3038.48, 'TARGET']);
  assert.ok(cacheStore.sigstats_v1, 'cached for the next user');
  clearLog(); clearSeen();
  clockMin = 600;

  // Swing trades may skip the target; intraday trades may not.
  r = post(ALICE, { action: 'addTrade', symbol: 'TCS', type: 'INTRADAY', side: 'BUY', entry: 3000, qty: 1, target: '', stopLoss: 2980 });
  assert.match(r.error, /Enter a target price/);
  quote('SBIN', 800, [{ t: new Date(Date.now() + 1000), o: 799, h: 801, l: 798, c: 800 }], 'State Bank of India');
  r = post(ALICE, { action: 'addTrade', symbol: 'SBIN', type: 'SWING', side: 'BUY', entry: 800, qty: 5, target: '', stopLoss: 776, atr: 12 });
  assert.ok(r.ok, JSON.stringify(r));
  assert.strictEqual(r.trade.target, null);
  const sbinId = r.trade.id;

  // Near the close, a swing buy under its 3-month low gets one exit alert.
  const exitBars = Array.from({ length: 70 }, (_, i) => ({ t: new Date(Date.now() - (70 - i) * 86400000), o: 800, h: 805, l: 795, c: 800 }));
  exitBars.push({ t: new Date(), o: 796, h: 797, l: 785, c: 790 });
  dailyQuotes.SBIN = { ok: true, bars: exitBars };
  quote('SBIN', 790, [{ t: new Date(Date.now() + 2000), o: 796, h: 797, l: 785, c: 790 }], 'State Bank of India');
  G.swingSessionMemo_ = null; market = { state: 'LATE', label: 'Open' };
  clockMin = 15 * 60 + 22;
  delete store.SWING_EXIT_DAY;
  mails.length = 0;
  G.myTradesScheduled();
  // Every holder of an open SBIN swing buy is told (the admin's migrated test trades too); check Alice's.
  const exitMails = () => mails.filter(m => m.to === 'alice@example.com' && /Swing exit: SBIN/.test(m.subject));
  assert.strictEqual(exitMails().length, 1, 'one exit alert');
  assert.match(exitMails()[0].body || exitMails()[0].htmlBody || '', /3-month low ₹795\.00/);
  r = post(ALICE, { action: 'listTrades' });
  assert.ok(r.trades.find(x => x.id === sbinId).exitSignalAt, 'shown on the trade');
  assert.strictEqual(r.trades.find(x => x.id === sbinId).ltp, 790, 'the price check still ran');
  delete store.SWING_EXIT_DAY;
  G.myTradesScheduled();
  assert.strictEqual(exitMails().length, 1, 'never repeated for the same trade');
  post(ALICE, { action: 'deleteTrade', id: sbinId });
  G.swingSessionMemo_ = null; market = { state: 'OPEN', label: 'Live' };
  clockMin = 600;
  delete dailyQuotes.SBIN;

  // Renamed NSE symbols move over in watchlists.
  const hadEternal = G.fsGet_('users/uAlice/stocks/ETERNAL');
  G.fsDelete_('users/uAlice/stocks/ETERNAL');
  G.fsSet_('users/uAlice/stocks/ZOMATO', { symbol: 'ZOMATO', name: 'Zomato', enabled: true, position: 77 });
  r = post(ALICE, { action: 'listStocks' });
  assert.ok(r.stocks.some(x => x.symbol === 'ETERNAL' && x.enabled), 'ZOMATO is now ETERNAL');
  assert.ok(!r.stocks.some(x => x.symbol === 'ZOMATO'));
  assert.strictEqual(G.fsGet_('users/uAlice/stocks/ETERNAL').data.position, 77, 'keeps its place in the list');
  G.fsSet_('users/uAlice/stocks/ETERNAL', { enabled: false }, { merge: true });
  G.fsSet_('users/uAlice/stocks/ZOMATO', { symbol: 'ZOMATO', name: 'Zomato', enabled: true, position: 78 });
  r = post(ALICE, { action: 'listStocks' });
  assert.ok(r.stocks.some(x => x.symbol === 'ETERNAL' && x.enabled) && !r.stocks.some(x => x.symbol === 'ZOMATO'),
    'both listed: the old one goes, and the new one is switched on');
  assert.strictEqual(G.renamedSymbol_('ZOMATO'), 'ETERNAL');
  if (hadEternal) G.fsSet_('users/uAlice/stocks/ETERNAL', hadEternal.data); else G.fsDelete_('users/uAlice/stocks/ETERNAL');
}

// ---------------- NIFTY option calls (Options.gs, owner only) ----------------
{
  // Black-Scholes matches the fno-options-analysis skill's options.py bs() (r 6%, no dividend).
  [[23050, 23200, 3 / 365, 0.14, 'CE', 60.597, 0.32066, -18.6571], [23050, 23200, 3 / 365, 0.14, 'PE', 199.1587, -0.67934, -14.8453],
   [24206.9, 24050, 0.5 / 365, 0.12, 'CE', 162.1436, 0.93121, -17.9222], [24000, 24350, 6 / 365, 0.2, 'PE', 443.6176, -0.69614, -15.1148]]
    .forEach(([s, k, t, iv, kind, price, delta, theta]) => {
      const b = G.optBs_(s, k, t, iv, kind);
      assert.ok(Math.abs(b.price - price) < 5e-4 && Math.abs(b.delta - delta) < 5e-5 && Math.abs(b.theta - theta) < 5e-4,
        kind + ' ' + k + ': ' + JSON.stringify(b));
    });
  assert.ok(Math.abs(G.optImpliedVol_(G.optBs_(24100, 24200, 2 / 365, 0.135, 'CE').price, 24100, 24200, 2 / 365, 'CE') - 0.135) < 1e-6);
  assert.strictEqual(G.optBs_(24300, 24200, 0, 0.13, 'CE').price, 100, 'expired: intrinsic value');
  assert.strictEqual(Math.round(G.optYears_('2026-12-22', Date.parse('2026-12-22T09:30:00+05:30')) * 365 * 24), 6, 'hours to 15:30 on expiry day');
  assert.strictEqual(G.optPickExpiry_(['2026-12-22', '2026-12-29'], '2026-12-22'), '2026-12-29', 'never trades expiry day itself');
  assert.strictEqual(G.optPickExpiry_(['2026-12-22', '2026-12-29'], '2026-12-21'), '2026-12-22');
  assert.strictEqual(G.optPickExpiry_(['2026-12-22'], '2026-12-23'), null);
  assert.deepStrictEqual([G.optAtmStrike_(24224.9), G.optAtmStrike_(24225.1), G.optTick_(12.3456)], [24200, 24250, 12.35]);

  // NIFTY's call becomes an option buy; premium stop and target are NIFTY's levels repriced.
  const now = Date.parse('2026-12-21T10:00:00+05:30');
  const idx = { signal: 'BUY', direction: 'LONG', ltp: 24200, entry: 24200, stopLoss: 24120, target: 24360, score: 72, riskReward: 2,
    reasons: ['Above VWAP'], warnings: [] };
  const leg = { kind: 'CE', strike: 24200, expiry: '2026-12-29', ltp: 150, iv: 0.13, lotSize: 65, spot: 24200, instrumentKey: 'NSE_FO|1' };
  let c = G.optCallFromIndex_(idx, leg, now);
  const yrs = G.optYears_('2026-12-29', now);
  const model = s => G.optBs_(s, 24200, yrs, 0.13, 'CE').price;
  assert.strictEqual(c.signal, 'BUY CE');
  assert.strictEqual(c.contract, 'NIFTY 24200 CE');
  assert.strictEqual(c.stop, G.optTick_(150 + model(24120) - model(24200)), 'stop = premium at NIFTY\'s stop');
  assert.strictEqual(c.target, G.optTick_(150 + model(24360) - model(24200)));
  assert.ok(c.stop < 150 && c.target > 150 && Math.abs(c.stop * 20 - Math.round(c.stop * 20)) < 1e-9, '5-paise ticks');
  assert.strictEqual(c.perLotRisk, Math.round((150 - c.stop) * 65 * 100) / 100);
  assert.ok(!c.warnings.some(w => /Expires/.test(w)), 'a week left: no expiry warning');
  c = G.optCallFromIndex_(idx, Object.assign({}, leg, { expiry: '2026-12-22' }), now);
  assert.ok(c.warnings.some(w => /Expires/.test(w)), 'expiring tomorrow is flagged');
  c = G.optCallFromIndex_(Object.assign({}, idx, { signal: 'STRONG SELL', direction: 'SHORT', stopLoss: 24280, target: 24040 }),
    Object.assign({}, leg, { kind: 'PE' }), now);
  assert.deepStrictEqual([c.signal, c.strong, c.kind], ['BUY PE', true, 'PE'], 'a NIFTY sell buys a put; never an option sale');
  assert.ok(c.stop < 150 && c.target > 150);
  assert.strictEqual(G.optCallFromIndex_(Object.assign({}, idx, { signal: 'WAIT' }), leg, now), null, 'WAIT is not a call');
  assert.throws(() => G.optCallFromIndex_(idx, Object.assign({}, leg, { kind: 'PE' }), now), /does not match/);

  // Index mode: NIFTY trades no volume, so the score is out of 85 rescaled to 100 and there is no thin-volume warning.
  const sessionDays = ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18'];
  const ibars = [];
  sessionDays.forEach((d, k) => {
    for (let i = 0; i < 75; i++) {
      const p = 24000 + k * 40 + i * 1.2 + (i % 4) * 3;
      ibars.push({ t: new Date(Date.parse(d + 'T09:15:00+05:30') + i * 300000), o: p - 2, h: p + 4, l: p - 4, c: p + 2, v: 0 });
    }
  });
  const dbars = Array.from({ length: 130 }, (_, i) => ({ t: new Date(Date.parse('2026-06-01T09:15:00+05:30') + i * 86400000),
    o: 22000 + i * 15, h: 22030 + i * 15, l: 21980 + i * 15, c: 22010 + i * 15, v: 0 }));
  const intraIn = { ok: true, bars: ibars, ltp: ibars[ibars.length - 1].c, prevClose: ibars[299].c };
  const mkt = { ok: true, strength: 6, bias: 'BULLISH' };
  const plain = G.analyseSymbol('NIFTY', 'NIFTY 50', intraIn, { ok: true, bars: dbars }, mkt);
  const asIndex = G.analyseSymbol('NIFTY', 'NIFTY 50', intraIn, { ok: true, bars: dbars }, mkt, { index: true });
  assert.strictEqual(asIndex.breakdown.volume, 0);
  assert.ok(Math.abs(asIndex.score - Math.min(100, plain.score * 100 / 85)) <= 1, plain.score + ' -> ' + asIndex.score);
  assert.ok(plain.warnings.some(w => /Thin volume/.test(w)) && !asIndex.warnings.some(w => /Thin volume/.test(w)));

  // Upstox candles: past days plus today's session (intraday API), merged on time; the intraday copy wins.
  const savedFetchAll = UrlFetchApp.fetchAll;
  const upstoxUrls = [];
  const candle = b => [new Date(b.t).toISOString(), b.o, b.h, b.l, b.c, b.v || 0, 0];
  const newestFirst = list => list.slice().reverse().map(candle);
  const route = {};
  UrlFetchApp.fetchAll = reqs => reqs.map(r => {
    upstoxUrls.push(r.url);
    assert.ok(/^Bearer upstox-/.test(r.headers.Authorization), 'the Upstox token is sent');
    for (const k of Object.keys(route)) if (r.url.indexOf(k) !== -1) return route[k](r.url);
    throw new Error('unexpected fetchAll ' + r.url);
  });
  const past = [{ t: Date.parse('2026-12-18T15:20:00+05:30'), o: 1, h: 2, l: 1, c: 2 }, { t: Date.parse('2026-12-18T15:25:00+05:30'), o: 2, h: 3, l: 2, c: 3 },
    { t: Date.parse('2026-12-21T09:15:00+05:30'), o: 3, h: 4, l: 3, c: 3.5 }];
  const todays = [{ t: Date.parse('2026-12-21T09:15:00+05:30'), o: 3, h: 4, l: 3, c: 3.9 }, { t: Date.parse('2026-12-21T09:20:00+05:30'), o: 3.9, h: 5, l: 3.8, c: 4.5 }];
  route['/v3/historical-candle/intraday/NSE_EQ%7CTCS/'] = () => response(200, { status: 'success', data: { candles: newestFirst(todays) } });
  route['/v3/historical-candle/NSE_EQ%7CTCS/'] = () => response(200, { status: 'success', data: { candles: newestFirst(past) } });
  const savedMap = G.getUpstoxInstrumentMap_;
  G.getUpstoxInstrumentMap_ = () => ({ TCS: 'NSE_EQ|TCS' });
  store.UPSTOX_ACCESS_TOKEN = 'upstox-token-opt';
  let feed = G.UpstoxProvider_.intradayBatch(['TCS']).TCS;
  assert.ok(feed.ok, JSON.stringify(feed));
  assert.deepStrictEqual(feed.bars.map(b => b.c), [2, 3, 3.9, 4.5], 'stock feed: yesterday from history, today from the intraday API');
  assert.strictEqual(feed.ltp, 4.5);
  assert.strictEqual(upstoxUrls.filter(u => u.indexOf('/intraday/') !== -1).length, 1, 'one intraday request a stock');
  G.getUpstoxInstrumentMap_ = savedMap;

  // The API, end to end, on faked Upstox data.
  const today = G.istYmd_(new Date());
  const ymd = today.replace(/-/g, '');
  const days5 = [];
  for (let d = G.ymdAdd_(today, -1); days5.length < 4; d = G.ymdAdd_(d, -1)) if (new Date(d + 'T00:00:00Z').getUTCDay() % 6) days5.unshift(d);
  days5.push(today);
  const nbars = [];
  days5.forEach((d, k) => {
    const n = d === today ? 30 : 75;
    for (let i = 0; i < n; i++) {
      const p = 24100 + k * 20 + i * 0.8;
      nbars.push({ t: Date.parse(d + 'T09:15:00+05:30') + i * 300000, o: p - 1, h: p + 3, l: p - 3, c: p + 1 });
    }
  });
  const todayStart = nbars.length - 30;
  route['/v3/historical-candle/intraday/NSE_INDEX%7CNifty%2050/'] = () => response(200, { data: { candles: newestFirst(nbars.slice(todayStart)) } });
  route['/v3/historical-candle/NSE_INDEX%7CNifty%2050/'] = () => response(200, { data: { candles: newestFirst(nbars.slice(0, todayStart + 3)) } });
  const E1 = G.ymdAdd_(today, 1), E2 = G.ymdAdd_(today, 8);
  route['/v2/option/contract?instrument_key=NSE_INDEX%7CNifty%2050'] = () => response(200, { status: 'success', data: [
    { expiry: today, lot_size: 65, instrument_type: 'CE', strike_price: 24200 }, { expiry: E2, lot_size: 65, instrument_type: 'PE', strike_price: 24200 },
    { expiry: E1, lot_size: 65, instrument_type: 'CE', strike_price: 24200 }] });
  const SPOT = 24212.4;
  route['/v2/option/chain?instrument_key=NSE_INDEX%7CNifty%2050&expiry_date=' + E1] = () => response(200, { status: 'success',
    data: [24100, 24150, 24200, 24250, 24300].map(k => ({ expiry: E1, strike_price: k, underlying_spot_price: SPOT,
      call_options: { instrument_key: 'NSE_FO|C' + k, market_data: { ltp: k === 24200 ? 95.5 : 60, bid_price: 95.4, ask_price: 95.6, oi: 1e6 },
        option_greeks: { delta: 0.52, iv: 12.5 } },
      put_options: { instrument_key: 'NSE_FO|P' + k, market_data: { ltp: k === 24200 ? 88 : 50, bid_price: 87.9, ask_price: 88.1, oi: 9e5 },
        option_greeks: { delta: -0.48, iv: 13.1 } } })) });
  const savedYahoo = G.YahooProvider_.batch;
  G.YahooProvider_.batch = (syms, interval, range, isIndex) => {
    assert.deepStrictEqual([syms[0], interval, range, isIndex], ['^NSEI', '1d', '1y', true]);
    return { '^NSEI': { ok: true, bars: Array.from({ length: 250 }, (_, i) => ({ t: new Date(Date.parse(today + 'T09:15:00+05:30') - (249 - i) * 86400000),
      o: 23000, h: 23100, l: 22900, c: 23050, v: 0 })) } };
  };
  const savedAnalyse = G.analyseSymbol, savedMarket = G.analyseMarket;
  let seen = null, marketIn = null, forced = { signal: 'BUY', direction: 'LONG' };
  G.analyseSymbol = (sym, name, intra, day, m, opts) => {
    const r = savedAnalyse(sym, name, intra, day, m, opts);
    seen = { sym, intra, day, opts };
    return Object.assign(r, forced, { stopLoss: r.ltp + (forced.direction === 'LONG' ? -60 : 60), target: r.ltp + (forced.direction === 'LONG' ? 120 : -120) });
  };
  G.analyseMarket = n => { marketIn = n; return savedMarket(); };
  const savedSetting = G.setting;
  G.setting = (k, d) => (k === 'PROVIDER' ? 'UPSTOX' : savedSetting(k, d));
  delete store.UPSTOX_TOKEN_REJECTED;
  const resetOpt = () => ['optcall_v1', 'optmeta_v1', 'optdaily_v1', 'siglog_O_' + ymd + '_CE', 'siglog_O_' + ymd + '_PE']
    .forEach(k => delete cacheStore[k]);
  resetOpt();
  G.fsDelete_('signalLog/O_' + ymd + '_CE');
  market = { state: 'OPEN', label: 'Live' };

  assert.strictEqual(post(ALICE, { action: 'optionCall' }).code, 'FORBIDDEN', 'owner only');
  r = post(ADMIN, { action: 'optionCall', refresh: true });
  assert.ok(r.ok && r.available, JSON.stringify(r));
  assert.strictEqual(seen.sym, 'NIFTY');
  assert.strictEqual(seen.opts.index, true, 'NIFTY is scored in index mode');
  assert.strictEqual(seen.intra.source, 'Upstox', 'live NIFTY bars, not delayed Yahoo ones');
  assert.strictEqual(seen.intra.bars.length, 4 * 75 + 30, 'five sessions, today merged without duplicates');
  assert.strictEqual(seen.intra.ltp, nbars[nbars.length - 1].c);
  assert.strictEqual(seen.intra.prevClose, nbars[todayStart - 1].c);
  assert.ok(seen.day.bars.length > 200 && G.istYmd_(new Date(seen.day.bars[seen.day.bars.length - 1].t)) === today,
    'daily bars before today plus today so far');
  const from3m = G.optMonthsBefore_(today, 3);
  assert.ok(marketIn.daily.bars.every(b => G.istYmd_(new Date(b.t)) > from3m) && marketIn.daily.bars.length < seen.day.bars.length &&
    marketIn.intraday === seen.intra, 'the market read uses 3 months of daily bars and the same 5-minute bars');
  assert.strictEqual(r.session, today);
  assert.strictEqual(r.expiry, E1, 'nearest expiry after today');
  assert.strictEqual(r.lotSize, 65);
  assert.strictEqual(r.call.contract, 'NIFTY 24200 CE');
  assert.deepStrictEqual([r.call.premium, r.call.ivPct, r.call.delta, r.call.instrumentKey, r.call.preview], [95.5, 12.5, 0.52, 'NSE_FO|C24200', false]);
  assert.ok(r.call.stop < 95.5 && r.call.target > 95.5);
  assert.strictEqual(r.logged, true);
  const logged = G.fsGet_('signalLog/O_' + ymd + '_CE').data;
  assert.deepStrictEqual([logged.kind, logged.symbol, logged.price, logged.lotSize, logged.expiry, logged.instrumentKey, logged.status],
    ['OPTION', 'NIFTY 24200 CE', 95.5, 65, E1, 'NSE_FO|C24200', 'OPEN']);
  const fetched = upstoxUrls.length;
  assert.deepStrictEqual(post(ADMIN, { action: 'optionCall' }), r, 'cached for a minute');
  assert.strictEqual(upstoxUrls.length, fetched, 'no new Upstox requests from the cache');
  const again = post(ADMIN, { action: 'optionCall', refresh: true });
  assert.ok(!again.logged, 'the first call of the day is the one logged');
  assert.strictEqual(upstoxUrls.filter(u => u.indexOf('/v2/option/contract') !== -1).length, 1, 'contract list cached');

  forced = { signal: 'SELL', direction: 'SHORT' };
  r = post(ADMIN, { action: 'optionCall', refresh: true });
  assert.deepStrictEqual([r.call.signal, r.call.contract, r.call.premium], ['BUY PE', 'NIFTY 24200 PE', 88]);
  assert.ok(G.fsGet_('signalLog/O_' + ymd + '_PE'), 'the first PE call is logged too');

  forced = { signal: 'WAIT', direction: 'LONG' };
  const chainCalls = upstoxUrls.filter(u => u.indexOf('/v2/option/chain') !== -1).length;
  r = post(ADMIN, { action: 'optionCall', refresh: true });
  assert.deepStrictEqual([r.call, r.nifty.signal], [null, 'WAIT']);
  assert.strictEqual(upstoxUrls.filter(u => u.indexOf('/v2/option/chain') !== -1).length, chainCalls, 'no chain request without a call');

  forced = { signal: 'BUY', direction: 'LONG' };
  G.fsDelete_('signalLog/O_' + ymd + '_CE'); resetOpt();
  market = { state: 'CLOSED', label: 'Weekend' };
  r = post(ADMIN, { action: 'optionCall', refresh: true });
  assert.strictEqual(r.call.preview, true, 'outside 09:15-14:30 a reading is only a preview');
  assert.ok(!r.logged && !G.fsGet_('signalLog/O_' + ymd + '_CE'), 'and is not logged');
  market = { state: 'OPEN', label: 'Live' };

  delete store.UPSTOX_ACCESS_TOKEN; resetOpt();
  r = post(ADMIN, { action: 'optionCall', refresh: true });
  assert.deepStrictEqual([r.ok, r.available], [true, false]);
  assert.match(r.reason, /Upstox token/);

  // Scoring: like an intraday buy, on the option's own 5-minute premiums.
  [...db.keys()].filter(p => /^signal(Log|Stats)\//.test(p)).forEach(p => db.delete(p));
  Object.keys(cacheStore).filter(k => k.indexOf('siglog_') === 0 || k === 'sigstats_v1').forEach(k => delete cacheStore[k]);
  store.UPSTOX_ACCESS_TOKEN = 'upstox-token-opt';
  const d = '2026-12-17';
  G.fsSet_('signalLog/O_20261217_CE', { kind: 'OPTION', symbol: 'NIFTY 24200 CE', instrumentKey: 'NSE_FO|C24200', expiry: '2026-12-22',
    label: 'BUY CE', side: 'LONG', date: d, at: new Date(d + 'T10:02:00+05:30'), price: 100, stop: 80, target: 140, lotSize: 65, status: 'OPEN' });
  route['/v3/historical-candle/NSE_FO%7CC24200/'] = url => {
    assert.ok(url.indexOf('/minutes/5/' + today + '/') !== -1, 'reaches back to the call day');
    return response(200, { data: { candles: newestFirst([{ t: Date.parse(d + 'T10:00:00+05:30'), o: 99, h: 101, l: 98, c: 100 },
      { t: Date.parse(d + 'T10:05:00+05:30'), o: 101, h: 104, l: 100, c: 103 }, { t: Date.parse(d + 'T10:10:00+05:30'), o: 103, h: 141, l: 102, c: 140 }]) } });
  };
  route['/v3/historical-candle/intraday/NSE_FO%7CC24200/'] = () => response(200, { data: { candles: [] } });
  delete store.SIGLOG_PHASE; delete store.SIGLOG_SWING_DAY;
  clockMin = 600;
  const res = G.updateSignalLog_();
  assert.strictEqual(res.closed, 1, JSON.stringify(res));
  const scored = G.fsGet_('signalLog/O_20261217_CE').data;
  assert.deepStrictEqual([scored.status, scored.exitReason, scored.fill, scored.exit], ['CLOSED', 'TARGET', 101.05, 139.93],
    'filled at the next bar open + 5 bps, out at the premium target');
  const rec = post(ADMIN, { action: 'signalRecord' }).recent.find(x => x.s === 'NIFTY 24200 CE');
  assert.deepStrictEqual([rec.k, rec.q, rec.l], ['O', 65, 'BUY CE'], 'the owner sees option calls and their lot size');
  assert.ok(!post(ALICE, { action: 'signalRecord' }).recent.some(x => x.k === 'O'), 'other accounts never see option calls');
  [...db.keys()].filter(p => /^signal(Log|Stats)\//.test(p)).forEach(p => db.delete(p));
  Object.keys(cacheStore).filter(k => k.indexOf('siglog_') === 0 || k === 'sigstats_v1').forEach(k => delete cacheStore[k]);

  UrlFetchApp.fetchAll = savedFetchAll;
  G.YahooProvider_.batch = savedYahoo;
  G.analyseSymbol = savedAnalyse;
  G.analyseMarket = savedMarket;
  G.setting = savedSetting;
  delete store.UPSTOX_ACCESS_TOKEN;
  resetOpt();
}

// ---------------- Web app gate ----------------
const landing = G.doGet({ parameter: {} });
assert.match(landing.html, /NexTrade backend/, 'admin dashboard is not public');
assert.match(G.doGet({ parameter: { page: 'api' } }).html, /NexTrade backend/, 'admin JSON is not public');
assert.ok(G.isAdminKey_(store.APP_ACCESS_KEY));
assert.ok(!G.isAdminKey_('wrong'));
// Links point at the deployment the website uses (getUrl() is unreliable with several deployments).
{
  const siteUrl = /appUrl:\s*'([^']+)'/.exec(fs.readFileSync(path.join(__dirname, '..', 'website', 'site-config.js'), 'utf8'))[1];
  assert.strictEqual(G.webAppUrl_(), siteUrl, 'CONFIG.WEB_APP_URL matches appUrl in site-config.js');
  assert.ok(G.adminDashboardLink_().indexOf(siteUrl + '?admin=') === 0, 'admin dashboard link uses the NexTrade deployment');
}

// Triggers
G.installTriggers();
assert.strictEqual(triggers.map(t => t.getHandlerFunction()).sort().join(), 'myTradesScheduled,paperTradeScheduled,scanScheduled');
assert.ok(!lockHeld, 'lock released');

console.log('\nALL BACKEND CHECKS PASSED');
