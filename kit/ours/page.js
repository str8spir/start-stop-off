'use strict';
/**
 * kit/ours/page.js - the parts our apps' drawn pages are made of (str8spir/start-stop-off, GPL-3.0), on top of the
 * kit (kit/runtime: gauges.js G.panel / G.button / G.segment, record.js). One look for every app:
 *
 *   status(cv, t, x, y, w, h, o)    a panel with a big state line: o = { title, state, color, sub, badge }
 *   tiles(cv, t, x, y, w, h, list)  a panel of label / value tiles side by side: list = [{ label, value, color }]
 *   actions(cv, t, x, y, w, h, list) a row of equal buttons: list = [{ label, run, key, primary, color, busy, confirm }]
 *                                   (touch and the iDrive knob both reach them: cv.target, display.js)
 *   note(cv, t, x, y, w, text, color)  one line of small text, cut to fit
 *   W, H, TOP, BOTTOM               the page's size (1600 x 520) and the room under the header
 *
 * Nothing here moves by dragging: every change is a press (the old Cluster+ editor's drags made mgu-render take the
 * picture away). Buttons, segments and lists come from the kit, which M Vitals and Redline use in the car.
 * Strict Node 8.16.2 (ES2017).
 */
const G = require('../gauges');
const { withAlpha } = require('../canvas');

const W = 1600, H = 520, TOP = 44, BOTTOM = 512;

const colour = (t, c, d) => (c ? t[c] || c : d);

function fit(cv, s, size, w, opt) {
    s = String(s == null ? '' : s);
    if (cv.textWidth(s, size, opt) <= w) return s;
    let n = s.length;
    while (n > 1 && cv.textWidth(s.slice(0, n) + '…', size, opt) > w) n--;
    return s.slice(0, n) + '…';
}

function status(cv, t, x, y, w, h, o) {
    const p = G.panel(cv, t, x, y, w, h, o.title || '');
    const c = colour(t, o.color, t.text);
    if (o.badge) {
        const bw = Math.max(120, cv.textWidth(o.badge.text, 18, { font: 'bold' }) + 36);
        G.pill(cv, t, p.x + p.w - bw - 18, p.y + 16, bw, 34, o.badge.text, { color: o.badge.color });
    }
    cv.text(fit(cv, o.state, 46, p.w - 40, { font: 'bold' }), p.x + 18, p.y + 62 + 46, 46, c, { font: 'bold' });
    if (o.sub) cv.text(fit(cv, o.sub, 24, p.w - 40), p.x + 18, p.y + p.h - G.MARGIN, 24, t.dim);
    return p;
}

function tiles(cv, t, x, y, w, h, list) {
    const n = Math.max(1, list.length), gap = 14, tw = (w - gap * (n - 1)) / n;
    list.forEach((it, i) => {
        const tx = x + i * (tw + gap);
        cv.roundRect(tx, y, tw, h, 8, withAlpha('#ffffff', 0.06));
        cv.text(fit(cv, String(it.label).toUpperCase(), 18, tw - 32, { font: 'bold', spacing: 1.2 }), tx + 16, y + 30, 18, t.dim, { font: 'bold', spacing: 1.2 });
        const size = Math.min(36, h * 0.42);
        cv.text(fit(cv, it.value == null ? '--' : it.value, size, tw - 32, { font: 'bold' }), tx + 16, y + h - 20, size,
            it.value == null ? t.dim : colour(t, it.color, t.text), { font: 'bold' });
    });
}

function actions(cv, t, x, y, w, h, list) {
    const items = list.filter(Boolean), n = Math.max(1, items.length), gap = 16, bw = (w - gap * (n - 1)) / n;
    items.forEach((b, i) => {
        G.button(cv, t, x + i * (bw + gap), y, bw, h, b.label, b.run, { key: b.key || b.label, primary: !!b.primary, color: b.color ? colour(t, b.color) : null, busy: !!b.busy, confirm: !!b.confirm });
    });
}

function note(cv, t, x, y, w, text, c) {
    if (!text) return;
    cv.text(fit(cv, text, 22, w), x, y, 22, colour(t, c, t.dim));
}

module.exports = { W, H, TOP, BOTTOM, status, tiles, actions, note, fit };
