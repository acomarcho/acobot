// Keeps the app's own files, so it opens without a connection, and shows notifications while acobot is closed.
// The notes come from apps/server/src/push.ts. The chats themselves are kept by the page (src/saved.ts).
const PAGE = '/';
// How long the network may take to bring the page before the kept one is shown.
const PATIENCE_MS = 2000;

const store = () => caches.open('acobot');
// For a path it does not have, the server answers with the page. That is no file of ours.
const isPage = (response) => (response.headers.get('content-type') ?? '').includes('text/html');

// Names in assets/ change with every build, so a kept one is always right.
async function asset(path) {
  const cache = await store();
  const kept = await cache.match(path, { ignoreVary: true });
  if (kept) return kept;
  const response = await fetch(path);
  if (response.ok && !isPage(response)) await cache.put(path, response.clone());
  return response;
}

async function keepPage(response) {
  if (!response.ok || !isPage(response)) return;
  const html = await response.clone().text();
  const cache = await store();
  if ((await (await cache.match(PAGE))?.text()) === html) return;
  const files = [...html.matchAll(/"(\/assets\/[^"]+)"/g)].map((m) => m[1]);
  // The page last, so a kept page always has the files it starts with.
  for (const file of await Promise.all(files.map(asset))) if (!file.ok || isPage(file)) return;
  await cache.put(PAGE, response);
  // What is left is from an older build.
  for (const { url } of await cache.keys())
    if (![PAGE, ...files].includes(new URL(url).pathname)) await cache.delete(url);
}

// The page from the server when that works, so an update shows on the next open.
async function openPage(fresh) {
  const response = await Promise.race([fresh.catch(() => {}), new Promise((r) => setTimeout(r, PATIENCE_MS))]);
  if (response?.ok) return response;
  return (await (await store()).match(PAGE)) ?? fresh;
}

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    fetch(PAGE)
      .then(keepPage)
      .catch(() => {}),
  );
});
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const { origin, pathname } = new URL(request.url);
  if (origin !== self.location.origin || request.method !== 'GET') return;
  if (pathname.startsWith('/assets/')) return event.respondWith(asset(pathname));
  // Pages that bots made are under /api/.
  if (request.mode !== 'navigate' || pathname.startsWith('/api/')) return;
  const fresh = fetch(request);
  const copy = fresh.then((response) => response.clone());
  event.waitUntil(copy.then(keepPage).catch(() => {}));
  event.respondWith(openPage(fresh));
});

// Every push shows something. iOS takes the permission away from an app that stays silent.
self.addEventListener('push', (event) => {
  const { title, body, path, alert } = event.data.json();
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: '/icon-192.png',
      tag: path,
      renotify: alert,
      data: path,
    }),
  );
});

// An open window goes to the chat by itself (see main.tsx), so nothing in it is reloaded.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const path = event.notification.data;
  event.waitUntil(
    (async () => {
      const [open] = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      if (!open) return self.clients.openWindow(path);
      open.postMessage(path);
      await open.focus();
    })(),
  );
});
