(function () {
  'use strict';

  var config = window.SITE_CONFIG;
  if (!config || !config.appUrl) {
    throw new Error('site-config.js must define SITE_CONFIG.appUrl.');
  }

  var frame = document.getElementById('dashboardFrame');
  var loader = document.getElementById('frameLoader');
  var appState = document.getElementById('appState');
  var connectionText = document.getElementById('connectionText');
  var connectionDot = document.getElementById('connectionDot');
  var refreshButton = document.getElementById('refreshButton');
  var fullscreenButton = document.getElementById('fullscreenButton');
  var directLink = document.getElementById('directDashboardLink');
  var footerLink = document.getElementById('footerDashboardLink');
  var indiaTime = document.getElementById('indiaTime');

  document.title = config.brandName;
  Array.prototype.forEach.call(document.querySelectorAll('[data-brand-name]'), function (element) {
    element.textContent = config.brandName;
  });

  directLink.href = config.appUrl;
  footerLink.href = config.appUrl;

  function updateIndiaTime() {
    indiaTime.textContent = new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true
    }).format(new Date()) + ' IST';
  }

  function setLoadingState() {
    loader.classList.remove('done');
    appState.textContent = 'Loading';
    connectionText.textContent = 'Opening dashboard';
    connectionDot.className = 'status-dot';
  }

  function loadDashboard() {
    setLoadingState();
    var url = new URL(config.appUrl);
    url.searchParams.set('siteRefresh', Date.now().toString());
    frame.src = url.toString();
  }

  frame.addEventListener('load', function () {
    loader.classList.add('done');
    appState.textContent = 'Dashboard ready';
    connectionText.textContent = 'Dashboard connected';
    connectionDot.className = 'status-dot ready';
  });

  refreshButton.addEventListener('click', loadDashboard);

  fullscreenButton.addEventListener('click', function () {
    document.body.classList.toggle('fullscreen-mode');
    var isFullscreen = document.body.classList.contains('fullscreen-mode');
    fullscreenButton.setAttribute('aria-label', isFullscreen ? 'Exit full screen' : 'Toggle full screen');
    fullscreenButton.setAttribute('data-tooltip', isFullscreen ? 'Exit full screen' : 'Toggle full screen');
    fullscreenButton.innerHTML = isFullscreen
      ? '<i data-lucide="minimize-2" aria-hidden="true"></i>'
      : '<i data-lucide="maximize-2" aria-hidden="true"></i>';
    if (window.lucide) window.lucide.createIcons();
  });

  updateIndiaTime();
  window.setInterval(updateIndiaTime, 1000);
  if (window.lucide) window.lucide.createIcons();
  loadDashboard();
}());
