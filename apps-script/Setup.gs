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
    .addItem('Refresh dashboard cache', 'menuRefreshDashboardCache')
    .addItem('📊  Run backtest (10 stocks)', 'menuBacktest')
    .addItem('🔄  Update paper trades', 'menuUpdatePaper')
    .addSeparator()
    .addItem('🔌  Test data connection', 'menuTestConnection')
    .addItem('Dashboard diagnostics', 'menuDashboardDiagnostics')
    .addItem('Test financial status', 'menuTestFinancialStatus')
    .addItem('Refresh company intelligence', 'menuRefreshIntelligence')
    .addItem('⏰  Install auto triggers', 'installTriggers')
    .addItem('🛑  Remove auto triggers', 'removeTriggers')
    .addSeparator()
    .addSubMenu(SpreadsheetApp.getUi().createMenu('📱  Phone app & alerts')
      .addItem('🔑  Show app access key', 'menuShowAccessKey')
      .addItem('Reset app access key', 'menuResetAccessKey')
      .addSeparator()
      .addItem('Connect Firebase push', 'menuConnectFirebasePush')
      .addItem('Connect Telegram alerts', 'menuConnectTelegram')
      .addItem('Send test phone alert', 'menuSendTestPhoneAlert')
      .addItem('Check my trades now', 'menuCheckMyTrades'))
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

  createSheet_(ss, CONFIG.SHEETS.MY_TRADES, MT_HEADER_, []);
  createSheet_(ss, CONFIG.SHEETS.MY_IPOS, MI_HEADER_, []);
  getOrCreateAppAccessKey_();

  // Delete the default "Sheet1" if it is still empty.
  const def = ss.getSheetByName('Sheet1');
  if (def && def.getLastRow() === 0 && ss.getSheets().length > 1) {
    ss.deleteSheet(def);
  }

  ss.setActiveSheet(ss.getSheetByName(CONFIG.SHEETS.STOCKS));

  const msg = 'Setup complete.\n\n' +
    'Sheets created: Stocks, Signals, PaperTrades, Backtest, ' +
    'Settings, Log, MyTrades.\n' +
    DEFAULT_UNIVERSE_.length + ' NSE stocks seeded.\n\n' +
    'Next: menu > Test data connection.\n' +
    'Phone app: menu > Phone app & alerts > Show app access key.';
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

  migrateFreeSourceDefaults_(sheet);
}

function migrateFreeSourceDefaults_(sheet) {
  if (!sheet || sheet.getLastRow() < 2) return;

  const props = PropertiesService.getScriptProperties();
  const range = sheet.getRange(2, 1, sheet.getLastRow() - 1, 2);
  const rows = range.getValues();
  let changed = false;

  rows.forEach(function (row) {
    const key = String(row[0] || '').trim();
    const value = String(row[1] || '').trim().toUpperCase();
    if (key === 'PROVIDER' && value === 'UPSTOX' &&
        !props.getProperty('UPSTOX_ACCESS_TOKEN')) {
      row[1] = 'NSE_PUBLIC';
      changed = true;
    }
    if (key === 'DASHBOARD_SCAN_LIMIT' && Number(row[1]) === 5) {
      // 5 was the old hard-coded default that silently capped the web
      // dashboard far below a typical Stocks sheet size. Existing installs
      // still sitting on that default pick up the new, higher one.
      row[1] = CONFIG.DASHBOARD_SCAN_LIMIT;
      changed = true;
    }
    if (key === 'FINANCIAL_STATUS_PROVIDER' && value === 'REUTERS' &&
        !props.getProperty('REUTERS_FINANCIALS_ENDPOINT')) {
      row[1] = 'SCREENER';
      changed = true;
    }
    if (key === 'DASHBOARD_INTELLIGENCE_LIMIT' &&
        Number(row[1]) > CONFIG.INTELLIGENCE_LIMIT) {
      row[1] = CONFIG.INTELLIGENCE_LIMIT;
      changed = true;
    }
  });

  if (changed) range.setValues(rows);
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
  ['PROVIDER', 'NSE_PUBLIC',
   'NSE_PUBLIC quote + Yahoo candles fallback | YAHOO | UPSTOX | DHAN | KITE'],
  ['DASHBOARD_CACHE_SECONDS', 45,
   'Cache duration for dashboard scans; use 45 seconds with a live broker feed'],
  ['DASHBOARD_CLOSED_CACHE_SECONDS', 21600,
   'Cache duration for after-hours dashboard snapshots; max 21600 seconds'],
  ['LIVE_REFRESH_SECONDS', 60,
   'Automatic dashboard refresh while the market is open; minimum 30 seconds'],
  ['DASHBOARD_SCAN_LIMIT', 40,
   'Max enabled stocks scanned by the web dashboard (3-60); menu scans always scan all'],
  ['CAPITAL', 100000,
   'Paper capital used for position sizing'],
  ['ALERTS_ENABLED', 'TRUE',
   'Email an alert when a strong setup appears'],
  ['ALERT_MIN_SCORE', 75,
   'Minimum score that triggers an email alert'],
  ['ALERT_EMAIL', '',
   'Leave blank to use the account running the script'],
  ['TRADE_ALERT_EMAIL', 'TRUE',
   'Also email target / stop-loss alerts for My trades (push and Telegram are set up from the menu)'],
  ['TRADE_CHECK_MINUTES', 1,
   'How often My trades are checked in market hours: 1, 5, 10, 15 or 30 minutes (re-run Install auto triggers after changing)'],
  ['AUTO_PAPER_TRADE', 'FALSE',
   'Automatically book paper trades on strong signals'],
  ['AUTO_PAPER_MIN_SCORE', 78,
   'Minimum score for an auto paper trade'],
  ['MAX_OPEN_POSITIONS', 5,
   'Cap on simultaneous open paper positions'],
  ['DASHBOARD_MIN_SCORE', 0,
   'Hide intraday results below this score on the dashboard'],
  ['SWING_MIN_SCORE', 0,
   'Hide swing setups below this score on the dashboard'],
  ['SWING_MAX_PRICE', 0,
   'Exclude swing setups priced above this (e.g. 500); 0 = no cap'],
  ['DASHBOARD_INTELLIGENCE_LIMIT', 8,
   'Top symbols enriched with company results and recent news per scan'],
  ['DASHBOARD_INTELLIGENCE_MODE', 'CACHE_ONLY',
   'Dashboard loads use cached intelligence; use Refresh company intelligence for live news/results'],
  ['NSE_PUBLIC_EXTRA_QUOTE_LIMIT', 6,
   'Individual NSE quote calls for symbols missing from the NIFTY index snapshot'],
  ['NSE_PUBLIC_QUOTE_MODE', 'CACHE_ONLY',
   'CACHE_ONLY uses cached NSE quotes; LIVE fetches public NSE quotes during scans'],
  ['NSE_PUBLIC_QUOTE_CACHE_SECONDS', 60,
   'How long to cache public NSE quote snapshots'],
  ['CORPORATE_ANNOUNCEMENT_LIMIT', 6,
   'Top symbols checked for NSE public corporate announcements per scan'],
  ['FINANCIAL_STATUS_PROVIDER', 'SCREENER',
   'SCREENER for free public fundamentals; REUTERS remains optional paid integration'],
  ['FINANCIAL_FALLBACK_PROVIDER', 'YAHOO',
   'YAHOO keeps result checks working when Screener/Reuters is unavailable; blank disables fallback'],
  ['SCREENER_MODE', 'CONSOLIDATED',
   'CONSOLIDATED tries Screener consolidated company page first, then standalone'],
  ['NEWS_PROVIDER', 'GOOGLE_NEWS',
   'GOOGLE_NEWS uses Google News RSS with Moneycontrol/ET-biased searches'],
  ['GOOGLE_NEWS_DAYS', 7,
   'Recent-news lookback window used in Google News RSS queries'],
  ['SENTIMENT_PROVIDER', 'GEMINI',
   'GEMINI uses GEMINI_API_KEY Script Property; keyword fallback is used without a key'],
  ['GEMINI_MODEL', 'gemini-2.0-flash',
   'Gemini model used for headline sentiment classification'],
  ['REUTERS_FINANCIALS_ENDPOINT', '',
   'Optional paid Reuters/LSEG endpoint/proxy URL. Keep API keys in Script Properties'],
  ['REUTERS_FINANCIALS_METHOD', 'GET',
   'GET or POST for the Reuters/LSEG financials endpoint/proxy'],
  ['REUTERS_RIC_SUFFIX', '.NS',
   'Default Reuters RIC suffix for NSE equities; override per symbol with REUTERS_RIC_MAP Script Property']
];

// ---------------------------------------------------------------------
// Triggers
// ---------------------------------------------------------------------

/**
 * Installs time-driven triggers:
 *   - scanScheduled       every 15 minutes (self-gated to market hours)
 *   - updatePaperTrades   every 5 minutes
 *   - myTradesScheduled   every TRADE_CHECK_MINUTES (default 1) for alerts
 * Apps Script cannot express "only on weekdays 09:15-15:30", so the
 * gating happens inside the functions.
 */
function installTriggers() {
  removeTriggers();

  ScriptApp.newTrigger('scanScheduled')
    .timeBased().everyMinutes(15).create();

  ScriptApp.newTrigger('paperTradeScheduled')
    .timeBased().everyMinutes(5).create();

  const tradeMinutes = tradeCheckMinutes_();
  ScriptApp.newTrigger(MT_MONITOR_HANDLER_)
    .timeBased().everyMinutes(tradeMinutes).create();

  const msg = 'Triggers installed:\n' +
    '• Scan every 15 minutes during market hours\n' +
    '• Paper trades updated every 5 minutes\n' +
    '• My trades checked for target / stop-loss alerts every ' +
    tradeMinutes + ' minute' + (tradeMinutes === 1 ? '' : 's');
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

function menuRefreshDashboardCache() {
  const ui = SpreadsheetApp.getUi();
  const r = api_getDashboard(true);
  if (!r || !r.ok) {
    ui.alert('Dashboard refresh failed: ' + ((r && r.error) || 'Unknown error'));
    return;
  }
  if (r.busy) {
    ui.alert((r.message || 'A dashboard scan is already running.') +
      '\n\nWait a minute, then open the dashboard URL again.');
    return;
  }

  const counts = r.counts || {};
  const summary = r.summary || {};
  ui.alert('Dashboard cache refreshed.\n\n' +
    'Scored: ' + (counts.scored || 0) + '/' + (counts.requested || 0) +
    '\nBuy setups: ' + (summary.buys || 0) +
    '\nSell setups: ' + (summary.sells || 0) +
    '\nSwing buys: ' + (summary.swingBuys || 0) +
    '\n\nNow open the dashboard URL.');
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

function menuDashboardDiagnostics() {
  const d = api_getDashboardDiagnostic();
  const intraday = d.intraday || {};
  const daily = d.daily || {};
  const sample = (d.stocks && d.stocks.sample) || [];
  const lines = sample.map(function (symbol) {
    const i = intraday[symbol] || {};
    const day = daily[symbol] || {};
    return symbol + ': intraday ' + (i.ok ? 'OK' : 'FAILED') +
      ' (' + (i.bars || 0) + ' bars' +
      (i.error ? ', ' + i.error : '') + '), daily ' +
      (day.ok ? 'OK' : 'FAILED') + ' (' + (day.bars || 0) + ' bars' +
      (day.error ? ', ' + day.error : '') + ')';
  }).join('\n');

  SpreadsheetApp.getUi().alert('Dashboard diagnostics\n\n' +
    'Provider: ' + ((d.providerStatus && d.providerStatus.active) || '-') +
    '\nMarket: ' + ((d.marketStatus && d.marketStatus.label) || '-') +
    '\nEnabled stocks: ' + ((d.stocks && d.stocks.enabled) || 0) +
    '\nNIFTY: ' + (d.market && d.market.ok ? 'OK' : 'FAILED') +
    ' (' + (d.market && d.market.error ? d.market.error : '') + ')' +
    '\n\n' + (lines || 'No enabled stocks found.') +
    (d.errors && d.errors.length ? '\n\nErrors:\n' + d.errors.join('\n') : ''));
}

function menuTestFinancialStatus() {
  SpreadsheetApp.getUi().alert('Financial status test\n\n' +
    testFinancialStatusProvider());
}

function menuRefreshIntelligence() {
  const ui = SpreadsheetApp.getUi();
  ui.alert('Refreshing company intelligence for the top dashboard symbols. ' +
    'This can take 1-3 minutes.');

  const r = api_refreshCompanyIntelligence();
  if (!r.ok) {
    ui.alert('Company intelligence refresh failed: ' + r.error);
    return;
  }

  const cov = r.coverage || {};
  ui.alert('Company intelligence refreshed.\n\n' +
    'Symbols: ' + ((r.symbols && r.symbols.length) || 0) + '\n' +
    'Fundamentals: ' + (cov.fundamentals || 0) + '\n' +
    'News: ' + (cov.news || 0) + '\n' +
    'NSE announcements: ' + (cov.corporateAnnouncements || 0) + '\n' +
    'Gemini sentiment: ' + (cov.geminiSentiment || 0));
}

// ---------------------------------------------------------------------
// Phone app & alerts menu
// ---------------------------------------------------------------------

function menuShowAccessKey() {
  const key = getOrCreateAppAccessKey_();
  const link = appConnectLink_(key);
  SpreadsheetApp.getUi().alert('App access key\n\n' + key + '\n\n' +
    (link ? 'Quickest: open this link on your phone (e.g. send it to yourself):\n' +
            link + '\n\n' : '') +
    'Or, in the website or installed app, open My trades or Stocks and paste ' +
    'the key once on each device.\n\n' +
    'Keep it private: anyone with this key can change your stock list ' +
    'and trades. Use "Reset app access key" if it leaks.');
}

/**
 * Same key as the menu item, for when the menu is not showing yet: pick
 * showAppAccessKey in the Apps Script editor's function list, click Run,
 * and read the key in the Execution log.
 */
function showAppAccessKey() {
  const key = getOrCreateAppAccessKey_();
  Logger.log('App access key: ' + key);
  Logger.log('Phone connect link: ' + appConnectLink_(key));
  return key;
}

function menuResetAccessKey() {
  const ui = SpreadsheetApp.getUi();
  const answer = ui.alert('Reset app access key?',
    'Every connected phone and browser will be signed out and must paste ' +
    'the new key.', ui.ButtonSet.OK_CANCEL);
  if (answer !== ui.Button.OK) return;
  ui.alert('New app access key\n\n' + resetAppAccessKey_());
}

function menuConnectFirebasePush() {
  const ui = SpreadsheetApp.getUi();
  const r = ui.prompt('Connect Firebase push',
    'In the Firebase console open Project settings > Service accounts > ' +
    'Generate new private key. Open the downloaded .json file, copy ALL of ' +
    'it and paste it here:', ui.ButtonSet.OK_CANCEL);
  if (r.getSelectedButton() !== ui.Button.OK) return;
  try {
    const projectId = saveFcmServiceAccount_(r.getResponseText());
    ui.alert('Firebase push connected (project ' + projectId + ').\n\n' +
      'Next, on your phone: open the installed app > My trades > ' +
      'Enable phone alerts.');
  } catch (e) {
    ui.alert('Could not connect Firebase push:\n\n' + dashboardErrorText_(e));
  }
}

function menuConnectTelegram() {
  const ui = SpreadsheetApp.getUi();
  const props = PropertiesService.getScriptProperties();
  let token = props.getProperty('TELEGRAM_BOT_TOKEN');
  if (!token || props.getProperty('TELEGRAM_CHAT_ID')) {
    const r = ui.prompt('Connect Telegram alerts',
      '1. In Telegram, open @BotFather, send /newbot and follow the steps.\n' +
      '2. Paste the bot token it gives you here (looks like 123456:ABC...):',
      ui.ButtonSet.OK_CANCEL);
    if (r.getSelectedButton() !== ui.Button.OK) return;
    token = r.getResponseText().trim();
    props.deleteProperty('TELEGRAM_CHAT_ID');
  }
  if (!/^\d{5,}:[A-Za-z0-9_-]{30,}$/.test(token)) {
    ui.alert('That does not look like a bot token from @BotFather.');
    return;
  }
  try {
    const res = connectTelegram_(token);
    if (!res.chatId) {
      ui.alert('Almost done. In Telegram, open @' + res.bot + ', press Start ' +
        '(or send "hi"), then run Connect Telegram alerts again.');
      return;
    }
    ui.alert('Telegram connected to @' + res.bot + '. A confirmation message ' +
      'was sent to your Telegram.');
  } catch (e) {
    ui.alert('Could not connect Telegram:\n\n' + dashboardErrorText_(e));
  }
}

function menuSendTestPhoneAlert() {
  const r = api_testAlert_();
  const lines = ['push', 'telegram', 'email'].map(function (name) {
    const c = r.results[name] || {};
    if (!c.configured) return name + ': not set up';
    return name + ': ' + (c.ok ? 'sent' + (c.sent ? ' to ' + c.sent + ' device(s)' : '')
                               : 'FAILED - ' + c.error);
  });
  SpreadsheetApp.getUi().alert('Test phone alert\n\n' + lines.join('\n') +
    (r.attempted ? '' : '\n\nNo alert channel is set up yet.'));
}

function menuCheckMyTrades() {
  const r = checkMyTrades_({ manual: true });
  SpreadsheetApp.getUi().alert(r.ok
    ? ('My trades checked.\nOpen trades: ' + r.open +
       '\nPriced: ' + (r.priced || 0) + '\nAlerts sent: ' + (r.alerts || 0))
    : ('Check failed: ' + r.error));
}

function menuShowUrl() {
  const url = ScriptApp.getService().getUrl();
  SpreadsheetApp.getUi().alert(url
    ? ('Your dashboard:\n\n' + url)
    : 'Not deployed yet. Use Deploy > New deployment > Web app.');
}
