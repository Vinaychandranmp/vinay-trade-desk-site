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
    connectMessage: ''
  };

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
  document.getElementById('directDashboardLink').href = config.appUrl;
  document.getElementById('footerDashboardLink').href = config.appUrl;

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
    loadingState.hidden = !loading || isPrivateMode();
    if (loading) setConnection('loading', 'Scanning market');
  }

  async function load(forceRefresh) {
    if (state.loading) return;
    setLoading(true);
    errorBox.hidden = true;
    var controller = new AbortController();
    var timeout = window.setTimeout(function () { controller.abort(); }, 120000);

    try {
      var data = await loadDashboardData(forceRefresh, controller.signal);
      state.data = data;
      renderDashboard(data);
      if (data.busy) {
        setConnection('error', 'No dashboard data yet');
        renderError(data.message || 'The scanner did not return dashboard data. Use the direct dashboard diagnostic endpoint.');
        scheduleRefresh(data.refreshEverySeconds, false);
      } else {
        setConnection('ready', 'Scanner connected');
        scheduleRefresh(data.refreshEverySeconds, false);
      }
    } catch (error) {
      var message = error.name === 'AbortError' ? 'The scan took longer than 120 seconds. Please try again.' : (error.message || 'Could not reach the scanner.');
      renderError(message);
      setConnection('error', 'Scanner unavailable');
    } finally {
      window.clearTimeout(timeout);
      setLoading(false);
    }
  }

  /* The same-origin /api/dashboard bridge exists only on Cloudflare Pages.
   * On other hosts (Firebase Hosting, local preview) remember that it is
   * missing for this session and go straight to Apps Script. */
  var BRIDGE_STORAGE = 'vtd.noBridge';
  var bridgeMissing = sessionGet(BRIDGE_STORAGE) === '1';

  async function loadDashboardData(forceRefresh, signal) {
    var cloudflareFailure = new Error('Not available on this host.');
    if (!bridgeMissing) {
      try {
        var response = await fetch('/api/dashboard' + (forceRefresh ? '?refresh=1' : ''), {
          headers: { Accept: 'application/json' }, signal: signal
        });
        var body = await response.text();
        var data;
        try {
          data = JSON.parse(body);
        } catch (parseError) {
          markBridgeMissing();
          throw new Error('Cloudflare API returned a non-JSON response (HTTP ' + response.status + '). Open the direct dashboard and redeploy Apps Script if needed.');
        }
        if (response.status === 404) markBridgeMissing();
        if (!response.ok) throw new Error(data.error || ('Cloudflare API failed (HTTP ' + response.status + ').'));
        if (!data.ok) throw new Error(dashboardLoadError(data));
        return data;
      } catch (error) {
        if (error.name === 'AbortError') throw error;
        cloudflareFailure = error;
      }
    }

    try {
      return await loadAppsScriptApi(forceRefresh, signal);
    } catch (directError) {
      if (directError.name === 'AbortError') throw directError;
      try {
        return await loadDashboardJsonp(forceRefresh);
      } catch (jsonpError) {
        throw new Error('Cloudflare route: ' + cloudflareFailure.message +
          ' Direct API: ' + directError.message + ' JSONP: ' + jsonpError.message);
      }
    }
  }

  async function loadAppsScriptApi(forceRefresh, signal) {
    var separator = config.appUrl.indexOf('?') === -1 ? '?' : '&';
    var url = config.appUrl + separator + 'page=api' + (forceRefresh ? '&refresh=1' : '');
    var response = await fetch(url, {
      headers: { Accept: 'application/json' }, signal: signal, cache: 'no-store'
    });
    var body = await response.text();
    var data;
    try {
      data = JSON.parse(body);
    } catch (parseError) {
      throw new Error('Apps Script returned a non-JSON response (HTTP ' + response.status + ').');
    }
    if (!response.ok) throw new Error(data.error || ('Apps Script failed (HTTP ' + response.status + ').'));
    if (!data.ok) throw new Error(dashboardLoadError(data));
    return data;
  }

  function loadDashboardJsonp(forceRefresh) {
    return new Promise(function (resolve, reject) {
      var callbackName = 'tradeDeskJsonp_' + Date.now() + '_' + Math.random().toString(36).slice(2);
      var script = document.createElement('script');
      var settled = false;
      var separator = config.appUrl.indexOf('?') === -1 ? '?' : '&';
      var cleanup = function () {
        window.clearTimeout(timer);
        script.remove();
        try { delete window[callbackName]; } catch (e) { window[callbackName] = undefined; }
      };
      var finish = function (handler, value) {
        if (settled) return;
        settled = true;
        cleanup();
        handler(value);
      };
      var timer = window.setTimeout(function () {
          finish(reject, new Error('The direct scanner fallback timed out.'));
      }, 120000);

      window[callbackName] = function (data) {
        if (!data || !data.ok) {
          finish(reject, new Error(dashboardLoadError(data)));
          return;
        }
        finish(resolve, data);
      };
      script.async = true;
      script.onerror = function () {
        finish(reject, new Error('The direct scanner endpoint could not be reached.'));
      };
      script.src = config.appUrl + separator + 'page=api&callback=' + encodeURIComponent(callbackName) +
        (forceRefresh ? '&refresh=1' : '');
      document.head.appendChild(script);
    });
  }

  function markBridgeMissing() {
    bridgeMissing = true;
    sessionSet(BRIDGE_STORAGE, '1');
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
    document.getElementById('providerLabel').textContent = data.provider || 'Scanner';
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
    document.getElementById('scannedCount').textContent =
      countText(counts.scored, counts.requested, counts.enabled);
    document.getElementById('buyCount').textContent = summary.buys == null ? '-' : summary.buys;
    document.getElementById('sellCount').textContent = summary.sells == null ? '-' : summary.sells;
    document.getElementById('swingBuyCount').textContent = summary.swingBuys == null ? '-' : summary.swingBuys;
    document.getElementById('intelCount').textContent = coverage.requested ? (coverage.news + '/' + coverage.requested) : '-';
    // Private tabs have their own data; re-rendering them on every market
    // refresh would wipe anything half-typed in the Stocks form.
    if (isPrivateMode()) return;
    renderFilters();
    renderSignals();
  }

  function renderFilters() {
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
        { value: 'ACTIONABLE', label: 'Actionable' },
        { value: 'SWING_BUY', label: 'Swing buy' },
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
    return [
      { value: 'ACTIONABLE', label: 'Actionable' },
      { value: 'BUY', label: 'Buy' },
      { value: 'SELL', label: 'Sell' },
      { value: 'ALL', label: 'All' }
    ];
  }

  function renderSignals() {
    if (isPrivateMode()) renderPrivateMode();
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
    signalGrid.innerHTML = signals.length ? signals.map(renderSignalCard).join('') : emptyState('No intraday signals match this filter.');
  }

  function renderSwingSignals() {
    var all = Array.isArray(state.data && state.data.swingResults) ? state.data.swingResults.slice() : [];
    var signals = all.filter(function (item) {
      if (state.filter === 'SWING_BUY') return item.signal === 'SWING BUY';
      if (state.filter === 'WATCH') return item.signal === 'WATCH';
      if (state.filter === 'ALL') return true;
      return item.signal === 'SWING BUY' || item.signal === 'WATCH';
    });
    signals.sort(function (a, b) { return Number(b.score || 0) - Number(a.score || 0); });
    signalGrid.innerHTML = signals.length ? signals.map(renderSwingCard).join('') : emptyState('No swing setups match this filter.');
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

  function renderSignalCard(signal) {
    var signalText = signal.signal || 'WAIT';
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
      escapeHtml(signal.entryWindow || '-') + '</span><span>Qty ' + escapeHtml(signal.qty == null ? '-' : signal.qty) + '</span><span>RSI ' +
      formatNumber(signal.indicators && signal.indicators.rsi, 0) + '</span></div>' +
      renderDataQuality(signal) +
      renderIntelligenceBlock(signal.intelligence, true) +
      (reasons ? '<p class="reasons">' + reasons + '</p>' : '') + (warnings ? '<ul class="warnings">' + warnings + '</ul>' : '') +
      renderMarkTradeAction(signal, 'INTRADAY') + '</article>';
  }

  function renderSwingCard(signal) {
    var signalText = signal.signal || 'WATCH';
    var tone = signalText === 'SWING BUY' ? 'buy' : signalText === 'WATCH' ? 'watch' : 'wait';
    var reasons = (signal.reasons || []).slice(0, 5).map(escapeHtml).join(' <span aria-hidden="true">&middot;</span> ');
    var warnings = (signal.warnings || []).map(function (warning) { return '<li>' + escapeHtml(warning) + '</li>'; }).join('');
    return '<article class="signal-card signal-card--' + tone + '">' +
      '<header class="signal-card__head"><div><span class="signal-label signal-label--' + tone + '">' + escapeHtml(signalText) +
      '</span><h2>' + escapeHtml(signal.name || signal.symbol || 'Unknown') + '</h2><p>' + escapeHtml(signal.symbol || '') +
      '</p></div><div class="score"><strong>' + escapeHtml(signal.score == null ? '-' : signal.score) + '</strong><span>swing</span></div></header>' +
      '<div class="price-row"><strong>' + formatPrice(signal.ltp) + '</strong><span class="' + changeTone(signal.changePct) + '">' + formatChange(signal.changePct) +
      '</span></div><dl class="trade-levels"><div><dt>Entry zone</dt><dd>' + rangePrice(signal.entryLow, signal.entryHigh, signal.entry) +
      '</dd></div><div><dt>Stop loss</dt><dd>' + formatPrice(signal.stopLoss) + '</dd></div><div><dt>Target</dt><dd>' + formatPrice(signal.target) +
      '</dd></div><div><dt>Horizon</dt><dd>' + escapeHtml(signal.horizon || '-') + '</dd></div></dl><div class="signal-meta"><span>R:R 1:' +
      formatNumber(signal.riskReward, 1) + '</span><span>Move ' + formatPct(signal.expectedMovePct) + '</span><span>Risk ' +
      formatPct(signal.riskPct) + '</span><span>Daily RSI ' + formatNumber(signal.indicators && signal.indicators.rsi, 0) + '</span></div>' +
      renderSwingBreakdown(signal) +
      renderDataQuality(signal) +
      renderIntelligenceBlock(signal.intelligence, true) +
      (reasons ? '<p class="reasons">' + reasons + '</p>' : '') + (warnings ? '<ul class="warnings">' + warnings + '</ul>' : '') +
      renderMarkTradeAction(signal, 'SWING') + '</article>';
  }

  function renderSwingBreakdown(signal) {
    var b = signal.breakdown || {};
    return '<div class="mini-breakdown">' +
      miniMeter('Trend', b.trend, 25) +
      miniMeter('Momentum', b.momentum, 20) +
      miniMeter('Volume', b.volume, 15) +
      miniMeter('Structure', b.structure, 20) +
      miniMeter('Market', b.market, 10) +
      miniMeter('R:R', b.riskReward, 10) +
      '</div>';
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

  function miniMeter(label, value, max) {
    var pct = max ? Math.max(0, Math.min(100, Math.round(Number(value || 0) / max * 100))) : 0;
    return '<div><span>' + escapeHtml(label) + '</span><i><b style="width:' + pct + '%"></b></i></div>';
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

  function renderError(message) {
    errorBox.hidden = false;
    errorBox.innerHTML = '<strong>Could not refresh the scanner.</strong><span>' + escapeHtml(message) +
      '</span><a href="' + escapeHtml(config.appUrl) + '" target="_blank" rel="noopener noreferrer">Open the direct dashboard</a>';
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
  function rangePrice(low, high, fallback) { return low != null && high != null ? formatPrice(low) + ' - ' + formatPrice(high) : formatPrice(fallback); }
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

  var MODE_HASHES = { INTRADAY: 'intraday', SWING: 'swing', INTELLIGENCE: 'news', TRADES: 'trades', STOCKS: 'stocks' };
  var PRIVATE_MODES = { TRADES: true, STOCKS: true };

  function isPrivateMode(mode) { return !!PRIVATE_MODES[mode || state.mode]; }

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
    var found = null;
    Object.keys(MODE_HASHES).forEach(function (mode) { if (MODE_HASHES[mode] === hash) found = mode; });
    return found;
  }

  function setMode(mode, options) {
    if (!MODE_HASHES[mode]) mode = 'INTRADAY';
    state.mode = mode;
    Array.prototype.forEach.call(document.querySelectorAll('.mode-button'), function (item) {
      var active = item.getAttribute('data-mode') === mode;
      item.classList.toggle('active', active);
      item.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    revealActiveMode();
    loadingState.hidden = !state.loading || isPrivateMode();
    if (!(options && options.keepHash) && window.history && window.history.replaceState) {
      window.history.replaceState(null, '', '#' + MODE_HASHES[mode]);
    }
    renderFilters();
    renderSignals();

    if (mode === 'TRADES') {
      startTradesTimer();
      if (hasAccessKey()) loadTrades({ silent: !!state.trades });
    } else {
      stopTradesTimer();
    }
    if (mode === 'STOCKS' && hasAccessKey() && !state.stocks) loadStocks();
  }

  // =====================================================================
  // Private API: My trades, Stocks and alerts (needs the app access key)
  // =====================================================================

  var KEY_STORAGE = 'vtd.accessKey';
  var PUSH_STORAGE = 'vtd.pushToken';

  function storageGet(key) { try { return window.localStorage.getItem(key) || ''; } catch (e) { return ''; } }
  function storageSet(key, value) {
    try {
      if (value) window.localStorage.setItem(key, value);
      else window.localStorage.removeItem(key);
    } catch (e) { /* storage blocked: the app still works for this visit */ }
  }
  function sessionGet(key) { try { return window.sessionStorage.getItem(key) || ''; } catch (e) { return ''; } }
  function sessionSet(key, value) { try { window.sessionStorage.setItem(key, value); } catch (e) { /* storage blocked */ } }
  function hasAccessKey() { return !!storageGet(KEY_STORAGE); }

  async function apiCall(action, payload) {
    var key = storageGet(KEY_STORAGE);
    if (!key) throw apiError('Connect this device with your app access key first.', 'NO_DEVICE_KEY');
    var response;
    try {
      response = await fetch(config.appUrl, {
        method: 'POST',
        // text/plain keeps this a "simple" request; Apps Script cannot answer CORS preflights.
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(Object.assign({}, payload || {}, { action: action, key: key })),
        redirect: 'follow',
        cache: 'no-store'
      });
    } catch (networkError) {
      throw apiError('Could not reach Apps Script. Check your internet connection and try again.', 'NETWORK');
    }
    var text = await response.text();
    var data;
    try {
      data = JSON.parse(text);
    } catch (parseError) {
      throw apiError('Apps Script did not return JSON (HTTP ' + response.status + '). Deploy a new version of the Apps Script web app so it includes AppApi.gs.', 'BAD_RESPONSE');
    }
    if (!data || !data.ok) {
      var code = data && data.code;
      if (code === 'AUTH' || code === 'NO_KEY') forgetAccessKey(data.error);
      throw apiError((data && data.error) || 'The request failed.', code);
    }
    return data;
  }

  function apiError(message, code) {
    var error = new Error(message);
    error.code = code || '';
    return error;
  }

  function forgetAccessKey(reason) {
    if (reason && hasAccessKey()) state.connectMessage = reason;
    storageSet(KEY_STORAGE, '');
    state.trades = null;
    state.stocks = null;
    state.tradesError = '';
    state.stocksError = '';
    updateTradesCount();
  }

  function renderPrivateMode() {
    if (!hasAccessKey()) {
      signalGrid.innerHTML = renderConnectPanel();
      return;
    }
    if (state.mode === 'TRADES') renderTrades();
    else renderStocks();
  }

  function renderConnectPanel() {
    var purpose = state.mode === 'STOCKS' ? 'change your stock list' : 'mark your trades and get target alerts';
    return '<section class="panel panel--wide connect-panel">' +
      '<h2><i data-lucide="key-round" aria-hidden="true"></i>Connect this device</h2>' +
      '<p>To ' + purpose + ' from this device, paste your app access key once. Find it in your Google Sheet under ' +
      '<strong>Trading Assistant &rsaquo; Phone app &amp; alerts &rsaquo; Show app access key</strong>.</p>' +
      '<form class="inline-form" data-form="connect"><label class="field field--grow">App access key' +
      '<input name="key" type="password" autocomplete="off" spellcheck="false" placeholder="vtd-..." required></label>' +
      '<button class="button-primary" type="submit">Connect</button></form>' +
      (state.connectMessage
        ? '<p class="form-error" role="alert">' + escapeHtml(state.connectMessage) + '</p>'
        : '<p class="form-error" role="alert" hidden></p>') +
      '</section>';
  }

  async function connectDevice(form) {
    var key = String(form.elements.key.value || '').trim();
    var errorEl = form.parentNode.querySelector('.form-error');
    if (!key) { showError(errorEl, 'Paste your app access key.'); return; }
    storageSet(KEY_STORAGE, key);
    setBusy(form, true);
    try {
      await apiCall('ping');
      state.connectMessage = '';
      state.tradesError = '';
      state.stocksError = '';
      renderSignals();
      toast('This device is connected.');
      loadTrades({ silent: true });
      if (state.mode === 'STOCKS') loadStocks();
      resumePush();
    } catch (error) {
      storageSet(KEY_STORAGE, '');
      showError(errorEl, error.message);
      setBusy(form, false);
    }
  }

  async function disconnectDevice() {
    var ok = await confirmAction('Disconnect this device?',
      'You will need the app access key to see your trades here again, and push alerts to this device will stop.',
      'Disconnect');
    if (!ok) return;
    if (storageGet(PUSH_STORAGE)) {
      try { await disablePush(); } catch (e) { /* best effort */ }
    }
    forgetAccessKey();
    renderSignals();
    toast('This device is disconnected.');
  }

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
    if (!hasAccessKey() || state.tradesLoading) return;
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
      '</dl><div class="panel-actions">' +
      '<button class="button-link" type="button" data-action="refresh-trades"' + (state.tradesLoading ? ' disabled' : '') +
      '><i data-lucide="refresh-cw" aria-hidden="true"></i>Refresh prices</button>' +
      '<button class="button-primary" type="button" data-action="new-trade"><i data-lucide="plus" aria-hidden="true"></i>Add trade</button></div>' +
      (monitor.installed
        ? '<p class="panel-note">' + escapeHtml(note) + '</p>'
        : '<p class="panel-note panel-note--warn">The price monitor is not running, so no alerts will be sent. In the Google Sheet run Trading Assistant &rsaquo; Install auto triggers.</p>') +
      '</section>';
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
    var telegram = !!(alerts.telegram && alerts.telegram.configured);
    var email = !!(alerts.email && alerts.email.enabled);
    return '<section class="panel panel--wide alerts-panel"><div class="alerts-head"><h3>Phone alerts</h3>' +
      '<p>Target and stop-loss alerts go to every channel that is on.</p></div><ul class="channel-list">' +
      channelItem('smartphone', 'Push to this device', push.label, push.on, push.action) +
      channelItem('send', 'Telegram', telegram ? 'Connected' : 'Off. Set up in the sheet: Phone app & alerts > Connect Telegram alerts.', telegram, '') +
      channelItem('mail', 'Email', email ? 'On' : 'Off. Set TRADE_ALERT_EMAIL to TRUE in the Settings sheet.', email, '') +
      '</ul><div class="panel-actions">' +
      '<button class="button-link" type="button" data-action="test-alert"><i data-lucide="bell-ring" aria-hidden="true"></i>Send test alert</button>' +
      '<button class="button-link button-link--quiet" type="button" data-action="disconnect"><i data-lucide="log-out" aria-hidden="true"></i>Disconnect this device</button>' +
      '</div></section>';
  }

  function channelItem(icon, title, status, on, actionHtml) {
    return '<li class="channel' + (on ? ' channel--on' : '') + '"><i data-lucide="' + icon + '" aria-hidden="true"></i>' +
      '<div><strong>' + escapeHtml(title) + '</strong><span>' + escapeHtml(status) + '</span></div>' + (actionHtml || '') + '</li>';
  }

  function renderTradeCard(t, today) {
    var open = t.status === 'OPEN';
    var isShort = t.side === 'SELL';
    var tone = !open ? 'closed' : t.stopHitAt ? 'sell' : t.targetHitAt ? 'buy' : 'wait';
    var status = !open ? 'Closed' + (t.closedAt ? ' ' + t.closedAt : '')
      : t.stopHitAt ? 'Stop loss hit ' + t.stopHitAt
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
      (stale ? '<ul class="warnings"><li>Intraday trade from an earlier day. Close it with your actual exit price.</li></ul>' : '') +
      (t.notes ? '<p class="reasons">' + escapeHtml(t.notes) + '</p>' : '') +
      '<div class="card-actions">' + actions + '</div></article>';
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
      '<button class="button-link button-link--small" type="button" data-action="mark-trade" data-type="' + type +
      '" data-symbol="' + escapeHtml(signal.symbol) + '"><i data-lucide="plus" aria-hidden="true"></i>' + label + '</button></div>';
  }

  function markTradeFromSignal(symbol, type) {
    if (!hasAccessKey()) {
      toast('Connect this device first, then mark the trade.', 'warn');
      setMode('TRADES');
      return;
    }
    var list = state.data ? (type === 'SWING' ? state.data.swingResults : state.data.results) : [];
    var signal = (list || []).filter(function (item) { return item.symbol === symbol; })[0] || { symbol: symbol };
    var text = String(signal.signal || '');
    var side = type === 'SWING' ? 'BUY'
      : text.indexOf('SELL') !== -1 ? 'SELL'
      : text.indexOf('BUY') !== -1 ? 'BUY'
      : signal.direction === 'SHORT' ? 'SELL' : 'BUY';
    openTradeDialog({
      symbol: symbol,
      name: signal.name,
      type: type,
      side: side,
      entry: signal.ltp != null ? signal.ltp : signal.entry,
      qty: signal.qty,
      target: signal.target,
      stopLoss: signal.stopLoss
    }, false, 'Pre-filled from the ' + (type === 'SWING' ? 'swing' : 'intraday') +
      ' signal. Change the numbers to match your actual order.');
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
    document.getElementById('tradeDialogTitle').textContent = editing ? 'Edit ' + prefill.symbol
      : prefill.symbol ? 'Mark ' + prefill.symbol : 'Add a trade';
    document.getElementById('tradeFormHint').textContent = hint || DEFAULT_TRADE_HINT;
    document.getElementById('tradeFormSubmit').textContent = editing ? 'Save changes' : 'Save trade';
    openModal(tradeDialog);
    (prefill.symbol ? f.entry : f.symbol).focus();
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
      notes: String(f.notes.value || '').trim()
    };
  }

  /* Mirrors the Apps Script checks so mistakes show instantly. */
  function tradeProblem(p) {
    if (!/^[A-Z0-9&-]{1,20}$/.test(p.symbol)) return 'Enter the exact NSE symbol, for example TATASTEEL.';
    if (!(p.entry > 0)) return 'Enter your entry price.';
    if (!(p.qty > 0) || Math.round(p.qty) !== p.qty) return 'Quantity must be a whole number of shares.';
    if (!(p.target > 0)) return 'Enter a target price for the alert.';
    if (p.stopLoss !== '' && !(p.stopLoss > 0)) return 'Stop loss must be a positive price, or leave it blank.';
    if (p.side === 'BUY') {
      if (p.target <= p.entry) return 'For a buy, the target must be above your entry price.';
      if (p.stopLoss !== '' && p.stopLoss >= p.entry) return 'For a buy, the stop loss must be below your entry price.';
    } else {
      if (p.target >= p.entry) return 'For a short sell, the target must be below your entry price.';
      if (p.stopLoss !== '' && p.stopLoss <= p.entry) return 'For a short sell, the stop loss must be above your entry price.';
    }
    return '';
  }

  tradeForm.elements.symbol.addEventListener('input', function () {
    tradeForm.setAttribute('data-name', ''); // a different symbol: let Apps Script look up its name
  });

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
        : 'Saved. You will get an alert when ' + payload.symbol + ' reaches ' + formatPrice(payload.target) +
          (payload.stopLoss !== '' ? ' or its stop loss ' + formatPrice(payload.stopLoss) : '') + '.');
      if (res.warning) toast(res.warning, 'warn');
      if (!editingId && res.monitorInstalled === false) {
        toast('Alerts are not running yet. In the Google Sheet run Trading Assistant > Install auto triggers.', 'warn');
      }
      loadTrades({ silent: true });
    } catch (error) {
      showError(tradeFormError, error.message);
    } finally {
      setBusy(tradeForm, false);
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
      'This removes the trade and its history from the MyTrades sheet. To record an exit instead, use Close.', 'Delete');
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
    if (!hasAccessKey() || state.stocksLoading) return;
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
      '<form class="scan-limit-form" data-form="scan-limit"><span><strong>' + escapeHtml(data.enabled) + ' enabled</strong> of ' +
      escapeHtml(data.total) + ' stocks. The live dashboard scans the first</span>' +
      '<input name="limit" type="number" inputmode="numeric" min="3" max="60" step="1" value="' + escapeHtml(data.scanLimit) +
      '" aria-label="Number of stocks the live dashboard scans">' +
      '<span>enabled stocks (max 60).</span><button class="button-link button-link--small" type="submit">Save</button></form>' +
      '<p class="form-hint">Stocks after that point are still covered by the scheduled 15-minute scan. Use the arrow to move a stock to the top of the list.</p>' +
      '</section>';
  }

  function renderStockRow(item) {
    var s = item.stock;
    var scan = s.duplicate ? 'Duplicate row' : !s.enabled ? 'Disabled' : s.inDashboard ? 'Live dashboard' : 'Scheduled scan only';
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
  // Grid events (cards and panels are re-rendered, so events are delegated)
  // ---------------------------------------------------------------------

  signalGrid.addEventListener('click', function (event) {
    var target = event.target.closest ? event.target.closest('[data-action]') : null;
    if (!target || target.tagName === 'INPUT') return;
    var id = target.getAttribute('data-id');
    var symbol = target.getAttribute('data-symbol');
    switch (target.getAttribute('data-action')) {
      case 'mark-trade': markTradeFromSignal(symbol, target.getAttribute('data-type')); break;
      case 'new-trade': openTradeDialog({}, false); break;
      case 'edit-trade': editTrade(id); break;
      case 'close-trade': openCloseDialog(id); break;
      case 'delete-trade': deleteTrade(id); break;
      case 'refresh-trades': loadTrades({ refreshPrices: true }); break;
      case 'retry-trades': loadTrades(); break;
      case 'retry-stocks': loadStocks(); break;
      case 'enable-push': withBusy(target, enablePush); break;
      case 'disable-push': withBusy(target, disablePush); break;
      case 'test-alert': withBusy(target, sendTestAlert); break;
      case 'disconnect': disconnectDevice(); break;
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
    if (name === 'connect') connectDevice(form);
    else if (name === 'add-stock') addStocks(form, [{ symbol: form.elements.symbol.value, name: form.elements.name.value }]);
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

  [tradeDialog, closeTradeDialog, confirmDialog].forEach(function (dialog) {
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
    toast('Installed. Open Trade Desk from your home screen or app list.');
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
    if (!serverPush.configured) return off('Not set up. In the sheet run Phone app & alerts > Connect Firebase push.');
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
      firebaseLoading = loadScript(base + 'firebase-app-compat.js')
        .then(function () { return loadScript(base + 'firebase-messaging-compat.js'); })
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

  async function disablePush() {
    var token = storageGet(PUSH_STORAGE);
    try {
      var messaging = await loadFirebaseMessaging();
      await messaging.deleteToken();
    } catch (e) { /* the server-side removal below is what matters */ }
    var res = await apiCall('unregisterPush', { token: token });
    storageSet(PUSH_STORAGE, '');
    if (state.trades && res.alerts) state.trades.alerts = res.alerts;
    if (state.mode === 'TRADES') renderSignals();
    toast('Push alerts are off for this device.');
  }

  /* FCM rotates tokens; re-register quietly whenever this device's token changes. */
  async function resumePush() {
    if (!pushConfigured() || !pushSupported() || !hasAccessKey() || !storageGet(PUSH_STORAGE)) return;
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
    if (!res.attempted) toast('No alert channel is on yet. Enable push here, or connect Telegram or email from the sheet.', 'warn');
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
  });

  refreshButton.addEventListener('click', function () { load(true); });
  updateIndiaTime();
  window.setInterval(updateIndiaTime, 1000);
  refreshIcons();
  /* A link like https://site/#connect=vtd-... (from the sheet menu) connects
   * this device in one tap. The key lives in the #hash, so it is never sent
   * to the web server, and it is removed from the address bar right away. */
  var linkConnected = (function consumeConnectLink() {
    var match = String(window.location.hash || '').match(/^#connect=([A-Za-z0-9-]{10,100})$/);
    if (!match) return false;
    storageSet(KEY_STORAGE, match[1]);
    state.connectMessage = '';
    if (window.history && window.history.replaceState) window.history.replaceState(null, '', '#trades');
    return true;
  }());
  if (linkConnected) {
    apiCall('ping').then(function () {
      toast('This device is connected. Turn on notifications below to get trade alerts.');
      resumePush();
    }).catch(function (error) {
      toast(error.message, 'error');
      if (isPrivateMode()) renderSignals();
    });
  }
  var initialMode = linkConnected ? 'TRADES' : modeFromHash();
  if (initialMode) setMode(initialMode, { keepHash: true });
  else renderFilters();
  load(false);
  if (hasAccessKey() && initialMode !== 'TRADES') loadTrades({ silent: true });
  registerServiceWorker();
}());
