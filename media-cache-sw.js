/* Qundurat private byte-range cache. Same-device only; no upstream prefetch. */
'use strict';
const DB_NAME = 'qd_media_cache_v1';
const STORE = 'ranges';
const MAX_TOTAL = 128 * 1024 * 1024;
const MAX_ENTRY = 8 * 1024 * 1024;
const MAX_AGE = 7 * 24 * 60 * 60 * 1000;
const STREAM_HOSTS = new Set([
  'qundurat-stream-server.onrender.com',
  'qundurat-stream-server1.onrender.com',
  'qundurat-stream-server2.onrender.com'
]);

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('IDB transaction aborted'));
  });
}
function mediaKey(url) { return url.pathname; } // same path across the three identical servers
function parseRange(value) {
  if (!value) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
  if (!m || (!m[1] && !m[2])) return null;
  if (!m[1]) return { suffix: Number(m[2]) };
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : Infinity;
  if (!Number.isSafeInteger(start) || (end !== Infinity && !Number.isSafeInteger(end)) || end < start) return null;
  return { start, end };
}
function parseContentRange(value) {
  const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(value || '');
  if (!m) return null;
  const start = Number(m[1]), end = Number(m[2]), total = Number(m[3]);
  if (![start, end, total].every(Number.isSafeInteger) || end < start || total <= end) return null;
  return { start, end, total };
}
async function allEntries() {
  const db = await openDB();
  try {
    const tx = db.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).getAll();
    const rows = await new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result || []); req.onerror = () => reject(req.error); });
    await txDone(tx);
    return rows;
  } finally { db.close(); }
}
async function deleteExpiredAndEvict(extraBytes) {
  const rows = await allEntries();
  const now = Date.now();
  let total = 0;
  const keep = [];
  for (const row of rows) {
    if (now - row.savedAt > MAX_AGE) continue;
    total += row.body.byteLength;
    keep.push(row);
  }
  keep.sort((a, b) => a.usedAt - b.usedAt);
  const remove = new Set(rows.filter(x => now - x.savedAt > MAX_AGE).map(x => x.id));
  while (total + extraBytes > MAX_TOTAL && keep.length) {
    const row = keep.shift(); total -= row.body.byteLength; remove.add(row.id);
  }
  const db = await openDB();
  try {
    const tx = db.transaction(STORE, 'readwrite'), store = tx.objectStore(STORE);
    for (const id of remove) store.delete(id);
    await txDone(tx);
  } finally { db.close(); }
}
async function saveResponse(url, response) {
  if (!response || !response.ok || response.type === 'opaque') return;
  const status = response.status;
  if (status !== 200 && status !== 206) return;
  const body = await response.arrayBuffer();
  if (!body.byteLength || body.byteLength > MAX_ENTRY) return;
  let start = 0, end = body.byteLength - 1, total = body.byteLength, full = status === 200;
  if (status === 206) {
    const cr = parseContentRange(response.headers.get('content-range'));
    if (!cr || cr.end - cr.start + 1 !== body.byteLength) return;
    ({ start, end, total } = cr);
  } else {
    const len = Number(response.headers.get('content-length'));
    if (Number.isFinite(len) && len !== body.byteLength) return;
  }
  const key = mediaKey(url);
  const id = key + '|' + start + '-' + end;
  const headers = {
    type: response.headers.get('content-type') || 'application/octet-stream',
    disposition: response.headers.get('content-disposition') || '',
    acceptRanges: response.headers.get('accept-ranges') || 'bytes'
  };
  await deleteExpiredAndEvict(body.byteLength);
  const db = await openDB();
  try {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put({ id, key, start, end, total, full, body, headers, savedAt: Date.now(), usedAt: Date.now() });
    await txDone(tx);
  } finally { db.close(); }
}
async function cachedResponse(url, rangeHeader) {
  const key = mediaKey(url);
  const parsed = parseRange(rangeHeader);
  const rows = (await allEntries()).filter(x => x.key === key && Date.now() - x.savedAt <= MAX_AGE);
  if (!rows.length) return null;
  let selected = [];
  let start, end, total;
  if (!parsed) {
    const full = rows.find(x => x.full && x.start === 0 && x.end === x.total - 1);
    if (!full) return null;
    selected = [full]; start = 0; end = full.end; total = full.total;
  } else {
    total = rows[0].total;
    if (parsed.suffix !== undefined) {
      if (!Number.isSafeInteger(parsed.suffix) || parsed.suffix <= 0) return null;
      start = Math.max(0, total - parsed.suffix); end = total - 1;
    } else {
      start = parsed.start; end = Math.min(parsed.end, total - 1);
      if (start > end || start >= total) return null;
      if (end === Infinity) end = total - 1;
    }
    const full = rows.find(x => x.full && x.start === 0 && x.end === total - 1);
    if (full) selected = [full];
    else {
      let cursor = start;
      while (cursor <= end) {
        const candidate = rows.filter(x => x.start <= cursor && x.end >= cursor).sort((a, b) => b.end - a.end)[0];
        if (!candidate) return null;
        selected.push(candidate); cursor = candidate.end + 1;
      }
    }
  }
  const out = new Uint8Array(end - start + 1);
  for (const row of selected) {
    const from = Math.max(start, row.start), to = Math.min(end, row.end);
    const part = new Uint8Array(row.body, from - row.start, to - from + 1);
    out.set(part, from - start);
  }
  // Best-effort LRU update; never delay playback on it.
  touch(selected.map(x => x.id)).catch(() => {});
  const base = selected[0].headers;
  const headers = new Headers({
    'Content-Type': base.type,
    'Accept-Ranges': base.acceptRanges,
    'Content-Length': String(out.byteLength),
    'Cache-Control': 'private, max-age=86400'
  });
  if (base.disposition) headers.set('Content-Disposition', base.disposition);
  if (rangeHeader) headers.set('Content-Range', `bytes ${start}-${end}/${total}`);
  return new Response(out, { status: rangeHeader ? 206 : 200, headers });
}
async function touch(ids) {
  const db = await openDB();
  try {
    const tx = db.transaction(STORE, 'readwrite'), store = tx.objectStore(STORE), now = Date.now();
    ids.forEach(id => { const r = store.get(id); r.onsuccess = () => { if (r.result) { r.result.usedAt = now; store.put(r.result); } }; });
    await txDone(tx);
  } finally { db.close(); }
}
async function clearCache() {
  const db = await openDB();
  try { const tx = db.transaction(STORE, 'readwrite'); tx.objectStore(STORE).clear(); await txDone(tx); }
  finally { db.close(); }
}
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('message', event => {
  if (event.data === 'QD_CLEAR_MEDIA_CACHE') event.waitUntil(clearCache().catch(() => {}));
});
self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (!STREAM_HOSTS.has(url.hostname) || !/^\/(v|f|fid)\//.test(url.pathname)) return;
  const operation = (async () => {
    try {
      const hit = await cachedResponse(url, req.headers.get('range'));
      if (hit) return { response: hit, network: false };
    } catch (_) { /* storage unavailable: transparently use network */ }
    return { response: await fetch(req), network: true };
  })();
  event.respondWith(operation.then(result => result.response));
  event.waitUntil(operation.then(result => result.network ? saveResponse(url, result.response.clone()) : undefined).catch(() => {}));
});
