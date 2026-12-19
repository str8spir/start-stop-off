'use strict';
/**
 * viewer.js - the "Full text" screen: draws long text (the LevelControl definition, the recording, the search
 * results, the raw answers) as one big picture on the head unit screen, wrapped and paged, so a whole page can be
 * read from one photo instead of many cut-off list rows. Drawing only; sends nothing to the car.
 */
const { Canvas } = require('./lib/canvas');

const W = 1600, H = 520;
const SIZE = 26, LINE = 33, PAD = 18, TOP = 88;
const LINES = Math.floor((H - TOP) / LINE);
const WHITE = [236, 240, 246, 255], DIM = [150, 160, 175, 255], BLUE = [90, 170, 255, 255], BG = [0, 0, 0, 255];

class Viewer {
    constructor() {
        this.cv = new Canvas(W, H);
        this.title = 'Full text';
        this.lines = [];
        this.page = 0;
        this._cw = Object.create(null);
    }

    _w(ch) {
        if (!(ch in this._cw)) this._cw[ch] = this.cv.textWidth(ch, SIZE) || SIZE * 0.5;
        return this._cw[ch];
    }

    /** Wrap one paragraph to the screen width; breaks after a space, comma or brace when it can. */
    wrap(text, indent) {
        const max = W - PAD * 2 - (indent ? 30 : 0);
        const out = [];
        let line = '', width = 0, lastBreak = -1;
        for (const ch of String(text)) {
            const w = this._w(ch);
            if (width + w > max && line) {
                if (lastBreak > 0 && lastBreak > line.length * 0.5) {
                    out.push(line.slice(0, lastBreak));
                    line = line.slice(lastBreak);
                } else {
                    out.push(line);
                    line = '';
                }
                width = 0;
                for (const c of line) width += this._w(c);
                lastBreak = -1;
            }
            line += ch;
            width += w;
            if (ch === ' ' || ch === ',' || ch === '{' || ch === '}' || ch === ':' || ch === '|') lastBreak = line.length;
        }
        if (line) out.push(line);
        return out.length ? out : [''];
    }

    /** paragraphs: strings; a string starting with '# ' is a heading (blue). */
    set(title, paragraphs) {
        this.title = title;
        this.lines = [];
        (paragraphs || []).forEach((p) => {
            const head = /^# /.test(p);
            const t = head ? p.slice(2) : p;
            this.wrap(t, !head).forEach((l, i) => this.lines.push({ t: l, head, cont: i > 0 }));
        });
        if (!this.lines.length) this.lines.push({ t: '(nothing yet)', head: false });
        this.page = Math.min(this.page, this.pages() - 1);
    }

    pages() { return Math.max(1, Math.ceil(this.lines.length / LINES)); }
    next(d) { const n = this.pages(); this.page = ((this.page + (d || 1)) % n + n) % n; }

    draw() {
        const c = this.cv;
        c.clear(BG);
        c.text(this.title, PAD, 38, 30, BLUE);
        c.text('page ' + (this.page + 1) + ' / ' + this.pages(), W - PAD, 38, 26, DIM, { align: 'right' });
        c.fillRect(PAD, 52, W - PAD * 2, 2, DIM);
        this.lines.slice(this.page * LINES, this.page * LINES + LINES).forEach((l, i) => {
            c.text(l.t, PAD + (l.cont ? 30 : 0), TOP + i * LINE, SIZE, l.head ? BLUE : WHITE);
        });
        return c;
    }
}

module.exports = { Viewer, LINES };
