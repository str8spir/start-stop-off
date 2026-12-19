'use strict';
/**
 * cluster.js - READ-ONLY hunt for a live brightness control in the instrument cluster (KOMBI, 0x60). BMW has
 * published no job list (SGBD) for the G-series cluster (Sorin's X5: SGBD index 0F2710), so this asks the cluster
 * itself. It only ever sends UDS 0x22 ReadDataByIdentifier: send() refuses every other service.
 *
 *   read()    22 F150 (SGBD index) and the coding blocks BimmerCode shows: 22 3000 (Anzeige_Konfiguration, holds
 *             DIM_TAG_NACHT_LICHT_EIN_ENABLE) and 22 3005 (FuBi_Parameter, holds DIM_DTN = 3F)
 *   scan()    every identifier in RANGES, one read each; the ones that answer are kept (hits). The head unit's screen
 *             keeps its dimming coding at 4010 (RAM copy) and its backlight at D5C4, so the cluster's are likely
 *             near: 40xx, D5xx; 30xx are the coding blocks; DAxx-DBxx BMW's status / control identifiers.
 *   watch()   the hits read again every 2 s; a hit whose answer changes is marked. Cover the cluster's light sensor
 *             and the identifier carrying it changes.
 *
 *   const c = new Cluster({ link, log });
 *   await c.read(); await c.scan(); c.watch(true);
 *   c.state()   // { sgbd, coding: { '3000': [..], '3005': [..] }, hits: [{ did, data, changed, first }], scan: {..} }
 */

const KOMBI = 0x60;
const SID = 0x22;
const RANGES = [[0x4000, 0x40FF], [0xD500, 0xD5FF], [0x3000, 0x30FF], [0xDA00, 0xDBFF]];
const CODING = [0x3000, 0x3005];
const MAX_HITS = 80;
const hex = (n, w) => (n >>> 0).toString(16).toUpperCase().padStart(w || 2, '0');
const hexs = (b) => (b || []).map((x) => hex(x)).join(' ');
const same = (a, b) => !!a && !!b && a.length === b.length && a.every((x, i) => x === b[i]);

class Cluster {
    constructor(o) {
        this.link = o.link;
        this.log = o.log || { info() {}, warn() {} };
        this.ranges = o.ranges || RANGES;
        this.sgbd = null;
        this.coding = {};
        this.hits = [];
        this.sc = { running: false, done: 0, total: this.ranges.reduce((a, r) => a + r[1] - r[0] + 1, 0), at: null, stopped: false, finished: false };
        this.watching = false;
        this.listeners = [];
    }

    onChange(fn) { this.listeners.push(fn); }
    _changed() { this.listeners.forEach((fn) => { try { fn(); } catch (e) { this.log.warn('cluster listener: ' + e); } }); }
    state() {
        return { sgbd: this.sgbd, coding: Object.assign({}, this.coding), hits: this.hits.map((h) => Object.assign({}, h)),
            scan: Object.assign({}, this.sc), watching: this.watching };
    }

    /** The only way out to the car: 0x22 reads at the cluster, nothing else. */
    async send(did) {
        if (typeof did !== 'number' || did < 0 || did > 0xFFFF) throw new Error('refused: a read needs a 16-bit identifier');
        if (!this.link || !this.link.available) return { ok: false, reason: 'no diagnostic link' };
        const d = [did >> 8, did & 0xFF];
        let u;
        try {
            u = await this.link.physical(KOMBI, SID, d, 2000,
                (r) => (r && r[0] === 0x62 && r[1] === d[0] && r[2] === d[1]) || (r && r[0] === 0x7F && r[1] === SID));
        } catch (e) { return { ok: false, reason: String(e && e.message || e) }; }
        if (!u || !u.length) return { ok: false, reason: 'no answer' };
        if (u[0] === 0x7F) return { ok: false, nrc: u[2], reason: 'NRC ' + hex(u[2]) };
        return { ok: true, data: u.slice(3) };
    }

    async read() {
        const s = await this.send(0xF150);
        this.sgbd = s.ok && s.data.length >= 3 ? s.data.slice(0, 3).map((x) => hex(x)).join('') : (s.reason || '?');
        for (const did of CODING) {
            const r = await this.send(did);
            this.coding[hex(did, 4)] = r.ok ? r.data : r.reason;
        }
        this._changed();
        return this.state();
    }

    stop() { this.sc.stopped = true; }

    async scan() {
        if (this.sc.running) return this.state();
        Object.assign(this.sc, { running: true, done: 0, stopped: false, finished: false });
        this.hits = [];
        this._changed();
        let last = 0;
        try {
            for (const [a, b] of this.ranges) {
                for (let did = a; did <= b; did++) {
                    if (this.sc.stopped || !this.link || !this.link.available) return this.state();
                    this.sc.at = did;
                    const r = await this.send(did);
                    this.sc.done++;
                    if (r.ok && this.hits.length < MAX_HITS) {
                        this.hits.push({ did, data: r.data, first: r.data, changed: false });
                        this.log.info('cluster: hit ' + hex(did, 4) + ' ' + hexs(r.data));
                    }
                    if (Date.now() - last > 500) { last = Date.now(); this._changed(); }
                }
            }
            this.sc.finished = true;
        } finally { this.sc.running = false; this._changed(); }
        return this.state();
    }

    /** Read every hit again (no-op while scanning); marks the ones that differ from their first answer. */
    async refresh() {
        if (this.sc.running) return this.state();
        for (const h of this.hits) {
            const r = await this.send(h.did);
            if (!r.ok) continue;
            h.data = r.data;
            if (!same(r.data, h.first)) h.changed = true;
        }
        this._changed();
        return this.state();
    }

    watch(on) {
        this.watching = !!on;
        if (!on) { if (this.timer) clearInterval(this.timer); this.timer = null; this._changed(); return; }
        this.hits.forEach((h) => { h.first = h.data; h.changed = false; });
        if (!this.timer) {
            let busy = false;
            this.timer = setInterval(() => {
                if (busy) return;
                busy = true;
                this.refresh().catch((e) => this.log.warn('cluster watch: ' + e)).then(() => { busy = false; });
            }, 2000);
            if (this.timer.unref) this.timer.unref();
        }
        this._changed();
    }

    /** Text lines for the raw page. */
    lines() {
        const out = ['Cluster 0x60, SGBD ' + (this.sgbd || '?')];
        Object.keys(this.coding).forEach((k) => {
            const v = this.coding[k];
            out.push('Coding ' + k + ': ' + (Array.isArray(v) ? v.length + ' bytes: ' + hexs(v) : v));
        });
        out.push('Scan: ' + this.sc.done + ' / ' + this.sc.total + (this.sc.running ? ' (running, at ' + hex(this.sc.at || 0, 4) + ')' : this.sc.finished ? ' (done)' : '')
            + ', ' + this.hits.length + ' answered');
        this.hits.forEach((h) => out.push((h.changed ? '* CHANGED ' : '') + hex(h.did, 4) + ': ' + hexs(h.data) + (h.changed ? ' (was ' + hexs(h.first) + ')' : '')));
        return out;
    }
}

module.exports = { Cluster, RANGES, KOMBI, SID };
