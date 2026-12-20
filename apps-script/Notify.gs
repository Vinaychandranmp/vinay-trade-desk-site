/**
 * Notify.gs — gets a user's alerts to their phone.
 *
 * notifyUser_(profile, message) sends one alert to that user only, on every
 * channel they have:
 *
 *   Push      Firebase Cloud Messaging to each device the user turned
 *             notifications on for (users/{uid}/devices). The sender key is
 *             the FCM_SERVICE_ACCOUNT Script Property (also used for Firestore).
 *   Email     to the user's own address, only once it is verified (so nobody
 *             can make NexTrade email a stranger), and unless they turned
 *             email alerts off. Sent through the admin's Gmail (MailApp quota).
 *   Telegram  admin only: the bot in TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID.
 *
 * Secrets live only in Script Properties, never in the sheet or website.
 */

/**
 * @param {Object} profile users/{uid} data with uid (from Users.gs)
 * @param {{title: string, body: string, tag: string, kind?: string}} message
 * @return {{delivered: boolean, attempted: number, results: Object}}
 */
function notifyUser_(profile, message) {
  const results = {};
  let attempted = 0;
  let delivered = 0;
  if (!profile || !profile.uid) return { delivered: false, attempted: 0, results: results };

  const channels = [
    ['push', function () { return sendPushToUser_(profile, message); }],
    ['email', function () { return sendEmailToUser_(profile, message); }]
  ];
  if (profile.isAdmin) channels.push(['telegram', function () { return sendTelegramAlert_(message); }]);

  channels.forEach(function (channel) {
    let result;
    try {
      result = channel[1]();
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

function alertChannelStatus_(profile) {
  const props = PropertiesService.getScriptProperties();
  return {
    push: {
      configured: !!fcmServiceAccount_(),
      devices: userDevices_(profile.uid).map(function (d) {
        return { label: d.label || 'Device', addedAt: d.addedAt || '',
                 tokenTail: String(d.token || '').slice(-12) };
      })
    },
    // Telegram is the admin's own bot; other users do not see it.
    telegram: profile.isAdmin ? {
      configured: !!(props.getProperty('TELEGRAM_BOT_TOKEN') && props.getProperty('TELEGRAM_CHAT_ID'))
    } : null,
    email: {
      enabled: profile.emailAlerts !== false,
      verified: !!profile.emailVerified,
      to: profile.email || ''
    }
  };
}

// =====================================================================
// API actions
// =====================================================================

function api_registerPush_(ctx, body) {
  const token = String(body.token || '').trim();
  if (token.length < 20 || token.length > 4096 || /\s/.test(token)) {
    return { ok: false, error: 'The browser returned an invalid push token.' };
  }
  const link = String(body.link || '').trim();
  if (link && !/^https:\/\/[^\/\s]+\/\S*$/.test(link) &&
      !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/\S*$/.test(link)) {
    return { ok: false, error: 'The app link must be an https:// address.' };
  }
  const devices = userDevices_(ctx.uid);
  if (devices.length >= 10 && !devices.some(function (d) { return d.token === token; })) {
    // Keep the 10 most recent devices.
    devices.sort(function (a, b) { return String(a.addedAt).localeCompare(String(b.addedAt)); });
    fsDelete_(devicePath_(ctx.uid, devices[0].token));
  }
  fsSet_(devicePath_(ctx.uid, token), {
    token: token,
    link: link,
    label: String(body.label || 'Device').trim().slice(0, 60),
    addedAt: istLabel_(new Date())
  });
  return { ok: true, alerts: alertChannelStatus_(ctx.profile) };
}

function api_unregisterPush_(ctx, body) {
  const token = String(body.token || '').trim();
  if (token) fsDelete_(devicePath_(ctx.uid, token));
  return { ok: true, alerts: alertChannelStatus_(ctx.profile) };
}

function api_testAlert_(ctx) {
  const delivery = notifyUser_(ctx.profile, {
    title: '✅ Test alert from ' + CONFIG.APP_NAME,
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
    alerts: alertChannelStatus_(ctx.profile)
  };
}

// =====================================================================
// Devices
// =====================================================================

/** Firestore id for a push token: a SHA-256 prefix (tokens are long and contain ':'). */
function deviceId_(token) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(token))
    .map(function (b) { return ((b + 256) % 256).toString(16).padStart(2, '0'); })
    .join('').slice(0, 40);
}

function devicePath_(uid, token) {
  return 'users/' + uid + '/devices/' + deviceId_(token);
}

function userDevices_(uid) {
  if (!uid) return [];
  return fsList_('users/' + uid + '/devices').map(function (d) { return d.data; })
    .filter(function (d) { return d && d.token; });
}

/** The old single-user device list (Script Property), read once for migration. */
function pushDevices_() {
  try {
    const list = JSON.parse(PropertiesService.getScriptProperties().getProperty('PUSH_DEVICES') || '[]');
    return Array.isArray(list) ? list.filter(function (d) { return d && d.token; }) : [];
  } catch (e) {
    return [];
  }
}

// =====================================================================
// Service account (Firestore + Cloud Messaging)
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
    throw new Error('That is not valid JSON. Paste the whole contents of the downloaded service-account .json file.');
  }
  if (!sa || sa.type !== 'service_account' || !sa.client_email || !sa.private_key || !sa.project_id) {
    throw new Error('That JSON is not a service-account key. In Firebase open Project settings > Service accounts > Generate new private key.');
  }
  PropertiesService.getScriptProperties().setProperty('FCM_SERVICE_ACCOUNT', JSON.stringify({
    type: sa.type, project_id: sa.project_id, client_email: sa.client_email, private_key: sa.private_key
  }));
  CacheService.getScriptCache().remove(backendTokenCacheKey_(sa.client_email));
  backendAccessToken_(); // proves the key can sign in
  return sa.project_id;
}

var BACKEND_SCOPES_ = 'https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/firebase.messaging';

function backendTokenCacheKey_(email) {
  return 'gsa_token_v2_' + String(email || '').slice(0, 200);
}

/** OAuth access token for Firestore + FCM, minted from the service account (RS256 JWT). */
function backendAccessToken_() {
  const sa = fcmServiceAccount_();
  if (!sa) throw new Error('The backend service account is not set up (FCM_SERVICE_ACCOUNT Script Property).');
  const cache = CacheService.getScriptCache();
  const cacheKey = backendTokenCacheKey_(sa.client_email);
  const hit = cache.get(cacheKey);
  if (hit) return hit;

  const b64 = function (value) {
    return Utilities.base64EncodeWebSafe(value).replace(/=+$/, '');
  };
  const now = Math.floor(Date.now() / 1000);
  const unsigned = b64(JSON.stringify({ alg: 'RS256', typ: 'JWT' })) + '.' +
    b64(JSON.stringify({
      iss: sa.client_email,
      scope: BACKEND_SCOPES_,
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600
    }));
  const signature = b64(Utilities.computeRsaSha256Signature(unsigned, sa.private_key));

  const res = UrlFetchApp.fetch('https://oauth2.googleapis.com/token', {
    method: 'post',
    payload: { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: unsigned + '.' + signature },
    muteHttpExceptions: true
  });
  let json = {};
  try { json = JSON.parse(res.getContentText() || '{}'); } catch (e) { /* below */ }
  if (res.getResponseCode() !== 200 || !json.access_token) {
    throw new Error('Backend sign-in failed: ' + (json.error_description || json.error || ('HTTP ' + res.getResponseCode())));
  }
  const ttl = Math.max(60, Math.min(3300, Number(json.expires_in || 3600) - 300));
  cache.put(cacheKey, json.access_token, ttl);
  return json.access_token;
}

// =====================================================================
// Push (Firebase Cloud Messaging HTTP v1)
// =====================================================================

function sendPushToUser_(profile, message) {
  const sa = fcmServiceAccount_();
  const devices = userDevices_(profile.uid);
  if (!sa || !devices.length) return { configured: false, ok: false, sent: 0 };

  const accessToken = backendAccessToken_();
  const url = 'https://fcm.googleapis.com/v1/projects/' + encodeURIComponent(sa.project_id) + '/messages:send';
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
  let removed = 0;
  const errors = [];
  responses.forEach(function (res, i) {
    const code = res.getResponseCode();
    if (code === 200) { sent++; return; }
    const text = res.getContentText() || '';
    // The phone uninstalled the app or revoked permission: forget that device.
    if (code === 404 || /UNREGISTERED|not a valid FCM registration token/i.test(text)) {
      try { fsDelete_(devicePath_(profile.uid, devices[i].token)); removed++; } catch (e) { /* next time */ }
    } else {
      errors.push('HTTP ' + code + ' ' + text.slice(0, 200));
    }
  });
  if (removed) logLine('INFO', 'Removed ' + removed + ' expired push device(s)');
  return {
    configured: true,
    ok: sent > 0,
    sent: sent,
    removed: removed,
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
// Email (to the user's own verified address)
// =====================================================================

function sendEmailToUser_(profile, message) {
  if (profile.emailAlerts === false || !profile.emailVerified || !profile.email) {
    return { configured: false, ok: false };
  }
  if (MailApp.getRemainingDailyQuota() < 1) {
    return { configured: true, ok: false, error: 'Daily email quota used up' };
  }
  MailApp.sendEmail({
    to: profile.email,
    subject: message.title,
    body: message.body + '\n\nSent by ' + CONFIG.APP_NAME + ' (' + CONFIG.APP_SITE_URL + '). ' +
      'Not investment advice. Turn email alerts off in the app: Account > Email alerts.'
  });
  return { configured: true, ok: true };
}

// =====================================================================
// Telegram (admin only)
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
    throw new Error('Telegram ' + method + ' failed: ' + (json.description || ('HTTP ' + res.getResponseCode())));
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
    text: '✅ ' + CONFIG.APP_NAME + ' alerts are connected. Target and stop-loss alerts for your trades will arrive here.'
  });
  return { bot: me.username, chatId: chatId };
}
