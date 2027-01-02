// The server prefixes this file with the current build's asset list and revision.
// Cache only the executable shell. Replicas own public results, app packages and private data.
/* global revision, assets */
const prefix = "daybreak-shell-";
const name = prefix + revision;
const files = new Set(["/offline.html", "/dawn.svg", ...assets]);
self.addEventListener("install", (event) => {
    event.waitUntil(caches.open(name).then((cache) => cache.addAll([...files])));
});
self.addEventListener("activate", (event) => {
    event.waitUntil(
        (async () => {
            for (const key of await caches.keys())
                if (key.startsWith(prefix) && key !== name) await caches.delete(key);
            await self.clients.claim();
        })()
    );
});
self.addEventListener("fetch", (event) => {
    const request = event.request;
    const url = new URL(request.url);
    if (url.origin !== self.location.origin || request.method !== "GET") return;
    if (request.mode === "navigate" && url.pathname === "/") {
        event.respondWith(fetch(request).catch(async () => (await caches.open(name)).match("/offline.html")));
    } else if (files.has(url.pathname)) {
        event.respondWith(
            (async () => (await (await caches.open(name)).match(url.pathname)) ?? fetch(request))()
        );
    }
});
