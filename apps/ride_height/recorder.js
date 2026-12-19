'use strict';
/**
 * recorder.js - READ-ONLY recorder of the level-control status the head unit receives
 * (de.bmw.chassis.VehicleModel StatusLevelControlSystemVehicle2_2, the suspension unit's ST_LCS_VEH_2 message).
 * Record subscribes, every change is kept with its time; Stop unsubscribes. Sends nothing to the car.
 */
const IFACE = 'de.bmw.chassis.VehicleModel';
const FIELD = 'StatusLevelControlSystemVehicle2_2';
const MAX = 200;

/** Flatten an object to { 'a.b': value } so changes can be listed key by key. */
function flat(v, pre, out) {
    out = out || {};
    if (v && typeof v === 'object' && !Buffer.isBuffer(v)) {
        Object.keys(v).forEach((k) => flat(v[k], pre ? pre + '.' + k : k, out));
    } else out[pre || 'value'] = Buffer.isBuffer(v) ? v.toString('hex') : v;
    return out;
}

/** What changed from a to b: ['key a->b', ...]; short key names (BMW's long prefixes dropped). */
function diff(a, b) {
    const out = [];
    const keys = Object.keys(Object.assign({}, a, b));
    keys.forEach((k) => {
        if (String(a[k]) !== String(b[k])) {
            const short = k.replace(/^qualifierFunctionLevelControl/, 'qFLC.').replace(/^statusLevelControl/, 'sLC.');
            out.push(short + ' ' + a[k] + '->' + b[k]);
        }
    });
    return out;
}

function brief(v) {
    let t;
    try { t = JSON.stringify(v, (k, x) => (Buffer.isBuffer(x) ? x.toString('hex') : x)); } catch (e) { t = String(v); }
    return t && t.length > 400 ? t.slice(0, 400) + '...' : t;
}

class Recorder {
    constructor(o) {
        this.signals = o.signals; this.log = o.log || { info() {}, warn() {} };
        this.instances = o.instances || (() => []);
        this.now = o.now || (() => Date.now());
        this.entries = []; this.sub = null; this.on = false; this.note = 'Not recording'; this.t0 = 0;
        this.listeners = [];
    }
    onChange(fn) { this.listeners.push(fn); }
    _changed() { this.listeners.forEach((fn) => { try { fn(); } catch (e) { /* screen */ } }); }

    async start() {
        if (this.on) return;
        this.on = true; this.entries = []; this.t0 = this.now();
        const inst = this.instances(IFACE)[0] || '1';
        this.note = 'Recording ' + FIELD + ' (instance ' + inst + ')';
        this._changed();
        try {
            this.sub = await this.signals.watch(IFACE, inst, {
                [FIELD]: (v) => {
                    const b = brief(v);
                    const last = this.entries[this.entries.length - 1];
                    if (last && last.v === b) return;
                    const f = flat(v);
                    const changes = last ? diff(last.f, f) : null;
                    this.entries.push({ s: Math.round((this.now() - this.t0) / 100) / 10, v: b, f, changes });
                    if (this.entries.length > MAX) this.entries.shift();
                    this.log.info('rec +' + this.entries[this.entries.length - 1].s + 's ' + b);
                    this._changed();
                },
            }, this.log);
            if (this.sub && this.sub.error) this.note = 'Could not subscribe: ' + this.sub.error;
        } catch (e) { this.note = 'Could not subscribe: ' + (e && e.message || e); }
        this._changed();
    }

    async stop() {
        if (!this.on) return;
        this.on = false;
        const s = this.sub; this.sub = null;
        if (s && s.shutdown) { try { await s.shutdown(); } catch (e) { /* gone */ } }
        this.note = 'Stopped: ' + this.entries.length + ' values recorded';
        this._changed();
    }
}

module.exports = { Recorder, IFACE, FIELD, brief, flat, diff };
