// Keeps the app's own files, so it opens without a connection, and shows notifications while acobot is closed.
// The notes come from apps/server/src/push.ts. The chats themselves are kept by the page (src/saved.ts).
const PAGE = '/';
// How long the network may take to bring the page before the kept one is shown.
const PATIENCE_MS = 2000;

// For a path it does not have, the server answers with the page. That is no file of ours.
const isPage = (response) => (response.headers.get('content-type') ?? '').includes('text/html');

// A browser that cannot keep anything (a full disk) still gets everything from the network.
const store = () => caches.open('acobot');
async function kept(path) {
  try {
    return await (await store()).match(path, { ignoreVary: true });
  } catch {}
}
async function keep(path, response) {
  try {
    await (await store()).put(path, response);
    return true;
  } catch {
    return false;
  }
}

// Names in assets/ change with every build, so a kept one is always right.
async function asset(path) {
  const found = await kept(path);
  if (found) return found;
  const response = await fetch(path);
  if (!response.ok || isPage(response)) return response;
  // Fails when the connection is lost halfway.
  await response.clone().blob();
  await keep(path, response.clone());
  return response;
}

// Fails unless every file this page starts with is here. `inUse` says whether an older page may still need its files.
async function keepPage(response, inUse = () => false) {
  if (!response.ok || !isPage(response)) throw Error('Not the page');
  const html = await response.clone().text();
  if ((await (await kept(PAGE))?.text()) === html) return;
  const files = [...html.matchAll(/"(\/assets\/[^"]+)"/g)].map((m) => m[1]);
  for (const file of await Promise.all(files.map(asset))) if (!file.ok || isPage(file)) throw Error('Missing a file');
  for (const file of files) if (!(await kept(file))) return;
  if (!(await keep(PAGE, response)) || inUse()) return;
  const cache = await store();
  for (const { url } of await cache.keys())
    if (![PAGE, ...files].includes(new URL(url).pathname)) await cache.delete(url);
}

// When this fails there is no new worker, and the page tries again at its next connection.
self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(fetch(PAGE).then((response) => keepPage(response)));
});
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const { origin, pathname } = new URL(request.url);
  if (origin !== self.location.origin || request.method !== 'GET') return;
  if (pathname.startsWith('/assets/')) return event.respondWith(asset(pathname));
  // Pages that bots made are under /api/.
  if (request.mode !== 'navigate' || pathname.startsWith('/api/')) return;
  const older = kept(PAGE);
  let late = false;
  const fresh = fetch(request).then(async (response) => {
    // Without an older page to fall back on there is nothing to wait for.
    const done = response.ok && isPage(response) && keepPage(response.clone(), () => late);
    if (await older) {
      if (response.status >= 500) throw Error('The server is down');
      await done;
    } else if (done) event.waitUntil(done.catch(() => {}));
    return response;
  });
  const patience = new Promise((resolve) => setTimeout(resolve, PATIENCE_MS)).then(() => void (late = true));
  // The page from the server when all of it arrives in time, so an update shows on the next open.
  event.respondWith(Promise.race([fresh.catch(() => {}), patience]).then(async (now) => now ?? (await older) ?? fresh));
  event.waitUntil(fresh.catch(() => {}));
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
