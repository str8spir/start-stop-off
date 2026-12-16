'use strict';
/**
 * test/ride_height_tests.js - Ride Height (probe): only 0x22 reads go out, and the answers are decoded.
 * Run: node test/ride_height_tests.js
 */
const assert = require('assert');
const path = require('path');
const { Probe, decodeHeights, decodeLevel, READ_ONLY_SID } = require(path.join(__dirname, '..', 'apps', 'ride_height', 'probe'));

const fl = (x) => { const b = Buffer.alloc(4); b.writeFloatBE(x, 0); return Array.from(b); };
function fakeVdp(addr) {
    const st = { sent: [], functional: [] };
    const answer = (target, data) => {
        if (target !== addr) return null;
        const d = (data[0] << 8) | data[1];
        if (d === 0xF150) return [0x62, 0xF1, 0x50, 0x00, 0x1B, 0x07];
        if (d === 0xD8EC) return [0x62, 0xD8, 0xEC, 0x00, 0x08];
        if (d === 0xDC05) return [0x62, 0xDC, 0x05].concat(fl(0.412), fl(0.414), fl(0.431), fl(0.429));
        if (d === 0xDC06) return [0x62, 0xDC, 0x06, 0, 0, 0, 0, 0, 0, 0, 0];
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

test('read at 0x76: variant, level, heights, sensors', async () => {
    const { link, st } = fakeVdp(0x76);
    const s = await new Probe({ link }).read();
    assert.strictEqual(s.sgbd, '001B07');
    assert.strictEqual(s.level.name, 'standard');
    assert.deepStrictEqual(s.heights, [412, 414, 431, 429]);
    assert.deepStrictEqual(s.sensors, ['OK', 'OK', 'OK', 'OK']);
    assert.ok(st.sent.every((r) => r[1] === READ_ONLY_SID), 'only 0x22 goes out');
});

test('find moves to the unit that answers D8EC', async () => {
    const { link, st } = fakeVdp(0x2B);
    const p = new Probe({ link });
    const s = await p.find();
    assert.strictEqual(s.addr, 0x2B);
    assert.strictEqual(s.level.name, 'standard');
    assert.ok(st.functional.every((r) => r[0] === 0x22));
    assert.ok(st.sent.every((r) => r[1] === 0x22));
});

test('no unit at 0x76: reasons shown, nothing decoded', async () => {
    const { link } = fakeVdp(0x99);
    const s = await new Probe({ link }).read();
    assert.strictEqual(s.level, null);
    assert.ok(s.lines.some((l) => /no answer/.test(l)));
});

test('send() refuses anything but a 2-byte read', async () => {
    const { link } = fakeVdp(0x76);
    const p = new Probe({ link });
    await assert.rejects(() => p.send(0x76, [0xDC, 0x11, 0x00, 0x02]));
    const src = require('fs').readFileSync(path.join(__dirname, '..', 'apps', 'ride_height', 'probe.js'), 'utf8');
    assert.ok(!/0x2E|0x31,|0x2F/.test(src.replace(/^\s*\*.*$/gm, '')), 'no write service in the code');
});

test('level refused: the reason is kept for the screen; live() reads only', async () => {
    const { link, st } = fakeVdp(0x76);
    const orig = link.physical;
    link.physical = async (t, sid, d) => (d[0] === 0xD8 ? (st.sent.push([t, sid].concat(d)), [0x7F, 0x22, 0x31]) : orig(t, sid, d));
    const p = new Probe({ link });
    await p.read();
    assert.strictEqual(p.state().levelNote, 'refused: not on this unit');
    const s = await p.live();
    assert.deepStrictEqual(s.heights, [412, 414, 431, 429]);
    assert.ok(s.liveAt > 0);
    assert.ok(st.sent.every((r) => r[1] === 0x22));
});

test('decoders', () => {
    assert.strictEqual(decodeLevel([0x00, 0x02]).name, 'low');
    assert.strictEqual(decodeLevel([0x00, 0x10]).name, 'high');
    assert.deepStrictEqual(decodeHeights([].concat(fl(412), fl(1), fl(2), fl(3))), [412, 1, 2, 3]);
    assert.strictEqual(decodeHeights([1, 2]), null);
});

test('built app in hu_mock: screen fills without errors', async () => {
    const fs = require('fs');
    const os = require('os');
    const stage = path.join(__dirname, '..', 'dist', 'ride_height');
    if (!fs.existsSync(stage)) throw new Error('build first: python3 scripts/mgu_build.py --stub-sdk ride_height');
    const { headUnit } = require(path.join(__dirname, 'hu_mock.js'));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ride-height-hu-'));
    const errors = [];
    const cells = {};
    const log = { info: () => {}, warn: () => {}, error: (...a) => errors.push(a.join(' ')), debug: () => {} };
    const hu = headUnit(stage, { live: true, dataDir, log });
    const orig = hu.ui.cells;
    hu.ui.cells = (name, row, obj) => { cells[name] = obj; return orig(name, row, obj); };
    hu.start();
    await new Promise((r) => setTimeout(r, 150));
    assert.strictEqual(errors.length, 0, errors.join('; '));
    assert.ok(cells.UNIT && /0x76/.test(cells.UNIT.Text1stRow), JSON.stringify(cells.UNIT));
    assert.ok(cells.LEVEL && cells.FRONT && cells.REAR && cells.LOG);
    hu.ui.comp('BTN_READ').emit('action', {});
    await new Promise((r) => setTimeout(r, 30));
    if (hu.ctx.stop) hu.ctx.stop();
});

(async () => {
    let failed = 0;
    for (const t of tests) {
        try { await t.f(); console.log('ok   ' + t.n); } catch (e) { failed++; console.log('FAIL ' + t.n + '\n     ' + (e && e.stack || e)); }
    }
    console.log(failed ? failed + ' failed' : 'all ' + tests.length + ' passed');
    process.exit(failed ? 1 : 0);
})();
