'use strict';
/**
 * main.js - Display Brightness: keeps the head-unit screen from dimming too far by day behind tinted windows.
 * Day boost (boost.js): BMW's 2E 4010 raises the dark end of the screen's dimming curve, in RAM only (back at every
 * head-unit restart); off by default, Auto follows the car's day / night signal. The probe rows (probe.js, 0x22 reads
 * only) show the cluster's light sensor value the screen is told (22 4024), the screen's own lux sensor (22 400A),
 * the curve in RAM (22 4010) and the car's day / night signal, live every 2 s while shown.
 *
 * Screen (0.3.0): drawn with the shared kit (kit/): Day boost status and its controls on the page, the readings as
 * tiles, a Raw answers page; the settings are the kit's drawn settings.
 *
 * Cluster page (0.4.0, cluster.js, 0x22 reads only): the hunt for a live cluster brightness control: the cluster's
 * coding blocks, a scan of its identifiers, then a watch that marks the ones that change (cover its light sensor).
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no dependencies.
 */
const mgu = require('./kit/mgu');
const G = require('./kit/gauges');
const P = require('./kit/ours/page');
const { TextPage } = require('./kit/ours/textpage');
const { Diag } = require('./lib/upstream/diag');
const fs = require('fs');
const path = require('path');
const { Probe } = require('./probe');
const { Boost } = require('./boost');
const { Cluster } = require('./cluster');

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
    // the car's own curve as first seen unboosted: kept for good (the fallback if a boosted curve is ever found alone)
    const stockFile = path.join(dir || '/tmp', 'stock-curve.json');
    return {
        load() { try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); return j && j.boot === bootId() ? j : null; } catch (e) { return null; } },
        loadStock() { try { const j = JSON.parse(fs.readFileSync(stockFile, 'utf8')); return Array.isArray(j) ? j : null; } catch (e) { return null; } },
        saveStock(b) { try { fs.writeFileSync(stockFile, JSON.stringify(b)); } catch (e) { log.warn('boost stock: ' + e); } },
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

/**
 * The light status object -> true (headlights on), false (off), null (no headlight field known). Low beam / main beam
 * count, whatever the car calls them; daytime running lights and the flasher don't.
 */
const HEAD = /low|abblend|dipped|fahrlicht|headl|beam|fern|positi|stand|park/i, NOT_HEAD = /day|tag|drl|flash|lichthupe|indicat|blink|fog|nebel|brake|brems|revers|rueck/i;
function headlightsOn(v) {
    if (!v || typeof v !== 'object') return null;
    const keys = Object.keys(v).filter((k) => HEAD.test(k) && !NOT_HEAD.test(k));
    if (!keys.length) return null;
    return keys.some((k) => {
        const x = v[k];
        return x === true || x === 1 || (typeof x === 'string' && /^(ON|EIN|AN|AKTIV|ACTIVE|TRUE)/i.test(x));
    });
}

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

const LEVELS = ['20', '30', '40', '50', '60', '70', '80', '100'];
const MODES = [['off', 'Off'], ['auto', 'Auto (by day)'], ['always', 'Always']];
const MODE = { off: 'Off: the car\'s own curve', auto: 'Auto: by day, from the car\'s day / night', always: 'Always' };
const word = (x) => (x >> 8 ? hex(x >> 8) : '00') + hex(x & 255);

mgu.run({
    async start(ctx) {
        const { ui, log, signals } = ctx;
        // Stop all (the kit's red row in Settings, any kit app): Day boost off while it is on (the car's own curve back)
        const stop = { on: false };
        const settings = {
            get: (k) => (k === 'mode' && stop.on ? 'off' : ctx.settings.get(k)),
            set: (k, v, by) => ctx.settings.set(k, v, by),
            onChange: (fn) => ctx.settings.onChange(fn),
        };
        const raw = new Diag(signals, log);
        await raw.init();
        raw.quiet = true;
        const link = serial(raw);
        const probe = new Probe({ link, log });
        const cluster = new Cluster({ link, log });
        const boost = new Boost({ link, settings, log, store: fileStore(ctx.dataDir, log) });
        if (ctx.onPanic) ctx.onPanic((on) => { stop.on = !!on; log.info('stop all: ' + (on ? 'on' : 'off')); boost.apply(); });
        let dayNight = '?', lights = '?', lightKeys = '?';
        const subs = [];
        const watch = (iface, handlers, what) => Promise.resolve(signals.watch(iface, '1', handlers, log))
            .then((s) => { subs.push(s); }).catch((e) => log.warn(what + ': ' + e));
        watch('de.bmw.infotainment.vehicle.Vehicle', {
            statusDayNightChangeOver: (v) => {
                const x = v && typeof v === 'object' ? v.dayNightChangeOver : v;
                dayNight = DAY_NIGHT[x] || String(x);
                if (dayNight !== 'no change') boost.dayNight(dayNight);
            },
        }, 'day / night');
        watch('de.bmw.infotainment.vehicle.Vehicle2', {
            statusLightStatus: (v) => {
                lights = lightsOn(v);
                lightKeys = v && typeof v === 'object' ? Object.keys(v).map((k) => k + '=' + JSON.stringify(v[k])).join(', ') : String(v);
                boost.headlights(headlightsOn(v));
            },
        }, 'light status');
        ctx.settings.onChange(() => boost.apply());

        let live = false, page = 0;
        const W = P.W, H = P.H;
        const read = () => probe.read().catch((e) => log.warn('read: ' + e));
        const find = () => probe.find().catch((e) => log.warn('find: ' + e));
        const setMode = (m) => ctx.settings.set('mode', m, 'user');
        const stepLevel = (d) => {
            const i = LEVELS.indexOf(String(boost.level()));
            const n = LEVELS[Math.max(0, Math.min(LEVELS.length - 1, (i < 0 ? 3 : i) + d))];
            if (n !== String(ctx.settings.get('dayLevel'))) ctx.settings.set('dayLevel', n, 'user');
        };
        const PAGES = 3;
        const flip = (p) => { page = typeof p === 'number' ? p : (page + 1) % PAGES; };
        ui.onClick('BTN_READ', read);
        ui.onClick('BTN_FIND', find);
        ui.onClick('BTN_PAGE', () => flip());
        ui.onClick('BTN_PREV', () => flip((page + PAGES - 1) % PAGES));
        ctx.onTab((i) => flip(i));
        ['BTN_READ', 'BTN_FIND'].forEach((id) => ctx.hideButton(id));

        /** Every reading as text (the Raw answers page, and a photo of it says everything). */
        const tp = new TextPage();
        const values = () => {
            const s = probe.state(), i = s.inputs, n = s.sensor, d = s.dim, b = boost.state();
            return [
                '# Day boost',
                MODE[b.mode] + ', day level ' + b.level + ' %. ' + (b.on ? 'ON now.' : 'Car\'s own curve now.') + ' ' + b.last,
                '# Readings',
                'Screen via 0x' + hex(s.addr) + '. Head unit SGBD ' + (s.sgbd || '?') + ', cluster SGBD ' + (s.kombiSgbd || '?'),
                'Cluster light sensor (what the screen is told): ' + (i ? pc(i.clusterSensorPct) + ', damping ' + (i.damping === null ? '?' : i.damping) : '?'),
                'Screen\'s own light sensor: ' + (n ? n.lux + ' lux, backlight ' + (n.tempC === null ? '?' : n.tempC + ' °C') : '?'),
                'Dimmer wheel / brightness offset: ' + (i ? pc(i.wheelPct) + ' / ' + pc(i.offsetPct) + ', display ' + i.activation : '?'),
                'Car\'s day / night signal: ' + dayNight + '. Lights on: ' + lights + '. Headlights for Auto: '
                    + (b.lights === true ? 'on (car\'s own curve)' : b.lights === false ? 'off' : 'not known'),
                'Light status as the car sends it: ' + lightKeys,
                'Dimming curve in RAM (X1 X2 X3 / Y1 Y2 Y3): ' + (d ? [d.x1, d.x2, d.x3].map(word).join(' ') + ' / ' + [d.y1, d.y2, d.y3].map(word).join(' ')
                    + ', offset range ' + d.minOffsetBrig + '-' + d.maxOffsetBrig : '?'),
                '# Raw answers (newest first)',
            ].concat(s.lines.length ? s.lines : ['Nothing read yet']);
        };

        const drawMain = (cv, t) => {
            const s = probe.state(), i = s.inputs, n = s.sensor, d = s.dim, b = boost.state();
            const x = 24;
            P.status(cv, t, x, P.TOP, 900, 176, {
                title: 'Head-unit screen',
                state: stop.on ? 'Stop all is on: car\'s own curve' : b.on ? 'Boosted: at least ' + b.level + ' % by day' : 'Car\'s own curve',
                color: stop.on ? 'warn' : b.on ? 'ok' : null,
                sub: b.last,
                badge: { text: b.mode === 'off' ? 'Boost off' : b.mode === 'auto' ? 'Auto' : 'Always', color: b.mode === 'off' ? 'dim' : 'ok' },
            });
            // Day boost: mode and level on the page (they are the settings mode / dayLevel)
            const cp = G.panel(cv, t, 940, P.TOP, 636, 176, 'Day boost');
            G.segment(cv, t, cp.x + 18, cp.y + 58, cp.w - 36, 50, MODES.map((m) => ({ label: m[1], key: 'mode-' + m[0], on: b.mode === m[0], run: () => setMode(m[0]) })));
            const ly = cp.y + 120;
            G.button(cv, t, cp.x + 18, ly, 64, 44, '-', () => stepLevel(-1), { key: 'lvl-', busy: b.level <= 20 });
            cv.text('Day level ' + b.level + ' %', cp.x + cp.w / 2, ly + 32, 28, t.text, { align: 'center', font: 'bold' });
            G.button(cv, t, cp.x + cp.w - 82, ly, 64, 44, '+', () => stepLevel(1), { key: 'lvl+', busy: b.level >= 100 });
            P.tiles(cv, t, x, P.TOP + 192, W - 48, 96, [
                { label: 'Cluster light sensor', value: i ? pc(i.clusterSensorPct) : null },
                { label: 'Screen light sensor', value: n ? n.lux + ' lux' : null },
                { label: 'Dimmer wheel / offset', value: i ? pc(i.wheelPct) + ' / ' + pc(i.offsetPct) : null },
                { label: 'Day / night · lights', value: (dayNight === '?' ? '?' : dayNight) + ' · ' + (b.lights === true ? 'on' : b.lights === false ? 'off' : '?') },
            ]);
            P.tiles(cv, t, x, P.TOP + 300, W - 48, 96, [
                { label: 'Dimming curve (RAM) X / Y', value: d ? [d.x1, d.x2, d.x3].map(word).join(' ') + ' / ' + [d.y1, d.y2, d.y3].map(word).join(' ') : null },
                { label: 'Screen unit' + (live ? ' (live, every 2 s)' : ''), value: s.busy && !live ? 'Reading…' : '0x' + hex(s.addr) + ' · SGBD ' + (s.sgbd || '?') },
            ]);
            P.actions(cv, t, x, P.TOP + 412, W - 48, 52, [
                { label: b.mode === 'off' ? 'Car\'s own (on)' : 'Car\'s own now', run: () => setMode('off'), key: 'own', primary: b.mode !== 'off', busy: b.mode === 'off' },
                { label: 'Read again', run: read, key: 'read', busy: s.busy },
                { label: 'Find the screen', run: find, key: 'find', busy: s.busy },
                { label: 'Cluster', run: () => flip(1), key: 'clu' },
                { label: 'Raw answers', run: () => flip(2), key: 'raw' },
            ]);
        };
        const ctp = new TextPage();
        const scanRun = () => { cluster.watch(false); cluster.read().then(() => cluster.scan()).catch((e) => log.warn('scan: ' + e)); };
        const drawCluster = (cv, t) => {
            const c = cluster.state(), sc = c.scan, changed = c.hits.filter((h) => h.changed).length;
            P.status(cv, t, 24, P.TOP, W - 48, 120, {
                title: 'Cluster: look for a live brightness control (reads only)',
                state: sc.running ? 'Scanning ' + sc.done + ' / ' + sc.total + ' · ' + c.hits.length + ' answered'
                    : c.watching ? 'Watching ' + c.hits.length + ' · ' + changed + ' changed' : sc.finished ? 'Scan done · ' + c.hits.length + ' answered' : 'Not scanned yet',
                color: changed ? 'ok' : null,
                sub: 'Parked, ignition on. Scan, then Watch, then cover the cluster\'s light sensor for 10 s.',
                badge: { text: 'SGBD ' + (c.sgbd || '?'), color: 'dim' },
            });
            ctp.set('Cluster', cluster.lines());
            const r = ctp.draw(cv, t, 36, P.TOP + 130, W - 72, 270);
            P.actions(cv, t, 24, P.TOP + 412, W - 48, 52, [
                sc.running ? { label: 'Stop scan', run: () => cluster.stop(), key: 'cstop' } : { label: 'Scan', run: scanRun, key: 'cscan', primary: !sc.finished },
                { label: c.watching ? 'Stop watching' : 'Watch for changes', run: () => cluster.watch(!c.watching), key: 'cwatch', busy: sc.running || !c.hits.length, primary: sc.finished && !c.watching },
                { label: 'Page ' + (r.page + 1) + ' / ' + r.pages, run: () => ctp.next(1), key: 'cpg', busy: r.pages < 2 },
                { label: 'Back', run: () => flip(0), key: 'cback' },
            ]);
        };
        const drawRaw = (cv, t) => {
            tp.set('Raw answers', values());
            const r = tp.draw(cv, t, 36, P.TOP + 6, W - 72, 400);
            P.actions(cv, t, 24, P.TOP + 412, W - 48, 52, [
                { label: 'Previous page', run: () => tp.next(-1), key: 'prev', busy: r.pages < 2 },
                { label: 'Page ' + (r.page + 1) + ' / ' + r.pages, run: () => tp.next(1), key: 'pg' },
                { label: 'Next page', run: () => tp.next(1), key: 'next', busy: r.pages < 2 },
                { label: 'Read again', run: read, key: 'read2' },
            ]);
        };
        ctx.loop('MAIN', 4, async () => {
            const t = ctx.theme(), cv = ctx.canvas(W, H).clear(t.bg);
            if (page === 0) drawMain(cv, t); else if (page === 1) drawCluster(cv, t); else drawRaw(cv, t);
            G.frame(cv, t, ['Brightness', 'Cluster', 'Raw answers'], page);
            await ui.image('MAIN_GFX', cv);
        });

        // every 10 s: the curve in RAM read back; written again if it isn't what is wanted (a failed write-back);
        // nothing is sent while there is no boost to look after
        const guard = setInterval(() => { if (link.available) boost.check(); }, 10000);
        if (guard.unref) guard.unref();
        const tick = setInterval(() => {
            if (!ui.isVisible('MAIN') || !probe.state().liveAt) { live = false; return; }
            live = true;
            probe.live().catch((e) => log.warn('live: ' + e));
        }, 2000);
        if (tick.unref) tick.unref();
        let captured = false;
        const first = () => {
            if (!link.available) return;
            probe.read().catch((e) => log.warn('read: ' + e));
            if (!captured) { captured = true; boost.capture().then((ok) => { if (ok) boost.apply(); else captured = false; }).catch((e) => log.warn('capture: ' + e)); }
        };
        raw.on('available', (a) => { if (a) first(); });
        setTimeout(first, 1500);
        ctx.stop = () => { clearInterval(tick); clearInterval(guard); cluster.stop(); cluster.watch(false); boost.giveBack(); subs.forEach((s) => { try { s.shutdown(); } catch (e) { /* gone */ } }); };
    },
});
