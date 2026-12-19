'use strict';
/**
 * test/start_stop_tests.js - Start/Stop Off (apps/start_stop): the engine unit's 5F8E job, its gates and the
 * values it may send, against a simulated DME. Run: node test/start_stop_tests.js
 */
const assert = require('assert');
const path = require('path');
const { Msa, AutoOff, SUB_VALUES } = require(path.join(__dirname, '..', 'apps', 'start_stop', 'msa'));
const { KeepOn } = require(path.join(__dirname, '..', 'apps', 'start_stop', 'keep'));

/** The car's driving mode: set() is taken after a moment, like the car. */
function fakeFes(start) {
    const f = { mode: start, prev: undefined, asked: [], listeners: [], onChange(fn) { this.listeners.push(fn); },
        phev() { return /^PHEV_/.test(this.mode || ''); },
        change(m) { this.prev = this.mode; this.mode = m; this.listeners.forEach((fn) => fn(m)); },
        async set(m) { this.asked.push(m); setTimeout(() => this.change(m), 2); } };
    return f;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** A DME at 0x12 with MSA2_DEAK (5F8E). opts.needSession: 2E refused with 7F until 10 03; opts.no5F8E: 7F 22 31. */
function fakeDme(opts) {
    const o = opts || {};
    const st = { deak: 0, session: 1, sent: [] };
    const link = {
        available: true,
        async physical(target, sid, data) {
            st.sent.push([target, sid].concat(data));
            assert.strictEqual(target, 0x12, 'only the DME is addressed');
            if (sid === 0x22 && data[0] === 0xF1 && data[1] === 0x50) return [0x62, 0xF1, 0x50, 0x0F, 0x1B, 0x40];
            if (sid === 0x22 && data[0] === 0x5F && data[1] === 0x8E) return o.no5F8E ? [0x7F, 0x22, 0x31] : [0x62, 0x5F, 0x8E, st.deak];
            if (sid === 0x10) { st.session = data[0]; return [0x50, data[0], 0, 0x32, 0x01, 0xF4]; }
            if (sid === 0x2E && data[0] === 0x5F && data[1] === 0x8E) {
                if (o.nrc) return [0x7F, 0x2E, o.nrc];
                if (o.needSession && st.session !== 3) return [0x7F, 0x2E, 0x7F];
                if (o.ignore) return [0x6E, 0x5F, 0x8E];
                st.deak = data[2] === 0x07 ? 1 : 0;
                return [0x6E, 0x5F, 0x8E];
            }
            return [0x7F, sid, 0x11];
        },
    };
    return { link, st };
}
function settings(v) {
    const values = Object.assign({ armed: true, offAtStart: false }, v);
    return { get: (k) => values[k], set: (k, x) => { values[k] = x; }, values };
}
const writes = (st) => st.sent.filter((r) => r[1] === 0x2E);

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('identify is read-only: SGBD index and 5F8E', async () => {
    const { link, st } = fakeDme();
    const m = new Msa({ link, settings: settings({ armed: false }), speed: () => 0 });
    const s = await m.identify();
    assert.strictEqual(s.sgbd, '0F1B40');
    assert.strictEqual(s.supported, true);
    assert.strictEqual(s.off, false);
    assert.ok(st.sent.every((r) => r[1] === 0x22), 'only 22 reads');
});

test('not armed: nothing is written', async () => {
    const { link, st } = fakeDme();
    const m = new Msa({ link, settings: settings({ armed: false }), speed: () => 0 });
    await m.identify();
    await m.press('off'); await m.press('off');
    await m.press('normal');
    assert.strictEqual(writes(st).length, 0);
    assert.ok(/Not armed/.test(m.state().last));
});

test('off needs a second press within 6 s, then sends 2E 5F8E 07 and reads back', async () => {
    const { link, st } = fakeDme();
    let t = 1000;
    const m = new Msa({ link, settings: settings(), speed: () => 0, now: () => t });
    await m.identify();
    await m.press('off');
    assert.strictEqual(writes(st).length, 0, 'first press only asks');
    assert.strictEqual(m.state().pending, 'off');
    t += 7000;
    await m.press('off');
    assert.strictEqual(writes(st).length, 0, 'too late: asks again');
    t += 2000;
    await m.press('off');
    assert.deepStrictEqual(writes(st), [[0x12, 0x2E, 0x5F, 0x8E, 0x07]]);
    assert.strictEqual(m.state().off, true);
    assert.ok(/off until the ignition/.test(m.state().last));
});

test('back to normal sends 2E 5F8E 00 at once, at any speed', async () => {
    const { link, st } = fakeDme();
    let v = 0;
    const m = new Msa({ link, settings: settings(), speed: () => v });
    await m.identify();
    await m.press('off', { noConfirm: true });
    v = 80;
    await m.press('normal');
    assert.deepStrictEqual(writes(st).map((r) => r[4]), [0x07, 0x00]);
    assert.strictEqual(m.state().off, false);
});

test('off is refused while moving or with the speed unknown', async () => {
    for (const v of [25, undefined]) {
        const { link, st } = fakeDme();
        const m = new Msa({ link, settings: settings(), speed: () => v });
        await m.identify();
        await m.press('off', { noConfirm: true });
        assert.strictEqual(writes(st).length, 0);
        assert.ok(/stationary/.test(m.state().last));
    }
});

test('5F8E only in the extended session: 10 03, then read again', async () => {
    const { link, st } = fakeDme({ no5F8E: true });
    const orig = link.physical.bind(link);
    let session = 1;
    link.physical = async (t, sid, data) => {
        if (sid === 0x10) session = data[0];
        if (sid === 0x22 && data[0] === 0x5F && session === 3) { st.sent.push([t, sid].concat(data)); return [0x62, 0x5F, 0x8E, 0]; }
        return orig(t, sid, data);
    };
    const m = new Msa({ link, settings: settings(), speed: () => 0 });
    await m.identify();
    assert.strictEqual(m.state().supported, true);
    assert.strictEqual(m.state().off, false);
});

test('a DME without 5F8E is never written to', async () => {
    const { link, st } = fakeDme({ no5F8E: true });
    const m = new Msa({ link, settings: settings(), speed: () => 0 });
    await m.identify();
    assert.strictEqual(m.state().supported, false);
    await m.press('off', { noConfirm: true }); await m.press('normal');
    assert.strictEqual(writes(st).length, 0);
});

test('not in this session: 10 03, then the same write once more', async () => {
    const { link, st } = fakeDme({ needSession: true });
    const m = new Msa({ link, settings: settings(), speed: () => 0 });
    await m.identify();
    await m.press('off', { noConfirm: true });
    const seq = st.sent.filter((r) => r[1] !== 0x22).map((r) => r.slice(1).map((x) => x.toString(16)).join(' '));
    assert.deepStrictEqual(seq, ['2e 5f 8e 7', '10 3', '2e 5f 8e 7']);
    assert.strictEqual(m.state().off, true);
});

test('security access denied: reported, no unlock attempted', async () => {
    const { link, st } = fakeDme({ nrc: 0x33 });
    const m = new Msa({ link, settings: settings(), speed: () => 0 });
    await m.identify();
    await m.press('off', { noConfirm: true });
    assert.ok(st.sent.every((r) => r[1] !== 0x27), 'no 27 (security access)');
    assert.ok(/security access denied/.test(m.state().last));
});

test('accepted but no effect: the read-back says so', async () => {
    const { link } = fakeDme({ ignore: true });
    const m = new Msa({ link, settings: settings(), speed: () => 0 });
    await m.identify();
    await m.press('off', { noConfirm: true });
    assert.ok(/read-back says normal/.test(m.state().last));
});

test('never 08 (permanent): only 00 and 07 can be written', async () => {
    assert.deepStrictEqual(SUB_VALUES, [0x00, 0x07]);
    const { link, st } = fakeDme();
    const m = new Msa({ link, settings: settings(), speed: () => 0 });
    await m.identify();
    await assert.rejects(() => m.write(0x08), /not an allowed value/);
    await assert.rejects(() => m.press('permanent'), /unknown action/);
    assert.strictEqual(writes(st).length, 0);
});

test('off at every start: once per drive cycle, not after Back to normal', async () => {
    const { link, st } = fakeDme();
    const s = settings({ offAtStart: true });
    const m = new Msa({ link, settings: s, speed: () => 0 });
    const a = new AutoOff(m, s, null, { delayMs: 1 });
    a.state(5); a.state(8); a.state(10);
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(m.state().off, true);
    assert.strictEqual(writes(st).length, 1);
    a.userNormal(); await m.press('normal');
    a.state(10);
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(writes(st).length, 2, 'not again in the same cycle');
    st.deak = 0;                        // ignition off: the DME forgets
    a.state(5); a.state(10);
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(writes(st).length, 3, 'again in the next cycle');
    assert.strictEqual(m.state().off, true);
});

test('off at every start: nothing when not armed or the setting is off', async () => {
    for (const v of [{ armed: false, offAtStart: true }, { armed: true, offAtStart: false }]) {
        const { link, st } = fakeDme();
        const s = settings(v);
        const m = new Msa({ link, settings: s, speed: () => 0 });
        const a = new AutoOff(m, s, null, { delayMs: 1 });
        a.state(5); a.state(10);
        await new Promise((r) => setTimeout(r, 30));
        assert.strictEqual(writes(st).length, 0);
    }
});

test('keep the engine running: start/stop off + Battery Control at the start, previous mode back on Back to normal', async () => {
    const { link, st } = fakeDme();
    const s = settings({ keepOn: 'bc' });
    const fes = fakeFes('PHEV_HYBRID_ECO');
    const m = new Msa({ link, settings: s, speed: () => 0 });
    const k = new KeepOn({ msa: m, fes, settings: s, delayMs: 1, retryMs: 25 });
    k.state(5); k.state(8); k.state(10);
    await wait(40);
    assert.deepStrictEqual(writes(st).map((r) => r[4]), [0x07], 'start/stop off');
    assert.deepStrictEqual(fes.asked, ['PHEV_BATTERYCONTROL']);
    assert.strictEqual(fes.mode, 'PHEV_BATTERYCONTROL');
    await k.release();
    await wait(10);
    assert.strictEqual(fes.mode, 'PHEV_HYBRID_ECO', 'the mode from before');
    k.state(10);
    await wait(30);
    assert.strictEqual(fes.asked.length, 2, 'not again this drive');
});

test('keep the engine running: Sport; a mode the driver picks afterwards is left alone', async () => {
    const { link } = fakeDme();
    const s = settings({ keepOn: 'sport' });
    const fes = fakeFes('PHEV_HYBRID_STANDARD');
    const m = new Msa({ link, settings: s, speed: () => 0 });
    const k = new KeepOn({ msa: m, fes, settings: s, delayMs: 1, retryMs: 25 });
    k.state(5); k.state(10);
    await wait(40);
    assert.strictEqual(fes.mode, 'PHEV_SPORT_STANDARD');
    fes.change('PHEV_ELECTRIC_STANDARD');
    await wait(30);
    assert.strictEqual(fes.mode, 'PHEV_ELECTRIC_STANDARD');
    assert.deepStrictEqual(fes.asked, ['PHEV_SPORT_STANDARD']);
});

test('keep the engine running: nothing when not armed or the setting is off', async () => {
    for (const v of [{ armed: false, keepOn: 'bc' }, { armed: true, keepOn: 'off' }]) {
        const { link, st } = fakeDme();
        const s = settings(v);
        const fes = fakeFes('PHEV_HYBRID_STANDARD');
        const k = new KeepOn({ msa: new Msa({ link, settings: s, speed: () => 0 }), fes, settings: s, delayMs: 1, retryMs: 25 });
        k.state(5); k.state(10); k.now();
        await wait(30);
        assert.strictEqual(writes(st).length, 0);
        assert.strictEqual(fes.asked.length, 0);
    }
});

test('keep the engine running: switched on during a drive starts at once', async () => {
    const { link } = fakeDme();
    const s = settings({ keepOn: 'off' });
    const fes = fakeFes('PHEV_HYBRID_STANDARD');
    const k = new KeepOn({ msa: new Msa({ link, settings: s, speed: () => 0 }), fes, settings: s, delayMs: 1, retryMs: 25 });
    k.state(5); k.state(10);
    await wait(20);
    s.set('keepOn', 'bc'); k.now();
    await wait(30);
    assert.strictEqual(fes.mode, 'PHEV_BATTERYCONTROL');
});

test('built app (drawn screen, kit hu-stub): page draws, buttons send nothing while not armed', async () => {
    const fs = require('fs');
    const os = require('os');
    const stage = path.join(__dirname, '..', 'dist', 'start_stop');
    if (!fs.existsSync(stage)) throw new Error('build first: python3 scripts/mgu_build.py --stub-sdk start_stop');
    const kitDir = path.join(stage, 'source', 'javascript', 'kit');
    // every text the page draws, from the kit's recorder (the same module the app loads)
    const { Recorder } = require(path.join(kitDir, 'record'));
    let drawn = [];
    const text = Recorder.prototype.text;
    Recorder.prototype.text = function (s) { drawn.push(String(s)); return text.apply(this, arguments); };
    const { headUnit } = require(path.join(__dirname, '..', 'kit', 'tools', 'hu-stub.js'));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'start-stop-hu-'));
    const errors = [];
    const log = { info: () => {}, warn: () => {}, error: (...a) => errors.push(a.join(' ')), debug: () => {} };
    const hu = headUnit(stage, { dataDir, fresh: true, log, image: () => {} });
    hu.start();
    await new Promise((r) => setTimeout(r, 200));
    const frame = async () => { drawn = []; await hu.loopFn(); return drawn.join(' | '); };
    try {
        assert.strictEqual(errors.length, 0, errors.join('; '));
        assert.strictEqual(hu.settings.get('armed'), false, 'ships disarmed');
        let page = await frame();
        assert.ok(/Unknown: press Read status/.test(page), page);
        assert.ok(/Not armed/.test(page), page);
        await hu.handlers.BTN_OFF({});
        await new Promise((r) => setTimeout(r, 30));
        page = await frame();
        assert.ok(/Not armed/.test(page), page);
        assert.ok(['BTN_OFF', 'BTN_NORMAL', 'BTN_READ'].every((b) => typeof hu.handlers[b] === 'function'), 'bar buttons wired (software path)');
    } finally {
        Recorder.prototype.text = text;
    }
});

(async () => {
    let failed = 0;
    for (const t of tests) {
        try { await t.fn(); console.log('ok   ' + t.name); } catch (e) { failed++; console.log('FAIL ' + t.name + '\n     ' + (e && e.stack || e)); }
    }
    console.log(tests.length - failed + '/' + tests.length + ' start_stop tests passed');
    process.exit(failed ? 1 : 0);
})();
