// Service Worker：介面檔案離線可用；目錄資料「網路優先、失敗時用快取」。
// 同一個網域（github.io）下還有其他目錄網站：快取名稱一律加 PREFIX，清舊快取時只動自己的。
const PREFIX = 'news-';
const VERSION = '3';
const SHELL_CACHE = `${PREFIX}shell-${VERSION}`, DATA_CACHE = `${PREFIX}data-${VERSION}`;
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 't2s.json', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL_CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith(PREFIX) && k !== SHELL_CACHE && k !== DATA_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

const mine = (cacheName) => caches.open(cacheName);

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return; // 縮圖等外部資源不快取
  if (url.pathname.includes('/data/')) {
    e.respondWith(
      fetch(e.request)
        .then((res) => {
          if (!res.ok) return res;
          const copy = res.clone();
          mine(DATA_CACHE).then(async (c) => {
            for (const req of await c.keys()) if (new URL(req.url).pathname === url.pathname && req.url !== e.request.url) await c.delete(req);
            await c.put(e.request, copy);
          });
          return res;
        })
        .catch(async () => {
          const c = await mine(DATA_CACHE);
          return (await c.match(e.request)) ?? (await c.match(e.request, { ignoreSearch: true }));
        }),
    );
    return;
  }
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok) { const copy = res.clone(); mine(SHELL_CACHE).then((c) => c.put(e.request, copy)); }
        return res;
      })
      .catch(async () => (await mine(SHELL_CACHE)).match(e.request)),
  );
});
