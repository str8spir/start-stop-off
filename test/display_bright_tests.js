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

test('built app in hu_mock: screen fills without errors', async () => {
    const fs = require('fs');
    const os = require('os');
    const stage = path.join(__dirname, '..', 'dist', 'display_bright');
    if (!fs.existsSync(stage)) throw new Error('build first: python3 scripts/mgu_build.py --stub-sdk display_bright');
    const { headUnit } = require(path.join(__dirname, 'hu_mock.js'));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'display-bright-hu-'));
    const errors = [];
    const cells = {};
    const log = { info: () => {}, warn: () => {}, error: (...a) => errors.push(a.join(' ')), debug: () => {} };
    const hu = headUnit(stage, { live: true, dataDir, log });
    const orig = hu.ui.cells;
    hu.ui.cells = (name, row, obj) => { cells[name] = obj; return orig(name, row, obj); };
    hu.start();
    await new Promise((r) => setTimeout(r, 150));
    assert.strictEqual(errors.length, 0, errors.join('; '));
    assert.ok(cells.UNIT && /0x63/.test(cells.UNIT.Text1stRow), JSON.stringify(cells.UNIT));
    ['CLUSTER', 'SCREEN', 'USER', 'DAYNIGHT', 'CURVE', 'LOG'].forEach((k) => assert.ok(cells[k], k));
    hu.ui.comp('BTN_READ').emit('action', {});
    await new Promise((r) => setTimeout(r, 30));
    if (hu.ctx.stop) hu.ctx.stop();
});

(async () => {
    let fail = 0;
    for (const t of tests) {
        try { await t.f(); console.log('ok   ' + t.n); } catch (e) { fail++; console.log('FAIL ' + t.n + '\n     ' + (e && e.stack || e)); }
    }
    console.log(tests.length - fail + '/' + tests.length + ' passed');
    process.exit(fail ? 1 : 0);
})();
