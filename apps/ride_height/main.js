'use strict';
/**
 * main.js - Ride Height (probe): a look at the air suspension unit (VDP): its variant, the four corner heights
 * (live, every 2 s while shown) and the level worked out from them (probe.js, reads only). Low / Normal / High
 * send BMW's 2E DC11 (height.js) only when "Send commands" is on, stationary, with a second press.
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no dependencies.
 */
const mgu = require('./lib/runtime');
const { Diag } = require('./lib/upstream/diag');
const { Probe } = require('./probe');
const { Height, levelFromHeights } = require('./height');
const catalog = require('./catalog');
const { Recorder } = require('./recorder');

const hex = (n) => (n >>> 0).toString(16).toUpperCase().padStart(2, '0');
const mm = (x) => (typeof x === 'number' ? x.toFixed(1) + ' mm' : '?');

mgu.run({
    async start(ctx) {
        const { ui, log, signals, settings } = ctx;
        const link = new Diag(signals, log);
        await link.init();
        const probe = new Probe({ link, log });
        let speed;
        const height = new Height({ link, probe, settings, log, speed: () => speed });
        let speedSub = null;
        Promise.resolve(signals.watch('de.bmw.infotainment.vehicle.Vehicle2', '1', {
            statusCarSpeed2: (v) => {
                const raw = v && v.speedVehicleCentreOfGravity;
                speed = typeof raw === 'number' && raw !== 65535 ? raw * 0.015625 : undefined;
                height.speedNow(speed);
            },
        }, log)).then((s) => { speedSub = s; }).catch((e) => log.warn('speed: ' + e));

        const render = () => {
            const s = probe.state();
            const h = s.heights;
            const lv = levelFromHeights(h);
            const hs = height.state();
            const sens = s.sensors ? ' | sensors ' + s.sensors.join(' / ') : '';
            return Promise.all([
                ui.cells('UNIT', 0, { Text1stRow: 'Unit 0x' + hex(s.addr), Text2ndRow: s.busy ? 'Reading...' : ('SGBD index ' + (s.sgbd || '?')) }),
                ui.cells('LEVEL', 0, { Text1stRow: 'Level (from the heights; + = lower)', Text2ndRow: lv ? lv.name + ', average ' + lv.avg + ' mm' : '?' }),
                ui.cells('LAST', 0, { Text1stRow: hs.armed ? 'Armed: Low / Normal / High send commands' : 'Not armed: buttons send nothing', Text2ndRow: hs.last + (hs.held ? ' | holding ' + hs.held + ' (Normal is sent once the car moves)' : '') }),
                ui.text('BTN_LOW', hs.pending === 'low' ? 'Press again: Low' : 'Low (2E DC11 0002)'),
                ui.text('BTN_NORMAL', hs.pending === 'normal' ? 'Press again: Normal' : 'Normal (2E DC11 0008)'),
                ui.text('BTN_HIGH', hs.pending === 'high' ? 'Press again: High' : 'High (2E DC11 0010)'),
                ui.cells('FRONT', 0, { Text1stRow: 'Front left / right' + (live ? ' (live, every 2 s)' : ''), Text2ndRow: h ? mm(h[0]) + ' / ' + mm(h[1]) : '?' }),
                ui.cells('REAR', 0, { Text1stRow: 'Rear left / right', Text2ndRow: (h ? mm(h[2]) + ' / ' + mm(h[3]) : '?') + sens }),
                ui.cells('LOG', 0, { Text1stRow: 'Raw answers (newest first)', Text2ndRow: s.lines.join(' | ') || 'Nothing read yet' }),
            ]).catch((e) => log.warn('render: ' + e));
        };
        let live = false;
        probe.onChange(() => render());
        height.onChange(() => render());
        settings.onChange(() => render());
        let found = null, page = 0;
        // strong matches, one per row, with their full interface name
        const showStrong = () => {
            const list = (found && found.strongFull) || [];
            return Promise.all([0, 1, 2, 3, 4, 5].map((i) => {
                const x = list[i];
                return ui.cells('STRONG_' + (i + 1), 0, x ? { Text1stRow: x.member + ' (' + x.kind + ')', Text2ndRow: x.iface + (x.instances.length ? ' | instance ' + x.instances.join(', ') : '') }
                    : { Text1stRow: 'Strong match ' + (i + 1), Text2ndRow: found ? '-' : 'press Search first' });
            })).catch((e) => log.warn('strong: ' + e));
        };
        // recorder (read-only)
        const rec = new Recorder({ signals, log, instances: (i) => catalog.instances(i) });
        let recPage = 0;
        const showRec = () => {
            const n = rec.entries.length;
            const pages = Math.max(1, Math.ceil(n / 3));
            if (recPage >= pages) recPage = pages - 1;
            // first value: its keys and values; later ones: only what changed
            const part = rec.entries.slice(recPage * 3, recPage * 3 + 3).map((e) => '+' + e.s + 's '
                + (e.changes ? (e.changes.join(', ') || 'same') : 'start ' + Object.keys(e.f).map((k) => k.replace(/^qualifierFunctionLevelControl/, 'qFLC.') + '=' + e.f[k]).join(' '))).join(' || ');
            return ui.cells('REC', 0, { Text1stRow: rec.note + ' | ' + n + ' values, page ' + (recPage + 1) + '/' + pages, Text2ndRow: part || 'nothing yet' })
                .catch((e) => log.warn('rec: ' + e));
        };
        rec.onChange(() => { recPage = Math.max(0, Math.ceil(rec.entries.length / 3) - 1); showRec(); });
        ui.onClick('BTN_REC', () => rec.start().catch((e) => log.warn('rec start: ' + e)));
        ui.onClick('BTN_STOP', () => rec.stop().catch((e) => log.warn('rec stop: ' + e)));
        ui.onClick('BTN_SHOWREC', () => { const pages = Math.max(1, Math.ceil(rec.entries.length / 3)); recPage = (recPage + 1) % pages; return showRec(); });
        showRec(); showStrong();
        // read-only: the whole definition of de.bmw.chassis.LevelControl (every member, then the data types they
        // use, with their values), cut into short pages; one page per press
        let lcPages = null, lcAt = -1, lcHead = '';
        const LC_CHARS = 140;
        const buildLc = () => {
            const lc = catalog.inspect('de.bmw.chassis.LevelControl');
            if (!lc.ok) { lcHead = 'LevelControl: not readable'; return [lc.reason]; }
            lcHead = 'LevelControl (instance ' + (lc.instances.join(', ') || '?') + ')';
            let text = '';
            let refs = [];
            lc.members.forEach((m) => {
                text += ' ## ' + m.name + ' (' + m.kind + '): ' + JSON.stringify(m.def);
                catalog.refsOf(m.def).forEach((r) => { if (refs.indexOf(r) < 0) refs.push(r); });
            });
            catalog.types(refs).forEach((t) => {
                text += ' ## TYPE ' + t.name.split('.').pop() + (t.def ? ' [' + t.path + ']: ' + JSON.stringify(t.def) : ': not found in the catalog');
            });
            log.info('LevelControl full: ' + text);
            const pages = [];
            for (let i = 0; i < text.length && pages.length < 200; i += LC_CHARS) pages.push(text.slice(i, i + LC_CHARS));
            return pages.length ? pages : ['no members'];
        };
        const showLc = () => ui.cells('LC', 0, {
            Text1stRow: lcHead + ' page ' + (lcAt + 1) + '/' + lcPages.length + ' (press again for next)',
            Text2ndRow: lcPages[lcAt] }).catch((e) => log.warn('lc: ' + e));
        ui.onClick('BTN_LC', () => {
            if (!lcPages) lcPages = buildLc();
            lcAt = (lcAt + 1) % lcPages.length;
            return showLc();
        });
        const PAGE = 4;
        const showCatalog = () => {
            const n = found.hits.length;
            const pages = Math.max(1, Math.ceil(n / PAGE));
            const part = found.hits.slice(page * PAGE, page * PAGE + PAGE).join(' | ');
            return ui.cells('IFACES', 0, { Text1stRow: found.ok ? n + ' matches (' + found.strong + ' strong, shown first), page ' + (page + 1) + '/' + pages + ' (press again for next)' : 'Catalog not readable',
                Text2ndRow: found.ok ? (part || 'nothing about the level') : found.reason }).catch((e) => log.warn('catalog: ' + e));
        };
        ui.onClick('BTN_IFACES', () => {
            if (!found) { found = catalog.search(); page = 0; found.hits.forEach((h) => log.info('catalog: ' + h)); }
            else page = (page + 1) % Math.max(1, Math.ceil(found.hits.length / PAGE));
            return Promise.all([showCatalog(), showStrong()]);
        });
        ui.onClick('BTN_LOW', () => height.press('low').catch((e) => log.warn('low: ' + e)));
        ui.onClick('BTN_NORMAL', () => height.press('normal').catch((e) => log.warn('normal: ' + e)));
        ui.onClick('BTN_HIGH', () => height.press('high').catch((e) => log.warn('high: ' + e)));
        // live: once the heights have been read, read level + heights every 2 s while the screen is shown
        const tick = setInterval(() => {
            if (!ui.isVisible('MAIN') || !probe.state().heights) { live = false; return; }
            live = true;
            probe.live().catch((e) => log.warn('live: ' + e));
        }, 2000);
        if (tick.unref) tick.unref();
        ui.onClick('BTN_READ', () => probe.read().catch((e) => log.warn('read: ' + e)));
        ui.onClick('BTN_FIND', () => probe.find().catch((e) => log.warn('find: ' + e)));
        await render();
        const first = () => { if (link.available) probe.read().catch((e) => log.warn('read: ' + e)); };
        link.on('available', (a) => { if (a) first(); });
        setTimeout(first, 1500);
        ctx.stop = () => { clearInterval(tick); rec.stop().catch(() => {}); if (speedSub) { try { speedSub.shutdown(); } catch (e) { /* gone */ } } };
    },
});
