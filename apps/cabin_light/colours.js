'use strict';
/**
 * colours.js - which colour the cabin lights show. Solid colours only.
 *
 * Four profiles: 'always', and one for each driving mode of the plug-in hybrid: 'electric', 'hybrid', 'sport'.
 * Each is null (not set: a mode then shows Always; Always shows the car's own colour), 'car' (the car's own colour)
 * or { rgb: [r, g, b], bright: 5..100 }. Kept in the setting "colours".
 *
 *   const c = new Colours({ settings, lights, log });   c.apply()
 *   c.set('sport', { rgb, bright })   c.mode('PHEV_SPORT_STANDARD')   c.away(true)   c.night(true)
 *
 * A profile changed on the page that is not the one in use is shown on the lights for PREVIEW_MS, then the one in
 * use comes back. The car locked and left: every light handed back and nothing written, so the car can sleep.
 * Strict Node 8.16.2 (ES2017).
 */
const PROFILES = ['always', 'electric', 'hybrid', 'sport'];
const NAMES = { always: 'Always', electric: 'Electric', hybrid: 'Hybrid', sport: 'Sport' };
const PREVIEW_MS = 5000;
const DEFAULT_BRIGHT = 75, MIN_BRIGHT = 5;

/** actualValueModeDrivingExperience (name or wire number) -> a profile, or null (no mode in it: keep the last one). */
const BY_NUMBER = { 1: 'sport', 2: 'sport', 3: 'sport', 15: 'sport', 16: 'sport', 23: 'sport', 28: 'sport',
    17: 'hybrid', 18: 'hybrid', 19: 'hybrid', 22: 'hybrid', 20: 'electric', 21: 'electric' };
// (modes with no colour of their own: Comfort, Eco Pro, Adaptive show Always)
const OTHER = [4, 5, 6, 7, 8, 9, 10];
function profileOf(raw) {
    if (raw === undefined || raw === null || raw === '') return null;
    if (typeof raw === 'number' || /^\d+$/.test(String(raw))) return BY_NUMBER[Number(raw)] || (OTHER.indexOf(Number(raw)) >= 0 ? 'always' : null);
    const s = String(raw).toUpperCase();
    if (/^(INITIALISIERUNG|SIGNAL_|RESERVIERT)/.test(s)) return null;
    if (/ELECTRIC/.test(s)) return 'electric';
    if (/HYBRID|BATTERYCONTROL/.test(s)) return 'hybrid';
    if (/SPORT|BOOST/.test(s)) return 'sport';
    return /COMFORT|ECO|ADAPTIVE/.test(s) ? 'always' : null;
}

const byte = (x) => Math.max(0, Math.min(255, Math.round(x)));
function clean(v) {
    if (v === 'car') return 'car';
    if (!v || !Array.isArray(v.rgb) || v.rgb.length !== 3 || !v.rgb.every((x) => typeof x === 'number' && isFinite(x))) return null;
    const b = typeof v.bright === 'number' && isFinite(v.bright) ? v.bright : DEFAULT_BRIGHT;
    return { rgb: v.rgb.map(byte), bright: Math.max(MIN_BRIGHT, Math.min(100, Math.round(b))) };
}

/** One press of - / + : the next multiple of |d| that way, MIN_BRIGHT to 100. */
function stepBright(b, d) {
    const n = Math.abs(d), v = d > 0 ? (Math.floor(b / n) + 1) * n : (Math.ceil(b / n) - 1) * n;
    return Math.max(MIN_BRIGHT, Math.min(100, v));
}

class Colours {
    constructor(o) {
        this.settings = o.settings; this.lights = o.lights; this.log = o.log; this.overhead = o.overhead || null;
        this.previewMs = o.previewMs || PREVIEW_MS;
        this.current = 'always'; this._away = false; this._night = false; this._shown = undefined;
        this._preview = null; this._timer = null;
    }

    /** What is saved for a profile: null, 'car' or { rgb, bright }. */
    get(p) { const all = this.settings.get('colours'); return clean(all && all[p]); }
    /** What a profile shows: 'car' or { rgb, bright }. */
    look(p) { return this.get(p) || (p === 'always' ? null : this.get('always')) || 'car'; }
    /** Any colour of ours saved (else the app never touches the lights). */
    any() { return PROFILES.some((p) => { const v = this.get(p); return !!v && v !== 'car'; }); }

    set(p, v) {
        if (PROFILES.indexOf(p) < 0) return;
        const was = this.get(p), now = clean(v), rgb = (x) => (x && x.rgb ? x.rgb.join() : String(x));
        if (this.overhead && rgb(was) !== rgb(now)) this.overhead.unpick(p);
        // (a new object: the settings history compares and keeps the one before)
        this.settings.set('colours', Object.assign({}, this.settings.get('colours'), { [p]: clean(v) }), 'user');
        clearTimeout(this._timer);
        // Always is in use too while the current mode has no colour of its own
        const inUse = p === this.current || (p === 'always' && !this.get(this.current));
        this._preview = inUse ? null : p;
        if (!inUse) this._timer = setTimeout(() => { this._preview = null; this.apply(); }, this.previewMs);
        this.apply();
    }
    previewing() { return this._preview; }

    mode(raw) {
        const p = profileOf(raw);
        if (!p || p === this.current) return;
        this.current = p;
        this.log.info('colours: driving mode ' + raw + ' -> ' + p);
        clearTimeout(this._timer); this._preview = null;
        this.apply();
    }
    away(on) {
        if (!!on === this._away) return;
        this._away = !!on;
        this.log.info('colours: ' + (on ? 'the car is left: its own light' : 'someone is in the car'));
        if (on) { clearTimeout(this._timer); this._preview = null; }
        this.apply();
    }
    isAway() { return this._away; }
    night(on) { this._night = !!on; this.dim(); }
    isNight() { return this._night; }
    dim() {
        const n = Number(this.settings.get('nightLevel'));
        this.lights.dim(this._night && n > 0 && n < 100 ? n / 100 : 1);
    }

    apply() {
        const v = this._away ? 'car' : this.look(this._preview || this.current);
        // (the car left: BMW's menu colour stays as it is, nothing is sent)
        if (this.overhead && !this._away) this.overhead.follow(v, this._preview || this.current);
        const key = JSON.stringify(v);
        if (key === this._shown) return;
        const first = this._shown === undefined;
        this._shown = key;
        if (v === 'car') { if (!first) this.lights.carColour(); return; }
        const c = { rgb: v.rgb.slice(), bright: v.bright };
        this.lights.show({ kind: 'solid', upper: c, lower: c, speed: 2 });
    }
    /** The lights were used for something else meanwhile: the look written again. */
    again() { this._shown = undefined; this.apply(); }
    stop() { clearTimeout(this._timer); }
}

module.exports = { Colours, PROFILES, NAMES, profileOf, clean, stepBright, DEFAULT_BRIGHT, MIN_BRIGHT, PREVIEW_MS };
