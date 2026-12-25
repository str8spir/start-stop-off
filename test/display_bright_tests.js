'use strict';
/**
 * test/display_bright_tests.js - Display Brightness (probe): only 0x22 reads go out, and the answers are decoded.
 * Run: node test/display_bright_tests.js
 */
const assert = require('assert');
const path = require('path');
const { Probe, decodeInputs, decodeSensor, decodeDim, DIM_LEN, READ_ONLY_SID } = require(path.join(__dirname, '..', 'apps', 'display_bright', 'probe'));

// a dimming block as BimmerCode shows it on a G05: X2 = 1F C0
const DIM = [0x00, 0x10, 0x1F, 0xC0, 0x3F, 0xFF, 0x00, 0x20, 0x01, 0x00, 0x03, 0xFF,
    5, 2, 8, 10, 3, 60, 4, 20, 20, 100, 0, 15, 10, 1, 1, 0x00, 0x05, 20, 1, 0];
function fakeHu(addr) {
    const st = { sent: [], functional: [] };
    const answer = (target, data) => {
        const d = (data[0] << 8) | data[1];
        if (target === 0x60 && d === 0xF150) return [0x62, 0xF1, 0x50, 0x00, 0x22, 0x10];
        if (target !== addr) return null;
        if (d === 0xF150) return [0x62, 0xF1, 0x50, 0x00, 0x1A, 0x40];
        if (d === 0x4024) return [0x62, 0x40, 0x24, 0x03, 0xC1, 0xFE, 0x40, 0x10];
        if (d === 0x400A) return [0x62, 0x40, 0x0A, 0x01, 0x2C, 0x29, 0x00, 0x8C, 0x00, 0x00, 0x00];
        if (d === 0x4010) return [0x62, 0x40, 0x10].concat(DIM);
        return [0x7F, 0x22, 0x31];
    };
    const link = {
        available: true,
        async physical(target, sid, data) { st.sent.push([target, sid].concat(data)); return answer(target, data); },
        async functional(sid, data) {
            st.functional.push([sid].concat(data));
            return new Map([[0x12, [0x7F, 0x22, 0x31]], [addr, answer(addr, data)]]);
        },
    };
    return { link, st };
}

const tests = [];
const test = (n, f) => tests.push({ n, f });

test('read at 0x63: index, inputs, sensor, curve', async () => {
    const { link, st } = fakeHu(0x63);
    const s = await new Probe({ link }).read();
    assert.strictEqual(s.sgbd, '001A40');
    assert.strictEqual(s.kombiSgbd, '002210');
    assert.deepStrictEqual(s.inputs, { activation: 3, offsetPct: -50, wheelPct: 100, clusterSensorPct: 25, damping: 16 });
    assert.deepStrictEqual(s.sensor, { lux: 300, tempC: 41, volts: 14, driver: 0 });
    assert.strictEqual(s.dim.x2, 0x1FC0);
    assert.strictEqual(s.dim.minOffsetBrig, 20);
    assert.ok(st.sent.every((r) => r[1] === READ_ONLY_SID), 'only 0x22 goes out');
});

test('the curve block is 32 bytes', () => {
    assert.strictEqual(DIM_LEN, 32);
    assert.strictEqual(decodeDim(DIM.slice(0, 31)), null);
    assert.strictEqual(decodeDim(DIM).filtChangeSensitivity, 5);
});

test('invalid values read as null', () => {
    assert.deepStrictEqual(decodeInputs([0, 0x80, 0xFF, 0xFF, 0xFF]), { activation: 0, offsetPct: null, wheelPct: null, clusterSensorPct: null, damping: null });
    assert.strictEqual(decodeSensor([0, 0, 0x80, 0xFF, 0xFF, 0]).volts, null);
});

test('find moves to the unit that answers 4024', async () => {
    const { link, st } = fakeHu(0x5A);
    const s = await new Probe({ link }).find();
    assert.strictEqual(s.addr, 0x5A);
    assert.strictEqual(s.inputs.clusterSensorPct, 25);
    assert.ok(st.functional.every((r) => r[0] === 0x22));
    assert.ok(st.sent.every((r) => r[1] === 0x22));
});

test('no answer: reasons logged, nothing decoded', async () => {
    const { link } = fakeHu(0x99);
    const s = await new Probe({ link }).read();
    assert.strictEqual(s.inputs, null);
    assert.ok(s.lines.some((l) => /no answer/.test(l)));
});

test('send refuses a bad identifier', async () => {
    const { link } = fakeHu(0x63);
    await assert.rejects(new Probe({ link }).send(0x63, [0x40]));
});

test('live reads only 4024 and 400A', async () => {
    const { link, st } = fakeHu(0x63);
    const p = new Probe({ link });
    await p.live();
    assert.deepStrictEqual(st.sent.map((r) => r.slice(2).map((x) => x.toString(16).padStart(2, '0')).join('')), ['4024', '400a']);
});

test('built app (drawn screen, kit hu-stub): page draws without errors, boost ships off', async () => {
    const { kitPage } = require(path.join(__dirname, 'kit_page.js'));
    const p = await kitPage('display_bright');
    try {
        assert.strictEqual(p.errors.length, 0, p.errors.join('; '));
        assert.strictEqual(p.hu.settings.get('mode'), 'off', 'ships off');
        let page = await p.frame();
        assert.ok(/Car's own curve/.test(page) && /Boost off/.test(page), page);
        ['Cluster light sensor', 'Screen light sensor', 'Day / night', 'Day level 50 %'].forEach((k) => assert.ok(page.toLowerCase().indexOf(k.toLowerCase()) >= 0, k + ' in ' + page));
        await p.press('BTN_READ');
        await p.press('BTN_PAGE');
        page = await p.frame();
        assert.ok(/Cluster: look for a live brightness control/.test(page) && /Not scanned yet/.test(page), page);
        await p.press('BTN_PAGE');
        page = await p.frame();
        assert.ok(/Raw answers \(newest first\)/.test(page), page);
    } finally { p.done(); }
});

// ---- Day boost (boost.js) ----
const { Boost, boosted, looksBoosted } = require(path.join(__dirname, '..', 'apps', 'display_bright', 'boost'));
// Sorin's X5 45e, 2026-12-17 (the last 5 bytes were off-screen)
const CAR = [0x00, 0x00, 0x1F, 0xC0, 0x7F, 0x00, 0x01, 0x45, 0x27, 0x10, 0x7F, 0x00,
    0x0F, 0x0A, 0x01, 0x0A, 0x04, 0x80, 0x07, 0x01, 0x01, 0x64, 0x00, 0x0F, 0x05, 0x01, 0x01, 0x00, 0x00, 0x00, 0x01, 0x00];
function fakeScreen(o) {
    o = o || {};
    const st = { ram: CAR.slice(), sent: [], session: 1 };
    const link = {
        available: true,
        async physical(target, sid, data) {
            st.sent.push([target, sid].concat(data));
            if (target !== 0x63) return null;
            if (sid === 0x10) { st.session = data[0]; return [0x50, data[0]]; }
            if (sid === 0x22 && data[0] === 0x40 && data[1] === 0x10) return [0x62, 0x40, 0x10].concat(st.ram);
            if (sid === 0x2E) {
                if (o.needExtended && st.session !== 3) return [0x7F, 0x2E, 0x22];
                if (st.failNext) { st.failNext--; return [0x7F, 0x2E, 0x21]; }
                st.ram = data.slice(2); return [0x6E, 0x40, 0x10];
            }
            return [0x7F, sid, 0x31];
        },
    };
    return { link, st };
}
const settingsOf = (v) => ({ get: (k) => v[k] });
const writes = (st) => st.sent.filter((r) => r[1] === 0x2E);
const y = (b, i) => (b[i] << 8) | b[i + 1];

test('boosted raises only Y1 / Y2, never lowers, keeps every other byte', () => {
    const b = boosted(CAR, 50);
    assert.strictEqual(y(b, 6), 16256); assert.strictEqual(y(b, 8), 16256);
    assert.deepStrictEqual(b.slice(0, 6), CAR.slice(0, 6));
    assert.deepStrictEqual(b.slice(10), CAR.slice(10));
    const low = boosted(CAR, 20);
    assert.strictEqual(y(low, 6), 6502); assert.strictEqual(y(low, 8), 0x2710, 'Y2 stays the car\'s when that is higher');
    assert.strictEqual(y(boosted(CAR, 100), 8), 0x7F00);
});

test('mode off (the default): nothing is written, whatever day / night says', async () => {
    const { link, st } = fakeScreen();
    const b = new Boost({ link, settings: settingsOf({}) });
    await b.capture();
    await b.dayNight('day');
    await b.dayNight('night');
    assert.strictEqual(writes(st).length, 0);
    assert.strictEqual(b.state().mode, 'off');
});

test('auto: boost by day, the car\'s own block back at night and on an invalid signal', async () => {
    const { link, st } = fakeScreen();
    const b = new Boost({ link, settings: settingsOf({ mode: 'auto', dayLevel: '60' }) });
    await b.capture();
    await b.dayNight('day');
    assert.strictEqual(y(st.ram, 6), Math.round(0x7F00 * 0.6));
    assert.ok(b.state().on);
    await b.dayNight('day');
    assert.strictEqual(writes(st).length, 1, 'no second write for the same state');
    await b.dayNight('night');
    assert.deepStrictEqual(st.ram, CAR, 'night: exactly the car\'s own block');
    await b.dayNight('day'); await b.dayNight('invalid');
    assert.deepStrictEqual(st.ram, CAR);
    assert.ok(writes(st).every((r) => r[0] === 0x63 && r[2] === 0x40 && r[3] === 0x10 && r.length === 4 + 32), 'only 2E 4010 + 32 bytes at 0x63');
});

test('giveBack writes the car\'s own block when the app stops', async () => {
    const { link, st } = fakeScreen();
    const b = new Boost({ link, settings: settingsOf({ mode: 'always' }) });
    await b.capture(); await b.apply();
    assert.notDeepStrictEqual(st.ram, CAR);
    await b.giveBack();
    assert.deepStrictEqual(st.ram, CAR);
});

test('refused in the default session: once more in the extended session', async () => {
    const { link, st } = fakeScreen({ needExtended: true });
    const b = new Boost({ link, settings: settingsOf({ mode: 'always' }) });
    await b.capture(); await b.apply();
    assert.strictEqual(st.session, 3);
    assert.ok(b.state().on, b.state().last);
});

test('app restarted while boosted: the saved block is the car\'s own', async () => {
    const { link, st } = fakeScreen();
    let saved = null;
    const store = { load: () => saved, save: (v) => { saved = v; } };
    const b1 = new Boost({ link, settings: settingsOf({ mode: 'always', dayLevel: '80' }), store });
    await b1.capture(); await b1.apply();
    const b2 = new Boost({ link, settings: settingsOf({ mode: 'off' }), store });
    await b2.capture();
    assert.deepStrictEqual(b2.orig, CAR);
    await b2.apply();
    assert.deepStrictEqual(st.ram, CAR, 'off after a restart: the car\'s own back');
    assert.strictEqual(saved, null);
});

test('send refuses anything but 2E 4010 with 32 bytes', async () => {
    const { link } = fakeScreen();
    const b = new Boost({ link, settings: settingsOf({}) });
    await assert.rejects(b._send([0x40, 0x10, 1, 2]));
    await assert.rejects(b._send([0xD5, 0xC4].concat(CAR)));
});

// ---- Cluster hunt (cluster.js) ----
const { Cluster } = require(path.join(__dirname, '..', 'apps', 'display_bright', 'cluster'));
function fakeKombi() {
    const st = { sent: [], lux: 0x40 };
    const link = {
        available: true,
        async physical(target, sid, data) {
            st.sent.push([target, sid].concat(data));
            if (target !== 0x60) return null;
            const d = (data[0] << 8) | data[1];
            if (d === 0xF150) return [0x62, 0xF1, 0x50, 0x0F, 0x27, 0x10];
            if (d === 0x3000) return [0x62, 0x30, 0x00, 0x01, 0x02];
            if (d === 0x3005) return [0x62, 0x30, 0x05, 0x3F, 0x10];
            if (d === 0x4020) return [0x62, 0x40, 0x20, st.lux];
            if (d === 0xD5A0) return [0x62, 0xD5, 0xA0, 0x07];
            return [0x7F, 0x22, 0x31];
        },
    };
    return { link, st };
}

test('cluster: read, scan finds the identifiers that answer, reads only', async () => {
    const { link, st } = fakeKombi();
    const c = new Cluster({ link, ranges: [[0x4010, 0x4030], [0xD59F, 0xD5A1]] });
    await c.read();
    await c.scan();
    const s = c.state();
    assert.strictEqual(s.sgbd, '0F2710');
    assert.deepStrictEqual(s.coding['3005'], [0x3F, 0x10]);
    assert.deepStrictEqual(s.hits.map((h) => h.did), [0x4020, 0xD5A0]);
    assert.strictEqual(s.scan.done, 36); assert.ok(s.scan.finished);
    assert.ok(st.sent.every((r) => r[0] === 0x60 && r[1] === 0x22), 'only 22 at 0x60');
});

test('cluster: a hit whose answer changes is marked', async () => {
    const { link, st } = fakeKombi();
    const c = new Cluster({ link, ranges: [[0x4020, 0x4020], [0xD5A0, 0xD5A0]] });
    await c.scan();
    c.watch(true); c.watch(false);
    st.lux = 0x05;
    await c.refresh();
    const h = c.state().hits;
    assert.ok(h[0].changed && !h[1].changed);
    assert.ok(c.lines().some((l) => /CHANGED 4020: 05 \(was 40\)/.test(l)), c.lines().join('|'));
});

test('cluster: stop ends the scan; send refuses a bad identifier', async () => {
    const { link } = fakeKombi();
    const c = new Cluster({ link, ranges: [[0x4000, 0x40FF]] });
    const p = c.scan(); c.stop(); await p;
    assert.ok(c.state().scan.done < 256);
    await assert.rejects(c.send(0x10000));
});

test('auto: headlights on means the car\'s own curve, even if the signal says day', async () => {
    const { link, st } = fakeScreen();
    const b = new Boost({ link, settings: settingsOf({ mode: 'auto', dayLevel: '50' }) });
    await b.capture();
    await b.dayNight('day');
    assert.ok(b.state().on);
    await b.headlights(true);
    assert.deepStrictEqual(st.ram, CAR);
    await b.headlights(null);
    assert.ok(b.state().on, 'unknown lights: the signal decides');
});

test('a failed write-back is retried by check()', async () => {
    const { link, st } = fakeScreen();
    const b = new Boost({ link, settings: settingsOf({ mode: 'auto' }) });
    await b.capture();
    await b.dayNight('day');
    st.failNext = 1;
    await b.dayNight('night');
    assert.notDeepStrictEqual(st.ram, CAR, 'the write-back failed');
    await b.check();
    assert.deepStrictEqual(st.ram, CAR, 'check wrote the car\'s own curve');
    const n = writes(st).length;
    await b.check();
    assert.strictEqual(writes(st).length, n, 'nothing more once RAM is right');
});

test('a boosted curve in RAM with no note is never taken for the car\'s own', async () => {
    const { link, st } = fakeScreen();
    st.ram = boosted(CAR, 50);
    assert.ok(looksBoosted(st.ram) && !looksBoosted(CAR));
    const b = new Boost({ link, settings: settingsOf({ mode: 'off' }) });
    await b.capture();
    await b.apply();
    assert.deepStrictEqual(st.ram, CAR, 'BMW\'s G05 Y1 / Y2 back');
    let stock = null;
    const store = { load: () => null, save: () => {}, loadStock: () => stock, saveStock: (x) => { stock = x; } };
    const b2 = new Boost({ link, settings: settingsOf({ mode: 'off' }), store });
    await b2.capture();
    assert.deepStrictEqual(stock, CAR, 'the unboosted curve is kept as the stock copy');
});

test('no boost: check() sends nothing; a write left in doubt is still put right', async () => {
    const { link, st } = fakeScreen();
    const set = { mode: 'off' };
    const b = new Boost({ link, settings: { get: (k) => set[k], onChange() {} } });
    await b.capture();
    await b.apply();
    let n = st.sent.length;
    await b.check();
    assert.strictEqual(st.sent.length, n, 'boost off: nothing sent');
    set.mode = 'always';
    await b.apply();
    n = st.sent.length;
    await b.check();
    assert.ok(st.sent.length > n, 'boost on: still checked');
    // the car takes the boost but its answer is lost, then boost is switched off
    set.mode = 'off'; await b.apply();
    assert.deepStrictEqual(st.ram, CAR);
    const real = link.physical;
    link.physical = async (...a) => { const r = await real(...a); return a[1] === 0x2E ? null : r; };
    set.mode = 'always'; await b.apply();
    link.physical = real;
    assert.notDeepStrictEqual(st.ram, CAR);
    set.mode = 'off'; await b.apply();
    await b.check();
    assert.deepStrictEqual(st.ram, CAR, 'the car\'s own curve is back');
    n = st.sent.length;
    await b.check();
    assert.strictEqual(st.sent.length, n, 'and nothing more is sent');
});

(async () => {
    let fail = 0;
    for (const t of tests) {
        try { await t.f(); console.log('ok   ' + t.n); } catch (e) { fail++; console.log('FAIL ' + t.n + '\n     ' + (e && e.stack || e)); }
    }
    console.log(tests.length - fail + '/' + tests.length + ' passed');
    process.exit(fail ? 1 : 0);
})();
