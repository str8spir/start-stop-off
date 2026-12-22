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
const { watchCondition } = require('./lib/upstream/condition');
const { Probe } = require('./probe');
const { Height, levelFromHeights } = require('./height');
const catalog = require('./catalog');
const { Recorder } = require('./recorder');
const { LevelCtl, NAMES: LV_NAMES, ORDER: LV_ORDER, TARGETS: LV_TARGETS } = require('./levelctl');
const { PhoneServer, ownAddresses } = require('./phone');
const { LevelTest, METHODS: T_METHODS, METHOD_NAME: T_NAME, LEVEL: T_LEVEL } = require('./leveltest');
const qr = require('./kit/qr');
const { withAlpha } = require('./kit/canvas');

const hex = (n) => (n >>> 0).toString(16).toUpperCase().padStart(2, '0');
const mm = (x) => (typeof x === 'number' ? x.toFixed(1) + ' mm' : '?');

const LV_KEYS = LV_ORDER;
const LV_SUB = { n2: 'Lowest, for loading', n3: 'Lowered', normal: 'Standard height', n1: 'Higher, up to 60 km/h', n4: 'Highest, off-road' };
const LV_MM = { n2: 40, n3: 20, normal: 0, n1: -20, n4: -40 };
const VIEWS = [['test', 'Level test log'], ['lc', 'LevelControl'], ['rec', 'Recording'], ['search', 'Search'], ['raw', 'Heights & raw']];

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
        let vcond;   // vehicle condition (lib/upstream/condition.js): <= 5 = not ready to drive (engine and READY off)
        const lvl = new LevelCtl({ signals, settings, log, speed: () => speed, parked: () => vcond !== undefined && vcond <= 5 }).start();
        watchCondition(signals, log, (n) => { vcond = n; log.info('vehicle condition: ' + n); });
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

        // ---- the guided level test (leveltest.js) ----
        const test = new LevelTest({
            lvl, rec, log, dataDir: ctx.dataDir,
            sample: () => probe.live().then(() => probe.state().heights || null),
            condition: () => lvl.state().condition,
        });

        // ---- the phone page (phone.js): off unless Settings > Phone page is on ----
        const nowKey = (lv) => (!lv ? null : /lowest/.test(lv.name) ? 'n2' : /Sport/.test(lv.name) ? 'n3' : /Normal/.test(lv.name) ? 'normal'
            : /raised/.test(lv.name) ? 'n1' : 'n4');
        const phone = new PhoneServer({
            log,
            actions: {
                state: () => {
                    const s = probe.state(), lv = levelFromHeights(s.heights), ls = lvl.state();
                    return { level: lv ? LV_NAMES[nowKey(lv)] + ' · ' + (lv.avg > 0 ? '+' : '') + lv.avg + ' mm' : null, nowKey: nowKey(lv), heights: s.heights || null,
                        speed: speed === undefined ? null : speed, armed: ls.armed, stopAll: stop.on, last: ls.last, condition: ls.condition,
                        control: ls.control, busy: ls.busy, levels: LV_KEYS.filter((k) => k !== 'none').map((k) => [k, LV_NAMES[k], LV_SUB[k]]) };
                },
                log: () => test.text(),
                level: (k) => {
                    if (!LV_TARGETS[k]) return Promise.reject(new Error('unknown level'));
                    return lvl.press(k, { confirmed: true, by: 'phone' }).then(() => phone.actions.state());
                },
            },
        });
        const phoneOn = () => ctx.settings.get('phone') === true;
        const phoneSync = () => { if (phoneOn()) { if (!phone.server) phone.start().catch((e) => log.warn('phone: ' + e)); } else if (phone.server) phone.stop(); };
        ctx.settings.onChange(() => phoneSync());
        phoneSync();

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
            test: () => ['Level test log (' + test.results.length + ' steps) · also on the phone page: Download the level test log', test.text().split('\n').filter((l) => !/^\{/.test(l)).map((l) => (/^# /.test(l) ? l : l.trim())).filter(Boolean)],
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
        const showView = (v, last) => { if (v !== view) tp.page = 0; view = v; tab = 2; tpLast = !!last; };
        ctx.onTab((i) => { tab = i; });
        ui.onClick('BTN_PAGE', () => { tab = (tab + 1) % 4; });
        ui.onClick('BTN_PREV', () => { tab = (tab + 3) % 4; });
        ui.onClick('BTN_READ', read);
        ui.onClick('BTN_LV_NORMAL', () => askLevel('normal'));
        ctx.hideButton('BTN_READ');
        ctx.hideButton('BTN_LV_NORMAL');
        rec.onChange(() => { if (view === 'rec') tpLast = true; });

        const drawHeight = (cv, t) => {
            const s = probe.state(), h = s.heights, lv = levelFromHeights(h), ls = lvl.state(), now = nowKey(lv);
            const armed = ls.armed, accent = t.sel || t.accent;
            // left: the five levels, like Cabin Light's profiles; a press asks for it (second press sends)
            G.panel(cv, t, 24, P.TOP, 372, 420, 'Level');
            LV_KEYS.filter((k) => k !== 'none').forEach((k, i) => {
                const x = 40, y = P.TOP + 50 + i * 73, w = 340, rh = 66, on = k === now, pend = ls.pending === k;
                cv.roundRect(x, y, w, rh, 8, withAlpha('#ffffff', on ? 0.16 : 0.05));
                cv.strokeRoundRect(x, y, w, rh, 8, on || pend ? 2 : 1, pend ? t.warn : on ? accent : withAlpha('#ffffff', 0.14));
                cv.roundRect(x + 14, y + 13, 40, 40, 20, on ? accent : withAlpha('#ffffff', 0.12));
                cv.text(LV_NAMES[k].slice(0, 1), x + 34, y + 42, 24, on ? '#ffffff' : t.text, { font: 'bold', align: 'center' });
                cv.text(LV_NAMES[k].slice(2), x + 70, y + 30, 24, t.text, { font: 'bold' });
                cv.text(P.fit(cv, LV_SUB[k], 18, w - 150), x + 70, y + 54, 18, t.dim);
                if (pend) cv.text('PRESS AGAIN', x + w - 14, y + 30, 16, t.warn, { font: 'bold', align: 'right' });
                else if (on) cv.text('NOW', x + w - 14, y + 30, 16, t.ok, { font: 'bold', align: 'right' });
                cv.target(x, y, w, rh, () => askLevel(k), 'lv-' + k, 8);
            });
            // right: where the car is now
            const X = 412, CW = W - 24 - X;
            P.status(cv, t, X, P.TOP, CW, 176, {
                title: 'Ride height' + (live ? ' · live' : ''),
                state: lv ? LV_NAMES[now] + ' · ' + (lv.avg > 0 ? '+' : '') + lv.avg + ' mm' : (s.busy ? 'Reading…' : 'Level unknown: press Read again'),
                color: lv ? null : 'dim',
                sub: ls.held ? 'Holding ' + LV_NAMES[ls.held] + ': back to Normal by itself once the car moves' : 'Average of the four corners · + = lower than Normal',
                badge: stop.on ? { text: 'Stop all', color: 'crit' } : armed ? { text: 'Armed', color: 'ok' } : { text: 'Not armed', color: 'warn' },
            });
            P.tiles(cv, t, X, P.TOP + 188, CW, 76, [
                { label: 'Front left', value: h ? mm(h[0]) : null }, { label: 'Front right', value: h ? mm(h[1]) : null },
                { label: 'Rear left', value: h ? mm(h[2]) : null }, { label: 'Rear right', value: h ? mm(h[3]) : null },
            ]);
            // the height scale: 1 (low) on the left, 5 (high) on the right, marker at the average
            const sx = X + 40, sw = CW - 80, sy = P.TOP + 306, at = (v) => sx + sw * Math.max(0, Math.min(1, (50 - v) / 100));
            cv.roundRect(sx, sy - 3, sw, 6, 3, withAlpha('#ffffff', 0.14));
            LV_KEYS.filter((k) => k !== 'none').forEach((k) => {
                const px = at(LV_MM[k]);
                cv.roundRect(px - 2, sy - 12, 4, 24, 2, k === now ? accent : withAlpha('#ffffff', 0.35));
                cv.text(LV_NAMES[k].slice(0, 1), px, sy + 38, 18, k === now ? t.text : t.dim, { font: 'bold', align: 'center' });
            });
            if (lv) { const px = at(lv.avg); cv.roundRect(px - 10, sy - 10, 20, 20, 10, t.ok); }
            cv.text('lower', sx, sy - 20, 16, t.dim);
            cv.text('higher', sx + sw, sy - 20, 16, t.dim, { align: 'right' });
            P.actions(cv, t, X, P.TOP + 360, CW, 58, [
                { label: ls.pending === 'none' ? 'Again: Cancel' : 'Cancel the change', run: () => askLevel('none'), key: 'lv-none', color: ls.pending === 'none' ? 'warn' : null, busy: ls.busy },
                { label: 'Read again', run: read, key: 'read', busy: s.busy },
                { label: 'Details', run: () => showView('raw'), key: 'full' },
            ]);
            const allowed = ls.condition && ls.condition !== '?' ? ' · allowed: ' + ls.condition : '';
            P.note(cv, t, 28, 496, W - 56, stop.on ? 'Stop all is on: nothing is sent' : (armed ? '' : 'Not armed: switch on "Send commands" in Settings. ') + ls.last + allowed,
                stop.on ? 'crit' : armed ? null : 'warn');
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
        const drawTest = (cv, t) => {
            const [from, to] = test.step(), run = test.run, h = probe.state().heights;
            const a = h ? Math.round(((h[0] + h[1] + h[2] + h[3]) / 4) * 10) / 10 : null;
            P.status(cv, t, 24, P.TOP, W - 48, 176, {
                title: 'Level test · step ' + (test.idx + 1) + ' of 8' + (run ? ' · recording ' + test.elapsed() + ' s' : ''),
                state: T_LEVEL[from] + (to < from ? '  down to  ' : '  up to  ') + T_LEVEL[to],
                sub: 'By: ' + T_NAME[test.method] + ' · now ' + (a === null ? '?' : a + ' mm avg') + ' · allowed? ' + lvl.state().condition,
                badge: run ? { text: 'Recording', color: 'crit' } : stop.on ? { text: 'Stop all', color: 'crit' } : settings.get('armed') ? { text: 'Armed', color: 'ok' } : { text: 'Not armed', color: 'warn' },
            });
            G.segment(cv, t, 24, P.TOP + 188, W - 48, 48, T_METHODS.map((m) => ({ label: T_NAME[m], key: 'tm-' + m, on: test.method === m, run: () => test.setMethod(m) })));
            P.actions(cv, t, 24, P.TOP + 246, W - 48, 52, run ? [
                { label: 'Drop this step', run: () => test.cancel(), key: 't-cancel' },
            ] : [
                { label: 'Previous step', run: () => test.go(-1), key: 't-prev' },
                { label: 'Start step ' + (test.idx + 1), run: () => test.start().catch((e) => log.warn('test: ' + e)), key: 't-start', primary: true },
                { label: 'Next step', run: () => test.go(1), key: 't-next' },
                { label: 'Clear log', run: () => test.clear(), key: 't-clear', confirm: true },
            ]);
            P.actions(cv, t, 24, P.TOP + 308, W - 48, 60, [1, 2, 3, 4, 5].map((l) => ({ label: 'Reached ' + l, run: () => test.reached(l), key: 't-r' + l, busy: !run, primary: !!run && l === to }))
                .concat([{ label: 'Did not move', run: () => test.reached(0), key: 't-r0', busy: !run }]));
            P.note(cv, t, 28, P.TOP + 398, W - 56, test.note, run ? 'text' : null);
            test.results.slice(-1).forEach((r) => P.note(cv, t, 28, P.TOP + 428, W - 56, 'Last: ' + test.summary(r)));
            P.note(cv, t, 28, 506, W - 56, 'Log: ' + test.results.length + ' steps · Details > Level test log, or the phone page\'s download');
        };
        let qrFor = null, qrCode = null;
        let addrs = [], addrAt = 0;
        let qrLog = false;
        const drawPhone = (cv, t) => {
            const netUrl = phone.netUrl();
            if (!netUrl) qrLog = false;
            const url = qrLog ? netUrl : phone.url();
            const ask = phone.asking && Date.now() - (phone.asking.last || phone.asking.at) < 30000 ? phone.asking : null;
            const box = 380, x0 = 40, y0 = P.TOP + 10;
            if (url) {
                if (qrFor !== url) { qrFor = url; qrCode = qr.encode(Buffer.from(url), { version: 4, ecl: 'M' }); }
                const n = qrCode.size + 8, m = Math.floor(box / n), side = m * n;
                cv.fillRect(x0, y0, side, side, '#ffffff');
                for (let y = 0; y < qrCode.size; y++) {
                    for (let x = 0; x < qrCode.size;) {
                        if (!qrCode.get(x, y)) { x++; continue; }
                        let e = x;
                        while (e < qrCode.size && qrCode.get(e, y)) e++;
                        cv.fillRect(x0 + (x + 4) * m, y0 + (y + 4) * m, (e - x) * m, m, '#000000');
                        x = e;
                    }
                }
            } else {
                G.panel(cv, t, x0, y0, box, box, 'Phone page is off');
            }
            const tx = x0 + box + 40, tw = W - tx - 40;
            P.status(cv, t, tx, y0, tw, 176, {
                title: ask ? 'The phone hotspot wants to change levels' : qrLog ? 'Phone hotspot / home Wi-Fi' : 'Car\'s own Wi-Fi',
                state: ask ? 'Allow ' + ask.ip + '?' : qrLog ? 'Phone on the network the car uses, then scan' : url ? (phone.phoneSeen() ? 'Phone connected (' + phone.peer + ')' : 'Scan the code with your phone') : (phone.server ? 'Starting…' : 'Off'),
                color: url ? null : 'dim',
                sub: url ? url.replace(/\?t=.*/, '') + ' · port ' + phone.port + (ask ? ' · press Allow only if that is your phone, next to the car' : qrLog ? ' · levels only from the hotspot phone (after Allow), else the log' : '') : (phone.error || 'Switch it on below or in Settings'),
                badge: stop.on ? { text: 'Stop all', color: 'crit' } : settings.get('armed') ? { text: 'Armed', color: 'ok' } : { text: 'Not armed', color: 'warn' },
            });
            if (!addrAt || Date.now() - addrAt > 5000) { addrAt = Date.now(); addrs = ownAddresses(); }
            const lt = phone.lastTry;
            [
                'Car addresses: ' + (addrs.length ? addrs.join(' · ') : 'none found'),
                lt ? 'Phone tries: ' + phone.tries + ' · last from ' + lt.ip + ', ' + lt.verdict + ', ' + Math.round((Date.now() - lt.at) / 1000) + ' s ago'
                    : (url ? 'No phone has reached the page yet' : ''),
                qrLog ? 'Car uses your phone\'s hotspot for internet: scan with THAT phone, then press Allow here once.' : 'Phone on the car\'s Wi-Fi (wireless Android Auto). Nothing arrives? Turn mobile data and VPN off.',
                'A level needs a 1.5 s hold, same guards. Keep clear of the wheels and from under the car.',
            ].forEach((line, i) => P.note(cv, t, tx + 4, y0 + 214 + i * 32, tw, line));
            P.actions(cv, t, tx, y0 + 350, tw, 56, ask ? [
                { label: 'Allow this phone', run: () => phone.approve(), key: 'ph-allow', primary: true },
                { label: 'Refuse', run: () => phone.refuse(), key: 'ph-refuse' },
            ] : [
                { label: phoneOn() ? 'Switch the phone page off' : 'Switch the phone page on', run: () => ctx.settings.set('phone', !phoneOn(), 'user'), key: 'ph', primary: !phoneOn() },
                { label: 'New code', run: () => { phone.stop(); phoneSync(); }, key: 'ph-new', busy: !phoneOn() },
                { label: qrLog ? 'Code for the car\'s own Wi-Fi' : 'Code for phone hotspot / home Wi-Fi', run: () => { qrLog = !qrLog; }, key: 'ph-log', busy: !netUrl },
            ]);
        };
        ctx.loop('MAIN', 4, async () => {
            const t = ctx.theme(), cv = ctx.canvas(W, H).clear(t.bg);
            if (tab === 0) drawHeight(cv, t); else if (tab === 1) drawTest(cv, t); else if (tab === 2) drawText(cv, t); else drawPhone(cv, t);
            G.frame(cv, t, ['Height', 'Level test', 'Details', 'Phone'], tab);
            await ui.image('MAIN_GFX', cv);
        });

        // live: once the heights have been read, read level + heights every 2 s while the screen is shown
        const tick = setInterval(() => {
            if (!(ui.isVisible('MAIN') || phone.phoneSeen()) || !probe.state().heights) { live = false; return; }
            live = true;
            probe.live().catch((e) => log.warn('live: ' + e));
        }, 2000);
        if (tick.unref) tick.unref();
        const first = () => { if (link.available) probe.read().catch((e) => log.warn('read: ' + e)); };
        link.on('available', (a) => { if (a) first(); });
        setTimeout(first, 1500);
        ctx.stop = () => { clearInterval(tick); test.cancel(); lvl.stop(); phone.stop(); rec.stop().catch(() => {}); if (speedSub) { try { speedSub.shutdown(); } catch (e) { /* gone */ } } };
    },
});
