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
        this.server = null; this.port = null; this.error = null; this.token = null; this.lastSeen = 0; this.peer = null;
        this.tries = 0; this.lastTry = null;
    }

    running() { return !!(this.server && this.port); }
    phoneSeen() { return Date.now() - this.lastSeen < 4000; }
    logUrl() { const h = this.homeAddr(); return this.running() && h ? 'http://' + h + ':' + this.port + '/log?t=' + this.token : null; }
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
        this.server = null; this.port = null; this.token = null;
        if (s && s.close) { try { s.close(); } catch (e) { /* gone */ } this.log.info('phone page off'); }
    }

    _send(res, status, body, type) {
        res.writeHead(status, Object.assign({ 'Content-Type': type || 'text/plain; charset=utf-8' }, HEADERS));
        res.end(body);
    }

    _try(ip, verdict) { this.tries++; this.lastTry = { at: Date.now(), ip: bare(ip), verdict }; }

    _req(req, res) {
        const ip = req.socket && req.socket.remoteAddress;
        const home = homePeer(ip);
        if (!allowedPeer(ip) && !home) { this._try(ip, 'refused: not the car Wi-Fi range'); this._send(res, 403, 'Only from the car\'s Wi-Fi'); return; }
        let u;
        try { u = new (require('url').URL)(req.url, 'http://x'); } catch (e) { this._send(res, 400, 'bad request'); return; }
        const token = u.searchParams.get('t') || req.headers['x-token'];
        if (u.pathname === '/favicon.ico') { this._send(res, 404, ''); return; }
        if (!this.token || !same(token, this.token)) { this._try(ip, 'refused: old or missing code'); this._send(res, 403, 'Scan the QR code on the car screen again (Ride Height > Phone)'); return; }
        if (home && !(req.method === 'GET' && u.pathname === '/log')) { this._try(ip, 'refused: from home Wi-Fi only the log'); this._send(res, 403, 'From this network only the log download works. Level buttons only on the car\'s own Wi-Fi.'); return; }
        if (home) { this._try(ip, 'ok (log)'); } else { this.lastSeen = Date.now(); this.peer = bare(req.socket.remoteAddress); this._try(ip, 'ok'); }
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
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,user-scalable=no">
<title>Ride Height</title><style>
body{margin:0;background:#0b0d12;color:#e8ecf2;font:16px system-ui,sans-serif;-webkit-user-select:none;user-select:none}
main{max-width:520px;margin:0 auto;padding:16px}
h1{font-size:20px;margin:4px 0 12px;color:#5aa9ff}
.card{background:#151924;border-radius:14px;padding:14px;margin-bottom:12px}
.big{font-size:26px;font-weight:700}.dim{color:#8b95a7;font-size:14px}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:10px}
.grid div{background:#0f131b;border-radius:10px;padding:8px;text-align:center}
.lv{position:relative;display:block;width:100%;margin:8px 0;padding:18px;border:0;border-radius:12px;background:#1e2533;color:#e8ecf2;font-size:20px;font-weight:600;overflow:hidden;touch-action:none}
.lv .fill{position:absolute;left:0;top:0;bottom:0;width:0;background:#2f6fd6;opacity:.55}
.lv span{position:relative}.lv.now{outline:2px solid #5aa9ff}
.cancel{background:#5a2330}.badge{float:right;font-size:13px;padding:3px 8px;border-radius:8px;background:#5a4a12}
.ok{background:#1f5a2c}.bad{background:#6a1f2a}#msg{min-height:20px}
</style></head><body><main>
<h1>Ride Height <span id="armed" class="badge">…</span></h1>
<div class="card"><div class="dim">Level now (from the heights)</div><div id="level" class="big">…</div>
<div class="grid"><div><div class="dim">Front left</div><b id="fl">?</b></div><div><div class="dim">Front right</div><b id="fr">?</b></div>
<div><div class="dim">Rear left</div><b id="rl">?</b></div><div><div class="dim">Rear right</div><b id="rr">?</b></div></div>
<div class="dim" style="margin-top:8px">+ = lower than Normal · <span id="speed"></span></div></div>
<div class="card"><div class="dim">Hold a level for 1.5 s. Keep people and things clear of the wheels and from under the car.</div>
<div id="buttons"></div><button class="lv cancel" id="cancel"><span>Cancel request</span></button>
<div id="msg" class="dim"></div></div>
<div class="dim" id="cond"></div>
<p><a id="log" style="color:#5aa9ff" href="#">Download the level test log</a></p>
</main><script>
var T=new URLSearchParams(location.search).get('t'),HOLD=1500,st=null;
function $(i){return document.getElementById(i)}
function api(p,b){return fetch(p+'?t='+encodeURIComponent(T),b?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b)}:{}).then(function(r){return r.json()})}
function mm(x){return typeof x==='number'?x.toFixed(1)+' mm':'?'}
function show(s){st=s;$('level').textContent=s.level||'unknown';var h=s.heights||[];$('fl').textContent=mm(h[0]);$('fr').textContent=mm(h[1]);$('rl').textContent=mm(h[2]);$('rr').textContent=mm(h[3]);
$('speed').textContent=s.speed===null||s.speed===undefined?'speed unknown':Math.round(s.speed)+' km/h';
var a=$('armed');a.textContent=s.stopAll?'Stop all':s.armed?'Armed':'Not armed';a.className='badge '+(s.armed&&!s.stopAll?'ok':'bad');
$('msg').textContent=s.last||'';$('cond').textContent='Allowed now? '+s.condition+' · last asked '+s.control;
if(!$('buttons').children.length){s.levels.forEach(function(l){var b=document.createElement('button');b.className='lv';b.innerHTML='<i class="fill"></i><span></span>';b.querySelector('span').textContent=l[1];hold(b,l[0]);$('buttons').appendChild(b)})}
Array.prototype.forEach.call($('buttons').children,function(b,i){b.classList.toggle('now',s.levels[i]&&s.levels[i][0]===s.nowKey)})}
function hold(b,k){var t0=0,raf=0,f=b.querySelector('.fill');function stop(){t0=0;cancelAnimationFrame(raf);f.style.width='0'}
function step(){if(!t0)return;var p=(Date.now()-t0)/HOLD;f.style.width=Math.min(100,p*100)+'%';if(p>=1){stop();$('msg').textContent='Sending…';api('/api/level',{level:k}).then(show).catch(function(e){$('msg').textContent='Failed: '+e})}else raf=requestAnimationFrame(step)}
b.addEventListener('pointerdown',function(e){e.preventDefault();t0=Date.now();step()});['pointerup','pointerleave','pointercancel'].forEach(function(n){b.addEventListener(n,stop)})}
$('cancel').addEventListener('click',function(){api('/api/level',{level:'none'}).then(show)});
function poll(){api('/api/state').then(show).catch(function(){$('msg').textContent='No answer from the car: is the phone on the car\\'s Wi-Fi?'})}
$('log').href='/log?t='+encodeURIComponent(T);
poll();setInterval(poll,1000);
</script></body></html>`;

module.exports = { ownAddresses, homePeer, PhoneServer, allowedPeer, PORTS, PAGE };
