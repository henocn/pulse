// Service worker: only handles Web Push. The text is neutral unless the server sends a preview.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    // ignore malformed payloads
  }
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windows) => {
      // The app is on screen: no notification, just ask it to fetch the new message now.
      const visible = windows.filter((w) => w.visibilityState === "visible");
      if (visible.length > 0) {
        for (const w of visible) w.postMessage({ type: "pulse:new-message" });
        return undefined;
      }
      return self.registration.showNotification(data.title || "Pulse", {
        body: data.body || "",
        icon: "/icon-192.png",
        badge: "/badge-96.png", // white silhouette on transparency: Android only keeps the alpha channel
        tag: "pulse-message",
        renotify: true,
      });
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windows) => {
      for (const w of windows) {
        if ("focus" in w) return w.focus();
      }
      return self.clients.openWindow("/");
    }),
  );
});
