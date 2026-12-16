'use strict';
/**
 * main.js - Ride Height (probe): a READ-ONLY look at the air suspension unit (VDP). It shows the unit's
 * variant, its level and the four corner heights (live, every 2 s while shown). It sends only UDS 0x22 reads (probe.js); nothing moves.
 *
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no dependencies.
 */
const mgu = require('./lib/runtime');
const { Diag } = require('./lib/upstream/diag');
const { Probe } = require('./probe');

const hex = (n) => (n >>> 0).toString(16).toUpperCase().padStart(2, '0');
const mm = (x) => (typeof x === 'number' ? x.toFixed(1) + ' mm' : '?');

mgu.run({
    async start(ctx) {
        const { ui, log, signals } = ctx;
        const link = new Diag(signals, log);
        await link.init();
        const probe = new Probe({ link, log });

        const render = () => {
            const s = probe.state();
            const h = s.heights;
            const sens = s.sensors ? ' | sensors ' + s.sensors.join(' / ') : '';
            return Promise.all([
                ui.cells('UNIT', 0, { Text1stRow: 'Unit 0x' + hex(s.addr), Text2ndRow: s.busy ? 'Reading...' : ('SGBD index ' + (s.sgbd || '?')) }),
                ui.cells('LEVEL', 0, { Text1stRow: 'Level (22 D8EC)', Text2ndRow: s.level ? s.level.name + ' (0x' + s.level.raw.toString(16).toUpperCase() + ')' : (s.levelNote || '?') }),
                ui.cells('FRONT', 0, { Text1stRow: 'Front left / right' + (live ? ' (live, every 2 s)' : ''), Text2ndRow: h ? mm(h[0]) + ' / ' + mm(h[1]) : '?' }),
                ui.cells('REAR', 0, { Text1stRow: 'Rear left / right', Text2ndRow: (h ? mm(h[2]) + ' / ' + mm(h[3]) : '?') + sens }),
                ui.cells('LOG', 0, { Text1stRow: 'Raw answers (newest first)', Text2ndRow: s.lines.join(' | ') || 'Nothing read yet' }),
            ]).catch((e) => log.warn('render: ' + e));
        };
        let live = false;
        probe.onChange(() => render());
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
        ctx.stop = () => { clearInterval(tick); };
    },
});
