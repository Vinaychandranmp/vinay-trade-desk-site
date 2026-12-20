/**
 * Intelligence.gs - company results and recent news for dashboard context.
 *
 * These calls are intentionally cached and limited to the highest-priority
 * symbols. Live trading decisions should never wait on a news endpoint.
 */

var FUNDAMENTAL_TYPES_ = [
  'quarterlyTotalRevenue',
  'quarterlyOperatingRevenue',
  'quarterlyNetIncome',
  'quarterlyNetIncomeCommonStockholders',
  'quarterlyNetIncomeFromContinuingOperationNetMinorityInterest',
  'quarterlyDilutedEPS',
  'trailingTotalRevenue',
  'trailingNetIncome',
  'trailingDilutedEPS'
];

var REUTERS_FIELD_ALIASES_ = {
  latestPeriod: ['asOfDate', 'periodEndDate', 'fiscalPeriodEndDate',
    'date', 'reportDate', 'TR.PeriodEndDate'],
  currency: ['currency', 'currencyCode', 'reportingCurrency',
    'TR.Currency'],
  revenue: ['revenue', 'totalRevenue', 'operatingRevenue',
    'sales', 'turnover', 'TR.Revenue', 'TR.TotalRevenue',
    'TR.F.TotRevenue', 'TR.F.Revenue'],
  netIncome: ['netIncome', 'netProfit', 'profitAfterTax',
    'pat', 'netIncomeAfterTax', 'profitLoss', 'TR.NetIncome',
    'TR.F.NetIncome', 'TR.F.NetIncAfterTax'],
  dilutedEps: ['dilutedEps', 'dilutedEPS', 'epsDiluted',
    'TR.EPSDiluted', 'TR.F.EPSDiluted'],
  revenueYoYPct: ['revenueYoYPct', 'revenueYoY', 'revenueGrowthYoY',
    'TR.RevenueGrowthYoY'],
  netIncomeYoYPct: ['netIncomeYoYPct', 'netIncomeYoY',
    'profitYoYPct', 'profitGrowthYoY', 'TR.NetIncomeGrowthYoY'],
  netMarginPct: ['netMarginPct', 'netProfitMargin', 'profitMargin',
    'TR.NetProfitMargin']
};

var NEWS_POSITIVE_WORDS_ = [
  'profit', 'beats', 'beat', 'rises', 'gains', 'growth', 'upgrade',
  'record', 'wins', 'order win', 'dividend', 'expansion', 'approves',
  'strong', 'surges'
];

var NEWS_NEGATIVE_WORDS_ = [
  'loss', 'falls', 'fall', 'drops', 'slumps', 'weak', 'downgrade',
  'probe', 'fraud', 'default', 'debt', 'penalty', 'lawsuit', 'sebi',
  'resigns', 'cuts', 'fire', 'tax demand'
];

function buildDashboardIntelligence_(intradayResults, swingResults, options) {
  options = options || {};
  if (String(options.mode || '').toUpperCase() === 'OFF') {
    return emptyDashboardIntelligence_('Company intelligence disabled');
  }

  const symbols = pickIntelligenceSymbols_(intradayResults, swingResults);
  const financialProvider = financialStatusProvider_();
  const fundamentals = fetchFinancialStatusBatch_(
    symbols, financialProvider, options);
  const news = fetchCompanyNewsBatch_(
    symbols, intradayResults, swingResults, options);
  const sentiment = classifyNewsSentimentBatch_(symbols, news, options);
  const announcements = fetchCorporateAnnouncementsBatch_(
    symbols.slice(0, corporateAnnouncementLimit_()), options);
  const bySymbol = {};
  let fundamentalCount = 0, primaryCount = 0, reutersCount = 0;
  let screenerCount = 0, yahooCount = 0, fallbackCount = 0;
  let newsCount = 0, negativeNewsCount = 0;
  let geminiCount = 0, announcementCount = 0;

  symbols.forEach(function (symbol) {
    const f = fundamentals[symbol] || {
      symbol: symbol, ok: false, error: 'not requested'
    };
    const n = news[symbol] || { symbol: symbol, ok: false, items: [] };
    const s = sentiment[symbol] || keywordSentimentResult_(
      symbol, n.items || [], 'Gemini sentiment unavailable');
    const a = announcements[symbol] || { symbol: symbol, ok: false, items: [] };
    const tone = s.tone || classifyNewsTone_(n.items || []);

    if (f.ok) {
      fundamentalCount++;
      if (f.provider === financialProvider.name) primaryCount++;
      if (f.provider === 'REUTERS') reutersCount++;
      if (f.provider === 'SCREENER') screenerCount++;
      if (f.provider === 'YAHOO') yahooCount++;
      if (f.fallbackFrom) fallbackCount++;
    }
    if (n.items && n.items.length) newsCount++;
    if (tone === 'NEGATIVE') negativeNewsCount++;
    if (s.provider === 'GEMINI') geminiCount++;
    if (a.items && a.items.length) announcementCount++;

    bySymbol[symbol] = {
      symbol: symbol,
      fundamentals: f,
      news: (n.items || []).slice(0, 3),
      announcements: (a.items || []).slice(0, 3),
      sentiment: s,
      newsTone: tone,
      source: financialProvider.label + ' financials + Google News RSS'
    };
  });

  return {
    source: financialProvider.label +
      ' financial status; Google News RSS; NSE public announcements',
    financialProvider: publicFinancialProvider_(financialProvider),
    symbols: symbols,
    bySymbol: bySymbol,
    coverage: {
      requested: symbols.length,
      fundamentals: fundamentalCount,
      primaryProvider: financialProvider.label,
      primaryFundamentals: primaryCount,
      screenerFundamentals: screenerCount,
      reutersFundamentals: reutersCount,
      yahooFundamentals: yahooCount,
      fallbackFundamentals: fallbackCount,
      news: newsCount,
      negativeNews: negativeNewsCount,
      geminiSentiment: geminiCount,
      corporateAnnouncements: announcementCount
    }
  };
}

function emptyDashboardIntelligence_(source) {
  return {
    source: source || 'Company intelligence unavailable',
    financialProvider: publicFinancialProvider_(),
    symbols: [],
    bySymbol: {},
    coverage: {
      requested: 0,
      fundamentals: 0,
      primaryProvider: '',
      primaryFundamentals: 0,
      screenerFundamentals: 0,
      reutersFundamentals: 0,
      yahooFundamentals: 0,
      fallbackFundamentals: 0,
      news: 0,
      negativeNews: 0,
      geminiSentiment: 0,
      corporateAnnouncements: 0
    }
  };
}

function publicFinancialProvider_(provider) {
  provider = provider || financialStatusProvider_();
  return {
    name: provider.name,
    label: provider.label,
    fallbackProvider: provider.fallbackProvider || '',
    screener: {
      ready: !!(provider.screener && provider.screener.ready),
      mode: provider.screener ? provider.screener.mode : ''
    },
    reuters: {
      ready: !!(provider.reuters && provider.reuters.ready),
      method: provider.reuters ? provider.reuters.method : 'GET',
      ricSuffix: provider.reuters ? provider.reuters.ricSuffix : '',
      hasApiKey: !!(provider.reuters && provider.reuters.hasApiKey),
      hasBearerToken: !!(provider.reuters && provider.reuters.hasBearerToken)
    }
  };
}

function attachIntelligence_(items, bySymbol) {
  (items || []).forEach(function (item) {
    const info = bySymbol && bySymbol[item.symbol];
    if (!info) return;

    item.intelligence = info;
    if (!item.warnings) item.warnings = [];

    const f = info.fundamentals || {};
    const isLongIdea = item.signal &&
      (item.signal.indexOf('BUY') !== -1 || item.signal === 'WATCH');

    if (isLongIdea && f.ok && f.profitStatus === 'LOSS') {
      addWarningOnce_(item.warnings, 'Latest reported result is loss-making');
    }
    if (isLongIdea && f.ok && f.netIncomeYoYPct != null &&
        f.netIncomeYoYPct < -20) {
      addWarningOnce_(item.warnings, 'Net profit fell ' +
        Math.abs(Math.round(f.netIncomeYoYPct)) + '% YoY');
    }
    if (isLongIdea && info.newsTone === 'NEGATIVE') {
      addWarningOnce_(item.warnings, 'Recent news tone is negative');
    }
  });
}

function pickIntelligenceSymbols_(intradayResults, swingResults) {
  const limit = dashboardIntelligenceLimit_();
  const out = [];
  const seen = {};

  function add(symbol) {
    if (!symbol || seen[symbol] || out.length >= limit) return;
    seen[symbol] = true;
    out.push(symbol);
  }

  (intradayResults || []).forEach(function (r) {
    if (r.signal && (r.signal.indexOf('BUY') !== -1 ||
                     r.signal.indexOf('SELL') !== -1)) add(r.symbol);
  });
  (swingResults || []).forEach(function (r) {
    if (r.signal === 'SWING BUY' || r.signal === 'SWING SELL') add(r.symbol);
  });
  (swingResults || []).forEach(function (r) {
    if (r.signal === 'HOLD' || r.signal === 'WATCH') add(r.symbol);
  });
  (intradayResults || []).forEach(function (r) { add(r.symbol); });
  (swingResults || []).forEach(function (r) { add(r.symbol); });

  return out;
}

function dashboardIntelligenceLimit_() {
  let value = Number(setting('DASHBOARD_INTELLIGENCE_LIMIT',
    CONFIG.INTELLIGENCE_LIMIT));
  if (!isFinite(value)) value = CONFIG.INTELLIGENCE_LIMIT;
  return Math.max(0, Math.min(10, Math.round(value)));
}

function corporateAnnouncementLimit_() {
  let value = Number(setting('CORPORATE_ANNOUNCEMENT_LIMIT',
    CONFIG.CORPORATE_ANNOUNCEMENT_LIMIT || 6));
  if (!isFinite(value)) value = 6;
  return Math.max(0, Math.min(10, Math.round(value)));
}

function fetchFinancialStatusBatch_(symbols, provider, options) {
  options = options || {};
  provider = provider || financialStatusProvider_();

  if (provider.name === 'SCREENER') {
    const screener = fetchScreenerFinancialStatusBatch_(
      symbols, provider, options);
    return fillYahooFinancialFallback_(screener, symbols, 'SCREENER',
      provider.fallbackProvider, options);
  }

  if (provider.name === 'REUTERS') {
    const reuters = fetchReutersFinancialStatusBatch_(symbols, provider);
    return fillYahooFinancialFallback_(reuters, symbols, 'REUTERS',
      provider.fallbackProvider, options);
  }

  return fetchYahooFundamentalsBatch_(symbols, options);
}

function fillYahooFinancialFallback_(primary, symbols, primaryName, fallback,
                                    options) {
  options = options || {};
  primary = primary || {};
  if (String(fallback || '').toUpperCase() !== 'YAHOO') return primary;

  const missing = (symbols || []).filter(function (symbol) {
    return !primary[symbol] || !primary[symbol].ok;
  });
  if (!missing.length) return primary;

  const yahoo = fetchYahooFundamentalsBatch_(missing, options);
  missing.forEach(function (symbol) {
    const prior = primary[symbol];
    if (yahoo[symbol] && yahoo[symbol].ok) {
      yahoo[symbol].fallbackFrom = primaryName;
      yahoo[symbol].primaryError = prior && prior.error;
      primary[symbol] = yahoo[symbol];
    }
  });
  return primary;
}

function fetchScreenerFinancialStatusBatch_(symbols, provider, options) {
  options = options || {};
  const cache = CacheService.getScriptCache();
  const out = {};
  const missing = [];
  provider = provider || financialStatusProvider_();
  const mode = provider.screener && provider.screener.mode
    ? provider.screener.mode : 'CONSOLIDATED';

  (symbols || []).forEach(function (symbol) {
    const key = 'fund_screener_' + mode + '_' + symbol;
    const hit = cache.get(key);
    if (hit) {
      try {
        out[symbol] = JSON.parse(hit);
        return;
      } catch (e) { /* refetch */ }
    }
    missing.push(symbol);
  });

  if (!missing.length) return out;
  if (options.cacheOnly) {
    missing.forEach(function (symbol) {
      out[symbol] = screenerFailure_(symbol,
        'not cached; live Screener refresh skipped');
    });
    return out;
  }

  const primaryRequests = missing.map(function (symbol) {
    return {
      url: screenerUrl_(symbol, mode === 'CONSOLIDATED'),
      method: 'get',
      muteHttpExceptions: true,
      followRedirects: true,
      headers: screenerHeaders_()
    };
  });

  const fallbackSymbols = [];
  try {
    UrlFetchApp.fetchAll(primaryRequests).forEach(function (resp, i) {
      const symbol = missing[i];
      const parsed = parseScreenerFinancialStatus_(
        symbol, resp, primaryRequests[i].url, mode);
      out[symbol] = parsed;
      if (!parsed.ok && mode === 'CONSOLIDATED') fallbackSymbols.push(symbol);
    });
  } catch (e) {
    missing.forEach(function (symbol) {
      out[symbol] = screenerFailure_(symbol, String(e));
      if (mode === 'CONSOLIDATED') fallbackSymbols.push(symbol);
    });
  }

  if (fallbackSymbols.length) {
    const requests = fallbackSymbols.map(function (symbol) {
      return {
        url: screenerUrl_(symbol, false),
        method: 'get',
        muteHttpExceptions: true,
        followRedirects: true,
        headers: screenerHeaders_()
      };
    });
    try {
      UrlFetchApp.fetchAll(requests).forEach(function (resp, i) {
        const symbol = fallbackSymbols[i];
        const parsed = parseScreenerFinancialStatus_(
          symbol, resp, requests[i].url, 'STANDALONE');
        if (parsed.ok) out[symbol] = parsed;
      });
    } catch (e) {
      fallbackSymbols.forEach(function (symbol) {
        if (!out[symbol] || !out[symbol].ok) {
          out[symbol] = screenerFailure_(symbol, String(e));
        }
      });
    }
  }

  missing.forEach(function (symbol) {
    const item = out[symbol] || screenerFailure_(symbol, 'no response');
    try {
      cache.put('fund_screener_' + mode + '_' + symbol,
        JSON.stringify(item), item.ok ? CONFIG.FUNDAMENTAL_CACHE_MINUTES * 60 : 300);
    } catch (e) { /* cache is optional */ }
  });

  return out;
}

function screenerUrl_(symbol, consolidated) {
  return 'https://www.screener.in/company/' +
    encodeURIComponent(cleanSymbol_(symbol)) +
    (consolidated ? '/consolidated/' : '/');
}

function screenerHeaders_() {
  return {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ' +
      'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-IN,en;q=0.9'
  };
}

function screenerFailure_(symbol, msg) {
  return { symbol: symbol, ok: false, provider: 'SCREENER',
    source: 'Screener.in', error: msg };
}

function parseScreenerFinancialStatus_(symbol, resp, url, mode) {
  try {
    if (resp.getResponseCode() !== 200) {
      return screenerFailure_(symbol, 'HTTP ' + resp.getResponseCode());
    }
    return normaliseScreenerFinancialStatus_(
      symbol, resp.getContentText(), url, mode);
  } catch (e) {
    return screenerFailure_(symbol, String(e));
  }
}

function normaliseScreenerFinancialStatus_(symbol, html, url, mode) {
  const rows = parseHtmlRows_(html);
  const revenueRow = findScreenerRow_(rows, ['sales', 'revenue']);
  const netRow = findScreenerRow_(rows, [
    'net profit', 'profit after tax', 'pat'
  ]);
  const epsRow = findScreenerRow_(rows, ['eps in rs', 'eps']);
  const marginRow = findScreenerRow_(rows, ['opm %', 'net margin']);

  const revenueCr = latestNumberFromRow_(revenueRow);
  const netCr = latestNumberFromRow_(netRow);
  const eps = latestNumberFromRow_(epsRow);
  let margin = latestNumberFromRow_(marginRow);

  const revenue = revenueCr != null ? revenueCr * 10000000 : null;
  const netIncome = netCr != null ? netCr * 10000000 : null;
  if (margin == null && revenue && netIncome != null) {
    margin = netIncome / revenue * 100;
  }

  if (revenue == null && netIncome == null && eps == null) {
    return screenerFailure_(symbol, 'no recognised Screener financial rows');
  }

  return {
    symbol: symbol,
    ok: true,
    provider: 'SCREENER',
    source: 'Screener.in',
    sourceUrl: url,
    statementMode: mode,
    latestPeriod: latestPeriodFromRows_(rows, netRow || revenueRow),
    currency: 'INR',
    profitStatus: netIncome != null
      ? (netIncome >= 0 ? 'PROFIT' : 'LOSS') : 'UNKNOWN',
    revenue: revenue,
    netIncome: netIncome,
    dilutedEps: eps != null ? round2_(eps) : null,
    trailingRevenue: null,
    trailingNetIncome: null,
    trailingDilutedEps: null,
    revenueYoYPct: null,
    netIncomeYoYPct: null,
    netMarginPct: margin != null ? round2_(margin) : null,
    trailingProfitStatus: 'UNKNOWN',
    ratios: parseScreenerRatios_(html)
  };
}

function parseHtmlRows_(html) {
  const rows = [];
  const text = String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '');
  const rowRegex = /<tr[\s\S]*?<\/tr>/gi;
  let rowMatch;
  while ((rowMatch = rowRegex.exec(text)) !== null) {
    const cells = [];
    const cellRegex = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi;
    let cellMatch;
    while ((cellMatch = cellRegex.exec(rowMatch[0])) !== null) {
      cells.push(htmlToText_(cellMatch[1]));
    }
    if (cells.length) rows.push(cells);
  }
  return rows;
}

function findScreenerRow_(rows, labels) {
  const wanted = (labels || []).map(normaliseKey_);
  for (let i = 0; i < (rows || []).length; i++) {
    const label = normaliseKey_(rows[i][0]);
    for (let j = 0; j < wanted.length; j++) {
      if (label.indexOf(wanted[j]) !== -1) return rows[i];
    }
  }
  return null;
}

function latestNumberFromRow_(row) {
  if (!row || row.length < 2) return null;
  for (let i = row.length - 1; i >= 1; i--) {
    const n = parseLooseNumber_(row[i]);
    if (n != null) return n;
  }
  return null;
}

function pctChangeFromRow_(row, periodsBack) {
  const values = rowNumbers_(row);
  if (values.length <= periodsBack) return null;
  const current = values[values.length - 1];
  const prior = values[values.length - 1 - periodsBack];
  if (prior == null || prior === 0 || current == null) return null;
  return round2_((current - prior) / Math.abs(prior) * 100);
}

function rowNumbers_(row) {
  return (row || []).slice(1).map(parseLooseNumber_)
    .filter(function (value) { return value != null; });
}

function latestPeriodFromRows_(rows, refRow) {
  if (!refRow || !rows || !rows.length) return '';
  const refIndex = rows.indexOf(refRow);
  for (let i = refIndex - 1; i >= 0; i--) {
    if (rows[i].length === refRow.length) {
      if (normaliseKey_(rows[i][0])) continue;
      for (let j = rows[i].length - 1; j >= 1; j--) {
        if (rows[i][j] && parseLooseNumber_(refRow[j]) != null) {
          return rows[i][j];
        }
      }
    }
  }
  return '';
}

function parseScreenerRatios_(html) {
  const text = htmlToText_(html).replace(/\s+/g, ' ');
  return {
    pe: valueAfterLabel_(text, 'Stock P/E'),
    roce: valueAfterLabel_(text, 'ROCE'),
    roe: valueAfterLabel_(text, 'ROE'),
    debtToEquity: valueAfterLabel_(text, 'Debt to equity'),
    dividendYield: valueAfterLabel_(text, 'Dividend Yield')
  };
}

function valueAfterLabel_(text, label) {
  const re = new RegExp(escapeRegex_(label) +
    '\\s+(-?\\d[\\d,]*(?:\\.\\d+)?)\\s*%?', 'i');
  const match = String(text || '').match(re);
  return match ? parseLooseNumber_(match[1]) : null;
}

function parseLooseNumber_(value) {
  if (value == null) return null;
  const text = String(value).replace(/,/g, '').replace(/%/g, '').trim();
  if (!text || text === '-' || text === '--') return null;
  const match = text.match(/-?\d+(?:\.\d+)?/);
  if (!match) return null;
  const n = Number(match[0]);
  return isFinite(n) ? n : null;
}

function htmlToText_(html) {
  return decodeHtml_(String(html || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim());
}

function decodeHtml_(text) {
  return String(text || '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&#(\d+);/g, function (_, code) {
      return String.fromCharCode(Number(code));
    });
}

function escapeRegex_(text) {
  return String(text || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function fetchYahooFundamentalsBatch_(symbols, options) {
  options = options || {};
  const cache = CacheService.getScriptCache();
  const out = {};
  const missing = [];

  (symbols || []).forEach(function (symbol) {
    const hit = cache.get('fund_yahoo_' + symbol);
    if (hit) {
      try {
        out[symbol] = JSON.parse(hit);
        return;
      } catch (e) { /* refetch */ }
    }
    missing.push(symbol);
  });

  if (!missing.length) return out;
  if (options.cacheOnly) {
    missing.forEach(function (symbol) {
      out[symbol] = { symbol: symbol, ok: false, provider: 'YAHOO',
        source: 'Yahoo fundamentals-timeseries',
        error: 'not cached; live fallback refresh skipped' };
    });
    return out;
  }

  const requests = missing.map(function (symbol) {
    return {
      url: yahooFundamentalsUrl_(symbol),
      method: 'get',
      muteHttpExceptions: true,
      followRedirects: true,
      headers: yahooHeaders_()
    };
  });

  let responses;
  try {
    responses = UrlFetchApp.fetchAll(requests);
  } catch (e) {
    missing.forEach(function (symbol) {
      out[symbol] = { symbol: symbol, ok: false, error: String(e) };
    });
    return out;
  }

  responses.forEach(function (resp, i) {
    const symbol = missing[i];
    const parsed = parseYahooFundamentals_(symbol, resp);
    out[symbol] = parsed;
    try {
      cache.put('fund_yahoo_' + symbol, JSON.stringify(parsed),
        CONFIG.FUNDAMENTAL_CACHE_MINUTES * 60);
    } catch (e) { /* cache is optional */ }
  });

  return out;
}

function financialStatusProvider_() {
  const props = PropertiesService.getScriptProperties();
  let configured = String(setting('FINANCIAL_STATUS_PROVIDER',
    CONFIG.FINANCIAL_STATUS_PROVIDER || 'SCREENER') || 'SCREENER')
    .trim().toUpperCase();
  const fallback = String(setting('FINANCIAL_FALLBACK_PROVIDER',
    CONFIG.FINANCIAL_FALLBACK_PROVIDER || 'YAHOO') || '')
    .trim().toUpperCase();
  const endpoint = String(props.getProperty('REUTERS_FINANCIALS_ENDPOINT') ||
    setting('REUTERS_FINANCIALS_ENDPOINT', '') || '').trim();
  const method = String(props.getProperty('REUTERS_FINANCIALS_METHOD') ||
    setting('REUTERS_FINANCIALS_METHOD', 'GET') || 'GET')
    .trim().toUpperCase();
  const suffix = String(setting('REUTERS_RIC_SUFFIX',
    CONFIG.REUTERS_RIC_SUFFIX || '.NS') || '.NS').trim();
  const screenerMode = String(setting('SCREENER_MODE',
    CONFIG.SCREENER_MODE || 'CONSOLIDATED') || 'CONSOLIDATED')
    .trim().toUpperCase();
  if (configured === 'REUTERS' && !endpoint) configured = 'SCREENER';

  if (configured === 'YAHOO') {
    return {
      name: 'YAHOO',
      label: 'Yahoo Finance',
      fallbackProvider: '',
      screener: { ready: false, mode: screenerMode },
      reuters: { ready: false, endpoint: '', method: method, ricSuffix: suffix }
    };
  }

  if (configured === 'REUTERS') {
    return {
      name: 'REUTERS',
      label: 'Reuters/LSEG',
      fallbackProvider: fallback,
      screener: { ready: false, mode: screenerMode },
      reuters: {
        ready: !!endpoint,
        endpoint: endpoint,
        method: method === 'POST' ? 'POST' : 'GET',
        ricSuffix: suffix,
        hasApiKey: !!props.getProperty('REUTERS_API_KEY'),
        hasBearerToken: !!(props.getProperty('REUTERS_BEARER_TOKEN') ||
          props.getProperty('LSEG_ACCESS_TOKEN'))
      }
    };
  }

  return {
    name: 'SCREENER',
    label: 'Screener.in',
    fallbackProvider: fallback,
    screener: {
      ready: true,
      mode: screenerMode === 'STANDALONE' ? 'STANDALONE' : 'CONSOLIDATED'
    },
    reuters: {
      ready: !!endpoint,
      endpoint: endpoint,
      method: method === 'POST' ? 'POST' : 'GET',
      ricSuffix: suffix,
      hasApiKey: !!props.getProperty('REUTERS_API_KEY'),
      hasBearerToken: !!(props.getProperty('REUTERS_BEARER_TOKEN') ||
        props.getProperty('LSEG_ACCESS_TOKEN'))
    }
  };
}

function fetchReutersFinancialStatusBatch_(symbols, provider) {
  const cache = CacheService.getScriptCache();
  const out = {};
  const missing = [];
  provider = provider || financialStatusProvider_();

  (symbols || []).forEach(function (symbol) {
    const hit = cache.get('fund_reuters_' + symbol);
    if (hit) {
      try {
        out[symbol] = JSON.parse(hit);
        return;
      } catch (e) { /* refetch */ }
    }
    missing.push(symbol);
  });

  if (!missing.length) return out;

  if (!provider.reuters || !provider.reuters.ready) {
    missing.forEach(function (symbol) {
      out[symbol] = {
        symbol: symbol,
        ok: false,
        provider: 'REUTERS',
        source: 'Reuters/LSEG financials',
        configured: false,
        error: 'Reuters/LSEG financials endpoint is not configured'
      };
    });
    return out;
  }

  const requests = missing.map(function (symbol) {
    return reutersFinancialRequest_(symbol, provider);
  });

  let responses;
  try {
    responses = UrlFetchApp.fetchAll(requests);
  } catch (e) {
    missing.forEach(function (symbol) {
      out[symbol] = {
        symbol: symbol,
        ok: false,
        provider: 'REUTERS',
        source: 'Reuters/LSEG financials',
        error: String(e)
      };
    });
    return out;
  }

  responses.forEach(function (resp, i) {
    const symbol = missing[i];
    const parsed = parseReutersFinancialStatus_(symbol, resp);
    out[symbol] = parsed;
    try {
      cache.put('fund_reuters_' + symbol, JSON.stringify(parsed),
        parsed.ok ? CONFIG.FUNDAMENTAL_CACHE_MINUTES * 60 : 300);
    } catch (e) { /* cache is optional */ }
  });

  return out;
}

function reutersFinancialRequest_(symbol, provider) {
  const ric = reutersRic_(symbol, provider);
  const method = provider.reuters.method || 'GET';
  const request = {
    url: reutersFinancialUrl_(provider.reuters.endpoint, symbol, ric),
    method: method.toLowerCase(),
    muteHttpExceptions: true,
    followRedirects: true,
    headers: reutersHeaders_()
  };

  if (method === 'POST') {
    request.contentType = 'application/json';
    request.payload = JSON.stringify({
      symbol: symbol,
      ric: ric,
      fields: [
        'revenue', 'netIncome', 'dilutedEps',
        'revenueYoYPct', 'netIncomeYoYPct', 'netMarginPct'
      ]
    });
  }

  return request;
}

function reutersFinancialUrl_(endpoint, symbol, ric) {
  let url = String(endpoint || '');
  url = url.replace(/\{symbol\}/g, encodeURIComponent(symbol))
           .replace(/\{ric\}/g, encodeURIComponent(ric));

  if (url.indexOf('{') === -1 &&
      url.indexOf('symbol=') === -1 &&
      url.indexOf('ric=') === -1) {
    url += (url.indexOf('?') === -1 ? '?' : '&') +
      'symbol=' + encodeURIComponent(symbol) +
      '&ric=' + encodeURIComponent(ric);
  }
  return url;
}

function reutersHeaders_() {
  const props = PropertiesService.getScriptProperties();
  const headers = {
    'Accept': 'application/json',
    'User-Agent': 'VinayTradeDesk/1.0'
  };
  const bearer = props.getProperty('REUTERS_BEARER_TOKEN') ||
    props.getProperty('LSEG_ACCESS_TOKEN');
  const apiKey = props.getProperty('REUTERS_API_KEY');

  if (bearer) headers.Authorization = 'Bearer ' + bearer;
  if (apiKey) {
    headers['x-api-key'] = apiKey;
    headers['X-API-Key'] = apiKey;
  }
  return headers;
}

function reutersRic_(symbol, provider) {
  const clean = cleanSymbol_(symbol);
  const map = reutersRicMap_();
  if (map[clean]) return map[clean];
  if (clean.indexOf('.') !== -1) return clean;
  const suffix = provider && provider.reuters && provider.reuters.ricSuffix
    ? provider.reuters.ricSuffix : (CONFIG.REUTERS_RIC_SUFFIX || '.NS');
  return clean + suffix;
}

function reutersRicMap_() {
  const text = PropertiesService.getScriptProperties()
    .getProperty('REUTERS_RIC_MAP');
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (e) {
    logLine('WARN', 'REUTERS_RIC_MAP is not valid JSON');
    return {};
  }
}

function parseReutersFinancialStatus_(symbol, resp) {
  const fail = function (msg) {
    return {
      symbol: symbol,
      ok: false,
      provider: 'REUTERS',
      source: 'Reuters/LSEG financials',
      error: msg
    };
  };

  try {
    if (resp.getResponseCode() !== 200) {
      return fail('HTTP ' + resp.getResponseCode());
    }
    const json = JSON.parse(resp.getContentText());
    const normalised = normaliseReutersFinancialStatus_(symbol, json);
    if (!normalised.ok) return fail(normalised.error || 'no financial values');
    return normalised;
  } catch (e) {
    return fail(String(e));
  }
}

function normaliseReutersFinancialStatus_(symbol, json) {
  const revenue = numericReutersField_(json, REUTERS_FIELD_ALIASES_.revenue);
  const netIncome = numericReutersField_(json,
    REUTERS_FIELD_ALIASES_.netIncome);
  const dilutedEps = numericReutersField_(json,
    REUTERS_FIELD_ALIASES_.dilutedEps);
  const revenueYoY = numericReutersField_(json,
    REUTERS_FIELD_ALIASES_.revenueYoYPct);
  const netIncomeYoY = numericReutersField_(json,
    REUTERS_FIELD_ALIASES_.netIncomeYoYPct);
  let netMargin = numericReutersField_(json,
    REUTERS_FIELD_ALIASES_.netMarginPct);
  const latestPeriod = textReutersField_(json,
    REUTERS_FIELD_ALIASES_.latestPeriod);
  const currency = textReutersField_(json,
    REUTERS_FIELD_ALIASES_.currency) || 'INR';

  if (netMargin == null && netIncome != null && revenue) {
    netMargin = round2_(netIncome / revenue * 100);
  }

  if (revenue == null && netIncome == null && dilutedEps == null) {
    return { ok: false, error: 'no recognised Reuters/LSEG financial fields' };
  }

  return {
    symbol: symbol,
    ok: true,
    provider: 'REUTERS',
    source: 'Reuters/LSEG financials',
    latestPeriod: latestPeriod || '',
    currency: currency,
    profitStatus: netIncome != null
      ? (netIncome >= 0 ? 'PROFIT' : 'LOSS') : 'UNKNOWN',
    revenue: revenue,
    netIncome: netIncome,
    dilutedEps: dilutedEps != null ? round2_(dilutedEps) : null,
    trailingRevenue: null,
    trailingNetIncome: null,
    trailingDilutedEps: null,
    revenueYoYPct: revenueYoY != null ? round2_(revenueYoY) : null,
    netIncomeYoYPct: netIncomeYoY != null ? round2_(netIncomeYoY) : null,
    netMarginPct: netMargin != null ? round2_(netMargin) : null,
    trailingProfitStatus: 'UNKNOWN'
  };
}

function numericReutersField_(root, aliases) {
  return toNumber_(findReutersField_(root, aliases));
}

function textReutersField_(root, aliases) {
  const value = scalarValue_(findReutersField_(root, aliases));
  return value == null ? '' : String(value);
}

function findReutersField_(root, aliases) {
  const aliasMap = {};
  (aliases || []).forEach(function (alias) {
    aliasMap[normaliseKey_(alias)] = true;
  });

  const queue = [{ value: root, depth: 0 }];
  let inspected = 0;
  while (queue.length && inspected < 1200) {
    const item = queue.shift();
    const value = item.value;
    inspected++;

    if (value == null || item.depth > 8) continue;
    if (Array.isArray(value)) {
      value.forEach(function (entry) {
        queue.push({ value: entry, depth: item.depth + 1 });
      });
      continue;
    }
    if (typeof value !== 'object') continue;

    const rowName = firstPresent_(value, [
      'field', 'Field', 'name', 'Name', 'code', 'Code',
      'dataItem', 'Data Item', 'mnemonic', 'Mnemonic'
    ]);
    if (rowName != null && aliasMap[normaliseKey_(rowName)]) {
      const rowValue = firstPresent_(value, [
        'value', 'Value', 'raw', 'Raw', 'reportedValue',
        'Reported Value', 'fieldValue', 'Field Value'
      ]);
      if (rowValue != null) return rowValue;
    }

    Object.keys(value).forEach(function (key) {
      if (aliasMap[normaliseKey_(key)]) {
        queue.unshift({ value: { __matchedValue: value[key] },
          depth: item.depth + 1 });
      } else if (key === '__matchedValue') {
        queue.unshift({ value: value[key], depth: item.depth + 1 });
      } else {
        queue.push({ value: value[key], depth: item.depth + 1 });
      }
    });

    if (Object.prototype.hasOwnProperty.call(value, '__matchedValue')) {
      return value.__matchedValue;
    }
  }
  return null;
}

function firstPresent_(obj, keys) {
  for (let i = 0; i < keys.length; i++) {
    if (Object.prototype.hasOwnProperty.call(obj, keys[i]) &&
        obj[keys[i]] != null) {
      return obj[keys[i]];
    }
  }
  return null;
}

function scalarValue_(value) {
  if (value == null) return null;
  if (typeof value !== 'object') return value;
  if (value.raw != null) return value.raw;
  if (value.value != null) return scalarValue_(value.value);
  if (value.reportedValue != null) return scalarValue_(value.reportedValue);
  if (value.displayValue != null) return value.displayValue;
  if (value.formatted != null) return value.formatted;
  return null;
}

function toNumber_(value) {
  const scalar = scalarValue_(value);
  if (scalar == null || scalar === '') return null;
  if (typeof scalar === 'number') return isFinite(scalar) ? scalar : null;

  const text = String(scalar).replace(/,/g, '').trim();
  if (!text) return null;

  let multiplier = 1;
  const lower = text.toLowerCase();
  if (lower.indexOf('crore') !== -1 || /\bcr\b/.test(lower)) {
    multiplier = 10000000;
  } else if (lower.indexOf('lakh') !== -1 || lower.indexOf('lac') !== -1 ||
             /\bl\b/.test(lower)) {
    multiplier = 100000;
  } else if (lower.indexOf('billion') !== -1 || /\bbn\b/.test(lower) ||
             /\bb\b/.test(lower)) {
    multiplier = 1000000000;
  } else if (lower.indexOf('million') !== -1 || /\bmn\b/.test(lower) ||
             /\bm\b/.test(lower)) {
    multiplier = 1000000;
  }

  const match = text.replace(/[₹$€£%]/g, '').match(/-?\d+(\.\d+)?/);
  if (!match) return null;
  return Number(match[0]) * multiplier;
}

function normaliseKey_(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function fetchCompanyNewsBatch_(symbols, intradayResults, swingResults,
                                options) {
  options = options || {};
  const cache = CacheService.getScriptCache();
  const names = intelligenceNameMap_(intradayResults, swingResults);
  const out = {};
  const missing = [];
  const provider = String(setting('NEWS_PROVIDER',
    CONFIG.NEWS_PROVIDER || 'GOOGLE_NEWS') || 'GOOGLE_NEWS')
    .trim().toUpperCase();

  (symbols || []).forEach(function (symbol) {
    const hit = cache.get('news_' + provider + '_' + symbol);
    if (hit) {
      try {
        out[symbol] = JSON.parse(hit);
        return;
      } catch (e) { /* refetch */ }
    }
    missing.push(symbol);
  });

  if (!missing.length) return out;
  if (options.cacheOnly) {
    missing.forEach(function (symbol) {
      out[symbol] = googleNewsFailure_(symbol,
        'not cached; live Google News refresh skipped');
    });
    return out;
  }

  const pairs = [];
  missing.forEach(function (symbol) {
    buildGoogleNewsQueries_(symbol, names[symbol] || symbol)
      .forEach(function (query) {
        pairs.push({
          symbol: symbol,
          request: {
            url: googleNewsUrl_(query.query),
            method: 'get',
            muteHttpExceptions: true,
            followRedirects: true,
            headers: googleNewsHeaders_()
          }
        });
      });
  });

  let responses;
  try {
    responses = UrlFetchApp.fetchAll(pairs.map(function (pair) {
      return pair.request;
    }));
  } catch (e) {
    missing.forEach(function (symbol) {
      out[symbol] = googleNewsFailure_(symbol, String(e));
    });
    return out;
  }

  const merged = {};
  responses.forEach(function (resp, i) {
    const symbol = pairs[i].symbol;
    if (!merged[symbol]) {
      merged[symbol] = {
        symbol: symbol,
        ok: true,
        provider: 'GOOGLE_NEWS_RSS',
        source: 'Google News RSS',
        items: [],
        errors: []
      };
    }
    const parsed = parseGoogleNewsRss_(symbol, resp);
    if (parsed.ok) {
      merged[symbol].items = merged[symbol].items.concat(parsed.items || []);
    } else {
      merged[symbol].errors.push(parsed.error || 'news query failed');
    }
  });

  missing.forEach(function (symbol) {
    const item = merged[symbol] || googleNewsFailure_(symbol, 'no response');
    item.items = dedupeNewsItems_(item.items || []).slice(0, 5);
    item.ok = item.items.length > 0 || !item.errors || !item.errors.length;
    if (!item.ok && item.errors && item.errors.length) {
      item.error = item.errors.slice(0, 2).join(' | ');
    }
    out[symbol] = item;
    try {
      cache.put('news_' + provider + '_' + symbol, JSON.stringify(item),
        CONFIG.NEWS_CACHE_MINUTES * 60);
    } catch (e) { /* cache is optional */ }
  });

  return out;
}

function buildGoogleNewsQueries_(symbol, name) {
  const days = googleNewsLookbackDays_();
  const cleanName = String(name || symbol)
    .replace(/\b(limited|ltd|company|industries)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return [
    { query: '"' + cleanName + '" ' + symbol +
      ' NSE BSE stock results Moneycontrol "Economic Times" when:' + days + 'd' }
  ];
}

function googleNewsLookbackDays_() {
  let days = Number(setting('GOOGLE_NEWS_DAYS',
    CONFIG.GOOGLE_NEWS_DAYS || 7));
  if (!isFinite(days)) days = 7;
  return Math.max(1, Math.min(30, Math.round(days)));
}

function googleNewsUrl_(query) {
  return 'https://news.google.com/rss/search?q=' +
    encodeURIComponent(query) + '&hl=en-IN&gl=IN&ceid=IN:en';
}

function googleNewsHeaders_() {
  return {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ' +
      'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36',
    'Accept': 'application/rss+xml,application/xml,text/xml,*/*',
    'Accept-Language': 'en-IN,en;q=0.9'
  };
}

function parseGoogleNewsRss_(symbol, resp) {
  const fail = function (msg) {
    return googleNewsFailure_(symbol, msg);
  };

  try {
    if (resp.getResponseCode() !== 200) {
      return fail('HTTP ' + resp.getResponseCode());
    }
    const doc = XmlService.parse(resp.getContentText());
    const root = doc.getRootElement();
    const channel = root.getChild('channel');
    if (!channel) return fail('missing RSS channel');

    const items = channel.getChildren('item').map(function (item) {
      const publishedText = childText_(item, 'pubDate');
      const published = publishedText ? new Date(publishedText) : null;
      return {
        title: childText_(item, 'title'),
        publisher: childText_(item, 'source'),
        link: childText_(item, 'link'),
        publishedAt: published && !isNaN(published.getTime())
          ? formatDateTimeIST_(published) : '',
        ageHours: published && !isNaN(published.getTime())
          ? Math.max(0, Math.round((new Date().getTime() -
            published.getTime()) / 3600000)) : null
      };
    }).filter(function (item) {
      return !!item.title;
    });

    return {
      symbol: symbol,
      ok: true,
      provider: 'GOOGLE_NEWS_RSS',
      source: 'Google News RSS',
      items: items
    };
  } catch (e) {
    return fail(String(e));
  }
}

function googleNewsFailure_(symbol, msg) {
  return { symbol: symbol, ok: false, provider: 'GOOGLE_NEWS_RSS',
    source: 'Google News RSS', error: msg, items: [] };
}

function childText_(element, name) {
  const child = element && element.getChild(name);
  return child ? String(child.getText() || '').trim() : '';
}

function dedupeNewsItems_(items) {
  const seen = {};
  const out = [];
  (items || []).forEach(function (item) {
    const key = normaliseKey_(item.title) || item.link;
    if (!key || seen[key]) return;
    seen[key] = true;
    out.push(item);
  });
  out.sort(function (a, b) {
    return Number(a.ageHours == null ? 999999 : a.ageHours) -
      Number(b.ageHours == null ? 999999 : b.ageHours);
  });
  return out;
}

function fetchCorporateAnnouncementsBatch_(symbols, options) {
  options = options || {};
  const cache = CacheService.getScriptCache();
  const out = {};
  const missing = [];

  (symbols || []).forEach(function (symbol) {
    const hit = cache.get('corp_nse_' + symbol);
    if (hit) {
      try {
        out[symbol] = JSON.parse(hit);
        return;
      } catch (e) { /* refetch */ }
    }
    missing.push(symbol);
  });

  if (!missing.length) return out;
  if (options.cacheOnly) {
    missing.forEach(function (symbol) {
      out[symbol] = nseAnnouncementsFailure_(symbol,
        'not cached; live NSE announcement refresh skipped');
    });
    return out;
  }

  const cookie = nseCookie_();
  const requests = missing.map(function (symbol) {
    return {
      url: nseCorporateAnnouncementUrl_(symbol),
      method: 'get',
      muteHttpExceptions: true,
      followRedirects: true,
      headers: nseCorporateHeaders_(cookie, symbol)
    };
  });

  let responses;
  try {
    responses = UrlFetchApp.fetchAll(requests);
  } catch (e) {
    missing.forEach(function (symbol) {
      out[symbol] = nseAnnouncementsFailure_(symbol, String(e));
    });
    return out;
  }

  responses.forEach(function (resp, i) {
    const symbol = missing[i];
    const parsed = parseNseCorporateAnnouncements_(symbol, resp);
    out[symbol] = parsed;
    try {
      cache.put('corp_nse_' + symbol, JSON.stringify(parsed),
        CONFIG.NEWS_CACHE_MINUTES * 60);
    } catch (e) { /* cache is optional */ }
  });

  return out;
}

function nseCorporateAnnouncementUrl_(symbol) {
  return 'https://www.nseindia.com/api/corporate-announcements?index=equities&symbol=' +
    encodeURIComponent(cleanSymbol_(symbol));
}

function nseCorporateHeaders_(cookie, symbol) {
  const headers = nseHeaders_(cookie, symbol);
  headers.Referer = 'https://www.nseindia.com/companies-listing/' +
    'corporate-filings-announcements?symbol=' +
    encodeURIComponent(cleanSymbol_(symbol)) + '&tabIndex=equity';
  return headers;
}

function parseNseCorporateAnnouncements_(symbol, resp) {
  const fail = function (msg) {
    return nseAnnouncementsFailure_(symbol, msg);
  };

  try {
    if (resp.getResponseCode() !== 200) {
      return fail('HTTP ' + resp.getResponseCode());
    }
    const json = JSON.parse(resp.getContentText());
    const rows = Array.isArray(json) ? json : (json.data || json.rows || []);
    const items = rows.slice(0, 6).map(function (row) {
      const title = String(row.desc || row.subject || row.attchmntText ||
        row.details || '').trim();
      const published = String(row.an_dt || row.broadcastDate ||
        row.exchdisstime || row.sort_date || '').trim();
      const link = String(row.attchmntFile || row.attachment || '').trim();
      return {
        title: title,
        category: String(row.subject || row.cat || row.smIndustry || '').trim(),
        publisher: 'NSE',
        link: link,
        publishedAt: published
      };
    }).filter(function (item) {
      return !!item.title;
    });

    return {
      symbol: symbol,
      ok: true,
      provider: 'NSE_PUBLIC',
      source: 'NSE corporate announcements',
      items: items.slice(0, 3)
    };
  } catch (e) {
    return fail(String(e));
  }
}

function nseAnnouncementsFailure_(symbol, msg) {
  return { symbol: symbol, ok: false, provider: 'NSE_PUBLIC',
    source: 'NSE corporate announcements', error: msg, items: [] };
}

function yahooFundamentalsUrl_(symbol) {
  const ticker = YahooProvider_.ticker(symbol);
  const period2 = Math.floor(new Date().getTime() / 1000) + 86400;
  const period1 = period2 - 86400 * 365 * 3;
  return 'https://query1.finance.yahoo.com/ws/fundamentals-timeseries/v1/' +
    'finance/timeseries/' + encodeURIComponent(ticker) +
    '?lang=en-US&region=IN' +
    '&symbol=' + encodeURIComponent(ticker) +
    '&padTimeSeries=true' +
    '&type=' + encodeURIComponent(FUNDAMENTAL_TYPES_.join(',')) +
    '&merge=false' +
    '&period1=' + period1 +
    '&period2=' + period2 +
    '&corsDomain=finance.yahoo.com';
}

function yahooNewsUrl_(symbol, name) {
  const ticker = YahooProvider_.ticker(symbol);
  const query = ticker + ' ' + name;
  return 'https://query1.finance.yahoo.com/v1/finance/search?q=' +
    encodeURIComponent(query) +
    '&quotesCount=0&newsCount=4&lang=en-US&region=IN';
}

function yahooHeaders_() {
  return {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ' +
                  'AppleWebKit/537.36 (KHTML, like Gecko) ' +
                  'Chrome/122.0 Safari/537.36',
    'Accept': 'application/json,text/plain,*/*',
    'Accept-Language': 'en-IN,en;q=0.9'
  };
}

function parseYahooFundamentals_(symbol, resp) {
  const fail = function (msg) {
    return { symbol: symbol, ok: false, provider: 'YAHOO',
      source: 'Yahoo fundamentals-timeseries', error: msg };
  };

  try {
    if (resp.getResponseCode() !== 200) {
      return fail('HTTP ' + resp.getResponseCode());
    }

    const json = JSON.parse(resp.getContentText());
    const ts = json && json.timeseries;
    if (!ts || ts.error) {
      return fail(ts && ts.error ? (ts.error.description || ts.error.code) :
        'empty timeseries');
    }

    const result = ts.result || [];
    const series = {};
    result.forEach(function (row) {
      FUNDAMENTAL_TYPES_.forEach(function (key) {
        if (Array.isArray(row[key]) && row[key].length) {
          series[key] = row[key].map(normaliseReportedValue_)
            .filter(function (x) { return !!x; })
            .sort(function (a, b) {
              return new Date(a.date).getTime() - new Date(b.date).getTime();
            });
        }
      });
    });

    const revenueSeries = firstSeries_(series, [
      'quarterlyTotalRevenue', 'quarterlyOperatingRevenue'
    ]);
    const netSeries = firstSeries_(series, [
      'quarterlyNetIncome',
      'quarterlyNetIncomeCommonStockholders',
      'quarterlyNetIncomeFromContinuingOperationNetMinorityInterest'
    ]);
    const epsSeries = firstSeries_(series, ['quarterlyDilutedEPS']);
    const trailingRevenueSeries = firstSeries_(series, ['trailingTotalRevenue']);
    const trailingNetSeries = firstSeries_(series, ['trailingNetIncome']);
    const trailingEpsSeries = firstSeries_(series, ['trailingDilutedEPS']);

    const revenue = latestValue_(revenueSeries);
    const net = latestValue_(netSeries);
    const eps = latestValue_(epsSeries);
    const trailingRevenue = latestValue_(trailingRevenueSeries);
    const trailingNet = latestValue_(trailingNetSeries);
    const trailingEps = latestValue_(trailingEpsSeries);

    if (!revenue && !net && !trailingRevenue && !trailingNet) {
      return fail('no reported values');
    }

    const netRef = net || trailingNet;
    const revenueRef = revenue || trailingRevenue;
    const periodRef = net || revenue || trailingNet || trailingRevenue;

    return {
      symbol: symbol,
      ok: true,
      provider: 'YAHOO',
      source: 'Yahoo fundamentals-timeseries',
      latestPeriod: periodRef ? periodRef.date : '',
      currency: (periodRef && periodRef.currency) || 'INR',
      profitStatus: netRef
        ? (netRef.value >= 0 ? 'PROFIT' : 'LOSS') : 'UNKNOWN',
      revenue: revenue ? revenue.value : null,
      netIncome: net ? net.value : null,
      dilutedEps: eps ? round2_(eps.value) : null,
      trailingRevenue: trailingRevenue ? trailingRevenue.value : null,
      trailingNetIncome: trailingNet ? trailingNet.value : null,
      trailingDilutedEps: trailingEps ? round2_(trailingEps.value) : null,
      revenueYoYPct: pctChangeYoY_(revenueSeries),
      netIncomeYoYPct: pctChangeYoY_(netSeries),
      netMarginPct: net && revenue && revenue.value
        ? round2_(net.value / revenue.value * 100) : null,
      trailingProfitStatus: trailingNet
        ? (trailingNet.value >= 0 ? 'PROFIT' : 'LOSS') : 'UNKNOWN'
    };
  } catch (e) {
    return fail(String(e));
  }
}

function parseYahooNews_(symbol, resp) {
  const fail = function (msg) {
    return { symbol: symbol, ok: false, error: msg, items: [] };
  };

  try {
    if (resp.getResponseCode() !== 200) {
      return fail('HTTP ' + resp.getResponseCode());
    }
    const json = JSON.parse(resp.getContentText());
    const items = (json.news || []).slice(0, 4).map(function (n) {
      const published = n.providerPublishTime
        ? new Date(n.providerPublishTime * 1000) : null;
      return {
        title: String(n.title || '').trim(),
        publisher: String(n.publisher || '').trim(),
        link: String(n.link || '').trim(),
        publishedAt: published ? formatDateTimeIST_(published) : '',
        ageHours: published
          ? Math.max(0, Math.round((new Date().getTime() -
            published.getTime()) / 3600000)) : null
      };
    }).filter(function (n) { return !!n.title; });
    return { symbol: symbol, ok: true, items: items };
  } catch (e) {
    return fail(String(e));
  }
}

function normaliseReportedValue_(item) {
  if (!item || !item.reportedValue ||
      item.reportedValue.raw == null || !item.asOfDate) return null;
  const raw = Number(item.reportedValue.raw);
  if (!isFinite(raw)) return null;
  return {
    date: item.asOfDate,
    value: raw,
    currency: item.currencyCode || 'INR'
  };
}

function firstSeries_(map, keys) {
  for (let i = 0; i < keys.length; i++) {
    if (map[keys[i]] && map[keys[i]].length) return map[keys[i]];
  }
  return [];
}

function latestValue_(series) {
  return series && series.length ? series[series.length - 1] : null;
}

function pctChangeYoY_(series) {
  if (!series || series.length < 5) return null;
  const current = series[series.length - 1];
  const yearAgo = series[series.length - 5];
  if (!current || !yearAgo || yearAgo.value === 0) return null;
  return round2_((current.value - yearAgo.value) /
    Math.abs(yearAgo.value) * 100);
}

function classifyNewsTone_(items) {
  let score = 0;
  (items || []).forEach(function (item) {
    const title = String(item.title || '').toLowerCase();
    NEWS_POSITIVE_WORDS_.forEach(function (word) {
      if (title.indexOf(word) !== -1) score++;
    });
    NEWS_NEGATIVE_WORDS_.forEach(function (word) {
      if (title.indexOf(word) !== -1) score--;
    });
  });
  if (score >= 2) return 'POSITIVE';
  if (score <= -2) return 'NEGATIVE';
  return 'NEUTRAL';
}

function classifyNewsSentimentBatch_(symbols, newsBySymbol, options) {
  options = options || {};
  const provider = sentimentProvider_();
  const cache = CacheService.getScriptCache();
  const out = {};
  const missing = [];

  (symbols || []).forEach(function (symbol) {
    const items = (newsBySymbol && newsBySymbol[symbol] &&
      newsBySymbol[symbol].items) || [];
    if (!items.length || provider.name !== 'GEMINI' || !provider.ready) {
      out[symbol] = keywordSentimentResult_(symbol, items,
        provider.ready ? 'Keyword headline scan' :
          'Gemini API key not configured');
      return;
    }

    const key = sentimentCacheKey_(symbol, items);
    const hit = cache.get(key);
    if (hit) {
      try {
        out[symbol] = JSON.parse(hit);
        return;
      } catch (e) { /* refetch */ }
    }
    if (options.cacheOnly) {
      out[symbol] = keywordSentimentResult_(symbol, items,
        'Live Gemini sentiment skipped on dashboard load');
      return;
    }
    missing.push({ symbol: symbol, items: items, cacheKey: key });
  });

  if (!missing.length) return out;

  try {
    const resp = UrlFetchApp.fetch(geminiSentimentUrl_(provider), {
      method: 'post',
      contentType: 'application/json',
      muteHttpExceptions: true,
      payload: JSON.stringify({
        contents: [{
          parts: [{ text: buildGeminiSentimentPrompt_(missing) }]
        }],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: 'application/json'
        }
      })
    });

    if (resp.getResponseCode() !== 200) {
      throw new Error('Gemini HTTP ' + resp.getResponseCode());
    }

    const parsed = parseGeminiSentimentMap_(
      geminiResponseText_(JSON.parse(resp.getContentText())));
    missing.forEach(function (row) {
      const item = parsed[row.symbol];
      out[row.symbol] = item || keywordSentimentResult_(
        row.symbol, row.items, 'Gemini returned no classification');
      try {
        cache.put(row.cacheKey, JSON.stringify(out[row.symbol]),
          CONFIG.NEWS_CACHE_MINUTES * 60);
      } catch (e) { /* cache is optional */ }
    });
  } catch (e) {
    missing.forEach(function (row) {
      out[row.symbol] = keywordSentimentResult_(
        row.symbol, row.items, 'Gemini failed: ' + String(e).slice(0, 120));
    });
  }

  return out;
}

function sentimentProvider_() {
  const props = PropertiesService.getScriptProperties();
  const configured = String(setting('SENTIMENT_PROVIDER',
    CONFIG.SENTIMENT_PROVIDER || 'GEMINI') || 'GEMINI')
    .trim().toUpperCase();
  const model = String(setting('GEMINI_MODEL',
    CONFIG.GEMINI_MODEL || 'gemini-2.0-flash') || 'gemini-2.0-flash')
    .trim();
  const apiKey = props.getProperty('GEMINI_API_KEY') || '';
  return {
    name: configured,
    label: configured === 'GEMINI' ? 'Google Gemini' : 'Keyword scan',
    ready: configured === 'GEMINI' && !!apiKey,
    model: model,
    apiKey: apiKey
  };
}

function keywordSentimentResult_(symbol, items, reason) {
  return {
    symbol: symbol,
    provider: 'KEYWORD',
    tone: classifyNewsTone_(items || []),
    confidence: items && items.length ? 0.45 : 0,
    reason: reason || 'Keyword headline scan'
  };
}

function sentimentCacheKey_(symbol, items) {
  const text = symbol + '|' + (items || []).slice(0, 5).map(function (item) {
    return item.title || '';
  }).join('|');
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,
    text);
  return 'sent_gemini_' + symbol + '_' +
    Utilities.base64EncodeWebSafe(digest).slice(0, 32);
}

function geminiSentimentUrl_(provider) {
  const model = String(provider.model || 'gemini-2.0-flash')
    .replace(/^models\//, '');
  return 'https://generativelanguage.googleapis.com/v1beta/models/' +
    encodeURIComponent(model) + ':generateContent?key=' +
    encodeURIComponent(provider.apiKey);
}

function buildGeminiSentimentPrompt_(rows) {
  const payload = rows.map(function (row) {
    return {
      symbol: row.symbol,
      headlines: row.items.slice(0, 4).map(function (item) {
        return [item.title, item.publisher].filter(Boolean).join(' - ');
      })
    };
  });

  return 'Classify recent Indian equity news sentiment for each NSE stock. ' +
    'Use POSITIVE, NEGATIVE, or NEUTRAL. Focus on likely impact on the ' +
    'listed company, not general market direction. Do not give trade advice. ' +
    'Return only JSON array items with symbol, tone, confidence, reason. ' +
    JSON.stringify(payload);
}

function geminiResponseText_(json) {
  const candidates = json && json.candidates;
  const parts = candidates && candidates[0] && candidates[0].content &&
    candidates[0].content.parts;
  if (!parts || !parts.length) return '';
  return parts.map(function (part) {
    return part.text || '';
  }).join('\n');
}

function parseGeminiSentimentMap_(text) {
  const out = {};
  const jsonText = extractJsonText_(text);
  if (!jsonText) return out;
  const parsed = JSON.parse(jsonText);
  const rows = Array.isArray(parsed) ? parsed :
    (parsed.results || parsed.sentiment || []);
  rows.forEach(function (row) {
    const symbol = cleanSymbol_(row.symbol);
    if (!symbol) return;
    const confidence = Number(row.confidence);
    out[symbol] = {
      symbol: symbol,
      provider: 'GEMINI',
      tone: normaliseSentimentTone_(row.tone),
      confidence: row.confidence == null || !isFinite(confidence) ? null :
        Math.max(0, Math.min(1, confidence)),
      reason: String(row.reason || '').slice(0, 140)
    };
  });
  return out;
}

function extractJsonText_(text) {
  const raw = String(text || '').trim()
    .replace(/^```(?:json)?/i, '')
    .replace(/```$/i, '')
    .trim();
  if (!raw) return '';
  const arrayStart = raw.indexOf('[');
  const arrayEnd = raw.lastIndexOf(']');
  if (arrayStart !== -1 && arrayEnd > arrayStart) {
    return raw.slice(arrayStart, arrayEnd + 1);
  }
  const objectStart = raw.indexOf('{');
  const objectEnd = raw.lastIndexOf('}');
  return objectStart !== -1 && objectEnd > objectStart
    ? raw.slice(objectStart, objectEnd + 1) : '';
}

function normaliseSentimentTone_(tone) {
  const value = String(tone || '').trim().toUpperCase();
  if (value === 'POSITIVE' || value === 'NEGATIVE') return value;
  return 'NEUTRAL';
}

function intelligenceNameMap_(intradayResults, swingResults) {
  const names = {};
  (intradayResults || []).concat(swingResults || []).forEach(function (r) {
    if (r && r.symbol && r.name) names[r.symbol] = r.name;
  });
  return names;
}

function addWarningOnce_(warnings, text) {
  if (warnings.indexOf(text) === -1) warnings.push(text);
}

function testFinancialStatusProvider() {
  const provider = financialStatusProvider_();
  const sentiment = sentimentProvider_();
  const result = fetchFinancialStatusBatch_(['TCS'], provider);
  const item = result.TCS || {};
  const lines = [
    'Selected financial status provider: ' + provider.label,
    provider.name === 'SCREENER'
      ? ('Screener mode: ' +
         ((provider.screener && provider.screener.mode) || 'CONSOLIDATED'))
      : (provider.name === 'REUTERS'
      ? ('Reuters/LSEG endpoint configured: ' +
         (provider.reuters.ready ? 'YES' : 'NO'))
      : 'Using Yahoo Finance financials'),
    'Fallback provider: ' + (provider.fallbackProvider || 'none'),
    'Sentiment provider: ' + sentiment.label +
      (sentiment.name === 'GEMINI'
        ? (' (API key configured: ' + (sentiment.ready ? 'YES' : 'NO') + ')')
        : ''),
    '',
    'TCS: ' + (item.ok
      ? ((item.provider || 'UNKNOWN') + ' ' +
         (item.profitStatus || 'UNKNOWN') +
         ', revenue ' + (item.revenue == null ? '-' : item.revenue) +
         ', net income ' + (item.netIncome == null ? '-' : item.netIncome))
      : ('FAILED - ' + (item.error || 'unknown error')))
  ];
  const report = lines.join('\n');
  Logger.log(report);
  return report;
}
