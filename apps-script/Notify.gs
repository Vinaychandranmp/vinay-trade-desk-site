/**
 * Notify.gs — gets trade alerts to your phone.
 *
 * Every alert goes to each channel that is set up (any combination):
 *
 *   Push      Firebase Cloud Messaging to the installed web app. Needs the
 *             FCM_SERVICE_ACCOUNT Script Property (menu: Connect Firebase
 *             push) and at least one phone that tapped "Enable phone alerts".
 *   Telegram  A message from your own bot. Needs TELEGRAM_BOT_TOKEN and
 *             TELEGRAM_CHAT_ID (menu: Connect Telegram alerts).
 *   Email     Gmail to ALERT_EMAIL (or your account). On by default; turn
 *             off with TRADE_ALERT_EMAIL = FALSE in Settings.
 *
 * Secrets live only in Script Properties, never in the sheet or website.
 */

/**
 * @param {{title: string, body: string, tag: string, kind?: string}} message
 * @return {{delivered: boolean, attempted: number, results: Object}}
 */
function notifyPhone_(message) {
  const channels = [
    ['push', sendPushAlert_],
    ['telegram', sendTelegramAlert_],
    ['email', sendEmailAlert_]
  ];
  const results = {};
  let attempted = 0;
  let delivered = 0;

  channels.forEach(function (channel) {
    let result;
    try {
      result = channel[1](message);
    } catch (e) {
      result = { configured: true, ok: false, error: dashboardErrorText_(e) };
    }
    results[channel[0]] = result;
    if (result.configured) {
      attempted++;
      if (result.ok) delivered++;
      else logLine('WARN', 'Alert via ' + channel[0] + ' failed: ' + result.error);
    }
  });

  return { delivered: delivered > 0, attempted: attempted, results: results };
}

function alertChannelStatus_() {
  const props = PropertiesService.getScriptProperties();
  return {
    push: {
      configured: !!fcmServiceAccount_(),
      devices: pushDevices_().map(function (d) {
        return { label: d.label || 'Device', addedAt: d.addedAt || '',
                 tokenTail: String(d.token || '').slice(-12) };
      })
    },
    telegram: {
      configured: !!(props.getProperty('TELEGRAM_BOT_TOKEN') &&
                     props.getProperty('TELEGRAM_CHAT_ID'))
    },
    email: {
      enabled: setting('TRADE_ALERT_EMAIL', true) !== false
    }
  };
}

// =====================================================================
// API actions
// =====================================================================

function api_registerPush_(body) {
  const token = String(body.token || '').trim();
  if (token.length < 20 || token.length > 4096 || /\s/.test(token)) {
    return { ok: false, error: 'The browser returned an invalid push token.' };
  }
  const link = String(body.link || '').trim();
  if (link && !/^https:\/\/[^\/\s]+\/\S*$/.test(link) &&
      !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/\S*$/.test(link)) {
    return { ok: false, error: 'The app link must be an https:// address.' };
  }
  const label = String(body.label || 'Device').trim().slice(0, 60);

  withScriptLock_(function () {
    const devices = pushDevices_().filter(function (d) { return d.token !== token; });
    devices.push({ token: token, link: link, label: label, addedAt: istLabel_(new Date()) });
    savePushDevices_(devices);
  });
  logLine('INFO', 'Push device registered: ' + label);
  return { ok: true, alerts: alertChannelStatus_() };
}

function api_unregisterPush_(body) {
  const token = String(body.token || '').trim();
  withScriptLock_(function () { removePushTokens_([token]); });
  return { ok: true, alerts: alertChannelStatus_() };
}

function api_testAlert_() {
  const delivery = notifyPhone_({
    title: '✅ Test alert from Trade Desk',
    body: 'Phone alerts are working. You will get an alert like this when ' +
      'one of your trades reaches its target or stop loss.',
    tag: 'test-' + Date.now(),
    kind: 'TEST'
  });
  return {
    ok: true,
    delivered: delivery.delivered,
    attempted: delivery.attempted,
    results: delivery.results,
    alerts: alertChannelStatus_()
  };
}

// =====================================================================
// Push (Firebase Cloud Messaging HTTP v1)
// =====================================================================

function fcmServiceAccount_() {
  seedSecretProperties_();
  const raw = PropertiesService.getScriptProperties().getProperty('FCM_SERVICE_ACCOUNT');
  if (!raw) return null;
  try {
    const sa = JSON.parse(raw);
    if (!sa.client_email || !sa.private_key || !sa.project_id) return null;
    sa.private_key = String(sa.private_key).replace(/\\n/g, '\n');
    return sa;
  } catch (e) {
    return null;
  }
}

/** Validates and stores the service-account JSON downloaded from Firebase. */
function saveFcmServiceAccount_(raw) {
  let sa;
  try {
    sa = JSON.parse(String(raw || '').trim());
  } catch (e) {
    throw new Error('That is not valid JSON. Paste the whole contents of the ' +
      'downloaded service-account .json file.');
  }
  if (!sa || sa.type !== 'service_account' || !sa.client_email ||
      !sa.private_key || !sa.project_id) {
    throw new Error('That JSON is not a service-account key. In Firebase open ' +
      'Project settings > Service accounts > Generate new private key.');
  }
  PropertiesService.getScriptProperties().setProperty('FCM_SERVICE_ACCOUNT',
    JSON.stringify({
      type: sa.type,
      project_id: sa.project_id,
      client_email: sa.client_email,
      private_key: sa.private_key
    }));
  CacheService.getScriptCache().remove(fcmTokenCacheKey_(sa.client_email));
  fcmAccessToken_(fcmServiceAccount_()); // proves the key can sign in
  return sa.project_id;
}

function fcmTokenCacheKey_(email) {
  return 'fcm_token_' + String(email || '').slice(0, 200);
}

/** OAuth access token for FCM, minted from the service account (RS256 JWT). */
function fcmAccessToken_(sa) {
  const cache = CacheService.getScriptCache();
  const cacheKey = fcmTokenCacheKey_(sa.client_email);
  const hit = cache.get(cacheKey);
  if (hit) return hit;

  const b64 = function (value) {
    return Utilities.base64EncodeWebSafe(value).replace(/=+$/, '');
  };
  const now = Math.floor(Date.now() / 1000);
  const unsigned = b64(JSON.stringify({ alg: 'RS256', typ: 'JWT' })) + '.' +
    b64(JSON.stringify({
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600
    }));
  const signature = b64(Utilities.computeRsaSha256Signature(unsigned, sa.private_key));

  const res = UrlFetchApp.fetch('https://oauth2.googleapis.com/token', {
    method: 'post',
    payload: {
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: unsigned + '.' + signature
    },
    muteHttpExceptions: true
  });
  let json = {};
  try { json = JSON.parse(res.getContentText() || '{}'); } catch (e) { /* below */ }
  if (res.getResponseCode() !== 200 || !json.access_token) {
    throw new Error('Firebase sign-in failed: ' +
      (json.error_description || json.error || ('HTTP ' + res.getResponseCode())));
  }
  const ttl = Math.max(60, Math.min(3300, Number(json.expires_in || 3600) - 300));
  cache.put(cacheKey, json.access_token, ttl);
  return json.access_token;
}

function pushDevices_() {
  try {
    const list = JSON.parse(PropertiesService.getScriptProperties()
      .getProperty('PUSH_DEVICES') || '[]');
    return Array.isArray(list) ? list.filter(function (d) { return d && d.token; }) : [];
  } catch (e) {
    return [];
  }
}

function savePushDevices_(devices) {
  // Keep the 10 most recent devices; Script Property values cap at 9 KB.
  PropertiesService.getScriptProperties()
    .setProperty('PUSH_DEVICES', JSON.stringify(devices.slice(-10)));
}

function removePushTokens_(tokens) {
  const drop = {};
  tokens.forEach(function (t) { drop[t] = true; });
  savePushDevices_(pushDevices_().filter(function (d) { return !drop[d.token]; }));
}

function sendPushAlert_(message) {
  const sa = fcmServiceAccount_();
  const devices = pushDevices_();
  if (!sa || !devices.length) return { configured: false, ok: false, sent: 0 };

  const accessToken = fcmAccessToken_(sa);
  const url = 'https://fcm.googleapis.com/v1/projects/' +
    encodeURIComponent(sa.project_id) + '/messages:send';
  const responses = UrlFetchApp.fetchAll(devices.map(function (device) {
    return {
      url: url,
      method: 'post',
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + accessToken },
      payload: JSON.stringify(fcmMessage_(device, message)),
      muteHttpExceptions: true
    };
  }));

  let sent = 0;
  const stale = [];
  const errors = [];
  responses.forEach(function (res, i) {
    const code = res.getResponseCode();
    if (code === 200) { sent++; return; }
    const text = res.getContentText() || '';
    // The phone uninstalled the app / revoked permission: forget it.
    if (code === 404 || /UNREGISTERED|not a valid FCM registration token/i.test(text)) {
      stale.push(devices[i].token);
    } else {
      errors.push('HTTP ' + code + ' ' + text.slice(0, 200));
    }
  });

  if (stale.length) {
    withScriptLock_(function () { removePushTokens_(stale); });
    logLine('INFO', 'Removed ' + stale.length + ' expired push device(s)');
  }
  return {
    configured: true,
    ok: sent > 0,
    sent: sent,
    removed: stale.length,
    error: sent ? '' : (errors[0] || 'No registered device accepted the push.')
  };
}

function fcmMessage_(device, message) {
  const base = appBaseLink_(device.link);
  // Tapping the notification opens the screen it is about.
  const link = base ? base + (/^IPO/.test(String(message.kind || '')) ? '#my-ipos' : '#trades') : '';
  const webNotification = {
    title: message.title,
    body: message.body,
    tag: message.tag,
    renotify: true,
    requireInteraction: true,
    vibrate: [300, 120, 300]
  };
  if (base) {
    webNotification.icon = base + 'icons/icon-192.png';
    webNotification.badge = base + 'icons/badge-72.png';
  }
  const webpush = {
    headers: { Urgency: 'high', TTL: '86400' },
    notification: webNotification
  };
  if (/^https:\/\//.test(link)) webpush.fcm_options = { link: link };

  return {
    message: {
      token: device.token,
      notification: { title: message.title, body: message.body },
      data: { url: link, tag: String(message.tag || ''), kind: String(message.kind || '') },
      webpush: webpush
    }
  };
}

/** "https://site/path/index.html#x" -> "https://site/path/" */
function appBaseLink_(link) {
  const clean = String(link || '').split('#')[0].split('?')[0];
  if (!/^https?:\/\/[^\/]+\//.test(clean)) return '';
  return clean.replace(/[^\/]*$/, '');
}

// =====================================================================
// Telegram
// =====================================================================

function sendTelegramAlert_(message) {
  const props = PropertiesService.getScriptProperties();
  const token = props.getProperty('TELEGRAM_BOT_TOKEN');
  const chatId = props.getProperty('TELEGRAM_CHAT_ID');
  if (!token || !chatId) return { configured: false, ok: false };
  telegramApi_(token, 'sendMessage', {
    chat_id: chatId,
    text: message.title + '\n' + message.body,
    disable_web_page_preview: true
  });
  return { configured: true, ok: true };
}

function telegramApi_(token, method, payload) {
  const res = UrlFetchApp.fetch('https://api.telegram.org/bot' + token + '/' + method, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify(payload || {}),
    muteHttpExceptions: true
  });
  let json = {};
  try { json = JSON.parse(res.getContentText() || '{}'); } catch (e) { /* below */ }
  if (!json.ok) {
    throw new Error('Telegram ' + method + ' failed: ' +
      (json.description || ('HTTP ' + res.getResponseCode())));
  }
  return json.result;
}

/**
 * Saves the bot token and finds your chat with the bot.
 * Returns { bot, chatId } — chatId is null until you press Start in the bot.
 */
function connectTelegram_(token) {
  const props = PropertiesService.getScriptProperties();
  const me = telegramApi_(token, 'getMe');
  props.setProperty('TELEGRAM_BOT_TOKEN', token);

  const updates = telegramApi_(token, 'getUpdates', { limit: 50 }) || [];
  let chatId = null;
  for (let i = updates.length - 1; i >= 0 && !chatId; i--) {
    const m = updates[i].message || updates[i].edited_message;
    if (m && m.chat && m.chat.type === 'private') chatId = String(m.chat.id);
  }
  if (!chatId) return { bot: me.username, chatId: null };

  props.setProperty('TELEGRAM_CHAT_ID', chatId);
  telegramApi_(token, 'sendMessage', {
    chat_id: chatId,
    text: '✅ Trade Desk alerts are connected. Target and stop-loss alerts ' +
      'for your trades will arrive here.'
  });
  return { bot: me.username, chatId: chatId };
}

// =====================================================================
// Email
// =====================================================================

function sendEmailAlert_(message) {
  if (setting('TRADE_ALERT_EMAIL', true) === false) return { configured: false, ok: false };
  const to = String(setting('ALERT_EMAIL', CONFIG.ALERTS.EMAIL) || '').trim() ||
    Session.getEffectiveUser().getEmail();
  if (!to) return { configured: false, ok: false };
  if (MailApp.getRemainingDailyQuota() < 1) {
    return { configured: true, ok: false, error: 'Daily email quota used up' };
  }
  MailApp.sendEmail({
    to: to,
    subject: message.title,
    body: message.body + '\n\nSent by your Trading Assistant. Not investment advice.'
  });
  return { configured: true, ok: true };
}
