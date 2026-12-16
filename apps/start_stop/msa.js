'use strict';
/**
 * msa.js - auto start/stop (MSA) off and back to normal, over the head unit's own diagnostic link.
 *
 * BMW's engine unit (DME, diagnostic address 0x12) job MSA2_DEAK, DID 0x5F8E, from BMW's SGBD for the
 * B38 / B48 / B58 units (dme_bx8, dme_bx80..82: "MSA (MotorStopAutomatik) Deaktivierung auslesen (0x22)
 * oder vorgeben 07=vorgeben 08=programmieren 00=beenden (0x2E)"):
 *
 *   22 5F 8E        read:  1 byte, STAT_MSA2_DEAK (1 = start/stop switched off, 0 = normal)
 *   2E 5F 8E 07     start/stop off until the ignition is switched off again (BMW: "bis die Zuendung neu
 *                   eingeschaltet wird")
 *   2E 5F 8E 00     end it: start/stop back to normal at once
 *   2E 5F 8E 08     PERMANENT ("fest vorgeben", only under 250 km). This file never sends it: SUB_VALUES
 *                   holds the only values a write may carry, and write() refuses anything else.
 *
 * Nothing is written unless the "armed" setting is on. Off needs two presses within CONFIRM_MS, a DME that
 * answered the 5F8E read, and the car stationary. Back to normal is allowed at any speed (it only hands
 * start/stop back to the car). A write refused with "not in this session" (NRC 7E / 7F) is sent once more
 * after the extended session (10 03). Security access (NRC 33) is never attempted.
 *
 *   const m = new Msa({ link, log, settings, now });
 *   await m.identify();          // read-only: SGBD index (22 F150) + 22 5F8E
 *   await m.press('off');        // first press: asks for the second; second press: writes, then reads back
 *   await m.press('normal');
 *   m.state()                    // { supported, off, sgbd, last, ... } for the screen
 */

const DME = 0x12;
const DID = [0x5F, 0x8E];
const DID_SGBD = [0xF1, 0x50];
const SUB = { off: 0x07, normal: 0x00 };
const SUB_VALUES = [0x00, 0x07];            // the only bytes a write may carry: never 0x08 (permanent)
const CONFIRM_MS = 6000;
const STILL_KMH = 3;
const NRC_TEXT = {
    0x10: 'general reject', 0x11: 'service not supported', 0x12: 'sub-function not supported', 0x13: 'bad length',
    0x22: 'conditions not correct', 0x31: 'request out of range (this unit has no 5F8E)', 0x33: 'security access denied',
    0x7E: 'not in this session', 0x7F: 'not in this session',
};
const hex = (n) => (n >>> 0).toString(16).toUpperCase().padStart(2, '0');
const hexs = (b) => (b || []).map(hex).join(' ');

/** accept(uds) for link.physical: this request's positive answer (with its DID echo) or a refusal of the service. */
function replyTo(sid, did) {
    return (u) => (u && u[0] === sid + 0x40 && u[1] === did[0] && u[2] === did[1]) || (u && u[0] === 0x7F && u[1] === sid);
}

class Msa {
    constructor(o) {
        this.link = o.link;
        this.log = o.log || { info() {}, warn() {}, error() {} };
        this.settings = o.settings;
        this.now = o.now || (() => Date.now());
        this.speed = o.speed || (() => undefined);   // km/h, or undefined when unknown
        this.supported = undefined;   // true: the DME answered 22 5F8E; false: refused it; undefined: not asked yet
        this.off = undefined;         // last read: true / false / undefined
        this.sgbd = null;
        this.pending = null;          // { what, at } waiting for the second press
        this.last = 'Nothing sent yet';
        this.busy = false;
        this.listeners = [];
    }

    onChange(fn) { this.listeners.push(fn); }
    _changed() { this.listeners.forEach((fn) => { try { fn(this.state()); } catch (e) { this.log.warn('msa listener: ' + e); } }); }

    armed() { return !!(this.settings && this.settings.get('armed') === true); }

    state() {
        return { supported: this.supported, off: this.off, sgbd: this.sgbd, last: this.last, armed: this.armed(),
            pending: this.pending && this.pending.what, busy: this.busy };
    }

    async _req(sid, data, timeoutMs) {
        if (!this.link || !this.link.available) return { ok: false, reason: 'no diagnostic link' };
        let u;
        try {
            u = await this.link.physical(DME, sid, data, timeoutMs || 2500, replyTo(sid, data.slice(0, 2)));
        } catch (e) {
            return { ok: false, reason: String(e && e.message || e) };
        }
        if (!u || !u.length) return { ok: false, reason: 'no answer' };
        if (u[0] === 0x7F) return { ok: false, nrc: u[2], reason: NRC_TEXT[u[2]] || ('NRC ' + hex(u[2])) };
        if (u[0] === sid + 0x40) return { ok: true, data: u.slice(3), raw: u };
        return { ok: false, reason: 'unexpected ' + hexs(u) };
    }

    /** Read 22 5F8E. Resolves true / false (start/stop off / normal) or undefined. */
    async read() {
        let r = await this._req(0x22, DID);
        if (!r.ok && (r.nrc === 0x31 || r.nrc === 0x7E || r.nrc === 0x7F) && !this.triedSession) {
            // some units only know a development DID in the extended session: one try per app run
            this.triedSession = true;
            const s = await this._req(0x10, [0x03]);
            this.log.info('msa: 22 5F8E ' + r.reason + '; extended session 10 03 -> ' + (s.ok ? 'ok' : s.reason));
            if (s.ok) r = await this._req(0x22, DID);
        }
        if (r.ok && r.data.length >= 1) {
            this.supported = true;
            this.off = r.data[0] === 1;
            this.log.info('msa: 22 5F8E -> ' + hexs(r.data) + ' (' + (this.off ? 'off' : 'normal') + ')');
        } else {
            if (r.nrc === 0x31 || r.nrc === 0x11) this.supported = false;
            this.off = undefined;
            this.readError = r.nrc !== undefined ? 'NRC ' + hex(r.nrc) + ' ' + r.reason : r.reason;
            this.log.info('msa: 22 5F8E refused: ' + r.reason);
        }
        this._changed();
        return this.off;
    }

    /** Read-only: the DME's SGBD index (what BMW's tools know it by) and the start/stop state. */
    async identify() {
        const r = await this._req(0x22, DID_SGBD);
        if (r.ok && r.data.length >= 3) this.sgbd = r.data.slice(0, 3).map(hex).join('');
        this.log.info('msa: DME SGBD index ' + (this.sgbd || '? (' + r.reason + ')'));
        await this.read();
        return this.state();
    }

    /** One write of 2E 5F8E <sub>; sub must be one of SUB_VALUES. */
    async write(sub) {
        if (SUB_VALUES.indexOf(sub) < 0) throw new Error('refused: 2E 5F8E ' + hex(sub) + ' is not an allowed value');
        let r = await this._req(0x2E, DID.concat([sub]));
        if (!r.ok && (r.nrc === 0x7E || r.nrc === 0x7F)) {
            this.log.info('msa: ' + r.reason + ', opening the extended session (10 03) and sending once more');
            const s = await this._req(0x10, [0x03]);
            if (!s.ok) this.log.info('msa: 10 03 refused: ' + s.reason);
            r = await this._req(0x2E, DID.concat([sub]));
        }
        this.log.info('msa: 2E 5F8E ' + hex(sub) + ' -> ' + (r.ok ? 'accepted' : r.reason));
        return r;
    }

    /** What stops a press now (a text for the screen), or null. */
    gate(what) {
        if (!this.armed()) return 'Not armed: switch on "Send commands" in Settings first';
        if (!this.link || !this.link.available) return 'No diagnostic link (yet)';
        if (this.supported === false) return 'This engine unit has no start/stop job (5F8E)';
        if (this.supported !== true) return 'Read the status first';
        if (what === 'off') {
            const v = this.speed();
            if (v === undefined) return 'Speed unknown: only while stationary';
            if (v > STILL_KMH) return 'Only while stationary';
        }
        return null;
    }

    /** A button press: 'off' asks for a second press within CONFIRM_MS; 'normal' writes at once. */
    async press(what, opts) {
        if (!SUB.hasOwnProperty(what)) throw new Error('unknown action ' + what);
        if (this.busy) return this.state();
        const why = this.gate(what);
        if (why) { this.last = why; this.pending = null; this._changed(); return this.state(); }
        const t = this.now();
        const confirm = what === 'off' && !(opts && opts.noConfirm);
        if (confirm && !(this.pending && this.pending.what === what && t - this.pending.at <= CONFIRM_MS)) {
            this.pending = { what, at: t };
            this.last = 'Press again within ' + Math.round(CONFIRM_MS / 1000) + ' s to switch start/stop off';
            this._changed();
            return this.state();
        }
        this.pending = null;
        this.busy = true;
        this._changed();
        try {
            const r = await this.write(SUB[what]);
            if (!r.ok) {
                this.last = (what === 'off' ? 'Off' : 'Back to normal') + ' refused: ' + r.reason;
                if (r.nrc === 0x33) this.last += ' (this unit wants an unlock this app does not do)';
                return this.state();
            }
            const off = await this.read();
            const want = what === 'off';
            this.last = off === want
                ? (want ? 'Start/stop is off until the ignition is switched off' : 'Start/stop is back to normal')
                : 'Accepted, but the read-back says ' + (off === undefined ? 'nothing' : off ? 'off' : 'normal');
            return this.state();
        } finally {
            this.busy = false;
            this._changed();
        }
    }
}

/**
 * Off at every start: once per drive cycle (the car's state reaching "ready to drive", 10, after being
 * below "starting", 8), when armed and the setting is on, read 5F8E and send Off if it reads normal.
 * "Back to normal" pressed in a cycle keeps it from coming back until the next cycle.
 */
class AutoOff {
    constructor(msa, settings, log, opts) {
        this.msa = msa; this.settings = settings; this.log = log || { info() {}, warn() {} };
        this.delayMs = (opts && opts.delayMs) || 8000;
        this.cycleArmed = true; this.done = false; this.timer = null; this.tries = 0;
    }
    on() { return this.settings.get('offAtStart') === true && this.msa.armed(); }
    userNormal() { this.done = true; }
    state(n) {
        if (n !== undefined && n < 8) { this.cycleArmed = true; this.done = false; this.tries = 0; clearTimeout(this.timer); }
        if (n === 10 && this.cycleArmed) { this.cycleArmed = false; this.schedule(); }
    }
    schedule() {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => { this.kick().catch((e) => this.log.warn('auto off: ' + e)); }, this.delayMs);
        if (this.timer.unref) this.timer.unref();
    }
    async kick() {
        if (this.done || !this.on()) return;
        this.tries++;
        if (this.msa.supported !== true) await this.msa.identify();
        const off = this.msa.supported === true ? await this.msa.read() : undefined;
        if (off === true) { this.done = true; this.log.info('auto off: already off'); return; }
        if (off === false) {
            const s = await this.msa.press('off', { noConfirm: true });
            if (this.msa.off === true) { this.done = true; this.log.info('auto off: done'); return; }
            this.log.info('auto off: ' + s.last);
        }
        if (this.tries < 3) this.schedule();
        else { this.done = true; this.log.warn('auto off: gave up after ' + this.tries + ' tries'); }
    }
}

module.exports = { Msa, AutoOff, DME, DID, SUB, SUB_VALUES, CONFIRM_MS, replyTo };
