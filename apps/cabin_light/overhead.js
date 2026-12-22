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
 * Learning also keeps what the car answered to each number (report, reportLines()): whether it took the number, what the
 * footwells showed, and the levels of the body module's own dimmed interior light outputs (22 4800, only read), in case
 * the overhead lights hang on those.
 *
 *   const o = new Overhead({ signals, diag, lights, log, store });   await o.start();
 *   o.follow(look, profile)   look: 'car' or { rgb, bright }         o.learn()   o.cancel()   o.pick(profile, n | null)
 * Strict Node 8.16.2 (ES2017).
 */
const { BUSES, parseStatus } = require('./lib/upstream/lin');
const { hueOf } = require('./lib/upstream/scenes');

const LIGHT = 'de.bmw.infotainment.misc.ComfortFunctionIuK';
const SLOTS = 12, GAP_MS = 1500, SETTLE_MS = 1500, TAKE_MS = 3000;
const SHOW_MS = 5000;               // a number picked for a profile not in use is shown this long
const PWM = [0x48, 0x00];
const PWM_NAMES = ['WBL', 'LCI0', 'LCI1', 'LCI2', 'LCI3', 'LCI4', 'LCI5', 'LCI6', 'LCI7', 'LCI8', 'SPECIAL', 'SST', 'MSA'];
const NATIVE = 'de.bmw.body.interiorillumination.AmbientLight';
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

/** A status in one line, without what the car left empty. */
function short(v) {
    const keys = Object.keys(v || {}).filter((k) => v[k] !== undefined && v[k] !== null && v[k] !== UNFILLED);
    return keys.map((k) => k.replace(/^status|InteriorLighting$|AmbientePanoramicRoof/g, '') + ' ' + (typeof v[k] === 'object' ? JSON.stringify(v[k]) : v[k])).join(', ') || null;
}
/** What the last learning says about the car, in a sentence, or null. */
function verdict(rep) {
    if (!rep || !rep.rows || !rep.rows.length) return null;
    // (the number that was on already proves nothing about the menu)
    const asked = rep.rows.filter((x) => !x.was), took = asked.filter((x) => x.taken), of = took.length + ' of ' + asked.length;
    if (!took.length) return 'Last test: the car took none of BMW\'s colours';
    const seen = new Set(took.filter((x) => x.rgb).map((x) => x.rgb.join()));
    if (!seen.size) return 'Last test: ' + of + ' colours taken, the footwells could not be read';
    if (seen.size < 2) return 'Last test: ' + of + ' colours taken, but the footwells stayed the same';
    return 'Last test: ' + of + ' colours taken, and the footwells changed with them';
}
/** The last learning in full, for one photo of the Details tab. */
function reportLines(rep) {
    const v = verdict(rep);
    if (!v) return ['Press Learn BMW\'s colours on the Overhead tab'];
    const out = [v], rows = rep.rows, errors = Array.from(new Set(rows.filter((x) => x.error).map((x) => x.error)));
    const not = rows.filter((x) => !x.taken && !x.was).map((x) => x.n);
    if (not.length) out.push('Not taken: ' + not.join(', '));
    errors.slice(0, 2).forEach((e) => out.push('Error: ' + e));
    const pwm = rows.filter((x) => x.pwm), moved = PWM_NAMES.map((name, i) => ({ name, i })).filter((o) => new Set(pwm.map((x) => x.pwm[o.i])).size > 1);
    if (!pwm.length) out.push('Lamp outputs: not read' + (rep.pwmSaid ? ' (' + rep.pwmSaid + ')' : ''));
    else if (!moved.length) out.push('Lamp outputs: no change. ' + pwm[0].pwm.join(' '));
    else moved.forEach((o) => out.push('Output ' + o.name + ' changed: ' + pwm.map((x) => x.n + '=' + x.pwm[o.i]).join('  ')));
    out.push('Footwells: ' + rows.map((x) => x.n + '=' + (x.rgb ? x.rgb.join('/') : '-')).join('  '));
    if (rep.raw) out.push('BMW menu status: ' + rep.raw);
    if (rep.native) out.push('Newer light service: ' + rep.native);
    return out;
}

/** A learned map, or an empty one if every number showed the same colour: the closest would always be the same number. */
function useful(map) {
    const m = map || {}, n = Object.keys(m);
    return n.length < 2 || new Set(n.map((k) => String(m[k]))).size > 1 ? m : {};
}

class Overhead {
    constructor(o) {
        this.signals = o.signals; this.diag = o.diag; this.lights = o.lights; this.log = o.log; this.store = o.store;
        this.allowed = o.allowed || (() => true);
        this.inherits = o.inherits || (() => false);   // a profile that shows Always' colour
        this.gap = o.gapMs === undefined ? GAP_MS : o.gapMs; this.settle = o.settleMs === undefined ? SETTLE_MS : o.settleMs;
        this.takeMs = o.takeMs || TAKE_MS; this.showMs = o.showMs || SHOW_MS;
        const s = o.store.load() || {};
        this.map = useful(s.map);            // learned: { number: [r, g, b] }
        this.picks = s.picks || {};        // by hand: { profile: number }
        this.own = slotOf(s.own);          // the driver's own menu colour
        this.ours = slotOf(s.ours);        // the one this app set last
        this.report = s.report || null;    // what the car answered when it was learned last
        this.raw = null; this.native = {}; // the whole status, for the report
        this.slot = null;                  // the one the car says is on
        this.learning = null;              // { n } while learning
        this.error = null;
        this._look = null; this._want = null; this._busy = false; this._last = 0; this._timer = null; this._sub = null; this._cancel = false; this._stopped = false; this._shows = null; this._watch = null;
    }
    _save() { this.store.save({ map: this.map, picks: this.picks, own: this.own, ours: this.ours, report: this.report }); }

    async start() {
        const s = await this.signals.watch(LIGHT, '1', {
            statusAmbientLightInteriorColour: (v) => { this.raw = v || null; this.status(slotOf(v && v.statusMenuAmbientePanoramicRoofInteriorLighting)); },
        }, this.log);
        this._sub = s;
        if (s && s.error) this.log.warn('overhead: ' + s.error);
        // the light service of newer software: only looked at, for the report
        const keep = (k) => (v) => { this.native[k] = v && typeof v === 'object' ? v.currentLightProfileId : v; };
        this._watch = await this.signals.watch(NATIVE, '1', { ambientLightActive: keep('active'), currentInteriorLightProfile: keep('profile') }, this.log);
    }
    stop() { this._stopped = true; this._cancel = true; clearTimeout(this._timer); clearTimeout(this._shows); [this._sub, this._watch].forEach((x) => { if (x && x.shutdown) x.shutdown(); }); }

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

    /** The number picked by hand for a profile, or for Always if the profile shows that colour; null = none. */
    hand(profile) { return slotOf(this.picks[profile]) || (this.inherits(profile) ? slotOf(this.picks.always) : null); }
    /** A new colour for a profile: the number picked for the one before no longer counts. */
    unpick(profile) {
        if (!this.picks[profile]) return;
        const p = Object.assign({}, this.picks); delete p[profile];
        this.picks = p; this._save();
    }
    /** The number a profile's look asks for: null = leave it. */
    target(look, profile) {
        if (look === 'car') return this.ours !== null ? this.own : null;
        return this.hand(profile) || nearest(this.map, look.rgb);
    }
    follow(look, profile) { clearTimeout(this._shows); this._shows = null; this._look = { look, profile }; this._apply(); }
    pick(profile, n) {
        const p = Object.assign({}, this.picks);
        if (slotOf(n)) p[profile] = n; else delete p[profile];
        this.picks = p; this._save();
        clearTimeout(this._shows); this._shows = null;
        // a profile not in use: its number shown for a moment, so a press always does something
        if (slotOf(n) && this._look && this._look.look !== 'car' && this.target(this._look.look, this._look.profile) !== n && this.available && !this.learning) {
            this._want = n;
            this._shows = setTimeout(() => { this._shows = null; this._apply(); }, this.showMs);
            this._next();
        } else this._apply();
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
        let err = null;
        try { await this.signals.set(this._sub.proxy, 'ambientLightInteriorColour', request(n)); }
        catch (e) { err = String(e && e.message || e); this.log.warn('overhead: ' + err); }
        this.error = err; this._busy = false;
        return err;
    }

    cancel() { this._cancel = true; }
    /** Each menu colour set in turn and read back from the footwells; then the look that was on again. */
    async learn() {
        if (this.learning || !this.available || !this.allowed()) return;
        const wait = (ms) => new Promise((r) => setTimeout(r, ms)), before = this.slot, map = {}, rows = [];
        this._cancel = false; this.learning = { n: 0 }; this._want = null; clearTimeout(this._timer); clearTimeout(this._shows); this._pwmSaid = null;
        try {
            while (this._busy) await wait(20);
            // our colour off the lights first, so they show BMW's; then no writes, the gateway takes one request at a time
            this.lights.carColour();
            await wait(this.settle);
            await this.lights.hold('learn', true);
            for (let n = 1; n <= SLOTS && !this._cancel && this.allowed(); n++) {
                this.learning = { n };
                const was = this.slot === n, row = { n, was, taken: false, error: await this._set(n), rgb: null, pwm: null };
                rows.push(row);
                for (let t = 0; t < this.takeMs && this.slot !== n; t += 50) await wait(50);
                row.taken = this.slot === n && !was;
                if (this.slot !== n) { this.log.info('overhead: menu colour ' + n + ' not taken'); continue; }
                await wait(this.settle);
                const rgb = row.rgb = await this._footwell();
                row.pwm = await this._outputs();
                this.log.info('overhead: menu colour ' + n + ' = ' + (rgb ? rgb.join(',') : 'not read') + (row.pwm ? ', outputs ' + row.pwm.join(' ') : ''));
                if (rgb) map[n] = rgb;
            }
        } catch (e) { this.error = String(e && e.message || e); this.log.warn('overhead: learning: ' + this.error); }
        if (!this._cancel && rows.length) this.map = useful(map);
        if (rows.length) this.report = { rows, pwmSaid: this._pwmSaid, raw: short(this.raw), native: short(this.native) };
        if (this.slot !== before) await this._set(before);
        // (until the car says it is back, its number is not the driver's choice)
        for (let t = 0; t < this.takeMs && this.slot !== before; t += 50) await wait(50);
        this.learning = null;
        this._save();
        this.lights.hold('learn', false);
        if (!this._stopped && this.onLearned) this.onLearned();
    }
    /** The body module's dimmed interior light outputs in %, or null (a read: nothing is switched). */
    async _outputs() {
        // (a body module that refused once is not asked again)
        if (this._pwmSaid) return null;
        let r = null;
        try {
            r = await this.diag.physical(this.lights.bdc, 0x22, PWM, 3000,
                (u) => (u[0] === 0x62 && u[1] === PWM[0] && u[2] === PWM[1]) || (u[0] === 0x7f && u[1] === 0x22), { hardTimeoutMs: 6000 });
        } catch (e) { this._pwmSaid = 'no answer'; return null; }
        if (r && r[0] === 0x62 && r.length >= 3 + PWM_NAMES.length) return r.slice(3, 3 + PWM_NAMES.length);
        this._pwmSaid = r ? r.map((x) => ('0' + x.toString(16)).slice(-2)).join(' ').toUpperCase() : 'no answer';
        return null;
    }
    async _footwell() {
        for (let bus = 0; bus < BUSES.length; bus++) {
            const did = BUSES[bus].read;
            let r = null;
            try {
                r = await this.diag.physical(this.lights.bdc, 0x22, did, 8000,
                    (u) => (u[0] === 0x62 && u[1] === did[0] && u[2] === did[1]) || (u[0] === 0x7f && u[1] === 0x22), { pendingTimeoutMs: 8000 });
            } catch (e) { r = null; }
            const all = (r && parseStatus(bus, r, this.lights.kind) || []).filter((l) => /^Footwell /.test(l.name) && l.rgb.some((x) => x > 0));
            const f = all.find((l) => !l.fault) || all[0];
            if (f) return f.rgb;
        }
        return null;
    }
}

module.exports = { Overhead, slotOf, request, nearest, distance, verdict, reportLines, SLOTS, LIGHT };
