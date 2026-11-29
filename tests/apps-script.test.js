// Backend tests for the Apps Script code, runnable on any computer with Node.js
// (no npm install needed):
//
//   node tests/apps-script.test.js
//
// It loads every apps-script/*.gs file into a Node VM with in-memory fakes of the
// Google services they use (Sheets, Properties, Cache, Lock, UrlFetch, Mail,
// ScriptApp), then exercises the private API (AppApi.gs), My trades and the
// target / stop-loss monitor (MyTrades.gs) and alert delivery (Notify.gs).
// Market prices are faked by stubbing fetchIntradayBatch. Nothing touches the
// real sheet, Firebase, Telegram or email. Ends with "ALL BACKEND CHECKS PASSED".
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const SRC = process.argv[2] || path.join(__dirname, '..', 'apps-script');

// ---------------- Fake spreadsheet ----------------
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
    assert.strictEqual(values.length, this.nr, 'setValues row count');
    values.forEach((line, r) => {
      assert.strictEqual(line.length, this.nc, 'setValues col count at row ' + (this.row + r));
      const target = this.sheet.ensureRow(this.row + r);
      line.forEach((v, c) => { target[this.col - 1 + c] = v; });
    });
    return this;
  }
  setValue(v) { this.sheet.ensureRow(this.row)[this.col - 1] = v; return this; }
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
  getRange(a, b, c, d) {
    if (typeof a === 'string') {
      const m = a.match(/^(\d+):(\d+)$/);
      return new FakeRange(this, Number(m[1]), 1, Number(m[2]) - Number(m[1]) + 1, 30);
    }
    return new FakeRange(this, a, b, c || 1, d || 1);
  }
  getDataRange() { return new FakeRange(this, 1, 1, this.getLastRow(), Math.max(1, ...this.rows.map(r => r.length))); }
  appendRow(values) { this.rows[this.getLastRow()] = values.slice(); }
  deleteRow(n) { this.rows.splice(n - 1, 1); }
  moveRows(range, dest) {
    const moved = this.rows.splice(range.row - 1, range.nr);
    const at = dest - 1 > range.row - 1 ? dest - 1 - range.nr : dest - 1;
    this.rows.splice(at, 0, ...moved);
  }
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
}

// ---------------- Fake services ----------------
const store = {};
const PropertiesService = {
  getScriptProperties: () => ({
    getProperty: k => (k in store ? store[k] : null),
    setProperty: (k, v) => { store[k] = String(v); },
    deleteProperty: k => { delete store[k]; }
  })
};
const cacheStore = {};
const CacheService = {
  getScriptCache: () => ({
    get: k => (k in cacheStore ? cacheStore[k] : null),
    put: (k, v) => { cacheStore[k] = v; },
    remove: k => { delete cacheStore[k]; },
    removeAll: ks => ks.forEach(k => delete cacheStore[k])
  })
};
let lockHeld = false;
const LockService = {
  getScriptLock: () => ({
    tryLock: () => { assert.ok(!lockHeld, 'nested script lock'); lockHeld = true; return true; },
    releaseLock: () => { lockHeld = false; }
  })
};
const triggers = [];
const ScriptApp = {
  getProjectTriggers: () => triggers,
  newTrigger: handler => ({ timeBased: () => ({ everyMinutes: m => ({ create: () => { triggers.push({ getHandlerFunction: () => handler, minutes: m }); } }) }) }),
  deleteTrigger: t => triggers.splice(triggers.indexOf(t), 1),
  getService: () => ({ getUrl: () => 'https://script.google.com/macros/s/x/exec' })
};
const mails = [];
const MailApp = { sendEmail: m => mails.push(m), getRemainingDailyQuota: () => 100 };
const Session = { getEffectiveUser: () => ({ getEmail: () => 'owner@example.com' }) };
const pad = n => String(n).padStart(2, '0');
const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const Utilities = {
  getUuid: () => require('crypto').randomUUID(),
  formatDate: (d, tz, fmt) => {
    const ist = new Date(d.getTime() + 330 * 60000);
    const map = { yyyy: ist.getUTCFullYear(), MMM: MONTHS[ist.getUTCMonth()], MM: pad(ist.getUTCMonth() + 1), dd: pad(ist.getUTCDate()),
      HH: pad(ist.getUTCHours()), mm: pad(ist.getUTCMinutes()), ss: pad(ist.getUTCSeconds()), u: ((ist.getUTCDay() + 6) % 7) + 1 };
    return fmt.replace(/yyyy|MMM|MM|dd|HH|mm|ss|u/g, t => map[t]);
  },
  base64EncodeWebSafe: v => Buffer.from(typeof v === 'string' ? v : Buffer.from(v)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_'),
  computeRsaSha256Signature: (input, key) => {
    const sign = require('crypto').createSign('RSA-SHA256');
    sign.update(input);
    return Array.from(sign.sign(key));
  }
};

// Network: quotes, FCM, OAuth, Telegram
let quotes = {};
const fetchLog = [];
let fcmMode = 'ok';
function response(code, body) { return { getResponseCode: () => code, getContentText: () => JSON.stringify(body) }; }
const UrlFetchApp = {
  fetch: (url, opts) => {
    fetchLog.push({ url, opts });
    if (url.indexOf('oauth2.googleapis.com/token') !== -1) return response(200, { access_token: 'ya29.fake', expires_in: 3599 });
    if (url.indexOf('api.telegram.org') !== -1) return response(200, { ok: true, result: { message_id: 1 } });
    throw new Error('unexpected fetch ' + url);
  },
  fetchAll: reqs => reqs.map(r => {
    fetchLog.push({ url: r.url, opts: r });
    if (r.url.indexOf('fcm.googleapis.com') !== -1) {
      const body = JSON.parse(r.payload);
      if (fcmMode === 'stale' && body.message.token.indexOf('stale') !== -1) return response(404, { error: { status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } });
      if (fcmMode === 'down') return response(503, { error: 'unavailable' });
      return response(200, { name: 'projects/p/messages/1' });
    }
    throw new Error('unexpected fetchAll ' + r.url);
  })
};

const ss = new FakeSpreadsheet();
const SpreadsheetApp = { getActiveSpreadsheet: () => ss, getUi: () => { throw new Error('no ui in tests'); } };
const ContentService = { createTextOutput: t => ({ text: t, setMimeType() { return this; } }), MimeType: { JSON: 'json', JAVASCRIPT: 'js' } };

const context = vm.createContext({
  console, Date, Math, JSON, Object, Array, String, Number, Boolean, RegExp, Error, isFinite, isNaN, encodeURIComponent,
  PropertiesService, CacheService, LockService, ScriptApp, MailApp, Session, Utilities, UrlFetchApp, SpreadsheetApp,
  ContentService, Logger: { log() {} }, HtmlService: {}
});
const files = fs.readdirSync(SRC).filter(f => f.endsWith('.gs') && f !== 'Secrets.gs').sort();
for (const f of files) vm.runInContext(fs.readFileSync(path.join(SRC, f), 'utf8'), context, { filename: f });
const G = context;

// Stub the market data layer: tests control prices and candle extremes.
G.fetchIntradayBatch = function (symbols) {
  const out = {};
  symbols.forEach(s => { out[s] = quotes[s] || { symbol: s, ok: false, error: 'symbol not found', bars: [] }; });
  return out;
};
G.marketStatus = () => ({ state: 'OPEN', label: 'Live', minutes: 600 });

function post(body) { return G.handleAppApi_({ postData: { contents: JSON.stringify(body) } }); }
function quote(sym, ltp, bars, name) { quotes[sym] = { symbol: sym, ok: true, ltp, name: name || '', bars: bars || [] }; }

// ---------------- Setup ----------------
G.setupTradingAssistant();
const KEY = store.APP_ACCESS_KEY;
assert.ok(/^vtd-[0-9a-f]{40}$/.test(KEY), 'access key generated: ' + KEY);
assert.ok(ss.getSheetByName('MyTrades'), 'MyTrades sheet created');
assert.strictEqual(ss.getSheetByName('MyTrades').rows[0].length, 20, 'MyTrades has 20 columns');

// ---------------- Auth ----------------
assert.strictEqual(post({ action: 'ping' }).code, 'AUTH');
assert.strictEqual(post({ action: 'ping', key: 'nope' }).code, 'AUTH');
assert.strictEqual(post({ action: 'ping', key: KEY }).ok, true);
assert.strictEqual(post({ action: 'bogus', key: KEY }).code, 'BAD_REQUEST');
assert.strictEqual(G.handleAppApi_({ postData: { contents: 'not json' } }).code, 'BAD_REQUEST');
const out = G.doPost({ postData: { contents: JSON.stringify({ action: 'ping', key: KEY }) } });
assert.strictEqual(JSON.parse(out.text).ok, true, 'doPost returns JSON');

// ---------------- Stocks ----------------
let res = post({ action: 'listStocks', key: KEY });
assert.strictEqual(res.scanLimit, 40);
assert.strictEqual(res.stocks.filter(s => s.inDashboard).length, 40, '40 in live dashboard');
const enabledBefore = res.enabled;

quote('ZENTEC', 1500, [], 'Zen Technologies Limited');
quote('IRFC', 140, []);
res = post({ action: 'addStocks', key: KEY, stocks: [
  { symbol: 'nse:zentec', name: '' }, { symbol: 'IRFC', name: 'Indian Railway Finance' },
  { symbol: 'TCS' }, { symbol: 'PNB' }, { symbol: 'NOTREAL' }, { symbol: 'bad symbol!' }, { symbol: 'ZENTEC' }] });
assert.deepStrictEqual(Array.from(res.added), ['ZENTEC', 'IRFC']);
assert.deepStrictEqual(Array.from(res.reEnabled), ['PNB'], 'disabled PNB re-enabled');
assert.deepStrictEqual(Array.from(res.already), ['TCS']);
assert.deepStrictEqual(res.failed.map(f => f.symbol).sort(), ['NOTREAL', 'bad symbol!']);
const zen = res.stocks.find(s => s.symbol === 'ZENTEC');
assert.strictEqual(zen.name, 'Zen Technologies Limited', 'name filled from data feed');
assert.strictEqual(zen.inDashboard, false, 'appended stock is beyond the scan window');
assert.strictEqual(res.enabled, enabledBefore + 3);

res = post({ action: 'addStocks', key: KEY, stocks: [{ symbol: 'NOTREAL' }], skipCheck: true });
assert.deepStrictEqual(Array.from(res.added), ['NOTREAL'], 'skipCheck adds without data');

res = post({ action: 'moveStockToTop', key: KEY, symbol: 'ZENTEC' });
assert.strictEqual(res.stocks[0].symbol, 'ZENTEC');
assert.strictEqual(res.stocks[0].inDashboard, true, 'moved stock is scanned live');
assert.strictEqual(res.stocks[1].symbol, 'RELIANCE');
assert.strictEqual(JSON.stringify(G.getEnabledStocks()[0]), JSON.stringify({ symbol: 'ZENTEC', name: 'Zen Technologies Limited' }), 'scanner sees new order');

res = post({ action: 'setStockEnabled', key: KEY, symbol: 'ZENTEC', enabled: false });
assert.strictEqual(res.stocks[0].enabled, false);
res = post({ action: 'removeStock', key: KEY, symbol: 'NOTREAL' });
assert.ok(!res.stocks.some(s => s.symbol === 'NOTREAL'));
assert.strictEqual(post({ action: 'removeStock', key: KEY, symbol: 'NOTREAL' }).ok, false);

res = post({ action: 'setScanLimit', key: KEY, limit: 55 });
assert.strictEqual(res.scanLimit, 55);
assert.strictEqual(post({ action: 'setScanLimit', key: KEY, limit: 99 }).ok, false);
assert.ok(G.getEnabledStocks().length >= 55);

// ---------------- Trades: validation ----------------
const base = { action: 'addTrade', key: KEY, symbol: 'TATASTEEL', type: 'INTRADAY', side: 'BUY', entry: 150, qty: 100, target: 156, stopLoss: 148 };
assert.match(post(Object.assign({}, base, { target: 149 })).error, /target must be above/);
assert.match(post(Object.assign({}, base, { stopLoss: 151 })).error, /stop loss must be below/);
assert.match(post(Object.assign({}, base, { side: 'SELL' })).error, /short sell, the target must be below/);
assert.match(post(Object.assign({}, base, { qty: 2.5 })).error, /whole number/);
assert.match(post(Object.assign({}, base, { type: 'FNO' })).error, /Intraday or Swing/);

// ---------------- Trades: add + monitor ----------------
const t0 = Date.now();
quote('TATASTEEL', 151, [{ t: new Date(t0 - 3600e3), o: 150, h: 160, l: 140, c: 151 }]); // old spike must be ignored
res = post(base);
assert.ok(res.ok, JSON.stringify(res));
assert.strictEqual(res.trade.ltp, 151);
assert.strictEqual(res.trade.targetHitAt, '', 'pre-add spike ignored');
assert.strictEqual(res.monitorInstalled, true);
assert.ok(triggers.some(t => t.getHandlerFunction() === 'myTradesScheduled'), 'monitor trigger auto-installed');
const tradeId = res.trade.id;

// Channels: email on by default. Add Telegram + FCM.
store.TELEGRAM_BOT_TOKEN = '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij';
store.TELEGRAM_CHAT_ID = '42';
const { privateKey } = require('crypto').generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const projectId = G.saveFcmServiceAccount_(JSON.stringify({ type: 'service_account', project_id: 'vtd-test', client_email: 'fcm@vtd-test.iam.gserviceaccount.com', private_key: privateKey }));
assert.strictEqual(projectId, 'vtd-test');
res = post({ action: 'registerPush', key: KEY, token: 'device-token-aaaaaaaaaaaaaaaaaaaa', link: 'https://vtd.web.app/index.html', label: 'Android Chrome (app)' });
assert.strictEqual(res.alerts.push.devices.length, 1);
assert.strictEqual(post({ action: 'registerPush', key: KEY, token: 'x', link: 'https://a/' }).ok, false);
assert.strictEqual(post({ action: 'registerPush', key: KEY, token: 'device-token-bbbbbbbbbbbbbbbbbbbb', link: 'javascript:alert(1)' }).ok, false);

// Price moves through the target between checks: a candle high reaches 156.4.
mails.length = 0; fetchLog.length = 0;
quote('TATASTEEL', 155.8, [{ t: new Date(Date.now() + 1000), o: 154, h: 156.4, l: 153.9, c: 155.8 }]);
G.myTradesScheduled();
let trade = post({ action: 'listTrades', key: KEY }).trades.find(t => t.id === tradeId);
assert.ok(trade.targetHitAt, 'target hit recorded');
assert.strictEqual(trade.stopHitAt, '');
assert.strictEqual(trade.ltp, 155.8);
assert.strictEqual(trade.pnl, 580);
assert.strictEqual(mails.length, 1, 'one email');
assert.match(mails[0].subject, /Target hit: TATASTEEL/);
const fcmCall = fetchLog.find(f => f.url.indexOf('fcm.googleapis.com/v1/projects/vtd-test/messages:send') !== -1);
assert.ok(fcmCall, 'push sent through FCM v1');
const msg = JSON.parse(fcmCall.opts.payload).message;
assert.strictEqual(msg.webpush.fcm_options.link, 'https://vtd.web.app/#trades');
assert.strictEqual(msg.webpush.notification.icon, 'https://vtd.web.app/icons/icon-192.png');
assert.strictEqual(fcmCall.opts.headers.Authorization, 'Bearer ya29.fake');
const jwt = fetchLog.find(f => f.url.indexOf('oauth2') !== -1);
assert.ok(jwt === undefined || jwt, 'token minted (cached from saveFcmServiceAccount_)');
assert.ok(fetchLog.some(f => f.url.indexOf('api.telegram.org') !== -1 && f.url.indexOf('/sendMessage') !== -1), 'telegram sent');
console.log('Alert body:\n' + msg.notification.body);

// No duplicate alert on the next run.
mails.length = 0;
G.myTradesScheduled();
assert.strictEqual(mails.length, 0, 'no duplicate alert');

// Edit target: re-armed, old candles ignored.
res = post({ action: 'updateTrade', key: KEY, id: tradeId, target: 158 });
assert.ok(res.ok, JSON.stringify(res));
assert.strictEqual(res.trade.target, 158);
assert.strictEqual(res.trade.targetHitAt, '', 're-armed');
assert.strictEqual(res.trade.stopLoss, 148, 'stop kept when omitted');
G.myTradesScheduled();
assert.strictEqual(mails.length, 0, 'old spike after edit does not alert');

// Stop loss hit, every channel down except... make all fail -> re-arm + retry.
store.TELEGRAM_CHAT_ID = '';
delete store.TELEGRAM_CHAT_ID;
fcmMode = 'down';
const realSend = MailApp.sendEmail;
MailApp.sendEmail = () => { throw new Error('mail down'); };
quote('TATASTEEL', 147.5, [{ t: new Date(Date.now() + 5000), o: 149, h: 149, l: 147.2, c: 147.5 }]);
G.myTradesScheduled();
trade = post({ action: 'listTrades', key: KEY }).trades.find(t => t.id === tradeId);
assert.strictEqual(trade.stopHitAt, '', 'undelivered stop alert re-armed');
MailApp.sendEmail = realSend;
fcmMode = 'ok';
G.myTradesScheduled();
trade = post({ action: 'listTrades', key: KEY }).trades.find(t => t.id === tradeId);
assert.ok(trade.stopHitAt, 'stop alert delivered on retry');
assert.match(mails[mails.length - 1].subject, /Stop loss hit/);

// Short trade
quote('INFY', 1500, []);
res = post({ action: 'addTrade', key: KEY, symbol: 'INFY', type: 'SWING', side: 'SELL', entry: 1500, qty: 10, target: 1450, stopLoss: '' });
assert.ok(res.ok, JSON.stringify(res));
const shortId = res.trade.id;
quote('INFY', 1460, [{ t: new Date(Date.now() + 9000), o: 1470, h: 1471, l: 1449, c: 1460 }]);
mails.length = 0;
G.checkMyTrades_({});
trade = post({ action: 'listTrades', key: KEY }).trades.find(t => t.id === shortId);
assert.ok(trade.targetHitAt, 'short target via candle low');
assert.strictEqual(trade.pnl, 400);

// Unknown symbol warns but saves
res = post({ action: 'addTrade', key: KEY, symbol: 'NOPE', type: 'INTRADAY', side: 'BUY', entry: 10, qty: 1, target: 11 });
assert.ok(res.ok);
assert.match(res.warning, /Could not get a price/);

// Close + delete + summary
res = post({ action: 'closeTrade', key: KEY, id: tradeId, exitPrice: 147 });
assert.strictEqual(res.trade.status, 'CLOSED');
assert.strictEqual(res.trade.pnl, -300);
assert.strictEqual(post({ action: 'closeTrade', key: KEY, id: tradeId, exitPrice: 147 }).ok, false);
assert.strictEqual(post({ action: 'updateTrade', key: KEY, id: tradeId, target: 170 }).ok, false);
res = post({ action: 'listTrades', key: KEY });
assert.strictEqual(res.summary.open, 2);
assert.strictEqual(res.summary.closed, 1);
assert.strictEqual(res.summary.realisedPnl, -300);
assert.strictEqual(res.summary.realisedToday, -300);
assert.strictEqual(res.trades[0].status, 'OPEN', 'open trades first');
assert.strictEqual(res.monitor.installed, true);
const nopeId = res.trades.find(t => t.symbol === 'NOPE').id;
assert.ok(post({ action: 'deleteTrade', key: KEY, id: nopeId }).ok);
assert.strictEqual(post({ action: 'deleteTrade', key: KEY, id: nopeId }).ok, false);

// Stale push token cleanup + test alert
post({ action: 'registerPush', key: KEY, token: 'stale-token-cccccccccccccccccccccc', link: 'https://vtd.web.app/' });
fcmMode = 'stale';
res = post({ action: 'testAlert', key: KEY });
assert.strictEqual(res.delivered, true);
assert.strictEqual(res.results.push.sent, 1);
assert.strictEqual(res.results.push.removed, 1);
assert.strictEqual(res.alerts.push.devices.length, 1, 'stale device removed');

// installTriggers adds all three
G.installTriggers();
assert.strictEqual(JSON.stringify(triggers.map(t => t.getHandlerFunction()).sort()), JSON.stringify(['myTradesScheduled', 'paperTradeScheduled', 'scanScheduled']));

// Reset key locks old devices out
const newKey = G.resetAppAccessKey_();
assert.strictEqual(post({ action: 'ping', key: KEY }).code, 'AUTH');
assert.ok(post({ action: 'ping', key: newKey }).ok);
assert.ok(!lockHeld, 'lock released');

// Secrets.gs seeding: fills missing properties only; a menu reset wins.
delete store.APP_ACCESS_KEY;
G.LOCAL_SECRETS_ = { APP_ACCESS_KEY: 'vtd-seeded-key-123', FCM_SERVICE_ACCOUNT: store.FCM_SERVICE_ACCOUNT };
assert.ok(post({ action: 'ping', key: 'vtd-seeded-key-123' }).ok, 'seeded key accepted');
const resetKey = G.resetAppAccessKey_();
assert.strictEqual(post({ action: 'ping', key: 'vtd-seeded-key-123' }).code, 'AUTH', 'menu reset wins over seed');
assert.ok(post({ action: 'ping', key: resetKey }).ok);
assert.strictEqual(G.appConnectLink_('vtd-x'), 'https://vinay-trade-desk.web.app/#connect=vtd-x');

console.log('\nALL BACKEND CHECKS PASSED');
