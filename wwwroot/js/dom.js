(function () {
    const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    const rasterDataImage = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/i;

    function escapeMarkup(value) {
        return String(value ?? '').replace(/[&<>"']/g, character => entities[character]);
    }

    function httpsLink(value) {
        try {
            const url = new URL(value);
            return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
        } catch {
            return null;
        }
    }

    function image(source, alt) {
        const url = httpsLink(source) || (rasterDataImage.test(source) ? source : null);
        if (!url) return null;
        const element = document.createElement('img');
        element.src = url;
        element.alt = String(alt ?? '');
        return element;
    }

    window.EstimationDom = Object.freeze({ escapeMarkup, httpsLink, image });
})();
