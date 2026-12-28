'use strict';
// The settings page of Print Bridge.
(function () {
    const { toast, post } = window.BridgeUI;
    const form = document.getElementById('name-form');
    const name = document.getElementById('computer-name');
    const save = form.querySelector('button');
    const autostart = document.getElementById('autostart');
    let saved = name.value;

    name.addEventListener('input', () => { save.disabled = !name.value.trim() || name.value.trim() === saved; });
    form.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (save.disabled) return;
        save.disabled = true;
        try {
            const { computerName } = await post('/settings', { computerName: name.value });
            name.value = saved = computerName;
            toast('Name saved.');
        } catch (error) {
            save.disabled = false;
            toast(error.message, 'bad');
        }
    });

    autostart.addEventListener('change', async () => {
        const wanted = autostart.checked;
        try {
            const { startsWithComputer } = await post('/settings', { startWithComputer: wanted });
            autostart.checked = startsWithComputer;
            if (startsWithComputer !== wanted) toast('Windows did not allow it. Look under Startup apps in the settings of this computer.', 'bad');
        } catch (error) {
            autostart.checked = !wanted;
            toast(error.message, 'bad');
        }
    });

    document.addEventListener('click', async ({ target }) => {
        const button = target.closest('[data-open]');
        if (!button) return;
        try { await post('/open', { what: button.dataset.open }); }
        catch (error) { toast(error.message, 'bad'); }
    });

    // The connection may be changed in the other window meanwhile.
    window.addEventListener('focus', async () => {
        if (!save.disabled) return;
        const answer = await fetch('/settings', { cache: 'no-store' }).catch(() => null);
        if (!answer?.ok) return;
        const fresh = new DOMParser().parseFromString(await answer.text(), 'text/html').querySelector('#connection')?.closest('.card').querySelector('.row');
        const now = document.querySelector('#connection').closest('.card').querySelector('.row');
        if (fresh && fresh.outerHTML !== now.outerHTML) now.replaceWith(fresh);
    });
})();
