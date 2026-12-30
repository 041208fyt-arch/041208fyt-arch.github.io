// App shell: fresh HTML when online, fast cached assets/data after first use.
const CACHE_PREFIX = "my-music-shell-";
const CACHE = CACHE_PREFIX + "v108";
const SHELL = ["./index.html", "./manifest.json", "./icon.svg", "./musicfree-plugin-runtime.js", "./musicfree-plugin-worker.js"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      // CacheStorage is shared by every app on the same origin. Only retire
      // previous My Music shell caches; never delete another app's caches.
      .then((keys) => Promise.all(
        keys.filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE)
          .map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || request.method !== "GET") return;

  const isSeedData =
    url.pathname.includes("/music/playlist-data/") &&
    url.pathname.endsWith(".json");

  if (isSeedData) {
    // Network-first keeps playlist index/chunks fresh after a deployment,
    // while preserving an offline copy as a fallback.
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      try {
        const response = await fetch(request, { cache: "no-cache" });
        if (response.ok&&!response.redirected) await cache.put(request, response.clone());
        return response;
      } catch (error) {
        const cached = await cache.match(request);
        if (cached) return cached;
        throw error;
      }
    })());
    return;
  }

  const isShell =
    url.pathname === "/" ||
    url.pathname.endsWith("/index.html") ||
    url.pathname.endsWith("/manifest.json") ||
    url.pathname.endsWith("/icon.svg") ||
    url.pathname.endsWith("/music/") ||
    url.pathname.endsWith("/musicfree-plugin-runtime.js") ||
    url.pathname.endsWith("/musicfree-plugin-worker.js");

  if (!isShell) return;

  const isDocument =
    request.mode === "navigate" ||
    url.pathname === "/" ||
    url.pathname.endsWith("/index.html") ||
    url.pathname.endsWith("/music/");

  const cachePromise = caches.open(CACHE);
  const cached = cachePromise.then((cache) => cache.match(request));
  const network = isDocument
    ? fetch(request, { cache: "no-cache" })
    : fetch(request);

  const cacheUpdate = network.then((response) => {
    if (response.ok&&!response.redirected) {
      return cachePromise.then((cache) => cache.put(request, response.clone()));
    }
  }).catch(() => undefined);
  event.waitUntil(cacheUpdate);

  if (isDocument) {
    event.respondWith(network.catch(async () => {
      const cache = await cachePromise;
      const hit = await cache.match(request) ||
        await cache.match(new URL("./index.html", self.registration.scope).href);
      return hit || new Response("My Music is offline and no cached page is available.", {
        status: 503,
        headers: { "Content-Type": "text/plain; charset=utf-8" }
      });
    }));
  } else {
    event.respondWith((async () => {
      const cache = await cachePromise;
      const hit = await cache.match(request);
      return hit || network;
    })());
  }
});
