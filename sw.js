// Service worker — القندرات
// عربي: يفتح الموقع بدون إنترنت، ويحفظ مكتبة PDF والخطوط، ويحفظ ملفات PDF الصغيرة أسبوع
//        عشان ما نصحّي سيرفر Render كل مرة. المحاضرات المحفوظة لها كاش منفصل ما نلمسه.
// EN:   offline shell, cached PDF library and fonts, and a 7-day cache for small course files so
//        the Render server is woken less often. Saved lectures live in their own cache.
'use strict';
const SHELL = 'qd-shell-v4';
const CDN = 'qd-cdn-v1';
const FILES = 'qd-files-v1';
const KEEP = [SHELL, CDN, FILES, 'qd-lectures-v1'];
const CDN_HOSTS = ['cdnjs.cloudflare.com', 'fonts.googleapis.com', 'fonts.gstatic.com'];
const STREAM_HOSTS = [
  'qundurat-stream-server.onrender.com',
  'qundurat-stream-server1.onrender.com',
  'qundurat-stream-server2.onrender.com'
];
const MAX_FILE = 8 * 1024 * 1024;          // أكبر ملف نحفظه | largest file kept
const MAX_AGE = 7 * 24 * 60 * 60 * 1000;   // أسبوع | one week
const MAX_FILES = 30;

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(SHELL)
      .then((c) => Promise.all(['/', '/index.html', '/manifest.webmanifest', '/icon-192.png'].map((u) => c.add(u).catch(() => {}))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((ks) => Promise.all(ks.filter((k) => k.startsWith('qd-') && !KEEP.includes(k) && !k.startsWith('qd-lectures')).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// ملفات المواد (PDF): من الكاش إذا عمرها أقل من أسبوع | course files: cache first while fresh
async function courseFile(e) {
  const req = e.request;
  const cache = await caches.open(FILES);
  const hit = await cache.match(req.url);
  if (hit && Date.now() - Number(hit.headers.get('x-qd-at')) < MAX_AGE) return hit;
  let res;
  try { res = await fetch(req); } catch (err) { if (hit) return hit; throw err; }
  const size = Number(res.headers.get('content-length'));
  // ما ننسخ إلا الملف المعروف حجمه والصغير، عشان ما نعبي ذاكرة الجوال
  // only copy a response whose size is known and small, so the phone's memory is never filled
  if (res.status === 200 && res.type === 'cors' && size > 0 && size <= MAX_FILE) {
    const copy = res.clone();
    e.waitUntil((async () => {
      const headers = new Headers(copy.headers);
      headers.set('x-qd-at', String(Date.now()));
      await cache.put(req.url, new Response(await copy.blob(), { status: 200, headers }));
      const keys = await cache.keys();
      for (const k of keys.slice(0, Math.max(0, keys.length - MAX_FILES))) await cache.delete(k);
    })().catch(() => {}));
  }
  return res;
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || req.headers.has('range')) return;   // البث يمر مباشرة | streaming goes straight through
  const url = new URL(req.url);

  if (url.origin !== self.location.origin) {
    if (STREAM_HOSTS.includes(url.hostname)) {
      if (req.mode === 'cors' && /^\/(f|fid)\//.test(url.pathname)) e.respondWith(courseFile(e));
      return;
    }
    if (!CDN_HOSTS.includes(url.hostname)) return;                 // Supabase وغيره ما نتدخل | leave everything else alone
    e.respondWith(
      caches.open(CDN).then((c) => c.match(req).then((hit) => hit || fetch(req).then((r) => {
        if (r && (r.ok || r.type === 'opaque')) c.put(req, r.clone());
        return r;
      })))
    );
    return;
  }

  // الصفحة: الشبكة أولاً عشان توصلك التحديثات | the page: network first so updates arrive at once
  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req).then((r) => {
        if (r.ok) { const cp = r.clone(); caches.open(SHELL).then((c) => c.put('/index.html', cp)); }
        return r;
      }).catch(() => caches.match('/index.html')
        .then((r) => r || caches.match('/'))
        .then((r) => r || new Response('ما فيه إنترنت', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } })))
    );
    return;
  }

  // باقي ملفات الموقع: المحفوظ فوراً ونحدّثه بالخلفية | other site files: stale while revalidate
  e.respondWith(
    caches.open(SHELL).then((c) => c.match(req).then((hit) => {
      const net = fetch(req).then((r) => { if (r && r.ok) c.put(req, r.clone()); return r; }).catch(() => hit);
      return hit || net;
    }))
  );
});
