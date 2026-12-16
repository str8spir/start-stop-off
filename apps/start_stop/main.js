'use strict';
/**
 * main.js - Start/Stop Off: switch the engine's auto start/stop (MSA) off with one press, and back to normal.
 *
 * Background (starts with the head unit): the diagnostic link, the car's state, speed, engine and driving mode,
 * and "Off at every start". Screen: the status, Off / Back to normal / Read status, the Battery Control and
 * Hybrid buttons, and the settings. The engine unit's job and its limits: msa.js. Driving mode: fes.js.
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no dependencies.
 */
const mgu = require('./lib/runtime');
const { Diag } = require('./lib/upstream/diag');
const { watchCondition } = require('./lib/upstream/condition');
const { Msa, AutoOff } = require('./msa');
const { DrivingMode, modeName } = require('./fes');
const { KeepOn } = require('./keep');

const ENGINE = { MOTOR_AUS: 'off', MOTOR_STARTET: 'starting', MOTOR_LAEUFT: 'running', 0: 'off', 1: 'starting', 2: 'running' };

mgu.run({
    async background(b) {
        const { log, settings, signals } = b;
        const live = { speed: undefined, engine: undefined, cond: undefined };
        const link = new Diag(signals, log);
        await link.init();
        const msa = new Msa({ link, log, settings, speed: () => live.speed });
        const auto = new AutoOff(msa, settings, log);
        const fes = new DrivingMode(signals, log).start();
        const keep = new KeepOn({ msa, fes, settings, log });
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
            msa, auto, fes, live, link, keep,
            cleanup() { fes.stop(); subs.forEach((s) => { try { s.shutdown(); } catch (e) { /* gone */ } }); },
        };
    },

    async start(ctx) {
        const { ui, log, settings } = ctx;
        const bg = ctx.background;
        if (!bg) { await ui.cells('STATUS', 0, { Text1stRow: 'Auto start/stop', Text2ndRow: 'Safe mode: not started' }); return; }
        const { msa, auto, fes, live, keep } = bg;
        let busyMode = false;
        let modeNote = '';

        const statusText = (s) => {
            if (s.busy) return 'Sending...';
            if (s.supported === false) return 'Not available: the engine unit refused 22 5F8E (' + (msa.readError || '?') + ')';
            if (s.off === true) return 'OFF until the ignition is switched off';
            if (s.off === false) return 'Normal (the car decides)';
            return 'Unknown (press Read status)';
        };
        const render = () => {
            const s = msa.state();
            const kt = keep.on() ? ' | keeping the engine on: ' + modeName(keep.target()) + (keep.active ? '' : ' (from the next start or a setting change)') : '';
            const info = 'DME ' + (s.sgbd || '?') + ' | engine ' + (live.engine || '?') + ' | mode ' + modeName(fes.mode)
                + ' | ' + (live.speed === undefined ? '? km/h' : Math.round(live.speed) + ' km/h') + kt;
            return Promise.all([
                ui.cells('STATUS', 0, { Text1stRow: 'Auto start/stop', Text2ndRow: statusText(s) }),
                ui.cells('INFO', 0, { Text1stRow: s.armed ? 'Armed: buttons send commands' : 'Not armed: buttons send nothing', Text2ndRow: info }),
                ui.cells('LAST', 0, { Text1stRow: 'Last result', Text2ndRow: modeNote || s.last }),
                ui.text('BTN_OFF', s.pending === 'off' ? 'Press again to switch start/stop off' : 'Switch auto start/stop off'),
            ]).catch((e) => log.warn('render: ' + e));
        };

        msa.onChange(() => { modeNote = ''; render(); });
        fes.onChange(() => render());
        settings.onChange(() => render());

        ui.onClick('BTN_OFF', () => msa.press('off').catch((e) => log.warn('off: ' + e)));
        ui.onClick('BTN_NORMAL', () => {
            auto.userNormal();
            return keep.release()
                .then(() => msa.press('normal'))
                .catch((e) => log.warn('normal: ' + e));
        });
        ui.onClick('BTN_READ', () => msa.identify().catch((e) => log.warn('read: ' + e)));
        const askMode = (mode) => {
            if (busyMode) return null;
            if (!msa.armed()) { modeNote = 'Not armed: switch on "Send commands" in Settings first'; return render(); }
            if (!fes.phev()) { modeNote = 'Driving mode not known as a plug-in hybrid mode yet'; return render(); }
            busyMode = true;
            return fes.set(mode)
                .then(() => { modeNote = 'Asked the car for ' + modeName(mode); })
                .catch((e) => { modeNote = 'Driving mode refused: ' + (e && e.message || e); })
                .then(() => { busyMode = false; return render(); });
        };
        ui.onClick('BTN_BC', () => askMode('PHEV_BATTERYCONTROL'));
        ui.onClick('BTN_HYBRID', () => askMode('PHEV_HYBRID_STANDARD'));

        const tick = setInterval(() => { if (ui.isVisible('MAIN')) render(); }, 2000);
        if (tick.unref) tick.unref();
        ui.onVisible((name, shown) => { if (name === 'MAIN' && shown) render(); });
        await render();
        ctx.stop = () => { clearInterval(tick); bg.cleanup(); };
    },
});
