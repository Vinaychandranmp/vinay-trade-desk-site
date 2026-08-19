(function () {
  'use strict';

  var config = window.SITE_CONFIG;
  if (!config || !config.appUrl) throw new Error('site-config.js must define SITE_CONFIG.appUrl.');

  var state = { data: null, filter: 'ACTIONABLE', loading: false, refreshTimer: null };
  var refreshButton = document.getElementById('refreshButton');
  var connectionDot = document.getElementById('connectionDot');
  var connectionText = document.getElementById('connectionText');
  var loadingState = document.getElementById('loadingState');
  var errorBox = document.getElementById('errorBox');
  var signalGrid = document.getElementById('signalGrid');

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
    loadingState.hidden = !loading;
    if (loading) setConnection('loading', 'Scanning market');
  }

  async function load(forceRefresh) {
    if (state.loading) return;
    setLoading(true);
    errorBox.hidden = true;
    var controller = new AbortController();
    var timeout = window.setTimeout(function () { controller.abort(); }, 45000);

    try {
      var data = await loadDashboardData(forceRefresh, controller.signal);
      state.data = data;
      renderDashboard(data);
      setConnection('ready', 'Scanner connected');
      scheduleRefresh(data.refreshEverySeconds);
    } catch (error) {
      var message = error.name === 'AbortError' ? 'The scan took longer than 45 seconds. Please try again.' : (error.message || 'Could not reach the scanner.');
      renderError(message);
      setConnection('error', 'Scanner unavailable');
    } finally {
      window.clearTimeout(timeout);
      setLoading(false);
    }
  }

  async function loadDashboardData(forceRefresh, signal) {
    var cloudflareFailure;
    try {
      var response = await fetch('/api/dashboard' + (forceRefresh ? '?refresh=1' : ''), {
        headers: { Accept: 'application/json' }, signal: signal
      });
      var body = await response.text();
      var data;
      try {
        data = JSON.parse(body);
      } catch (parseError) {
        throw new Error('Cloudflare API returned a non-JSON response (HTTP ' + response.status + ').');
      }
      if (!response.ok) throw new Error(data.error || ('Cloudflare API failed (HTTP ' + response.status + ').'));
      if (!data.ok) throw new Error(data.error || 'The scanner could not complete this request.');
      return data;
    } catch (error) {
      if (error.name === 'AbortError') throw error;
      cloudflareFailure = error;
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
    if (!data.ok) throw new Error(data.error || 'The direct scanner could not complete this request.');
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
      }, 40000);

      window[callbackName] = function (data) {
        if (!data || !data.ok) {
          finish(reject, new Error((data && data.error) || 'The direct scanner could not complete this request.'));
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

  function scheduleRefresh(seconds) {
    if (state.refreshTimer) window.clearTimeout(state.refreshTimer);
    state.refreshTimer = window.setTimeout(function () { load(false); }, Math.max(30, Number(seconds) || 60) * 1000);
  }

  function renderDashboard(data) {
    var market = data.market || {};
    var counts = data.counts || {};
    var summary = data.summary || {};
    var marketStatus = data.marketStatus || {};
    document.getElementById('providerLabel').textContent = data.provider || 'Scanner';
    document.getElementById('generatedAt').textContent = data.generatedAt ? ('Updated ' + data.generatedAt + ' IST') : 'Updated now';
    document.getElementById('providerNote').textContent = data.providerNote || 'Market data connected';
    document.getElementById('marketPrice').textContent = formatPrice(market.ltp);
    var bias = document.getElementById('marketBias');
    bias.textContent = [market.label || market.bias || 'Unavailable', formatChange(market.changePct)].filter(Boolean).join(' ');
    bias.className = 'market-bias ' + marketTone(market.bias);
    document.getElementById('marketStatus').textContent = marketStatus.label || 'Unavailable';
    document.getElementById('scannedCount').textContent = countText(counts.scored, counts.requested);
    document.getElementById('buyCount').textContent = summary.buys == null ? '-' : summary.buys;
    document.getElementById('sellCount').textContent = summary.sells == null ? '-' : summary.sells;
    renderSignals();
  }

  function renderSignals() {
    var all = Array.isArray(state.data && state.data.results) ? state.data.results.slice() : [];
    var signals = all.filter(function (item) {
      if (state.filter === 'BUY') return item.signal && item.signal.indexOf('BUY') !== -1;
      if (state.filter === 'SELL') return item.signal && item.signal.indexOf('SELL') !== -1;
      if (state.filter === 'ALL') return true;
      return item.signal && (item.signal.indexOf('BUY') !== -1 || item.signal.indexOf('SELL') !== -1);
    });
    signals.sort(function (a, b) { return Number(b.score || 0) - Number(a.score || 0); });
    signalGrid.innerHTML = signals.length ? signals.map(renderSignalCard).join('') : '<div class="empty-state">No signals match this filter.</div>';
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
      (reasons ? '<p class="reasons">' + reasons + '</p>' : '') + (warnings ? '<ul class="warnings">' + warnings + '</ul>' : '') + '</article>';
  }

  function renderError(message) {
    errorBox.hidden = false;
    errorBox.innerHTML = '<strong>Could not refresh the scanner.</strong><span>' + escapeHtml(message) +
      '</span><a href="' + escapeHtml(config.appUrl) + '" target="_blank" rel="noopener noreferrer">Open the direct dashboard</a>';
  }

  function formatPrice(value) { return value == null || value === '' ? '-' : 'Rs ' + Number(value).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
  function rangePrice(low, high, fallback) { return low != null && high != null ? formatPrice(low) + ' - ' + formatPrice(high) : formatPrice(fallback); }
  function formatChange(value) { if (value == null || value === '') return ''; var number = Number(value); return (number > 0 ? '+' : '') + number.toFixed(2) + '%'; }
  function formatNumber(value, digits) { return value == null || value === '' ? '-' : Number(value).toFixed(digits); }
  function countText(scored, requested) { return scored == null ? '-' : requested == null ? String(scored) : String(scored) + ' / ' + String(requested); }
  function marketTone(bias) { return bias === 'BULLISH' ? 'positive' : bias === 'BEARISH' ? 'negative' : ''; }
  function changeTone(value) { return Number(value) > 0 ? 'positive' : Number(value) < 0 ? 'negative' : 'neutral'; }
  function escapeHtml(value) { return String(value == null ? '' : value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;'); }

  Array.prototype.forEach.call(document.querySelectorAll('.filter-button'), function (button) {
    button.addEventListener('click', function () {
      state.filter = button.getAttribute('data-filter');
      Array.prototype.forEach.call(document.querySelectorAll('.filter-button'), function (item) { item.classList.toggle('active', item === button); });
      renderSignals();
    });
  });
  refreshButton.addEventListener('click', function () { load(true); });
  updateIndiaTime();
  window.setInterval(updateIndiaTime, 1000);
  if (window.lucide) window.lucide.createIcons();
  load(false);
}());
