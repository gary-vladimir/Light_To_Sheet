// The end of the service worker. With SERVICE_WORKER=off the server gives this
// out as /sw.js: a browser that still has the real one finds it at the next
// visit, takes it for the new version, and is rid of the worker and of
// everything it kept. See DEPLOYMENT.md, "Switching the service worker off".

self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("activate", (event) => event.waitUntil((async () => {
  for (const name of await caches.keys()) await caches.delete(name);
  await self.registration.unregister();
})()));
