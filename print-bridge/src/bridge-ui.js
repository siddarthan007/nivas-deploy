'use strict';
// Small helpers shared by the pages of Print Bridge.
(function () {
    const esc = (v) => String(v == null ? '' : v)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

    let toastTimer = null;
    function toast(message, tone) {
        let el = document.getElementById('toast');
        if (!el) {
            el = document.createElement('div');
            el.id = 'toast';
            el.className = 'toast';
            el.setAttribute('role', 'status');
            document.body.appendChild(el);
        }
        el.textContent = message;
        el.classList.toggle('is-bad', tone === 'bad');
        el.classList.add('is-shown');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => el.classList.remove('is-shown'), tone === 'bad' ? 5200 : 2600);
    }

    /** A real modal for decisions; resolves true only on the confirm button. */
    function ask({ title, body, confirm = 'Continue', cancel = 'Cancel', danger = false }) {
        return new Promise((resolve) => {
            const d = document.createElement('dialog');
            d.className = 'ask';
            d.setAttribute('aria-labelledby', 'ask-title');
            d.innerHTML = `<h2 id="ask-title">${esc(title)}</h2>${body ? `<p>${esc(body)}</p>` : ''}
<div class="ask__actions">
  <button type="button" class="btn btn--quiet" value="no">${esc(cancel)}</button>
  <button type="button" class="btn ${danger ? 'btn--danger-solid' : 'btn--ink'}" value="yes">${esc(confirm)}</button>
</div>`;
            document.body.appendChild(d);
            let answer = false;
            d.addEventListener('click', (e) => {
                const b = e.target.closest('button');
                if (b) { answer = b.value === 'yes'; d.close(); return; }
                const r = d.getBoundingClientRect();
                if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) d.close();
            });
            d.addEventListener('close', () => { d.remove(); resolve(answer); });
            d.showModal();
            // Destructive choices start on the safe button.
            d.querySelector(danger ? 'button[value="no"]' : 'button[value="yes"]').focus();
        });
    }

    function clock(iso) {
        const d = new Date(iso);
        return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).toLowerCase();
    }

    function dayLabel(iso) {
        const d = new Date(iso);
        const start = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
        const diff = Math.round((start(new Date()) - start(d)) / 86400000);
        if (diff === 0) return 'Today';
        if (diff === 1) return 'Yesterday';
        return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
    }

    function plural(n, one, many) { return `${n} ${n === 1 ? one : (many || one + 's')}`; }

    async function post(path, body = {}) {
        const answer = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
            .catch(() => { throw new Error('Print Bridge does not answer. Start it again from the start menu.'); });
        const data = await answer.json().catch(() => ({}));
        if (!answer.ok) throw new Error(data.error || 'That did not work. Try again.');
        return data;
    }

    window.BridgeUI = { esc, toast, ask, clock, dayLabel, plural, post };
})();
