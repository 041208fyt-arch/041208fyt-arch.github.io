// App shell: fresh HTML when online, fast cached assets/data after first use.
const CACHE = "my-music-shell-v3";
const SHELL = ["./index.html", "./manifest.json", "./icon.svg", "./musicfree-plugin-runtime.js", "./musicfree-plugin-worker.js"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || request.method !== "GET") return;

  const isSeedData = url.pathname.includes("/music/playlist-data/") && url.pathname.endsWith(".json");
  if (isSeedData) {
    event.respondWith(
      caches.match(request).then((cached) => {
        if (cached) return cached;
        return fetch(request).then((response) => {
          if (!response.ok) return response;
          const copy = response.clone();
          return caches.open(CACHE).then((cache) => cache.put(request, copy)).then(() => response);
        });
      })
    );
    return;
  }

  const isShell = url.pathname.endsWith("/index.html") || url.pathname.endsWith("/manifest.json") ||
    url.pathname.endsWith("/icon.svg") || url.pathname.endsWith("/music/") ||
    url.pathname.endsWith("/musicfree-plugin-runtime.js") ||
    url.pathname.endsWith("/musicfree-plugin-worker.js");
  if (!isShell) return;

  const cached = caches.match(request);
  const network = fetch(request);
  const cacheUpdate = network.then((response) => {
    if (response.ok) return caches.open(CACHE).then((cache) => cache.put(request, response.clone()));
  }).catch(() => undefined);
  event.waitUntil(cacheUpdate);

  const isDocument = request.mode === "navigate" || url.pathname.endsWith("/index.html") || url.pathname.endsWith("/music/");
  if (isDocument) {
    event.respondWith(network.catch(() =>
      cached.then((hit) => hit || caches.match("./index.html"))
    ));
  } else {
    event.respondWith(cached.then((hit) => hit || network));
  }
});
