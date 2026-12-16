'use strict';
/**
 * fes.js - the car's driving mode (FES), read and switched the way the car's own buttons and menu do.
 *
 * No diagnostic job: the head unit asks for a mode with fesVehicleDynamicSwitchHMI, as BMW's driving-mode menu
 * does (the same request as cauliflowermossgrape/idrive7-apps eDrive's "Battery Control at every start",
 * apps/edrive/batterycontrol.js, MIT). On a plug-in hybrid, Battery Control keeps the engine running far more
 * (it charges the high-voltage battery); Hybrid is the car's default.
 */
const FES = 'de.bmw.infotainment.drivingexcitement.FES';
const MODES = { 15: 'PHEV_SPORT_STANDARD', 16: 'PHEV_SPORT_INDIVIDUAL', 17: 'PHEV_HYBRID_STANDARD', 18: 'PHEV_HYBRID_ECO', 19: 'PHEV_HYBRID_COMFORT',
    20: 'PHEV_ELECTRIC_STANDARD', 21: 'PHEV_ELECTRIC_INDIVIDUAL', 22: 'PHEV_BATTERYCONTROL', 23: 'PHEV_SPORT_PLUS' };
const NAMES = { PHEV_SPORT_STANDARD: 'Sport', PHEV_SPORT_INDIVIDUAL: 'Sport Individual', PHEV_HYBRID_STANDARD: 'Hybrid',
    PHEV_HYBRID_ECO: 'Hybrid Eco', PHEV_HYBRID_COMFORT: 'Hybrid Comfort', PHEV_ELECTRIC_STANDARD: 'Electric',
    PHEV_ELECTRIC_INDIVIDUAL: 'Electric Individual', PHEV_BATTERYCONTROL: 'Battery Control', PHEV_SPORT_PLUS: 'Sport+' };
const NO_VALUE = /^(INITIALISIERUNG|SIGNAL_|RESERVIERT)/;
const modeOf = (x) => (typeof x === 'number' ? MODES[x] || String(x) : x === undefined || x === null ? undefined : String(x));
const modeName = (m) => (m ? NAMES[m] || String(m).replace(/^PHEV_/, '').replace(/_/g, ' ').toLowerCase() : 'unknown');

class DrivingMode {
    constructor(signals, log) {
        this.signals = signals; this.log = log; this.mode = undefined; this.prev = undefined; this.sub = null; this.listeners = [];
    }
    onChange(fn) { this.listeners.push(fn); }
    start() {
        if (!this.signals || typeof this.signals.watch !== 'function') return this;
        Promise.resolve(this.signals.watch(FES, '1', {
            statusFESVehicleDynamicSwitchHMI: (v) => this.status(v),
        }, this.log)).then((s) => { this.sub = s; }).catch((e) => this.log.warn('driving mode: ' + (e && e.message || e)));
        return this;
    }
    stop() { if (this.sub && this.sub.shutdown) this.sub.shutdown(); this.sub = null; }
    status(v) {
        const m = modeOf(v && v.actualValueModeDrivingExperience);
        if (!m || NO_VALUE.test(m) || m === this.mode) return;
        this.prev = this.mode;
        this.mode = m;
        this.log.info('driving mode: ' + m);
        this.listeners.forEach((fn) => { try { fn(m); } catch (e) { this.log.warn('driving mode listener: ' + e); } });
    }
    phev() { return /^PHEV_/.test(this.mode || ''); }
    /** Ask the car for a mode (a PHEV_ name), as its own menu does. */
    async set(mode) {
        const p = this.sub && this.sub.proxy;
        if (!p || typeof this.signals.set !== 'function') throw new Error('driving mode not available');
        this.log.info('driving mode: asking for ' + mode);
        await this.signals.set(p, 'fesVehicleDynamicSwitchHMI', {
            operationTargetModeDrivingExperience: mode,
            operationSetupStartUpModusDrivingExperience: 'SIGNAL_UNBEFUELLT',
            operationUpdateTargetModusDrivingExperience: 3,
        }, 4000);
    }
}

module.exports = { DrivingMode, modeOf, modeName, FES };
