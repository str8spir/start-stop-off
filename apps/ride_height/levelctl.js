'use strict';
/**
 * levelctl.js - ask the car for a ride-height level the way the head unit itself can: the SOME/IP interface
 * de.bmw.chassis.LevelControl (instance 1) in the head unit's own catalog. No diagnostic job.
 *
 *   controlLevelChange (setter; its getter has id 0, which the app manager treats as no getter, so it is write-only here)  { targetLevelLevelChange: TargetLevelLevelChange }
 *       KEIN_NIVEAUWECHSEL 0 (no change), NIVEAUWECHSEL_NACH_NORMALNIVEAU 1, NIVEAUWECHSEL_NACH_N1..N4 2..5
 *   conditionLevelChange (getter + notifier) { conditionLevelChange: UInt8, reasonPreventionLevelChange: UInt16 }
 *       whether a change is possible now and, if not, why (raw numbers; meaning still to be learned)
 *
 * The suspension unit keeps its own checks (it can refuse through conditionLevelChange). On top of that, nothing is
 * sent unless "Send commands" is on, the car is stationary (speed known, <= 3 km/h) and the button is pressed twice
 * within 6 s. Safety net: after any level other than Normal was asked for, Normal is asked for once by itself the
 * first time the car is seen moving (> 10 km/h).
 */
const IFACE = 'de.bmw.chassis.LevelControl';
const TARGETS = {
    none: 'KEIN_NIVEAUWECHSEL',
    normal: 'NIVEAUWECHSEL_NACH_NORMALNIVEAU',
    n1: 'NIVEAUWECHSEL_NACH_N1',
    n2: 'NIVEAUWECHSEL_NACH_N2',
    n3: 'NIVEAUWECHSEL_NACH_N3',
    n4: 'NIVEAUWECHSEL_NACH_N4',
};
const NUM = { 0: 'KEIN_NIVEAUWECHSEL', 1: 'NIVEAUWECHSEL_NACH_NORMALNIVEAU', 2: 'NIVEAUWECHSEL_NACH_N1', 3: 'NIVEAUWECHSEL_NACH_N2',
    4: 'NIVEAUWECHSEL_NACH_N3', 5: 'NIVEAUWECHSEL_NACH_N4', 13: 'RESERVIERT_NICHT_VERFUEGBAR', 14: 'RESERVIERT_FEHLER', 15: 'SIGNAL_UNBEFUELLT' };
// The car's five levels (X5 45e, Sorin): 1 loading, 2 Sport, 3 Normal, 4 raised (to 60 km/h), 5 off-road.
// Car tests 2026-12-19 and 2026-12-22 (Sorin): N2 = 1 Loading, N3 = 2 Sport, NORMALNIVEAU = 3 Normal,
// N1 = 4 Raised, N4 = 5 Off-road. All five confirmed in the car (absolute levels, not steps).
const NAMES = { none: 'No change', n2: '1 Loading', n3: '2 Sport', normal: '3 Normal', n1: '4 Raised', n4: '5 Off-road' };
const ORDER = ['n2', 'n3', 'normal', 'n1', 'n4', 'none'];
const CONFIRM_MS = 6000, STILL_KMH = 3, MOVING_KMH = 10;

const show = (v) => {
    if (v === undefined) return '?';
    if (v && typeof v === 'object') return Object.keys(v).map((k) => k + '=' + show(v[k])).join(' ');
    return String(v);
};

class LevelCtl {
    constructor(o) {
        this.signals = o.signals;
        this.settings = o.settings;
        this.speed = o.speed || (() => undefined);
        this.parked = o.parked || (() => false);   // vehicle condition <= 5: not ready to drive, so it can't be moving
        this.log = o.log || { info() {}, warn() {} };
        this.now = o.now || (() => Date.now());
        this.sub = null;
        this.condition = undefined;
        this.control = undefined;
        this.pending = null;
        this.held = null;
        this.busy = false;
        this.last = 'Nothing asked yet';
        this.listeners = [];
    }

    onChange(fn) { this.listeners.push(fn); }
    _changed() { this.listeners.forEach((fn) => { try { fn(); } catch (e) { this.log.warn('levelctl listener: ' + e); } }); }
    armed() { return !!(this.settings && this.settings.get('armed') === true); }

    start() {
        if (!this.signals || typeof this.signals.watch !== 'function') return this;
        Promise.resolve(this.signals.watch(IFACE, '1', {
            conditionLevelChange: (v) => { this.condition = v; this.log.info('LevelControl condition: ' + JSON.stringify(v)); this._changed(); },
        }, this.log)).then((s) => { this.sub = s; this.read(); }).catch((e) => { this.last = 'LevelControl not available: ' + (e && e.message || e); this._changed(); });
        return this;
    }

    stop() { if (this.sub && this.sub.shutdown) this.sub.shutdown(); this.sub = null; }

    /** Read controlLevelChange (what was last asked for). */
    read() {
        // controlLevelChange cannot be read (getter id 0): show what this app last asked for instead
        return Promise.resolve();
    }

    _readUnused() {
        const p = this.sub && this.sub.proxy;
        if (!p || typeof p.getValue !== 'function') return Promise.resolve();
        return Promise.resolve(p.getValue('controlLevelChange', 3000)).then((v) => { this.control = v; this._changed(); })
            .catch((e) => { this.control = 'read failed: ' + (e && e.message || e); this._changed(); });
    }

    state() {
        const ctl = this.control && typeof this.control === 'object' ? this.control.targetLevelLevelChange : this.control;
        return {
            armed: this.armed(), pending: this.pending && this.pending.what, held: this.held, busy: this.busy, last: this.last,
            ok: this.lastOk,
            available: !!(this.sub && this.sub.proxy && this.sub.available !== false),
            condition: show(this.condition), control: typeof ctl === 'number' ? (NUM[ctl] || ctl) : show(ctl),
        };
    }

    gate() {
        if (!this.armed()) return 'Not armed: switch on "Send commands" in Settings first';
        if (!(this.sub && this.sub.proxy) || typeof this.signals.set !== 'function') return 'LevelControl not available (yet)';
        const v = this.speed();
        if (v === undefined) return this.parked() ? null : 'Speed unknown: only while stationary';
        if (v > STILL_KMH) return 'Only while stationary';
        return null;
    }

    async send(what) {
        if (!TARGETS[what]) throw new Error('refused: unknown level ' + what);
        this.log.info('LevelControl: asking for ' + TARGETS[what]);
        await this.signals.set(this.sub.proxy, 'controlLevelChange', { targetLevelLevelChange: TARGETS[what] }, 4000);
    }

    async press(what, opts) {
        if (!TARGETS[what]) throw new Error('unknown level ' + what);
        if (this.busy) return this.state();
        const auto = opts && opts.auto;
        // confirmed: the phone page's hold-to-confirm stands in for the second press; the gate still applies
        const confirmed = opts && opts.confirmed;
        if (!auto) {
            const g = this.gate();
            if (g) { this.pending = null; this.last = g; this.lastOk = false; this._changed(); return this.state(); }
            const t = this.now();
            if (!confirmed && (!this.pending || this.pending.what !== what || t - this.pending.at > CONFIRM_MS)) {
                this.pending = { what, at: t };
                this.last = 'Keep clear of the wheels and under the car. Press ' + NAMES[what] + ' again within ' + Math.round(CONFIRM_MS / 1000) + ' s';
                this._changed();
                return this.state();
            }
        }
        this.pending = null;
        this.busy = true;
        this._changed();
        try {
            await this.send(what);
            this.control = TARGETS[what];
            this.held = (what === 'normal' || what === 'none') ? null : what;
            this.lastOk = true;
            this.last = (opts && opts.by ? 'From ' + opts.by + ': ' : '') + (auto ? 'Car moving: asked for Normal by itself. ' : '') + 'Asked for ' + NAMES[what] + ': accepted by the head unit. Watch the heights';
        } catch (e) {
            this.lastOk = false;
            this.last = (auto ? 'Car moving: Normal ' : NAMES[what] + ' ') + 'failed: ' + (e && e.message || e);
        } finally {
            this.busy = false;
            this._changed();
            setTimeout(() => this.read(), 800);
        }
        return this.state();
    }

    speedNow(kmh) {
        if (this.held && typeof kmh === 'number' && kmh > MOVING_KMH && !this.busy && this.armed()) {
            this.held = null;
            this.press('normal', { auto: true }).catch((e) => this.log.warn('levelctl auto normal: ' + e));
        }
    }
}

module.exports = { LevelCtl, TARGETS, NAMES, ORDER, IFACE, CONFIRM_MS };
