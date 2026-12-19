'use strict';
/**
 * kit/ours/textpage.js - long text on a drawn page, wrapped to the page and turned in pages (str8spir/start-stop-off,
 * GPL-3.0; from Ride Height's full-text screen). For raw answers, definitions and logs that BMW's list rows cut off:
 * one photo shows a whole page.
 *
 *   const tp = new TextPage();
 *   tp.set('Title', ['# heading', 'a paragraph', ...]);   // '# ' = a heading line (in the theme's colour)
 *   tp.draw(cv, t, x, y, w, h);                             // returns { pages, page }
 *   tp.next(+1 / -1); tp.page = Infinity  (the last page at the next draw)
 *
 * Wrapping measures with the canvas the page is drawn on (cv.textWidth), so it is the same on the GPU and in software.
 */
const SIZE = 24, LINE = 31;

class TextPage {
    constructor() { this.title = ''; this.paras = []; this.page = 0; this._lines = null; this._key = ''; }

    set(title, paragraphs) {
        this.title = title || '';
        this.paras = (paragraphs || []).map(String);
        this._lines = null;
    }

    _wrap(cv, text, max) {
        const out = [];
        let line = '';
        // break after a space, or after , { } : | (JSON); no lookbehind (Node 8)
        String(text).replace(/([,{}:|])(?!\s)/g, '$1\u200b').split(/(\s+|\u200b)/).forEach((part) => {
            if (!part || part === '\u200b') return;
            const next = line + part;
            if (line && cv.textWidth(next, SIZE) > max) {
                out.push(line.replace(/\s+$/, ''));
                line = part.replace(/^\s+/, '');
                while (cv.textWidth(line, SIZE) > max && line.length > 1) {      // one word longer than the line
                    let n = line.length;
                    while (n > 1 && cv.textWidth(line.slice(0, n), SIZE) > max) n--;
                    out.push(line.slice(0, n));
                    line = line.slice(n);
                }
            } else line = next;
        });
        if (line) out.push(line);
        return out.length ? out : [''];
    }

    lines(cv, w) {
        const key = w + '|' + this.paras.length + '|' + this.paras.join('\n').length;
        if (this._lines && this._key === key) return this._lines;
        const out = [];
        this.paras.forEach((p) => {
            const head = /^# /.test(p);
            this._wrap(cv, head ? p.slice(2) : p, w - (head ? 0 : 24)).forEach((l, i) => out.push({ t: l, head, cont: i > 0 }));
        });
        if (!out.length) out.push({ t: '(nothing yet)', head: false });
        this._lines = out; this._key = key;
        return out;
    }

    next(d) { this.page += d || 1; }

    draw(cv, t, x, y, w, h) {
        const all = this.lines(cv, w), per = Math.max(1, Math.floor(h / LINE)), pages = Math.max(1, Math.ceil(all.length / per));
        this.page = this.page === Infinity ? pages - 1 : ((this.page % pages) + pages) % pages;    // Infinity: the last page
        all.slice(this.page * per, this.page * per + per).forEach((l, i) => {
            cv.text(l.t, x + (l.cont ? 24 : 0), y + SIZE + i * LINE, SIZE, l.head ? (t.sel || t.accent) : t.text, l.head ? { font: 'bold' } : undefined);
        });
        return { pages, page: this.page };
    }
}

module.exports = { TextPage, SIZE, LINE };
