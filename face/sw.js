// J.A.R.V.I.S HUD Service Worker — immediate activation & network-first HTML so deploys never serve stale assets
const BUILD_HASH = "__JARVIS_BUILD_HASH__";
const CACHE_NAME = `jarvis-hud-${BUILD_HASH}`;
const STATIC_ASSETS = [
  `/face/app.js?v=${BUILD_HASH}`,
  `/face/manifest.json?v=${BUILD_HASH}`,
  `/favicon.jpg?v=${BUILD_HASH}`,
];

self.addEventListener("install", (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(STATIC_ASSETS).catch(() => {}))
      .catch(() => {})
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => k.startsWith("jarvis-hud-") && k !== CACHE_NAME)
          .map((k) => caches.delete(k))
      );
      await self.clients.claim();
      const allClients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of allClients) {
        try {
          client.postMessage({ type: "SW_UPDATED", version: BUILD_HASH });
        } catch {}
      }
    })()
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/ws")) return;

  // Always fetch fresh HTML/document requests (never serve stale index.html after deploy)
  if (
    req.mode === "navigate" ||
    url.pathname === "/" ||
    url.pathname === "/face/" ||
    url.pathname === "/face/index.html"
  ) {
    event.respondWith(
      fetch(new Request(req, { cache: "no-store" })).catch(() => caches.match(req))
    );
    return;
  }

  // Versioned JS / vendor / icon assets: network with cache update
  if (
    url.pathname === "/face/app.js" ||
    url.pathname.startsWith("/face/vendor/") ||
    url.pathname === "/favicon.jpg" ||
    url.pathname === "/face/manifest.json"
  ) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(req);
        if (cached) return cached;
        const fresh = await fetch(req);
        if (fresh && fresh.ok) {
          cache.put(req, fresh.clone()).catch(() => {});
        }
        return fresh;
      })
    );
  }
});
