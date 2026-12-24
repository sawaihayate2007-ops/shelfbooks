const CACHE = "shelfbooks-v38";
const SHELL = ["./", "index.html", "styles.css?v=20261224z11", "app.js?v=20261224z11", "icon.svg", "manifest.webmanifest", "vendor/pdf.min.mjs", "vendor/pdf.worker.min.mjs"];

self.addEventListener("install", event => {
  event.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});
self.addEventListener("fetch", event => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET") return;
  // CDNの部品（PDF.jsなど）は一度取れたらキャッシュしてオフラインでも開けるようにする
  if (url.origin !== self.location.origin) {
    event.respondWith(
      caches.match(event.request).then(hit => hit || fetch(event.request).then(res => {
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put(event.request, copy));
        return res;
      }))
    );
    return;
  }
  event.respondWith(
    fetch(event.request)
      .then(res => {
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put(event.request, copy));
        return res;
      })
      .catch(() => caches.match(event.request, {ignoreSearch: true}))
  );
});
