'use strict';
/**
 * test/cabin_light_tests.js - Cabin Light (apps/cabin_light): the colour for each driving mode, what is written to the
 * body module and when, and the overhead check, against a simulated BDC. Run: node test/cabin_light_tests.js
 */
const assert = require('assert');
const path = require('path');
const { kitPage } = require('./kit_page');
const APP = path.join(__dirname, '..', 'apps', 'cabin_light');
const { Colours, profileOf, clean, stepBright } = require(path.join(APP, 'colours'));
const { Roof, roofLights, unnamed, parseUnit, unitWords } = require(path.join(APP, 'roof'));
const { Overhead, nearest, slotOf } = require(path.join(APP, 'overhead'));
const { Lights } = require(path.join(APP, 'lib', 'upstream', 'lights'));

const log = { info: () => {}, warn: () => {}, error: () => {} };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const RED = { rgb: [255, 0, 0], bright: 75 }, BLUE = { rgb: [0, 50, 255], bright: 50 };

/** A BDC_G05 at 0x40 with these light places on its two buses (26 records of 10 bytes each). */
function fakeBdc(places) {
    const sent = [];
    const status = (locs) => { const b = []; for (let i = 0; i < 26; i++) b.push.apply(b, locs[i] ? [locs[i], 0, 0, 200, 50, 0, 0, 0, 0, 0] : [0xff, 0, 0, 0, 0, 0, 0, 0, 0, 0]); return b; };
    const diag = {
        available: true,
        async functional() { return new Map(); },
        async physical(at, sid, d) {
            sent.push([at, sid].concat(d));
            if (sid === 0x22 && d[0] === 0xf1) return [0x62, 0xf1, 0x50, 0x0f, 0x26, 0x80];
            if (sid === 0x22 && d[0] === 0xda) return [0x62, 0xda, 0x5f].concat(status(places[0]));
            if (sid === 0x22 && d[0] === 0xe3 && d[1] === 0xd1) return [0x62, 0xe3, 0xd1].concat(status(places[1]));
            if (sid === 0x2e) return [0x6e, d[0], d[1]];
            if (sid === 0x31) return d[3] === 0 ? [0x71, 1, 0xa6, 0x21, 1, 1, 0, 1, 0, 0, 1, 0, 0, 0xfd, 0xfd, 0xfd]
                : d[3] === 1 ? [0x71, 1, 0xa6, 0x21, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xfd, 0xfd, 0xfd] : [0x7f, 0x31, 0x31];
            return [0x7f, sid, 0x11];
        },
    };
    return { diag, sent, writes: () => sent.filter((r) => r[1] === 0x2e) };
}
function settings(v) { const values = Object.assign({ nightLevel: '50' }, v); return { values, get: (k) => values[k], set: (k, x) => { values[k] = x; } }; }
async function rig(places, v) {
    const bdc = fakeBdc(places || [[0x01, 0x05], [0x15, 0x35]]);
    const lights = new Lights({ diag: bdc.diag, log, checkMs: 5 });
    const s = settings(v), colours = new Colours({ settings: s, lights, log, previewMs: 60 });
    await lights.find();
    return { bdc, lights, colours, s, done() { colours.stop(); lights.stop(); } };
}

const tests = [], test = (n, f) => tests.push({ n, f });

test('driving modes: names and wire numbers', () => {
    [['PHEV_ELECTRIC_STANDARD', 'electric'], [21, 'electric'], ['PHEV_HYBRID_ECO', 'hybrid'], ['PHEV_BATTERYCONTROL', 'hybrid'], [22, 'hybrid'],
        ['PHEV_SPORT_PLUS', 'sport'], [15, 'sport'], ['BOOST', 'sport'], ['ADAPTIVE', 'always'], ['SIGNAL_UNBEFUELLT', null], [undefined, null], [0, null]]
        .forEach((x) => assert.strictEqual(profileOf(x[0]), x[1], String(x[0])));
});
test('a damaged saved colour is no colour', () => {
    assert.strictEqual(clean({ rgb: [1, 'x', 3] }), null);
    assert.deepStrictEqual(clean({ rgb: [300, -4, 7], bright: 1 }), { rgb: [255, 0, 7], bright: 5 });
});
test('brightness: 5 % a press, 5 to 100, an odd value to the next step', () => {
    assert.deepStrictEqual([[50, 5], [50, -5], [100, 5], [95, 5], [5, -5], [52, 5], [52, -5]].map((x) => stepBright(x[0], x[1])), [55, 45, 100, 100, 5, 55, 50]);
});
test('nothing picked: nothing is written', async () => {
    const r = await rig(); r.colours.apply(); r.colours.mode(15); await wait(30);
    assert.strictEqual(r.bdc.writes().length, 0); r.done();
});
test('one colour: one write a bus (every light, the roof too), then once more', async () => {
    const r = await rig(); r.colours.set('always', RED); await wait(60);
    const w = r.bdc.writes();
    assert.deepStrictEqual(w[0], [0x40, 0x2e, 0xda, 0x5e, 0, 1, 75, 254, 0, 0, 60]);
    assert.deepStrictEqual(w[1], [0x40, 0x2e, 0xe3, 0xd1, 0, 1, 75, 254, 0, 0, 60]);
    assert.strictEqual(w.length, 4); r.done();
});
test('the driving mode picks its colour; one without falls back to Always; car: handed back', async () => {
    const r = await rig(null, { colours: { always: RED, sport: BLUE, electric: 'car' } });
    r.colours.apply(); await wait(30);
    r.colours.mode('PHEV_SPORT_STANDARD'); await wait(30);
    assert.deepStrictEqual(r.lights.scene.upper, BLUE);
    r.colours.mode('PHEV_HYBRID_STANDARD'); await wait(30);
    assert.deepStrictEqual(r.lights.scene.upper, RED);
    r.colours.mode('PHEV_ELECTRIC_STANDARD'); await wait(40);
    assert.strictEqual(r.lights.scene, null);
    assert.deepStrictEqual(r.bdc.writes().pop().slice(4), [0, 0, 0, 0, 0, 0, 0]); r.done();
});
test('a profile not in use is shown for a moment, then the one in use again', async () => {
    const r = await rig(null, { colours: { always: RED } });
    r.colours.apply(); r.colours.mode(17);
    r.colours.set('sport', BLUE);
    assert.strictEqual(r.colours.previewing(), 'sport'); assert.deepStrictEqual(r.lights.scene.upper, BLUE);
    await wait(90);
    assert.strictEqual(r.colours.previewing(), null); assert.deepStrictEqual(r.lights.scene.upper, RED); r.done();
});
test('the car left: handed back and silent, a mode change writes nothing; back in: the colour again', async () => {
    const r = await rig(null, { colours: { always: RED, sport: BLUE } });
    r.colours.apply(); await wait(40);
    r.colours.away(true); await wait(60);
    const n = r.bdc.writes().length;
    r.colours.mode(15); await wait(40);
    assert.strictEqual(r.bdc.writes().length, n);
    r.colours.away(false); await wait(30);
    assert.deepStrictEqual(r.lights.scene.upper, BLUE); r.done();
});
test('night: dimmer, by the setting', async () => {
    const r = await rig(null, { colours: { always: { rgb: [255, 0, 0], bright: 100 } }, nightLevel: '30' });
    r.colours.night(true); r.colours.apply(); await wait(30);
    assert.strictEqual(r.bdc.writes()[0][6], 30); r.done();
});
test('roof: the coloured lights by place, and unnamed ones', async () => {
    const r = await rig([[0x01, 0x35, 0x3d], [0x15, 0x7a]]);
    assert.deepStrictEqual(roofLights(r.lights.lights).map((l) => l.name), ['Sunroof front left', 'Light blade left']);
    assert.strictEqual(unnamed(r.lights.lights).length, 1); r.done();
});
test('overhead check: asks the five lamp units for their status, writes nothing', async () => {
    const r = await rig(); const before = r.bdc.sent.length;
    const u = await new Roof({ diag: r.bdc.diag, lights: r.lights, log }).check();
    assert.ok(r.bdc.sent.slice(before).every((x) => x[1] === 0x31 && x[2] === 1 && x[3] === 0xa6 && x[4] === 0x21 && x.length === 6));
    assert.strictEqual(unitWords(u[0]), 'reading lamps + cabin lamp, on now: reading left, ambient');
    assert.strictEqual(unitWords(u[1]), 'not fitted');
    assert.ok(/refused/.test(unitWords(u[2])));
    assert.strictEqual(parseUnit([0x7f, 0x31, 0x31]), null);
    assert.strictEqual(r.lights.held, false); r.done();
});
// ---- the small lights next to the reading lamps (overhead.js) ----
const BMW = { 1: [144, 224, 144], 2: [215, 110, 20], 3: [147, 26, 1], 4: [0, 32, 254], 5: [16, 254, 50], 6: [120, 60, 254] };
/** A car whose menu has the colours 1-6: a set is taken after a moment, and the footwells show it. */
async function menuCar(saved) {
    const r = await rig([[0x05], [0x01, 0x15]]);
    const st = { slot: 2, sets: [], saved: saved || null, handlers: null }, phys = r.bdc.diag.physical;
    r.bdc.diag.physical = async (at, sid, d, ...x) => {
        const a = await phys(at, sid, d, ...x);
        if (sid === 0x22 && d[0] === 0xe3 && d[1] === 0xd1) { const c = BMW[st.slot]; a[4] = c[2]; a[5] = c[1]; a[6] = c[0]; }
        return a;
    };
    const say = () => st.handlers.statusAmbientLightInteriorColour({ statusMenuAmbientePanoramicRoofInteriorLighting: 'FARBAUSWAHL_' + st.slot });
    const signals = {
        async watch(i, n, h) { st.handlers = h; setTimeout(say, 1); return { proxy: {}, shutdown() {} }; },
        async set(p, f, v) { const n = slotOf(v.controlMenuAmbientePanoramicRoofInteriorLighting); st.sets.push(n); if (BMW[n]) { st.slot = n; setTimeout(say, 2); } },
    };
    const o = new Overhead({ signals, diag: r.bdc.diag, lights: r.lights, log, gapMs: 0, settleMs: 5, takeMs: 100,
        store: { load: () => st.saved, save: (v) => { st.saved = JSON.parse(JSON.stringify(v)); } } });
    r.colours.overhead = o; o.onLearned = () => r.colours.again();
    await o.start(); await wait(10);
    return Object.assign(r, { o, st, menu(n) { st.slot = n; say(); }, end() { o.stop(); r.done(); } });
}
test('overhead: nothing set before the colours are learned', async () => {
    const r = await menuCar(); r.colours.set('always', RED); await wait(30);
    assert.deepStrictEqual(r.st.sets, []); r.end();
});
test('overhead: learns the menu colours from the footwells, puts the driver\'s own back', async () => {
    const r = await menuCar(); await r.o.learn(); await wait(20);
    assert.deepStrictEqual(r.o.map, BMW); assert.strictEqual(r.st.slot, 2); assert.strictEqual(r.o.own, 2);
    assert.strictEqual(r.lights.held, false); r.end();
});
test('overhead: learning stopped keeps what was known and puts the colour back', async () => {
    const r = await menuCar({ map: { 4: [0, 32, 254] }, own: 2 }); const p = r.o.learn(); await wait(40); r.o.cancel(); await p;
    assert.deepStrictEqual(Object.keys(r.o.map), ['4']); assert.strictEqual(r.st.slot, 2); r.end();
});
test('overhead: closest colour with the look; one picked by hand wins; the car\'s own puts the driver\'s back', async () => {
    const r = await menuCar({ map: BMW, own: 2 });
    r.colours.set('always', BLUE); await wait(20); assert.strictEqual(r.st.slot, 4);
    r.o.pick('always', 6); await wait(20); assert.strictEqual(r.st.slot, 6);
    r.o.pick('always', null); await wait(20); assert.strictEqual(r.st.slot, 4);
    r.colours.set('always', null); await wait(20); assert.strictEqual(r.st.slot, 2);
    r.menu(5); assert.strictEqual(r.o.own, 5); r.end();
});
test('overhead: after a restart our menu colour is not taken for the driver\'s own', async () => {
    const r = await menuCar({ map: BMW, own: 5, ours: 2 }); assert.strictEqual(r.o.own, 5);
    r.colours.apply(); r.colours.set('always', 'car'); await wait(20); assert.strictEqual(r.st.slot, 5); r.end();
});
test('overhead: the car left, a mode change sets nothing', async () => {
    const r = await menuCar({ map: BMW, own: 2 }); r.colours.set('sport', RED); r.colours.away(true); await wait(20);
    const n = r.st.sets.length; r.colours.mode(15); await wait(20); assert.strictEqual(r.st.sets.length, n); r.end();
});
test('closest colour: red to orange, cyan to blue or green, violet to lilac, warm white to bronze', () => {
    assert.strictEqual(nearest(BMW, [255, 0, 0]), 3); assert.strictEqual(nearest(BMW, [110, 40, 255]), 6);
    assert.strictEqual(nearest(BMW, [255, 255, 255]), 1); assert.strictEqual(nearest(BMW, [255, 130, 0]), 2);
    assert.strictEqual(nearest({}, [1, 2, 3]), null);
});
test('the built page draws, with nothing picked', async () => {
    const p = await kitPage('cabin_light');
    const text = await p.frame();
    ['Electric', 'Hybrid', 'Sport', 'Same as Always', 'Violet', 'Brightness'].forEach((w) => assert.ok(text.indexOf(w) >= 0, w + ' in: ' + text));
    assert.deepStrictEqual(p.errors, []); p.done();
});

(async () => {
    let fail = 0;
    for (const t of tests) {
        try { await t.f(); console.log('ok   ' + t.n); } catch (e) { fail++; console.log('FAIL ' + t.n + '\n     ' + (e && e.stack || e)); }
    }
    console.log(tests.length - fail + '/' + tests.length + ' passed');
    process.exit(fail ? 1 : 0);
})();
