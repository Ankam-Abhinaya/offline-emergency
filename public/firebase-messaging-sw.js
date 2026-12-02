/* Firebase Cloud Messaging & Web Push Service Worker */
self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

async function closeActiveSosNotification(sosId) {
  if (!sosId) return;
  try {
    const existing = await self.registration.getNotifications({
      tag: `sos-alert-${sosId}`,
    });
    for (const notif of existing) {
      notif.close();
    }
  } catch {
    // Ignore unsupported getNotifications environments
  }
}

async function broadcastToOpenClients(message) {
  try {
    const clientList = await self.clients.matchAll({
      type: 'window',
      includeUncontrolled: true,
    });
    for (const client of clientList) {
      if ('postMessage' in client) {
        client.postMessage(message);
      }
    }
  } catch {
    // Ignore client messaging errors
  }
}

self.addEventListener('push', (event) => {
  if (!event.data) return;
  let payload = {};
  try {
    payload = event.data.json();
  } catch {
    payload = {
      notification: {
        title: '🚨 EMERGENCY SOS ALERT',
        body: event.data.text(),
      },
    };
  }

  const notification = payload.notification || {};
  const data = payload.data || {};
  const eventType = data.type || 'SOS_ALERT';
  const sosId = data.sosId || '';

  // Stop further alerts & dismiss active banner when SOS is assigned, timed out, completed, or cancelled
  if (
    eventType === 'SOS_ASSIGNED_STOP' ||
    eventType === 'SOS_TIMED_OUT' ||
    eventType === 'SOS_COMPLETED' ||
    eventType === 'SOS_CANCELLED'
  ) {
    event.waitUntil(
      Promise.all([
        closeActiveSosNotification(sosId),
        broadcastToOpenClients({ type: 'FCM_BACKGROUND_EVENT', eventType, sosId, data }),
      ])
    );
    return;
  }

  if (eventType === 'SOS_ACCEPTED_SENDER') {
    const senderTitle = notification.title || 'SOS Accepted by Responder';
    const senderBody =
      notification.body ||
      `${data.responderName || 'A responder'} accepted your emergency SOS and is en route.`;
    event.waitUntil(
      Promise.all([
        self.registration.showNotification(senderTitle, {
          body: senderBody,
          tag: sosId ? `sos-sender-accepted-${sosId}` : 'sos-sender-accepted',
          requireInteraction: false,
          data,
        }),
        broadcastToOpenClients({ type: 'FCM_BACKGROUND_EVENT', eventType, sosId, data }),
      ])
    );
    return;
  }

  const title = notification.title || data.title || '🚨 EMERGENCY SOS ALERT';
  const approxDist =
    data.approximateDistanceKm && data.approximateDistanceKm !== ''
      ? `~${data.approximateDistanceKm} km away`
      : 'Nearby';
  const description = data.description || data.message || 'Urgent assistance requested.';
  const bodyLines = [
    notification.body || data.body || 'Someone nearby needs emergency help!',
    `Emergency message: ${description}`,
    `Distance: ${approxDist}`,
    'Location: Open GPS location (Unlocks on ACCEPT SOS)',
  ];
  const tag = sosId ? `sos-alert-${sosId}` : 'sos-alert';

  event.waitUntil(
    (async () => {
      try {
        if (sosId && self.registration.getNotifications) {
          const existing = await self.registration.getNotifications({ tag });
          if (existing && existing.length > 0) {
            await broadcastToOpenClients({
              type: 'FCM_BACKGROUND_EVENT',
              eventType: 'SOS_ALERT',
              sosId,
              data,
            });
            return;
          }
        }
      } catch {
        // Proceed to display notification if getNotifications throws
      }
      await Promise.all([
        self.registration.showNotification(title, {
          body: bodyLines.join('\n'),
          tag,
          requireInteraction: true,
          renotify: false,
          vibrate: [300, 120, 300, 120, 400],
          actions: [
            { action: 'accept', title: 'ACCEPT SOS' },
            { action: 'reject', title: 'REJECT SOS' },
          ],
          data,
        }),
        broadcastToOpenClients({
          type: 'FCM_BACKGROUND_EVENT',
          eventType: 'SOS_ALERT',
          sosId,
          data,
        }),
      ]);
    })()
  );
});

self.addEventListener('notificationclick', (event) => {
  const clickedNotif = event.notification;
  const data = clickedNotif.data || {};
  const sosId = data.sosId || '';
  const action = event.action || 'open';

  clickedNotif.close();

  const targetAction =
    action === 'accept' ? 'accept' : action === 'reject' ? 'reject' : 'open';
  const queryStr = sosId
    ? `/?sosAction=${encodeURIComponent(targetAction)}&sosId=${encodeURIComponent(sosId)}`
    : '/';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if ('postMessage' in client) {
          client.postMessage({
            type: 'FCM_NOTIFICATION_ACTION',
            action: targetAction,
            sosId,
            data,
          });
        }
        if ('focus' in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(queryStr);
      }
      return undefined;
    })
  );
});
