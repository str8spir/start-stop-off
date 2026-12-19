'use strict';
/**
 * main.js - Ride Height (probe): a look at the air suspension unit (VDP): its variant, the four corner heights
 * (live, every 2 s while shown) and the level worked out from them (probe.js, reads only). Low / Normal / High
 * send BMW's 2E DC11 (height.js) only when "Send commands" is on, stationary, with a second press.
 *
 * Screen (0.5.0): drawn with the shared kit (kit/): the Height page (level, heights, LevelControl and DC11 buttons) and
 * the Full text page (LevelControl / Recording / Search / Heights & raw, wrapped and paged); kit's drawn settings.
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no dependencies.
 */
const mgu = require('./kit/mgu');
const G = require('./kit/gauges');
const P = require('./kit/ours/page');
const { TextPage } = require('./kit/ours/textpage');
const { Diag } = require('./lib/upstream/diag');
const { Probe } = require('./probe');
const { Height, levelFromHeights } = require('./height');
const catalog = require('./catalog');
const { Recorder } = require('./recorder');
const { LevelCtl, NAMES: LV_NAMES } = require('./levelctl');

const hex = (n) => (n >>> 0).toString(16).toUpperCase().padStart(2, '0');
const mm = (x) => (typeof x === 'number' ? x.toFixed(1) + ' mm' : '?');

const LV_KEYS = ['normal', 'n1', 'n2', 'n3', 'n4', 'none'];
const VIEWS = [['lc', 'LevelControl'], ['rec', 'Recording'], ['search', 'Search'], ['raw', 'Heights & raw']];

mgu.run({
    async start(ctx) {
        const { ui, log, signals } = ctx;
        // Stop all (the kit's red row in Settings, any kit app): not armed while it is on, so nothing is sent
        const stop = { on: false };
        const settings = {
            get: (k) => (k === 'armed' && stop.on ? false : ctx.settings.get(k)),
            set: (k, v, by) => ctx.settings.set(k, v, by),
            onChange: (fn) => ctx.settings.onChange(fn),
        };
        const link = new Diag(signals, log);
        await link.init();
        const probe = new Probe({ link, log });
        let speed;
        const height = new Height({ link, probe, settings, log, speed: () => speed });
        const lvl = new LevelCtl({ signals, settings, log, speed: () => speed }).start();
        if (ctx.onPanic) ctx.onPanic((on) => { stop.on = !!on; log.info('stop all: ' + (on ? 'on, nothing is sent' : 'off')); });
        let speedSub = null;
        Promise.resolve(signals.watch('de.bmw.infotainment.vehicle.Vehicle2', '1', {
            statusCarSpeed2: (v) => {
                const raw = v && v.speedVehicleCentreOfGravity;
                speed = typeof raw === 'number' && raw !== 65535 ? raw * 0.015625 : undefined;
                height.speedNow(speed);
                lvl.speedNow(speed);
            },
        }, log)).then((s) => { speedSub = s; }).catch((e) => log.warn('speed: ' + e));
        const rec = new Recorder({ signals, log, instances: (i) => catalog.instances(i) });

        // ---- actions (the same guards as before: levelctl.js / height.js) ----
        const askLevel = (k) => lvl.press(k).catch((e) => log.warn('level ' + k + ': ' + e));
        const dc11 = (k) => height.press(k).catch((e) => log.warn(k + ': ' + e));
        const read = () => probe.read().catch((e) => log.warn('read: ' + e));
        const find = () => probe.find().catch((e) => log.warn('find: ' + e));
        const record = () => (rec.on ? rec.stop() : rec.start()).catch((e) => log.warn('rec: ' + e));

        // ---- the Full text page's documents (read only) ----
        let found = null, lcDoc = null, lcHead = '';
        const buildLcDoc = () => {
            const lc = catalog.inspect('de.bmw.chassis.LevelControl');
            if (!lc.ok) { lcHead = 'LevelControl: not readable'; return [lc.reason]; }
            lcHead = 'LevelControl (instance ' + (lc.instances.join(', ') || '?') + ')';
            const doc = [];
            const refs = [];
            lc.members.forEach((m) => {
                doc.push('# ' + m.name + ' (' + m.kind + ')', JSON.stringify(m.def));
                catalog.refsOf(m.def).forEach((r) => { if (refs.indexOf(r) < 0) refs.push(r); });
            });
            if (lc.other.length) doc.push('# other keys: ' + lc.other.join(', '));
            catalog.types(refs).forEach((t) => {
                doc.push('# TYPE ' + t.name.split('.').pop() + (t.path ? '   [' + t.path + ']' : ''), t.def ? JSON.stringify(t.def) : 'not found in the catalog');
            });
            log.info('LevelControl full: ' + doc.join(' ## '));
            return doc;
        };
        const docs = {
            lc: () => { if (!lcDoc) lcDoc = buildLcDoc(); return [lcHead + ' - every member and the data types it uses', lcDoc]; },
            rec: () => {
                const d = [];
                rec.entries.forEach((e) => {
                    if (!e.changes) {
                        d.push('# +' + e.s + 's start');
                        Object.keys(e.f).forEach((k) => d.push(k + ' = ' + e.f[k]));
                    } else d.push('+' + e.s + 's  ' + (e.changes.join(', ') || 'same'));
                });
                return ['Recorder: ' + rec.note + ' (' + rec.entries.length + ' values)', d.length ? d : ['Nothing recorded yet: press Record, change the level, press Stop']];
            },
            search: () => {
                if (!found) { found = catalog.search(); found.hits.forEach((h) => log.info('catalog: ' + h)); }
                if (!found.ok) return ['Search: catalog not readable', [found.reason]];
                const d = ['# Strong matches (' + found.strongFull.length + ')'];
                found.strongFull.forEach((x) => d.push(x.iface + ' . ' + x.member + '  (' + x.kind + ')' + (x.instances.length ? '  instance ' + x.instances.join(', ') : '')));
                d.push('# All matches (' + found.hits.length + ' of ' + found.total + ' interfaces)');
                found.hits.forEach((h) => d.push(h));
                return ['Head unit interfaces about the level', d];
            },
            raw: () => {
                const s = probe.state();
                const h = s.heights;
                const lv = levelFromHeights(h);
                const hs = height.state();
                const ls = lvl.state();
                const d = ['Unit 0x' + hex(s.addr) + '  SGBD index ' + (s.sgbd || '?'),
                    'Level (from the heights; + = lower): ' + (lv ? lv.name + ', average ' + lv.avg + ' mm' : '?'),
                    'Front left / right: ' + (h ? mm(h[0]) + ' / ' + mm(h[1]) : '?'),
                    'Rear left / right: ' + (h ? mm(h[2]) + ' / ' + mm(h[3]) : '?') + (s.sensors ? '  sensors ' + s.sensors.join(' / ') : ''),
                    (hs.armed ? 'Armed' : 'Not armed') + ': ' + hs.last,
                    '# Level control through the head unit (LevelControl)',
                    'Connected: ' + (ls.available ? 'yes' : 'no') + '   allowed? ' + ls.condition,
                    'Last asked (controlLevelChange): ' + ls.control,
                    ls.last,
                    '# Raw answers (newest first)'].concat(s.lines.length ? s.lines : ['Nothing read yet']);
                return ['Heights and raw answers', d];
            },
        };

        // ---- the page ----
        const W = P.W, H = P.H;
        let tab = 0, view = 'lc', live = false;
        const tp = new TextPage();
        let tpView = null, tpLast = false;
        const showView = (v, last) => { if (v !== view) tp.page = 0; view = v; tab = 1; tpLast = !!last; };
        ctx.onTab((i) => { tab = i; });
        ui.onClick('BTN_PAGE', () => { tab = 1 - tab; });
        ui.onClick('BTN_PREV', () => { tab = 1 - tab; });
        ui.onClick('BTN_READ', read);
        ui.onClick('BTN_LV_NORMAL', () => askLevel('normal'));
        ctx.hideButton('BTN_READ');
        ctx.hideButton('BTN_LV_NORMAL');
        rec.onChange(() => { if (view === 'rec') tpLast = true; });

        const drawHeight = (cv, t) => {
            const s = probe.state(), h = s.heights, lv = levelFromHeights(h), hs = height.state(), ls = lvl.state();
            const armed = hs.armed;
            // level and the four corners
            P.status(cv, t, 24, P.TOP, 760, 176, {
                title: 'Ride height' + (live ? ' (live, every 2 s)' : ''),
                state: lv ? lv.name + ', average ' + lv.avg + ' mm' : (s.busy ? 'Reading…' : 'Level unknown: press Read'),
                color: lv ? null : 'dim',
                sub: 'Unit 0x' + hex(s.addr) + ' · SGBD ' + (s.sgbd || '?') + ' · + = lower than Normal',
                badge: stop.on ? { text: 'Stop all', color: 'crit' } : armed ? { text: 'Armed', color: 'ok' } : { text: 'Not armed', color: 'warn' },
            });
            P.tiles(cv, t, 800, P.TOP, 776, 80, [
                { label: 'Front left', value: h ? mm(h[0]) : null }, { label: 'Front right', value: h ? mm(h[1]) : null },
            ]);
            P.tiles(cv, t, 800, P.TOP + 96, 776, 80, [
                { label: 'Rear left', value: h ? mm(h[2]) : null }, { label: 'Rear right', value: h ? mm(h[3]) : null },
            ]);
            // the head unit's own level control
            const lp = G.panel(cv, t, 24, P.TOP + 192, W - 48, 150, 'Ask the head unit (LevelControl): ' + (ls.available ? 'ready' : 'not connected yet') + ' · allowed? ' + ls.condition + ' · last asked ' + ls.control);
            P.actions(cv, t, lp.x + 18, lp.y + 60, lp.w - 36, 56, LV_KEYS.map((k) => ({
                label: ls.pending === k ? 'Again: ' + LV_NAMES[k] : (k === 'none' ? 'Cancel' : LV_NAMES[k]),
                run: () => askLevel(k), key: 'lv-' + k, primary: ls.pending === k, color: ls.pending === k ? 'warn' : null, busy: ls.busy,
            })));
            P.note(cv, t, lp.x + 18, lp.y + 142, lp.w - 36, ls.last + (ls.held ? ' · holding ' + LV_NAMES[ls.held] + ' (Normal once the car moves)' : ''));
            // BMW's own job on the unit (2E DC11) and reading
            P.actions(cv, t, 24, P.TOP + 358, 760, 52, [
                { label: hs.pending === 'low' ? 'Again: Low' : 'Low (DC11)', run: () => dc11('low'), key: 'low', busy: hs.busy, color: hs.pending === 'low' ? 'warn' : null },
                { label: hs.pending === 'normal' ? 'Again: Normal' : 'Normal (DC11)', run: () => dc11('normal'), key: 'normal', busy: hs.busy, color: hs.pending === 'normal' ? 'warn' : null },
                { label: hs.pending === 'high' ? 'Again: High' : 'High (DC11)', run: () => dc11('high'), key: 'high', busy: hs.busy, color: hs.pending === 'high' ? 'warn' : null },
            ]);
            P.actions(cv, t, 800, P.TOP + 358, 776, 52, [
                { label: 'Read again', run: read, key: 'read', busy: s.busy },
                { label: 'Find the unit', run: find, key: 'find', busy: s.busy },
                { label: 'Full text', run: () => showView('raw'), key: 'full' },
            ]);
            P.note(cv, t, 28, 506, W - 56, stop.on ? 'Stop all is on: nothing is sent' : (armed ? '' : 'Not armed: buttons send nothing. ') + 'DC11: ' + hs.last + (hs.held ? ' · holding ' + hs.held : ''));
        };
        const drawText = (cv, t) => {
            G.segment(cv, t, 24, P.TOP + 4, 1000, 48, VIEWS.map((v) => ({ label: v[1], key: 'v-' + v[0], on: view === v[0], run: () => showView(v[0], v[0] === 'rec') })));
            G.button(cv, t, 1040, P.TOP + 4, 260, 48, rec.on ? 'Stop recording' : 'Record', () => { showView('rec', true); return record(); }, { key: 'rec', primary: rec.on, color: rec.on ? t.crit : null });
            let d;
            try { d = docs[view](); } catch (e) { d = ['Error', [String((e && e.stack) || e)]]; }
            tp.set(d[0], d[1]);
            if (tpLast || tpView !== view) { if (tpLast) tp.page = Infinity; tpLast = false; tpView = view; }
            cv.text(P.fit(cv, d[0], 26, W - 72, { font: 'bold' }), 36, P.TOP + 92, 26, t.text, { font: 'bold' });
            const r = tp.draw(cv, t, 36, P.TOP + 104, W - 72, 300);
            P.actions(cv, t, 24, P.TOP + 412, W - 48, 52, [
                { label: 'Previous page', run: () => tp.next(-1), key: 'prev', busy: r.pages < 2 },
                { label: 'Page ' + (r.page + 1) + ' / ' + r.pages, run: () => tp.next(1), key: 'pg' },
                { label: 'Next page', run: () => tp.next(1), key: 'next', busy: r.pages < 2 },
                { label: 'Read again', run: read, key: 'read2' },
            ]);
        };
        ctx.loop('MAIN', 4, async () => {
            const t = ctx.theme(), cv = ctx.canvas(W, H).clear(t.bg);
            if (tab === 0) drawHeight(cv, t); else drawText(cv, t);
            G.frame(cv, t, ['Height', 'Full text'], tab);
            await ui.image('MAIN_GFX', cv);
        });

        // live: once the heights have been read, read level + heights every 2 s while the screen is shown
        const tick = setInterval(() => {
            if (!ui.isVisible('MAIN') || !probe.state().heights) { live = false; return; }
            live = true;
            probe.live().catch((e) => log.warn('live: ' + e));
        }, 2000);
        if (tick.unref) tick.unref();
        const first = () => { if (link.available) probe.read().catch((e) => log.warn('read: ' + e)); };
        link.on('available', (a) => { if (a) first(); });
        setTimeout(first, 1500);
        ctx.stop = () => { clearInterval(tick); lvl.stop(); rec.stop().catch(() => {}); if (speedSub) { try { speedSub.shutdown(); } catch (e) { /* gone */ } } };
    },
});
