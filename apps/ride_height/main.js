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
        ctx.stop = () => { clearInterval(tick); if (speedSub) { try { speedSub.shutdown(); } catch (e) { /* gone */ } } };
    },
});
