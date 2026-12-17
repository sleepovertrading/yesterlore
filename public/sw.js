// Yesterlore service worker: shows the daily reminder. It keeps no offline copy of the app.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  event.waitUntil((async () => {
    let body = "Today's question is ready.";
    let title = 'Yesterlore';
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 4000);
      const res = await fetch('/api/today', { credentials: 'include', signal: ctrl.signal });
      clearTimeout(timer);
      if (res.ok) {
        const data = await res.json();
        if (data.prompt && data.prompt.status === 'open') {
          body = data.prompt.question;
          // A streak worth keeping goes in the title, and the app's icon gets a dot until today's question is answered.
          if (data.streak && data.streak.days >= 2 && !data.streak.today) title = `${data.streak.days} days in a row. Today makes ${data.streak.days + 1}.`;
          if (!data.answer && self.navigator && self.navigator.setAppBadge) { try { await self.navigator.setAppBadge(1); } catch (e) {} }
        }
        else if (data.prompt) body = 'Reminders are working. See you tomorrow.';
      }
    } catch (err) { /* fall back to the plain reminder */ }
    await self.registration.showNotification(title, {
      body, icon: '/icons/icon-192.png', badge: '/icons/badge-96.png', tag: 'yesterlore-daily', data: { url: '/' },
    });
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of windows) {
      if ('focus' in w) { await w.focus(); if ('navigate' in w) { try { await w.navigate('/'); } catch (e) {} } return; }
    }
    await self.clients.openWindow('/');
  })());
});
