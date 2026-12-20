(function () {
  'use strict';

  var config = window.SITE_CONFIG;
  if (!config || !config.appUrl) throw new Error('site-config.js must define SITE_CONFIG.appUrl.');

  var state = {
    data: null,
    mode: 'INTRADAY',
    filter: 'ACTIONABLE',
    loading: false,
    refreshTimer: null,
    trades: null,
    tradesLoading: false,
    tradesError: '',
    tradesTimer: null,
    stocks: null,
    stocksLoading: false,
    stocksError: '',
    stocksChanged: false,
    editingTradeId: null,
    closingTradeId: null,
    stockQuery: '',
    failedStocks: [],
    profile: null,
    ipoBoard: null,
    ipoLoading: false,
    ipoError: '',
    ipoLoadedAt: 0,
    ipoTimer: null,
    myIpos: null,
    myIposLoading: false,
    myIposError: '',
    ipoEditingId: null,
    ipoResult: null,
    check: null,
    record: null,          // live track record (signalRecord API)
    recordAt: 0,
    recordLoading: false,
    optionCall: null,      // the owner's NIFTY option call (optionCall API, Options.gs)
    optionAt: 0,
    optionLoading: false,
    optionError: '',
    optionTimer: null
  };

  // Trade check engine (trade-check.js, ported from india-trading-skills).
  var TC = window.NexTradeCheck;
  function userPlan() { return TC.plan(state.profile && state.profile.plan); }

  var refreshButton = document.getElementById('refreshButton');
  var connectionDot = document.getElementById('connectionDot');
  var connectionText = document.getElementById('connectionText');
  var loadingState = document.getElementById('loadingState');
  var errorBox = document.getElementById('errorBox');
  var signalGrid = document.getElementById('signalGrid');
  var filterGroup = document.getElementById('filterGroup');

  document.title = config.brandName;
  Array.prototype.forEach.call(document.querySelectorAll('[data-brand-name]'), function (element) {
    element.textContent = config.brandName;
  });

  function updateIndiaTime() {
    document.getElementById('indiaTime').textContent = new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true
    }).format(new Date()) + ' IST';
  }

  function setConnection(tone, text) {
    connectionDot.className = 'status-dot ' + tone;
    connectionText.textContent = text;
  }

  function setLoading(loading) {
    state.loading = loading;
    refreshButton.disabled = loading;
    loadingState.hidden = !loading || hasOwnScreen();
    if (loading) setConnection('loading', 'Scanning market');
  }

  /* The signed-in user's own dashboard: their watchlist, on the feed they are entitled to. */
  async function load(forceRefresh) {
    if (state.loading || !currentUser()) return;
    setLoading(true);
    errorBox.hidden = true;
    try {
      var data = await apiCall('dashboard', { refresh: !!forceRefresh });
      if (!currentUser()) return; // signed out meanwhile
      state.data = data;
      applyProfile(data.user);
      renderDashboard(data);
      setConnection('ready', data.providerStatus && data.providerStatus.live ? 'Live broker feed' : 'Scanner connected');
      scheduleRefresh(data.refreshEverySeconds, false);
    } catch (error) {
      if (error.code === 'AUTH' || !currentUser()) return; // the sign-in screen takes over
      renderError(error.message || 'Could not reach the scanner.');
      setConnection('error', 'Scanner unavailable');
      scheduleRefresh(120, false);
    } finally {
      setLoading(false);
    }
  }

  function scheduleRefresh(seconds, quick) {
    if (state.refreshTimer) window.clearTimeout(state.refreshTimer);
    state.refreshTimer = window.setTimeout(function () { load(false); },
      Math.max(quick ? 5 : 30, Number(seconds) || 60) * 1000);
  }

  function renderDashboard(data) {
    var market = data.market || {};
    var counts = data.counts || {};
    var summary = data.summary || {};
    var marketStatus = data.marketStatus || {};
    var coverage = data.intelligence && data.intelligence.coverage ? data.intelligence.coverage : {};
    renderFeedBadge(data);
    document.getElementById('generatedAt').textContent = data.generatedAt ? ('Updated ' + data.generatedAt + ' IST') : 'Updated now';
    document.getElementById('providerNote').textContent = [
      data.providerNote || 'Market data connected',
      financialCoverageText(coverage)
    ].filter(Boolean).join(' | ');
    document.getElementById('marketPrice').textContent = formatPrice(market.ltp);
    var bias = document.getElementById('marketBias');
    bias.textContent = [market.label || market.bias || 'Unavailable', formatChange(market.changePct), market.dailyTrend ? ('Daily ' + market.dailyTrend) : ''].filter(Boolean).join(' | ');
    bias.className = 'market-bias ' + marketTone(market.bias);
    document.getElementById('marketStatus').textContent = marketStatus.label || 'Unavailable';
    renderMarketSkills(data);
    document.getElementById('scannedCount').textContent =
      countText(counts.scored, counts.requested, counts.enabled);
    document.getElementById('buyCount').textContent = summary.buys == null ? '-' : summary.buys;
    document.getElementById('sellCount').textContent = summary.sells == null ? '-' : summary.sells;
    document.getElementById('swingBuyCount').textContent = summary.swingBuys == null ? '-'
      : summary.swingBuys + ' / ' + (summary.swingSells || 0);
    document.getElementById('intelCount').textContent = coverage.requested ? (coverage.news + '/' + coverage.requested) : '-';
    // Private tabs have their own data; re-rendering them on every market
    // refresh would wipe anything half-typed in the Stocks form.
    if (hasOwnScreen()) return;
    renderFilters();
    renderSignals();
  }

  /* Market regime (market-regime skill) and the NSE calendar (event-calendar skill). */
  function renderMarketSkills(data) {
    var box = document.getElementById('marketSkills');
    var reg = data.regime && data.regime.ok ? data.regime : null;
    var cal = data.calendar && data.calendar.ok ? data.calendar : null;
    var chips = [];
    var chip = function (tone, text) { return '<span class="skill-chip skill-chip--' + tone + '">' + escapeHtml(text) + '</span>'; };
    if (reg) {
      var tone = reg.label === 'Confirmed uptrend' ? 'ok' : reg.label === 'Correction' ? 'bad' : 'warn';
      chips.push(chip(tone, reg.label + ' · invest up to ' + reg.exposureCeilingPct + '%'));
      chips.push(chip('plain', reg.distributionDays + ' distribution day' + (reg.distributionDays === 1 ? '' : 's') + ' in 25'));
    }
    if (cal) {
      if (!cal.isTradingDay && cal.holidayName) chips.push(chip('warn', 'Holiday: ' + cal.holidayName + ' · next session ' + cal.nextSessionLabel));
      if (cal.expiryToday) chips.push(chip('warn', cal.expiryToday));
      else if (cal.expiry) chips.push(chip('plain', 'NIFTY ' + cal.expiry.type + ' expiry ' + cal.expiry.label));
      if (cal.gapRisk) chips.push(chip('warn', cal.gapRisk.replace(/\.$/, '')));
      if (cal.resultsSeason) chips.push(chip('plain', 'Results season'));
    }
    var stance = reg ? '<p class="market-stance">' + escapeHtml(reg.stance) + '</p>' : '';
    box.innerHTML = chips.length ? '<div class="skill-chips">' + chips.join('') + '</div>' + stance : '';
    box.hidden = !chips.length;
  }

  function renderFilters() {
    filterGroup.hidden = state.mode === 'OPTIONS';
    var filters = filtersForMode(state.mode);
    var hasCurrent = filters.some(function (filter) { return filter.value === state.filter; });
    if (!hasCurrent) state.filter = filters[0].value;
    filterGroup.innerHTML = filters.map(function (filter) {
      return '<button class="filter-button' + (filter.value === state.filter ? ' active' : '') +
        '" type="button" data-filter="' + escapeHtml(filter.value) + '">' +
        escapeHtml(filter.label) + '</button>';
    }).join('');
  }

  function filtersForMode(mode) {
    if (mode === 'SWING') {
      return [
        { value: 'ACTIONABLE', label: 'Buy & sell' },
        { value: 'SWING_BUY', label: 'Buy' },
        { value: 'SWING_SELL', label: 'Sell' },
        { value: 'HOLD', label: 'Holding' },
        { value: 'WATCH', label: 'Watch' },
        { value: 'ALL', label: 'All' }
      ];
    }
    if (mode === 'INTELLIGENCE') {
      return [
        { value: 'ALL', label: 'All' },
        { value: 'PROFIT', label: 'Profit' },
        { value: 'LOSS', label: 'Loss' },
        { value: 'NEGATIVE_NEWS', label: 'News risk' }
      ];
    }
    if (mode === 'TRADES') {
      return [
        { value: 'OPEN', label: 'Open' },
        { value: 'CLOSED', label: 'Closed' },
        { value: 'ALL', label: 'All' }
      ];
    }
    if (mode === 'STOCKS') {
      return [
        { value: 'ALL', label: 'All' },
        { value: 'ENABLED', label: 'Enabled' },
        { value: 'DISABLED', label: 'Disabled' }
      ];
    }
    if (mode === 'OPTIONS') return [{ value: 'CALL', label: 'NIFTY' }];
    if (mode === 'IPO') {
      return [
        { value: 'OPEN', label: 'Open now' },
        { value: 'UPCOMING', label: 'Upcoming' },
        { value: 'MINE', label: 'My applications' }
      ];
    }
    return [
      { value: 'ACTIONABLE', label: 'Actionable' },
      { value: 'BUY', label: 'Buy' },
      { value: 'SELL', label: 'Sell' },
      { value: 'ALL', label: 'All' }
    ];
  }

  function renderSignals() {
    if (isPrivateMode()) renderPrivateMode();
    else if (state.mode === 'IPO') renderIpos();
    else if (state.mode === 'OPTIONS') renderOptions();
    else if (state.mode === 'SWING') renderSwingSignals();
    else if (state.mode === 'INTELLIGENCE') renderIntelligence();
    else renderIntradaySignals();
    refreshIcons();
  }

  function renderIntradaySignals() {
    var all = Array.isArray(state.data && state.data.results) ? state.data.results.slice() : [];
    var signals = all.filter(function (item) {
      if (state.filter === 'BUY') return item.signal && item.signal.indexOf('BUY') !== -1;
      if (state.filter === 'SELL') return item.signal && item.signal.indexOf('SELL') !== -1;
      if (state.filter === 'ALL') return true;
      return item.signal && (item.signal.indexOf('BUY') !== -1 || item.signal.indexOf('SELL') !== -1);
    });
    signals.sort(function (a, b) { return Number(b.score || 0) - Number(a.score || 0); });
    signalGrid.innerHTML = renderTrackRecord('INTRADAY') +
      (signals.length ? signals.map(renderSignalCard).join('') : emptyState('No intraday signals match this filter.'));
  }

  function renderSwingSignals() {
    var all = Array.isArray(state.data && state.data.swingResults) ? state.data.swingResults.slice() : [];
    var signals = all.filter(function (item) {
      var s = item.signal;
      if (state.filter === 'SWING_BUY') return s === 'SWING BUY';
      if (state.filter === 'SWING_SELL') return s === 'SWING SELL';
      if (state.filter === 'HOLD') return s === 'HOLD';
      if (state.filter === 'WATCH') return s === 'WATCH';
      if (state.filter === 'ALL') return true;
      return s === 'SWING BUY' || s === 'SWING SELL';
    });
    signals.sort(function (a, b) {
      return (swingRank(a.signal) - swingRank(b.signal)) || Number(b.score || 0) - Number(a.score || 0);
    });
    var held = all.filter(function (item) { return item.signal === 'HOLD'; }).length;
    var watching = all.filter(function (item) { return item.signal === 'WATCH'; }).length;
    var none = state.filter === 'ACTIONABLE' && all.length
      ? 'No new swing buys or sells on the last daily close.' +
        (held ? ' The rule is holding ' + held + ' stock' + (held === 1 ? '' : 's') + ' (Holding)' : '') +
        (watching ? (held ? ', ' : ' ') + watching + ' near a buy (Watch)' : '') + (held || watching ? '.' : '')
      : 'No swing calls match this filter.';
    signalGrid.innerHTML = renderTrackRecord('SWING') +
      (signals.length ? signals.map(renderSwingCard).join('') : emptyState(none));
  }

  var SWING_RANK = { 'SWING BUY': 0, 'SWING SELL': 1, 'HOLD': 2, 'WATCH': 3, 'AVOID': 4 };
  function swingRank(signal) { return SWING_RANK[signal] == null ? 9 : SWING_RANK[signal]; }

  // Live track record (SignalLog.gs) -----------------------------------------
  // Every BUY/SELL call is logged once and scored after the fact; R is stored
  // before charges and the charges of this user's broker are taken off here.
  var BACKTEST_NOTE = {
    INTRADAY: 'Backtest, 60 sessions Sep-Dec 2026 on 60 stocks: 33% of these calls won, -0.40R a call after charges; random entries did as well.',
    SWING: 'Backtest of this rule on 60 stocks: 2017-2024 won 28%, +1.35R a trade after charges; 2025-2026 won 27%, -0.13R. ' +
      'About 7 trades in 10 lose; a few long trends carry it, so size small (0.5% risk a trade).',
    OPTION: 'Modelled backtest, 60 sessions Sep-Dec 2026 (premiums worked out with Black-Scholes at India VIX, not real option prices): ' +
      '78 calls, 46% won, +0.21R a call after charges and 0.5 points slippage a side. Random entries made +0.14R, so the edge is not proven. ' +
      'Median risk of one lot Rs 2,619.'
  };
  var RECORD_KIND = { INTRADAY: 'I', SWING: 'S', OPTION: 'O' };
  var RECORD_SEGMENT = { INTRADAY: 'intraday', SWING: 'delivery', OPTION: 'options' };

  function loadSignalRecord(force) {
    if (!isSignedIn() || state.recordLoading) return;
    if (!force && state.record && Date.now() - state.recordAt < 15 * 60000) return;
    state.recordLoading = true;
    apiCall('signalRecord').then(function (r) {
      state.record = r;
      state.recordAt = Date.now();
    }).catch(function () { /* the panel still shows the backtest */ }).then(function () {
      state.recordLoading = false;
      if (state.mode === 'INTRADAY' || state.mode === 'SWING' || state.mode === 'OPTIONS') renderSignals();
    });
  }

  function callNetR(c, segment, broker) {
    if (!(c.f > 0) || !(c.x > 0) || !(c.ru > 0)) return null;
    var qty = segment === 'options' ? (c.q || 65) : Math.max(1, Math.floor(100000 / c.f));
    var short = c.sd === 'SHORT';
    var gross = (short ? c.f - c.x : c.x - c.f) * qty;
    var charges = TC.tradeCharges(short ? 'SELL' : 'BUY', segment, c.f, c.x, qty, broker).totalCharges;
    return (gross - charges) / (c.ru * qty);
  }

  function formatR(x) { return x == null || !isFinite(x) ? '-' : (x >= 0 ? '+' : '') + x.toFixed(2) + 'R'; }
  function average(list) { return list.length ? list.reduce(function (a, b) { return a + b; }, 0) / list.length : null; }
  function ymdShort(ymd) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ''));
    return m ? Number(m[3]) + ' ' + ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(m[2]) - 1] : '';
  }

  function renderTrackRecord(kind) {
    var rec = state.record;
    var plan = userPlan();
    var broker = (TC.BROKERS[plan.broker] || {}).name || plan.broker;
    var calls = rec && Array.isArray(rec.recent) ? rec.recent.filter(function (c) { return c.k === RECORD_KIND[kind]; }) : [];
    var segment = RECORD_SEGMENT[kind];
    var since = rec && rec.since ? ' since ' + ymdShort(rec.since) : '';
    var lines = [];
    var scored = calls.filter(function (c) { return c.st === 'CLOSED' && c.r != null && callNetR(c, segment, plan.broker) != null; });
    if (kind === 'SWING') scored = scored.filter(function (c) { return c.l === 'SWING BUY'; });
    if (scored.length) {
      var nets = scored.map(function (c) { return callNetR(c, segment, plan.broker); });
      var won = nets.filter(function (x) { return x > 0; }).length;
      lines.push('<strong>Live record' + escapeHtml(since) + ':</strong> ' + scored.length + ' ' +
        (kind === 'SWING' ? 'buy' : kind === 'OPTION' ? 'option' : 'intraday') +
        ' call' + (scored.length === 1 ? '' : 's') + ' scored, ' + Math.round(won / scored.length * 100) + '% won, average ' +
        escapeHtml(formatR(average(scored.map(function (c) { return c.r; })))) + ' before charges and ' +
        escapeHtml(formatR(average(nets))) + ' after ' + escapeHtml(broker) + ' charges (' + (kind === 'OPTION' ? '1 lot' : 'Rs 1 lakh') + ' a call).');
    } else {
      lines.push('<strong>Live record:</strong> ' + (kind === 'SWING'
        ? 'every SWING BUY and SELL shown here is logged and scored from the daily closes. A buy closes only when the rule sells, often months later.'
        : kind === 'OPTION'
          ? 'the first CE call and the first PE call of each day (09:15-14:30) are logged and scored after the close on the option\'s own 5-minute prices: filled at the next 5-minute open, then the premium stop and target, out by 15:15.'
          : 'every intraday BUY and SELL shown here is logged and scored after the close: filled at the next 5-minute open, then its own stop and target, out by 15:15.'));
    }
    if (kind === 'SWING') {
      var sells = calls.filter(function (c) { return c.l === 'SWING SELL' && c.st === 'CLOSED' && c.mv != null; });
      if (sells.length) {
        var lower = sells.filter(function (c) { return c.mv < 0; }).length;
        lines.push(sells.length + ' sell call' + (sells.length === 1 ? '' : 's') + ' scored: the price was lower 10 sessions later in ' +
          Math.round(lower / sells.length * 100) + '%, average move ' + escapeHtml(formatSignedPct(average(sells.map(function (c) { return c.mv; })))) + '.');
      }
      var unconfirmed = calls.filter(function (c) { return c.st === 'UNCONFIRMED'; }).length;
      if (unconfirmed) lines.push(unconfirmed + ' call' + (unconfirmed === 1 ? '' : 's') + ' did not hold at the close and do not count.');
    }
    lines.push('<span class="track-record__bt">' + escapeHtml(BACKTEST_NOTE[kind]) + '</span>');
    var latest = calls.filter(function (c) { return c.st === 'CLOSED'; }).slice(0, 12);
    var list = latest.length ? '<details><summary>Latest scored calls</summary><ul>' + latest.map(function (c) {
      var result = c.mv != null ? formatSignedPct(c.mv) + ' in 10 sessions' : formatR(callNetR(c, segment, plan.broker)) + ' after charges';
      return '<li><span>' + escapeHtml(ymdShort(c.d)) + '</span><strong>' + escapeHtml(c.s) + '</strong><span>' + escapeHtml(c.l) +
        '</span><span class="' + (c.mv != null ? changeTone(-c.mv) : changeTone(c.r)) + '">' + escapeHtml(result) + '</span><span>' +
        escapeHtml(String(c.w || '').replace(/_/g, ' ').toLowerCase()) + '</span></li>';
    }).join('') + '</ul></details>' : '';
    return '<section class="track-record" aria-label="Track record">' + lines.map(function (l) { return '<p>' + l + '</p>'; }).join('') + list + '</section>';
  }

  function renderIntelligence() {
    var items = intelligenceItems().filter(function (item) {
      var f = item.intelligence && item.intelligence.fundamentals ? item.intelligence.fundamentals : {};
      if (state.filter === 'PROFIT') return f.profitStatus === 'PROFIT';
      if (state.filter === 'LOSS') return f.profitStatus === 'LOSS';
      if (state.filter === 'NEGATIVE_NEWS') return item.intelligence && item.intelligence.newsTone === 'NEGATIVE';
      return true;
    });
    signalGrid.innerHTML = items.length ? items.map(renderIntelligenceCard).join('') : emptyState('No result/news checks match this filter.');
  }

  function emptyState(defaultMessage) {
    var diagnostic = dashboardDiagnostic();
    return '<div class="empty-state">' + escapeHtml(diagnostic || defaultMessage) + '</div>';
  }

  function dashboardDiagnostic() {
    if (!state.data) return '';
    var counts = state.data.counts || {};
    var warnings = Array.isArray(state.data.warnings) ? state.data.warnings : [];
    var message = state.data.message || warnings[0] || '';
    if (Number(counts.requested || 0) === 0 && message) return message;
    if (Number(counts.scored || 0) === 0 && Number(counts.failed || 0) > 0) {
      return 'No stocks could be analysed. ' + ((state.data.errors || []).slice(0, 2).join(' | ') || message);
    }
    return '';
  }

  /* The signal sized for this user's plan, with reward:risk after real charges. */
  function signalPlan(signal, type) {
    if (!signal || !(signal.stopLoss > 0)) return null;
    var side = type === 'SWING' ? 'BUY' : signal.direction === 'SHORT' ? 'SELL' : 'BUY';
    var entry = signal.entry || signal.ltp;
    var size = TC.sizePosition({ plan: userPlan(), entry: entry, stop: signal.stopLoss, side: side, type: type });
    if (!size.ok) return null;
    var rr = signal.target > 0 ? TC.rrAfterCosts({ plan: userPlan(), entry: entry, stop: signal.stopLoss, target: signal.target,
      qty: size.qty, side: side, type: type }) : null;
    return { size: size, rr: rr, side: side, entry: entry };
  }

  function renderSignalCard(signal) {
    var signalText = signal.signal || 'WAIT';
    var plan = signalPlan(signal, 'INTRADAY');
    var tone = signalText.indexOf('BUY') !== -1 ? 'buy' : signalText.indexOf('SELL') !== -1 ? 'sell' : 'wait';
    var reasons = (signal.reasons || []).slice(0, 4).map(escapeHtml).join(' <span aria-hidden="true">&middot;</span> ');
    var warnings = (signal.warnings || []).map(function (warning) { return '<li>' + escapeHtml(warning) + '</li>'; }).join('');
    return '<article class="signal-card signal-card--' + tone + '">' +
      '<header class="signal-card__head"><div><span class="signal-label signal-label--' + tone + '">' + escapeHtml(signalText) +
      '</span><h2>' + escapeHtml(signal.name || signal.symbol || 'Unknown') + '</h2><p>' + escapeHtml(signal.symbol || '') +
      '</p></div><div class="score"><strong>' + escapeHtml(signal.score == null ? '-' : signal.score) + '</strong><span>score</span></div></header>' +
      '<div class="price-row"><strong>' + formatPrice(signal.ltp) + '</strong><span class="' + changeTone(signal.changePct) + '">' + formatChange(signal.changePct) +
      '</span></div><dl class="trade-levels"><div><dt>Entry</dt><dd>' + rangePrice(signal.entryLow, signal.entryHigh, signal.entry) +
      '</dd></div><div><dt>Stop loss</dt><dd>' + formatPrice(signal.stopLoss) + '</dd></div><div><dt>Target</dt><dd>' + formatPrice(signal.target) +
      '</dd></div><div><dt>R:R</dt><dd>1:' + formatNumber(signal.riskReward, 1) + '</dd></div></dl><div class="signal-meta"><span>Window ' +
      escapeHtml(signal.entryWindow || '-') + '</span><span>Qty ' + escapeHtml(plan ? plan.size.qty : '-') + '</span>' +
      (plan && plan.rr ? '<span>After costs 1:' + formatNumber(plan.rr.rNet, 1) + '</span>' : '') + '<span>RSI ' +
      formatNumber(signal.indicators && signal.indicators.rsi, 0) + '</span></div>' +
      renderDataQuality(signal) +
      renderIntelligenceBlock(signal.intelligence, true) +
      (reasons ? '<p class="reasons">' + reasons + '</p>' : '') + (warnings ? '<ul class="warnings">' + warnings + '</ul>' : '') +
      renderMarkTradeAction(signal, 'INTRADAY') + '</article>';
  }

  /* The 20-day breakout rule (Scanner.gs): BUY on a close above the 20-day high, SELL on a
     close below the 3-month low, a 2 x ATR stop, no target. */
  var SWING_EXIT_NAME = '3-month low';   // CONFIG.SWING_RULE.EXIT_NAME; cards use signal.exitName when present
  function exitLabel(signal) {
    var name = (signal && signal.exitName) || SWING_EXIT_NAME;
    return name.charAt(0).toUpperCase() + name.slice(1);
  }

  function renderSwingCard(signal) {
    var text = signal.signal || 'AVOID';
    var buy = text === 'SWING BUY';
    var plan = buy ? signalPlan(signal, 'SWING') : null;
    var tone = buy ? 'buy' : text === 'SWING SELL' ? 'sell' : text === 'HOLD' ? 'hold' : text === 'WATCH' ? 'watch' : 'wait';
    var ind = signal.indicators || {};
    var since = signal.since || {};
    var levels = buy ? [['Entry zone', rangePrice(signal.entryLow, signal.entryHigh, signal.entry)], ['Stop loss', formatPrice(signal.stopLoss)],
        ['Sell below', formatPrice(signal.exitBelow)], ['Target', 'None (trails)']]
      : text === 'HOLD' ? [['Rule bought', formatPrice(since.entry) + (since.date ? ' · ' + ymdShort(since.date) : '')],
        ['Stop loss', formatPrice(signal.stopLoss)], ['Sell below', formatPrice(signal.exitBelow)], ['Since entry', formatR(since.gainR)]]
      : text === 'SWING SELL' ? (signal.stopHit
        ? [['Sell near', formatPrice(signal.ltp)], ['Stop hit', formatPrice(signal.stopHit)], [exitLabel(signal), formatPrice(signal.exitBelow)], ['ATR', formatPrice(ind.atr)]]
        : [['Sell near', formatPrice(signal.ltp)], ['Broke below', formatPrice(signal.exitBelow)], ['20-day high', formatPrice(ind.high20)], ['ATR', formatPrice(ind.atr)]])
      : text === 'WATCH' ? [['Buys above', formatPrice(signal.triggerAbove)], ['Distance', signal.triggerAbove && signal.ltp
        ? formatPct((signal.triggerAbove - signal.ltp) / signal.ltp * 100) : '-'], [exitLabel(signal), formatPrice(signal.exitBelow)], ['ATR', formatPrice(ind.atr)]]
      : [['20-day high', formatPrice(ind.high20)], ['20-day low', formatPrice(ind.low20)], ['ATR', formatPrice(ind.atr)], ['Rule', '20-day breakout']];
    var reasons = (signal.reasons || []).slice(0, 3).map(escapeHtml).join(' <span aria-hidden="true">&middot;</span> ');
    var warnings = (signal.warnings || []).map(function (warning) { return '<li>' + escapeHtml(warning) + '</li>'; }).join('');
    var meta = [
      buy ? 'Qty ' + escapeHtml(plan ? plan.size.qty : '-') : '',
      signal.riskPct != null ? 'Risk ' + formatPct(signal.riskPct) : '',
      signal.provisional ? 'Provisional until the close' : '',
      signal.sessionDate ? 'Daily bar ' + escapeHtml(ymdShort(signal.sessionDate)) : ''
    ].filter(Boolean).map(function (m) { return '<span>' + m + '</span>'; }).join('');
    var actions = buy ? renderMarkTradeAction(signal, 'SWING')
      : hasOpenTrade(signal.symbol) ? '<div class="card-actions"><span class="held-chip"><i data-lucide="briefcase" aria-hidden="true"></i>In my trades' +
        (text === 'SWING SELL' ? ': the rule sells' : '') + '</span></div>' : '';
    return '<article class="signal-card signal-card--' + tone + '">' +
      '<header class="signal-card__head"><div><span class="signal-label signal-label--' + tone + '">' + escapeHtml(text) +
      '</span><h2>' + escapeHtml(signal.name || signal.symbol || 'Unknown') + '</h2><p>' + escapeHtml(signal.symbol || '') +
      '</p></div><div class="score" title="Where the price sits in its 20-day range: 0 at the low, 100 at or above the high">' +
      '<strong>' + escapeHtml(signal.score == null ? '-' : signal.score) + '</strong><span>range %</span></div></header>' +
      '<div class="price-row"><strong>' + formatPrice(signal.ltp) + '</strong><span class="' + changeTone(signal.changePct) + '">' + formatChange(signal.changePct) +
      '</span></div><dl class="trade-levels">' + levels.map(function (l) { return '<div><dt>' + escapeHtml(l[0]) + '</dt><dd>' + escapeHtml(l[1]) + '</dd></div>'; }).join('') +
      '</dl>' + (meta ? '<div class="signal-meta">' + meta + '</div>' : '') +
      renderDataQuality(signal) +
      renderIntelligenceBlock(signal.intelligence, true) +
      (reasons ? '<p class="reasons">' + reasons + '</p>' : '') + (warnings ? '<ul class="warnings">' + warnings + '</ul>' : '') +
      actions + '</article>';
  }

  function renderIntelligenceCard(item) {
    var info = item.intelligence || {};
    var intraday = item.intraday;
    var swing = item.swing;
    var badges = [
      intraday ? ('Intraday ' + intraday.signal + ' ' + intraday.score) : '',
      swing ? ('Swing ' + swing.signal + ' ' + swing.score) : ''
    ].filter(Boolean).map(function (label) {
      return '<span>' + escapeHtml(label) + '</span>';
    }).join('');

    return '<article class="signal-card intelligence-card">' +
      '<header class="signal-card__head"><div><span class="signal-label signal-label--intel">' + escapeHtml(info.newsTone || 'CHECKED') +
      '</span><h2>' + escapeHtml(item.name || item.symbol || 'Unknown') + '</h2><p>' + escapeHtml(item.symbol || '') +
      '</p></div></header>' +
      (badges ? '<div class="context-badges">' + badges + '</div>' : '') +
      renderIntelligenceBlock(info, false) +
      '</article>';
  }

  function renderDataQuality(item) {
    var dq = item && item.dataQuality;
    if (!dq) return '';
    var bits = [
      dq.priceSource || dq.feed || '',
      dq.lastCandleTime ? ('Last ' + dq.lastCandleTime) : '',
      dq.lastCandleAgeMin != null && dq.lastCandleAgeMin <= 240 ? ('Age ' + dq.lastCandleAgeMin + 'm') : '',
      dq.intradayBars ? (dq.intradayBars + ' intraday bars') : (dq.dailyBars ? (dq.dailyBars + ' daily bars') : '')
    ].filter(Boolean);
    return bits.length ? '<div class="data-quality">' + bits.map(function (bit) {
      return '<span>' + escapeHtml(bit) + '</span>';
    }).join('') + '</div>' : '';
  }

  function renderIntelligenceBlock(info, compact) {
    if (!info) return '';
    var fund = renderFundamentals(info.fundamentals);
    var sentiment = renderSentiment(info.sentiment || { tone: info.newsTone });
    var news = renderNewsList(info.news || [], compact ? 1 : 3);
    var announcements = renderAnnouncements(info.announcements || [], compact ? 1 : 2);
    return '<div class="intelligence-block">' + fund + sentiment + news + announcements + '</div>';
  }

  function renderFundamentals(f) {
    if (!f || !f.ok) {
      return '<div class="fund-row"><span class="result-pill result-pill--unknown">Results unavailable</span></div>';
    }
    var status = f.profitStatus || 'UNKNOWN';
    var net = f.netIncome != null ? f.netIncome : f.trailingNetIncome;
    var revenue = f.revenue != null ? f.revenue : f.trailingRevenue;
    var source = financialSourceLabel(f);
    var ratios = f.ratios || {};
    return '<div class="fund-row">' +
      '<span class="result-pill result-pill--' + status.toLowerCase() + '">' + escapeHtml(status) + '</span>' +
      '<span>Source ' + escapeHtml(source) + '</span>' +
      '<span>Net ' + escapeHtml(formatLargeCurrency(net, f.currency)) + '</span>' +
      '<span>Revenue ' + escapeHtml(formatLargeCurrency(revenue, f.currency)) + '</span>' +
      '<span>Margin ' + escapeHtml(formatPct(f.netMarginPct)) + '</span>' +
      (f.netIncomeYoYPct != null ? '<span>Profit YoY ' + escapeHtml(formatSignedPct(f.netIncomeYoYPct)) + '</span>' : '') +
      (ratios.pe != null ? '<span>P/E ' + escapeHtml(formatNumber(ratios.pe, 1)) + '</span>' : '') +
      (ratios.roe != null ? '<span>ROE ' + escapeHtml(formatPct(ratios.roe)) + '</span>' : '') +
      (ratios.roce != null ? '<span>ROCE ' + escapeHtml(formatPct(ratios.roce)) + '</span>' : '') +
      '</div>';
  }

  function financialSourceLabel(f) {
    if (!f) return 'Financials';
    if (f.provider === 'SCREENER') return 'Screener.in';
    if (f.provider === 'REUTERS') return 'Reuters/LSEG';
    if (f.provider === 'YAHOO') return f.fallbackFrom ? 'Yahoo fallback' : 'Yahoo';
    return f.provider || 'Financials';
  }

  function renderSentiment(sentiment) {
    if (!sentiment || !sentiment.tone) return '';
    var provider = sentiment.provider === 'GEMINI' ? 'Gemini sentiment' : 'Keyword sentiment';
    var confidenceValue = Number(sentiment.confidence);
    var confidence = sentiment.confidence != null && isFinite(confidenceValue)
      ? (' | ' + Math.round(confidenceValue * 100) + '%') : '';
    return '<div class="sentiment-row sentiment-row--' + escapeHtml(String(sentiment.tone).toLowerCase()) + '">' +
      '<span>' + escapeHtml(sentiment.tone) + '</span><span>' + escapeHtml(provider + confidence) +
      '</span>' + (sentiment.reason ? '<span>' + escapeHtml(sentiment.reason) + '</span>' : '') + '</div>';
  }

  function renderAnnouncements(items, limit) {
    if (!items.length) return '';
    return '<ul class="announcement-list">' + items.slice(0, limit).map(function (item) {
      var meta = [item.publisher || 'NSE', item.publishedAt].filter(Boolean).join(' | ');
      var url = safeUrl(item.link);
      var title = item.title || item.category || 'Corporate announcement';
      return '<li><a href="' + escapeHtml(url) + '" target="_blank" rel="noopener noreferrer">' +
        escapeHtml(title) + '</a>' + (meta ? '<span>' + escapeHtml(meta) + '</span>' : '') + '</li>';
    }).join('') + '</ul>';
  }

  function renderNewsList(news, limit) {
    if (!news.length) return '<div class="news-empty">No recent headlines returned.</div>';
    return '<ul class="news-list">' + news.slice(0, limit).map(function (item) {
      var meta = [item.publisher, item.publishedAt].filter(Boolean).join(' | ');
      var url = safeUrl(item.link);
      return '<li><a href="' + escapeHtml(url) + '" target="_blank" rel="noopener noreferrer">' +
        escapeHtml(item.title) + '</a>' + (meta ? '<span>' + escapeHtml(meta) + '</span>' : '') + '</li>';
    }).join('') + '</ul>';
  }

  function intelligenceItems() {
    var bySymbol = state.data && state.data.intelligence ? state.data.intelligence.bySymbol || {} : {};
    var symbols = state.data && state.data.intelligence && state.data.intelligence.symbols ?
      state.data.intelligence.symbols.slice() : Object.keys(bySymbol);
    var intraday = mapBySymbol(state.data && state.data.results);
    var swing = mapBySymbol(state.data && state.data.swingResults);
    return symbols.map(function (symbol) {
      return {
        symbol: symbol,
        name: (intraday[symbol] && intraday[symbol].name) || (swing[symbol] && swing[symbol].name) || symbol,
        intelligence: bySymbol[symbol],
        intraday: intraday[symbol],
        swing: swing[symbol]
      };
    }).filter(function (item) { return !!item.intelligence; });
  }

  function mapBySymbol(items) {
    var out = {};
    (items || []).forEach(function (item) { out[item.symbol] = item; });
    return out;
  }

  /* Which market-data feed this account's scan really used (from the server,
   * so an admin whose broker token is missing sees the fallback, not "Upstox"). */
  function feedInfo(data) {
    var status = (data && data.providerStatus) || {};
    var active = status.active || (data && data.provider) || '';
    var brokers = { UPSTOX: 'Upstox', DHAN: 'Dhan', KITE: 'Kite' };
    var broker = brokers[active];
    var live = !!broker && status.live !== false;
    var wanted = brokers[status.selected];
    var info = {
      live: live,
      short: live ? broker + ' · live' : 'NSE + Yahoo · delayed',
      name: live ? broker + ' (live broker feed)' : active === 'YAHOO' ? 'Yahoo Finance (free)' : 'NSE + Yahoo (free)',
      detail: live ? 'Real-time prices from your ' + broker + ' account.'
        : 'Free public data. Prices can be about 15 minutes behind the market.',
      problem: ''
    };
    if (!live && !wanted && data && data.user && data.user.isAdmin) {
      info.detail += ' To use your Upstox feed, save UPSTOX_ACCESS_TOKEN in Apps Script (Project Settings > Script Properties).';
    }
    if (!live && wanted && wanted !== broker) {
      info.problem = status.tokenRejected
        ? wanted + ' rejected your access token (' + wanted + ' tokens expire every day), so the free feed is being used. Save a fresh token in Apps Script (Project Settings > Script Properties).'
        : wanted + ' is selected, but no access token is saved, so the free feed is being used. Save one in Apps Script (Project Settings > Script Properties).';
    }
    return info;
  }

  function renderFeedBadge(data) {
    var info = feedInfo(data);
    var label = document.getElementById('providerLabel');
    label.className = 'feed-badge ' + (info.live ? 'feed-badge--live' : 'feed-badge--delayed');
    label.textContent = info.short;
    label.title = info.name + '. ' + (info.problem || info.detail);
  }

  function renderError(message) {
    errorBox.hidden = false;
    errorBox.innerHTML = '<strong>Could not refresh the scanner.</strong><span>' + escapeHtml(message) + '</span>';
  }

  function dashboardLoadError(payload) {
    if (!payload) return 'No scanner response was returned.';
    if (payload.error) return payload.error;
    try {
      return 'Scanner returned an invalid response: ' +
        JSON.stringify(payload).slice(0, 500);
    } catch (e) {
      return 'Scanner returned an invalid response that could not be displayed.';
    }
  }

  function formatPrice(value) { return value == null || value === '' ? '-' : 'Rs ' + Number(value).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
  function rangePrice(low, high, fallback) {
    return low != null && high != null ? formatPrice(low) + ' - ' + formatPrice(high).replace(/^Rs\s*/, '') : formatPrice(fallback);
  }
  function formatChange(value) { if (value == null || value === '') return ''; var number = Number(value); return (number > 0 ? '+' : '') + number.toFixed(2) + '%'; }
  function formatPct(value) { return value == null || value === '' ? '-' : Number(value).toFixed(2) + '%'; }
  function formatSignedPct(value) { if (value == null || value === '') return '-'; var number = Number(value); return (number > 0 ? '+' : '') + number.toFixed(2) + '%'; }
  function formatNumber(value, digits) { return value == null || value === '' ? '-' : Number(value).toFixed(digits); }
  function countText(scored, requested, enabled) {
    if (scored == null) return '-';
    if (requested == null) return String(scored);
    return String(scored) + ' / ' + String(requested) +
      (enabled && Number(enabled) > Number(requested) ? ' of ' + String(enabled) : '');
  }
  function marketTone(bias) { return bias === 'BULLISH' ? 'positive' : bias === 'BEARISH' ? 'negative' : ''; }
  function changeTone(value) { return Number(value) > 0 ? 'positive' : Number(value) < 0 ? 'negative' : 'neutral'; }
  function safeUrl(value) { var url = String(value || ''); return /^https?:\/\//i.test(url) ? url : '#'; }
  function escapeHtml(value) { return String(value == null ? '' : value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;'); }

  function financialCoverageText(coverage) {
    if (!coverage || !coverage.requested) return '';
    var provider = coverage.primaryProvider || 'Financials';
    var primaryCount = coverage.primaryFundamentals != null ?
      coverage.primaryFundamentals : (coverage.fundamentals || 0);
    var text = provider + ' financials ' +
      primaryCount + '/' + coverage.requested;
    if (coverage.fallbackFundamentals) {
      text += ', Yahoo fallback ' + coverage.fallbackFundamentals;
    }
    if (coverage.news != null) text += ', News ' + coverage.news;
    if (coverage.geminiSentiment) {
      text += ', Gemini sentiment ' + coverage.geminiSentiment;
    }
    if (coverage.corporateAnnouncements) {
      text += ', NSE announcements ' + coverage.corporateAnnouncements;
    }
    return text;
  }

  function formatLargeCurrency(value, currency) {
    if (value == null || value === '') return '-';
    var number = Number(value);
    if (!isFinite(number)) return '-';
    var sign = number < 0 ? '-' : '';
    var abs = Math.abs(number);
    var scaled = abs;
    var unit = '';
    var code = currency || 'INR';
    if (String(code).toUpperCase() === 'INR') {
      if (abs >= 10000000) { scaled = abs / 10000000; unit = ' Cr'; }
      else if (abs >= 100000) { scaled = abs / 100000; unit = ' L'; }
    } else if (abs >= 1000000000) {
      scaled = abs / 1000000000; unit = ' B';
    } else if (abs >= 1000000) {
      scaled = abs / 1000000; unit = ' M';
    }
    return sign + code + ' ' + scaled.toLocaleString('en-IN', { maximumFractionDigits: 1 }) + unit;
  }

  filterGroup.addEventListener('click', function (event) {
    var button = event.target.closest ? event.target.closest('.filter-button') : null;
    if (!button) return;
    state.filter = button.getAttribute('data-filter');
    renderFilters();
    renderSignals();
  });

  function refreshIcons() {
    if (window.lucide && window.lucide.createIcons) window.lucide.createIcons();
  }

  // =====================================================================
  // Workspace modes (tabs) and #hash navigation
  // =====================================================================

  var MODE_HASHES = { INTRADAY: 'intraday', SWING: 'swing', OPTIONS: 'options', INTELLIGENCE: 'news', IPO: 'ipo', TRADES: 'trades', STOCKS: 'stocks' };
  var PRIVATE_MODES = { TRADES: true, STOCKS: true };
  // Tabs that load and render their own data (not the market scan).
  var OWN_SCREEN_MODES = { TRADES: true, STOCKS: true, IPO: true, OPTIONS: true };

  function isPrivateMode(mode) { return !!PRIVATE_MODES[mode || state.mode]; }
  function hasOwnScreen(mode) { return !!OWN_SCREEN_MODES[mode || state.mode]; }

  /* On phones the tab bar scrolls sideways. Keep the active tab in view by
   * scrolling the bar only, never the page. */
  function revealActiveMode() {
    var bar = document.querySelector('.mode-toolbar');
    var active = bar && bar.querySelector('.mode-button.active');
    if (!active || bar.scrollWidth <= bar.clientWidth) return;
    var barBox = bar.getBoundingClientRect();
    var box = active.getBoundingClientRect();
    if (box.right > barBox.right - 16) bar.scrollLeft += box.right - barBox.right + 16;
    else if (box.left < barBox.left + 16) bar.scrollLeft -= barBox.left + 16 - box.left;
  }

  function modeFromHash() {
    var hash = String(window.location.hash || '').replace(/^#/, '').toLowerCase();
    if (hash === 'my-ipos') { // link from an IPO reminder notification
      state.filter = 'MINE';
      return 'IPO';
    }
    var found = null;
    Object.keys(MODE_HASHES).forEach(function (mode) { if (MODE_HASHES[mode] === hash) found = mode; });
    return found;
  }

  function setMode(mode, options) {
    if (!MODE_HASHES[mode]) mode = 'INTRADAY';
    if (mode === 'OPTIONS' && state.profile && !state.profile.isAdmin) mode = 'INTRADAY'; // owner only
    state.mode = mode;
    Array.prototype.forEach.call(document.querySelectorAll('.mode-button'), function (item) {
      var active = item.getAttribute('data-mode') === mode;
      item.classList.toggle('active', active);
      item.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    revealActiveMode();
    loadingState.hidden = !state.loading || hasOwnScreen();
    if (!(options && options.keepHash) && window.history && window.history.replaceState) {
      window.history.replaceState(null, '', '#' + MODE_HASHES[mode]);
    }
    renderFilters();
    renderSignals();
    if (mode === 'INTRADAY' || mode === 'SWING' || mode === 'OPTIONS') loadSignalRecord(false);
    if (mode === 'OPTIONS') {
      startOptionTimer();
      if (isSignedIn() && (!state.optionCall || Date.now() - state.optionAt > 55000)) loadOptionCall(false);
    } else {
      stopOptionTimer();
    }

    if (mode === 'TRADES') {
      startTradesTimer();
      if (isSignedIn()) loadTrades({ silent: !!state.trades });
    } else {
      stopTradesTimer();
    }
    if (mode === 'STOCKS' && isSignedIn() && !state.stocks) loadStocks();
    if (mode === 'IPO') {
      startIpoTimer();
      if (!state.ipoBoard || isIpoBoardStale()) loadIpoBoard(false);
      if (isSignedIn()) loadMyIpos({ silent: true });
    } else {
      stopIpoTimer();
    }
  }

  // =====================================================================
  // Accounts (Firebase Authentication) and the private API
  // =====================================================================

  var PUSH_STORAGE = 'nextrade.pushToken';

  function storageGet(key) { try { return window.localStorage.getItem(key) || ''; } catch (e) { return ''; } }
  function storageSet(key, value) {
    try {
      if (value) window.localStorage.setItem(key, value);
      else window.localStorage.removeItem(key);
    } catch (e) { /* storage blocked: the app still works for this visit */ }
  }

  var auth = null;
  var authScreen = document.getElementById('authScreen');
  var authForm = document.getElementById('authForm');
  var authError = document.getElementById('authError');
  var authInfo = document.getElementById('authInfo');
  var authMode = 'signin';

  function currentUser() { return auth ? auth.currentUser : null; }
  function isSignedIn() { return !!currentUser(); }

  /* Every request carries the user's Firebase ID token; Apps Script checks it with Google. */
  async function apiCall(action, payload, retried) {
    var user = currentUser();
    if (!user) throw apiError('Please sign in first.', 'AUTH');
    var idToken = await user.getIdToken(!!retried);
    var response;
    try {
      response = await fetch(config.appUrl, {
        method: 'POST',
        // text/plain keeps this a "simple" request; Apps Script cannot answer CORS preflights.
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(Object.assign({}, payload || {}, { action: action, idToken: idToken })),
        redirect: 'follow',
        cache: 'no-store',
        signal: window.AbortSignal && AbortSignal.timeout ? AbortSignal.timeout(120000) : undefined
      });
    } catch (networkError) {
      throw apiError(networkError.name === 'TimeoutError' ? 'The server took too long. Please try again.'
        : 'Could not reach the server. Check your internet connection and try again.', 'NETWORK');
    }
    var text = await response.text();
    var data;
    try {
      data = JSON.parse(text);
    } catch (parseError) {
      throw apiError('The server did not answer properly (HTTP ' + response.status + '). Please try again in a minute.', 'BAD_RESPONSE');
    }
    if (!data || !data.ok) {
      var code = data && data.code;
      if (code === 'AUTH' && !retried) return apiCall(action, payload, true); // refresh the token once
      if (code === 'AUTH') signOut('Your sign-in has expired. Please sign in again.');
      throw apiError((data && data.error) || 'The request failed.', code);
    }
    return data;
  }

  function apiError(message, code) {
    var error = new Error(message);
    error.code = code || '';
    return error;
  }

  function resetUserState() {
    stopTradesTimer();
    stopIpoTimer();
    stopOptionTimer();
    state.optionCall = null;
    state.optionAt = 0;
    state.optionError = '';
    document.getElementById('optionsModeButton').hidden = true;
    if (state.refreshTimer) window.clearTimeout(state.refreshTimer);
    state.data = null;
    state.record = null;
    state.recordAt = 0;
    state.trades = null;
    state.stocks = null;
    state.myIpos = null;
    state.profile = null;
    state.tradesError = '';
    state.stocksError = '';
    state.myIposError = '';
    state.stocksChanged = false;
    updateTradesCount();
    signalGrid.innerHTML = '';
  }

  function renderPrivateMode() {
    if (!isSignedIn()) { signalGrid.innerHTML = ''; return; }
    if (state.mode === 'TRADES') renderTrades();
    else renderStocks();
  }

  // Sign-in screen ----------------------------------------------------------

  function initAuth() {
    if (!window.firebase || !window.firebase.auth) {
      document.body.className = 'signed-out';
      showAuthError('Sign-in could not load. Check your internet connection and reload the page.');
      return;
    }
    if (!window.firebase.apps.length) window.firebase.initializeApp(Object.assign({}, config.firebase));
    auth = window.firebase.auth();
    auth.useDeviceLanguage();
    auth.getRedirectResult().catch(function (error) { showAuthError(authMessage(error)); });
    auth.onAuthStateChanged(function (user) {
      if (user) onSignedIn(user);
      else onSignedOut();
    });
  }

  function onSignedIn(user) {
    var firstTime = !document.body.classList.contains('signed-in');
    document.body.className = 'signed-in';
    renderAccountButton(user);
    hideAuthMessages();
    if (!firstTime) return;
    var initialMode = modeFromHash();
    if (initialMode) setMode(initialMode, { keepHash: true });
    else { renderFilters(); renderSignals(); }
    load(false);
    loadSignalRecord(false);
    if (initialMode !== 'TRADES') loadTrades({ silent: true });
    if (initialMode !== 'IPO') window.setTimeout(function () { loadIpoBoard(false); }, 4000);
    resumePush();
  }

  function onSignedOut() {
    resetUserState();
    document.body.className = 'signed-out';
    setAuthMode(authMode === 'reset' ? 'reset' : 'signin');
  }

  async function signOut(message) {
    if (storageGet(PUSH_STORAGE)) {
      // A shared phone must not keep getting the previous user's alerts.
      try { await disablePush({ quiet: true }); } catch (e) { /* best effort */ }
    }
    try { await auth.signOut(); } catch (e) { /* already signed out */ }
    if (message) showAuthError(message);
  }

  function setAuthMode(mode) {
    authMode = mode;
    var f = authForm.elements;
    document.getElementById('authTitle').textContent = mode === 'signup' ? 'Create your account'
      : mode === 'reset' ? 'Reset your password' : 'Sign in to ' + config.brandName;
    document.getElementById('authSubmit').textContent = mode === 'signup' ? 'Create account'
      : mode === 'reset' ? 'Send reset link' : 'Sign in';
    document.getElementById('authPasswordField').hidden = mode === 'reset';
    f.password.required = mode !== 'reset';
    f.password.autocomplete = mode === 'signup' ? 'new-password' : 'current-password';
    document.getElementById('authSwitch').innerHTML = mode === 'signup'
      ? 'Already have an account? <button type="button" class="link-button" data-auth-mode="signin">Sign in</button>'
      : mode === 'reset'
        ? '<button type="button" class="link-button" data-auth-mode="signin">Back to sign in</button>'
        : 'New to ' + escapeHtml(config.brandName) + '? <button type="button" class="link-button" data-auth-mode="signup">Create an account</button>';
    document.getElementById('authForgot').hidden = mode !== 'signin';
    hideAuthMessages();
  }

  function showAuthError(message) {
    authInfo.hidden = true;
    authError.textContent = message;
    authError.hidden = false;
  }

  function showAuthInfo(message) {
    authError.hidden = true;
    authInfo.textContent = message;
    authInfo.hidden = false;
  }

  function hideAuthMessages() {
    authError.hidden = true;
    authInfo.hidden = true;
  }

  function authMessage(error) {
    var code = (error && error.code) || '';
    var messages = {
      'auth/invalid-credential': 'Wrong email or password.',
      'auth/invalid-login-credentials': 'Wrong email or password.',
      'auth/wrong-password': 'Wrong email or password.',
      'auth/user-not-found': 'No account with this email. Create one below.',
      'auth/email-already-in-use': 'An account with this email already exists. Sign in instead, or use Continue with Google if you signed up that way.',
      'auth/weak-password': 'Use a password of at least 6 characters.',
      'auth/invalid-email': 'That email address does not look right.',
      'auth/missing-password': 'Enter your password.',
      'auth/too-many-requests': 'Too many attempts. Wait a few minutes, or reset your password.',
      'auth/network-request-failed': 'No connection. Check your internet and try again.',
      'auth/configuration-not-found': 'Sign-in is not switched on yet. The app owner needs to open Firebase > Authentication and click Get started.',
      'auth/operation-not-allowed': 'This sign-in method is not switched on yet. The app owner needs to enable it in the Firebase console.',
      'auth/unauthorized-domain': 'Sign-in is not allowed from this web address yet. The app owner needs to add it in Firebase (Authentication > Settings > Authorized domains).',
      'auth/account-exists-with-different-credential': 'This email already has an account with a different sign-in method. Use that method.',
      'auth/user-disabled': 'This account has been disabled.',
      'auth/requires-recent-login': 'For your security, sign in again, then retry.'
    };
    return messages[code] || (error && error.message) || 'Sign-in failed. Please try again.';
  }

  async function signInWithGoogle() {
    hideAuthMessages();
    var provider = new window.firebase.auth.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    try {
      await auth.signInWithPopup(provider);
    } catch (error) {
      if (error.code === 'auth/popup-closed-by-user' || error.code === 'auth/cancelled-popup-request') return;
      if (error.code === 'auth/popup-blocked' || error.code === 'auth/operation-not-supported-in-this-environment') {
        await auth.signInWithRedirect(provider); // installed apps on some phones block pop-ups
        return;
      }
      showAuthError(authMessage(error));
    }
  }

  authForm.addEventListener('submit', async function (event) {
    event.preventDefault();
    var email = String(authForm.elements.email.value || '').trim();
    var password = String(authForm.elements.password.value || '');
    if (!email) { showAuthError('Enter your email address.'); return; }
    hideAuthMessages();
    setBusy(authForm, true);
    try {
      if (authMode === 'reset') {
        await auth.sendPasswordResetEmail(email);
        setAuthMode('signin');
        showAuthInfo('If an account exists for ' + email + ', a password reset link is on its way. Check your inbox.');
      } else if (authMode === 'signup') {
        var cred = await auth.createUserWithEmailAndPassword(email, password);
        try { await cred.user.sendEmailVerification(); } catch (e) { /* can resend from Account */ }
        toast('Welcome to ' + config.brandName + '! We sent a link to ' + email + ': verify it to get email alerts.');
      } else {
        await auth.signInWithEmailAndPassword(email, password);
      }
    } catch (error) {
      showAuthError(authMessage(error));
    } finally {
      setBusy(authForm, false);
    }
  });

  document.getElementById('googleSignIn').addEventListener('click', signInWithGoogle);
  document.getElementById('authForgot').addEventListener('click', function () { setAuthMode('reset'); });
  authScreen.addEventListener('click', function (event) {
    var link = event.target.closest ? event.target.closest('[data-auth-mode]') : null;
    if (link) setAuthMode(link.getAttribute('data-auth-mode'));
  });

  // Account menu ------------------------------------------------------------

  var accountButton = document.getElementById('accountButton');
  var accountDialog = document.getElementById('accountDialog');

  function renderAccountButton(user) {
    var label = (user.displayName || user.email || '?').trim();
    accountButton.textContent = label.charAt(0).toUpperCase();
    accountButton.setAttribute('aria-label', 'Account: ' + (user.email || label));
    accountButton.title = user.email || label;
  }

  function applyProfile(profile) {
    if (!profile) return;
    var adminChanged = !state.profile || !!state.profile.isAdmin !== !!profile.isAdmin;
    state.profile = profile;
    // NIFTY option calls run on the owner's Upstox token, so only the owner gets the tab.
    document.getElementById('optionsModeButton').hidden = !profile.isAdmin;
    if (!profile.isAdmin && state.mode === 'OPTIONS') setMode('INTRADAY');
    // The stock panel shows the admin-only scan-limit setting.
    if (adminChanged && state.mode === 'STOCKS' && state.stocks) renderSignals();
  }

  function openAccountDialog() {
    var user = currentUser();
    if (!user) return;
    var p = state.profile || {};
    var verified = user.emailVerified || p.emailVerified;
    document.getElementById('accountEmail').textContent = user.email || '';
    document.getElementById('accountName').textContent = user.displayName || p.name || (user.email || '').split('@')[0];
    document.getElementById('accountAvatar').textContent = accountButton.textContent;
    document.getElementById('accountVerified').innerHTML = verified
      ? '<span class="chip chip--ok">Email verified</span>'
      : '<span class="chip chip--warn">Email not verified</span> <button type="button" class="link-button" data-account="resend">Send verification link</button>';
    document.getElementById('accountAdmin').hidden = !p.isAdmin;
    var feedBox = document.getElementById('accountFeed');
    if (state.data) {
      var feed = feedInfo(state.data);
      feedBox.innerHTML = '<span class="account-feed-label">Market data</span>' +
        '<strong><span class="feed-dot' + (feed.live ? ' feed-dot--live' : '') + '" aria-hidden="true"></span>' + escapeHtml(feed.name) + '</strong>' +
        '<small>' + escapeHtml(feed.problem || feed.detail) + '</small>';
      feedBox.classList.toggle('account-feed--warn', !!feed.problem);
    } else {
      feedBox.innerHTML = '<span class="account-feed-label">Market data</span><small>Shown after the first scan loads.</small>';
      feedBox.classList.remove('account-feed--warn');
    }
    var toggle = document.getElementById('accountEmailAlerts');
    toggle.checked = p.emailAlerts !== false;
    toggle.disabled = !verified;
    document.getElementById('accountEmailAlertsHint').textContent = verified
      ? 'Target and stop-loss alerts also by email to ' + user.email + '.'
      : 'Verify your email first to get alerts by email.';
    fillPlanFields();
    openModal(accountDialog);
  }

  var PLAN_KEYS = ['capital', 'riskPct', 'maxAllocPct', 'broker', 'leverage', 'dailyLossPct', 'weeklyLossPct', 'monthlyLossPct'];

  function planField(name) { return document.querySelector('#planFields [name="' + name + '"]'); }

  function planSummaryText(plan) {
    return formatPrice(plan.capital).replace('.00', '') + ' · ' + plan.riskPct + '% risk per trade · ' + TC.BROKERS[plan.broker].name +
      ' charges' + ((state.profile && state.profile.plan && state.profile.plan.saved) ? '' : ' (default: set yours)');
  }

  function fillPlanFields() {
    var plan = userPlan();
    PLAN_KEYS.forEach(function (k) { planField(k).value = String(plan[k]); });
    document.getElementById('planSummary').textContent = planSummaryText(plan);
    hideError(document.getElementById('planError'));
  }

  async function savePlan(button) {
    var input = {};
    PLAN_KEYS.forEach(function (k) { input[k] = k === 'broker' ? planField(k).value : toNumber(planField(k).value); });
    var errorEl = document.getElementById('planError');
    hideError(errorEl);
    await withBusy(button, async function () {
      try {
        var res = await apiCall('updateProfile', { plan: input });
        applyProfile(res.profile);
        fillPlanFields();
        toast('Trading plan saved. Trade checks now size for ' + formatPrice(res.profile.plan.capital).replace('.00', '') + '.');
        if (!hasOwnScreen() && state.data) renderSignals();
        if (state.mode === 'TRADES' && state.trades) renderSignals();
      } catch (error) { showError(errorEl, error.message); }
    });
  }

  accountButton.addEventListener('click', openAccountDialog);

  accountDialog.addEventListener('click', async function (event) {
    var button = event.target.closest ? event.target.closest('[data-account]') : null;
    if (!button) return;
    var what = button.getAttribute('data-account');
    if (what === 'save-plan') {
      savePlan(button);
    } else if (what === 'signout') {
      closeModal(accountDialog);
      await signOut();
      toast('Signed out.');
    } else if (what === 'resend') {
      try {
        await currentUser().sendEmailVerification();
        toast('Verification link sent to ' + currentUser().email + '. After verifying, sign out and in again.');
      } catch (error) { toast(authMessage(error), 'error'); }
    } else if (what === 'delete') {
      closeModal(accountDialog);
      var ok = await confirmAction('Delete your ' + config.brandName + ' account?',
        'This permanently deletes your stock list, trades, IPO applications and alert devices, then your sign-in.', 'Delete account');
      if (!ok) return;
      try {
        await apiCall('deleteAccount');
        var user = currentUser();
        try {
          await user.delete();
        } catch (error) {
          // The data is gone either way; Firebase may ask for a recent sign-in to remove the login itself.
          await auth.signOut();
        }
        toast('Your account and data have been deleted.');
      } catch (error) { toast(error.message, 'error'); }
    }
  });

  document.getElementById('accountEmailAlerts').addEventListener('change', async function (event) {
    var input = event.target;
    try {
      var res = await apiCall('updateProfile', { emailAlerts: input.checked });
      applyProfile(res.profile);
      toast(input.checked ? 'Email alerts on.' : 'Email alerts off.');
      if (state.trades && state.trades.alerts) {
        state.trades.alerts.email.enabled = input.checked;
        if (state.mode === 'TRADES') renderSignals();
      }
    } catch (error) {
      input.checked = !input.checked;
      toast(error.message, 'error');
    }
  });

  function loadingPanel(text) {
    return '<div class="loading-state loading-state--inline" role="status"><span class="loader-mark" aria-hidden="true"></span><span>' +
      escapeHtml(text) + '</span></div>';
  }

  function errorPanel(message, retryAction) {
    return '<section class="panel panel--wide notice-panel" role="alert"><strong>Could not load.</strong><span>' +
      escapeHtml(message) + '</span><button class="button-link button-link--small" type="button" data-action="' +
      retryAction + '">Try again</button></section>';
  }

  // ---------------------------------------------------------------------
  // My trades
  // ---------------------------------------------------------------------

  async function loadTrades(options) {
    options = options || {};
    if (!isSignedIn() || state.tradesLoading) return;
    state.tradesLoading = true;
    if (state.mode === 'TRADES' && !state.trades) renderSignals();
    try {
      state.trades = await apiCall('listTrades', { refreshPrices: !!options.refreshPrices });
      state.tradesError = '';
      if (options.refreshPrices) {
        var check = state.trades.check || {};
        toast(check.alerts ? 'Prices refreshed. ' + check.alerts + ' alert' + (check.alerts === 1 ? '' : 's') + ' sent.' : 'Prices refreshed.');
      }
    } catch (error) {
      state.tradesError = error.message;
      if (!options.silent) toast(error.message, 'error');
    } finally {
      state.tradesLoading = false;
      updateTradesCount();
      // Signal cards show "In my trades" chips, so they re-render too.
      if (state.mode === 'TRADES' || !isPrivateMode()) renderSignals();
    }
  }

  function startTradesTimer() {
    stopTradesTimer();
    state.tradesTimer = window.setInterval(function () {
      if (document.visibilityState === 'visible' && state.mode === 'TRADES') loadTrades({ silent: true });
    }, 60000);
  }

  function stopTradesTimer() {
    if (state.tradesTimer) window.clearInterval(state.tradesTimer);
    state.tradesTimer = null;
  }

  function updateTradesCount() {
    var badge = document.getElementById('tradesCount');
    var open = state.trades && state.trades.summary ? Number(state.trades.summary.open || 0) : 0;
    badge.hidden = !open;
    badge.textContent = open ? String(open) : '';
    revealActiveMode(); // the badge changes the tab widths
  }

  function findTrade(id) {
    return state.trades ? (state.trades.trades || []).filter(function (t) { return t.id === id; })[0] : null;
  }

  function hasOpenTrade(symbol) {
    return !!(state.trades && (state.trades.trades || []).some(function (t) {
      return t.status === 'OPEN' && t.symbol === symbol;
    }));
  }

  function renderTrades() {
    var data = state.trades;
    if (!data) {
      signalGrid.innerHTML = state.tradesError && !state.tradesLoading
        ? errorPanel(state.tradesError, 'retry-trades')
        : loadingPanel('Loading your trades');
      return;
    }
    var trades = (data.trades || []).filter(function (t) {
      if (state.filter === 'OPEN') return t.status === 'OPEN';
      if (state.filter === 'CLOSED') return t.status !== 'OPEN';
      return true;
    });
    var empty = state.filter === 'CLOSED'
      ? 'No closed trades yet.'
      : 'No open trades. Tap "I bought this" on a signal card, or use Add trade.';
    signalGrid.innerHTML = renderPushBanner(data) + renderTradesSummary(data) + renderAlertsPanel(data) +
      (trades.length
        ? trades.map(function (t) { return renderTradeCard(t, data.today); }).join('')
        : '<div class="empty-state empty-state--wide">' + escapeHtml(empty) + '</div>');
  }

  function renderTradesSummary(data) {
    var s = data.summary || {};
    var monitor = data.monitor || {};
    var market = data.marketStatus || {};
    var note = [
      'Prices checked every ' + (monitor.everyMinutes || 1) + ' min in market hours',
      monitor.lastCheck ? 'last check ' + monitor.lastCheck : '',
      market.label ? 'Market: ' + market.label : ''
    ].filter(Boolean).join(' | ');
    return '<section class="panel panel--wide trades-summary"><dl class="summary-stats">' +
      statBlock('Open trades', s.open == null ? '-' : s.open, '') +
      statBlock('Unrealised P&L', formatSignedPrice(s.unrealisedPnl), changeTone(s.unrealisedPnl)) +
      statBlock('Booked today', formatSignedPrice(s.realisedToday), changeTone(s.realisedToday)) +
      statBlock('Booked total', formatSignedPrice(s.realisedPnl), changeTone(s.realisedPnl)) +
      renderBreakerStat(data) +
      '</dl>' + renderBreakerNote(data) + '<div class="panel-actions">' +
      '<button class="button-link" type="button" data-action="refresh-trades"' + (state.tradesLoading ? ' disabled' : '') +
      '><i data-lucide="refresh-cw" aria-hidden="true"></i>Refresh prices</button>' +
      '<button class="button-primary" type="button" data-action="new-trade"><i data-lucide="plus" aria-hidden="true"></i>Add trade</button></div>' +
      (monitor.installed
        ? '<p class="panel-note">' + escapeHtml(note) + '</p>'
        : '<p class="panel-note panel-note--warn">The price monitor is starting up. Alerts begin within 15 minutes.</p>') +
      '</section>';
  }

  /* Account circuit breaker (trading-discipline skill): daily / weekly / monthly loss limits and losing streaks. */
  function tradeBreaker(data) {
    try { return TC.breaker((data && data.trades) || [], userPlan()); } catch (e) { return null; }
  }

  function renderBreakerStat(data) {
    var b = tradeBreaker(data);
    if (!b) return '';
    var text = b.status === 'RED' ? 'Paused' : b.status === 'AMBER' ? 'Caution' : 'OK';
    return statBlock('Next trade risk', b.status === 'RED' ? text : formatPrice(Math.round(b.allowedRisk)), b.status === 'RED' ? 'negative' : '');
  }

  function renderBreakerNote(data) {
    var b = tradeBreaker(data);
    if (!b || !b.reasons.length) return '';
    return '<ul class="warnings breaker-note breaker-note--' + b.status.toLowerCase() + '">' +
      b.reasons.slice(0, 3).map(function (r) { return '<li>' + escapeHtml(r) + '</li>'; }).join('') + '</ul>';
  }

  /* Shown until this phone has notifications on, when it is able to. */
  function renderPushBanner(data) {
    var push = pushState((data.alerts || {}).push || {});
    if (push.on || push.action.indexOf('enable-push') === -1) return '';
    return '<section class="panel panel--wide push-banner"><i data-lucide="bell-ring" aria-hidden="true"></i>' +
      '<div><strong>Get trade alerts as phone notifications</strong>' +
      '<span>Like any installed app: a notification on this device when a trade reaches its target or stop loss, even when the app is closed.</span></div>' +
      '<button class="button-primary" type="button" data-action="enable-push">Turn on notifications</button></section>';
  }

  function statBlock(label, value, tone) {
    return '<div><dt>' + escapeHtml(label) + '</dt><dd class="' + tone + '">' + escapeHtml(value) + '</dd></div>';
  }

  function renderAlertsPanel(data) {
    var alerts = data.alerts || {};
    var push = pushState(alerts.push || {});
    var mail = alerts.email || {};
    var emailOn = !!(mail.enabled && mail.verified);
    var emailText = !mail.verified ? 'Verify your email to get alerts by email.'
      : mail.enabled ? 'On · to ' + (mail.to || 'your email') : 'Off. Turn it on in Account.';
    var emailAction = !mail.verified
      ? '<button class="button-link button-link--small" type="button" data-action="resend-verification">Send verification link</button>' : '';
    // Telegram is the app owner's own channel; other accounts do not get it.
    var telegramItem = alerts.telegram
      ? channelItem('send', 'Telegram', alerts.telegram.configured ? 'Connected' : 'Off. Set up from the Google Sheet menu (admin only).', !!alerts.telegram.configured, '')
      : '';
    return '<section class="panel panel--wide alerts-panel"><div class="alerts-head"><h3>Phone alerts</h3>' +
      '<p>Target and stop-loss alerts go to every channel that is on.</p></div><ul class="channel-list">' +
      channelItem('smartphone', 'Push to this device', push.label, push.on, push.action) +
      channelItem('mail', 'Email', emailText, emailOn, emailAction) +
      telegramItem +
      '</ul><div class="panel-actions">' +
      '<button class="button-link" type="button" data-action="test-alert"><i data-lucide="bell-ring" aria-hidden="true"></i>Send test alert</button>' +
      '</div></section>';
  }

  function channelItem(icon, title, status, on, actionHtml) {
    return '<li class="channel' + (on ? ' channel--on' : '') + '"><i data-lucide="' + icon + '" aria-hidden="true"></i>' +
      '<div><strong>' + escapeHtml(title) + '</strong><span>' + escapeHtml(status) + '</span></div>' + (actionHtml || '') + '</li>';
  }

  function renderTradeCard(t, today) {
    var open = t.status === 'OPEN';
    var isShort = t.side === 'SELL';
    var tone = !open ? 'closed' : t.stopHitAt || t.exitSignalAt ? 'sell' : t.targetHitAt ? 'buy' : 'wait';
    var status = !open ? 'Closed' + (t.closedAt ? ' ' + t.closedAt : '')
      : t.stopHitAt ? 'Stop loss hit ' + t.stopHitAt
      : t.exitSignalAt ? 'Swing rule says sell (' + t.exitSignalAt + ')'
      : t.targetHitAt ? 'Target hit ' + t.targetHitAt
      : 'Watching';
    var stale = open && t.type === 'INTRADAY' && t.addedDate && today && t.addedDate !== today;
    var actions = (open
      ? actionButton('edit-trade', t.id, 'pencil', 'Edit') + actionButton('close-trade', t.id, 'check', 'Close')
      : '') + actionButton('delete-trade', t.id, 'trash-2', 'Delete', 'danger');
    return '<article class="signal-card trade-card trade-card--' + tone + '">' +
      '<header class="signal-card__head"><div><span class="signal-label signal-label--' + (isShort ? 'sell' : 'buy') + '">' +
      escapeHtml((t.type === 'SWING' ? 'Swing' : 'Intraday') + ' | ' + (isShort ? 'Short' : 'Long')) + '</span>' +
      '<h2>' + escapeHtml(t.name || t.symbol) + '</h2><p>' + escapeHtml(t.symbol) + '</p></div>' +
      '<div class="score"><strong class="' + changeTone(t.pnl) + '">' + escapeHtml(formatSignedPrice(t.pnl)) + '</strong><span>' +
      (t.pnlPct == null ? 'P&amp;L' : escapeHtml(formatSignedPct(t.pnlPct))) + '</span></div></header>' +
      '<div class="price-row"><strong>' + formatPrice(open ? t.ltp : t.exitPrice) + '</strong><span class="trade-status trade-status--' + tone + '">' +
      escapeHtml(status) + '</span></div>' +
      (open ? renderLevelBar(t) : '') +
      '<dl class="trade-levels"><div><dt>' + (isShort ? 'Sold at' : 'Bought at') + '</dt><dd>' + formatPrice(t.entry) + '</dd></div>' +
      '<div><dt>Qty</dt><dd>' + escapeHtml(t.qty == null ? '-' : t.qty) + '</dd></div>' +
      '<div><dt>Target</dt><dd>' + formatPrice(t.target) + '</dd></div><div><dt>Stop loss</dt><dd>' + formatPrice(t.stopLoss) + '</dd></div></dl>' +
      '<div class="signal-meta"><span>Added ' + escapeHtml(t.addedAt || '-') + '</span>' +
      (open && t.checkedAt ? '<span>Price at ' + escapeHtml(t.checkedAt) + '</span>' : '') + '</div>' +
      (open ? renderTrailHint(t) : renderNetPnl(t)) +
      (stale ? '<ul class="warnings"><li>Intraday trade from an earlier day. Close it with your actual exit price.</li></ul>' : '') +
      (t.notes ? '<p class="reasons">' + escapeHtml(t.notes) + '</p>' : '') +
      '<div class="card-actions">' + actions + '</div></article>';
  }

  /* Trailing-stop ladder (trailing-stops skill): breakeven at 1R, 1.5 x ATR trail at 2R. */
  function renderTrailHint(t) {
    var tr = t.trail;
    if (!tr || tr.stage < 1 || !tr.tighter) return '';
    return '<div class="trail-hint"><i data-lucide="trending-up" aria-hidden="true"></i><span><strong>Up ' + formatNumber(tr.rGained, 1) +
      'R.</strong> Trail the stop to ' + formatPrice(tr.stop) + (tr.stage >= 2 ? ' (1.5 x ATR under the best price).' : ' (breakeven).') +
      '</span><button class="button-link button-link--small" type="button" data-action="trail-stop" data-id="' + escapeHtml(t.id) +
      '" data-stop="' + escapeHtml(tr.stop) + '">Move stop</button></div>';
  }

  function renderNetPnl(t) {
    if (t.pnl == null || !(t.exitPrice > 0)) return '';
    var row = TC.journal([t], userPlan().broker)[0];
    if (row.pnl == null) return '';
    return '<p class="net-pnl">After charges: <strong class="' + changeTone(row.pnl) + '">' + escapeHtml(formatSignedPrice(Math.round(row.pnl * 100) / 100)) +
      '</strong></p>';
  }

  async function trailStop(button) {
    var id = button.getAttribute('data-id');
    var stop = Number(button.getAttribute('data-stop'));
    var t = findTrade(id);
    await withBusy(button, async function () {
      try {
        await apiCall('updateTrade', { id: id, stopLoss: stop });
        toast((t ? t.symbol + ': ' : '') + 'stop loss moved to ' + formatPrice(stop) + '. Change it at your broker too.');
        loadTrades({ silent: true });
      } catch (error) { toast(error.message, 'error'); }
    });
  }

  function actionButton(action, id, icon, label, variant) {
    return '<button class="button-link button-link--small' + (variant ? ' button-link--' + variant : '') + '" type="button" data-action="' +
      action + '" data-id="' + escapeHtml(id) + '"><i data-lucide="' + icon + '" aria-hidden="true"></i>' + escapeHtml(label) + '</button>';
  }

  /* Progress from the stop (left) to the target (right), for longs and shorts. */
  function renderLevelBar(t) {
    if (t.entry == null || t.target == null) return '';
    var span = Math.abs(t.target - t.entry);
    var adverse = t.stopLoss != null ? t.stopLoss : (t.side === 'SELL' ? t.entry + span : t.entry - span);
    var entryPos = levelPosition(t.entry, adverse, t.target);
    var ltpPos = levelPosition(t.ltp, adverse, t.target);
    if (entryPos == null) return '';
    var pct = function (value) { return (value * 100).toFixed(1) + '%'; };
    return '<div class="level-bar" aria-hidden="true"><div class="level-track">' +
      (ltpPos != null ? '<span class="level-fill" style="width:' + pct(ltpPos) + '"></span>' : '') +
      '<i class="level-mark level-mark--entry" style="left:' + pct(entryPos) + '"></i>' +
      (ltpPos != null ? '<i class="level-mark level-mark--ltp" style="left:' + pct(ltpPos) + '"></i>' : '') +
      '</div><div class="level-labels"><span>' + (t.stopLoss != null ? 'Stop ' + formatPrice(t.stopLoss) : 'No stop loss') +
      '</span><span>Target ' + formatPrice(t.target) + '</span></div></div>';
  }

  function levelPosition(price, from, to) {
    if (price == null || price === '' || from === to) return null;
    return Math.max(0, Math.min(1, (Number(price) - from) / (to - from)));
  }

  function renderMarkTradeAction(signal, type) {
    if (!signal || !signal.symbol) return '';
    var text = String(signal.signal || '');
    var label = type === 'SWING' || text.indexOf('BUY') !== -1 ? 'I bought this'
      : text.indexOf('SELL') !== -1 ? 'I shorted this' : 'Mark trade';
    return '<div class="card-actions">' +
      (hasOpenTrade(signal.symbol) ? '<span class="held-chip"><i data-lucide="briefcase" aria-hidden="true"></i>In my trades</span>' : '') +
      (signal.stopLoss > 0 ? '<button class="button-link button-link--small" type="button" data-action="check-trade" data-type="' + type +
        '" data-symbol="' + escapeHtml(signal.symbol) + '"><i data-lucide="shield-check" aria-hidden="true"></i>Check trade</button>' : '') +
      '<button class="button-link button-link--small" type="button" data-action="mark-trade" data-type="' + type +
      '" data-symbol="' + escapeHtml(signal.symbol) + '"><i data-lucide="plus" aria-hidden="true"></i>' + label + '</button></div>';
  }

  function findSignal(symbol, type) {
    var list = state.data ? (type === 'SWING' ? state.data.swingResults : state.data.results) : [];
    return (list || []).filter(function (item) { return item.symbol === symbol; })[0] || { symbol: symbol };
  }

  function markTradeFromSignal(symbol, type) {
    if (!isSignedIn()) {
      toast('Connect this device first, then mark the trade.', 'warn');
      setMode('TRADES');
      return;
    }
    var signal = findSignal(symbol, type);
    var plan = signalPlan(signal, type);
    var text = String(signal.signal || '');
    var side = type === 'SWING' ? 'BUY'
      : text.indexOf('SELL') !== -1 ? 'SELL'
      : text.indexOf('BUY') !== -1 ? 'BUY'
      : signal.direction === 'SHORT' ? 'SELL' : 'BUY';
    var swing = type === 'SWING';
    openTradeDialog({
      symbol: symbol,
      name: signal.name,
      type: type,
      side: side,
      entry: signal.ltp != null ? signal.ltp : signal.entry,
      qty: plan && plan.size.qty > 0 ? plan.size.qty : '',
      target: swing ? '' : signal.target,
      stopLoss: signal.stopLoss,
      atr: signal.indicators && signal.indicators.atr,
      notes: swing ? swingExitNote(signal.exitBelow) : ''
    }, false, swing
      ? 'Pre-filled from the swing call. The rule has no target: it sells on a daily close below the ' + SWING_EXIT_NAME + ', and you get an alert when that happens. Change the numbers to match your order.'
      : 'Pre-filled from the intraday signal. Change the numbers to match your actual order.');
  }

  function swingExitNote(exitBelow) {
    return exitBelow > 0 ? 'Swing rule: sell on a daily close below the ' + SWING_EXIT_NAME + ' (' + formatPrice(exitBelow) + ' today; it rises over time).' : '';
  }

  // Trade dialog -----------------------------------------------------------

  var tradeDialog = document.getElementById('tradeDialog');
  var tradeForm = document.getElementById('tradeForm');
  var tradeFormError = document.getElementById('tradeFormError');
  var closeTradeDialog = document.getElementById('closeDialog');
  var closeForm = document.getElementById('closeForm');
  var closeFormError = document.getElementById('closeFormError');
  var DEFAULT_TRADE_HINT = 'You will get a phone alert when the price reaches your target or stop loss.';

  function openTradeDialog(prefill, editing, hint) {
    prefill = prefill || {};
    var f = tradeForm.elements;
    tradeForm.reset();
    hideError(tradeFormError);
    state.editingTradeId = editing ? prefill.id : null;
    f.symbol.value = prefill.symbol || '';
    f.symbol.readOnly = !!editing;
    f.type.value = prefill.type || 'INTRADAY';
    f.side.value = prefill.side || 'BUY';
    f.entry.value = numberValue(prefill.entry);
    f.qty.value = numberValue(prefill.qty);
    f.target.value = numberValue(prefill.target);
    f.stopLoss.value = numberValue(prefill.stopLoss);
    f.notes.value = prefill.notes || '';
    tradeForm.setAttribute('data-name', prefill.name || '');
    tradeForm.setAttribute('data-atr', prefill.atr > 0 ? String(prefill.atr) : '');
    document.getElementById('tradeDialogTitle').textContent = editing ? 'Edit ' + prefill.symbol
      : prefill.symbol ? 'Mark ' + prefill.symbol : 'Add a trade';
    document.getElementById('tradeFormHint').textContent = hint || DEFAULT_TRADE_HINT;
    document.getElementById('tradeFormSubmit').textContent = editing ? 'Save changes' : 'Save trade';
    openModal(tradeDialog);
    updateTradeFormCheck();
    (prefill.symbol ? f.entry : f.symbol).focus();
  }

  /* Live charges, reward:risk after costs and breakeven while the trade form is filled in. */
  function updateTradeFormCheck() {
    var box = document.getElementById('tradeFormCheck');
    tradeForm.elements.target.placeholder = tradeForm.elements.type.value === 'SWING' ? 'Optional for swing' : '';
    var p = readTradeForm();
    var plan = userPlan();
    var hasTarget = p.target > 0;
    if (!(p.entry > 0) || !(p.qty > 0) || (!hasTarget && p.type !== 'SWING') || tradeProblem(p)) { box.hidden = true; return; }
    var segment = TC.segmentOf(p.type);
    var parts = [];
    var be = TC.breakevenExit(p.side, segment, p.entry, p.qty, plan.broker);
    var atTarget = TC.tradeCharges(p.side, segment, p.entry, hasTarget ? p.target : p.entry, p.qty, plan.broker);
    parts.push('Charges about ' + formatPrice(atTarget.totalCharges) + ' (' + atTarget.broker + ')');
    if (be) parts.push('breakeven ' + formatPrice(be));
    if (p.stopLoss !== '' && p.stopLoss > 0 && !state.editingTradeId) {
      if (hasTarget) {
        var rr = TC.rrAfterCosts({ plan: plan, entry: p.entry, stop: p.stopLoss, target: p.target, qty: p.qty, side: p.side, type: p.type });
        if (rr) {
          parts.push('risk ' + formatPrice(rr.riskAmount) + ' (' + formatNumber(rr.riskAmount / plan.capital * 100, 2) + '% of capital)');
          parts.push('R:R after costs 1:' + formatNumber(rr.rNet, 2));
        }
      } else {
        var risk = Math.abs(p.entry - p.stopLoss) * p.qty + TC.tradeCharges(p.side, segment, p.entry, p.stopLoss, p.qty, plan.broker).totalCharges;
        parts.push('risk ' + formatPrice(risk) + ' (' + formatNumber(risk / plan.capital * 100, 2) + '% of capital)');
      }
    }
    box.textContent = parts.join(' · ');
    box.hidden = false;
  }

  function readTradeForm() {
    var f = tradeForm.elements;
    return {
      symbol: cleanSymbol(f.symbol.value),
      name: tradeForm.getAttribute('data-name') || '',
      type: f.type.value,
      side: f.side.value,
      entry: toNumber(f.entry.value),
      qty: toNumber(f.qty.value),
      target: toNumber(f.target.value),
      stopLoss: String(f.stopLoss.value).trim() === '' ? '' : toNumber(f.stopLoss.value),
      notes: String(f.notes.value || '').trim(),
      atr: toNumber(tradeForm.getAttribute('data-atr') || '') || ''
    };
  }

  /* Mirrors the Apps Script checks so mistakes show instantly. */
  function tradeProblem(p) {
    if (!/^[A-Z0-9&-]{1,20}$/.test(p.symbol)) return 'Enter the exact NSE symbol, for example TATASTEEL.';
    if (!(p.entry > 0)) return 'Enter your entry price.';
    if (!(p.qty > 0) || Math.round(p.qty) !== p.qty) return 'Quantity must be a whole number of shares.';
    var hasTarget = p.target > 0;
    if (!hasTarget && p.type !== 'SWING') return 'Enter a target price for the alert.';
    if (p.stopLoss !== '' && !(p.stopLoss > 0)) return 'Stop loss must be a positive price, or leave it blank.';
    // A trailed stop may pass the entry to lock in profit, but stays on the right side of the price and target.
    var editing = state.editingTradeId ? findTrade(state.editingTradeId) : null;
    var ltp = editing && editing.side === p.side && editing.ltp > 0 ? editing.ltp : null;
    if (p.side === 'BUY') {
      if (hasTarget && p.target <= p.entry) return 'For a buy, the target must be above your entry price.';
      if (p.stopLoss !== '' && p.stopLoss >= p.entry) {
        if (!ltp) return 'For a buy, the stop loss must be below your entry price.';
        if (p.stopLoss >= ltp || (hasTarget && p.stopLoss >= p.target)) return 'A trailed stop must stay below the current price (' + formatPrice(ltp) + ') and the target.';
      }
    } else {
      if (hasTarget && p.target >= p.entry) return 'For a short sell, the target must be below your entry price.';
      if (p.stopLoss !== '' && p.stopLoss <= p.entry) {
        if (!ltp) return 'For a short sell, the stop loss must be above your entry price.';
        if (p.stopLoss <= ltp || (hasTarget && p.stopLoss <= p.target)) return 'A trailed stop must stay above the current price (' + formatPrice(ltp) + ') and the target.';
      }
    }
    return '';
  }

  tradeForm.elements.symbol.addEventListener('input', function () {
    tradeForm.setAttribute('data-name', ''); // a different symbol: let Apps Script look up its name
    tradeForm.setAttribute('data-atr', '');
  });
  tradeForm.addEventListener('input', updateTradeFormCheck);
  tradeForm.addEventListener('change', updateTradeFormCheck);

  tradeForm.addEventListener('submit', async function (event) {
    event.preventDefault();
    var payload = readTradeForm();
    var problem = tradeProblem(payload);
    if (problem) { showError(tradeFormError, problem); return; }
    var editingId = state.editingTradeId;
    hideError(tradeFormError);
    setBusy(tradeForm, true);
    try {
      var res = editingId
        ? await apiCall('updateTrade', Object.assign({ id: editingId }, payload))
        : await apiCall('addTrade', payload);
      closeModal(tradeDialog);
      toast(editingId ? 'Trade updated.'
        : payload.target > 0
          ? 'Saved. You will get an alert when ' + payload.symbol + ' reaches ' + formatPrice(payload.target) +
            (payload.stopLoss !== '' ? ' or its stop loss ' + formatPrice(payload.stopLoss) : '') + '.'
          : 'Saved. You will get an alert ' + (payload.stopLoss !== '' ? 'at the stop loss ' + formatPrice(payload.stopLoss) + ' and ' : '') +
            'when ' + payload.symbol + ' falls under its ' + SWING_EXIT_NAME + ' near the close.');
      if (res.warning) toast(res.warning, 'warn');
      if (!editingId && res.monitorInstalled === false) {
        toast('The price monitor is starting up. Alerts begin within 15 minutes.', 'warn');
      }
      loadTrades({ silent: true });
    } catch (error) {
      showError(tradeFormError, error.message);
    } finally {
      setBusy(tradeForm, false);
    }
  });

  // Trade check dialog ------------------------------------------------------
  // The pre-trade gate (trading-discipline skill) with exact charges
  // (trading-costs), sizing (position-sizing), the market regime and the NSE
  // calendar. NexTrade never places orders: the user copies the ticket and
  // places it at their broker.

  var checkDialog = document.getElementById('checkDialog');
  var checkForm = document.getElementById('checkForm');
  var checkBody = document.getElementById('checkBody');

  function checkTradeFromSignal(symbol, type) {
    var signal = findSignal(symbol, type);
    var side = type === 'SWING' ? 'BUY' : signal.direction === 'SHORT' ? 'SELL' : 'BUY';
    var entry = signal.entry || signal.ltp;
    var plan = signalPlan(signal, type);
    openCheckDialog({
      symbol: symbol, name: signal.name || symbol, type: type, side: side,
      entry: entry, stop: signal.stopLoss, target: signal.target,
      qty: plan && plan.size.qty > 0 ? plan.size.qty : '',
      atr: signal.indicators && signal.indicators.atr,
      exitBelow: type === 'SWING' ? signal.exitBelow : null
    });
  }

  function openCheckDialog(c) {
    state.check = c;
    var f = checkForm.elements;
    f.entry.value = numberValue(c.entry);
    f.stop.value = numberValue(c.stop);
    f.target.value = numberValue(c.target);
    f.qty.value = numberValue(c.qty);
    document.getElementById('checkDialogEyebrow').textContent = 'Trade check · ' + (c.type === 'SWING' ? 'Swing (delivery)' : 'Intraday');
    document.getElementById('checkDialogTitle').textContent = (c.side === 'SELL' ? 'Short ' : 'Buy ') + c.symbol;
    renderCheck();
    openModal(checkDialog);
    // Loss limits and the revenge-trade window need the user's trades.
    if (isSignedIn() && !state.trades && !state.tradesLoading) {
      loadTrades({ silent: true }).then(function () { if (checkDialog.open) renderCheck(); });
    }
  }

  function readCheck() {
    var f = checkForm.elements;
    var n = function (v) { return String(v).trim() === '' ? null : toNumber(v); };
    return { entry: n(f.entry.value), stop: n(f.stop.value), target: n(f.target.value), qty: n(f.qty.value) };
  }

  var STATUS_ICON = { PASS: 'circle-check', WARN: 'triangle-alert', BLOCK: 'octagon-x' };

  function renderCheck() {
    var c = state.check;
    if (!c) return;
    var v = readCheck();
    var plan = userPlan();
    if (!(v.entry > 0)) {
      checkBody.innerHTML = '<p class="form-error">Enter the entry price.</p>';
      c.ticket = '';
      return;
    }
    var trades = state.trades ? state.trades.trades : null;
    var g = TC.gate({
      plan: plan, type: c.type, side: c.side, entry: v.entry, stop: v.stop, target: v.target, qty: v.qty,
      exitBelow: c.exitBelow, exitName: SWING_EXIT_NAME, trades: trades, regime: state.data && state.data.regime, calendar: state.data && state.data.calendar
    });
    var size = v.stop > 0 ? TC.sizePosition({ plan: plan, entry: v.entry, stop: v.stop, side: c.side, type: c.type,
      allowedRisk: g.breaker ? g.breaker.allowedRisk : null }) : null;
    var verdict = g.verdict === 'BLOCK' ? { tone: 'block', text: 'Do not take this trade yet' }
      : g.verdict === 'PASS' ? { tone: 'pass', text: 'Every check passes' }
      : { tone: 'warn', text: 'OK with ' + g.warnings.length + ' warning' + (g.warnings.length === 1 ? '' : 's') };
    var segment = TC.segmentOf(c.type);
    var html = '<div class="verdict verdict--' + verdict.tone + '"><strong>' + escapeHtml(verdict.text) + '</strong>' +
      (g.blocks.length ? '<span>' + g.blocks.length + ' blocking check' + (g.blocks.length === 1 ? '' : 's') + ' below</span>' : '') + '</div>';

    if (size && size.ok && v.qty !== size.qty) {
      html += '<div class="size-hint"><span>Your plan sizes this at <strong>' + size.qty + ' shares</strong>' +
        (size.limitedBy === 'allocation' ? ' (single-stock limit)' : size.limitedBy === 'breaker' ? ' (loss-limit room)' : '') + '.</span>' +
        (size.qty > 0 ? '<button class="button-link button-link--small" type="button" data-check="use-size" data-qty="' + size.qty + '">Use ' + size.qty + '</button>' : '') + '</div>';
    }

    var rr = g.rr;
    var stats = [];
    if (v.qty > 0) stats.push(['Position', formatPrice(v.entry * v.qty) + ' · ' + formatNumber(v.entry * v.qty / plan.capital * 100, 0) + '% of capital']);
    if (g.risk != null) stats.push(['Loss at stop', formatPrice(g.risk) + ' · ' + formatNumber(g.riskPct, 2) + '%']);
    if (rr) {
      stats.push(['Profit at target', formatPrice(rr.rewardAmount) + ' after charges']);
      stats.push(['R:R after costs', '1:' + formatNumber(rr.rNet, 2) + ' · ' + rr.filter]);
      stats.push(['Win rate needed', formatNumber(rr.breakevenWinRatePct, 0) + '% to break even']);
      if (rr.breakevenPrice) stats.push(['Breakeven exit', formatPrice(rr.breakevenPrice)]);
    }
    if (stats.length) {
      html += '<dl class="check-stats">' + stats.map(function (s) { return '<div><dt>' + escapeHtml(s[0]) + '</dt><dd>' + escapeHtml(s[1]) + '</dd></div>'; }).join('') + '</dl>';
    }

    html += '<ul class="checklist">' + g.items.map(function (it) {
      return '<li class="check-item check-item--' + it.status.toLowerCase() + '"><i data-lucide="' + STATUS_ICON[it.status] + '" aria-hidden="true"></i>' +
        '<span><strong>' + escapeHtml(it.title) + '</strong> ' + escapeHtml(it.detail) + '</span></li>';
    }).join('') + '</ul>';
    if (!trades) html += '<p class="panel-note">Loss-limit and cool-off checks appear once your trades have loaded.</p>';
    if (size && size.notes && size.notes.length) {
      html += '<ul class="check-notes">' + size.notes.map(function (n) { return '<li>' + escapeHtml(n) + '</li>'; }).join('') + '</ul>';
    }

    if (rr) {
      var ch = rr.chargesAtTarget;
      var rows = [['Brokerage', ch.brokerage], ['STT', ch.stt], ['Exchange charges', ch.exchangeTxn], ['SEBI fee', ch.sebiFee],
        ['Stamp duty', ch.stampDuty], ['GST', ch.gst], ['DP charge', ch.dpCharges]].filter(function (r) { return r[1] >= 0.005 || r[0] === 'STT'; });
      html += '<details class="charges-box"><summary>Charges if it reaches the target: <strong>' + formatPrice(ch.totalCharges) + '</strong> (' +
        escapeHtml(ch.broker) + ', ' + (segment === 'delivery' ? 'delivery' : 'intraday') + ')</summary><dl>' +
        rows.map(function (r) { return '<div><dt>' + r[0] + '</dt><dd>' + formatPrice(r[1]) + '</dd></div>'; }).join('') +
        '</dl><p>Rates as of ' + TC.RATES_AS_OF + '. Check them against your contract note.</p></details>';
    }

    c.ticket = orderTicket(c, v, g);
    if (c.ticket) html += '<pre class="order-ticket" aria-label="Order ticket">' + escapeHtml(c.ticket) + '</pre>';
    html += '<p class="check-foot">Plan: ' + escapeHtml(planSummaryText(plan)) +
      '. <button class="link-button" type="button" data-check="plan">Edit plan</button><br>' +
      'Checks from the india-trading-skills pack (trading costs, position sizing, discipline, market regime, event calendar). ' +
      'NexTrade never places orders. This is a risk check, not advice.</p>';
    checkBody.innerHTML = html;
    refreshIcons();
    var placed = checkForm.querySelector('[data-check="placed"]');
    placed.disabled = !(v.qty > 0) || (!(v.target > 0) && c.type !== 'SWING');
  }

  function orderTicket(c, v, g) {
    if (!(v.qty > 0)) return '';
    var intraday = c.type !== 'SWING';
    var lines = [
      (c.side === 'SELL' ? 'SELL' : 'BUY') + ' ' + v.qty + ' x ' + c.symbol + ' (NSE)',
      'Product: ' + (intraday ? 'MIS (intraday)' : 'CNC (delivery)'),
      'Order: LIMIT at ' + formatPrice(v.entry)
    ];
    if (v.stop > 0) lines.push('Stop loss: ' + formatPrice(v.stop) + (intraday ? ' (stop-loss order)' : ' (GTT or stop-loss order)'));
    if (v.target > 0) lines.push('Target: ' + formatPrice(v.target));
    else if (c.exitBelow > 0) lines.push('Exit: sell on a daily close below ' + formatPrice(c.exitBelow) + ' (' + SWING_EXIT_NAME + '; it rises over time)');
    if (g.risk != null) lines.push('Risk ' + formatPrice(g.risk) + (g.rr ? ' · R:R after costs 1:' + formatNumber(g.rr.rNet, 2) : ''));
    if (intraday) lines.push('Square off before 15:15 IST');
    return lines.join('\n');
  }

  checkForm.addEventListener('input', renderCheck);
  checkForm.addEventListener('submit', function (event) { event.preventDefault(); });

  checkForm.addEventListener('click', async function (event) {
    var button = event.target.closest ? event.target.closest('[data-check]') : null;
    if (!button) return;
    var what = button.getAttribute('data-check');
    var c = state.check;
    if (what === 'use-size') {
      checkForm.elements.qty.value = button.getAttribute('data-qty');
      renderCheck();
    } else if (what === 'copy') {
      if (!c || !c.ticket) { toast('Set the quantity first.', 'warn'); return; }
      try {
        await navigator.clipboard.writeText(c.ticket);
        toast('Order copied. Place it in your broker app.');
      } catch (e) {
        toast('Copy is blocked here: select the order text and copy it.', 'warn');
      }
    } else if (what === 'placed') {
      var v = readCheck();
      closeModal(checkDialog);
      openTradeDialog({
        symbol: c.symbol, name: c.name, type: c.type, side: c.side, entry: v.entry, qty: v.qty,
        target: v.target, stopLoss: v.stop, atr: c.atr, notes: c.exitBelow > 0 && !(v.target > 0) ? swingExitNote(c.exitBelow) : ''
      }, false, 'From your trade check. Change the numbers to match your actual fill.');
    } else if (what === 'plan') {
      closeModal(checkDialog);
      openAccountDialog();
      document.getElementById('planBox').open = true;
    }
  });

  function editTrade(id) {
    var trade = findTrade(id);
    if (trade) openTradeDialog(trade, true);
  }

  function openCloseDialog(id) {
    var trade = findTrade(id);
    if (!trade) return;
    state.closingTradeId = id;
    hideError(closeFormError);
    document.getElementById('closeDialogTitle').textContent = 'Close ' + trade.symbol;
    closeForm.elements.exitPrice.value = numberValue(trade.ltp);
    updateCloseHint();
    openModal(closeTradeDialog);
    closeForm.elements.exitPrice.focus();
  }

  function updateCloseHint() {
    var trade = findTrade(state.closingTradeId);
    var exit = toNumber(closeForm.elements.exitPrice.value);
    var hint = document.getElementById('closeFormHint');
    if (!trade || !(exit > 0)) { hint.textContent = 'Enter the price your broker filled the exit at.'; return; }
    var pnl = (trade.side === 'SELL' ? trade.entry - exit : exit - trade.entry) * (trade.qty || 0);
    hint.textContent = 'P&L at this price: ' + formatSignedPrice(Math.round(pnl * 100) / 100) + ' on ' + trade.qty + ' shares.';
  }

  closeForm.elements.exitPrice.addEventListener('input', updateCloseHint);

  closeForm.addEventListener('submit', async function (event) {
    event.preventDefault();
    var exit = toNumber(closeForm.elements.exitPrice.value);
    if (!(exit > 0)) { showError(closeFormError, 'Enter the price you exited at.'); return; }
    setBusy(closeForm, true);
    try {
      var res = await apiCall('closeTrade', { id: state.closingTradeId, exitPrice: exit });
      closeModal(closeTradeDialog);
      var t = res.trade || {};
      toast('Closed ' + (t.symbol || 'trade') + '. P&L ' + formatSignedPrice(t.pnl) + '.');
      loadTrades({ silent: true });
    } catch (error) {
      showError(closeFormError, error.message);
    } finally {
      setBusy(closeForm, false);
    }
  });

  async function deleteTrade(id) {
    var trade = findTrade(id);
    if (!trade) return;
    var ok = await confirmAction('Delete ' + trade.symbol + ' trade?',
      'This permanently removes the trade and its history. To record an exit instead, use Close.', 'Delete');
    if (!ok) return;
    try {
      await apiCall('deleteTrade', { id: id });
      toast('Trade deleted.');
      loadTrades({ silent: true });
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  // ---------------------------------------------------------------------
  // Stocks
  // ---------------------------------------------------------------------

  async function loadStocks() {
    if (!isSignedIn() || state.stocksLoading) return;
    state.stocksLoading = true;
    if (state.mode === 'STOCKS' && !state.stocks) renderSignals();
    try {
      state.stocks = await apiCall('listStocks');
      state.stocksError = '';
    } catch (error) {
      state.stocksError = error.message;
    } finally {
      state.stocksLoading = false;
      if (state.mode === 'STOCKS') renderSignals();
    }
  }

  function renderStocks() {
    var data = state.stocks;
    if (!data) {
      signalGrid.innerHTML = state.stocksError && !state.stocksLoading
        ? errorPanel(state.stocksError, 'retry-stocks')
        : loadingPanel('Loading your stock list');
      return;
    }
    var rows = (data.stocks || []).map(function (stock, i) {
      return { stock: stock, position: i + 1 };
    }).filter(function (item) {
      if (state.filter === 'ENABLED') return item.stock.enabled;
      if (state.filter === 'DISABLED') return !item.stock.enabled;
      return true;
    });
    signalGrid.innerHTML = renderStockAddPanel(data) +
      '<section class="panel panel--wide stock-list-panel">' +
      '<label class="field stock-search">Search the list<input type="search" data-input="stock-search" placeholder="Symbol or company name" autocomplete="off" value="' +
      escapeHtml(state.stockQuery || '') + '"></label>' +
      (rows.length ? '<ol class="stock-list">' + rows.map(renderStockRow).join('') + '</ol>'
        : '<div class="empty-state">No stocks match this filter.</div>') +
      '</section>';
    filterStockRows(state.stockQuery);
  }

  function renderStockAddPanel(data) {
    return '<section class="panel panel--wide stock-add-panel">' +
      '<form class="stock-add-form" data-form="add-stock">' +
      '<label class="field">NSE symbol<input name="symbol" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="e.g. TATASTEEL" required></label>' +
      '<label class="field field--grow"><span>Name <small>optional</small></span><input name="name" autocomplete="off" placeholder="Filled in automatically"></label>' +
      '<button class="button-primary" type="submit"><i data-lucide="plus" aria-hidden="true"></i>Add stock</button></form>' +
      '<details class="bulk-add"><summary>Paste a list from Excel</summary><form data-form="bulk-add">' +
      '<label class="field">One stock per line: the symbol, then the name if you have it' +
      '<textarea name="list" rows="6" spellcheck="false" placeholder="TATASTEEL&#9;Tata Steel&#10;ADANIPORTS, Adani Ports&#10;BAJAJ-AUTO"></textarea></label>' +
      '<p class="form-hint">Select the Symbol and Name columns in Excel, copy, and paste here. A header row is skipped.</p>' +
      '<button class="button-primary" type="submit">Add all</button></form></details>' +
      '<p class="form-error" role="alert" hidden></p>' +
      (state.stocksChanged
        ? '<div class="inline-notice"><span>Stock list changed. Rescan to get signals for the new list.</span>' +
          '<button class="button-link button-link--small" type="button" data-action="rescan"><i data-lucide="refresh-cw" aria-hidden="true"></i>Rescan now</button></div>'
        : '') +
      (state.profile && state.profile.isAdmin
        ? '<form class="scan-limit-form" data-form="scan-limit"><span><strong>' + escapeHtml(data.enabled) + ' enabled</strong> of ' +
          escapeHtml(data.total) + ' stocks. The live dashboard scans the first</span>' +
          '<input name="limit" type="number" inputmode="numeric" min="3" max="60" step="1" value="' + escapeHtml(data.scanLimit) +
          '" aria-label="Number of stocks the live dashboard scans">' +
          '<span>enabled stocks, for every user (max 60).</span><button class="button-link button-link--small" type="submit">Save</button></form>'
        : '<p class="scan-limit-form"><span><strong>' + escapeHtml(data.enabled) + ' enabled</strong> of ' + escapeHtml(data.total) +
          ' stocks. The dashboard scans your first ' + escapeHtml(data.scanLimit) + ' enabled stocks.</span></p>') +
      '<p class="form-hint">Use the arrow to move a stock to the top of the list so it is always scanned.</p>' +
      '</section>';
  }

  function renderStockRow(item) {
    var s = item.stock;
    var scan = s.duplicate ? 'Duplicate row' : !s.enabled ? 'Disabled' : s.inDashboard ? 'Scanned' : 'Not scanned (move up)';
    var scanTone = s.duplicate || !s.enabled ? 'muted' : s.inDashboard ? 'live' : 'scheduled';
    var symbol = escapeHtml(s.symbol);
    return '<li class="stock-row' + (s.enabled ? '' : ' is-disabled') + '" data-search="' + escapeHtml((s.symbol + ' ' + s.name).toLowerCase()) + '">' +
      '<span class="stock-pos">' + item.position + '</span>' +
      '<div class="stock-id"><strong>' + symbol + '</strong><span>' + escapeHtml(s.name) + '</span></div>' +
      '<span class="stock-scan stock-scan--' + scanTone + '">' + escapeHtml(scan) + '</span>' +
      '<label class="switch" title="' + (s.enabled ? 'Enabled' : 'Disabled') + '"><input type="checkbox" data-action="toggle-stock" data-symbol="' + symbol + '"' +
      (s.enabled ? ' checked' : '') + '><span class="switch-track" aria-hidden="true"></span><span class="sr-only">Scan ' + symbol + '</span></label>' +
      '<button class="icon-button icon-button--small" type="button" data-action="top-stock" data-symbol="' + symbol + '" aria-label="Move ' + symbol +
      ' to the top" title="Move to top"' + (item.position === 1 ? ' disabled' : '') + '><i data-lucide="arrow-up-to-line" aria-hidden="true"></i></button>' +
      '<button class="icon-button icon-button--small icon-button--danger" type="button" data-action="remove-stock" data-symbol="' + symbol +
      '" aria-label="Remove ' + symbol + '" title="Remove"><i data-lucide="trash-2" aria-hidden="true"></i></button></li>';
  }

  function filterStockRows(query) {
    state.stockQuery = String(query || '');
    var q = state.stockQuery.trim().toLowerCase();
    Array.prototype.forEach.call(signalGrid.querySelectorAll('.stock-row'), function (row) {
      row.hidden = !!q && row.getAttribute('data-search').indexOf(q) === -1;
    });
  }

  /* Accepts lines pasted from Excel (tab-separated), CSV, or "SYMBOL Name". */
  function parseStockList(text) {
    return String(text || '').split(/\r?\n/).map(function (line) {
      var trimmed = line.trim();
      if (!trimmed) return null;
      var delimited = trimmed.indexOf('\t') !== -1 || trimmed.indexOf(',') !== -1;
      var parts = trimmed.indexOf('\t') !== -1 ? trimmed.split('\t')
        : trimmed.indexOf(',') !== -1 ? trimmed.split(',') : trimmed.split(/\s+/);
      var symbol = String(parts.shift() || '').trim();
      var name = delimited ? String(parts[0] || '').trim() : parts.join(' ').trim();
      if (/^(symbol|nse symbol|ticker|stock)$/i.test(symbol)) return null;
      if (/^(true|false)$/i.test(name)) name = ''; // a pasted Enabled column
      return { symbol: symbol, name: name };
    }).filter(Boolean);
  }

  async function addStocks(form, stocks, skipCheck) {
    var panelError = function () { return signalGrid.querySelector('.stock-add-panel .form-error'); };
    stocks = (stocks || []).filter(function (s) { return s.symbol && String(s.symbol).trim(); });
    if (!stocks.length) { showError(panelError(), 'Enter at least one NSE symbol.'); return; }
    hideError(panelError());
    setBusy(form, true);
    try {
      var data = await apiCall('addStocks', { stocks: stocks, skipCheck: !!skipCheck });
      state.stocks = data;
      var changed = data.added.length + data.reEnabled.length;
      if (changed) state.stocksChanged = true;
      var parts = [];
      if (data.added.length) parts.push('Added ' + data.added.join(', ') + '.');
      if (data.reEnabled.length) parts.push('Re-enabled ' + data.reEnabled.join(', ') + '.');
      if (data.already.length) parts.push(data.already.join(', ') + (data.already.length === 1 ? ' is' : ' are') + ' already in the list.');
      if (parts.length) toast(parts.join(' '), changed ? '' : 'warn');
      renderSignals();
      if (data.failed.length) {
        state.failedStocks = data.failed.map(function (f) {
          var original = stocks.filter(function (s) { return cleanSymbol(s.symbol) === f.symbol; })[0];
          return { symbol: f.symbol, name: original ? original.name : '' };
        });
        showError(panelError(), 'Not added: ' + data.failed.map(function (f) { return f.symbol + ' (' + f.error + ')'; }).join('; ') +
          '. Check the exact NSE symbol.',
          skipCheck ? '' : ' <button class="button-link button-link--small" type="button" data-action="force-add-stocks">Add anyway</button>');
      }
    } catch (error) {
      showError(panelError(), error.message);
      setBusy(form, false);
    }
  }

  async function stockAction(control, action, payload, success) {
    var scope = control && control.closest ? (control.closest('.stock-row') || control.closest('form') || control) : control;
    setBusy(scope, true);
    try {
      state.stocks = await apiCall(action, payload);
      state.stocksChanged = true;
      if (success) toast(success(state.stocks));
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      if (state.mode === 'STOCKS') renderSignals();
    }
  }

  async function removeStock(control, symbol) {
    var ok = await confirmAction('Remove ' + symbol + '?',
      'It will no longer be scanned. Your trades in ' + symbol + ' are not affected. To pause it instead, turn its switch off.', 'Remove');
    if (ok) stockAction(control, 'removeStock', { symbol: symbol }, function () { return symbol + ' removed.'; });
  }

  // ---------------------------------------------------------------------
  // NIFTY option calls (owner only): the NIFTY intraday signal as an ATM CE/PE buy
  // ---------------------------------------------------------------------

  async function loadOptionCall(force) {
    if (!isSignedIn() || state.optionLoading) return;
    state.optionLoading = true;
    if (state.mode === 'OPTIONS') renderSignals();
    try {
      state.optionCall = await apiCall('optionCall', { refresh: !!force });
      state.optionAt = Date.now();
      state.optionError = '';
      if (force) toast('Option call refreshed.');
    } catch (error) {
      if (error.code === 'FORBIDDEN') {
        document.getElementById('optionsModeButton').hidden = true;
        if (state.mode === 'OPTIONS') setMode('INTRADAY');
      }
      state.optionError = error.message || 'Could not load the option call.';
      if (force) toast(state.optionError, 'error');
    } finally {
      state.optionLoading = false;
      if (state.mode === 'OPTIONS') renderSignals();
    }
  }

  /* A minute old while the market is open (the server caches a minute too), ten when it is shut. */
  function optionCallStale() {
    var st = state.optionCall && state.optionCall.marketStatus;
    return Date.now() - state.optionAt >= (st && st.state === 'CLOSED' ? 10 : 1) * 60000 - 5000;
  }

  function startOptionTimer() {
    stopOptionTimer();
    state.optionTimer = window.setInterval(function () {
      if (document.visibilityState === 'visible' && state.mode === 'OPTIONS' && optionCallStale()) loadOptionCall(false);
    }, 60000);
  }

  function stopOptionTimer() {
    if (state.optionTimer) window.clearInterval(state.optionTimer);
    state.optionTimer = null;
  }

  function weekdayDate(iso) {
    var d = new Date(String(iso || '') + 'T12:00:00+05:30');
    return isNaN(d) ? '-' : ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getUTCDay()] + ' ' + shortDate(iso);
  }

  function renderOptions() {
    var d = state.optionCall;
    if (!d) {
      signalGrid.innerHTML = state.optionError && !state.optionLoading ? errorPanel(state.optionError, 'option-refresh')
        : loadingPanel('Reading NIFTY and the option chain');
      return;
    }
    if (!d.available) {
      signalGrid.innerHTML = '<section class="panel panel--wide notice-panel" role="status"><strong>Option calls are off.</strong><span>' +
        escapeHtml(d.reason || 'Upstox data is not available.') + '</span><button class="button-link button-link--small" type="button" ' +
        'data-action="option-refresh">Check again</button></section>';
      return;
    }
    signalGrid.innerHTML = renderOptionHeader(d) + (d.call ? renderOptionCard(d) : renderOptionWait(d)) + renderTrackRecord('OPTION');
  }

  function renderOptionHeader(d) {
    var n = d.nifty || {};
    var st = d.marketStatus || {};
    var facts = [
      n.ltp != null ? 'NIFTY 50 ' + formatPrice(n.ltp) + (n.changePct != null ? ' (' + formatChange(n.changePct) + ')' : '') : '',
      d.expiry ? 'Next expiry ' + weekdayDate(d.expiry) + ', lot ' + (d.lotSize || '-') : 'No upcoming expiry in the Upstox contract list',
      'Market: ' + (st.label || '-'),
      'Upstox data, updated ' + (d.generatedAt || '-') + (d.lastCandleTime ? ' (last candle ' + d.lastCandleTime + ')' : '')
    ].filter(Boolean).map(escapeHtml).join(' · ');
    return '<section class="panel panel--wide ipo-header option-header"><div><h3>NIFTY option calls <span class="chip chip--warn">Only you</span></h3>' +
      '<p>' + facts + '</p>' +
      '<p>The NIFTY intraday signal turned into an option buy: BUY means buy the at-the-money call (CE), SELL means buy the at-the-money put (PE). ' +
      'It never sells options. Square off the same day by 15:15. You place the order in Upstox yourself. ' +
      'SEBI found about 9 in 10 individual F&amp;O traders lost money in FY25, so keep the size small.</p>' +
      (state.optionError ? '<p class="panel-note panel-note--warn">Last refresh failed: ' + escapeHtml(state.optionError) + ' Showing the earlier reading.</p>' : '') +
      '</div><div class="panel-actions"><button class="button-link" type="button" data-action="option-refresh"' + (state.optionLoading ? ' disabled' : '') +
      '><i data-lucide="refresh-cw" aria-hidden="true"></i>Refresh</button></div></section>';
  }

  function renderOptionCard(d) {
    var c = d.call;
    var n = c.index || {};
    var tone = c.kind === 'CE' ? 'buy' : 'sell';
    var plan = userPlan();
    var size = TC.sizePosition({ plan: plan, entry: c.premium, stop: c.stop, side: 'BUY', segment: 'options', lotSize: c.lotSize });
    var lotsText = size.ok ? (size.lots || 0) + ' lot' + (size.lots === 1 ? '' : 's') : '-';
    var rr = c.target > c.premium ? TC.rrAfterCosts({ plan: plan, entry: c.premium, stop: c.stop, target: c.target,
      qty: size.ok && size.qty ? size.qty : c.lotSize, side: 'BUY', segment: 'options' }) : null;
    var days = c.daysToExpiry != null ? c.daysToExpiry + ' day' + (c.daysToExpiry === 1 ? '' : 's') + ' to expiry' : '';
    var quote = c.bid != null && c.ask != null ? 'Bid ' + formatNumber(c.bid, 2) + ' / ask ' + formatNumber(c.ask, 2) : '';
    var notes = [];
    if (c.preview) {
      notes.push('<p class="panel-note panel-note--warn">Preview only: ' + escapeHtml((d.marketStatus || {}).label || 'the market is not open') +
        '. Calls count from 09:15 to 14:30 on a trading day; this is what the latest data would say, and it is not logged.</p>');
    }
    if (size.ok && size.qty === 0) {
      notes.push('<p class="panel-note panel-note--warn">' + escapeHtml(size.notes.join(' ')) + ' Your plan: ' +
        escapeHtml(TC.inr(plan.capital, 0)) + ' capital, ' + escapeHtml(plan.riskPct) + '% risk a trade (Account &gt; Trading plan).</p>');
    }
    var reasons = (c.reasons || []).slice(0, 4).map(escapeHtml).join(' <span aria-hidden="true">&middot;</span> ');
    var warnings = (c.warnings || []).map(function (w) { return '<li>' + escapeHtml(w) + '</li>'; }).join('');
    var meta = [
      'Lot ' + c.lotSize + ' · 1 lot costs ' + TC.inr(c.lotCost, 0),
      'Risk a lot ' + TC.inr(c.perLotRisk, 0),
      'Your size ' + lotsText + (size.ok && size.qty ? ' (' + size.qty + ' qty)' : ''),
      rr ? 'After costs 1:' + formatNumber(rr.rNet, 1) : '',
      'Delta ' + formatNumber(c.delta, 2) + ' · IV ' + formatNumber(c.ivPct, 1) + '%',
      c.thetaPerDay != null ? 'Time decay ' + formatSignedRupees(c.thetaPerDay * c.lotSize) + ' a day a lot' : ''
    ].filter(Boolean).map(function (m) { return '<span>' + escapeHtml(m) + '</span>'; }).join('');
    return '<article class="signal-card signal-card--' + tone + ' option-card">' +
      '<header class="signal-card__head"><div><span class="signal-label signal-label--' + tone + '">' + escapeHtml(c.signal + (c.strong ? ' · strong' : '')) +
      '</span><h2>' + escapeHtml(c.contract) + '</h2><p>' + escapeHtml('Expiry ' + weekdayDate(c.expiry) + (days ? ' · ' + days : '')) + '</p></div>' +
      '<div class="score"><strong>' + escapeHtml(n.score == null ? '-' : n.score) + '</strong><span>NIFTY score</span></div></header>' +
      '<div class="price-row"><strong>' + formatPrice(c.premium) + '</strong><span>' + escapeHtml(quote) + '</span></div>' +
      '<dl class="trade-levels"><div><dt>Buy near</dt><dd>' + formatPrice(c.premium) + '</dd></div><div><dt>Stop loss</dt><dd>' + formatPrice(c.stop) +
      '</dd></div><div><dt>Target</dt><dd>' + formatPrice(c.target) + '</dd></div><div><dt>R:R</dt><dd>1:' + formatNumber(c.riskReward, 1) + '</dd></div></dl>' +
      '<div class="signal-meta">' + meta + '</div>' +
      '<p class="option-nifty">From NIFTY ' + escapeHtml(n.signal || '') + ' at ' + formatPrice(n.ltp) + ': NIFTY stop ' + formatPrice(n.stop) +
      ', target ' + formatPrice(n.target) + '. The premium levels are what the option should be worth there. Exit by ' + escapeHtml(c.squareOff || '15:15') +
      ' whatever happens.</p>' + notes.join('') +
      (reasons ? '<p class="reasons">' + reasons + '</p>' : '') + (warnings ? '<ul class="warnings">' + warnings + '</ul>' : '') +
      (!c.preview ? '<p class="option-logged"><i data-lucide="check" aria-hidden="true"></i>The first ' + escapeHtml(c.kind) +
        ' call of the day is logged for the track record, at its premium then.</p>' : '') +
      '</article>';
  }

  function renderOptionWait(d) {
    var n = d.nifty || {};
    var why = !d.expiry ? 'No upcoming NIFTY expiry was found, so no contract can be picked.'
      : 'NIFTY is ' + (n.signal || 'not readable') + (n.score != null ? ' (score ' + n.score + ')' : '') +
        '. A call appears when the NIFTY intraday signal turns BUY (buy the ATM call) or SELL (buy the ATM put).';
    var reasons = (n.reasons || []).slice(0, 4).map(escapeHtml).join(' <span aria-hidden="true">&middot;</span> ');
    var warnings = (n.warnings || []).map(function (w) { return '<li>' + escapeHtml(w) + '</li>'; }).join('');
    return '<article class="signal-card signal-card--wait option-card">' +
      '<header class="signal-card__head"><div><span class="signal-label signal-label--wait">' + escapeHtml(n.signal || 'WAIT') +
      '</span><h2>No option call right now</h2><p>NIFTY 50</p></div>' +
      '<div class="score"><strong>' + escapeHtml(n.score == null ? '-' : n.score) + '</strong><span>NIFTY score</span></div></header>' +
      '<p class="option-nifty">' + escapeHtml(why) + '</p>' +
      (reasons ? '<p class="reasons">' + reasons + '</p>' : '') + (warnings ? '<ul class="warnings">' + warnings + '</ul>' : '') +
      '</article>';
  }

  // ---------------------------------------------------------------------
  // IPOs: open / upcoming board (public) and my applications (private)
  // ---------------------------------------------------------------------

  var IPO_STATUS_LABELS = { APPLIED: 'Applied', ALLOTTED: 'Allotted', NOT_ALLOTTED: 'Not allotted', WITHDRAWN: 'Withdrawn', SOLD: 'Sold' };
  var IPO_STATUS_TONES = { APPLIED: 'wait', ALLOTTED: 'buy', NOT_ALLOTTED: 'sell', WITHDRAWN: 'closed', SOLD: 'closed' };

  async function loadIpoBoard(force) {
    if (state.ipoLoading) return;
    state.ipoLoading = true;
    if (state.mode === 'IPO' && !state.ipoBoard) renderSignals();
    try {
      var separator = config.appUrl.indexOf('?') === -1 ? '?' : '&';
      var response = await fetch(config.appUrl + separator + 'page=ipos' + (force ? '&refresh=1' : ''), {
        headers: { Accept: 'application/json' },
        cache: 'no-store',
        signal: window.AbortSignal && AbortSignal.timeout ? AbortSignal.timeout(60000) : undefined
      });
      var text = await response.text();
      var data;
      try {
        data = JSON.parse(text);
      } catch (parseError) {
        throw new Error('Apps Script did not return IPO data (HTTP ' + response.status + '). Deploy the latest Apps Script version.');
      }
      if (!data.ok) throw new Error(data.error || 'IPO data is unavailable right now.');
      state.ipoBoard = data;
      state.ipoLoadedAt = Date.now();
      state.ipoError = '';
      if (force) toast('IPO list refreshed.');
    } catch (error) {
      state.ipoError = error.name === 'TimeoutError' ? 'IPO data took too long to load. Try again.' : (error.message || 'Could not load IPOs.');
      if (force) toast(state.ipoError, 'error');
    } finally {
      state.ipoLoading = false;
      updateIpoCount();
      if (state.mode === 'IPO') renderSignals();
    }
  }

  function isIpoBoardStale() { return Date.now() - state.ipoLoadedAt > 5 * 60000; }

  function startIpoTimer() {
    stopIpoTimer();
    state.ipoTimer = window.setInterval(function () {
      if (document.visibilityState === 'visible' && state.mode === 'IPO') loadIpoBoard(false);
    }, 5 * 60000);
  }

  function stopIpoTimer() {
    if (state.ipoTimer) window.clearInterval(state.ipoTimer);
    state.ipoTimer = null;
  }

  async function loadMyIpos(options) {
    options = options || {};
    if (!isSignedIn() || state.myIposLoading) return;
    state.myIposLoading = true;
    if (state.mode === 'IPO' && state.filter === 'MINE' && !state.myIpos) renderSignals();
    try {
      state.myIpos = await apiCall('listMyIpos');
      state.myIposError = '';
    } catch (error) {
      state.myIposError = error.message;
      if (!options.silent) toast(error.message, 'error');
    } finally {
      state.myIposLoading = false;
      if (state.mode === 'IPO') renderSignals();
    }
  }

  function updateIpoCount() {
    var badge = document.getElementById('ipoCount');
    var open = state.ipoBoard ? (state.ipoBoard.issues || []).filter(function (i) { return i.status === 'OPEN'; }).length : 0;
    badge.hidden = !open;
    badge.textContent = open ? String(open) : '';
  }

  function ipoFromBoard(symbol) {
    return state.ipoBoard ? (state.ipoBoard.issues || []).filter(function (i) { return i.symbol === symbol; })[0] : null;
  }

  function myIpoFor(symbol) {
    return state.myIpos ? (state.myIpos.applications || []).filter(function (a) {
      return a.symbol === symbol && a.status !== 'WITHDRAWN';
    })[0] : null;
  }

  function findMyIpo(id) {
    return state.myIpos ? (state.myIpos.applications || []).filter(function (a) { return a.id === id; })[0] : null;
  }

  function renderIpos() {
    if (state.filter === 'MINE') { renderMyIpos(); return; }
    var board = state.ipoBoard;
    if (!board) {
      signalGrid.innerHTML = state.ipoError && !state.ipoLoading
        ? errorPanel(state.ipoError, 'ipo-retry') +
          '<div class="empty-state empty-state--wide">You can still record an application by hand under My applications.</div>'
        : loadingPanel('Loading IPOs');
      return;
    }
    var wanted = state.filter === 'UPCOMING' ? ['UPCOMING'] : ['OPEN', 'CLOSED'];
    var issues = (board.issues || []).filter(function (i) { return wanted.indexOf(i.status) !== -1; });
    var empty = state.filter === 'UPCOMING' ? 'No IPOs announced for the coming days yet.'
      : 'No IPOs are open for bidding right now. See Upcoming.';
    signalGrid.innerHTML = renderIpoHeader(board) +
      (issues.length ? issues.map(function (i) { return renderIpoCard(i, board); }).join('')
        : '<div class="empty-state empty-state--wide">' + escapeHtml(empty) + '</div>');
  }

  function renderIpoHeader(board) {
    var m = board.model || {};
    var overall = m.overall || {};
    var stale = board.dataAgeMin != null && board.dataAgeMin > 90 && isIndianWeekdayDaytime();
    return '<section class="panel panel--wide ipo-header"><div><h3>IPOs on NSE</h3><p>' +
      'Official NSE data' + (board.dataAsOf ? ', updated ' + escapeHtml(board.dataAsOf) : '') + '. ' +
      (m.sample ? 'Odds compare with ' + escapeHtml(m.sample) + ' mainboard IPOs since ' + escapeHtml(shortDate(m.since, true)) +
        ': ' + escapeHtml(overall.pctProfit) + '% of them opened above the issue price. ' : '') +
      'Past results, not a guarantee: nobody can know the exact listing price.</p>' +
      (stale ? '<p class="panel-note panel-note--warn">This IPO data is ' + Math.round(board.dataAgeMin / 60) +
        ' hours old. The GitHub relay that copies it from NSE may be paused (README › IPOs).</p>' : '') +
      '</div><div class="panel-actions">' +
      '<button class="button-link" type="button" data-action="ipo-refresh"' + (state.ipoLoading ? ' disabled' : '') +
      '><i data-lucide="refresh-cw" aria-hidden="true"></i>Refresh</button></div></section>';
  }

  function renderIpoCard(i, board) {
    var mine = myIpoFor(i.symbol);
    var lotCost = i.lotSize && i.priceHigh ? i.lotSize * i.priceHigh : null;
    var band = i.priceLow != null && i.priceHigh != null && i.priceLow !== i.priceHigh
      ? 'Rs ' + wholeOrPaise(i.priceLow) + ' – ' + wholeOrPaise(i.priceHigh)
      : i.priceHigh != null ? 'Rs ' + wholeOrPaise(i.priceHigh) : '-';
    var when = i.status === 'OPEN'
      ? (i.closeDate === board.today ? 'Closes today' : 'Closes ' + shortDate(i.closeDate)) +
        (i.sessions ? ' · day ' + i.session + ' of ' + i.sessions : '')
      : i.status === 'CLOSED'
        ? 'Bidding closed · allotment ~' + shortDate(i.allotmentDate) + ' · listing ~' + shortDate(i.listingDate)
        : 'Opens ' + shortDate(i.openDate) + ' · closes ' + shortDate(i.closeDate);
    var tone = i.status === 'OPEN' ? 'buy' : i.status === 'CLOSED' ? 'wait' : 'watch';
    var subs = i.subscription || {};
    var subChips = [['Total', subs.total], ['Retail', subs.retail], ['QIB', subs.qib], ['NII', subs.nii]]
      .filter(function (s) { return s[1] != null; })
      .map(function (s) { return '<span>' + s[0] + ' <b>' + escapeHtml(formatTimes(s[1])) + '</b></span>'; }).join('');
    return '<article class="signal-card ipo-card ipo-card--' + i.status.toLowerCase() + '">' +
      '<header class="signal-card__head"><div><span class="signal-label signal-label--' + tone + '">' +
      escapeHtml(i.segment + ' · ' + (i.status === 'OPEN' ? 'Open' : i.status === 'CLOSED' ? 'Closed' : 'Upcoming')) + '</span>' +
      '<h2>' + escapeHtml(i.company) + '</h2><p>' + escapeHtml(i.symbol + (i.issueType ? ' · ' + i.issueType : '')) + '</p></div>' +
      (subs.total != null ? '<div class="score"><strong>' + escapeHtml(formatTimes(subs.total)) + '</strong><span>subscribed</span></div>' : '') +
      '</header>' +
      '<div class="price-row"><strong>' + band + '</strong><span class="trade-status trade-status--' + tone + '">' + escapeHtml(when) + '</span></div>' +
      '<dl class="trade-levels"><div><dt>Lot size</dt><dd>' + (i.lotSize ? escapeHtml(i.lotSize) + ' shares' : '-') + '</dd></div>' +
      '<div><dt>1 lot costs</dt><dd>' + formatPrice(lotCost) + '</dd></div></dl>' +
      (subChips ? '<div class="ipo-subs">' + subChips + '</div>' : '') +
      renderIpoOdds(i, lotCost) +
      (ipoCaveat(i) ? '<p class="ipo-caveat">' + escapeHtml(ipoCaveat(i)) + '</p>' : '') +
      '<div class="card-actions">' + renderIpoActions(i, mine) + '</div></article>';
  }

  function renderIpoOdds(i, lotCost) {
    if (i.status === 'UPCOMING') return '<p class="ipo-caveat">Odds appear once bidding opens and subscription data starts.</p>';
    var items = [];
    var a = i.allotment;
    if (a) {
      items.push(oddsItem('Allotment chance (1 lot)',
        a.pct >= 100 ? 'Very high' : (a.pct < 10 ? a.pct.toFixed(1) : Math.round(a.pct)) + '%',
        a.pct >= 100 ? 'Retail portion is not fully subscribed yet, so every valid retail bid would get shares.'
          : a.oneIn <= 1 ? 'Retail is only ' + formatTimes(i.subscription.retail) + ' subscribed, so almost every valid retail bid gets a lot.'
          : 'About 1 in ' + a.oneIn + ' retail applicants: retail is ' + formatTimes(i.subscription.retail) +
            ' subscribed and winners get one lot each, by lottery.'));
    }
    var l = i.listing;
    if (l) {
      // Estimates in whole rupees: paisa would be false precision.
      var gain = function (pct) { return lotCost ? formatSignedRupees(lotCost * pct / 100) : formatSignedPct(pct); };
      var typical = Math.abs(l.medianGainPct) < 0.5 ? 'typically opened near the issue price'
        : 'typical opening gain ' + formatSignedPct(l.medianGainPct) + (lotCost ? ' (' + gain(l.medianGainPct) + ' on 1 lot)' : '');
      items.push(oddsItem('Chance of listing profit', Math.round(l.pctProfit) + '%',
        l.n + ' past mainboard IPOs at ' + l.band + ' subscription ' + typical + '; middle half ' + gain(l.p25GainPct) + ' to ' +
        gain(l.p75GainPct) + '. ' + Math.round(l.pctLoss) + '% opened below the issue price.'));
    } else {
      items.push(oddsItem('Chance of listing profit', '–', i.segment === 'SME'
        ? 'No history model for SME IPOs: they are smaller, thinly traded and riskier.'
        : i.segment === 'Mainboard' ? 'Not enough subscription data yet.' : 'Not modelled for ' + i.segment + ' units.'));
    }
    return '<div class="ipo-odds">' + items.join('') + '</div>';
  }

  function oddsItem(label, value, detail) {
    return '<div class="odds-item"><span>' + escapeHtml(label) + '</span><strong>' + escapeHtml(value) + '</strong><small>' +
      escapeHtml(detail) + '</small></div>';
  }

  function ipoCaveat(i) {
    if (i.status === 'OPEN' && i.sessions && i.session < i.sessions) {
      return 'Day ' + i.session + ' of ' + i.sessions + ': subscription usually jumps on the last day, so these odds will change. Check again before bidding closes.';
    }
    if (i.status === 'OPEN') return 'Last day: approve the UPI mandate in your UPI app by 5 pm or the bid is not counted.';
    if (i.status === 'CLOSED') return 'Odds use the final subscription.';
    return '';
  }

  function renderIpoActions(i, mine) {
    var parts = [];
    if (mine) {
      parts.push('<span class="held-chip"><i data-lucide="check-circle-2" aria-hidden="true"></i>' +
        escapeHtml((IPO_STATUS_LABELS[mine.status] || mine.status) + (mine.lots ? ' · ' + mine.lots + ' lot' + (mine.lots === 1 ? '' : 's') : '')) + '</span>');
      parts.push('<button class="button-link button-link--small" type="button" data-action="ipo-show-mine">My application</button>');
    } else if (i.status === 'OPEN') {
      var broker = config.ipoBrokerName || 'your broker';
      parts.push(config.ipoApplyUrl
        ? '<a class="button-primary button-primary--small" href="' + escapeHtml(safeUrl(config.ipoApplyUrl)) + '" target="_blank" rel="noopener noreferrer" data-action="ipo-apply" data-symbol="' +
          escapeHtml(i.symbol) + '"><i data-lucide="external-link" aria-hidden="true"></i>Apply on ' + escapeHtml(broker) + '</a>'
        : '');
      parts.push('<button class="button-link button-link--small" type="button" data-action="ipo-mark" data-symbol="' + escapeHtml(i.symbol) +
        '"><i data-lucide="check" aria-hidden="true"></i>I applied</button>');
    } else if (i.status === 'CLOSED') {
      parts.push('<button class="button-link button-link--small" type="button" data-action="ipo-mark" data-symbol="' + escapeHtml(i.symbol) +
        '"><i data-lucide="check" aria-hidden="true"></i>I applied</button>');
    }
    if (i.prospectusUrl) {
      parts.push('<a class="button-link button-link--small button-link--quiet" href="' + escapeHtml(safeUrl(i.prospectusUrl)) +
        '" target="_blank" rel="noopener noreferrer"><i data-lucide="file-text" aria-hidden="true"></i>Prospectus</a>');
    }
    return parts.join('');
  }

  // My applications ---------------------------------------------------------

  function renderMyIpos() {
    if (!isSignedIn()) { signalGrid.innerHTML = ''; return; }
    var data = state.myIpos;
    if (!data) {
      signalGrid.innerHTML = state.myIposError && !state.myIposLoading
        ? errorPanel(state.myIposError, 'ipo-retry-mine') : loadingPanel('Loading your IPO applications');
      return;
    }
    var apps = data.applications || [];
    signalGrid.innerHTML = renderMyIpoSummary(data) + (apps.length
      ? apps.map(renderMyIpoCard).join('')
      : '<div class="empty-state empty-state--wide">No IPO applications yet. Tap "Apply" or "I applied" on an open IPO.</div>');
  }

  function renderMyIpoSummary(data) {
    var s = data.summary || {};
    return '<section class="panel panel--wide trades-summary"><dl class="summary-stats">' +
      statBlock('Applications', s.total == null ? '-' : s.total, '') +
      statBlock('Waiting for result', s.pending == null ? '-' : s.pending, '') +
      statBlock('Allotted / not', (s.allotted || 0) + ' / ' + (s.notAllotted || 0), '') +
      statBlock('Your allotment rate', s.yourAllotmentRatePct == null ? '-' : s.yourAllotmentRatePct + '%', '') +
      '</dl><div class="panel-actions"><button class="button-primary" type="button" data-action="ipo-manual">' +
      '<i data-lucide="plus" aria-hidden="true"></i>Add application</button></div>' +
      '<p class="panel-note">Listing profit booked ' + escapeHtml(formatSignedPrice(s.realisedPnl)) + ' · on shares you still hold ' +
      escapeHtml(formatSignedPrice(s.unrealisedPnl)) + '. You get a phone reminder when an allotment result is due and on listing day.</p></section>';
  }

  function renderMyIpoCard(a) {
    var tone = IPO_STATUS_TONES[a.status] || 'wait';
    var label = (IPO_STATUS_LABELS[a.status] || a.status) + (a.resultDue ? ' · result due' : '');
    var top, levels;
    if (a.status === 'ALLOTTED' || a.status === 'SOLD') {
      top = a.status === 'SOLD' ? formatPrice(a.sellPrice) : formatPrice(a.ltp != null ? a.ltp : a.allotPrice);
      levels = ipoLevel('Shares', a.sharesAllotted) + ipoLevel('Allotment price', formatPrice(a.allotPrice), true) +
        ipoLevel(a.status === 'SOLD' ? 'Sold at' : (a.listed ? 'Now' : 'Lists'), a.status === 'SOLD' ? formatPrice(a.sellPrice)
          : a.listed ? formatPrice(a.ltp) : '~' + shortDate(a.listingDate), true) +
        ipoLevel('P&L', a.pnl == null ? '-' : formatSignedPrice(a.pnl) + (a.pnlPct == null ? '' : ' (' + formatSignedPct(a.pnlPct) + ')'), true);
    } else {
      top = formatPrice(a.amount);
      levels = ipoLevel('Applied', (a.lots || '?') + ' lot' + (a.lots === 1 ? '' : 's') + ' × ' + (a.lotSize || '?') + ' @ Rs ' + (a.bidPrice || '?')) +
        ipoLevel(a.closeDate && state.myIpos && a.closeDate < state.myIpos.today ? 'Bidding closed' : 'Bidding closes',
          a.closeDate ? shortDate(a.closeDate) : '-') +
        ipoLevel('Allotment', a.allotmentDate ? '~' + shortDate(a.allotmentDate) : '-') +
        ipoLevel('Listing', a.listingDate ? '~' + shortDate(a.listingDate) : '-');
    }
    var note = a.resultDue ? 'The allotment result should be out. Check your broker app or the registrar\'s website, then mark it below.'
      : a.status === 'NOT_ALLOTTED' ? 'Not allotted. The ' + formatPrice(a.amount) + ' blocked through UPI is released, usually within a working day.'
      : a.status === 'APPLIED' ? 'Amount blocked in your bank through UPI until allotment.' : '';
    var id = a.id;
    var actions = [];
    if (a.status === 'APPLIED') {
      actions.push(actionButton('ipo-allotted', id, 'party-popper', 'Got shares'));
      actions.push(actionButton('ipo-not-allotted', id, 'circle-x', 'Not allotted'));
      actions.push(actionButton('ipo-edit', id, 'pencil', 'Edit'));
      actions.push(actionButton('ipo-withdrawn', id, 'undo-2', 'Withdrawn'));
    } else if (a.status === 'ALLOTTED') {
      actions.push(actionButton('ipo-track', id, 'bell-ring', 'Track with alerts'));
      actions.push(actionButton('ipo-sold', id, 'check', 'Sold'));
      actions.push(actionButton('ipo-reopen', id, 'rotate-ccw', 'Undo'));
    } else if (a.status === 'NOT_ALLOTTED' || a.status === 'WITHDRAWN') {
      actions.push(actionButton('ipo-reopen', id, 'rotate-ccw', 'Undo'));
    }
    actions.push(actionButton('ipo-delete', id, 'trash-2', 'Delete', 'danger'));
    return '<article class="signal-card trade-card trade-card--' + tone + (a.resultDue ? ' ipo-card--due' : '') + '">' +
      '<header class="signal-card__head"><div><span class="signal-label signal-label--' + (tone === 'closed' ? 'wait' : tone) + '">' +
      escapeHtml(label) + '</span><h2>' + escapeHtml(a.company || a.symbol) + '</h2><p>' +
      escapeHtml(a.symbol + (a.segment ? ' · ' + a.segment : '')) + '</p></div>' +
      (a.pnl != null ? '<div class="score"><strong class="' + changeTone(a.pnl) + '">' + escapeHtml(formatSignedPrice(a.pnl)) +
        '</strong><span>P&amp;L</span></div>' : '') + '</header>' +
      '<div class="price-row"><strong>' + top + '</strong><span class="trade-status trade-status--' + tone + '">' +
      escapeHtml(a.status === 'APPLIED' ? 'blocked' : (IPO_STATUS_LABELS[a.status] || '')) + '</span></div>' +
      '<dl class="trade-levels">' + levels + '</dl>' +
      (note ? '<p class="ipo-caveat' + (a.resultDue ? ' ipo-caveat--due' : '') + '">' + escapeHtml(note) + '</p>' : '') +
      (a.notes ? '<p class="reasons">' + escapeHtml(a.notes) + '</p>' : '') +
      '<div class="card-actions">' + actions.join('') + '</div></article>';
  }

  function ipoLevel(label, value, html) {
    return '<div><dt>' + escapeHtml(label) + '</dt><dd>' + (html ? value : escapeHtml(value)) + '</dd></div>';
  }

  // IPO dialogs ---------------------------------------------------------------

  var ipoDialog = document.getElementById('ipoDialog');
  var ipoForm = document.getElementById('ipoForm');
  var ipoFormError = document.getElementById('ipoFormError');
  var ipoResultDialog = document.getElementById('ipoResultDialog');
  var ipoResultForm = document.getElementById('ipoResultForm');
  var ipoResultError = document.getElementById('ipoResultError');

  function requireKeyForIpo() {
    if (isSignedIn()) return true;
    toast('Sign in first, then record the application.', 'warn');
    return false;
  }

  /* prefill: an IPO from the board, or an application when editing. */
  function openIpoDialog(prefill, editingId, hint) {
    prefill = prefill || {};
    var f = ipoForm.elements;
    ipoForm.reset();
    hideError(ipoFormError);
    state.ipoEditingId = editingId || null;
    f.symbol.value = prefill.symbol || '';
    f.company.value = prefill.company || '';
    f.bidPrice.value = numberValue(prefill.bidPrice != null ? prefill.bidPrice : prefill.priceHigh);
    f.lotSize.value = numberValue(prefill.lotSize);
    f.lots.value = numberValue(prefill.lots || 1);
    f.closeDate.value = prefill.closeDate || '';
    f.notes.value = prefill.notes || '';
    ['symbol', 'company', 'lotSize', 'closeDate'].forEach(function (name) {
      f[name].readOnly = !!editingId || (!!prefill.symbol && name !== 'company' && !!prefill[name]);
    });
    ipoForm.setAttribute('data-segment', prefill.segment || '');
    ipoForm.setAttribute('data-low', prefill.priceLow == null ? '' : prefill.priceLow);
    ipoForm.setAttribute('data-high', prefill.priceHigh == null ? '' : prefill.priceHigh);
    document.getElementById('ipoDialogTitle').textContent = editingId ? 'Edit ' + prefill.symbol
      : prefill.symbol ? 'Applied for ' + (prefill.company || prefill.symbol) + '?' : 'Add an IPO application';
    document.getElementById('ipoDialogBand').textContent = hint || (prefill.priceHigh
      ? 'Price band ' + formatPrice(prefill.priceLow) + ' – ' + formatPrice(prefill.priceHigh) + '. A cut-off bid pays the upper price.'
      : 'Enter the details from your broker\'s IPO page.');
    document.getElementById('ipoFormSubmit').textContent = editingId ? 'Save changes' : 'Save application';
    updateIpoAmount();
    openModal(ipoDialog);
    (prefill.symbol ? f.lots : f.symbol).focus();
  }

  function updateIpoAmount() {
    var f = ipoForm.elements;
    var bid = toNumber(f.bidPrice.value), lot = toNumber(f.lotSize.value), lots = toNumber(f.lots.value);
    var out = document.getElementById('ipoAmount');
    if (!(bid > 0 && lot > 0 && lots > 0)) { out.textContent = ''; return; }
    var amount = Math.round(bid * lot * lots * 100) / 100;
    out.textContent = 'Amount blocked in your bank: ' + formatPrice(amount) + ' (' + (lot * lots) + ' shares).' +
      (amount > 200000 && ipoForm.getAttribute('data-segment') !== 'SME'
        ? ' Above Rs 2,00,000 the bid falls in the non-retail (NII) category, not retail.' : '');
  }

  ['bidPrice', 'lotSize', 'lots'].forEach(function (name) {
    ipoForm.elements[name].addEventListener('input', updateIpoAmount);
  });

  ipoForm.addEventListener('submit', async function (event) {
    event.preventDefault();
    var f = ipoForm.elements;
    var payload = {
      symbol: cleanSymbol(f.symbol.value),
      company: String(f.company.value || '').trim(),
      segment: ipoForm.getAttribute('data-segment') || '',
      priceLow: toNumber(ipoForm.getAttribute('data-low')),
      priceHigh: toNumber(ipoForm.getAttribute('data-high')),
      bidPrice: toNumber(f.bidPrice.value),
      lotSize: toNumber(f.lotSize.value),
      lots: toNumber(f.lots.value),
      closeDate: f.closeDate.value,
      notes: String(f.notes.value || '').trim()
    };
    var problem = !/^[A-Z0-9&-]{1,25}$/.test(payload.symbol) ? 'Enter the IPO symbol, for example APPLCONTNR.'
      : !(payload.bidPrice > 0) ? 'Enter the price you bid (the upper price for a cut-off bid).'
      : !(payload.lotSize > 0) || Math.round(payload.lotSize) !== payload.lotSize ? 'Enter the lot size (shares per lot).'
      : !(payload.lots > 0) || Math.round(payload.lots) !== payload.lots ? 'Lots must be a whole number, 1 or more.' : '';
    if (problem) { showError(ipoFormError, problem); return; }
    var editingId = state.ipoEditingId;
    setBusy(ipoForm, true);
    try {
      state.myIpos = editingId
        ? await apiCall('updateMyIpo', { id: editingId, change: 'edit', lots: payload.lots, bidPrice: payload.bidPrice, notes: payload.notes })
        : await apiCall('addMyIpo', payload);
      closeModal(ipoDialog);
      toast(editingId ? 'Application updated.' : 'Saved ' + payload.symbol + '. You will get a reminder when the allotment result is due.');
      renderSignals();
    } catch (error) {
      showError(ipoFormError, error.message);
    } finally {
      setBusy(ipoForm, false);
    }
  });

  /* mode: 'allotted' (shares + price) or 'sold' (sell price). */
  function openIpoResultDialog(app, mode) {
    state.ipoResult = { id: app.id, mode: mode };
    ipoResultForm.reset();
    hideError(ipoResultError);
    var f = ipoResultForm.elements;
    var allotted = mode === 'allotted';
    document.getElementById('ipoResultTitle').textContent = allotted ? 'Shares allotted: ' + app.symbol : 'Sold: ' + app.symbol;
    document.getElementById('ipoSharesField').hidden = !allotted;
    document.getElementById('ipoPriceLabel').textContent = allotted ? 'Allotment price (Rs)' : 'Sell price (Rs)';
    f.shares.value = allotted ? numberValue(app.lotSize) : '';
    f.price.value = numberValue(allotted ? (app.bidPrice || app.priceHigh) : (app.ltp != null ? app.ltp : app.allotPrice));
    document.getElementById('ipoResultHint').textContent = allotted
      ? 'Retail winners usually get one lot (' + (app.lotSize || '?') + ' shares). The final issue price is normally the upper price.'
      : 'P&L uses your allotment price of ' + formatPrice(app.allotPrice) + '.';
    openModal(ipoResultDialog);
    (allotted ? f.shares : f.price).focus();
  }

  ipoResultForm.addEventListener('submit', async function (event) {
    event.preventDefault();
    var r = state.ipoResult;
    if (!r) return;
    var f = ipoResultForm.elements;
    var price = toNumber(f.price.value), shares = toNumber(f.shares.value);
    if (!(price > 0)) { showError(ipoResultError, 'Enter a price.'); return; }
    if (r.mode === 'allotted' && (!(shares > 0) || Math.round(shares) !== shares)) {
      showError(ipoResultError, 'Enter how many shares were allotted.');
      return;
    }
    setBusy(ipoResultForm, true);
    try {
      state.myIpos = await apiCall('updateMyIpo', r.mode === 'allotted'
        ? { id: r.id, change: 'allotted', sharesAllotted: shares, allotPrice: price }
        : { id: r.id, change: 'sold', sellPrice: price });
      closeModal(ipoResultDialog);
      toast(r.mode === 'allotted' ? 'Congratulations! Allotment saved.' : 'Sale saved.');
      renderSignals();
    } catch (error) {
      showError(ipoResultError, error.message);
    } finally {
      setBusy(ipoResultForm, false);
    }
  });

  async function ipoChange(id, change, message) {
    try {
      state.myIpos = await apiCall('updateMyIpo', { id: id, change: change });
      toast(message);
      renderSignals();
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  async function handleIpoAction(action, target) {
    var symbol = target.getAttribute('data-symbol');
    var id = target.getAttribute('data-id');
    var app = id ? findMyIpo(id) : null;
    switch (action) {
      case 'ipo-refresh': loadIpoBoard(true); break;
      case 'ipo-retry': loadIpoBoard(true); break;
      case 'ipo-retry-mine': loadMyIpos(); break;
      case 'ipo-show-mine':
        state.filter = 'MINE';
        renderFilters();
        renderSignals();
        break;
      case 'ipo-apply':   // the link itself opens the broker; ask to record it here
      case 'ipo-mark': {
        if (!requireKeyForIpo()) return;
        var issue = ipoFromBoard(symbol);
        if (!issue) return;
        openIpoDialog(issue, null, action === 'ipo-apply'
          ? 'Finish the application in ' + (config.ipoBrokerName || 'your broker') + ' and approve the UPI mandate, then save it here so the app can follow it.'
          : '');
        break;
      }
      case 'ipo-manual':
        if (requireKeyForIpo()) openIpoDialog({}, null);
        break;
      case 'ipo-edit': if (app) openIpoDialog(app, app.id); break;
      case 'ipo-allotted': if (app) openIpoResultDialog(app, 'allotted'); break;
      case 'ipo-sold': if (app) openIpoResultDialog(app, 'sold'); break;
      case 'ipo-not-allotted': if (app) ipoChange(app.id, 'notAllotted', 'Marked not allotted. Better luck next time.'); break;
      case 'ipo-reopen': if (app) ipoChange(app.id, 'reopen', 'Back to applied.'); break;
      case 'ipo-withdrawn':
        if (app && await confirmAction('Mark ' + app.symbol + ' as withdrawn?', 'Use this if you cancelled the bid or the UPI mandate was never approved.', 'Withdrawn')) {
          ipoChange(app.id, 'withdrawn', 'Marked withdrawn.');
        }
        break;
      case 'ipo-delete':
        if (app && await confirmAction('Delete ' + app.symbol + ' application?', 'This permanently removes the application from your list.', 'Delete')) {
          try {
            state.myIpos = await apiCall('deleteMyIpo', { id: app.id });
            toast('Application deleted.');
            renderSignals();
          } catch (error) { toast(error.message, 'error'); }
        }
        break;
      case 'ipo-track':
        if (app) {
          openTradeDialog({ symbol: app.symbol, name: app.company, type: 'SWING', side: 'BUY', entry: app.allotPrice,
            qty: app.sharesAllotted }, false, 'Set a target (and a stop loss) for your IPO shares to get phone alerts.');
        }
        break;
    }
  }

  function formatTimes(x) {
    var n = Number(x);
    return isFinite(n) ? (n < 10 ? n.toFixed(2) : n.toFixed(1)) + '×' : '-';
  }

  /* 774 -> "774", 12.5 -> "12.50" (Indian digit grouping). */
  function wholeOrPaise(value) {
    var n = Number(value);
    return n.toLocaleString('en-IN', Math.round(n) === n ? { maximumFractionDigits: 0 } : { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  /* Estimates: "+Rs 1,150" (whole rupees). */
  function formatSignedRupees(value) {
    var n = Math.round(Number(value));
    if (!isFinite(n)) return '-';
    return (n > 0 ? '+' : n < 0 ? '-' : '') + 'Rs ' + Math.abs(n).toLocaleString('en-IN');
  }

  /* '2026-12-21' -> '21 Dec' (or '21 Dec 2026' with year). */
  function shortDate(iso, withYear) {
    var m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return '-';
    var months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    return Number(m[3]) + ' ' + months[Number(m[2]) - 1] + (withYear ? ' ' + m[1] : '');
  }

  function isIndianWeekdayDaytime() {
    var parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', weekday: 'short', hour: 'numeric', hour12: false })
      .formatToParts(new Date());
    var day = (parts.filter(function (p) { return p.type === 'weekday'; })[0] || {}).value;
    var hour = Number((parts.filter(function (p) { return p.type === 'hour'; })[0] || {}).value);
    return day !== 'Sat' && day !== 'Sun' && hour >= 10 && hour < 19;
  }

  // ---------------------------------------------------------------------
  // Grid events (cards and panels are re-rendered, so events are delegated)
  // ---------------------------------------------------------------------

  signalGrid.addEventListener('click', function (event) {
    var target = event.target.closest ? event.target.closest('[data-action]') : null;
    if (!target || target.tagName === 'INPUT') return;
    var action = target.getAttribute('data-action');
    if (action.indexOf('ipo-') === 0) {
      handleIpoAction(action, target); // links (Apply) still open normally
      return;
    }
    var id = target.getAttribute('data-id');
    var symbol = target.getAttribute('data-symbol');
    switch (target.getAttribute('data-action')) {
      case 'mark-trade': markTradeFromSignal(symbol, target.getAttribute('data-type')); break;
      case 'check-trade': checkTradeFromSignal(symbol, target.getAttribute('data-type')); break;
      case 'trail-stop': trailStop(target); break;
      case 'new-trade': openTradeDialog({}, false); break;
      case 'edit-trade': editTrade(id); break;
      case 'close-trade': openCloseDialog(id); break;
      case 'delete-trade': deleteTrade(id); break;
      case 'refresh-trades': loadTrades({ refreshPrices: true }); break;
      case 'retry-trades': loadTrades(); break;
      case 'retry-stocks': loadStocks(); break;
      case 'option-refresh': loadOptionCall(true); break;
      case 'enable-push': withBusy(target, enablePush); break;
      case 'disable-push': withBusy(target, disablePush); break;
      case 'test-alert': withBusy(target, sendTestAlert); break;
      case 'resend-verification':
        currentUser().sendEmailVerification().then(function () {
          toast('Verification link sent to ' + currentUser().email + '. After verifying, sign out and in again.');
        }).catch(function (error) { toast(authMessage(error), 'error'); });
        break;
      case 'top-stock':
        stockAction(target, 'moveStockToTop', { symbol: symbol }, function () { return symbol + ' moved to the top.'; });
        break;
      case 'remove-stock': removeStock(target, symbol); break;
      case 'force-add-stocks': addStocks(null, state.failedStocks, true); break;
      case 'rescan':
        state.stocksChanged = false;
        setMode('INTRADAY');
        load(true);
        break;
    }
  });

  signalGrid.addEventListener('change', function (event) {
    var input = event.target;
    if (input.getAttribute && input.getAttribute('data-action') === 'toggle-stock') {
      var symbol = input.getAttribute('data-symbol');
      stockAction(input, 'setStockEnabled', { symbol: symbol, enabled: input.checked }, function () {
        return symbol + (input.checked ? ' will be scanned.' : ' paused.');
      });
    }
  });

  signalGrid.addEventListener('input', function (event) {
    if (event.target.getAttribute && event.target.getAttribute('data-input') === 'stock-search') {
      filterStockRows(event.target.value);
    }
  });

  signalGrid.addEventListener('submit', function (event) {
    var form = event.target;
    var name = form.getAttribute && form.getAttribute('data-form');
    if (!name) return;
    event.preventDefault();
    if (name === 'add-stock') addStocks(form, [{ symbol: form.elements.symbol.value, name: form.elements.name.value }]);
    else if (name === 'bulk-add') addStocks(form, parseStockList(form.elements.list.value));
    else if (name === 'scan-limit') {
      stockAction(form, 'setScanLimit', { limit: Number(form.elements.limit.value) }, function (data) {
        return 'The live dashboard now scans the first ' + data.scanLimit + ' enabled stocks.';
      });
    }
  });

  // ---------------------------------------------------------------------
  // Dialogs, toasts and small helpers
  // ---------------------------------------------------------------------

  var confirmDialog = document.getElementById('confirmDialog');

  function openModal(dialog) {
    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.setAttribute('open', '');
    }
  }

  function closeModal(dialog) {
    if (!dialog) return;
    if (typeof dialog.close === 'function') dialog.close();
    else dialog.removeAttribute('open');
  }

  function confirmAction(title, text, okLabel) {
    return new Promise(function (resolve) {
      document.getElementById('confirmDialogTitle').textContent = title;
      document.getElementById('confirmDialogText').textContent = text;
      document.getElementById('confirmDialogOk').textContent = okLabel || 'Delete';
      confirmDialog.returnValue = '';
      var done = function () {
        confirmDialog.removeEventListener('close', done);
        resolve(confirmDialog.returnValue === 'confirm');
      };
      confirmDialog.addEventListener('close', done);
      openModal(confirmDialog);
    });
  }

  document.addEventListener('click', function (event) {
    var closer = event.target.closest ? event.target.closest('[data-close-dialog]') : null;
    if (closer) closeModal(closer.closest('dialog'));
  });

  [tradeDialog, closeTradeDialog, confirmDialog, ipoDialog, ipoResultDialog, accountDialog, checkDialog].forEach(function (dialog) {
    dialog.addEventListener('click', function (event) {
      if (event.target === dialog) closeModal(dialog); // a tap on the backdrop
    });
  });

  var toastRegion = document.getElementById('toastRegion');

  function toast(message, tone) {
    if (!message) return;
    var item = document.createElement('div');
    item.className = 'toast' + (tone ? ' toast--' + tone : '');
    item.setAttribute('role', tone === 'error' ? 'alert' : 'status');
    item.textContent = message;
    toastRegion.appendChild(item);
    window.setTimeout(function () {
      item.classList.add('toast--leaving');
      window.setTimeout(function () { item.remove(); }, 300);
    }, tone === 'error' || tone === 'alert' ? 8000 : 5000);
  }

  function setBusy(element, busy) {
    if (!element) return;
    element.classList.toggle('is-busy', busy);
    var controls = element.matches && element.matches('button, input, textarea, select')
      ? [element] : element.querySelectorAll('button, input, textarea, select');
    Array.prototype.forEach.call(controls, function (control) { control.disabled = busy; });
  }

  async function withBusy(button, task) {
    setBusy(button, true);
    try {
      await task();
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      setBusy(button, false);
    }
  }

  function showError(element, message, extraHtml) {
    if (!element) { toast(message, 'error'); return; }
    element.innerHTML = escapeHtml(message) + (extraHtml || '');
    element.hidden = false;
  }

  function hideError(element) {
    if (!element) return;
    element.hidden = true;
    element.textContent = '';
  }

  function cleanSymbol(value) {
    return String(value || '').trim().toUpperCase()
      .replace(/^(NSE|BSE)[:\-]/, '').replace(/\.(NS|NSE)$/, '').replace(/\s+/g, '');
  }

  function toNumber(value) {
    if (value === '' || value == null) return NaN;
    return Number(value);
  }

  function numberValue(value) {
    if (value == null || value === '' || !isFinite(Number(value))) return '';
    return String(Math.round(Number(value) * 100) / 100);
  }

  function formatSignedPrice(value) {
    if (value == null || value === '' || !isFinite(Number(value))) return '-';
    var number = Number(value);
    return (number > 0 ? '+' : number < 0 ? '-' : '') + formatPrice(Math.abs(number));
  }

  // =====================================================================
  // Installable app (PWA)
  // =====================================================================

  var installButton = document.getElementById('installButton');
  var deferredInstall = null;

  function isIos() {
    return /iphone|ipad|ipod/i.test(navigator.userAgent || '') ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }

  function isStandalone() {
    return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || window.navigator.standalone === true;
  }

  window.addEventListener('beforeinstallprompt', function (event) {
    event.preventDefault(); // show our own button instead of the mini-infobar
    deferredInstall = event;
    installButton.hidden = false;
  });

  window.addEventListener('appinstalled', function () {
    deferredInstall = null;
    installButton.hidden = true;
    toast('Installed. Open ' + (config.brandName || 'NexTrade') + ' from your home screen or app list.');
  });

  installButton.addEventListener('click', async function () {
    if (deferredInstall) {
      deferredInstall.prompt();
      try { await deferredInstall.userChoice; } catch (e) { /* dismissed */ }
      deferredInstall = null;
      installButton.hidden = true;
      return;
    }
    if (isIos()) toast('On iPhone or iPad: tap the Share button, then "Add to Home Screen".');
  });

  // iOS never fires beforeinstallprompt, so offer the instructions instead.
  if (isIos() && !isStandalone()) installButton.hidden = false;

  var swRegistration = null;

  function registerServiceWorker() {
    var secure = window.location.protocol === 'https:' ||
      window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
    if (!('serviceWorker' in navigator) || !secure) return;
    navigator.serviceWorker.register('sw.js').then(function (registration) {
      swRegistration = registration;
      resumePush();
    }).catch(function (error) {
      if (window.console) window.console.warn('Service worker registration failed', error);
    });
  }

  // =====================================================================
  // Push alerts (Firebase Cloud Messaging)
  // =====================================================================

  var FIREBASE_VERSION = '10.14.1';
  var firebaseLoading = null;
  var foregroundBound = false;

  function pushConfigured() {
    var f = config.firebase || {};
    return !!(f.apiKey && f.projectId && f.messagingSenderId && f.appId);
  }

  function pushSupported() {
    return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  }

  function pushState(serverPush) {
    var token = storageGet(PUSH_STORAGE);
    var registered = !!token && (serverPush.devices || []).some(function (d) {
      return d.tokenTail && token.slice(-d.tokenTail.length) === d.tokenTail;
    });
    var off = function (label) { return { on: false, label: label, action: '' }; };
    if (!pushConfigured()) return off('Not set up. Add your Firebase web config to site-config.js (see website/README.md).');
    if (!serverPush.configured) return off('Phone notifications are not available on this server yet.');
    if (isIos() && !isStandalone()) return off('On iPhone, first tap Share > Add to Home Screen, then open the app from the Home Screen and turn alerts on there.');
    if (!pushSupported()) return off('This browser cannot receive push notifications.');
    if (window.Notification.permission === 'denied') return off('Notifications are blocked for this site. Allow them in your browser or phone settings.');
    if (registered && window.Notification.permission === 'granted') {
      return { on: true, label: 'On', action: '<button class="button-link button-link--small" type="button" data-action="disable-push">Turn off</button>' };
    }
    return { on: false, label: 'Off', action: '<button class="button-primary button-primary--small" type="button" data-action="enable-push">Enable phone alerts</button>' };
  }

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var script = document.createElement('script');
      script.src = src;
      script.async = true;
      script.onload = resolve;
      script.onerror = function () { reject(new Error('Could not load ' + src)); };
      document.head.appendChild(script);
    });
  }

  function loadFirebaseMessaging() {
    if (!firebaseLoading) {
      var base = 'https://www.gstatic.com/firebasejs/' + FIREBASE_VERSION + '/';
      var appReady = window.firebase ? Promise.resolve() : loadScript(base + 'firebase-app-compat.js');
      firebaseLoading = appReady
        .then(function () { return window.firebase.messaging ? null : loadScript(base + 'firebase-messaging-compat.js'); })
        .then(function () {
          if (!window.firebase.apps.length) window.firebase.initializeApp(Object.assign({}, config.firebase));
          return window.firebase.messaging();
        });
      firebaseLoading.catch(function () { firebaseLoading = null; });
    }
    return firebaseLoading;
  }

  async function currentPushToken() {
    var messaging = await loadFirebaseMessaging();
    bindForegroundMessages(messaging);
    var registration = swRegistration || await navigator.serviceWorker.ready;
    var options = { serviceWorkerRegistration: registration };
    if (config.pushVapidKey) options.vapidKey = config.pushVapidKey; // else Firebase's default key
    return messaging.getToken(options);
  }

  function deviceLabel() {
    var ua = navigator.userAgent || '';
    var os = /android/i.test(ua) ? 'Android' : isIos() ? 'iPhone/iPad' : /windows/i.test(ua) ? 'Windows'
      : /mac os/i.test(ua) ? 'Mac' : /linux/i.test(ua) ? 'Linux' : 'Device';
    var browser = /edg\//i.test(ua) ? 'Edge' : /chrome|crios/i.test(ua) ? 'Chrome'
      : /firefox|fxios/i.test(ua) ? 'Firefox' : /safari/i.test(ua) ? 'Safari' : 'Browser';
    return os + ' ' + browser + (isStandalone() ? ' (app)' : '');
  }

  function appLink() {
    return window.location.origin + window.location.pathname;
  }

  async function registerPushToken(token) {
    var res = await apiCall('registerPush', { token: token, link: appLink(), label: deviceLabel() });
    storageSet(PUSH_STORAGE, token);
    if (state.trades && res.alerts) state.trades.alerts = res.alerts;
  }

  async function enablePush() {
    if (!pushSupported()) throw new Error('This browser cannot receive push notifications.');
    var permission = await window.Notification.requestPermission();
    if (permission !== 'granted') {
      throw new Error('Notifications were not allowed. Allow them for this site in your browser or phone settings, then try again.');
    }
    var token = await currentPushToken();
    if (!token) throw new Error('The browser did not return a push token. Try again in a moment.');
    await registerPushToken(token);
    if (state.mode === 'TRADES') renderSignals();
    toast('Phone alerts are on for this device. Use "Send test alert" to check.');
  }

  /* options.quiet: used while signing out, so the next person on this device gets no alerts. */
  async function disablePush(options) {
    var quiet = !!(options && options.quiet);
    var token = storageGet(PUSH_STORAGE);
    try {
      var messaging = await loadFirebaseMessaging();
      await messaging.deleteToken();
    } catch (e) { /* the server-side removal below is what matters */ }
    storageSet(PUSH_STORAGE, '');
    try {
      var res = await apiCall('unregisterPush', { token: token });
      if (state.trades && res.alerts) state.trades.alerts = res.alerts;
    } catch (error) {
      if (!quiet) throw error;
    }
    if (quiet) return;
    if (state.mode === 'TRADES') renderSignals();
    toast('Push alerts are off for this device.');
  }

  /* FCM rotates tokens; re-register quietly whenever this device's token changes. */
  async function resumePush() {
    if (!pushConfigured() || !pushSupported() || !isSignedIn() || !storageGet(PUSH_STORAGE)) return;
    if (window.Notification.permission !== 'granted') return;
    try {
      var token = await currentPushToken();
      if (token && token !== storageGet(PUSH_STORAGE)) await registerPushToken(token);
    } catch (error) {
      if (window.console) window.console.warn('Push token refresh failed', error);
    }
  }

  /* While the app is open and visible, FCM hands messages to the page instead of the system tray. */
  function bindForegroundMessages(messaging) {
    if (foregroundBound) return;
    foregroundBound = true;
    messaging.onMessage(function (payload) {
      var note = payload.notification || {};
      var data = payload.data || {};
      toast([note.title, note.body].filter(Boolean).join(': '), 'alert');
      if (swRegistration && window.Notification.permission === 'granted') {
        swRegistration.showNotification(note.title || 'Trade alert', {
          body: note.body || '',
          icon: 'icons/icon-192.png',
          badge: 'icons/badge-72.png',
          tag: data.tag || undefined,
          data: { url: data.url || appLink() + '#trades' }
        });
      }
      loadTrades({ silent: true });
    });
  }

  async function sendTestAlert() {
    var res = await apiCall('testAlert');
    var labels = { push: 'Push', telegram: 'Telegram', email: 'Email' };
    var parts = [];
    Object.keys(labels).forEach(function (name) {
      var c = (res.results || {})[name] || {};
      if (!c.configured) return;
      parts.push(labels[name] + (c.ok ? ' sent' + (c.sent ? ' to ' + c.sent + ' device' + (c.sent === 1 ? '' : 's') : '') : ' failed (' + c.error + ')'));
    });
    if (!res.attempted) toast('No alert channel is on yet. Turn on phone alerts here, or verify your email in Account.', 'warn');
    else toast('Test alert: ' + parts.join(', ') + '.', res.delivered ? '' : 'error');
    if (state.trades && res.alerts) {
      state.trades.alerts = res.alerts;
      if (state.mode === 'TRADES') renderSignals();
    }
  }

  // =====================================================================
  // Start-up
  // =====================================================================

  Array.prototype.forEach.call(document.querySelectorAll('.mode-button'), function (button) {
    button.addEventListener('click', function () { setMode(button.getAttribute('data-mode')); });
  });

  window.addEventListener('hashchange', function () {
    var mode = modeFromHash();
    if (mode && mode !== state.mode) setMode(mode, { keepHash: true });
  });

  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible' && state.mode === 'TRADES') loadTrades({ silent: true });
    if (document.visibilityState === 'visible' && state.mode === 'OPTIONS' && optionCallStale()) loadOptionCall(false);
  });

  refreshButton.addEventListener('click', function () {
    if (state.mode === 'OPTIONS') loadOptionCall(true);
    else load(true);
  });
  updateIndiaTime();
  window.setInterval(updateIndiaTime, 1000);
  refreshIcons();
  setAuthMode('signin');
  registerServiceWorker();
  // Everything else starts once Firebase knows whether someone is signed in (onSignedIn).
  initAuth();
}());
