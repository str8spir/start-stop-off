'use strict';
/**
 * probe.js - READ-ONLY look at the air suspension unit (VDP, Vertical Dynamics Platform) over the head unit's
 * own diagnostic link. It only ever sends UDS 0x22 ReadDataByIdentifier: send() refuses every other service.
 *
 * Identifiers from BMW's SGBD for the 7 Series' VDP (VDP_G11, same Continental CLAR unit family as the G05's):
 *
 *   22 F150   SGBD index (which variant BMW's tools take this unit for)
 *   22 D8EC   STATUS_EHC_VEHICLE_HEIGHT: 2 bytes, 0x0002 low, 0x0008 standard, 0x0010 high
 *   22 DC05   STATUS_HOEHENSTAENDE_LESEN: 4 x big-endian float (front left, front right, rear left, rear right),
 *             BMW scales them x1000 to mm
 *   22 DC06   STATUS_HOEHENSTAENDE_SENSOREN: 4 x 2-byte sensor states
 *
 * The unit's address: 0x76 in cauliflowermossgrape/idrive7-apps' ECU map. find() also asks every unit
 * (functional 22 D8EC) and takes whichever answers, in case the G05 has it elsewhere.
 *
 *   const p = new Probe({ link, log });
 *   await p.read();      // all four reads at p.addr
 *   await p.find();      // functional 22 D8EC, then read() at the unit that answered
 *   p.state()            // { addr, sgbd, level, heights, sensors, lines, busy }
 */

const DEFAULT_ADDR = 0x76;
const READ_ONLY_SID = 0x22;
const DIDS = { sgbd: [0xF1, 0x50], level: [0xD8, 0xEC], heights: [0xDC, 0x05], sensors: [0xDC, 0x06] };
const LEVELS = { 0x0002: 'low', 0x0008: 'standard', 0x0010: 'high' };
const SENSOR = { 0: 'OK', 1: 'error', 2: 'not fitted', 3: 'not plausible' };
const NRC_TEXT = { 0x11: 'service not supported', 0x12: 'sub-function not supported', 0x13: 'bad length',
    0x22: 'conditions not correct', 0x31: 'not on this unit', 0x33: 'security access denied', 0x7F: 'not in this session' };
const hex = (n) => (n >>> 0).toString(16).toUpperCase().padStart(2, '0');
const hexs = (b) => (b || []).map(hex).join(' ');

function f32be(b, i) {
    const buf = Buffer.from(b.slice(i, i + 4));
    return buf.length === 4 ? buf.readFloatBE(0) : undefined;
}

/** DC05 data -> [FL, FR, RL, RR] in mm, or null. BMW's result is float x 1000 (mm); a value already in mm is kept. */
function decodeHeights(d) {
    if (!d || d.length < 16) return null;
    const v = [0, 4, 8, 12].map((i) => f32be(d, i));
    if (v.some((x) => typeof x !== 'number' || !isFinite(x))) return null;
    const scale = v.every((x) => Math.abs(x) < 1) ? 1000 : 1;
    return v.map((x) => Math.round(x * scale * 10) / 10);
}

function decodeLevel(d) {
    if (!d || d.length < 2) return null;
    const n = (d[0] << 8) | d[1];
    return { raw: n, name: LEVELS[n] || ('0x' + hex(n >> 8) + hex(n & 0xFF)) };
}

function decodeSensors(d) {
    if (!d || d.length < 8) return null;
    return [0, 2, 4, 6].map((i) => { const n = (d[i] << 8) | d[i + 1]; return SENSOR[n] || String(n); });
}

class Probe {
    constructor(o) {
        this.link = o.link;
        this.log = o.log || { info() {}, warn() {} };
        this.addr = DEFAULT_ADDR;
        this.sgbd = null; this.level = null; this.levelNote = null; this.heights = null; this.sensors = null;
        this.liveAt = 0;
        this.lines = [];
        this.busy = false;
        this.listeners = [];
    }

    onChange(fn) { this.listeners.push(fn); }
    _changed() { this.listeners.forEach((fn) => { try { fn(this.state()); } catch (e) { this.log.warn('probe listener: ' + e); } }); }
    state() {
        return { addr: this.addr, sgbd: this.sgbd, level: this.level, levelNote: this.levelNote, heights: this.heights,
            sensors: this.sensors, liveAt: this.liveAt, lines: this.lines.slice(), busy: this.busy };
    }
    _note(s) { this.lines.unshift(s); this.lines = this.lines.slice(0, 8); this.log.info('probe: ' + s); }

    /** The only way out to the car: 0x22 reads, nothing else. */
    async send(target, did) {
        if (!Array.isArray(did) || did.length !== 2) throw new Error('refused: a read needs a 2-byte identifier');
        if (!this.link || !this.link.available) return { ok: false, reason: 'no diagnostic link' };
        let u;
        try {
            u = await this.link.physical(target, READ_ONLY_SID, did, 3000,
                (r) => (r && r[0] === 0x62 && r[1] === did[0] && r[2] === did[1]) || (r && r[0] === 0x7F && r[1] === READ_ONLY_SID));
        } catch (e) { return { ok: false, reason: String(e && e.message || e) }; }
        if (!u || !u.length) return { ok: false, reason: 'no answer' };
        if (u[0] === 0x7F) return { ok: false, nrc: u[2], reason: NRC_TEXT[u[2]] || ('NRC ' + hex(u[2])) };
        return { ok: true, data: u.slice(3), raw: u };
    }

    async read() {
        if (this.busy) return this.state();
        this.busy = true; this._changed();
        try {
            const a = this.addr;
            const s = await this.send(a, DIDS.sgbd);
            this.sgbd = s.ok && s.data.length >= 3 ? s.data.slice(0, 3).map(hex).join('') : null;
            this._note('0x' + hex(a) + ' F150 ' + (s.ok ? hexs(s.data) : s.reason));
            const l = await this.send(a, DIDS.level);
            this._level(l);
            this._note('0x' + hex(a) + ' D8EC ' + (l.ok ? hexs(l.data) : l.reason));
            const h = await this.send(a, DIDS.heights);
            this.heights = h.ok ? decodeHeights(h.data) : null;
            this._note('0x' + hex(a) + ' DC05 ' + (h.ok ? hexs(h.data) : h.reason));
            const n = await this.send(a, DIDS.sensors);
            this.sensors = n.ok ? decodeSensors(n.data) : null;
            this._note('0x' + hex(a) + ' DC06 ' + (n.ok ? hexs(n.data) : n.reason));
        } finally { this.busy = false; this._changed(); }
        return this.state();
    }

    _level(l) {
        this.level = l.ok ? decodeLevel(l.data) : null;
        this.levelNote = l.ok ? (this.level ? null : 'answer ' + (hexs(l.data) || 'empty')) : 'refused: ' + l.reason;
    }

    /** Live refresh (read-only, no log lines): level and heights again. Skipped while a full read runs. */
    async live() {
        if (this.busy) return this.state();
        this.busy = true;
        try {
            const l = await this.send(this.addr, DIDS.level);
            this._level(l);
            const h = await this.send(this.addr, DIDS.heights);
            if (h.ok) { this.heights = decodeHeights(h.data); this.liveAt = Date.now(); }
        } finally { this.busy = false; this._changed(); }
        return this.state();
    }

    /** Ask every unit for D8EC (read-only); move to the one that answers, then read() there. */
    async find() {
        if (this.busy || !this.link || !this.link.functional) return this.state();
        this.busy = true; this._changed();
        let replies;
        try { replies = await this.link.functional(READ_ONLY_SID, DIDS.level, { idleMs: 3000, maxMs: 15000 }); }
        catch (e) { replies = new Map(); this._note('scan: ' + (e && e.message || e)); }
        finally { this.busy = false; }
        const hits = [];
        replies.forEach((u, ecu) => { if (u && u[0] === 0x62) hits.push(ecu); });
        this._note('scan D8EC: ' + replies.size + ' units answered, positive from ' + (hits.length ? hits.map((x) => '0x' + hex(x)).join(', ') : 'none'));
        if (hits.length) this.addr = hits.indexOf(DEFAULT_ADDR) >= 0 ? DEFAULT_ADDR : hits[0];
        this._changed();
        return this.read();
    }
}

module.exports = { Probe, decodeHeights, decodeLevel, decodeSensors, DEFAULT_ADDR, READ_ONLY_SID };
