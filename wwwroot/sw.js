// EstimationStation Service Worker
const CACHE_NAME = 'estimation-station-v11';
const STATIC_ASSETS = [
    '/css/site.css',
    '/js/site.js',
    '/js/fiveletters.js',
    '/js/crossword.js',
    '/lib/bootstrap/dist/css/bootstrap.min.css',
    '/lib/bootstrap/dist/js/bootstrap.bundle.min.js',
    '/lib/jquery/dist/jquery.min.js',
    '/manifest.json',
    '/favicon.ico',
    '/icons/icon-192.png',
    '/icons/icon-512.png',
    '/icons/apple-touch-icon.png'
];

self.addEventListener('install', event => {
    event.waitUntil(
        caches.open(CACHE_NAME).then(cache => cache.addAll(STATIC_ASSETS)).catch(err => console.warn('[SW] Cache install failed:', err))
    );
    self.skipWaiting();
});

self.addEventListener('activate', event => {
    event.waitUntil(
        caches.keys().then(keys =>
            Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k)))
        )
    );
    self.clients.claim();
});

self.addEventListener('fetch', event => {
    // Only cache GET requests for static assets; skip SignalR/API
    if (event.request.method !== 'GET') return;
    const url = new URL(event.request.url);
    if (url.origin !== self.location.origin || url.pathname.startsWith('/pokerhub') || url.pathname.startsWith('/api/')) return;
    // Never cache the admin usage report or the stats beacon.
    if (url.pathname.startsWith('/admin/') || url.pathname.startsWith('/_stats/')) return;

    // Navigation requests should prefer fresh HTML so updates appear without hard refresh.
    if (event.request.mode === 'navigate') {
        event.respondWith(
            fetch(event.request)
                .then(response => {
                    const clone = response.clone();
                    caches.open(CACHE_NAME).then(cache => cache.put(event.request, clone));
                    return response;
                })
                .catch(() => caches.match(event.request).then(cached => cached || caches.match('/')))
        );
        return;
    }

    event.respondWith(
        caches.match(event.request).then(cached => cached || fetch(event.request))
    );
});

self.addEventListener('push', event => {
    let room;
    try { room = event.data?.json()?.room; } catch { return; }
    if (typeof room !== 'string' || !room || room.length > 200) return;
    event.waitUntil(self.registration.showNotification('Estimation room is starting', {
        body: `Join ${room} when you’re ready.`, icon: '/icons/icon-192.png', tag: 'starting-' + room, data: { room }
    }));
});

self.addEventListener('notificationclick', event => {
    event.notification.close();
    const room = event.notification.data?.room;
    if (typeof room !== 'string' || !room) return;
    const url = new URL('/', self.location.origin);
    url.searchParams.set('room', room);
    event.waitUntil(self.clients.matchAll({ type: 'window' }).then(clients => {
        const open = clients.find(client => client.url === url.href);
        return open ? open.focus() : self.clients.openWindow(url.href);
    }));
});
