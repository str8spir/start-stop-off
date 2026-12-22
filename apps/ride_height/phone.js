'use strict';
/**
 * phone.js - the phone page: a small web page served by the app on the car's own Wi-Fi (the head unit is
 * 172.16.222.97 on wlan_bridge), so the level can be changed from a phone standing next to the car.
 *
 * Port: BMW's firewall drops Wi-Fi connections to almost every port; TCP 9871 / 9874 / 9877 are open on wlan_bridge
 * with nobody listening (measured on an X3 G01: nhocleopro/hud-widgets docs/PHONE_LINK_FINDINGS.md). The first free
 * of those is used; no root helper is needed.
 *
 * Safety:
 * - Off unless Settings > Phone page is on (and the level buttons send nothing unless Send commands is on).
 * - Only the car's Wi-Fi (172.16.222.96/27) and this unit itself may connect; nothing over the internet. The head
 *   unit is asleep once the car is locked, so the page only works next to a car that is awake.
 * - Every request needs the random token from the QR code on the car screen; a new token each time the page is
 *   switched on.
 * - The page asks for a level only after a 1.5 s hold, and the app still applies every guard (stationary, armed,
 *   Stop all, Normal once the car moves). Cancel is a tap.
 *
 *   const ph = new PhoneServer({ actions: { state(), level(k) -> Promise<state> }, log });
 *   ph.start(); ph.url(); ph.stop();
 */
const http = require('http');
const os = require('os');
const crypto = require('crypto');

const PORTS = [9874, 9877, 9871];
const FALLBACK_HOST = '172.16.222.97';
const MAX_BODY = 512;
const HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'" };

const bare = (ip) => String(ip || '').replace(/^::ffff:/, '');
function allowedPeer(ip) {
    ip = bare(ip);
    if (ip === '127.0.0.1' || ip === '::1') return true;
    const m = /^172\.16\.222\.(\d+)$/.exec(ip);
    return !!m && Number(m[1]) >= 96 && Number(m[1]) <= 127;
}
/** All of the head unit's own IPv4 addresses (name address), for the Phone tab. */
/** Home / other private network (RFC 1918), outside the car's own hotspot range: log download only. */
function homePeer(ip) {
    ip = bare(ip);
    if (allowedPeer(ip)) return false;
    return /^10\./.test(ip) || /^192\.168\./.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip);
}
/** The head unit's own address on another private network (e.g. home Wi-Fi), or null. */
function homeAddress() {
    try {
        const all = os.networkInterfaces();
        let found = null, wifi = null;
        Object.keys(all).forEach((k) => (all[k] || []).forEach((i) => {
            if (i.family !== 'IPv4' || i.internal || !homePeer(i.address) || /^172\.16\.222\./.test(i.address)) return;
            found = found || i.address;
            if (/^(wl|mlan|wifi)/i.test(k)) wifi = wifi || i.address;
        }));
        return wifi || found;
    } catch (e) { return null; }
}
/** The default route: { iface, ip } from /proc/net/route, or null. When the car uses the phone's hotspot for
 *  internet, the gateway IS that phone. */
function defaultGateway(fs) {
    try {
        const rows = (fs || require('fs')).readFileSync('/proc/net/route', 'utf8').trim().split('\n').slice(1);
        for (const r of rows) {
            const c = r.trim().split(/\s+/);
            if (c[1] !== '00000000' || c[2] === '00000000') continue;
            const g = parseInt(c[2], 16);
            return { iface: c[0], ip: [g & 255, (g >>> 8) & 255, (g >>> 16) & 255, (g >>> 24) & 255].join('.') };
        }
    } catch (e) { /* no route */ }
    return null;
}
/** MAC address of an IPv4 neighbour (/proc/net/arp), or null. */
function arpMac(ip, fs) {
    try {
        const rows = (fs || require('fs')).readFileSync('/proc/net/arp', 'utf8').trim().split('\n').slice(1);
        for (const r of rows) { const c = r.trim().split(/\s+/); if (c[0] === ip && c[3] && c[3] !== '00:00:00:00:00:00') return c[3].toLowerCase(); }
    } catch (e) { /* none */ }
    return null;
}
function ownAddresses() {
    const out = [];
    try {
        const all = os.networkInterfaces();
        Object.keys(all).forEach((k) => (all[k] || []).forEach((i) => { if (i.family === 'IPv4' && !i.internal) out.push(k + ' ' + i.address); }));
    } catch (e) { /* none */ }
    return out;
}
function ownAddress() {
    try {
        const all = os.networkInterfaces();
        let found = null;
        Object.keys(all).forEach((k) => (all[k] || []).forEach((i) => {
            if (i.family === 'IPv4' && !i.internal && /^172\.16\.222\./.test(i.address)) found = found || i.address;
        }));
        return found || FALLBACK_HOST;
    } catch (e) { return FALLBACK_HOST; }
}
const same = (a, b) => {
    const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
    return x.length === y.length && crypto.timingSafeEqual(x, y);
};

class PhoneServer {
    constructor(o) {
        this.actions = o.actions;
        this.log = o.log || { info() {}, warn() {} };
        this.ports = o.ports || PORTS;
        this.address = o.address || ownAddress;
        this.homeAddr = o.homeAddress || homeAddress;
        this.gateway = o.gateway || defaultGateway;
        this.macOf = o.macOf || arpMac;
        this.approved = null; this.asking = null;   // the hotspot phone: needs one Allow on the car screen
        this.server = null; this.port = null; this.error = null; this.token = null; this.lastSeen = 0; this.peer = null;
        this.tries = 0; this.lastTry = null;
    }

    running() { return !!(this.server && this.port); }
    phoneSeen() { return Date.now() - this.lastSeen < 4000; }
    /** Link for the network the car is a Wi-Fi client of (phone hotspot or home Wi-Fi). */
    netUrl() { const h = this.homeAddr(); return this.running() && h ? 'http://' + h + ':' + this.port + '/?t=' + this.token : null; }
    logUrl() { const h = this.homeAddr(); return this.running() && h ? 'http://' + h + ':' + this.port + '/log?t=' + this.token : null; }
    /** Allow the phone that is asking (pressed on the car screen). Only while it is still the car's gateway. */
    approve() { if (this.asking) { this.approved = { ip: this.asking.ip, mac: this.asking.mac }; this.log.info('phone hotspot allowed: ' + this.asking.ip + ' ' + this.asking.mac); } this.asking = null; }
    refuse() { this.asking = null; this.approved = null; }
    /** 'car' (the car's own Wi-Fi), 'hotspot' (the phone the car uses as its gateway), 'home' (any other private address), or null. */
    kind(ip) {
        ip = bare(ip);
        if (allowedPeer(ip)) return 'car';
        if (!homePeer(ip)) return null;
        const g = this.gateway();
        return g && g.ip === ip ? 'hotspot' : 'home';
    }
    url() { return this.running() ? 'http://' + this.address() + ':' + this.port + '/?t=' + this.token : null; }

    /** Listen on the first free port. Resolves when listening (or failed on every port). */
    start() {
        if (this.server) return Promise.resolve(this.running());
        this.token = crypto.randomBytes(8).toString('hex');
        this.error = null;
        const tryPort = (i) => new Promise((resolve) => {
            if (i >= this.ports.length) { resolve(false); return; }
            const s = http.createServer((req, res) => this._req(req, res));
            s.once('error', (e) => {
                this.error = 'port ' + this.ports[i] + ': ' + (e && e.message || e);
                try { s.close(); } catch (x) { /* not listening */ }
                resolve(tryPort(i + 1));
            });
            s.listen(this.ports[i], '0.0.0.0', () => {
                this.server = s; this.port = s.address().port; this.error = null;
                this.log.info('phone page on port ' + this.port);
                resolve(true);
            });
        });
        this.server = { pending: true };
        return tryPort(0).then((ok) => { if (!ok) this.server = null; return ok; });
    }

    stop() {
        const s = this.server;
        this.server = null; this.port = null; this.token = null; this.approved = null; this.asking = null;
        if (s && s.close) { try { s.close(); } catch (e) { /* gone */ } this.log.info('phone page off'); }
    }

    _send(res, status, body, type) {
        res.writeHead(status, Object.assign({ 'Content-Type': type || 'text/plain; charset=utf-8' }, HEADERS));
        res.end(body);
    }

    _try(ip, verdict) { this.tries++; this.lastTry = { at: Date.now(), ip: bare(ip), verdict }; }

    _req(req, res) {
        const ip = req.socket && req.socket.remoteAddress;
        const kind = this.kind(ip);
        if (!kind) { this._try(ip, 'refused: not the car Wi-Fi range'); this._send(res, 403, 'Only from the car\'s Wi-Fi'); return; }
        let u;
        try { u = new (require('url').URL)(req.url, 'http://x'); } catch (e) { this._send(res, 400, 'bad request'); return; }
        const token = u.searchParams.get('t') || req.headers['x-token'];
        if (u.pathname === '/favicon.ico') { this._send(res, 404, ''); return; }
        if (!this.token || !same(token, this.token)) { this._try(ip, 'refused: old or missing code'); this._send(res, 403, 'Scan the QR code on the car screen again (Ride Height > Phone)'); return; }
        const isLog = req.method === 'GET' && u.pathname === '/log';
        let full = kind === 'car';
        if (kind === 'hotspot') {
            const mac = this.macOf(bare(ip));
            const a = this.approved;
            full = !!(a && a.ip === bare(ip) && mac && a.mac === mac);
            if (!full && !isLog) {
                if (!this.asking || this.asking.ip !== bare(ip) || this.asking.mac !== mac) this.asking = { ip: bare(ip), mac, at: Date.now() };
                this.asking.last = Date.now();
                this._try(ip, 'waiting: press Allow on the car screen');
                if (req.method === 'GET' && u.pathname === '/') { this._send(res, 200, WAIT_PAGE, 'text/html; charset=utf-8'); return; }
                this._send(res, 403, 'Press Allow on the car screen (Ride Height > Phone) first'); return;
            }
        }
        if (kind === 'home' && !isLog) {
            this._try(ip, 'home Wi-Fi: log only');
            if (req.method === 'GET' && u.pathname === '/') { this._send(res, 200, LOG_PAGE, 'text/html; charset=utf-8'); return; }
            this._send(res, 403, 'From this network only the log download works. Level buttons only on the car\'s own Wi-Fi or the phone hotspot the car uses.'); return;
        }
        if (full) { this.lastSeen = Date.now(); this.peer = bare(req.socket.remoteAddress) + (kind === 'hotspot' ? ' (hotspot)' : ''); this._try(ip, 'ok'); } else { this._try(ip, 'ok (log)'); }
        if (req.method === 'GET' && u.pathname === '/') { this._send(res, 200, PAGE, 'text/html; charset=utf-8'); return; }
        if (req.method === 'GET' && u.pathname === '/log' && this.actions.log) {
            res.writeHead(200, Object.assign({ 'Content-Type': 'text/plain; charset=utf-8',
                'Content-Disposition': 'attachment; filename="ride-height-level-test.txt"' }, HEADERS));
            res.end(String(this.actions.log()));
            return;
        }
        if (req.method === 'GET' && u.pathname === '/api/state') { this._json(res, 200, this.actions.state()); return; }
        if (req.method === 'POST' && u.pathname === '/api/level') {
            let body = '';
            req.setEncoding('utf8');
            req.on('data', (d) => { body += d; if (body.length > MAX_BODY) req.destroy(); });
            req.on('end', () => {
                let k;
                try { k = JSON.parse(body).level; } catch (e) { this._send(res, 400, 'bad body'); return; }
                if (typeof k !== 'string') { this._send(res, 400, 'bad level'); return; }
                this.log.info('phone page (' + this.peer + '): asks for ' + k);
                Promise.resolve(this.actions.level(k)).then((st) => this._json(res, 200, st))
                    .catch((e) => this._json(res, 400, { error: String(e && e.message || e) }));
            });
            return;
        }
        this._send(res, 404, 'not found');
    }

    _json(res, status, v) { this._send(res, status, JSON.stringify(v), 'application/json; charset=utf-8'); }
}

// The page: one file, no outside resources. Polls the state every second; a level needs a 1.5 s hold.
const SMALL = (body, refresh) => '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + (refresh ? '<meta http-equiv="refresh" content="2">' : '') + '<title>Ride Height</title><style>body{margin:0;background:#000;color:#f2f2f2;font:17px system-ui,sans-serif}'
    + 'main{max-width:560px;margin:0 auto;padding:24px 16px}h1{font-weight:400;font-size:22px}p{color:#8c9099}a{display:block;padding:14px;border:1px solid #3a3d44;border-radius:6px;background:#1c1f24;color:#f2f2f2;text-align:center;text-decoration:none;font-weight:600}</style></head><body><main>'
    + body + '</main><script>var a=document.getElementById("log");if(a)a.href="/log"+location.search</script></body></html>';
const WAIT_PAGE = SMALL('<h1>Ride Height</h1><p>This phone is the car\'s hotspot. To change levels from it, press <b>Allow</b> on the car screen (Ride Height &gt; Phone) once. This page opens by itself after that.</p><a id="log" href="#">Download the level test log</a>', true);
const LOG_PAGE = SMALL('<h1>Ride Height</h1><p>From this Wi-Fi only the level test log can be downloaded. Levels can be changed only from a phone on the car\'s own Wi-Fi, or from the phone whose hotspot the car uses.</p><a id="log" href="#">Download the level test log</a>', false);
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,user-scalable=no">
<meta name="theme-color" content="#000000"><title>Ride Height</title><style>
*{box-sizing:border-box}body{margin:0;background:#000;color:#f2f2f2;font:16px system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;-webkit-user-select:none;user-select:none;-webkit-tap-highlight-color:transparent}
main{max-width:560px;margin:0 auto;padding:12px 14px 28px}
header{display:flex;align-items:center;justify-content:space-between;padding:6px 2px 12px;border-bottom:1px solid #2a2d33;margin-bottom:14px}
header h1{font-size:22px;font-weight:400;margin:0}
.badge{font-size:14px;font-weight:700;padding:4px 10px;border-radius:6px;background:#3d3010;color:#f5a623}
.badge.ok{background:#12351c;color:#46c35f}.badge.crit{background:#3d1216;color:#ff4d4d}
.panel{position:relative;background:#141619;border-radius:2px;padding:16px 16px 14px;margin-bottom:14px}
.panel:before{content:"";position:absolute;left:0;right:0;top:0;height:2px;background:linear-gradient(90deg,#5aa9ff 0 18px,#0b0d12 18px 22px,#1c69d4 22px 40px,#0b0d12 40px 44px,#e22718 44px 62px,#0b0d12 62px 66px,#d0d0d0 66px)}
.title{font-size:17px;font-weight:700;margin-bottom:6px}
.big{font-size:30px;font-weight:700;line-height:1.15}.dim{color:#8c9099;font-size:14px}
.tiles{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:12px}
.tiles div{background:#1c1f24;border-radius:4px;padding:8px 10px}.tiles small{display:block;color:#8c9099;font-size:11px;letter-spacing:.08em;text-transform:uppercase}.tiles b{font-size:19px}
.scale{position:relative;height:46px;margin:14px 8px 0}.scale .bar{position:absolute;left:0;right:0;top:12px;height:4px;background:#2a2d33;border-radius:2px}
.scale i{position:absolute;top:4px;width:3px;height:20px;margin-left:-1px;background:#555a63;border-radius:2px}.scale i.on{background:#e22718}
.scale em{position:absolute;top:28px;width:20px;margin-left:-10px;text-align:center;font-style:normal;font-size:13px;color:#8c9099}
.scale u{position:absolute;top:6px;width:16px;height:16px;margin-left:-8px;border-radius:8px;background:#46c35f;display:none}
.lv{position:relative;display:flex;align-items:center;width:100%;margin:0 0 8px;padding:10px 12px;border:1px solid #2f3238;border-radius:8px;background:#1c1f24;color:#f2f2f2;text-align:left;overflow:hidden;touch-action:none;font:inherit}
.lv .fill{position:absolute;left:0;top:0;bottom:0;width:0;background:#e22718;opacity:.45}
.lv .n{position:relative;flex:none;width:40px;height:40px;border-radius:20px;background:#2f3238;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:20px;margin-right:14px}
.lv .t{position:relative;flex:1}.lv .t b{display:block;font-size:20px}.lv .t small{color:#8c9099;font-size:14px}
.lv .tag{position:relative;font-size:12px;font-weight:700;color:#46c35f}
.lv.now{border:2px solid #e22718;background:#262a30}.lv.now .n{background:#e22718}
.btn{display:block;width:100%;padding:14px;border:1px solid #3a3d44;border-radius:6px;background:#1c1f24;color:#f2f2f2;font:600 18px system-ui,sans-serif;text-align:center;text-decoration:none;margin-top:8px}
#msg{min-height:20px;margin-top:8px}.warn{color:#f5a623}
</style></head><body><main>
<header><h1>Ride Height</h1><span id="armed" class="badge">…</span></header>
<div class="panel"><div class="title">Ride height</div><div id="level" class="big">…</div><div class="dim"><span id="speed"></span> · + = lower than Normal</div>
<div class="scale"><div class="bar"></div><div id="ticks"></div><u id="mark"></u></div>
<div class="tiles"><div><small>Front left</small><b id="fl">--</b></div><div><small>Front right</small><b id="fr">--</b></div>
<div><small>Rear left</small><b id="rl">--</b></div><div><small>Rear right</small><b id="rr">--</b></div></div></div>
<div class="panel"><div class="title">Level</div><div class="dim warn" style="margin-bottom:10px">Hold a level for 1.5 s. Keep people and things clear of the wheels and from under the car.</div>
<div id="buttons"></div><button class="btn" id="cancel">Cancel the change</button><div id="msg" class="dim"></div><div class="dim" id="cond"></div></div>
<div class="panel"><div class="title">Level test log</div><div class="dim">Steps recorded in the Level test tab on the car screen.</div><a id="log" class="btn" href="#">Download the log</a></div>
</main><script>
var T=new URLSearchParams(location.search).get('t'),HOLD=1500,st=null,MM={n2:40,n3:20,normal:0,n1:-20,n4:-40};
function $(i){return document.getElementById(i)}
function api(p,b){return fetch(p+'?t='+encodeURIComponent(T),b?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b)}:{}).then(function(r){return r.json()})}
function mm(x){return typeof x==='number'?(x>0?'+':'')+x.toFixed(1)+' mm':'--'}
function pos(v){return Math.max(0,Math.min(100,(50-v)))+'%'}
function show(s){st=s;$('level').textContent=s.level||'Level unknown';var h=s.heights||[];$('fl').textContent=mm(h[0]);$('fr').textContent=mm(h[1]);$('rl').textContent=mm(h[2]);$('rr').textContent=mm(h[3]);
$('speed').textContent=s.speed===null||s.speed===undefined?'speed unknown':Math.round(s.speed)+' km/h';
var a=$('armed');a.textContent=s.stopAll?'Stop all':s.armed?'Armed':'Not armed';a.className='badge'+(s.stopAll?' crit':s.armed?' ok':'');
$('msg').textContent=s.last||'';$('cond').textContent='Allowed now: '+s.condition+' · last asked: '+s.control;
if(!$('buttons').children.length){s.levels.forEach(function(l){var b=document.createElement('button');b.className='lv';
b.innerHTML='<i class="fill"></i><span class="n"></span><span class="t"><b></b><small></small></span><span class="tag"></span>';
b.querySelector('.n').textContent=l[1].slice(0,1);b.querySelector('b').textContent=l[1].slice(2);b.querySelector('small').textContent=l[2]||'';hold(b,l[0]);$('buttons').appendChild(b);
var t=document.createElement('i');t.style.left=pos(MM[l[0]]);t.dataset.k=l[0];$('ticks').appendChild(t);var e=document.createElement('em');e.style.left=pos(MM[l[0]]);e.textContent=l[1].slice(0,1);$('ticks').appendChild(e)})}
Array.prototype.forEach.call($('buttons').children,function(b,i){var on=s.levels[i]&&s.levels[i][0]===s.nowKey;b.classList.toggle('now',on);b.querySelector('.tag').textContent=on?'NOW':''});
Array.prototype.forEach.call($('ticks').querySelectorAll('i'),function(t){t.classList.toggle('on',t.dataset.k===s.nowKey)});
var avg=h.length===4?(h[0]+h[1]+h[2]+h[3])/4:null;$('mark').style.display=avg===null?'none':'block';if(avg!==null)$('mark').style.left=pos(avg)}
function hold(b,k){var t0=0,raf=0,f=b.querySelector('.fill');function stop(){t0=0;cancelAnimationFrame(raf);f.style.width='0'}
function step(){if(!t0)return;var p=(Date.now()-t0)/HOLD;f.style.width=Math.min(100,p*100)+'%';if(p>=1){stop();$('msg').textContent='Sending…';api('/api/level',{level:k}).then(show).catch(function(e){$('msg').textContent='Failed: '+e})}else raf=requestAnimationFrame(step)}
b.addEventListener('pointerdown',function(e){e.preventDefault();t0=Date.now();step()});['pointerup','pointerleave','pointercancel'].forEach(function(n){b.addEventListener(n,stop)})}
$('cancel').addEventListener('click',function(){api('/api/level',{level:'none'}).then(show)});
function poll(){api('/api/state').then(show).catch(function(){$('msg').textContent='No answer from the car: is the phone on the car\\'s Wi-Fi?'})}
$('log').href='/log?t='+encodeURIComponent(T);
poll();setInterval(poll,1000);
</script></body></html>`;

module.exports = { ownAddresses, homePeer, defaultGateway, arpMac, PhoneServer, allowedPeer, PORTS, PAGE };
