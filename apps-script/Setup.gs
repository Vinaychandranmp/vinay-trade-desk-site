/**
 * Setup.gs — one-click project bootstrap, menu and scheduled triggers.
 *
 * Run setupTradingAssistant() once from the Apps Script editor. It
 * builds every sheet, seeds the stock universe and the settings, and
 * formats the whole workbook. You never have to create a tab by hand.
 */

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('📈 Trading Assistant')
    .addItem('⚙️  Setup / repair sheets', 'setupTradingAssistant')
    .addSeparator()
    .addItem('🔍  Run scan now', 'menuRunScan')
    .addItem('📊  Run backtest (10 stocks)', 'menuBacktest')
    .addItem('🔄  Update paper trades', 'menuUpdatePaper')
    .addSeparator()
    .addItem('🔌  Test data connection', 'menuTestConnection')
    .addItem('⏰  Install auto triggers', 'installTriggers')
    .addItem('🛑  Remove auto triggers', 'removeTriggers')
    .addSeparator()
    .addItem('🌐  Show web app URL', 'menuShowUrl')
    .addToUi();
}

// ---------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------

function setupTradingAssistant() {
  const ss = ss_();

  const stockSheet = createSheet_(ss, CONFIG.SHEETS.STOCKS,
    ['Symbol', 'Name', 'Enabled'], DEFAULT_UNIVERSE_);
  repairStaleSymbols_(stockSheet);

  createSheet_(ss, CONFIG.SHEETS.SIGNALS, [
    'Timestamp', 'Symbol', 'Name', 'Signal', 'Score', 'Direction', 'LTP',
    'EntryLow', 'EntryHigh', 'Target', 'Target2', 'StopLoss', 'R:R',
    'ExpMove%', 'Qty', 'EntryWindow', 'ExitWindow', 'HistHitRate',
    'Reasons', 'Warnings'], []);

  createSheet_(ss, CONFIG.SHEETS.PAPER_TRADES, [
    'Id', 'OpenedAt', 'Symbol', 'Direction', 'Entry', 'StopLoss', 'Target',
    'Qty', 'Score', 'Status', 'ClosedAt', 'ExitPrice', 'ExitReason',
    'PnL', 'PnL%', 'Notes'], []);

  createSheet_(ss, CONFIG.SHEETS.BACKTEST, ['Backtest results'], []);

  const settingsSheet = createSheet_(ss, CONFIG.SHEETS.SETTINGS,
    ['Key', 'Value', 'Description'], DEFAULT_SETTINGS_);
  repairSettings_(settingsSheet);

  createSheet_(ss, CONFIG.SHEETS.LOG, ['Timestamp', 'Level', 'Message'], []);

  // Delete the default "Sheet1" if it is still empty.
  const def = ss.getSheetByName('Sheet1');
  if (def && def.getLastRow() === 0 && ss.getSheets().length > 1) {
    ss.deleteSheet(def);
  }

  ss.setActiveSheet(ss.getSheetByName(CONFIG.SHEETS.STOCKS));

  const msg = 'Setup complete.\n\n' +
    'Sheets created: Stocks, Signals, PaperTrades, Backtest, ' +
    'Settings, Log.\n' +
    DEFAULT_UNIVERSE_.length + ' NSE stocks seeded.\n\n' +
    'Next: menu > Test data connection.';
  Logger.log(msg);
  return msg;
}

/**
 * Fast recovery path when only the Settings tab is missing or empty.
 * It avoids touching the stock universe, signals, paper trades, or triggers.
 */
function setupSettingsOnly() {
  const ss = ss_();
  const settingsSheet = createSheet_(ss, CONFIG.SHEETS.SETTINGS,
    ['Key', 'Value', 'Description'], DEFAULT_SETTINGS_);
  repairSettings_(settingsSheet);
  ss.setActiveSheet(settingsSheet);
  const msg = 'Settings sheet is ready.';
  Logger.log(msg);
  return msg;
}

function createSheet_(ss, name, header, rows) {
  let sheet = ss.getSheetByName(name);
  if (!sheet) sheet = ss.insertSheet(name);

  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, header.length).setValues([header]);
    if (rows && rows.length) {
      sheet.getRange(2, 1, rows.length, rows[0].length).setValues(rows);
    }
  } else {
    // Repair the header without touching existing data.
    sheet.getRange(1, 1, 1, header.length).setValues([header]);
  }

  sheet.getRange(1, 1, 1, header.length)
       .setFontWeight('bold')
       .setBackground('#111827')
       .setFontColor('#ffffff');
  sheet.setFrozenRows(1);
  sheet.autoResizeColumns(1, header.length);
  return sheet;
}

/** Adds newly introduced defaults without overwriting existing user settings. */
function repairSettings_(sheet) {
  if (!sheet) return;

  const existing = {};
  if (sheet.getLastRow() > 1) {
    sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getValues()
      .forEach(function (row) {
        const key = String(row[0] || '').trim();
        if (key) existing[key] = true;
      });
  }

  const missing = DEFAULT_SETTINGS_.filter(function (row) {
    return !existing[row[0]];
  });
  if (missing.length) {
    sheet.getRange(sheet.getLastRow() + 1, 1, missing.length,
      missing[0].length).setValues(missing);
  }
}

function repairStaleSymbols_(sheet) {
  if (!sheet || sheet.getLastRow() < 2) return;

  const replacements = {
    TATAMOTORS: ['TMPV', 'Tata Motors Passenger Vehicles'],
    LTIM:       ['LTM',  'LTM Limited']
  };

  const rowCount = sheet.getLastRow() - 1;
  const rows = sheet.getRange(2, 1, rowCount, 3).getValues();
  const seen = {};

  rows.forEach(function (r) {
    const sym = cleanSymbol_(r[0]);
    if (sym) seen[sym] = true;
  });

  rows.forEach(function (r, i) {
    const current = cleanSymbol_(r[0]);
    const replacement = replacements[current];
    if (!replacement) return;

    const row = i + 2;
    if (seen[replacement[0]]) {
      sheet.getRange(row, 3).setValue(false);
      sheet.getRange(row, 2).setValue(String(r[1] || current) +
        ' (old symbol disabled)');
      return;
    }

    sheet.getRange(row, 1, 1, 2).setValues([replacement]);
    seen[replacement[0]] = true;
  });
}

// ---------------------------------------------------------------------
// Seed data
// ---------------------------------------------------------------------

var DEFAULT_UNIVERSE_ = [
  ['RELIANCE',   'Reliance Industries',      true],
  ['TCS',        'Tata Consultancy Services',true],
  ['HDFCBANK',   'HDFC Bank',                true],
  ['ICICIBANK',  'ICICI Bank',               true],
  ['INFY',       'Infosys',                  true],
  ['SBIN',       'State Bank of India',      true],
  ['BHARTIARTL', 'Bharti Airtel',            true],
  ['ITC',        'ITC',                      true],
  ['LT',         'Larsen & Toubro',          true],
  ['AXISBANK',   'Axis Bank',                true],
  ['KOTAKBANK',  'Kotak Mahindra Bank',      true],
  ['HINDUNILVR', 'Hindustan Unilever',       true],
  ['BAJFINANCE', 'Bajaj Finance',            true],
  ['MARUTI',     'Maruti Suzuki',            true],
  ['ASIANPAINT', 'Asian Paints',             true],
  ['TITAN',      'Titan Company',            true],
  ['SUNPHARMA',  'Sun Pharmaceutical',       true],
  ['TMPV',       'Tata Motors Passenger Vehicles', true],
  ['TMCV',       'Tata Motors Commercial Vehicles', true],
  ['TATASTEEL',  'Tata Steel',               true],
  ['WIPRO',      'Wipro',                    true],
  ['HCLTECH',    'HCL Technologies',         true],
  ['ULTRACEMCO', 'UltraTech Cement',         true],
  ['NESTLEIND',  'Nestle India',             true],
  ['POWERGRID',  'Power Grid Corporation',   true],
  ['NTPC',       'NTPC',                     true],
  ['ONGC',       'Oil & Natural Gas Corp',   true],
  ['COALINDIA',  'Coal India',               true],
  ['JSWSTEEL',   'JSW Steel',                true],
  ['GRASIM',     'Grasim Industries',        true],
  ['ADANIENT',   'Adani Enterprises',        true],
  ['ADANIPORTS', 'Adani Ports & SEZ',        true],
  ['TECHM',      'Tech Mahindra',            true],
  ['INDUSINDBK', 'IndusInd Bank',            true],
  ['CIPLA',      'Cipla',                    true],
  ['DRREDDY',    "Dr Reddy's Laboratories",  true],
  ['DIVISLAB',   'Divi’s Laboratories', true],
  ['BAJAJFINSV', 'Bajaj Finserv',            true],
  ['HDFCLIFE',   'HDFC Life Insurance',      true],
  ['SBILIFE',    'SBI Life Insurance',       true],
  ['BRITANNIA',  'Britannia Industries',     true],
  ['EICHERMOT',  'Eicher Motors',            true],
  ['HEROMOTOCO', 'Hero MotoCorp',            true],
  ['BAJAJ-AUTO', 'Bajaj Auto',               true],
  ['M&M',        'Mahindra & Mahindra',      true],
  ['SHRIRAMFIN', 'Shriram Finance',          true],
  ['APOLLOHOSP', 'Apollo Hospitals',         true],
  ['TATACONSUM', 'Tata Consumer Products',   true],
  ['HINDALCO',   'Hindalco Industries',      true],
  ['BPCL',       'Bharat Petroleum',         true],
  ['LTM',        'LTM Limited',              true],
  ['DLF',        'DLF',                      true],
  ['VEDL',       'Vedanta',                  true],
  ['ZOMATO',     'Eternal (Zomato)',         false],
  ['IRCTC',      'IRCTC',                    false],
  ['PNB',        'Punjab National Bank',     false],
  ['BANKBARODA', 'Bank of Baroda',           false],
  ['CANBK',      'Canara Bank',              false],
  ['IDFCFIRSTB', 'IDFC First Bank',          false],
  ['GAIL',       'GAIL India',               false],
  ['IOC',        'Indian Oil Corporation',   false]
];

var DEFAULT_SETTINGS_ = [
  ['PROVIDER', 'UPSTOX',
   'UPSTOX (broker feed, requires UPSTOX_ACCESS_TOKEN) | YAHOO (delayed fallback) | DHAN | KITE'],
  ['DASHBOARD_CACHE_SECONDS', 45,
   'Cache duration for dashboard scans; use 45 seconds with a live broker feed'],
  ['LIVE_REFRESH_SECONDS', 60,
   'Automatic dashboard refresh while the market is open; minimum 30 seconds'],
  ['CAPITAL', 100000,
   'Paper capital used for position sizing'],
  ['ALERTS_ENABLED', 'TRUE',
   'Email an alert when a strong setup appears'],
  ['ALERT_MIN_SCORE', 75,
   'Minimum score that triggers an email alert'],
  ['ALERT_EMAIL', '',
   'Leave blank to use the account running the script'],
  ['AUTO_PAPER_TRADE', 'FALSE',
   'Automatically book paper trades on strong signals'],
  ['AUTO_PAPER_MIN_SCORE', 78,
   'Minimum score for an auto paper trade'],
  ['MAX_OPEN_POSITIONS', 5,
   'Cap on simultaneous open paper positions'],
  ['DASHBOARD_MIN_SCORE', 0,
   'Hide results below this score on the dashboard']
];

// ---------------------------------------------------------------------
// Triggers
// ---------------------------------------------------------------------

/**
 * Installs time-driven triggers:
 *   - scanScheduled       every 15 minutes (self-gated to market hours)
 *   - updatePaperTrades   every 5 minutes
 * Apps Script cannot express "only on weekdays 09:15-15:30", so the
 * gating happens inside the functions.
 */
function installTriggers() {
  removeTriggers();

  ScriptApp.newTrigger('scanScheduled')
    .timeBased().everyMinutes(15).create();

  ScriptApp.newTrigger('paperTradeScheduled')
    .timeBased().everyMinutes(5).create();

  const msg = 'Triggers installed:\n' +
    '• Scan every 15 minutes during market hours\n' +
    '• Paper trades updated every 5 minutes';
  try { SpreadsheetApp.getUi().alert(msg); } catch (e) { Logger.log(msg); }
  return msg;
}

function removeTriggers() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    ScriptApp.deleteTrigger(t);
  });
}

function scanScheduled() {
  const status = marketStatus();
  if (status.state !== 'OPEN' && status.state !== 'LATE') return;

  const result = runScan(true);
  if (result.ok) {
    sendAlerts(result);
    autoPaperTrade(result);
  }
}

function paperTradeScheduled() {
  const status = marketStatus();
  if (status.state === 'CLOSED' || status.state === 'PRE_OPEN') return;
  updatePaperTrades();
}

// ---------------------------------------------------------------------
// Menu handlers
// ---------------------------------------------------------------------

function menuRunScan() {
  const ui = SpreadsheetApp.getUi();
  const r = runScan(true);
  if (!r.ok) { ui.alert('Scan failed: ' + r.error); return; }

  const top = r.results.slice(0, 5).map(function (x) {
    return x.symbol + '  ' + x.signal + '  ' + x.score + '/100  ' +
           'entry ' + x.entryLow + '-' + x.entryHigh +
           '  target ' + x.target + '  SL ' + x.stopLoss;
  }).join('\n');

  ui.alert('Scan complete (' + r.elapsedSec.toFixed(1) + 's)\n\n' +
           'NIFTY: ' + r.market.label + '\n' +
           'Scored ' + r.counts.scored + '/' + r.counts.requested +
           (r.counts.failed ? ('  (' + r.counts.failed + ' failed)') : '') +
           '\n\nTOP 5:\n' + top);
}

function menuBacktest() {
  const ui = SpreadsheetApp.getUi();
  ui.alert('Running a backtest on 10 stocks. This takes 1-3 minutes.');
  const r = runBacktest({ limit: 10, minScore: 70, timeframe: 'intraday' });
  ui.alert('Backtest complete — see the Backtest sheet.\n\n' +
    'Trades: ' + r.total + '\n' +
    'Win rate: ' + r.winRatePct + '%\n' +
    'Profit factor: ' + r.profitFactor + '\n' +
    'Expectancy: ' + r.expectancyPct + '% per trade\n' +
    'Max drawdown: ' + r.maxDrawdownPct + '%\n\n' +
    (r.profitFactor >= 1.3 && r.total >= 30
      ? 'Edge looks plausible. Forward test on paper next.'
      : 'Not yet convincing. Do NOT trade this with real money.'));
}

function menuUpdatePaper() {
  const r = updatePaperTrades();
  SpreadsheetApp.getUi().alert(
    'Paper trades updated.\nOpen: ' + r.open + '  Closed now: ' + r.closed);
}

function menuTestConnection() {
  SpreadsheetApp.getUi().alert('Data connection test\n\n' + testDataProvider());
}

function menuShowUrl() {
  const url = ScriptApp.getService().getUrl();
  SpreadsheetApp.getUi().alert(url
    ? ('Your dashboard:\n\n' + url)
    : 'Not deployed yet. Use Deploy > New deployment > Web app.');
}
