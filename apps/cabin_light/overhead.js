'use strict';
/**
 * overhead.js - the small coloured lights next to the reading lamps (BMW: the overhead console's ambient light).
 *
 * They are not on the ambient LIN buses, so the body module takes no colour of ours for them. They follow the colour
 * picked in BMW's own ambient light menu, so that is what is set here: the numbered menu colour (FARBAUSWAHL_1..12)
 * closest to ours, or one picked by hand for a profile. The other lights show our exact colour over it.
 *
 * Which number is which colour differs by car (and by coding), so it is learned once, on a press: each number is set,
 * and the footwells, which show the same half of BMW's colour pairs as the overhead lights, say its red, green and blue.
 *
 * The driver's own menu colour is remembered and set again when a profile shows the car's own colour. One set at a time,
 * at most one each GAP_MS. Request and slot numbers as in idrive7-apps' Ambient config, ambient.js (MIT, lib/upstream/LICENSE).
 *
 *   const o = new Overhead({ signals, diag, lights, log, store });   await o.start();
 *   o.follow(look, profile)   look: 'car' or { rgb, bright }         o.learn()   o.cancel()   o.pick(profile, n | null)
 * Strict Node 8.16.2 (ES2017).
 */
const { BUSES, parseStatus } = require('./lib/upstream/lin');
const { hueOf } = require('./lib/upstream/scenes');

const LIGHT = 'de.bmw.infotainment.misc.ComfortFunctionIuK';
const SLOTS = 12, GAP_MS = 1500, SETTLE_MS = 1500, TAKE_MS = 3000;
const UNFILLED = 'SIGNAL_UNBEFUELLT';

function slotOf(raw) {
    const m = /^FARBAUSWAHL_(\d+)$/.exec(String(raw)), n = m ? Number(m[1]) : Number(raw);
    return Number.isInteger(n) && n >= 1 && n <= SLOTS ? n : null;
}
/** The request that sets menu colour n and nothing else (every other field "not filled"). */
function request(n) {
    return {
        controlMenuAmbientePanoramicRoofInteriorLighting: 'FARBAUSWAHL_' + n,
        controlModeAmbientePanoramicRoofInteriorLighting: UNFILLED,
        controlDynamicInteriorLighting: UNFILLED,
        controlDynamicAmbienteInteriorLighting: UNFILLED,
        controlHueInteriorLighting: 4095,
        controlHueValueLayer1IndividualGroup: 255,
        controlHueValueLayer2IndividualGroup: 255,
        controlHueValueLayer3IndividualGroup: 255,
        controlBrightnessValueBrightnessOffsetAmbientePanoramicRoofInteriorLighting: 255,
    };
}

const sat = (c) => { const mx = Math.max.apply(null, c), mn = Math.min.apply(null, c); return mx ? (mx - mn) / mx : 0; };
/** How different two colours look, brightness left out: the angle between their hues and their paleness. */
function distance(a, b) {
    const sa = sat(a), sb = sat(b), ra = hueOf(a) * Math.PI / 180, rb = hueOf(b) * Math.PI / 180;
    return Math.hypot(sa * Math.cos(ra) - sb * Math.cos(rb), sa * Math.sin(ra) - sb * Math.sin(rb));
}
/** map: { n: [r, g, b] } -> the number closest to rgb, or null. */
function nearest(map, rgb) {
    let best = null, d = Infinity;
    Object.keys(map || {}).forEach((n) => { const e = distance(map[n], rgb); if (e < d - 1e-9) { d = e; best = Number(n); } });
    return best;
}

class Overhead {
    constructor(o) {
        this.signals = o.signals; this.diag = o.diag; this.lights = o.lights; this.log = o.log; this.store = o.store;
        this.allowed = o.allowed || (() => true);
        this.gap = o.gapMs === undefined ? GAP_MS : o.gapMs; this.settle = o.settleMs === undefined ? SETTLE_MS : o.settleMs;
        this.takeMs = o.takeMs || TAKE_MS;
        const s = o.store.load() || {};
        this.map = s.map || {};            // learned: { number: [r, g, b] }
        this.picks = s.picks || {};        // by hand: { profile: number }
        this.own = slotOf(s.own);          // the driver's own menu colour
        this.ours = slotOf(s.ours);        // the one this app set last
        this.slot = null;                  // the one the car says is on
        this.learning = null;              // { n } while learning
        this.error = null;
        this._look = null; this._want = null; this._busy = false; this._last = 0; this._timer = null; this._sub = null; this._cancel = false; this._stopped = false;
    }
    _save() { this.store.save({ map: this.map, picks: this.picks, own: this.own, ours: this.ours }); }

    async start() {
        const s = await this.signals.watch(LIGHT, '1', {
            statusAmbientLightInteriorColour: (v) => this.status(slotOf(v && v.statusMenuAmbientePanoramicRoofInteriorLighting)),
        }, this.log);
        this._sub = s;
        if (s && s.error) this.log.warn('overhead: ' + s.error);
    }
    stop() { this._stopped = true; this._cancel = true; clearTimeout(this._timer); if (this._sub && this._sub.shutdown) this._sub.shutdown(); }

    get available() { return !!(this._sub && this._sub.proxy) && this.slot !== null; }
    get learned() { return Object.keys(this.map).length; }

    status(n) {
        if (n === null || n === this.slot) return;
        const first = this.slot === null;
        this.slot = n;
        this.log.info('overhead: BMW menu colour ' + n);
        // not one of ours: the driver picked it in BMW's menu
        if (!this.learning && n !== this.ours) { this.own = n; this.ours = null; this._save(); }
        if (first && this._look) this._apply();
    }

    /** The number a profile's look asks for: null = leave it. */
    target(look, profile) {
        if (look === 'car') return this.ours !== null ? this.own : null;
        return slotOf(this.picks[profile]) || nearest(this.map, look.rgb);
    }
    follow(look, profile) { this._look = { look, profile }; this._apply(); }
    pick(profile, n) {
        const p = Object.assign({}, this.picks);
        if (slotOf(n)) p[profile] = n; else delete p[profile];
        this.picks = p; this._save();
        this._apply();
    }
    _apply() {
        if (!this._look || this.learning || !this.available) return;
        this._want = this.target(this._look.look, this._look.profile);
        this._next();
    }
    _next() {
        clearTimeout(this._timer);
        if (this._busy || this._stopped || this.learning || this._want === null || !this.allowed()) return;
        const wait = this._last + this.gap - Date.now();
        if (wait > 0) { this._timer = setTimeout(() => this._next(), wait); return; }
        const n = this._want, back = this._look.look === 'car';
        this._want = null;
        if (n === this.slot) return;
        this.ours = back ? null : n;
        this._save();
        this._set(n).then(() => this._next());
    }
    async _set(n) {
        this._busy = true; this._last = Date.now();
        this.log.info('overhead: setting BMW menu colour ' + n);
        try { await this.signals.set(this._sub.proxy, 'ambientLightInteriorColour', request(n)); this.error = null; }
        catch (e) { this.error = String(e && e.message || e); this.log.warn('overhead: ' + this.error); }
        this._busy = false;
    }

    cancel() { this._cancel = true; }
    /** Each menu colour set in turn and read back from the footwells; then the look that was on again. */
    async learn() {
        if (this.learning || !this.available || !this.allowed()) return;
        const wait = (ms) => new Promise((r) => setTimeout(r, ms)), before = this.slot, map = {};
        this._cancel = false; this.learning = { n: 0 }; this._want = null; clearTimeout(this._timer);
        try {
            while (this._busy) await wait(20);
            // our colour off the lights first, so they show BMW's; then no writes, the gateway takes one request at a time
            this.lights.carColour();
            await wait(this.settle);
            await this.lights.hold('learn', true);
            for (let n = 1; n <= SLOTS && !this._cancel && this.allowed(); n++) {
                this.learning = { n };
                await this._set(n);
                for (let t = 0; t < this.takeMs && this.slot !== n; t += 50) await wait(50);
                if (this.slot !== n) { this.log.info('overhead: menu colour ' + n + ' not taken'); continue; }
                await wait(this.settle);
                const rgb = await this._footwell();
                this.log.info('overhead: menu colour ' + n + ' = ' + (rgb ? rgb.join(',') : 'not read'));
                if (rgb) map[n] = rgb;
            }
        } catch (e) { this.error = String(e && e.message || e); this.log.warn('overhead: learning: ' + this.error); }
        if (!this._cancel && Object.keys(map).length) this.map = map;
        if (this.slot !== before) await this._set(before);
        // (until the car says it is back, its number is not the driver's choice)
        for (let t = 0; t < this.takeMs && this.slot !== before; t += 50) await wait(50);
        this.learning = null;
        this._save();
        this.lights.hold('learn', false);
        if (!this._stopped && this.onLearned) this.onLearned();
    }
    async _footwell() {
        for (let bus = 0; bus < BUSES.length; bus++) {
            const did = BUSES[bus].read;
            let r = null;
            try {
                r = await this.diag.physical(this.lights.bdc, 0x22, did, 8000,
                    (u) => (u[0] === 0x62 && u[1] === did[0] && u[2] === did[1]) || (u[0] === 0x7f && u[1] === 0x22), { pendingTimeoutMs: 8000 });
            } catch (e) { r = null; }
            const f = (r && parseStatus(bus, r, this.lights.kind) || []).find((l) => /^Footwell /.test(l.name) && l.rgb.some((x) => x > 0));
            if (f) return f.rgb;
        }
        return null;
    }
}

module.exports = { Overhead, slotOf, request, nearest, distance, SLOTS, LIGHT };
