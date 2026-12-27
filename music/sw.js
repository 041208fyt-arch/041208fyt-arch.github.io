// App-shell cache only. API/proxy/media requests always go to network.
const CACHE = "my-music-shell-v2";
const SHELL = ["./index.html", "./manifest.json", "./icon.svg", "./musicfree-plugin-runtime.js", "./musicfree-plugin-worker.js"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  const isShell = url.origin === self.location.origin &&
    (url.pathname.endsWith("/index.html") || url.pathname.endsWith("/manifest.json") ||
     url.pathname.endsWith("/icon.svg") || url.pathname.endsWith("/music/") ||
     url.pathname.endsWith("/musicfree-plugin-runtime.js") ||
     url.pathname.endsWith("/musicfree-plugin-worker.js"));
  if (!isShell) return; // network only for everything else
  e.respondWith(
    fetch(e.request)
      .then((r) => {
        const copy = r.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copy));
        return r;
      })
      .catch(() => caches.match(e.request))
  );
});
