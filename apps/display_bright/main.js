'use strict';
/**
 * main.js - Display Brightness: keeps the head-unit screen from dimming too far by day behind tinted windows.
 * Day boost (boost.js): BMW's 2E 4010 raises the dark end of the screen's dimming curve, in RAM only (back at every
 * head-unit restart); off by default, Auto follows the car's day / night signal. The probe rows (probe.js, 0x22 reads
 * only) show the cluster's light sensor value the screen is told (22 4024), the screen's own lux sensor (22 400A),
 * the curve in RAM (22 4010) and the car's day / night signal, live every 2 s while shown.
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no dependencies.
 */
const mgu = require('./lib/runtime');
const { Diag } = require('./lib/upstream/diag');
const fs = require('fs');
const path = require('path');
const { Probe } = require('./probe');
const { Boost } = require('./boost');

/** One request at a time on the shared link (the probe's live reads and the boost's writes). */
function serial(link) {
    let chain = Promise.resolve();
    const q = (fn) => { const r = chain.then(fn, fn); chain = r.catch(() => {}); return r; };
    return {
        get available() { return link.available; },
        physical: (...a) => q(() => link.physical(...a)),
        functional: (...a) => q(() => link.functional(...a)),
    };
}

/** The car's own block and our last write, kept across app restarts (not head-unit restarts: RAM is reset then). */
function fileStore(dir, log) {
    const f = path.join(dir || '/tmp', 'boost.json');
    return {
        load() { try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); return j && j.boot === bootId() ? j : null; } catch (e) { return null; } },
        save(v) {
            try { if (v) fs.writeFileSync(f, JSON.stringify(Object.assign({ boot: bootId() }, v))); else if (fs.existsSync(f)) fs.unlinkSync(f); }
            catch (e) { log.warn('boost store: ' + e); }
        },
    };
}
/** This head-unit boot (a restart resets the screen's RAM, so an older save means nothing). */
function bootId() {
    try { return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch (e) { return 'unknown'; }
}

const hex = (n) => (n >>> 0).toString(16).toUpperCase().padStart(2, '0');
const pc = (x) => (typeof x === 'number' ? x + ' %' : '?');
const DAY_NIGHT = { KEINE_AENDERUNG: 'no change', TAG: 'day', NACHT: 'night', SIGNAL_UNGUELTIG: 'invalid', 0: 'no change', 1: 'day', 2: 'night', 3: 'invalid' };

/** The light status object -> the fields that are on, short (whatever the car names them). */
function lightsOn(v) {
    if (!v || typeof v !== 'object') return v === undefined ? '?' : String(v);
    const on = Object.keys(v).filter((k) => {
        const x = v[k];
        if (x === true || x === 1) return true;
        return typeof x === 'string' && /^(ON|EIN|AN|AKTIV|ACTIVE|TRUE)/i.test(x);
    });
    return on.length ? on.map((k) => k.replace(/^status/, '')).join(', ') : 'all off';
}

mgu.run({
    async start(ctx) {
        const { ui, log, signals, settings } = ctx;
        const raw = new Diag(signals, log);
        await raw.init();
        raw.quiet = true;
        const link = serial(raw);
        const probe = new Probe({ link, log });
        const boost = new Boost({ link, settings, log, store: fileStore(ctx.dataDir, log) });
        const MODE = { off: 'Off (the car\'s own)', auto: 'Auto (by day, from the car\'s day / night)', always: 'Always' };
        let dayNight = '?', lights = '?';
        const subs = [];
        const watch = (iface, handlers, what) => Promise.resolve(signals.watch(iface, '1', handlers, log))
            .then((s) => { subs.push(s); }).catch((e) => log.warn(what + ': ' + e));
        watch('de.bmw.infotainment.vehicle.Vehicle', {
            statusDayNightChangeOver: (v) => {
                const x = v && typeof v === 'object' ? v.dayNightChangeOver : v;
                dayNight = DAY_NIGHT[x] || String(x);
                if (dayNight !== 'no change') boost.dayNight(dayNight);
                render();
            },
        }, 'day / night');
        watch('de.bmw.infotainment.vehicle.Vehicle2', {
            statusLightStatus: (v) => { lights = lightsOn(v); render(); },
        }, 'light status');

        let live = false;
        const render = () => {
            const s = probe.state();
            const i = s.inputs, n = s.sensor, d = s.dim;
            const b = boost.state();
            return Promise.all([
                ui.cells('BOOST', 0, { Text1stRow: 'Day boost: ' + MODE[b.mode] + ', day level ' + b.level + ' %',
                    Text2ndRow: (b.on ? 'ON now' : 'Car\'s own curve now') + ' | ' + b.last }),
                ui.cells('UNIT', 0, { Text1stRow: 'Screen via 0x' + hex(s.addr) + (live ? ' (live, every 2 s)' : ''),
                    Text2ndRow: s.busy && !live ? 'Reading...' : ('Head unit SGBD ' + (s.sgbd || '?') + ' | cluster SGBD ' + (s.kombiSgbd || '?')) }),
                ui.cells('CLUSTER', 0, { Text1stRow: 'Cluster light sensor (what the screen is told)',
                    Text2ndRow: i ? pc(i.clusterSensorPct) + ' | damping ' + (i.damping === null ? '?' : i.damping) : '?' }),
                ui.cells('SCREEN', 0, { Text1stRow: 'Screen\'s own light sensor',
                    Text2ndRow: n ? n.lux + ' lux | backlight ' + (n.tempC === null ? '?' : n.tempC + ' °C') : '?' }),
                ui.cells('USER', 0, { Text1stRow: 'Dimmer wheel / brightness offset from the head unit',
                    Text2ndRow: i ? pc(i.wheelPct) + ' / ' + pc(i.offsetPct) + ' | display ' + i.activation : '?' }),
                ui.cells('DAYNIGHT', 0, { Text1stRow: 'Car\'s day / night signal', Text2ndRow: dayNight + ' | lights on: ' + lights }),
                ui.cells('CURVE', 0, { Text1stRow: 'Screen dimming curve in RAM (X1 X2 X3 / Y1 Y2 Y3)',
                    Text2ndRow: d ? [d.x1, d.x2, d.x3].map((x) => hex(x >> 8) + hex(x & 255)).join(' ') + ' / ' + [d.y1, d.y2, d.y3].map((x) => hex(x >> 8) + hex(x & 255)).join(' ')
                        + ' | offset range ' + d.minOffsetBrig + '-' + d.maxOffsetBrig : '?' }),
                ui.cells('LOG', 0, { Text1stRow: 'Raw answers (newest first)', Text2ndRow: s.lines.join(' | ') || 'Nothing read yet' }),
            ]).catch((e) => log.warn('render: ' + e));
        };
        probe.onChange(() => render());
        boost.onChange(() => render());
        settings.onChange(() => { boost.apply(); render(); });
        const tick = setInterval(() => {
            if (!ui.isVisible('MAIN') || !probe.state().liveAt) { live = false; return; }
            live = true;
            probe.live().catch((e) => log.warn('live: ' + e));
        }, 2000);
        if (tick.unref) tick.unref();
        ui.onClick('BTN_READ', () => probe.read().catch((e) => log.warn('read: ' + e)));
        ui.onClick('BTN_FIND', () => probe.find().catch((e) => log.warn('find: ' + e)));
        await render();
        let captured = false;
        const first = () => {
            if (!link.available) return;
            probe.read().catch((e) => log.warn('read: ' + e));
            if (!captured) { captured = true; boost.capture().then((ok) => { if (ok) boost.apply(); else captured = false; }).catch((e) => log.warn('capture: ' + e)); }
        };
        raw.on('available', (a) => { if (a) first(); });
        setTimeout(first, 1500);
        ctx.stop = () => { clearInterval(tick); boost.giveBack(); subs.forEach((s) => { try { s.shutdown(); } catch (e) { /* gone */ } }); };
    },
});

