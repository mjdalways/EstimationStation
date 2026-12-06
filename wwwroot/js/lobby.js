(function () {
    const form = document.getElementById('lobby-form');
    const playerName = document.getElementById('playerName');
    const roomName = document.getElementById('lobby-room-name');
    const joinMode = document.getElementById('join-mode');
    const pin = document.getElementById('joinPinInput');
    const pinField = document.getElementById('lobby-pin-field');
    const submit = document.getElementById('lobby-submit');

    // Match the server's canonical room key and the PIN storage key used by room.js.
    function normalizeRoom(name) {
        return name.split('').filter(character => /^[\p{L}\p{Nd}_-]$/u.test(character)).join('').toLowerCase();
    }

    function recentRooms() {
        try {
            const rooms = JSON.parse(localStorage.getItem('es_recentRooms') || '[]');
            return Array.isArray(rooms) ? rooms.filter(name => typeof name === 'string' && name.trim()) : [];
        } catch { return []; }
    }

    function applyMode() {
        pin.disabled = pinField.hidden = !joinMode.checked;
        submit.textContent = joinMode.checked ? 'Join room' : 'Create room';
    }

    function enterRoom(candidate, joining) {
        const name = playerName.value.trim();
        if (!name) {
            playerName.setCustomValidity('Enter your name.');
            playerName.reportValidity();
            return;
        }

        const room = normalizeRoom(candidate.trim());
        if (!room || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(room)) {
            roomName.setCustomValidity('Choose a room name with letters or numbers that is not a reserved device name.');
            roomName.reportValidity();
            return;
        }

        try {
            const enteredPin = pin.value.trim();
            if (joining && enteredPin) sessionStorage.setItem('es_roomPin_' + room, enteredPin);
        } catch { /* The room will prompt for its PIN if browser storage is unavailable. */ }
        try {
            localStorage.setItem('es_playerName', name);
            const previous = recentRooms().filter(recent => normalizeRoom(recent) !== room);
            localStorage.setItem('es_recentRooms', JSON.stringify([candidate.trim(), ...previous].slice(0, 5)));
        } catch { /* Still enter the room if recent rooms cannot be saved. */ }

        window.location.href = `/room/${encodeURIComponent(candidate.trim())}?name=${encodeURIComponent(name)}`;
    }

    function showRecentRooms() {
        const rooms = recentRooms();
        if (!rooms.length) return;
        const list = document.getElementById('recentRoomsList');
        document.getElementById('recentRoomsSection').hidden = false;
        for (const room of rooms) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'recent-room-btn';
            button.textContent = room;
            try {
                if (sessionStorage.getItem('es_roomPin_' + normalizeRoom(room))) {
                    button.append(' 🔒');
                    button.title = 'PIN saved for this session';
                }
            } catch { /* The shortcut still works without storage. */ }
            button.addEventListener('click', () => {
                joinMode.checked = true;
                applyMode();
                roomName.value = room;
                roomName.setCustomValidity('');
                pin.value = '';
                enterRoom(room, true);
            });
            list.append(button);
        }
    }

    form.addEventListener('change', event => { if (event.target.name === 'room-mode') applyMode(); });
    form.addEventListener('submit', event => {
        event.preventDefault();
        enterRoom(roomName.value, joinMode.checked);
    });
    playerName.addEventListener('input', () => playerName.setCustomValidity(''));
    roomName.addEventListener('input', () => roomName.setCustomValidity(''));
    try { playerName.value = localStorage.getItem('es_playerName') || ''; } catch { /* Storage is optional. */ }
    applyMode();
    showRecentRooms();
})();
