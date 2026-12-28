'use strict';

/**
 * Says once that printing stopped, for the time when no window is open. A printer that is
 * switched on again, or a short gap in the internet, is over before anybody has to know.
 */
function createNotice({ tell, waitMs = 25_000, setTimer = setTimeout, clearTimer = clearTimeout }) {
    let timer = null;
    let about = '';
    return {
        update({ tone, headline, sub }) {
            const now = tone === 'bad' || tone === 'warn' ? headline : '';
            if (now === about) return;
            about = now;
            clearTimer(timer);
            timer = now ? setTimer(() => tell({ title: headline, content: sub }), waitMs) : null;
        },
        stop() { clearTimer(timer); },
    };
}

module.exports = { createNotice };
