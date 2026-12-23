// Shows notifications while acobot is closed. It handles nothing else: no page or file is kept or served from here.
// The notes come from apps/server/src/push.ts.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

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
