'use strict';
/**
 * keep.js - "Keep the engine running" (setting keepOn): while armed, also in P.
 *
 * On a plug-in hybrid the engine stopping is mostly the hybrid system's choice, not classic start/stop, so the
 * 5F8E job alone may not keep it running. What reliably keeps it running is a driving mode in which the hybrid
 * runs it: Sport (the engine runs all the time) or Battery Control (it runs to charge the high-voltage battery,
 * until the charge target). keepOn picks one; at each drive (the car ready to drive) the app sends start/stop
 * Off (5F8E) and asks the car for that mode, the way its own menu does. "Back to normal" hands the previous mode
 * back and stops keeping until the next drive. A mode the driver picks afterwards is left alone (no fighting).
 *
 *   const k = new KeepOn({ msa, fes, settings, log, delayMs });
 *   k.state(n)      // the car's state (condition.js numbers)
 *   k.release()     // Back to normal: previous mode back, nothing more this drive
 */
const TARGET = { bc: 'PHEV_BATTERYCONTROL', sport: 'PHEV_SPORT_STANDARD' };
const TRIES = 3;

class KeepOn {
    constructor(o) {
        this.msa = o.msa; this.fes = o.fes; this.settings = o.settings; this.log = o.log || { info() {}, warn() {} };
        this.delayMs = o.delayMs || 8000;
        this.retryMs = o.retryMs || 5000;    // the car takes a mode in well under a second
        this.cycleArmed = true; this.active = false; this.before = null; this.asked = null; this.tries = 0; this.timer = null;
        this.fes.onChange((m) => this.mode(m));
    }
    target() { return TARGET[this.settings.get('keepOn')] || null; }
    on() { return !!this.target() && this.msa.armed(); }
    state(n) {
        this.cond = n;
        if (n !== undefined && n < 8) { this.cycleArmed = true; this.active = false; this.asked = null; this.tries = 0; clearTimeout(this.timer); }
        if (n === 10 && this.cycleArmed) { this.cycleArmed = false; this.schedule(); }
    }
    /** Start keeping now (the setting just switched on, or armed during a drive). */
    now() { if (!this.active && this.on() && this.cond === 10) this.schedule(); }
    schedule(ms) {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => { this.kick().catch((e) => this.log.warn('keep on: ' + e)); }, ms || this.delayMs);
        if (this.timer.unref) this.timer.unref();
    }
    async kick() {
        if (!this.on()) return;
        const want = this.target();
        if (!this.active) {
            this.active = true; this.tries = 0;
            if (this.fes.mode && this.fes.mode !== want) this.before = this.fes.mode;
            if (this.msa.supported !== true) await this.msa.identify();
            if (this.msa.supported === true && this.msa.off !== true) await this.msa.press('off', { noConfirm: true });
        }
        if (!this.fes.phev()) { this.log.info('keep on: driving mode not known as a PHEV mode yet'); return this.retry(); }
        if (this.fes.mode === want) { this.log.info('keep on: ' + want); return null; }
        this.asked = want;
        try { await this.fes.set(want); } catch (e) { this.log.warn('keep on: ' + (e && e.message || e)); }
        return this.retry();
    }
    retry() { if (++this.tries < TRIES && this.active) this.schedule(this.retryMs); else if (this.tries >= TRIES) this.log.warn('keep on: the car did not take ' + this.target()); }
    mode(m) {
        if (!this.active || !this.asked) return;
        if (m === this.asked) { this.log.info('keep on: the car is in ' + m); clearTimeout(this.timer); return; }
        // the car was in our mode and the driver picked another: leave it, stop keeping this drive
        if (this.fes.prev === this.asked) { this.log.info('keep on: the driver chose ' + m + ', left as it is'); this.active = false; this.asked = null; clearTimeout(this.timer); }
    }
    async release() {
        clearTimeout(this.timer);
        const was = this.active; this.active = false; this.cycleArmed = false;
        const back = this.before || 'PHEV_HYBRID_STANDARD';
        this.asked = null; this.before = null;
        if (was && this.fes.phev() && this.fes.mode !== back && this.msa.armed()) {
            try { await this.fes.set(back); } catch (e) { this.log.warn('keep on release: ' + (e && e.message || e)); }
        }
        return back;
    }
}

module.exports = { KeepOn, TARGET };
