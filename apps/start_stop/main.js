'use strict';
/**
 * main.js - Start/Stop Off: switch the engine's auto start/stop (MSA) off with one press, and back to normal.
 *
 * Background (starts with the head unit): the diagnostic link, the car's state, speed, engine and driving mode,
 * and "Off at every start". Screen (0.3.0: drawn, kit/): the status, Off / Back to normal / Read status, the
 * Battery Control and Hybrid buttons; the settings are the kit's drawn settings. The engine unit's job and its
 * limits: msa.js. Driving mode: fes.js.
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no dependencies.
 */
const mgu = require('./kit/mgu');
const G = require('./kit/gauges');
const P = require('./kit/ours/page');
const { Diag } = require('./lib/upstream/diag');
const { watchCondition } = require('./lib/upstream/condition');
const { Msa, AutoOff } = require('./msa');
const { DrivingMode, modeName } = require('./fes');
const { KeepOn } = require('./keep');

const ENGINE = { MOTOR_AUS: 'off', MOTOR_STARTET: 'starting', MOTOR_LAEUFT: 'running', 0: 'off', 1: 'starting', 2: 'running' };

/** The page's words for the state (kept apart from drawing so the tests can read them). */
function words(s, msa, keep, fes, live, modeNote) {
    let state, color;
    if (s.busy) { state = 'Sending…'; color = 'dim'; }
    else if (s.supported === false) { state = 'Not available on this engine unit'; color = 'warn'; }
    else if (s.off === true) { state = 'OFF until the ignition is switched off'; color = 'ok'; }
    else if (s.off === false) { state = 'Normal (the car decides)'; color = null; }
    else { state = 'Unknown: press Read status'; color = 'dim'; }
    const sub = s.supported === false ? 'The engine unit refused 22 5F8E (' + (msa.readError || '?') + ')'
        : keep.on() ? 'Keeping the engine on: ' + modeName(keep.target()) + (keep.active ? '' : ' (from the next start or a setting change)') : '';
    return {
        state, color, sub,
        armed: !!s.armed,
        last: modeNote || s.last || '',
        offLabel: s.pending === 'off' ? 'Press again: off' : 'Start/stop off',
        tiles: [
            { label: 'Engine', value: live.engine || null },
            { label: 'Driving mode', value: fes.mode ? modeName(fes.mode) : null },
            { label: 'Speed', value: live.speed === undefined ? null : Math.round(live.speed) + ' km/h' },
            { label: 'Engine unit', value: s.sgbd || null },
        ],
    };
}

mgu.run({
    async background(b) {
        const { log, signals } = b;
        // Stop all (the kit's red row in Settings, any kit app): while it is on, the app is not armed: nothing is sent
        const stop = { on: false };
        const settings = {
            get: (k) => (k === 'armed' && stop.on ? false : b.settings.get(k)),
            set: (k, v, by) => b.settings.set(k, v, by),
            onChange: (fn) => b.settings.onChange(fn),
        };
        const live = { speed: undefined, engine: undefined, cond: undefined };
        const link = new Diag(signals, log);
        await link.init();
        const msa = new Msa({ link, log, settings, speed: () => live.speed });
        const auto = new AutoOff(msa, settings, log);
        const fes = new DrivingMode(signals, log).start();
        const keep = new KeepOn({ msa, fes, settings, log });
        if (b.onPanic) {
            b.onPanic((on) => {
                log.info('stop all: ' + (on ? 'on, nothing is sent' : 'off'));
                // the car given back first (the driving mode before Keep the engine running), then nothing more
                const done = () => { stop.on = !!on; msa._changed(); };
                if (on) keep.release().catch((e) => log.warn('stop all: ' + e)).then(done);
                else done();
            });
        }
        settings.onChange((key) => { if (key === 'keepOn' || key === 'armed') keep.now(); });

        const subs = [];
        const hold = (p) => Promise.resolve(p).then((s) => { if (s) subs.push(s); }).catch((e) => log.warn(String(e)));
        hold(signals.watch('de.bmw.infotainment.vehicle.Vehicle2', '1', {
            statusCarSpeed2: (v) => {
                const raw = v && v.speedVehicleCentreOfGravity;
                live.speed = typeof raw === 'number' && raw !== 65535 ? raw * 0.015625 : undefined;
            },
        }, log));
        hold(signals.watch('de.bmw.infotainment.vehicle.CDS', '1', {
            statusEngineStatus: (v) => {
                const e = ENGINE[v && v.statusEngineRunDrive];
                if (e !== live.engine) { live.engine = e; msa._changed(); }
            },
        }, log));
        hold(watchCondition(signals, log, (n) => { live.cond = n; auto.state(n); keep.state(n); }));

        // first read once the link is up (read only), so the screen has a status when it opens
        let identified = false;
        const first = () => {
            if (identified || !link.available) return;
            identified = true;
            setTimeout(() => { msa.identify().catch((e) => log.warn('msa identify: ' + e)); }, 3000);
        };
        link.on('available', first);
        first();

        return {
            msa, auto, fes, live, link, keep, stop,
            cleanup() { fes.stop(); subs.forEach((s) => { try { s.shutdown(); } catch (e) { /* gone */ } }); },
        };
    },

    async start(ctx) {
        const { ui, log } = ctx;
        const bg = ctx.background;
        const W = P.W, H = P.H;
        if (!bg) {
            ctx.loop('MAIN', 2, async () => {
                const t = ctx.theme(), cv = ctx.canvas(W, H).clear(t.bg);
                P.status(cv, t, 24, P.TOP, W - 48, 200, { title: 'Auto start/stop', state: 'Safe mode: not started', color: 'warn' });
                G.frame(cv, t, ['Start/Stop Off'], 0);
                await ui.image('MAIN_GFX', cv);
            });
            return;
        }
        const { msa, auto, fes, live, keep, stop } = bg;
        let busyMode = false;
        let modeNote = '';

        const off = () => msa.press('off').catch((e) => log.warn('off: ' + e));
        const normal = () => {
            auto.userNormal();
            return keep.release()
                .then(() => msa.press('normal'))
                .catch((e) => log.warn('normal: ' + e));
        };
        const read = () => msa.identify().catch((e) => log.warn('read: ' + e));
        const askMode = (mode) => {
            if (busyMode) return null;
            if (!msa.armed()) { modeNote = 'Not armed: switch on "Send commands" in Settings first'; return null; }
            if (!fes.phev()) { modeNote = 'Driving mode not known as a plug-in hybrid mode yet'; return null; }
            busyMode = true;
            return fes.set(mode)
                .then(() => { modeNote = 'Asked the car for ' + modeName(mode); })
                .catch((e) => { modeNote = 'Driving mode refused: ' + (e && e.message || e); })
                .then(() => { busyMode = false; });
        };
        msa.onChange(() => { modeNote = ''; });

        ui.onClick('BTN_OFF', off);
        ui.onClick('BTN_NORMAL', normal);
        ui.onClick('BTN_READ', read);
        // drawn on the page where the kit runs the screen: out of the bar there
        ['BTN_OFF', 'BTN_NORMAL', 'BTN_READ'].forEach((id) => ctx.hideButton(id));

        const render = async () => {
            const t = ctx.theme(), cv = ctx.canvas(W, H).clear(t.bg);
            const s = msa.state();
            const w = words(s, msa, keep, fes, live, modeNote);
            const x = 24, cw = W - 48;
            P.status(cv, t, x, P.TOP, cw, 176, {
                title: 'Auto start/stop', state: w.state, color: w.color, sub: w.sub,
                badge: w.armed ? { text: 'Armed', color: 'ok' } : { text: 'Not armed', color: 'warn' },
            });
            P.tiles(cv, t, x, P.TOP + 192, cw, 96, w.tiles);
            const by = P.TOP + 306;
            P.actions(cv, t, x, by, cw, 64, [
                { label: w.offLabel, run: off, key: 'off', primary: true, busy: s.busy },
                { label: 'Back to normal', run: normal, key: 'normal', busy: s.busy },
                { label: 'Read status', run: read, key: 'read', busy: s.busy },
            ]);
            P.actions(cv, t, x, by + 74, cw, 56, [
                { label: 'Battery Control mode', run: () => askMode('PHEV_BATTERYCONTROL'), key: 'bc', busy: busyMode },
                { label: 'Hybrid mode (default)', run: () => askMode('PHEV_HYBRID_STANDARD'), key: 'hybrid', busy: busyMode },
            ]);
            P.note(cv, t, x + 4, 506, cw, stop.on ? 'Stop all is on: nothing is sent' : w.armed ? w.last : 'Not armed: buttons send nothing. Switch on "Send commands" in Settings.' + (w.last ? '  |  ' + w.last : ''));
            G.frame(cv, t, ['Start/Stop Off'], 0);
            await ui.image('MAIN_GFX', cv);
        };
        ctx.loop('MAIN', 4, render);
        ctx.stop = () => { bg.cleanup(); };
    },
});

