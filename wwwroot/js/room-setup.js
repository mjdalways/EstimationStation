(function () {
    const button = document.getElementById('roomSetupButton');
    if (!button) return;

    button.addEventListener('click', () => {
        if (!roomState.isHost) return;
        const body = '<p>Export stories and shared voting settings. Import applies the saved settings and appends stories with new titles.</p>' +
            '<label class="form-label">Room setup JSON <input class="form-control" type="file" accept=".json,application/json"></label>' +
            '<p data-setup-status class="small mt-2 mb-0"></p>';

        _f11Modal('Room setup files', body, [
            { label: 'Download', onClick(host) { run(host, async () => {
                const setup = await connection.invoke('ExportRoomSetup');
                const url = URL.createObjectURL(new Blob([JSON.stringify(setup, null, 2)], { type: 'application/json' }));
                const link = document.createElement('a');
                link.href = url;
                link.download = `${ROOM_CONFIG.roomName}-room-setup.json`;
                link.click();
                setTimeout(() => URL.revokeObjectURL(url), 1000);
                return 'Setup downloaded.';
            }); return false; } },
            { label: 'Import', cls: 'btn-primary', onClick(host) { run(host, async () => {
                const file = host.querySelector('input[type=file]').files[0];
                if (!file || file.size > 750_000) throw new Error('Choose a room setup JSON file under 750 KB.');
                const setup = JSON.parse(await file.text());
                const added = await connection.invoke('ImportRoomSetup', setup);
                return `Settings applied. ${added} ${added === 1 ? 'story added' : 'stories added'}.`;
            }); return false; } }
        ]);
    });

    async function run(host, operation) {
        const status = host.querySelector('[data-setup-status]');
        const buttons = [...host.querySelectorAll('[data-f11-btn]')];
        buttons.forEach(button => { button.disabled = true; });
        status.textContent = 'Working…';
        try { status.textContent = await operation(); }
        catch (error) { status.textContent = error.message || 'Could not manage room setup.'; }
        finally { buttons.forEach(button => { button.disabled = false; }); }
    }
})();
