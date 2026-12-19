'use strict';
/**
 * height.js - the ONE write this app may send: BMW's STEUERN_EHC_VEHICLE_HEIGHT, 2E DC11 + 2 bytes, to the air
 * suspension unit (VDP), from BMW's VDP_G11 SGBD ("Steuern: Fahrzeughoehe", TAB_EHC_VEHICLE_HEIGHT):
 *
 *   2E DC 11 00 02   low ("Tiefniveau")
 *   2E DC 11 00 08   standard ("Standardniveau")
 *   2E DC 11 00 10   high ("Hochniveau")
 *
 * TARGETS holds the only values a write may carry; write() refuses anything else. Nothing else is ever written
 * (no offsets/calibration DC2C-DC2F, no valve or compressor jobs DB77 / 4020, no security access 27). A write
 * refused with "not in this session" (NRC 7E / 7F) or a general reject (NRC 10, seen on the X5 45e's
 * unit 0F1F50 in the default session) is sent once more after the extended session (10 03).
 *
 * Nothing is sent unless "Send commands" is on. Every press needs a second press within CONFIRM_MS, the unit
 * identified (its heights read), and the car stationary (speed known and <= STILL_KMH).
 *
 * Safety net: after a Low or High was accepted, the first time the car is seen moving (> MOVING_KMH) Standard
 * is sent once by itself, so the car is never left driving on a workshop-held level.
 *
 *   const h = new Height({ link, probe, settings, speed, log });
 *   await h.press('low' | 'normal' | 'high');
 *   h.speedNow(kmh);       // feed speed changes (drives the safety net)
 */

const TARGETS = { low: 0x0002, normal: 0x0008, high: 0x0010 };
const ALLOWED = [0x0002, 0x0008, 0x0010];
const DID = [0xDC, 0x11];
const CONFIRM_MS = 6000;
const STILL_KMH = 3;
const MOVING_KMH = 10;
const NAMES = { low: 'Low', normal: 'Normal', high: 'High' };
const NRC_TEXT = { 0x10: 'general reject', 0x11: 'service not supported', 0x12: 'sub-function not supported',
    0x13: 'bad length', 0x22: 'conditions not correct', 0x31: 'request out of range', 0x33: 'security access denied',
    0x7E: 'not in this session', 0x7F: 'not in this session' };
const hex = (n) => (n >>> 0).toString(16).toUpperCase().padStart(2, '0');

class Height {
    constructor(o) {
        this.link = o.link;
        this.probe = o.probe;
        this.settings = o.settings;
        this.speed = o.speed || (() => undefined);
        this.log = o.log || { info() {}, warn() {} };
        this.now = o.now || (() => Date.now());
        this.pending = null;
        this.held = null;          // 'low' / 'high' after one was accepted, until Normal
        this.busy = false;
        this.last = 'Nothing sent yet';
        this.listeners = [];
    }

    onChange(fn) { this.listeners.push(fn); }
    _changed() { this.listeners.forEach((fn) => { try { fn(this.state()); } catch (e) { this.log.warn('height listener: ' + e); } }); }
    armed() { return !!(this.settings && this.settings.get('armed') === true); }
    state() { return { armed: this.armed(), pending: this.pending && this.pending.what, held: this.held, busy: this.busy, last: this.last }; }

    async _req(sid, data) {
        const addr = this.probe.addr;
        let u;
        try {
            u = await this.link.physical(addr, sid, data, 4000,
                (r) => (r && r[0] === sid + 0x40) || (r && r[0] === 0x7F && r[1] === sid));
        } catch (e) { return { ok: false, reason: String(e && e.message || e) }; }
        if (!u || !u.length) return { ok: false, reason: 'no answer' };
        if (u[0] === 0x7F) return { ok: false, nrc: u[2], reason: NRC_TEXT[u[2]] || ('NRC ' + hex(u[2])) };
        return { ok: true, raw: u };
    }

    /** One write of 2E DC11 <value>; value must be one of ALLOWED. */
    async write(value) {
        if (ALLOWED.indexOf(value) < 0) throw new Error('refused: 2E DC11 ' + value + ' is not an allowed value');
        const data = DID.concat([(value >> 8) & 0xFF, value & 0xFF]);
        let r = await this._req(0x2E, data);
        if (!r.ok && (r.nrc === 0x7E || r.nrc === 0x7F || r.nrc === 0x10)) {
            const s = await this._req(0x10, [0x03]);
            this.session = '10 03 ' + (s.ok ? 'ok' : s.reason);
            this.log.info('height: ' + this.session);
            r = await this._req(0x2E, data);
        }
        this.log.info('height: 2E DC11 ' + hex(value >> 8) + ' ' + hex(value & 0xFF) + ' -> ' + (r.ok ? 'accepted' : r.reason));
        if (this.session) r.session = this.session;
        return r;
    }

    gate() {
        if (!this.armed()) return 'Not armed: switch on "Send commands" in Settings first';
        if (!this.link || !this.link.available) return 'No diagnostic link (yet)';
        if (!this.probe.state().heights) return 'Read the heights first (Read again)';
        const v = this.speed();
        if (v === undefined) return 'Speed unknown: only while stationary';
        if (v > STILL_KMH) return 'Only while stationary';
        return null;
    }

    async press(what, opts) {
        if (!TARGETS[what]) throw new Error('unknown target ' + what);
        if (this.busy) return this.state();
        const auto = opts && opts.auto;
        if (!auto) {
            const g = this.gate();
            if (g) { this.pending = null; this.last = g; this._changed(); return this.state(); }
            const t = this.now();
            if (!this.pending || this.pending.what !== what || t - this.pending.at > CONFIRM_MS) {
                this.pending = { what, at: t };
                this.last = 'Keep clear of the wheels. Press ' + NAMES[what] + ' again within ' + Math.round(CONFIRM_MS / 1000) + ' s';
                this._changed();
                return this.state();
            }
        }
        this.pending = null;
        this.busy = true;
        this.session = null;
        this._changed();
        try {
            const r = await this.write(TARGETS[what]);
            if (r.ok) {
                this.held = what === 'normal' ? null : what;
                this.last = (auto ? 'Car moving: sent Normal by itself. ' : '') + NAMES[what] + ' accepted. Watch the heights';
            } else {
                this.last = (auto ? 'Car moving: Normal ' : NAMES[what] + ' ') + 'refused: ' + r.reason
                    + (r.nrc === 0x33 ? ' (the unit wants an unlock this app does not do)' : '')
                    + (r.nrc === 0x22 ? ' (doors closed? parked? ignition on?)' : '')
                    + (r.session ? ' | then ' + r.session : '');
            }
            return this.state();
        } finally {
            this.busy = false;
            this._changed();
        }
    }

    /** Safety net: the car moving after a Low/High: send Normal once. */
    speedNow(kmh) {
        if (this.held && typeof kmh === 'number' && kmh > MOVING_KMH && !this.busy && this.armed()) {
            this.held = null;
            this.press('normal', { auto: true }).catch((e) => this.log.warn('height auto normal: ' + e));
        }
    }
}

/** Level name from the four heights (mm from Normal, + = lower), per the X5 45e: about +40 lowest, 0 normal, -20 one up. */
function levelFromHeights(h) {
    if (!h || h.length < 4) return null;
    const avg = (h[0] + h[1] + h[2] + h[3]) / 4;
    let name;
    if (avg > 30) name = 'lowest (1, loading)';
    else if (avg > 10) name = 'Sport (2)';
    else if (avg > -10) name = 'Normal (3)';
    else if (avg > -30) name = 'raised (4)';
    else name = 'highest (5)';
    return { avg: Math.round(avg * 10) / 10, name };
}

module.exports = { Height, levelFromHeights, TARGETS, ALLOWED, CONFIRM_MS };
