const inviteRoom = document.getElementById('estimation-lobby').dataset.inviteRoom || '';

// C3: mirrors RoomService.NormalizeName (server-side canonical room key) so a PIN saved
// here under the raw typed name is found by room.js, which reads it back under
// ROOM_CONFIG.roomName — the already-normalized name the server hands the room page.
function _normalizeRoomName(r) {
    return (r || '').split('').filter(c => /^[\p{L}\p{Nd}_-]$/u.test(c)).join('').toLowerCase();
}

function _validateRoomName(room) {
    const key = _normalizeRoomName(room);
    if (!key || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(key)) {
        alert('Choose a room name with letters or numbers that is not a reserved device name.');
        return false;
    }
    return true;
}

function createRoom() {
    const name = document.getElementById('playerName').value.trim();
    const room = document.getElementById('createRoomName').value.trim();
    if (!name) { alert('Please enter your name.'); return; }
    if (!room) { alert('Please enter a room name.'); return; }
    if (!_validateRoomName(room)) return;
    saveToLocalStorage(name, room);
    window.location.href = `/room/${encodeURIComponent(room)}?name=${encodeURIComponent(name)}`;
}

function joinRoom() {
    const name = document.getElementById('playerName').value.trim();
    const room = document.getElementById('joinRoomName').value.trim();
    if (!name) { alert('Please enter your name.'); return; }
    if (!room) { alert('Please enter a room name.'); return; }
    if (!_validateRoomName(room)) return;
    // F: save PIN to sessionStorage so room.js picks it up on JoinRoom
    const pin = (document.getElementById('joinPinInput')?.value || '').trim();
    if (pin) sessionStorage.setItem('es_roomPin_' + _normalizeRoomName(room), pin);
    saveToLocalStorage(name, room);
    window.location.href = `/room/${encodeURIComponent(room)}?name=${encodeURIComponent(name)}`;
}

function saveToLocalStorage(name, room) {
    localStorage.setItem('es_playerName', name);
    let rooms = JSON.parse(localStorage.getItem('es_recentRooms') || '[]');
    rooms = rooms.filter(r => r !== room);
    rooms.unshift(room);
    rooms = rooms.slice(0, 5);
    localStorage.setItem('es_recentRooms', JSON.stringify(rooms));
}

// C6: rooms[] comes from localStorage — normally just names we ourselves saved, but it's
// still attacker-controllable (shared machine, browser extension, imported settings), so
// build these buttons via DOM APIs (textContent/dataset) instead of innerHTML string
// concatenation — no escaping scheme to get wrong.
function loadRecentRooms() {
    const rooms = JSON.parse(localStorage.getItem('es_recentRooms') || '[]');
    if (rooms.length === 0) return;
    const section = document.getElementById('recentRoomsSection');
    const list = document.getElementById('recentRoomsList');
    section.style.display = 'block';
    list.innerHTML = '';
    rooms.forEach(r => {
        const hasCachedPin = !!sessionStorage.getItem('es_roomPin_' + _normalizeRoomName(r));
        const btn = document.createElement('button');
        btn.className = 'recent-room-btn';
        btn.title = (hasCachedPin ? 'PIN cached · ' : '') + r;
        btn.addEventListener('click', () => quickJoin(r));
        btn.append(document.createTextNode('🏠 ' + r));
        if (hasCachedPin) {
            const badge = document.createElement('span');
            badge.className = 'badge bg-warning text-dark';
            badge.style.fontSize = '0.6rem';
            badge.textContent = '🔒';
            btn.append(' ', badge);
        }
        list.appendChild(btn);
    });
}

function quickJoin(room) {
    const name = document.getElementById('playerName').value.trim();
    if (!name) { alert('Please enter your name first.'); return; }
    if (!_validateRoomName(room)) return;
    saveToLocalStorage(name, room);
    window.location.href = `/room/${encodeURIComponent(room)}?name=${encodeURIComponent(name)}`;
}

// Keyboard shortcuts
document.getElementById('createRoomName').addEventListener('keypress', e => { if (e.key === 'Enter') createRoom(); });
document.getElementById('joinRoomName').addEventListener('keypress', e => { if (e.key === 'Enter') joinRoom(); });

// Load on page start
const savedName = localStorage.getItem('es_playerName');
if (savedName) document.getElementById('playerName').value = savedName;

if (inviteRoom) {
    document.getElementById('joinRoomName').value = inviteRoom;
    const joinTab = document.getElementById('join-tab');
    if (joinTab && typeof bootstrap !== 'undefined') {
        bootstrap.Tab.getOrCreateInstance(joinTab).show();
    }
    document.getElementById('playerName').focus();
}

loadRecentRooms();
