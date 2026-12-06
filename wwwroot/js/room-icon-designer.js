(function () {
    const button = document.getElementById('designRoomIcon');
    if (!button) return;
    const side = 16;
    const colors = [null, '#1b2435', '#ffffff', '#e74855', '#f6b63b', '#33a268', '#277bd3', '#8458c6', '#25c3b7'];
    const names = ['Erase', 'Ink', 'White', 'Red', 'Gold', 'Green', 'Blue', 'Purple', 'Teal'];
    let pixels = new Array(side * side).fill(0);
    let version = -1;
    let preview = null;

    function paint(canvas, grid) {
        const ctx = canvas.getContext('2d');
        const size = canvas.width / side;
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        pixels.forEach((color, index) => {
            const x = index % side;
            const y = Math.floor(index / side);
            if (colors[color] || grid) {
                ctx.fillStyle = colors[color] || ((x + y) % 2 ? '#eef1f4' : '#dce1e7');
                ctx.fillRect(x * size, y * size, size, size);
            }
        });
        if (grid) {
            ctx.beginPath();
            ctx.strokeStyle = '#0002';
            for (let n = 1; n < side; n++) {
                ctx.moveTo(n * size, 0); ctx.lineTo(n * size, canvas.height);
                ctx.moveTo(0, n * size); ctx.lineTo(canvas.width, n * size);
            }
            ctx.stroke();
        }
    }

    window.RoomIconDesigner = {
        load(snapshot, incomingVersion, fullState = false) {
            if (!fullState && incomingVersion <= version) return;
            version = incomingVersion;
            pixels = Array.isArray(snapshot) && snapshot.length === side * side ? [...snapshot] : new Array(side * side).fill(0);
            if (preview) paint(preview, true);
        }
    };

    button.addEventListener('click', () => {
        if (!connection) return;
        const body = '<p>Draw together. The host can use the shared design as the room icon.</p>' +
            '<canvas width="256" height="256" class="room-icon-canvas"></canvas>' +
            '<div class="d-flex flex-wrap gap-1 mt-2" data-colors></div><p data-icon-status class="small mt-2 mb-0"></p>';
        const controls = roomState.isHost ? [
            { label: 'Clear draft', onClick(host) {
                connection.invoke('ClearRoomIconDesign').catch(error => showError(host, error));
                return false;
            } },
            { label: 'Use room icon', cls: 'btn-primary', onClick(host) {
                const image = document.createElement('canvas');
                image.width = image.height = 128;
                paint(image, false);
                connection.invoke('SetRoomIcon', pixels.some(Boolean) ? image.toDataURL('image/png') : '')
                    .then(() => { host.querySelector('[data-icon-status]').textContent = 'Room icon updated.'; })
                    .catch(error => showError(host, error));
                return false;
            } }
        ] : [];
        const host = _f11Modal('Design room icon', body, controls);
        const canvas = host.querySelector('canvas');
        preview = canvas;
        const palette = host.querySelector('[data-colors]');
        let color = 1;
        let pointer;
        let previous;
        let lastSent = 0;
        let timer = null;
        const queue = new Set();

        function flush() {
            timer = null;
            if (!queue.size) return;
            const cells = [...queue].slice(0, 64);
            for (const cell of cells) queue.delete(cell);
            lastSent = Date.now();
            connection.invoke('DrawRoomIcon', color, cells).catch(error => showError(host, error));
            if (queue.size) timer = setTimeout(flush, 60);
        }

        colors.forEach((value, index) => {
            const swatch = document.createElement('button');
            swatch.type = 'button';
            swatch.className = 'btn btn-sm btn-outline-secondary';
            swatch.textContent = names[index];
            if (value) swatch.style.borderColor = value;
            swatch.classList.toggle('active', index === color);
            swatch.addEventListener('click', () => {
                if (queue.size) return;
                color = index;
                for (const item of palette.children) item.classList.toggle('active', item === swatch);
            });
            palette.append(swatch);
        });

        function enqueue(event) {
            const bounds = canvas.getBoundingClientRect();
            const x = Math.max(0, Math.min(side - 1, Math.floor((event.clientX - bounds.left) * side / bounds.width)));
            const y = Math.max(0, Math.min(side - 1, Math.floor((event.clientY - bounds.top) * side / bounds.height)));
            const [oldX, oldY] = previous || [x, y];
            const steps = Math.max(1, Math.abs(x - oldX), Math.abs(y - oldY));
            for (let step = 0; step <= steps; step++) {
                const px = Math.round(oldX + (x - oldX) * step / steps);
                const py = Math.round(oldY + (y - oldY) * step / steps);
                queue.add(py * side + px);
            }
            previous = [x, y];
            if (timer === null) timer = setTimeout(flush, Math.max(0, 60 - (Date.now() - lastSent)));
        }

        canvas.addEventListener('pointerdown', event => {
            if (!event.isPrimary) return;
            pointer = event.pointerId;
            previous = null;
            canvas.setPointerCapture(pointer);
            enqueue(event);
        });
        canvas.addEventListener('pointermove', event => { if (event.pointerId === pointer) enqueue(event); });
        canvas.addEventListener('lostpointercapture', () => { pointer = undefined; previous = null; });
        host.addEventListener('hidden.bs.modal', () => { if (preview === canvas) preview = null; }, { once: true });
        paint(canvas, true);
    });

    function showError(host, error) {
        host.querySelector('[data-icon-status]').textContent = error.message || 'Could not update the design.';
    }
})();
