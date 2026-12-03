self.addEventListener('push', (event) => {
  let payload = {
    title: 'VoiceScript Studio',
    body: 'You have a scheduled reminder.',
    url: '/',
    tag: 'voicescript-reminder',
  };

  try {
    if (event.data) {
      const parsed = event.data.json();
      payload = {
        ...payload,
        ...parsed,
      };
    }
  } catch {
    if (event.data) {
      payload.body = event.data.text();
    }
  }

  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: '/api/branding/logo',
      badge: '/api/branding/logo',
      tag: payload.tag || 'voicescript-reminder',
      renotify: false,
      requireInteraction: true,
      data: {
        url: payload.url || '/',
      },
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl =
    (event.notification.data && event.notification.data.url) || '/';

  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((clients) => {
        for (const client of clients) {
          if ('focus' in client) {
            return client.focus().then((focused) => {
              if (focused && 'navigate' in focused && targetUrl) {
                return focused.navigate(targetUrl).catch(() => undefined);
              }
              return focused;
            });
          }
        }
        if (self.clients.openWindow) {
          return self.clients.openWindow(targetUrl);
        }
        return undefined;
      })
  );
});
