/**
 * Firestore.gs — a small Firestore REST client for the NexTrade backend.
 *
 * All user data lives in Firestore under users/{uid}:
 *   users/{uid}                 profile: email, name, isAdmin, emailAlerts, ...
 *   users/{uid}/stocks/{SYMBOL} watchlist: symbol, name, enabled, position
 *   users/{uid}/trades/{id}     trades marked in the app (MyTrades.gs)
 *   users/{uid}/ipos/{id}       IPO applications (Ipo.gs)
 *   users/{uid}/devices/{hash}  push-notification devices (Notify.gs)
 *
 * Only this backend touches Firestore, as the service account stored in the
 * FCM_SERVICE_ACCOUNT Script Property (roles: Cloud Messaging + Firestore
 * user). Browsers and phones are refused by firestore.rules.
 *
 * Values are plain JavaScript: strings, numbers, booleans, null, Dates
 * (stored as timestamps), arrays and objects.
 */

function fsBase_() {
  return 'https://firestore.googleapis.com/v1/projects/' + CONFIG.FIREBASE_PROJECT_ID +
    '/databases/(default)/documents';
}

/** Returns parsed JSON, or null for 404. Throws on other errors (err.httpCode, err.status). */
function fsRequest_(method, url, body) {
  const options = {
    method: method,
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + backendAccessToken_() },
    muteHttpExceptions: true
  };
  if (body !== undefined) options.payload = JSON.stringify(body);
  const res = UrlFetchApp.fetch(url, options);
  const code = res.getResponseCode();
  const text = res.getContentText() || '';
  if (code === 404) return null;
  if (code >= 300) {
    let status = '';
    try { status = JSON.parse(text).error.status || ''; } catch (e) { /* not JSON */ }
    const err = new Error('Database error ' + code + (status ? ' ' + status : '') + ': ' + text.slice(0, 200));
    err.httpCode = code;
    err.status = status;
    throw err;
  }
  return text ? JSON.parse(text) : {};
}

// ---------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------

/** { path, id, updateTime, data } or null. */
function fsGet_(path) {
  return fsDoc_(fsRequest_('get', fsBase_() + '/' + fsPath_(path)));
}

/**
 * Writes a document. options.merge: only the given fields change (others kept);
 * otherwise the document is replaced. options.updateTime: only write if the
 * document is unchanged since that read; returns null on such a conflict.
 */
function fsSet_(path, data, options) {
  options = options || {};
  const query = [];
  if (options.merge) {
    Object.keys(data).forEach(function (k) { query.push('updateMask.fieldPaths=' + encodeURIComponent(k)); });
  }
  if (options.updateTime) query.push('currentDocument.updateTime=' + encodeURIComponent(options.updateTime));
  try {
    return fsDoc_(fsRequest_('patch', fsBase_() + '/' + fsPath_(path) + (query.length ? '?' + query.join('&') : ''),
      { fields: fsEncodeFields_(data) }));
  } catch (err) {
    if (options.updateTime && (err.status === 'FAILED_PRECONDITION' || err.httpCode === 409)) return null;
    throw err;
  }
}

function fsDelete_(path) {
  fsRequest_('delete', fsBase_() + '/' + fsPath_(path));
}

/** All documents of one collection (follows pages). */
function fsList_(collectionPath) {
  const out = [];
  let pageToken = '';
  do {
    const res = fsRequest_('get', fsBase_() + '/' + fsPath_(collectionPath) + '?pageSize=300' +
      (pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : ''));
    ((res && res.documents) || []).forEach(function (raw) { out.push(fsDoc_(raw)); });
    pageToken = res && res.nextPageToken;
  } while (pageToken);
  return out;
}

/**
 * Collection-group query across all users, e.g. every open trade:
 *   fsQueryGroup_('trades', 'status', 'EQUAL', 'OPEN')
 *   fsQueryGroup_('ipos', 'status', 'IN', ['APPLIED', 'ALLOTTED'])
 * Needs the collection-group index declared in firestore.indexes.json.
 */
function fsQueryGroup_(collectionId, field, op, value) {
  const res = fsRequest_('post', fsBase_() + ':runQuery', {
    structuredQuery: {
      from: [{ collectionId: collectionId, allDescendants: true }],
      where: { fieldFilter: { field: { fieldPath: field }, op: op, value: fsEncode_(value) } }
    }
  });
  return (res || []).filter(function (r) { return r.document; }).map(function (r) { return fsDoc_(r.document); });
}

/** Documents of one collection where field == value. */
function fsQuery_(collectionPath, field, value) {
  const slash = collectionPath.lastIndexOf('/');
  const parent = slash === -1 ? '' : '/' + fsPath_(collectionPath.slice(0, slash));
  const res = fsRequest_('post', fsBase_() + parent + ':runQuery', {
    structuredQuery: {
      from: [{ collectionId: collectionPath.slice(slash + 1) }],
      where: { fieldFilter: { field: { fieldPath: field }, op: 'EQUAL', value: fsEncode_(value) } }
    }
  });
  return (res || []).filter(function (r) { return r.document; }).map(function (r) { return fsDoc_(r.document); });
}

/**
 * Several writes at once (all or nothing), at most 500:
 *   [{ set: 'users/u/stocks/TCS', data: {...}, merge: false }, { del: 'users/u/trades/x' }]
 */
function fsCommit_(writes) {
  if (!writes.length) return;
  for (let i = 0; i < writes.length; i += 450) {
    fsRequest_('post', fsBase_() + ':commit', {
      writes: writes.slice(i, i + 450).map(function (w) {
        if (w.del) return { delete: fsName_(w.del) };
        const write = { update: { name: fsName_(w.set), fields: fsEncodeFields_(w.data) } };
        if (w.merge) write.updateMask = { fieldPaths: Object.keys(w.data) };
        return write;
      })
    });
  }
}

/**
 * Creates documents that do not exist yet; existing ones are left untouched
 * (each write is independent, unlike fsCommit_). Returns how many were created.
 *   [{ path: 'signalLog/x', data: {...} }]
 */
function fsCreateMany_(docs) {
  let created = 0;
  for (let i = 0; i < docs.length; i += 450) {
    const res = fsRequest_('post', fsBase_() + ':batchWrite', {
      writes: docs.slice(i, i + 450).map(function (d) {
        return { update: { name: fsName_(d.path), fields: fsEncodeFields_(d.data) }, currentDocument: { exists: false } };
      })
    });
    ((res && res.status) || []).forEach(function (st) { if (!st || !st.code) created++; });
  }
  return created;
}

// ---------------------------------------------------------------------
// Encoding
// ---------------------------------------------------------------------

function fsName_(path) {
  return 'projects/' + CONFIG.FIREBASE_PROJECT_ID + '/databases/(default)/documents/' + path;
}

/** Encodes each path segment (document ids may contain & or -). */
function fsPath_(path) {
  return String(path).split('/').map(encodeURIComponent).join('/');
}

function fsEncode_(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (v instanceof Date) return isNaN(v.getTime()) ? { nullValue: null } : { timestampValue: v.toISOString() };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') {
    if (!isFinite(v)) return { nullValue: null };
    return Math.round(v) === v && Math.abs(v) < 9e15 ? { integerValue: String(v) } : { doubleValue: v };
  }
  if (typeof v === 'string') return { stringValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(fsEncode_) } };
  if (typeof v === 'object') return { mapValue: { fields: fsEncodeFields_(v) } };
  return { stringValue: String(v) };
}

function fsEncodeFields_(obj) {
  const fields = {};
  Object.keys(obj || {}).forEach(function (k) {
    if (obj[k] !== undefined) fields[k] = fsEncode_(obj[k]);
  });
  return fields;
}

function fsDecode_(v) {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('booleanValue' in v) return v.booleanValue;
  if ('timestampValue' in v) return new Date(v.timestampValue);
  if ('arrayValue' in v) return ((v.arrayValue && v.arrayValue.values) || []).map(fsDecode_);
  if ('mapValue' in v) return fsDecodeFields_((v.mapValue && v.mapValue.fields) || {});
  return null;
}

function fsDecodeFields_(fields) {
  const out = {};
  Object.keys(fields || {}).forEach(function (k) { out[k] = fsDecode_(fields[k]); });
  return out;
}

function fsDoc_(raw) {
  if (!raw || !raw.name) return null;
  const path = raw.name.split('/documents/')[1];
  return {
    path: path,
    id: path.split('/').pop(),
    updateTime: raw.updateTime || '',
    data: fsDecodeFields_(raw.fields || {})
  };
}

/** users/{uid}/... -> uid */
function fsUidOf_(path) {
  const parts = String(path || '').split('/');
  return parts[0] === 'users' ? parts[1] : '';
}
