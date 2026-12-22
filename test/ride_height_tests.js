'use strict';
/**
 * test/ride_height_tests.js - Ride Height (probe): only 0x22 reads go out, and the answers are decoded.
 * Run: node test/ride_height_tests.js
 */
const assert = require('assert');
const path = require('path');
const { Height, levelFromHeights, ALLOWED } = require(path.join(__dirname, '..', 'apps', 'ride_height', 'height'));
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

function vdpWithWrite(opts) {
    const o = opts || {};
    const { link, st } = fakeVdp(0x76);
    st.session = 1; st.writes = [];
    const orig = link.physical;
    link.physical = async (t, sid, d) => {
        if (sid === 0x22) return orig(t, sid, d);
        st.sent.push([t, sid].concat(d));
        if (sid === 0x10) { st.session = d[0]; return [0x50, d[0]]; }
        if (sid === 0x2E) {
            if (o.nrc) return [0x7F, 0x2E, o.nrc];
            if (o.needSession && st.session !== 3) return [0x7F, 0x2E, 0x7F];
            st.writes.push(d.slice()); return [0x6E, 0xDC, 0x11];
        }
        return [0x7F, sid, 0x11];
    };
    return { link, st };
}
const sets = (v) => { const x = Object.assign({ armed: true }, v); return { get: (k) => x[k], set: (k, y) => { x[k] = y; } }; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('height: needs armed, heights read, stationary and a second press', async () => {
    const { link, st } = vdpWithWrite();
    const probe = new Probe({ link });
    let speed = 0;
    const h = new Height({ link, probe, settings: sets({ armed: false }), speed: () => speed });
    await h.press('low'); await h.press('low');
    assert.ok(/Not armed/.test(h.state().last));
    h.settings = sets();
    await h.press('low');
    assert.ok(/Read the heights/.test(h.state().last));
    await probe.read();
    speed = 20; await h.press('low'); assert.ok(/stationary/.test(h.state().last));
    speed = undefined; await h.press('low'); assert.ok(/Speed unknown/.test(h.state().last));
    speed = 0;
    await h.press('low');
    assert.strictEqual(st.writes.length, 0, 'first press sends nothing');
    assert.ok(/again/.test(h.state().last));
    await h.press('low');
    assert.deepStrictEqual(st.writes, [[0xDC, 0x11, 0x00, 0x02]]);
    assert.strictEqual(h.state().held, 'low');
});

test('height: only the three DC11 values, never anything else written', async () => {
    const { link } = vdpWithWrite();
    const h = new Height({ link, probe: new Probe({ link }), settings: sets() });
    await assert.rejects(() => h.write(0x0004));
    await assert.rejects(() => h.write(0x0020));
    assert.deepStrictEqual(ALLOWED, [0x0002, 0x0008, 0x0010]);
    const src = require('fs').readFileSync(path.join(__dirname, '..', 'apps', 'ride_height', 'height.js'), 'utf8').replace(/^\s*\*.*$/gm, '');
    assert.ok(!/0x27|0x31,|0x2F|0xDC, 0x2|0xDB|0x40, 0x20/.test(src), 'no other job in the code');
});

test('height: 7F -> 10 03 then once more; NRC 22 explained', async () => {
    const a = vdpWithWrite({ needSession: true });
    const pa = new Probe({ link: a.link }); await pa.read();
    const h = new Height({ link: a.link, probe: pa, settings: sets(), speed: () => 0 });
    await h.press('high'); await h.press('high');
    assert.deepStrictEqual(a.st.writes, [[0xDC, 0x11, 0x00, 0x10]]);
    const b = vdpWithWrite({ nrc: 0x22 });
    const pb = new Probe({ link: b.link }); await pb.read();
    const h2 = new Height({ link: b.link, probe: pb, settings: sets(), speed: () => 0 });
    await h2.press('low'); await h2.press('low');
    assert.ok(/conditions not correct.*doors/.test(h2.state().last), h2.state().last);
    assert.strictEqual(h2.state().held, null);
});

test('height: car moving after Low sends Normal once by itself', async () => {
    const { link, st } = vdpWithWrite();
    const probe = new Probe({ link }); await probe.read();
    const h = new Height({ link, probe, settings: sets(), speed: () => 0 });
    await h.press('low'); await h.press('low');
    h.speedNow(5); await wait(5);
    assert.strictEqual(st.writes.length, 1);
    h.speedNow(25); await wait(5);
    h.speedNow(30); await wait(5);
    assert.deepStrictEqual(st.writes[1], [0xDC, 0x11, 0x00, 0x08]);
    assert.strictEqual(st.writes.length, 2);
    assert.ok(/moving/.test(h.state().last));
});

test('height: general reject (NRC 10) -> 10 03 and once more', async () => {
    const { link, st } = vdpWithWrite();
    let n = 0;
    const orig = link.physical;
    link.physical = async (t, sid, d) => {
        if (sid === 0x2E && n++ === 0) { st.sent.push([t, sid].concat(d)); return [0x7F, 0x2E, 0x10]; }
        return orig(t, sid, d);
    };
    const probe = new Probe({ link }); await probe.read();
    const h = new Height({ link, probe, settings: sets(), speed: () => 0 });
    await h.press('normal'); await h.press('normal');
    assert.ok(st.sent.some((r) => r[1] === 0x10 && r[2] === 0x03));
    assert.deepStrictEqual(st.writes, [[0xDC, 0x11, 0x00, 0x08]]);
});

test('catalog search finds level interfaces, skips battery / fuel levels', () => {
    const fs = require('fs'); const os = require('os');
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cat-')), 'c.json');
    fs.writeFileSync(f, JSON.stringify({ interfaces: {
        'de.bmw.infotainment.vehicle.CDS': { fields: { statusVehicleLevel: {}, statusFuelLevel: {}, statusBatteryLevel: {} }, methods: [{ name: 'ctrlLevelControl' }] },
        'de.bmw.chassis.LevelControl': { fields: {} },
        'de.bmw.media.Player': { fields: { volume: {} } } } }));
    const r = require(path.join(__dirname, '..', 'apps', 'ride_height', 'catalog')).search(f);
    assert.ok(r.ok);
    assert.strictEqual(r.strong, 3);
    assert.ok(/Level/.test(r.hits[0]));
    assert.deepStrictEqual(r.hits.slice().sort(), ['vehicle.CDS.ctrlLevelControl (method)', 'vehicle.CDS.statusVehicleLevel (field)', 'de.bmw.chassis.LevelControl (interface)'].sort());
});

test('recorder keeps changes only, stops cleanly', async () => {
    const { Recorder } = require(path.join(__dirname, '..', 'apps', 'ride_height', 'recorder'));
    let h = null, shut = 0;
    const signals = { async watch(iface, inst, handlers) { assert.strictEqual(iface, 'de.bmw.chassis.VehicleModel'); h = handlers.StatusLevelControlSystemVehicle2_2; return { shutdown: async () => { shut++; } }; } };
    const r = new Recorder({ signals, instances: () => ['1'] });
    await r.start();
    h({ level: 3 }); h({ level: 3 }); h({ level: 2 });
    assert.strictEqual(r.entries.length, 2);
    assert.deepStrictEqual(r.entries[1].changes, ['level 3->2']);
    await r.stop();
    assert.strictEqual(shut, 1);
    assert.ok(/2 values/.test(r.note));
});

test('inspect lists every member of an interface', () => {
    const fs = require('fs'); const os = require('os');
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cat-')), 'c.json');
    fs.writeFileSync(f, JSON.stringify({ interfaces: { 'de.bmw.chassis.LevelControl': { fields: { conditionLevelChange: { notifier: {} } }, methods: [{ name: 'requestLevel', in: [{ name: 'level', type: 'uint8' }] }] } },
        instanceIDs: { 'de.bmw.chassis.LevelControl': { 1: 1 } } }));
    const r = require(path.join(__dirname, '..', 'apps', 'ride_height', 'catalog')).inspect('de.bmw.chassis.LevelControl', f);
    assert.ok(r.ok);
    assert.deepStrictEqual(r.members.map((m) => m.name), ['conditionLevelChange', 'requestLevel']);
    assert.deepStrictEqual(r.instances, ['1']);
});

test('types follows dataRefs to their definitions', () => {
    const fs = require('fs'); const os = require('os');
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cat-')), 'c.json');
    fs.writeFileSync(f, JSON.stringify({ interfaces: { 'de.bmw.chassis.LevelControl': { fields: { controlLevelChange: { dataRef: 'de.bmw.chassistypes.ChassisTypes.ControlLevelChangeWrapper', getter: { id: 0 }, setter: { id: 1 } } } } },
        dataTypes: { 'de.bmw.chassistypes.ChassisTypes.ControlLevelChangeWrapper': { members: [{ name: 'target', dataRef: 'de.bmw.chassistypes.ChassisTypes.Level' }] },
            'de.bmw.chassistypes.ChassisTypes.Level': { enum: { LOW: 1, NORMAL: 2 } } } }));
    const cat = require(path.join(__dirname, '..', 'apps', 'ride_height', 'catalog'));
    const m = cat.inspect('de.bmw.chassis.LevelControl', f).members[0];
    const refs = cat.refsOf(m.def);
    assert.deepStrictEqual(refs, ['de.bmw.chassistypes.ChassisTypes.ControlLevelChangeWrapper']);
    const t = cat.types(refs, f);
    assert.deepStrictEqual(t.map((x) => x.name.split('.').pop()), ['ControlLevelChangeWrapper', 'Level']);
    assert.ok(t[1].def.enum);
});

test('full text (kit/ours/textpage) wraps long text and pages it, nothing lost', () => {
    const { TextPage } = require(path.join(__dirname, '..', 'kit', 'ours', 'textpage'));
    const { Recorder } = require(path.join(__dirname, '..', 'kit', 'runtime', 'record'));
    const cv = new Recorder(1600, 520);
    const tp = new TextPage();
    const long = JSON.stringify({ dataRef: 'de.bmw.chassistypes.ChassisTypes.ControlLevelChangeWrapper', getter: { id: 0 }, setter: { id: 1 } }).repeat(20);
    tp.set('t', ['# head', long]);
    const lines = tp.lines(cv, 1528);
    assert.ok(lines.length > 10, 'wrapped into many lines');
    assert.strictEqual(lines.slice(1).map((l) => l.t).join(''), long, 'nothing lost when wrapping');
    const r = tp.draw(cv, { text: '#fff', sel: '#f00' }, 36, 50, 1528, 300);
    assert.ok(r.pages >= 2);
    tp.next(-1); assert.strictEqual(tp.draw(cv, { text: '#fff', sel: '#f00' }, 36, 50, 1528, 300).page, r.pages - 1);
    tp.page = Infinity; assert.strictEqual(tp.draw(cv, { text: '#fff' }, 36, 50, 1528, 300).page, r.pages - 1, 'Infinity = last page');
});

test('LevelControl: disarmed sends nothing; armed needs stationary + second press; auto Normal on moving', async () => {
    const { LevelCtl } = require(path.join(__dirname, '..', 'apps', 'ride_height', 'levelctl'));
    const sent = [];
    let armed = false, speed = 0, t = 0;
    const proxy = { getValue: async () => ({ targetLevelLevelChange: 1 }) };
    const signals = { watch: async () => ({ proxy, available: true }), set: async (p, f, v) => { assert.strictEqual(p, proxy); sent.push([f, v]); } };
    const lc = new LevelCtl({ signals, settings: { get: () => armed }, speed: () => speed, now: () => t, log: { info() {}, warn() {} } }).start();
    await new Promise((r) => setTimeout(r, 5));
    await lc.press('n1'); await lc.press('n1');
    assert.strictEqual(sent.length, 0); assert.ok(/Not armed/.test(lc.last));
    armed = true; speed = 20;
    await lc.press('n1'); assert.ok(/stationary/.test(lc.last)); assert.strictEqual(sent.length, 0);
    speed = 0;
    await lc.press('n1'); assert.strictEqual(sent.length, 0, 'first press only asks to confirm');
    t = 7000; await lc.press('n1'); assert.strictEqual(sent.length, 0, 'too late: confirm again');
    t = 8000; await lc.press('n1');
    assert.deepStrictEqual(sent, [['controlLevelChange', { targetLevelLevelChange: 'NIVEAUWECHSEL_NACH_N1' }]]);
    assert.strictEqual(lc.held, 'n1');
    lc.speedNow(30);
    await new Promise((r) => setTimeout(r, 5));
    assert.deepStrictEqual(sent[1], ['controlLevelChange', { targetLevelLevelChange: 'NIVEAUWECHSEL_NACH_NORMALNIVEAU' }]);
    assert.strictEqual(lc.held, null);
    await assert.rejects(lc.press('n9'));
});

test('LevelControl buttons are the car levels 1-5 (N2 = lowest, from the car test)', () => {
    const { NAMES, ORDER, TARGETS } = require(path.join(__dirname, '..', 'apps', 'ride_height', 'levelctl'));
    assert.deepStrictEqual(ORDER.map((k) => NAMES[k]), ['1 Loading', '2 Sport', '3 Normal', '4 Raised', '5 Off-road', 'No change']);
    assert.strictEqual(TARGETS.n2, 'NIVEAUWECHSEL_NACH_N2');
    assert.strictEqual(NAMES.n2, '1 Loading');
});

test('phone page: token, car Wi-Fi only, hold-confirmed level goes through the same guards', async () => {
    const http = require('http');
    const { PhoneServer, allowedPeer } = require(path.join(__dirname, '..', 'apps', 'ride_height', 'phone'));
    assert.ok(allowedPeer('172.16.222.105') && allowedPeer('::ffff:172.16.222.100') && allowedPeer('127.0.0.1'));
    assert.ok(!allowedPeer('172.16.222.10') && !allowedPeer('192.168.1.5') && !allowedPeer('8.8.8.8'));
    const asked = [];
    const ph = new PhoneServer({ ports: [0], address: () => '127.0.0.1', log: { info() {}, warn() {} },
        actions: { state: () => ({ level: 'Normal (3)', levels: [['n2', '1 Loading']] }), level: async (k) => { asked.push(k); return { ok: true }; } } });
    assert.ok(await ph.start());
    const get = (p, body) => new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: ph.port, path: p, method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' } }, (res) => {
            let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, body: d }));
        });
        req.on('error', reject); if (body) req.write(JSON.stringify(body)); req.end();
    });
    assert.strictEqual((await get('/api/state')).status, 403, 'no token');
    assert.strictEqual((await get('/api/state?t=wrong')).status, 403);
    const t = ph.token;
    assert.ok(ph.url().indexOf('t=' + t) > 0);
    const page = await get('/?t=' + t);
    assert.strictEqual(page.status, 200); assert.ok(/Hold a level for 1.5 s/.test(page.body));
    assert.strictEqual(JSON.parse((await get('/api/state?t=' + t)).body).level, 'Normal (3)');
    assert.strictEqual((await get('/api/level?t=' + t, { level: 'n2' })).status, 200);
    assert.deepStrictEqual(asked, ['n2']);
    ph.stop();
    assert.strictEqual(ph.url(), null);
});

test('phone page from home Wi-Fi: log download only, never the level buttons', async () => {
    const { PhoneServer, homePeer } = require(path.join(__dirname, '..', 'apps', 'ride_height', 'phone'));
    assert.ok(homePeer('192.168.1.20') && homePeer('::ffff:10.0.0.7') && homePeer('172.20.1.2'));
    assert.ok(!homePeer('172.16.222.100') && !homePeer('8.8.8.8') && !homePeer('127.0.0.1'));
    const asked = [];
    const ph = new PhoneServer({ ports: [0], address: () => '172.16.222.97', homeAddress: () => '192.168.1.50', log: { info() {}, warn() {} },
        actions: { state: () => ({}), level: async (k) => { asked.push(k); return { ok: true }; }, log: () => 'LOG TEXT' } });
    assert.ok(await ph.start());
    assert.ok(/^http:\/\/192\.168\.1\.50:\d+\/log\?t=/.test(ph.logUrl()), ph.logUrl());
    const call = (method, url) => new Promise((resolve) => {
        const res = { st: 0, body: '', writeHead(s) { this.st = s; }, end(b) { this.body = String(b || ''); resolve(this); } };
        const req = { method, url, headers: {}, socket: { remoteAddress: '::ffff:192.168.1.20' }, setEncoding() {}, on(ev, fn) { if (ev === 'data') fn(JSON.stringify({ level: 'n2' })); if (ev === 'end') fn(); } };
        ph._req(req, res);
    });
    const t = ph.token;
    const log = await call('GET', '/log?t=' + t);
    assert.strictEqual(log.st, 200); assert.strictEqual(log.body, 'LOG TEXT');
    assert.strictEqual((await call('GET', '/log?t=bad')).st, 403);
    const lp = await call('GET', '/?t=' + t);
    assert.strictEqual(lp.st, 200); assert.ok(/only the level test log/.test(lp.body) && !/Hold a level/.test(lp.body));
    assert.strictEqual((await call('GET', '/api/state?t=' + t)).st, 403);
    assert.strictEqual((await call('POST', '/api/level?t=' + t)).st, 403);
    assert.deepStrictEqual(asked, []);
    assert.ok(!ph.phoneSeen(), 'a home download does not count as a phone at the car');
    ph.stop();
});

test('LevelControl: speed unknown is fine while the car is not ready to drive (engine off)', async () => {
    const { LevelCtl } = require(path.join(__dirname, '..', 'apps', 'ride_height', 'levelctl'));
    let parked = false;
    const sent = [];
    const lc = new LevelCtl({ signals: { set: async (p, f, v) => { sent.push(v); } }, settings: { get: () => true }, log: { info() {}, warn() {} },
        speed: () => undefined, parked: () => parked });
    lc.sub = { proxy: {} };
    assert.ok(/Speed unknown/.test(lc.gate()));
    parked = true;
    assert.strictEqual(lc.gate(), null);
});

test('phone hotspot: only the gateway phone, only after Allow on the car screen, bound to its MAC', async () => {
    const { PhoneServer, defaultGateway, arpMac } = require(path.join(__dirname, '..', 'apps', 'ride_height', 'phone'));
    const fsx = { readFileSync: (f) => (f === '/proc/net/route'
        ? 'Iface\tDestination\tGateway \tFlags\nwlan0\t0001A8C0\t00000000\t0001\nwlan0\t00000000\t0101A8C0\t0003\n'
        : 'IP address HW type Flags HW address Mask Device\n192.168.1.1 0x1 0x2 AA:BB:CC:00:11:22 * wlan0\n') };
    assert.deepStrictEqual(defaultGateway(fsx), { iface: 'wlan0', ip: '192.168.1.1' });
    assert.strictEqual(arpMac('192.168.1.1', fsx), 'aa:bb:cc:00:11:22');
    let mac = 'aa:bb:cc:00:11:22';
    const asked = [];
    const ph = new PhoneServer({ ports: [0], address: () => '172.16.222.97', homeAddress: () => '192.168.1.50', gateway: () => ({ iface: 'wlan0', ip: '192.168.1.1' }),
        macOf: () => mac, log: { info() {}, warn() {} },
        actions: { state: () => ({ ok: 1 }), level: async (k) => { asked.push(k); return { ok: true }; }, log: () => 'LOG' } });
    assert.ok(await ph.start());
    const call = (from, method, url) => new Promise((resolve) => {
        const res = { st: 0, body: '', writeHead(x) { this.st = x; }, end(b) { this.body = String(b || ''); resolve(this); } };
        ph._req({ method, url, headers: {}, socket: { remoteAddress: from }, setEncoding() {}, on(ev, fn) { if (ev === 'data') fn(JSON.stringify({ level: 'n2' })); if (ev === 'end') fn(); } }, res);
    });
    const t = ph.token;
    const w = await call('192.168.1.1', 'GET', '/?t=' + t);
    assert.ok(/press <b>Allow<\/b>/.test(w.body), 'waits for Allow');
    assert.strictEqual((await call('192.168.1.1', 'POST', '/api/level?t=' + t)).st, 403);
    assert.ok(ph.asking && ph.asking.ip === '192.168.1.1');
    assert.strictEqual((await call('192.168.1.7', 'POST', '/api/level?t=' + t)).st, 403, 'another phone on that Wi-Fi never');
    ph.approve();
    assert.ok(/Hold a level/.test((await call('192.168.1.1', 'GET', '/?t=' + t)).body));
    assert.strictEqual((await call('192.168.1.1', 'POST', '/api/level?t=' + t)).st, 200);
    assert.deepStrictEqual(asked, ['n2']);
    assert.strictEqual((await call('192.168.1.7', 'POST', '/api/level?t=' + t)).st, 403, 'still not another phone');
    mac = 'de:ad:be:ef:00:01';   // another device took the gateway address: Allow again
    assert.strictEqual((await call('192.168.1.1', 'POST', '/api/level?t=' + t)).st, 403);
    assert.deepStrictEqual(asked, ['n2']);
    ph.stop();
    assert.strictEqual(ph.approved, null);
});

test('LevelControl: confirmed (phone hold) skips the second press but not the guards', async () => {
    const { LevelCtl } = require(path.join(__dirname, '..', 'apps', 'ride_height', 'levelctl'));
    const sent = [];
    let armed = false, speed = 0;
    const proxy = {};
    const signals = { watch: async () => ({ proxy, available: true }), set: async (p, f, v) => { sent.push(v.targetLevelLevelChange); } };
    const lc = new LevelCtl({ signals, settings: { get: () => armed }, speed: () => speed, log: { info() {}, warn() {} } }).start();
    await new Promise((r) => setTimeout(r, 5));
    await lc.press('n2', { confirmed: true, by: 'phone' });
    assert.strictEqual(sent.length, 0, 'not armed: nothing');
    armed = true; speed = 12;
    await lc.press('n2', { confirmed: true, by: 'phone' });
    assert.strictEqual(sent.length, 0, 'moving: nothing');
    speed = 0;
    await lc.press('n2', { confirmed: true, by: 'phone' });
    assert.deepStrictEqual(sent, ['NIVEAUWECHSEL_NACH_N2']);
    assert.ok(/From phone/.test(lc.last));
});

test('level test: records a car-switch step and an app step, saves them, and the phone page serves the log', async () => {
    const fs = require('fs'); const os = require('os'); const http = require('http');
    const { LevelTest } = require(path.join(__dirname, '..', 'apps', 'ride_height', 'leveltest'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-'));
    let t = 1000, h = [0, 0, 0, 0];
    const rec = { on: false, t0: 0, entries: [], async start() { this.on = true; this.t0 = t; this.entries = [{ s: 0, f: { qualifierFunctionLevelControlCHCSystemVehicle: 512 } }]; }, async stop() { this.on = false; } };
    const pressed = [];
    const lvl = { press: async (k, o) => { pressed.push([k, o.confirmed]); return { ok: true, last: 'Asked for ' + k }; } };
    const lt = new LevelTest({ lvl, rec, dataDir: dir, now: () => t, sample: async () => h.slice(), condition: () => 'c=0', log: { info() {}, warn() {} } });
    assert.strictEqual(lt.stepText(), '3 Normal down to 2 Sport');
    await lt.start();
    assert.strictEqual(pressed.length, 0, 'car switch: nothing sent');
    t += 8000; h = [20, 21, 19, 22]; rec.entries.push({ s: 5, changes: ['qFLC.CHCSystemVehicle 512->2572'] });
    await lt.reached(2);
    assert.strictEqual(lt.results.length, 1); assert.ok(lt.results[0].ok); assert.strictEqual(lt.results[0].avgEnd, 20.5);
    assert.deepStrictEqual(lt.results[0].status[1], [5, 'qFLC.CHCSystemVehicle 512->2572']);
    assert.strictEqual(lt.idx, 1, 'moves on after the expected level');
    lt.setMethod('n2');
    await lt.start();
    assert.deepStrictEqual(pressed, [['n2', true]]);
    t += 5000;
    await lt.reached(0);
    assert.strictEqual(lt.results[1].reached, 0); assert.strictEqual(lt.idx, 1, 'stays on the step when it did not move');
    const again = new LevelTest({ lvl, rec, dataDir: dir, sample: async () => null, log: { info() {}, warn() {} } });
    assert.strictEqual(again.results.length, 2, 'saved to the data folder');
    assert.ok(/did not move/.test(again.text()) && /by Car switch: reached 2 Sport OK/.test(again.text()), again.text());
    const { PhoneServer } = require(path.join(__dirname, '..', 'apps', 'ride_height', 'phone'));
    const ph = new PhoneServer({ ports: [0], address: () => '127.0.0.1', log: { info() {}, warn() {} }, actions: { state: () => ({}), level: async () => ({}), log: () => again.text() } });
    await ph.start();
    const body = await new Promise((resolve) => http.get({ host: '127.0.0.1', port: ph.port, path: '/log?t=' + ph.token }, (res) => {
        let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve([res.headers['content-disposition'], d]));
    }));
    ph.stop();
    assert.ok(/attachment/.test(body[0]) && /level test log/.test(body[1]), body[0]);
});

test('level from heights (X5 45e: + = lower)', () => {
    assert.ok(/lowest/.test(levelFromHeights([41.9, 39.9, 37.2, 43.3]).name));
    assert.ok(/Normal/.test(levelFromHeights([0.2, 4.3, -3.3, -4.0]).name));
    assert.ok(/raised/.test(levelFromHeights([-24, -17.5, -20.9, -19.8]).name));
    assert.strictEqual(levelFromHeights(null), null);
});

test('decoders', () => {
    assert.strictEqual(decodeLevel([0x00, 0x02]).name, 'low');
    assert.strictEqual(decodeLevel([0x00, 0x10]).name, 'high');
    assert.deepStrictEqual(decodeHeights([].concat(fl(412), fl(1), fl(2), fl(3))), [412, 1, 2, 3]);
    assert.strictEqual(decodeHeights([1, 2]), null);
});

test('built app (drawn screen, kit hu-stub): both pages draw, buttons send nothing while not armed', async () => {
    const { kitPage } = require(path.join(__dirname, 'kit_page.js'));
    const p = await kitPage('ride_height');
    try {
        assert.strictEqual(p.errors.length, 0, p.errors.join('; '));
        assert.strictEqual(p.hu.settings.get('armed'), false, 'ships disarmed');
        let page = await p.frame();
        ['Level', '1', 'Loading', '5', 'Off-road', 'Not armed', 'FRONT LEFT', 'REAR RIGHT'].forEach((k) => assert.ok(page.indexOf(k) >= 0, k + ' in ' + page));
        await p.press('BTN_LV_NORMAL'); await p.press('BTN_LV_NORMAL');
        page = await p.frame();
        assert.ok(/Not armed: switch on/.test(page), page);
        await p.press('BTN_READ');
        await p.press('BTN_PAGE');
        page = await p.frame();
        assert.ok(/Level test · step 1 of 8/.test(page) && /3 Normal/.test(page) && /2 Sport/.test(page), page);
        await p.press('BTN_PAGE');
        page = await p.frame();
        assert.ok(/every member and the data types/.test(page) || /LevelControl: not readable/.test(page), page);
        // the Phone tab: off by default, a code once switched on
        await p.press('BTN_PAGE');
        page = await p.frame();
        assert.ok(/Phone page is off/.test(page), page);
        p.hu.settings.set('phone', true, 'user');
        await new Promise((r) => setTimeout(r, 150));
        page = await p.frame();
        assert.ok(/Scan the code with your phone/.test(page), page);
        p.hu.settings.set('phone', false, 'user');
        await new Promise((r) => setTimeout(r, 30));
        assert.strictEqual(p.errors.length, 0, p.errors.join('; '));
    } finally { p.done(); }
});

(async () => {
    let failed = 0;
    for (const t of tests) {
        try { await t.f(); console.log('ok   ' + t.n); } catch (e) { failed++; console.log('FAIL ' + t.n + '\n     ' + (e && e.stack || e)); }
    }
    console.log(failed ? failed + ' failed' : 'all ' + tests.length + ' passed');
    process.exit(failed ? 1 : 0);
})();
