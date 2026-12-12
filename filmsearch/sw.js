const CACHE = "filmsearch-v1";
self.addEventListener("install", (e) => { self.skipWaiting(); });
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(
    ks.filter((k) => k !== CACHE && k !== "filmsearch-models-v1").map((k) => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  const cacheable = url.pathname.includes("/filmsearch/assets/") ||
    url.pathname.includes("/filmsearch/pkg/") ||
    url.hostname === "huggingface.co" || url.hostname.endsWith(".hf.co") ||
    url.hostname === "cdn.jsdelivr.net";
  if (!cacheable) return;
  e.respondWith(caches.open(CACHE).then(async (cache) => {
    const hit = await cache.match(e.request);
    if (hit) return hit;
    const res = await fetch(e.request);
    if (res.ok || res.type === "opaque") cache.put(e.request, res.clone());
    return res;
  }));
});
