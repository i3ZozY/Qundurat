// Service worker — القندرات
// 1) الموقع يفتح بدون إنترنت (يحفظ آخر نسخة من الصفحة والملفات الثابتة)
// 2) الشبكة أولاً للصفحة نفسها حتى تصلك التحديثات فوراً
// 3) يخزّن مكتبة PDF والخطوط عند أول استخدام لتعمل بدون إنترنت
// 4) جاهز لاستقبال الإشعارات (Push) إذا فعّلتها لاحقاً
// ملاحظة: مقاطع المحاضرات المحفوظة داخل الموقع تُخزَّن في كاش منفصل 'qd-lectures-v1' ولا يمسّها هذا الملف.
const SHELL = 'qd-shell-v1';
const CDN = 'qd-cdn-v1';
const KEEP = [SHELL, CDN, 'qd-lectures-v1'];
const CDN_HOSTS = ['cdnjs.cloudflare.com', 'cdn.jsdelivr.net', 'fonts.googleapis.com', 'fonts.gstatic.com'];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(SHELL).then((c) => Promise.all(['/', '/index.html'].map((u) => c.add(u).catch(() => {})))).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((ks) => Promise.all(ks.filter((k) => !KEEP.includes(k)).map((k) => caches.delete(k)))).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || req.headers.has('range')) return;   // البث والـRange يمرّ مباشرة
  const url = new URL(req.url);

  // مكتبات خارجية (PDF + خطوط): الكاش أولاً
  if (url.origin !== location.origin) {
    if (!CDN_HOSTS.includes(url.hostname)) return;                 // سيرفر الملفات وSupabase: لا نتدخل
    e.respondWith(
      caches.open(CDN).then((c) => c.match(req).then((hit) => hit || fetch(req).then((r) => { if (r && (r.ok || r.type === 'opaque')) c.put(req, r.clone()); return r; })))
    );
    return;
  }

  // الصفحة: الشبكة أولاً، وإذا انقطع الإنترنت نعرض آخر نسخة محفوظة
  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req).then((r) => { const cp = r.clone(); caches.open(SHELL).then((c) => c.put('/index.html', cp)); return r; })
        .catch(() => caches.match('/index.html').then((r) => r || caches.match('/')).then((r) => r || new Response('offline', { status: 503 })))
    );
    return;
  }

  // باقي الملفات الثابتة من نفس الموقع: نعرض المحفوظ فوراً ونحدّثه بالخلفية
  e.respondWith(
    caches.open(SHELL).then((c) => c.match(req).then((hit) => {
      const net = fetch(req).then((r) => { if (r && r.ok) c.put(req, r.clone()); return r; }).catch(() => hit);
      return hit || net;
    }))
  );
});

// ----- الإشعارات (اختياري) -----
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (x) { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'القندرات', { body: d.body || '', tag: d.tag || undefined, dir: 'rtl', lang: 'ar', data: { url: d.url || '/' } }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    for (const c of list) { if ('focus' in c) { c.focus(); if ('navigate' in c && url !== '/') c.navigate(url); return; } }
    return self.clients.openWindow(url);
  }));
});
