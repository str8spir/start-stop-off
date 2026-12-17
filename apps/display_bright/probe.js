'use strict';
/**
 * probe.js - READ-ONLY look at how the car sets the head-unit screen's (CID) brightness, over the head unit's own
 * diagnostic link. It only ever sends UDS 0x22 ReadDataByIdentifier: send() refuses every other service.
 *
 * Identifiers from BMW's SGBD for the iDrive 7 head unit (HU_MGU; emdzej/ediabasx-docs-sgbd docs/sgbd/HU_MGU.md):
 *
 *   22 F150   SGBD index (head unit 0x63, cluster 0x60)
 *   22 4024   CID_EINGANGSWERTE_LESEN, what the screen is told by the car (5 bytes):
 *               display activation (ENB_DISP), brightness offset s8 -127..127 = -100..100 % (OFFS_BRIG_FRT, from the
 *               head unit), dimmer wheel 0-254 (CTR_ILUM_SW), CLUSTER light sensor 0-254 (DSTN_LCD_LUM), damping
 *               0-240 slow..fast, 241-254 jump (DMPNG_LCD_LUM). 255 = invalid.
 *   22 400A   SENSOR_WERTE: the screen's own light sensor in lux (u16), backlight temperature (s8), Vcc (u16, 1/10 V),
 *               backlight driver state (u8), IntStatus (u16)
 *   22 4010   CID_CODIERDATEN: the screen's dimming coding as it is in RAM now (32 bytes, decodeDim()). BMW's job
 *               STEUERN_CID_CODIERDATEN writes the same identifier and the coding comes back at the next restart;
 *               this probe does NOT write it.
 *
 *   const p = new Probe({ link, log });
 *   await p.read();      // F150 at both, then 4024, 400A, 4010 at p.addr
 *   await p.live();      // 4024 + 400A only
 *   await p.find();      // functional 22 4024, then read() at the unit that answered
 */

const HU_ADDR = 0x63;
const KOMBI_ADDR = 0x60;
const READ_ONLY_SID = 0x22;
const DIDS = { sgbd: [0xF1, 0x50], inputs: [0x40, 0x24], sensor: [0x40, 0x0A], dim: [0x40, 0x10] };
const NRC_TEXT = { 0x11: 'service not supported', 0x12: 'sub-function not supported', 0x13: 'bad length',
    0x22: 'conditions not correct', 0x31: 'not on this unit', 0x33: 'security access denied', 0x7F: 'not in this session' };
const hex = (n) => (n >>> 0).toString(16).toUpperCase().padStart(2, '0');
const hexs = (b) => (b || []).map(hex).join(' ');
const u16 = (d, i) => (d[i] << 8) | d[i + 1];
const pct254 = (n) => (n === 255 || n === undefined ? null : Math.round(n * 100 / 254));

/** 4024 -> { activation, offsetPct, wheelPct, clusterSensorPct, damping } (null where invalid). */
function decodeInputs(d) {
    if (!d || d.length < 5) return null;
    const off = d[1] === 0x80 ? null : (d[1] > 127 ? d[1] - 256 : d[1]);
    return {
        activation: d[0],
        offsetPct: off === null ? null : Math.round(off * 100 / 127),
        wheelPct: pct254(d[2]),
        clusterSensorPct: pct254(d[3]),
        damping: d[4] === 255 ? null : d[4],
    };
}

/** 400A -> { lux, tempC, volts, driver } */
function decodeSensor(d) {
    if (!d || d.length < 6) return null;
    const t = d[2] > 127 ? d[2] - 256 : d[2];
    const v = u16(d, 3);
    return { lux: u16(d, 0), tempC: d[2] === 0x80 ? null : t, volts: v === 0xFFFF ? null : v / 10, driver: d[5] };
}

/** The 4010 block's fields in order (BMW's RES_0x4010_D): name, bytes. 32 bytes in all. */
const DIM_FIELDS = [
    ['x1', 2], ['x2', 2], ['x3', 2], ['y1', 2], ['y2', 2], ['y3', 2],
    ['tolAlpha', 1], ['tolAbs', 1], ['diffGain', 1], ['diffThreshold', 1], ['diffBias', 1], ['diffMax', 1], ['diffMin', 1],
    ['upMin', 1], ['downMin', 1], ['maxOffsetBrig', 1], ['fadeT0', 1], ['fadeT1', 1], ['fadeT2', 1], ['fadeExpoT1', 1],
    ['fadeExpoT2', 1], ['filtChangeSensitivity', 2], ['minOffsetBrig', 1], ['endianessAdapted', 1], ['padding', 1],
];
const DIM_LEN = DIM_FIELDS.reduce((a, f) => a + f[1], 0);

function decodeDim(d) {
    if (!d || d.length < DIM_LEN) return null;
    const o = {};
    let i = 0;
    DIM_FIELDS.forEach(([k, n]) => { o[k] = n === 2 ? u16(d, i) : d[i]; i += n; });
    return o;
}

class Probe {
    constructor(o) {
        this.link = o.link;
        this.log = o.log || { info() {}, warn() {} };
        this.addr = HU_ADDR;
        this.sgbd = null; this.kombiSgbd = null;
        this.inputs = null; this.sensor = null; this.dim = null; this.dimRaw = null;
        this.liveAt = 0;
        this.lines = [];
        this.busy = false;
        this.listeners = [];
    }

    onChange(fn) { this.listeners.push(fn); }
    _changed() { this.listeners.forEach((fn) => { try { fn(this.state()); } catch (e) { this.log.warn('probe listener: ' + e); } }); }
    state() {
        return { addr: this.addr, sgbd: this.sgbd, kombiSgbd: this.kombiSgbd, inputs: this.inputs, sensor: this.sensor,
            dim: this.dim, dimRaw: this.dimRaw, liveAt: this.liveAt, lines: this.lines.slice(), busy: this.busy };
    }
    _note(s) { this.lines.unshift(s); this.lines = this.lines.slice(0, 10); this.log.info('probe: ' + s); }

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

    async _one(target, key, decode) {
        const r = await this.send(target, DIDS[key]);
        this._note('0x' + hex(target) + ' ' + hex(DIDS[key][0]) + hex(DIDS[key][1]) + ' ' + (r.ok ? hexs(r.data) : r.reason));
        return r.ok ? decode(r.data) : null;
    }

    async read() {
        if (this.busy) return this.state();
        this.busy = true; this._changed();
        try {
            const idx = (d) => (d.length >= 3 ? d.slice(0, 3).map(hex).join('') : null);
            this.sgbd = await this._one(this.addr, 'sgbd', idx);
            this.kombiSgbd = await this._one(KOMBI_ADDR, 'sgbd', idx);
            this.inputs = await this._one(this.addr, 'inputs', decodeInputs);
            this.sensor = await this._one(this.addr, 'sensor', decodeSensor);
            const raw = await this._one(this.addr, 'dim', (d) => d.slice());
            this.dimRaw = raw; this.dim = decodeDim(raw);
            this.liveAt = Date.now();
        } finally { this.busy = false; this._changed(); }
        return this.state();
    }

    /** Live refresh (read-only, no log lines): what the screen is told and its own sensor. Skipped while busy. */
    async live() {
        if (this.busy) return this.state();
        this.busy = true;
        try {
            const a = await this.send(this.addr, DIDS.inputs);
            if (a.ok) this.inputs = decodeInputs(a.data);
            const b = await this.send(this.addr, DIDS.sensor);
            if (b.ok) this.sensor = decodeSensor(b.data);
            if (a.ok || b.ok) this.liveAt = Date.now();
        } finally { this.busy = false; this._changed(); }
        return this.state();
    }

    /** Ask every unit for 4024 (read-only); move to the one that answers, then read() there. */
    async find() {
        if (this.busy || !this.link || !this.link.functional) return this.state();
        this.busy = true; this._changed();
        let replies;
        try { replies = await this.link.functional(READ_ONLY_SID, DIDS.inputs, { idleMs: 3000, maxMs: 15000 }); }
        catch (e) { replies = new Map(); this._note('scan: ' + (e && e.message || e)); }
        finally { this.busy = false; }
        const hits = [];
        replies.forEach((u, ecu) => { if (u && u[0] === 0x62) hits.push(ecu); });
        this._note('scan 4024: ' + replies.size + ' units answered, positive from ' + (hits.length ? hits.map((x) => '0x' + hex(x)).join(', ') : 'none'));
        if (hits.length) this.addr = hits.indexOf(HU_ADDR) >= 0 ? HU_ADDR : hits[0];
        this._changed();
        return this.read();
    }
}

module.exports = { Probe, decodeInputs, decodeSensor, decodeDim, DIM_LEN, HU_ADDR, KOMBI_ADDR, READ_ONLY_SID };
