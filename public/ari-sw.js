const SHELL = "ari-remote-shell-v1";
const SHELL_URLS = ["/remote", "/manifest.webmanifest", "/ari-icon.svg"];
self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(SHELL).then((cache) => cache.addAll(SHELL_URLS)));
  self.skipWaiting();
});
self.addEventListener("activate", (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((key) => key !== SHELL).map((key) => caches.delete(key)))));
  self.clients.claim();
});
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== location.origin) return;
  if (url.pathname.startsWith("/api/")) {
    event.respondWith(fetch(event.request, { cache: "no-store" }));
    return;
  }
  if (!url.pathname.startsWith("/remote") && url.pathname !== "/manifest.webmanifest" && url.pathname !== "/ari-icon.svg") return;
  event.respondWith(fetch(event.request).then((response) => {
    if (response.ok) caches.open(SHELL).then((cache) => cache.put(event.request, response.clone()));
    return response;
  }).catch(() => caches.match(event.request).then((cached) => cached || caches.match("/remote"))));
});
