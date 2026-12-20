/**
 * Users.gs — NexTrade accounts.
 *
 * People sign in inside the app with Firebase Authentication (Continue with
 * Google, or email + password). Every API request carries the user's Firebase
 * ID token; userFromIdToken_ asks Google to validate it (Identity Toolkit
 * accounts:lookup) and caches the answer for 10 minutes.
 *
 * The admin is the signed-in user whose verified email is the Apps Script
 * owner's (Session.getEffectiveUser()), so no email address is stored in code.
 * The admin keeps the configured broker feed (e.g. Upstox) and Telegram
 * alerts; everyone else gets the free NSE/Yahoo feed (see withFeed_).
 *
 * On the admin's first sign-in, the old Google Sheet data (Stocks, MyTrades,
 * MyIPOs, push devices) is copied into their account once. The sheet keeps
 * its copy as a backup and is no longer used for user data.
 */

var DEFAULT_ENABLED_STOCKS_ = 20;   // new users start with this many stocks switched on
var MAX_STOCKS_PER_USER_ = 150;

/** { uid, email, emailVerified, name, provider, isAdmin } or null if the token is not valid. */
function userFromIdToken_(idToken) {
  const token = String(idToken || '');
  if (token.length < 100) return null;
  const cache = CacheService.getScriptCache();
  const key = 'idt_v2_' + Utilities.base64EncodeWebSafe(
    Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, token)).slice(0, 43);
  const hit = cache.get(key);
  if (hit) {
    try { return JSON.parse(hit); } catch (e) { /* re-check */ }
  }

  const res = UrlFetchApp.fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' +
    encodeURIComponent(CONFIG.FIREBASE_WEB_API_KEY), {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify({ idToken: token }),
    muteHttpExceptions: true
  });
  if (res.getResponseCode() !== 200) return null;
  const account = (JSON.parse(res.getContentText() || '{}').users || [])[0];
  if (!account || account.disabled) return null;

  const email = String(account.email || '').trim().toLowerCase();
  const providers = (account.providerUserInfo || []).map(function (p) { return p.providerId; });
  const user = {
    uid: account.localId,
    email: email,
    emailVerified: !!account.emailVerified,
    name: String(account.displayName || '').trim(),
    provider: providers.indexOf('google.com') !== -1 ? 'google' : 'password'
  };
  user.isAdmin = user.emailVerified && isOwnerEmail_(email);
  cache.put(key, JSON.stringify(user), 600);
  return user;
}

function isOwnerEmail_(email) {
  const owner = ownerEmail_();
  return !!owner && !!email && email === owner;
}

/**
 * The Google account that owns this backend and its Google Sheet (the admin).
 * Session.getEffectiveUser() comes back blank for some web-app requests, so
 * fall back to the sheet's owner, then to the address remembered from an
 * earlier run (time triggers and menu actions always know it).
 */
function ownerEmail_() {
  const cache = CacheService.getScriptCache();
  const hit = cache.get('owner_email_v1');
  if (hit) return hit;
  const clean = function (v) { return String(v || '').trim().toLowerCase(); };
  let email = '';
  let source = '';
  try { email = clean(Session.getEffectiveUser().getEmail()); source = 'script'; } catch (e) { email = ''; }
  if (!email) {
    try {
      const owner = ss_().getOwner();
      email = clean(owner && owner.getEmail());
      source = 'sheet';
    } catch (e) { email = ''; }
  }
  const props = PropertiesService.getScriptProperties();
  if (email) {
    if (props.getProperty('OWNER_EMAIL') !== email) {
      props.setProperty('OWNER_EMAIL', email);
      logLine('INFO', 'Recorded the owner account for NexTrade admin checks (from the ' + source + ').');
    }
  } else {
    email = clean(props.getProperty('OWNER_EMAIL'));
  }
  if (email) {
    try { cache.put('owner_email_v1', email, 21600); } catch (e) { /* optional */ }
  }
  return email;
}

/** Called from time triggers, where Google always reports the owner, so web requests can rely on it. */
function rememberOwnerEmail_() {
  try { ownerEmail_(); } catch (e) { /* never blocks the trigger */ }
}

/** Loads (or creates) the user's profile. Cached for a minute. */
function ensureUser_(user) {
  const cache = CacheService.getScriptCache();
  const key = 'prof_v1_' + user.uid;
  const hit = cache.get(key);
  if (hit) {
    try {
      const p = JSON.parse(hit);
      if (p.email === user.email && p.emailVerified === user.emailVerified && !!p.isAdmin === !!user.isAdmin) return p;
    } catch (e) { /* reload */ }
  }

  const path = 'users/' + user.uid;
  const doc = fsGet_(path);
  let profile = doc ? doc.data : null;
  const now = new Date();
  if (!profile) {
    profile = {
      uid: user.uid,
      email: user.email,
      emailVerified: user.emailVerified,
      name: user.name,
      provider: user.provider,
      isAdmin: user.isAdmin,
      emailAlerts: true,
      createdAt: now,
      lastSeenAt: now
    };
    fsSet_(path, profile);
    if (user.isAdmin) migrateSheetToAccount_(user.uid);
    else seedDefaultStocks_(user.uid);
    logLine('INFO', 'New NexTrade user' + (user.isAdmin ? ' (admin)' : ''));
  } else {
    // Keep identity fields in step with Firebase Auth (email verified later, etc.).
    const changes = {};
    ['email', 'emailVerified', 'name', 'isAdmin'].forEach(function (k) {
      const fresh = k === 'name' ? (user.name || profile.name || '') : user[k];
      if (profile[k] !== fresh) changes[k] = fresh;
    });
    const lastSeen = asDate_(profile.lastSeenAt);
    if (!lastSeen || now - lastSeen > 3600000) changes.lastSeenAt = now;
    if (Object.keys(changes).length) {
      fsSet_(path, changes, { merge: true });
      Object.keys(changes).forEach(function (k) { profile[k] = changes[k]; });
    }
    if ('isAdmin' in changes) {
      // The account was set up before it was recognised as the owner's (or
      // stopped being the owner's): its cached dashboard used the wrong feed.
      forgetUserDashboard_(user.uid);
      if (user.isAdmin && !profile.migratedFromSheetAt) {
        migrateSheetToAccount_(user.uid, { existingAccount: true });
        profile.migratedFromSheetAt = new Date();
        logLine('INFO', 'NexTrade account upgraded to admin');
      }
    }
  }
  profile.uid = user.uid;
  try { cache.put(key, JSON.stringify(profile), 60); } catch (e) { /* optional */ }
  return profile;
}

function forgetProfileCache_(uid) {
  CacheService.getScriptCache().remove('prof_v1_' + uid);
}

function seedDefaultStocks_(uid) {
  let enabledLeft = DEFAULT_ENABLED_STOCKS_;
  const now = new Date();
  fsCommit_(DEFAULT_UNIVERSE_.map(function (row, i) {
    const enabled = row[2] === true && enabledLeft > 0;
    if (enabled) enabledLeft--;
    return { set: 'users/' + uid + '/stocks/' + row[0],
             data: { symbol: row[0], name: row[1], enabled: enabled, position: i + 1, addedAt: now } };
  }));
}

/**
 * One-time copy of the old Google Sheet data into the admin's account:
 * Stocks (with order and on/off), MyTrades, MyIPOs and registered push devices.
 */
function migrateSheetToAccount_(uid, options) {
  const existingAccount = !!(options && options.existingAccount);
  const writes = [];
  const base = 'users/' + uid;
  const ss = ss_();

  const stockSheet = ss.getSheetByName(CONFIG.SHEETS.STOCKS);
  const seen = {};
  if (stockSheet) {
    readStockRows_(stockSheet).forEach(function (r, i) {
      if (!r.symbol || seen[r.symbol]) return;
      seen[r.symbol] = true;
      writes.push({ set: base + '/stocks/' + r.symbol,
        data: { symbol: r.symbol, name: r.name || r.symbol, enabled: r.enabled, position: i + 1, addedAt: new Date() } });
    });
  }
  const sheetStocks = writes.length;
  if (!sheetStocks && !existingAccount) seedDefaultStocks_(uid);
  if (sheetStocks && existingAccount) {
    // The account already has the automatic default list. Use the sheet's
    // list instead, but keep any stock the owner added in the app themselves.
    const defaults = {};
    DEFAULT_UNIVERSE_.forEach(function (row) { defaults[row[0]] = true; });
    let next = sheetStocks;
    fsList_(base + '/stocks')
      .sort(function (a, b) { return (Number(a.data.position) || 0) - (Number(b.data.position) || 0); })
      .forEach(function (d) {
        const symbol = String(d.data.symbol || d.id);
        if (seen[symbol]) return;
        if (defaults[symbol]) writes.push({ del: d.path });
        else writes.push({ set: base + '/stocks/' + symbol, data: { position: ++next }, merge: true });
      });
  }

  const tradeSheet = ss.getSheetByName(CONFIG.SHEETS.MY_TRADES);
  if (tradeSheet) {
    readMyTrades_(tradeSheet).forEach(function (t) {
      const data = Object.assign({}, t);
      delete data.row;
      writes.push({ set: base + '/trades/' + t.id, data: data });
    });
  }

  const ipoSheet = ss.getSheetByName(CONFIG.SHEETS.MY_IPOS);
  if (ipoSheet) {
    readMyIpos_(ipoSheet).forEach(function (a) {
      const data = Object.assign({}, a);
      delete data.row;
      writes.push({ set: base + '/ipos/' + a.id, data: data });
    });
  }

  pushDevices_().forEach(function (d) {
    writes.push({ set: base + '/devices/' + deviceId_(d.token),
      data: { token: d.token, link: d.link || '', label: d.label || 'Device', addedAt: d.addedAt || '' } });
  });

  fsCommit_(writes);
  fsSet_(base, { migratedFromSheetAt: new Date() }, { merge: true });
  logLine('INFO', 'Copied sheet data into the admin NexTrade account: ' + writes.length + ' records');
}

// =====================================================================
// API actions
// =====================================================================

function api_getProfile_(ctx) {
  return { ok: true, profile: clientProfile_(ctx.profile) };
}

function api_updateProfile_(ctx, body) {
  const changes = {};
  if (typeof body.emailAlerts === 'boolean') changes.emailAlerts = body.emailAlerts;
  if (body.plan) {
    try {
      changes.plan = cleanTradePlan_(body.plan);
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }
  if (!Object.keys(changes).length) return { ok: false, error: 'Nothing to change.' };
  fsSet_('users/' + ctx.uid, changes, { merge: true });
  forgetProfileCache_(ctx.uid);
  Object.keys(changes).forEach(function (k) { ctx.profile[k] = changes[k]; });
  return { ok: true, profile: clientProfile_(ctx.profile) };
}

/** Deletes all of the user's NexTrade data. The app then deletes the sign-in account itself. */
function api_deleteAccount_(ctx) {
  if (ctx.user.isAdmin) return { ok: false, error: 'The admin account cannot be deleted from the app.' };
  const base = 'users/' + ctx.uid;
  const writes = [];
  ['stocks', 'trades', 'ipos', 'devices'].forEach(function (c) {
    fsList_(base + '/' + c).forEach(function (d) { writes.push({ del: d.path }); });
  });
  writes.push({ del: base });
  fsCommit_(writes);
  forgetProfileCache_(ctx.uid);
  logLine('INFO', 'NexTrade user deleted their data');
  return { ok: true };
}

function clientProfile_(p) {
  return {
    email: p.email,
    name: p.name || '',
    emailVerified: !!p.emailVerified,
    isAdmin: !!p.isAdmin,
    emailAlerts: p.emailAlerts !== false,
    provider: p.provider || '',
    plan: tradePlan_(p.plan)
  };
}

/** Profile of the admin account (for sheet-menu actions), or null before the admin first signs in. */
function adminProfile_() {
  const docs = fsQuery_('users', 'isAdmin', true);
  if (!docs.length) return null;
  const p = docs[0].data;
  p.uid = docs[0].id;
  return p;
}
