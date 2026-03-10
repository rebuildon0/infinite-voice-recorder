'use strict';
// =============================================================
// Service Worker — バックグラウンド録音通知 & 保存アクション
// =============================================================

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

// メインページからのメッセージ
self.addEventListener('message', (event) => {
    const { type } = event.data || {};

    if (type === 'SHOW_NOTIFICATION') {
        const { mins, secs } = event.data;
        const body = `${mins}:${String(secs).padStart(2, '0')} バッファリング中`;
        self.registration.showNotification('🎙️ 録音中 — Infinite Voice Recorder', {
            body,
            tag: 'ivr-recording',
            renotify: false,
            silent: true,
            requireInteraction: true,
            actions: [
                { action: 'save',      title: '💾 保存' },
                { action: 'open',      title: '🔍 開く' },
            ],
        });
    }

    if (type === 'UPDATE_NOTIFICATION') {
        // 既存の通知を更新（リドロー）
        self.registration.getNotifications({ tag: 'ivr-recording' }).then(list => {
            if (list.length === 0) return; // 通知がなければ何もしない
            const { mins, secs } = event.data;
            const body = `${mins}:${String(secs).padStart(2, '0')} バッファリング中`;
            self.registration.showNotification('🎙️ 録音中 — Infinite Voice Recorder', {
                body,
                tag: 'ivr-recording',
                renotify: false,
                silent: true,
                requireInteraction: true,
                actions: [
                    { action: 'save', title: '💾 保存' },
                    { action: 'open', title: '🔍 開く' },
                ],
            });
        });
    }

    if (type === 'DISMISS_NOTIFICATION') {
        self.registration.getNotifications({ tag: 'ivr-recording' })
            .then(list => list.forEach(n => n.close()));
    }
});

// 通知クリック
self.addEventListener('notificationclick', (event) => {
    event.notification.close();

    const action = event.action;

    event.waitUntil(
        self.clients.matchAll({ type: 'window', includeUncontrolled: true })
            .then(clientList => {
                const appClient = clientList.find(c => c.visibilityState !== undefined) || clientList[0];

                if (action === 'save') {
                    if (appClient) {
                        appClient.postMessage({ type: 'SAVE_FROM_BG' });
                        return appClient.focus();
                    }
                } else {
                    // 'open' or default tap
                    if (appClient) return appClient.focus();
                    if (self.clients.openWindow) return self.clients.openWindow('./');
                }
            })
    );
});
