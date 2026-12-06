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

    const presetKey = 'es_roomPresets';
    document.getElementById('postRoomResults')?.addEventListener('click', () => {
        if (!roomState.isHost) return;
        const body = '<p>Post up to 15 completed story estimates to a Slack channel or Teams Workflow.</p>' +
            '<label class="form-label d-block">Destination <select class="form-select"><option value="slack">Slack</option><option value="teams">Microsoft Teams</option></select></label>' +
            '<label class="form-label d-block">Webhook URL <input class="form-control" type="password" inputmode="url" autocomplete="off" maxlength="2000"></label>' +
            '<p data-setup-status class="small mt-2 mb-0"></p>';
        _f11Modal('Post estimates', body, [{ label: 'Post', cls: 'btn-primary', onClick(host) {
            run(host, async () => {
                const field = host.querySelector('input');
                const webhook = field.value.trim();
                if (!webhook) throw new Error('Enter the webhook URL.');
                field.value = '';
                const count = await connection.invoke('PostRoomResults', host.querySelector('select').value, webhook);
                return `Posted ${count} completed ${count === 1 ? 'estimate' : 'estimates'}.`;
            });
            return false;
        } }]);
    });
    document.getElementById('roomPresetsButton')?.addEventListener('click', () => {
        if (!roomState.isHost) return;
        const body = '<p>Save the deck, timer mode and shared voting settings in this browser.</p>' +
            '<label class="form-label d-block">Saved preset <select class="form-select" data-preset-list></select></label>' +
            '<label class="form-label d-block">Name for current settings <input class="form-control" maxlength="60" data-preset-name></label>' +
            '<p data-setup-status class="small mt-2 mb-0"></p>';
        const host = _f11Modal('Room presets', body, [
            { label: 'Save current', onClick(modal) { run(modal, async () => {
                const name = modal.querySelector('[data-preset-name]').value.trim();
                if (!name) throw new Error('Enter a name for the preset.');
                const presets = loadPresets();
                const existing = presets.findIndex(preset => preset.name.toLowerCase() === name.toLowerCase());
                if (existing >= 0) throw new Error('Choose a new name or delete the existing preset first.');
                if (presets.length >= 20) throw new Error('Delete a preset before saving another.');
                presets.push({ name, settings: await connection.invoke('GetRoomPresetSettings') });
                savePresets(presets);
                displayPresets(modal, name);
                return `Saved ${name}.`;
            }); return false; } },
            { label: 'Apply', cls: 'btn-primary', onClick(modal) { run(modal, async () => {
                const preset = findPreset(modal);
                await connection.invoke('ImportRoomSetup', { version: 1, settings: preset.settings, stories: [] });
                return `Applied ${preset.name}.`;
            }); return false; } },
            { label: 'Delete', cls: 'btn-outline-danger', onClick(modal) { run(modal, () => {
                const preset = findPreset(modal);
                savePresets(loadPresets().filter(item => item.name !== preset.name));
                displayPresets(modal);
                return `Deleted ${preset.name}.`;
            }); return false; } }
        ]);
        displayPresets(host);
    });

    function loadPresets() {
        try {
            const presets = JSON.parse(localStorage.getItem(presetKey) || '[]');
            return Array.isArray(presets) ? presets.filter(item => typeof item?.name === 'string' && item.settings) : [];
        } catch { return []; }
    }

    function savePresets(presets) {
        localStorage.setItem(presetKey, JSON.stringify(presets));
    }

    function displayPresets(host, selected) {
        const list = host.querySelector('[data-preset-list]');
        list.replaceChildren(new Option('Choose a preset', ''), ...loadPresets().map(preset => new Option(preset.name, preset.name)));
        list.value = selected || '';
    }

    function findPreset(host) {
        const name = host.querySelector('[data-preset-list]').value;
        const preset = loadPresets().find(item => item.name === name);
        if (!preset) throw new Error('Choose a saved preset.');
        return preset;
    }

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
