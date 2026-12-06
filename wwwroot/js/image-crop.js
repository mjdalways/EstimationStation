(function () {
    window.cropImage = async function (file, { width, height, title, maxLength = 250_000 }) {
        if (!file || file.size > 15 * 1024 * 1024 || !/^image\/(jpeg|png|webp|gif|avif|bmp)$/i.test(file.type)) {
            throw new Error('Choose a supported image under 15 MB.');
        }

        const bitmap = await createImageBitmap(file);
        if (bitmap.width * bitmap.height > 36_000_000) {
            bitmap.close();
            throw new Error('Choose an image under 36 megapixels.');
        }

        const dialog = document.createElement('dialog');
        dialog.className = 'image-crop-dialog';
        dialog.innerHTML = '<h2 class="h5"></h2><canvas></canvas>' +
            '<label class="form-label d-block my-2">Zoom<input type="range" class="form-range" min="1" max="5" step="0.01"></label>' +
            '<p class="small" data-crop-error></p><div class="d-flex justify-content-end gap-2">' +
            '<button type="button" class="btn btn-outline-secondary" data-cancel>Cancel</button>' +
            '<button type="button" class="btn btn-primary" data-use>Use crop</button></div>';
        dialog.querySelector('h2').textContent = title;
        const canvas = dialog.querySelector('canvas');
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext('2d');
        const zoomControl = dialog.querySelector('input');
        const baseScale = Math.max(width / bitmap.width, height / bitmap.height);
        const pointers = new Map();
        let zoom = 1;
        let panX = 0;
        let panY = 0;
        let output = null;

        function draw() {
            const imageWidth = bitmap.width * baseScale * zoom;
            const imageHeight = bitmap.height * baseScale * zoom;
            const maxX = Math.max(0, (imageWidth - width) / 2);
            const maxY = Math.max(0, (imageHeight - height) / 2);
            panX = Math.max(-maxX, Math.min(maxX, panX));
            panY = Math.max(-maxY, Math.min(maxY, panY));
            context.fillStyle = '#fff';
            context.fillRect(0, 0, width, height);
            context.drawImage(bitmap, (width - imageWidth) / 2 + panX, (height - imageHeight) / 2 + panY, imageWidth, imageHeight);
        }

        function setZoom(value) {
            const next = Math.max(1, Math.min(5, value));
            panX *= next / zoom;
            panY *= next / zoom;
            zoom = next;
            zoomControl.value = String(zoom);
        }

        zoomControl.addEventListener('input', () => { setZoom(Number(zoomControl.value)); draw(); });
        canvas.addEventListener('wheel', event => {
            event.preventDefault();
            setZoom(zoom * Math.exp(-event.deltaY / 300));
            draw();
        }, { passive: false });
        canvas.addEventListener('pointerdown', event => {
            if (pointers.size >= 2) return;
            pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
            canvas.setPointerCapture(event.pointerId);
        });
        canvas.addEventListener('pointermove', event => {
            const before = pointers.get(event.pointerId);
            if (!before) return;
            const other = [...pointers.entries()].find(([id]) => id !== event.pointerId)?.[1];
            if (other) {
                const previous = Math.hypot(before.x - other.x, before.y - other.y);
                const distance = Math.hypot(event.clientX - other.x, event.clientY - other.y);
                if (previous > 0) setZoom(zoom * distance / previous);
            }
            const divisor = other ? 2 : 1;
            panX += (event.clientX - before.x) * (width / canvas.clientWidth) / divisor;
            panY += (event.clientY - before.y) * (height / canvas.clientHeight) / divisor;
            pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
            draw();
        });
        canvas.addEventListener('lostpointercapture', event => pointers.delete(event.pointerId));
        dialog.querySelector('[data-cancel]').addEventListener('click', () => dialog.close());
        dialog.querySelector('[data-use]').addEventListener('click', () => {
            for (let quality = 0.88; quality >= 0.2; quality -= 0.1) {
                const data = canvas.toDataURL('image/jpeg', quality);
                if (data.length > maxLength) continue;
                output = data;
                dialog.close();
                return;
            }
            dialog.querySelector('[data-crop-error]').textContent = 'This crop is too large. Choose a different image.';
        });

        document.body.appendChild(dialog);
        draw();
        return new Promise(resolve => {
            dialog.addEventListener('close', () => {
                bitmap.close();
                dialog.remove();
                resolve(output);
            }, { once: true });
            dialog.showModal();
        });
    };
})();
