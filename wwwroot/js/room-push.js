(function () {
    const section = document.getElementById('roomPushControls');
    if (!section) return;
    const watch = section.querySelector('[data-watch]');
    const notify = section.querySelector('[data-notify]');
    const status = section.querySelector('[data-push-status]');
    let publicKey;
    let subscribed = false;

    window.RoomPush = {
        configure(key, watching) {
            publicKey = key;
            subscribed = watching === true;
            section.hidden = !key;
            watch.hidden = !('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window);
            watch.textContent = subscribed ? 'Stop room alerts' : 'Get room alerts';
        }
    };

    watch.addEventListener('click', async () => {
        if (!publicKey || !connection) return;
        watch.disabled = true;
        try {
            if (subscribed) {
                await connection.invoke('UpdateRoomPush', null, null, null);
            } else {
                if (await Notification.requestPermission() !== 'granted') throw new Error('This browser has blocked notifications.');
                const registration = await navigator.serviceWorker.ready;
                const key = publicKey.replace(/-/g, '+').replace(/_/g, '/');
                const applicationServerKey = Uint8Array.from(atob(key + '='.repeat((4 - key.length % 4) % 4)), c => c.charCodeAt(0));
                const subscription = await registration.pushManager.getSubscription()
                    || await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
                const data = subscription.toJSON();
                await connection.invoke('UpdateRoomPush', data.endpoint, data.keys.p256dh, data.keys.auth);
            }
            window.RoomPush.configure(publicKey, !subscribed);
            status.textContent = subscribed ? 'Room alerts are on.' : 'Room alerts are off.';
        } catch (error) { status.textContent = error.message || 'Could not change room alerts.'; }
        finally { watch.disabled = false; }
    });

    notify.addEventListener('click', async () => {
        if (!publicKey || !roomState.isHost || !connection) return;
        notify.disabled = true;
        status.textContent = 'Sending…';
        try {
            const count = await connection.invoke('NotifyRoomStarting');
            status.textContent = count ? `Sent to ${count} subscribed ${count === 1 ? 'browser' : 'browsers'}.` : 'No subscribed browsers received an alert.';
        } catch (error) { status.textContent = error.message || 'Could not send room alerts.'; }
        finally { notify.disabled = false; }
    });
})();
