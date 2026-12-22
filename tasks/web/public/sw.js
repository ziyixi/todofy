// Installation and an explicit offline page only. Task responses, credentials and writes are never cached.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (event) => {
  if (event.request.mode !== 'navigate' || new URL(event.request.url).origin !== self.location.origin) return;
  event.respondWith(
    fetch(event.request).catch(
      () =>
        new Response(
          `<!doctype html>
    <html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>Tasks · Offline</title><style>
    body{font:16px system-ui;margin:15vh auto;padding:24px;max-width:480px;color:#1d2126;background:#f3f1ec}
    h1{font-size:24px}p{line-height:1.6;color:#64705b}a{color:#527a3d}
    </style><h1>Tasks is offline</h1><p>Connect to the internet, then reload to see your tasks.</p>
    <a href="/">Try again</a></html>`,
          {
            headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
          },
        ),
    ),
  );
});

// Reminders (worker/src/reminders.ts): every push shows a notification, as iOS requires, and sets the app's badge to
// Today's count when it carries one. Tapping a notification opens its task or page in the open window, else a new one.
/** How long the open window has to take a tapped link itself before it is loaded there as a page. */
const HANDOVER_MS = 2000;
/**
 * Hands `url` to the page in `window` (src/launch.ts), which opens it without a reload, so nothing typed there is lost.
 * False when no answer comes: a page from before this, or one that no longer runs.
 */
function handOver(window, url) {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => resolve(true);
    setTimeout(() => resolve(false), HANDOVER_MS);
    window.postMessage({ type: 'launch', url }, [port2]);
  });
}
self.addEventListener('push', (event) => {
  let message;
  try {
    message = event.data ? event.data.json() : {};
  } catch {
    message = {};
  }
  const title = typeof message.title === 'string' && message.title ? message.title : 'Tasks';
  const work = [
    self.registration.showNotification(title, {
      body: typeof message.body === 'string' ? message.body : '',
      tag: typeof message.tag === 'string' ? message.tag : undefined,
      data: { url: typeof message.url === 'string' && message.url.startsWith('/') ? message.url : '/' },
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
    }),
  ];
  if (typeof message.badge === 'number' && 'setAppBadge' in self.navigator)
    work.push(
      (message.badge > 0 ? self.navigator.setAppBadge(message.badge) : self.navigator.clearAppBadge()).catch(() => {}),
    );
  event.waitUntil(Promise.all(work));
});
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.url ?? '/', self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (windows) => {
      const open = windows.find((client) => new URL(client.url).origin === self.location.origin);
      if (!open) return self.clients.openWindow(url);
      await open.focus();
      if (await handOver(open, url)) return undefined;
      return open.navigate(url).catch(() => self.clients.openWindow(url));
    }),
  );
});
