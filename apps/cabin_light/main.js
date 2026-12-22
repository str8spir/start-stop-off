'use strict';
/**
 * main.js - Cabin Light: one solid colour on all the car's ambient lights, and a colour for each driving mode.
 *
 * Colour tab     which profile (Always, Electric, Hybrid, Sport), its colour, a finer shade and its brightness
 * Overhead tab   the coloured lights the car has, those in the roof, and a status check of the overhead lamp units
 *
 * The background part runs from the head unit's start: the colours follow the driving mode with the app closed. The
 * lights are driven through the body module by lib/upstream/lights.js (idrive7-apps, MIT): each write lasts 60 s and is
 * renewed, so the car's own colour comes back by itself. Nothing is written until a colour has been picked.
 * Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no dependencies.
 */
const mgu = require('./kit/mgu');
const G = require('./kit/gauges');
const P = require('./kit/ours/page');
const { TextPage } = require('./kit/ours/textpage');
const { withAlpha } = require('./kit/canvas');
const { Diag } = require('./kit/diag');
const { watchCondition, watchPower, isParked } = require('./kit/condition');
const { Lights } = require('./lib/upstream/lights');
const { Others } = require('./lib/upstream/others');
const { hsv, hueOf } = require('./lib/upstream/scenes');
const { Colours, PROFILES, NAMES, DEFAULT_BRIGHT, MIN_BRIGHT, stepBright } = require('./colours');
const { Roof, roofLights, unnamed, unitWords } = require('./roof');

const SWATCHES = [['Red', [255, 0, 0]], ['Orange', [255, 70, 0]], ['Amber', [255, 130, 0]], ['Yellow', [255, 210, 0]], ['Lime', [140, 255, 0]],
    ['Green', [0, 255, 40]], ['Turquoise', [0, 255, 150]], ['Cyan', [0, 220, 255]], ['Ice blue', [90, 170, 255]], ['Blue', [0, 50, 255]],
    ['Violet', [110, 40, 255]], ['Pink', [255, 30, 150]], ['Warm white', [255, 170, 90]], ['White', [255, 255, 255]]];
const STEP = 5;                     // % of brightness a press of - / + changes
const SHADE = 6;                    // degrees of hue a press of Shade - / + moves
const READ_FAILS = 3, AGAIN_MS = 120000;
const DOORS = ['statusDoorSwitchDRD', 'statusDoorSwitchPSD', 'statusDoorSwitchDRDR', 'statusDoorSwitchPSDR'];
const same = (a, b) => !!a && !!b && a.every((x, i) => Math.abs(x - b[i]) < 3);
const textOn = (c) => (c[0] * 0.3 + c[1] * 0.59 + c[2] * 0.11 > 140 ? '#101010' : '#ffffff');
const nameOf = (rgb) => { const s = SWATCHES.find((x) => same(x[1], rgb)); return s ? s[0] : 'Own shade'; };
const isGrey = (rgb) => Math.max.apply(null, rgb) - Math.min.apply(null, rgb) < 8;

mgu.run({
    async background(b) {
        const { settings, signals, log } = b;
        const diag = await new Diag(signals, log).init();
        diag.quiet = true; diag.busyLog = false;
        const lights = new Lights({ diag, log, known: settings.get('lightsKnown'),
            writeFirst: (Number(settings.get('readFails')) || 0) >= READ_FAILS });
        lights.on('found', (l) => settings.set('lightsKnown', l));
        const colours = new Colours({ settings, lights, log });
        const roof = new Roof({ diag, lights, log });
        const stop = { on: false };
        const subs = [];
        const hold = (p) => Promise.resolve(p).then((s) => { if (s) subs.push(s); }).catch((e) => log.warn(String(e)));

        // Which lights the car has: read (22) once a colour is wanted or the page is open; again every 2 min if silent.
        // Some body modules hang on that read: after three failures the write is tried first (lights.js "Blind").
        let retry = null, searching = false, searched = false;
        const find = (force) => {
            if (searching) return null;
            clearTimeout(retry); retry = null;
            if (colours.isAway() || lights.held || !diag.available) { retry = setTimeout(() => find(force), 5000); return null; }
            searching = true;
            return lights.find(force ? { force: true } : undefined).then((l) => {
                searched = true;
                const n = Number(settings.get('readFails')) || 0;
                if (l.length && !lights.blind && !lights.readFail) { if (n) settings.set('readFails', 0); }
                else if (!l.length && lights.readFail) { settings.set('readFails', n + 1); lights.writeFirst = n + 1 >= READ_FAILS; }
                if (!l.length && colours.any()) retry = setTimeout(find, AGAIN_MS);
            }, (e) => log.warn('lights: ' + e)).then(() => { searching = false; });
        };
        const want = () => { if (!searched && !searching && !retry) find(); };

        // IterioDev's Comfort tool with its own ambient colour on writes the same lights: this app stands aside
        const others = new Others({ log });
        others.on('change', () => { lights.hold('comfort', others.comfort); });
        others.start();
        if (b.onPanic) b.onPanic((on) => { stop.on = !!on; lights.hold('stop all', stop.on); });

        // the car locked and left, or the head unit switched off with the ignition off: the car's own light, no writes
        let cond, unitOff = false;
        const away = () => colours.away(isParked(cond) || (unitOff && !(cond >= 7)));
        hold(watchCondition(signals, log, (n) => { cond = n; away(); }));
        hold(watchPower(signals, log, (on) => { unitOff = !on; away(); }));
        hold(signals.watch('de.bmw.infotainment.drivingexcitement.FES', '1', {
            statusFESVehicleDynamicSwitchHMI: (v) => colours.mode(v && v.actualValueModeDrivingExperience),
        }, log));
        hold(signals.watch('de.bmw.infotainment.vehicle.Vehicle', '1', {
            statusDayNightChangeOver: (v) => {
                const x = v && typeof v === 'object' ? v.dayNightChangeOver : v;
                if (x === 1 || x === 'TAG') colours.night(false); else if (x === 2 || x === 'NACHT') colours.night(true);
            },
        }, log));
        // a door open: the footwells are the car's meanwhile, so its white entry light shows (idrive7-apps #275)
        hold(signals.watch('de.bmw.body.DoorsWindowsRoofMirrors', '1', {
            CentralLockingSystemAndPanelStatus: (v) => {
                const open = DOORS.some((k) => v && (v[k] === 1 || /_OFFEN$/.test(String(v[k]))));
                lights.carOwn('footwell', open ? (l) => /^Footwell /.test(l.name || '') : null);
            },
        }, log));
        settings.onChange((key) => {
            if (key === 'nightLevel') colours.dim();
            if (key === 'colours') { colours.apply(); if (colours.any()) want(); }
        });
        colours.apply();
        if (colours.any()) want();

        return {
            lights, colours, roof, others, stop, find, want, searching: () => searching,
            cleanup() { colours.stop(); clearTimeout(retry); others.stop(); lights.stop(); subs.forEach((s) => { try { s.shutdown(); } catch (e) { /* gone */ } }); },
        };
    },

    async start(ctx) {
        const { ui, log } = ctx, bg = ctx.background, W = P.W, H = P.H;
        if (!bg) {
            ctx.loop('MAIN', 2, async () => {
                const t = ctx.theme(), cv = ctx.canvas(W, H).clear(t.bg);
                P.status(cv, t, 24, P.TOP, W - 48, 200, { title: 'Cabin Light', state: 'Safe mode: not started', color: 'warn' });
                G.frame(cv, t, ['Colour'], 0);
                await ui.image('MAIN_GFX', cv);
            });
            return;
        }
        const { lights, colours, roof, others, stop } = bg;
        let page = 0, prof = colours.current;
        const list = new TextPage();
        ctx.onTab((i) => { page = i; });

        /** What the profile's controls start from: its own colour, else the one it shows, else a neutral white. */
        const base = () => { const v = colours.look(prof); return v === 'car' ? { rgb: [255, 255, 255], bright: DEFAULT_BRIGHT } : v; };
        const pick = (rgb) => colours.set(prof, { rgb, bright: base().bright });
        const shade = (d) => { const c = base(); if (!isGrey(c.rgb)) colours.set(prof, { rgb: hsv((hueOf(c.rgb) + d + 360) % 360, 1, 1), bright: c.bright }); };

        const bright = (d) => { const c = base(); colours.set(prof, { rgb: c.rgb, bright: stepBright(c.bright, d) }); };

        /** The state in one line, and its colour. */
        const state = () => {
            if (stop.on) return ['Stop all is on: the lights are not written', 'warn'];
            if (others.comfort) return ['IterioDev\'s Comfort tool has its own ambient colour on: switch it off there, this app waits', 'warn'];
            if (bg.searching() && !lights.lights.length) return ['Asking the car which lights it has...', 'dim'];
            if (lights.state === 'none') return ['The car\'s lights did not answer. Asked again every 2 minutes', 'warn'];
            if (lights.state === 'finding' && colours.any()) return ['Waiting for the car\'s diagnostic link', 'dim'];
            if (lights.error) return ['Lights: ' + lights.error, 'warn'];
            if (colours.previewing()) return ['Showing ' + NAMES[colours.previewing()] + ' for a few seconds', 'ok'];
            const night = colours.isNight() && ctx.settings.get('nightLevel') !== '100' ? ', dimmed to ' + ctx.settings.get('nightLevel') + ' % for the night' : '';
            if (lights.state === 'ours') return ['On: ' + NAMES[colours.get(colours.current) ? colours.current : 'always'] + (lights.blind ? ', all lights' : ', ' + lights.lights.length + ' lights') + night, 'ok'];
            return ['The car\'s own colour (BMW menu)', 'dim'];
        };

        const drawColour = (cv, t) => {
            G.panel(cv, t, 24, P.TOP, 372, 420, 'Profile');
            PROFILES.forEach((p, i) => {
                const x = 40, y = P.TOP + 52 + i * 90, w = 340, h = 80, on = p === prof, own = colours.get(p), v = colours.look(p);
                cv.roundRect(x, y, w, h, 8, withAlpha('#ffffff', on ? 0.16 : 0.05));
                cv.strokeRoundRect(x, y, w, h, 8, on ? 2 : 1, on ? (t.sel || t.accent) : withAlpha('#ffffff', 0.14));
                if (v === 'car') cv.strokeRoundRect(x + 16, y + 20, 40, 40, 20, 2, t.dim);
                else cv.roundRect(x + 16, y + 20, 40, 40, 20, v.rgb);
                cv.text(NAMES[p], x + 74, y + 34, 26, t.text, { font: 'bold' });
                const what = !own && p !== 'always' ? 'Same as Always' : v === 'car' ? 'Car\'s own colour' : nameOf(v.rgb) + ', ' + v.bright + ' %';
                cv.text(P.fit(cv, what, 20, w - 90), x + 74, y + 62, 20, t.dim);
                if (p === colours.current && p !== 'always') cv.text('NOW', x + w - 16, y + 33, 17, t.ok, { font: 'bold', align: 'right' });
                cv.target(x, y, w, h, () => { prof = p; }, 'p-' + p, 8);
            });
            const X = 412, CW = 1164, look = colours.look(prof), c = look === 'car' ? null : look;
            G.panel(cv, t, X, P.TOP, CW, 420, prof === 'always' ? 'Colour' : 'Colour in ' + NAMES[prof]);
            const gap = 12, sw = (CW - 36 - 6 * gap) / 7, sh = 86;
            SWATCHES.forEach((s, i) => {
                const x = X + 18 + (i % 7) * (sw + gap), y = P.TOP + 52 + Math.floor(i / 7) * (sh + gap), on = !!c && same(c.rgb, s[1]);
                cv.roundRect(x, y, sw, sh, 8, s[1]);
                if (on) { cv.strokeRoundRect(x - 4, y - 4, sw + 8, sh + 8, 11, 3, '#ffffff'); }
                cv.text(s[0], x + sw / 2, y + sh - 14, 20, textOn(s[1]), { font: 'bold', align: 'center' });
                cv.target(x, y, sw, sh, () => pick(s[1]), 'c-' + s[0], 8);
            });
            const ry = P.TOP + 262, off = !c || isGrey(c.rgb);
            G.button(cv, t, X + 18, ry, 72, 56, '-', () => shade(-SHADE), { key: 'sh-', busy: off });
            cv.roundRect(X + 102, ry, 200, 56, 6, c ? c.rgb : withAlpha('#ffffff', 0.06));
            cv.text(c ? (off ? nameOf(c.rgb) : 'Shade') : 'Car\'s own', X + 202, ry + 36, 22, c ? textOn(c.rgb) : t.dim, { font: 'bold', align: 'center' });
            G.button(cv, t, X + 314, ry, 72, 56, '+', () => shade(SHADE), { key: 'sh+', busy: off });
            const bx = X + 500, bw = CW - 518;
            G.button(cv, t, bx, ry, 72, 56, '-', () => bright(-STEP), { key: 'br-', busy: !c || c.bright <= MIN_BRIGHT });
            cv.roundRect(bx + 84, ry, bw - 168, 56, 6, withAlpha('#ffffff', 0.06));
            if (c) cv.roundRect(bx + 84, ry + 50, Math.max(6, (bw - 168) * c.bright / 100), 6, 3, t.sel || t.accent);
            cv.text('Brightness' + (c ? ' ' + c.bright + ' %' : ''), bx + bw / 2, ry + 35, 24, c ? t.text : t.dim, { font: 'bold', align: 'center' });
            G.button(cv, t, bx + bw - 72, ry, 72, 56, '+', () => bright(STEP), { key: 'br+', busy: !c || c.bright >= 100 });
            P.actions(cv, t, X + 18, P.TOP + 340, CW - 36, 58, [
                { label: 'Car\'s own colour', run: () => colours.set(prof, prof === 'always' ? null : 'car'), key: 'car', primary: look === 'car' && (prof === 'always' || !!colours.get(prof)) },
                prof === 'always' ? null : { label: 'Same as Always', run: () => colours.set(prof, null), key: 'same', primary: !colours.get(prof) },
            ]);
            const s = state();
            P.note(cv, t, 28, 496, W - 56, s[0], s[1]);
        };

        const drawRoof = (cv, t) => {
            const up = roofLights(lights.lights), odd = unnamed(lights.lights), known = lights.lights.length && !lights.blind;
            P.status(cv, t, 24, P.TOP, W - 48, 168, {
                title: 'Lights above your head',
                state: !known ? (lights.blind ? 'This car does not say which lights it has' : bg.searching() ? 'Asking the car...' : 'Not known yet')
                    : up.length ? up.length + ' coloured light' + (up.length > 1 ? 's' : '') + ' in the roof: they take the colour'
                        : odd.length ? 'No roof light by name, ' + odd.length + ' unnamed' : 'No coloured light in the roof',
                color: up.length ? 'ok' : null,
                sub: known && !up.length ? 'BMW describes the reading and cabin lamps as on / off only, with no colour to set.' : '',
            });
            const lines = ['# Overhead lamp units'].concat(roof.busy ? ['Asking...'] : roof.units ? roof.units.map((u) => 'Unit ' + u.unit + ': ' + unitWords(u)) : ['Press Check overhead lamps (asks for their status, switches nothing)'])
                .concat(['# Coloured lights the car reports' + (known ? ' (' + lights.lights.length + ')' : '')])
                .concat(known ? lights.lights.map((l) => l.name + ' (bus ' + (l.bus + 1) + ', no. ' + l.nad + ', place ' + l.loc.toString(16).toUpperCase() + (l.fault ? ', reports a fault' : '') + ')') : ['None yet']);
            list.set('Lights', lines);
            const r = list.draw(cv, t, 36, P.TOP + 178, W - 72, 224);
            P.actions(cv, t, 24, P.TOP + 412, W - 48, 52, [
                { label: 'Check overhead lamps', run: () => { roof.check().catch((e) => log.warn('roof: ' + e)); }, key: 'roof', busy: roof.busy || stop.on || bg.searching(), primary: !roof.units },
                { label: 'Read the lights again', run: () => { bg.find(true); }, key: 'again', busy: bg.searching() || roof.busy || stop.on },
                { label: 'Page ' + (r.page + 1) + ' / ' + r.pages, run: () => list.next(1), key: 'pg', busy: r.pages < 2 },
            ]);
        };

        ctx.loop('MAIN', 8, async () => {
            bg.want();
            const t = ctx.theme(), cv = ctx.canvas(W, H).clear(t.bg);
            if (page === 0) drawColour(cv, t); else drawRoof(cv, t);
            G.frame(cv, t, ['Colour', 'Overhead'], page);
            await ui.image('MAIN_GFX', cv);
        });
        ctx.stop = () => { bg.cleanup(); };
    },
});
