'use strict';
/**
 * Loads the real apps-script/*.gs code into a Node VM for the backtests.
 * Google services are stubs that throw if the scanner tries to use them, so
 * a replay can never quietly read live data, the Settings sheet or the clock.
 * setting() returns the CONFIG defaults (no Settings sheet).
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = path.resolve(__dirname, '..', '..', 'apps-script');

function loadScanner() {
  const unused = name => new Proxy({}, { get: (t, k) => () => { throw new Error(name + '.' + String(k) + ' is not available in the backtest'); } });
  const context = vm.createContext({
    console, Math, Date, JSON,
    // Only the IST session date is needed (Skills.gs istYmd_); other formats are display text.
    Utilities: { formatDate: (d, tz, fmt) => (fmt === 'yyyy-MM-dd' ? new Date(d.getTime() + 330 * 60000).toISOString().slice(0, 10) : ''), sleep: () => {} },
    Logger: { log: () => {} },
    SpreadsheetApp: unused('SpreadsheetApp'), CacheService: unused('CacheService'),
    PropertiesService: unused('PropertiesService'), UrlFetchApp: unused('UrlFetchApp'),
    LockService: unused('LockService'), ScriptApp: unused('ScriptApp'), Session: unused('Session'),
    HtmlService: unused('HtmlService'), ContentService: unused('ContentService'), MailApp: unused('MailApp'),
    GmailApp: unused('GmailApp'), DriveApp: unused('DriveApp')
  });
  for (const f of fs.readdirSync(SRC).filter(f => f.endsWith('.gs') && f !== 'Secrets.gs').sort()) {
    vm.runInContext(fs.readFileSync(path.join(SRC, f), 'utf8'), context, { filename: f });
  }
  vm.runInContext('setting = function (key, fallback) { return fallback; };', context);
  return context;
}

/** Replaces a global function of the loaded scanner (e.g. the clock or the market status). */
function override(context, name, fn) {
  context['__override_' + name] = fn;
  vm.runInContext(name + ' = function () { return __override_' + name + '.apply(null, arguments); };', context);
}

module.exports = { loadScanner, override };
