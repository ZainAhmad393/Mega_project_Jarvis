// J.A.R.V.I.S HUD Service Worker — immediate activation, network-first HTML, and Web Push reminder actions
const BUILD_HASH = "__JARVIS_BUILD_HASH__";
const CACHE_NAME = `jarvis-hud-${BUILD_HASH}`;
const STATIC_ASSETS = [
  `/face/app.js?v=${BUILD_HASH}`,
  `/face/voiceGuard.js?v=${BUILD_HASH}`,
  `/face/turnManager.js?v=${BUILD_HASH}`,
  `/face/shell.js?v=${BUILD_HASH}`,
  `/face/manifest.json?v=${BUILD_HASH}`,
  `/face/icons/icon-192.png?v=${BUILD_HASH}`,
  `/face/icons/icon-512.png?v=${BUILD_HASH}`,
  `/face/icons/apple-touch-icon.png?v=${BUILD_HASH}`,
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
          .filter((k) => k !== CACHE_NAME)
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

  // Versioned JS / vendor / icon assets: network-first when unversioned, cache only exact ?v= build hash match
  if (
    url.pathname === "/face/app.js" ||
    url.pathname === "/face/voiceGuard.js" ||
    url.pathname === "/face/turnManager.js" ||
    url.pathname === "/face/shell.js" ||
    url.pathname.startsWith("/face/vendor/") ||
    url.pathname.startsWith("/face/icons/") ||
    url.pathname === "/favicon.jpg" ||
    url.pathname === "/face/manifest.json"
  ) {
    if (!url.searchParams.has("v") || url.searchParams.get("v") !== BUILD_HASH) {
      event.respondWith(
        fetch(new Request(req, { cache: "no-store" })).catch(() => caches.match(req))
      );
      return;
    }
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(req);
        if (cached) return cached;
        const fresh = await fetch(new Request(req, { cache: "no-store" }));
        if (fresh && fresh.ok) {
          cache.put(req, fresh.clone()).catch(() => {});
        }
        return fresh;
      })
    );
  }
});

self.addEventListener("push", (event) => {
  let payload = {};
  if (event.data) {
    try {
      payload = event.data.json();
    } catch {
      try {
        payload = { title: "J.A.R.V.I.S Reminder", body: event.data.text() };
      } catch {
        payload = {};
      }
    }
  }

  const title = String(payload.title || "J.A.R.V.I.S Reminder");
  const body = String(payload.body || "You have a scheduled reminder.");
  const urgent = Boolean(payload.urgent);
  const actions = Array.isArray(payload.actions)
    ? payload.actions
        .filter((a) => a && typeof a.action === "string" && typeof a.title === "string")
        .slice(0, 3)
        .map((a) => ({ action: a.action, title: a.title }))
    : [];

  const options = {
    body,
    icon: "/face/icons/icon-192.png",
    badge: "/face/icons/icon-192.png",
    tag: String(payload.tag || (payload.todoId ? `jarvis-todo-${payload.todoId}-${payload.bucket || "due"}` : "jarvis-reminder")),
    renotify: true,
    requireInteraction: urgent,
    vibrate: urgent ? [240, 120, 240] : [140, 80, 140],
    actions,
    data: {
      url: String(payload.url || "/?tab=tasks"),
      todoId: payload.todoId ?? null,
      bucket: payload.bucket || "due",
      actionTokens: payload.actionTokens && typeof payload.actionTokens === "object" ? payload.actionTokens : {},
    },
  };

  event.waitUntil(
    (async () => {
      await self.registration.showNotification(title, options);
      const allClients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of allClients) {
        try {
          client.postMessage({
            type: "REMINDER_SYNC",
            todoId: options.data.todoId,
            bucket: options.data.bucket,
          });
        } catch {}
      }
    })()
  );
});

self.addEventListener("notificationclick", (event) => {
  const notif = event.notification;
  const notifData = (notif && notif.data) || {};
  const action = String(event.action || "");
  const todoId = notifData.todoId;
  const actionTokens = notifData.actionTokens || {};
  notif.close();

  const focusOrOpenTasks = async (targetUrl) => {
    const allClients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of allClients) {
      if ("focus" in client) {
        try {
          await client.focus();
          client.postMessage({ type: "NAVIGATE_TAB", tab: "tasks", todoId });
          return;
        } catch {}
      }
    }
    if (self.clients.openWindow) {
      await self.clients.openWindow(targetUrl || "/?tab=tasks");
    }
  };

  if (
    todoId !== null &&
    todoId !== undefined &&
    (action === "done" || action === "snooze_10" || action === "snooze_60") &&
    actionTokens[action]
  ) {
    event.waitUntil(
      (async () => {
        let ok = false;
        try {
          const res = await fetch(`/api/reminders/${encodeURIComponent(String(todoId))}/notif-action`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action, token: actionTokens[action] }),
          });
          ok = res.ok;
        } catch {
          ok = false;
        }
        const allClients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
        for (const client of allClients) {
          try {
            client.postMessage({ type: "REMINDER_SYNC", todoId, action, ok });
          } catch {}
        }
        if (!ok) {
          await focusOrOpenTasks(notifData.url || "/?tab=tasks");
        }
      })()
    );
    return;
  }

  event.waitUntil(focusOrOpenTasks(notifData.url || "/?tab=tasks"));
});

self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    (async () => {
      const allClients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of allClients) {
        try {
          client.postMessage({ type: "PUSH_SUBSCRIPTION_CHANGED" });
        } catch {}
      }
    })()
  );
});
