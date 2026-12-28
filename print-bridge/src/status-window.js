'use strict';
// Keeps the first page up to date, and sends test pages.
(function () {
    const { toast, post } = window.BridgeUI;
    const lost = document.getElementById('lost');
    const said = document.getElementById('said');
    let misses = 0;
    let isBusy = false;

    const feed = () => document.querySelector('.slip-shadow')?.classList.add('is-feeding');
    feed();

    async function refresh() {
        try {
            const answer = await fetch('/status?view=fragment', { headers: { Accept: 'text/html' }, cache: 'no-store' });
            if (!answer.ok) throw new Error();
            const html = await answer.text();
            misses = 0;
            lost.hidden = true;
            const next = document.createElement('template');
            next.innerHTML = html.trim();
            const now = document.getElementById('status');
            const current = now.cloneNode(true);
            current.querySelector('.is-feeding')?.classList.remove('is-feeding');
            // The button that is being pressed stays under the finger.
            if (isBusy || next.innerHTML === current.outerHTML) return;
            const { test, open, search } = document.activeElement?.dataset || {};
            now.replaceWith(next.content);
            const same = test ? `[data-test="${CSS.escape(test)}"]` : open ? `[data-open="${CSS.escape(open)}"]` : search !== undefined ? '[data-search]' : null;
            if (same) document.querySelector(same)?.focus();
            const { headline } = document.getElementById('status').dataset;
            // Something changed: a new slip comes out of the printer.
            if (said.textContent !== headline) { said.textContent = headline; feed(); }
        } catch {
            misses += 1;
            lost.hidden = misses < 2;
        }
    }

    document.addEventListener('click', async ({ target }) => {
        const button = target.closest('[data-test], [data-open], [data-search]');
        if (!button) return;
        const { test: ip, port, open } = button.dataset;
        button.disabled = isBusy = true;
        try {
            if (open) await post('/open', { what: open });
            else if (ip) {
                await post('/printers/test', { ip, port: Number(port) });
                toast('Test page sent. Look at the printer.');
            } else await post('/printers/search');
        } catch (error) {
            toast(error.message, 'bad');
        }
        button.disabled = isBusy = false;
        if (!open) refresh();
    });
    setInterval(refresh, 4000);
})();
