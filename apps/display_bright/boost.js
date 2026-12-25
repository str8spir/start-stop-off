'use strict';
/**
 * boost.js - Day boost for the head-unit screen (CID): raises the bottom of the screen's dimming curve by day, so the
 * screen can't dim below a chosen level when the cluster's light sensor (behind tinted windows) reads "dark".
 *
 * How: BMW's own job STEUERN_CID_CODIERDATEN, 2E 4010 <32-byte dimming block> at the head unit (0x63). It changes
 * the block in RAM ONLY: the stored coding comes back at the next head-unit restart. The app writes only:
 *   - the block it read from the car, with Y1 / Y2 (the curve's output at the dark end) raised to the day level, or
 *   - the block it read from the car, unchanged (back to the car's own curve).
 * Every other byte is the car's own. Nothing else is ever written (send() refuses any other identifier).
 *
 * The block (BMW's RES_0x4010_D): X1 X2 X3 Y1 Y2 Y3 (u16 big-endian) then 20 bytes of filter / fade settings.
 * Measured on a G05 X5 45e (HU SGBD 0F25B0): X 0000 1FC0 7F00, Y 0145 2710 7F00 (Y3 = full).
 *
 * When (setting "mode"):
 *   off     nothing is written (the default); if a boost is on, the car's own block is written back once
 *   auto    boosted only while the car's day / night signal says day AND the headlights are not on; back to the
 *           car's own at night, with the headlights on, or on an invalid or missing signal
 *   always  boosted whatever the signal
 * Nothing is sent once the car is locked and left (diag.js).
 *
 * Staying right (0.5.0, after a car report of a boost left on at night): check() reads the curve back and writes
 * again whenever RAM is not what is wanted (a write that failed, a link that was busy), so a missed write-back is
 * retried; and capture() never takes a boosted curve for the car's own (looksBoosted(): Y1 at one of our day levels),
 * it then uses the car's own curve saved the first time it was seen (store.loadStock), or BMW's G05 values.
 *
 *   const b = new Boost({ link, settings, log, store });
 *   await b.capture();        // read 4010: the car's own block
 *   b.dayNight('day');        // 'day' | 'night' | other -> apply()
 */

const HU_ADDR = 0x63;
const DID = [0x40, 0x10];
const LEN = 32;
const FULL = 0x7F00;
const LEVELS = [20, 30, 40, 50, 60, 70, 80, 100];
const hex = (n) => (n >>> 0).toString(16).toUpperCase().padStart(2, '0');
/** BMW's own Y1 / Y2 on a G05 (Sorin's X5 45e, HU SGBD 0F25B0): the fallback when only a boosted curve is known. */
const STOCK_Y1 = 0x0145, STOCK_Y2 = 0x2710;
const same = (a, b) => !!a && !!b && a.length === b.length && a.every((x, i) => x === b[i]);

/** The car's block with the dark end of the curve raised to pct % of Y3 (never lower than the car's own). */
function boosted(orig, pct) {
    if (!orig || orig.length < LEN) return null;
    const b = orig.slice(0, LEN);
    const y3 = (b[10] << 8) | b[11] || FULL;
    const floor = Math.round(y3 * Math.max(0, Math.min(100, pct)) / 100);
    [6, 8].forEach((i) => {
        const y = Math.max((b[i] << 8) | b[i + 1], floor);
        b[i] = y >> 8; b[i + 1] = y & 0xFF;
    });
    return b;
}

const yAt = (b, i) => (b[i] << 8) | b[i + 1];
/** A curve whose Y1 sits exactly at one of our day levels was written by this app, not by BMW. */
function looksBoosted(b) {
    if (!b || b.length < LEN) return false;
    const y3 = yAt(b, 10) || FULL, y1 = yAt(b, 6);
    return LEVELS.some((l) => y1 === Math.round(y3 * l / 100));
}
/** A boosted curve with Y1 / Y2 put back to BMW's G05 values (Y2 only where it too sits at a day level). */
function unboost(b) {
    const o = b.slice(0, LEN), y3 = yAt(o, 10) || FULL;
    const set = (i, v) => { o[i] = v >> 8; o[i + 1] = v & 0xFF; };
    set(6, STOCK_Y1);
    if (LEVELS.some((l) => yAt(o, 8) === Math.round(y3 * l / 100))) set(8, STOCK_Y2);
    return o;
}

class Boost {
    constructor(o) {
        this.link = o.link;
        this.settings = o.settings;
        this.log = o.log || { info() {}, warn() {} };
        this.store = o.store || { load: () => null, save: () => {} };
        this.orig = null;        // the car's own block
        this.written = null;     // what we last wrote (null: the car's own is in place)
        this.unsure = false;     // a write went unanswered or unread: RAM may hold either curve until a read says
        this.night = null;       // 'day' | 'night' | null (unknown)
        this.lights = null;      // true: headlights on, false: off, null: not known
        this.last = 'Nothing written';
        this.listeners = [];
        this.chain = Promise.resolve();
        this.stopped = false;
    }

    onChange(fn) { this.listeners.push(fn); }
    _changed() { this.listeners.forEach((fn) => { try { fn(this.state()); } catch (e) { this.log.warn('boost listener: ' + e); } }); }
    state() {
        return { mode: this.mode(), level: this.level(), dayNight: this.night, lights: this.lights, on: !!this.written, last: this.last,
            captured: !!this.orig, fixed: !!this.fixed };
    }
    mode() { const m = this.settings.get('mode'); return m === 'auto' || m === 'always' ? m : 'off'; }
    level() { const l = Number(this.settings.get('dayLevel')); return LEVELS.indexOf(l) >= 0 ? l : 50; }

    /** The app stopping: the car's own curve back (the next head-unit restart would do it anyway). */
    giveBack() { this.stopped = true; return this.apply(); }

    /** What should be in place now: a block to write, or null for the car's own. */
    wanted() {
        if (this.stopped) return null;
        const m = this.mode();
        if (m === 'always' || (m === 'auto' && this.night === 'day' && this.lights !== true)) return boosted(this.orig, this.level());
        return null;
    }

    async _send(data) {
        if (!this.link || !this.link.available) return { ok: false, reason: 'no diagnostic link' };
        if (!Array.isArray(data) || data.length !== DID.length + LEN || data[0] !== DID[0] || data[1] !== DID[1]) throw new Error('refused: only 4010 with a 32-byte block');
        const acc = (r) => (r && r[0] === 0x6E && r[1] === DID[0] && r[2] === DID[1]) || (r && r[0] === 0x7F && r[1] === 0x2E);
        let u;
        try { u = await this.link.physical(HU_ADDR, 0x2E, data, 3000, acc); } catch (e) { return { ok: false, reason: String(e && e.message || e) }; }
        if (!u || !u.length) return { ok: false, reason: 'no answer' };
        if (u[0] === 0x7F) return { ok: false, nrc: u[2], reason: 'refused, NRC ' + hex(u[2]) };
        return { ok: true };
    }

    async _read() {
        if (!this.link || !this.link.available) return null;
        let u;
        try {
            u = await this.link.physical(HU_ADDR, 0x22, DID, 3000,
                (r) => (r && r[0] === 0x62 && r[1] === DID[0] && r[2] === DID[1]) || (r && r[0] === 0x7F && r[1] === 0x22));
        } catch (e) { return null; }
        return u && u[0] === 0x62 && u.length >= 3 + LEN ? u.slice(3, 3 + LEN) : null;
    }

    /**
     * Read the car's own block. If what's in RAM is the boost this app wrote before (the app restarted, the head unit
     * did not), the block saved then is the car's own.
     */
    async capture() {
        const now = await this._read();
        if (!now) { this.last = 'Could not read the screen\'s curve (4010)'; this._changed(); return false; }
        const saved = this.store.load();
        if (saved && saved.orig && saved.written && same(now, saved.written) && saved.orig.length === LEN && !looksBoosted(saved.orig)) {
            this.orig = saved.orig; this.written = now;
        } else if (looksBoosted(now)) {
            // our boost is in RAM but the note of it is gone: never take it for the car's own
            const stock = this.store.loadStock ? this.store.loadStock() : null;
            this.orig = stock && stock.length === LEN && !looksBoosted(stock) ? stock : unboost(now);
            this.written = now; this.fixed = true;
            this.log.info('boost: a boosted curve was in RAM with no note of it; the car\'s own is taken from ' + (stock ? 'the saved copy' : 'BMW\'s G05 values'));
        } else {
            this.orig = now; this.written = null;
            if (this.store.saveStock) this.store.saveStock(now);
        }
        this._changed();
        return true;
    }

    dayNight(v) { this.night = v === 'day' || v === 'night' ? v : null; return this.apply(); }

    /** The headlights: true on (night: the car's own curve in Auto), false off, null not known. */
    headlights(on) {
        const v = on === true || on === false ? on : null;
        if (v === this.lights) return this.chain;
        this.lights = v;
        return this.apply();
    }

    /**
     * Read the curve back and write again if RAM isn't what is wanted (a failed or lost write). Cheap: one read, and a
     * write only on a difference. Called every few seconds by main.js. With no boost wanted, none in place and no write
     * in doubt there is nothing to check, so nothing is sent (0.5.2).
     */
    check() {
        if (!this.wanted() && !this.written && !this.unsure) return this.chain;
        this.chain = this.chain.then(async () => {
            if (!this.orig) return;
            const want = this.wanted() || this.orig;
            const now = await this._read();
            if (now && same(now, want)) { this.unsure = false; if (want === this.orig) this.written = null; }
            if (!now || same(now, want) || (this.stuckFor && same(this.stuckFor, want))) return;
            this.log.info('boost: RAM differs from what is wanted, writing again');
            this.forced = true;
            await this._apply();
        }).catch((e) => this.log.warn('boost check: ' + e));
        return this.chain;
    }

    /** Bring RAM to what is wanted (queued, one at a time). */
    apply() {
        this.chain = this.chain.then(() => this._apply()).catch((e) => this.log.warn('boost: ' + e));
        return this.chain;
    }

    async _apply() {
        if (!this.orig) return;
        const want = this.wanted();
        const target = want || this.orig;
        if (!this.forced && (want ? same(this.written, want) : !this.written)) return;
        this.forced = false;
        let r = await this._send(DID.concat(target));
        if (!r.ok && (r.nrc === 0x22 || r.nrc === 0x7F || r.nrc === 0x7E || r.nrc === 0x33)) {
            // BMW's tools run STEUERN jobs in the extended session: once more there
            try { await this.link.physical(HU_ADDR, 0x10, [0x03], 2000, (x) => x && (x[0] === 0x50 || x[0] === 0x7F)); } catch (e) { /* tried */ }
            r = await this._send(DID.concat(target));
        }
        if (!r.ok) { this.unsure = true; this.last = (want ? 'Day level' : 'Car\'s own') + ' not written: ' + r.reason; this._changed(); return; }
        const back = await this._read();
        this.unsure = !back;
        this.written = want ? (back || want) : null;
        this.store.save(want ? { orig: this.orig, written: this.written } : null);
        const ok = !back || same(back, target);
        this.stuckFor = ok ? null : target;   // the screen keeps it its own way: don't write it again every check
        this.last = (want ? 'Day level ' + this.level() + ' % on' : 'Car\'s own curve back') + (ok ? '' : ' (read back differs: ' + back.slice(6, 10).map(hex).join(' ') + ')')
            + ' at ' + new Date().toTimeString().slice(0, 5);
        this.log.info('boost: ' + this.last);
        this._changed();
    }
}

module.exports = { Boost, boosted, looksBoosted, unboost, LEVELS, LEN, HU_ADDR, STOCK_Y1, STOCK_Y2 };
