// 浏览器推送的 Service Worker（M6 任务 15，工程决定 14）。
// 推送负载：{ title, body, url, goto, id, type, level, tag }；点击通知打开（或聚焦）游戏页面并带上 ?goto=。
self.addEventListener('push', (event) => {
  let p = {};
  try {
    p = event.data ? event.data.json() : {};
  } catch {
    p = { title: '星际战舰', body: event.data ? event.data.text() : '' };
  }
  const title = p.title || '星际战舰';
  event.waitUntil(
    self.registration.showNotification(title, {
      body: p.body || '',
      tag: p.tag || undefined,
      renotify: !!p.tag,
      requireInteraction: p.level === 'urgent',
      data: { url: p.url || (p.goto ? `/?goto=${encodeURIComponent(p.goto)}` : '/') },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const c of list) {
        if ('focus' in c) {
          c.navigate(url).catch(() => undefined);
          return c.focus();
        }
      }
      return self.clients.openWindow(url);
    }),
  );
});
