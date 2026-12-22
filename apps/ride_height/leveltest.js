'use strict';
/**
 * leveltest.js - the guided level test: walk the car through its levels one step at a time and record each move, so
 * we learn what the head unit's LevelControl values really do on this car (the first car test: some went the wrong
 * way, some did nothing while the car's indicator showed a change).
 *
 * Each step (from -> to) is made either with the CAR's own switch (the app only records) or with one LevelControl
 * value sent by the app (through levelctl.js and all its guards). While a step runs the app keeps:
 *   - the four corner heights every second (22 DC05, read only),
 *   - every change of the level-control status the head unit receives (recorder.js),
 *   - every change of conditionLevelChange (allowed / reason),
 * and the person confirms on screen which level the car reached (or that it didn't move). Each finished step is
 * appended to leveltest.log (one JSON line) in the app's data folder; text() gives the whole log as plain text for the
 * Full text page and the phone page's download.
 */
const fs = require('fs');
const path = require('path');

const LEVEL = { 1: '1 Loading', 2: '2 Sport', 3: '3 Normal', 4: '4 Raised', 5: '5 Off-road' };
// Sorin's sequence: from Normal down to 2, down to 1, back up to 2, 3, then up to 4, 5, and back down to 4, 3
const STEPS = [[3, 2], [2, 1], [1, 2], [2, 3], [3, 4], [4, 5], [5, 4], [4, 3]];
const METHODS = ['car', 'normal', 'n1', 'n2', 'n3', 'n4'];
const METHOD_NAME = { car: 'Car switch', normal: 'App: 3 Normal', n1: 'App: N1 (4)', n2: 'App: N2 (1)', n3: 'App: N3 (2)', n4: 'App: N4 (5)' };
const MAX_S = 120;

const avg = (h) => (h && h.length >= 4 ? Math.round(((h[0] + h[1] + h[2] + h[3]) / 4) * 10) / 10 : null);
const r1 = (x) => (typeof x === 'number' ? Math.round(x * 10) / 10 : x);

class LevelTest {
    /**
     * o: { lvl (LevelCtl), rec (Recorder), sample() -> Promise<heights|null>, condition() -> string, dataDir, log, now }
     */
    constructor(o) {
        this.lvl = o.lvl; this.rec = o.rec; this.sample = o.sample; this.condition = o.condition || (() => '?');
        this.log = o.log || { info() {}, warn() {} };
        this.now = o.now || (() => Date.now());
        this.file = o.dataDir ? path.join(o.dataDir, 'leveltest.log') : null;
        this.idx = 0; this.method = 'car'; this.run = null; this.timer = null; this.listeners = [];
        this.results = this._load();
        this.note = 'Pick how to make the move, then Start';
    }

    onChange(fn) { this.listeners.push(fn); }
    _changed() { this.listeners.forEach((fn) => { try { fn(); } catch (e) { /* screen */ } }); }
    step() { return STEPS[this.idx]; }
    stepText(i) { const s = STEPS[i === undefined ? this.idx : i]; return LEVEL[s[0]] + (s[1] < s[0] ? ' down to ' : ' up to ') + LEVEL[s[1]]; }
    elapsed() { return this.run ? Math.round((this.now() - this.run.t0) / 1000) : 0; }

    go(d) { if (this.run) return; this.idx = (this.idx + d + STEPS.length) % STEPS.length; this.note = 'Step ' + (this.idx + 1) + ': ' + this.stepText(); this._changed(); }
    setMethod(m) { if (this.run || METHODS.indexOf(m) < 0) return; this.method = m; this._changed(); }

    async start() {
        if (this.run) return;
        const [from, to] = this.step();
        this.run = { step: this.idx + 1, from, to, method: this.method, t0: this.now(), at: new Date().toISOString(), samples: [], cond: [], sent: null };
        this.run.recFrom = this.rec ? this.rec.entries.length : 0;
        if (this.rec && !this.rec.on) {
            try { await this.rec.start(); this.run.startedRec = true; this.run.recFrom = 0; } catch (e) { this.log.warn('leveltest rec: ' + e); }
        }
        this.run.recT0 = this.rec ? this.rec.t0 : 0;
        this.run.cond.push([0, this.condition()]);
        await this._sample();
        if (this.method !== 'car') {
            const st = await this.lvl.press(this.method, { confirmed: true, by: 'level test' });
            this.run.sent = { value: this.method, ok: !!st.ok, said: st.last };
            this.note = st.ok ? 'Sent ' + METHOD_NAME[this.method].replace('App: ', '') + '. Watch the car, then press what it reached'
                : 'Not sent: ' + st.last;
        } else this.note = 'Recording: now use the car\'s own switch, then press what it reached';
        this.timer = setInterval(() => {
            if (!this.run) return;
            if (this.elapsed() >= MAX_S) { this.note = 'Still recording after ' + MAX_S + ' s: press what the car reached'; clearInterval(this.timer); this.timer = null; return; }
            this._sample();
        }, 1000);
        if (this.timer.unref) this.timer.unref();
        this.log.info('leveltest: step ' + this.run.step + ' ' + this.stepText() + ' by ' + this.method);
        this._changed();
    }

    async _sample() {
        const run = this.run;
        if (!run) return;
        let h = null;
        try { h = await this.sample(); } catch (e) { /* keep going */ }
        if (!this.run || this.run !== run) return;
        const t = Math.round((this.now() - run.t0) / 100) / 10;
        if (h) run.samples.push([t].concat(h.map(r1)));
        const c = this.condition();
        if (run.cond[run.cond.length - 1][1] !== c) run.cond.push([t, c]);
        this._changed();
    }

    /** The person says what the car reached: 1-5, or 0 = didn't move. Ends the step and saves it. */
    async reached(level) {
        if (!this.run) return;
        const run = this.run;
        this.run = null;
        if (this.timer) { clearInterval(this.timer); this.timer = null; }
        await this._sampleInto(run);
        const first = run.samples[0], last = run.samples[run.samples.length - 1];
        const status = this.rec ? this.rec.entries.slice(run.recFrom).map((e) => {
            const at = Math.round(((run.recT0 + e.s * 1000) - run.t0) / 100) / 10;
            return [at, e.changes ? e.changes.join(', ') : 'start ' + Object.keys(e.f).map((k) => k.replace(/^qualifierFunctionLevelControl/, 'qFLC.') + '=' + e.f[k]).join(' ')];
        }) : [];
        if (run.startedRec && this.rec) { try { await this.rec.stop(); } catch (e) { /* gone */ } }
        const res = {
            step: run.step, at: run.at, from: run.from, to: run.to, method: run.method, sent: run.sent, reached: level,
            ok: level === run.to, seconds: Math.round((this.now() - run.t0) / 1000),
            avgStart: first ? avg(first.slice(1)) : null, avgEnd: last ? avg(last.slice(1)) : null,
            heightsEnd: last ? last.slice(1) : null, status, condition: run.cond, samples: run.samples,
        };
        this.results.push(res);
        this._save(res);
        this.note = 'Step ' + res.step + ' saved: ' + (level ? 'reached ' + LEVEL[level] : 'did not move') + (res.ok ? ' (as expected)' : ' (expected ' + LEVEL[run.to] + ')');
        if (level === run.to) this.idx = (this.idx + 1) % STEPS.length;
        this._changed();
    }

    async _sampleInto(run) {
        let h = null;
        try { h = await this.sample(); } catch (e) { /* none */ }
        if (h) run.samples.push([Math.round((this.now() - run.t0) / 100) / 10].concat(h.map(r1)));
    }

    /** Drop the step being recorded without saving. */
    cancel() {
        if (!this.run) return;
        if (this.timer) { clearInterval(this.timer); this.timer = null; }
        if (this.run.startedRec && this.rec) this.rec.stop().catch(() => {});
        this.run = null; this.note = 'Step dropped, nothing saved'; this._changed();
    }

    clear() {
        if (this.run) return;
        this.results = [];
        if (this.file) { try { fs.writeFileSync(this.file, ''); } catch (e) { this.log.warn('leveltest clear: ' + e); } }
        this.note = 'Log cleared'; this._changed();
    }

    _load() {
        if (!this.file) return [];
        try {
            return fs.readFileSync(this.file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
        } catch (e) { return []; }
    }

    _save(res) {
        if (!this.file) return;
        try { fs.appendFileSync(this.file, JSON.stringify(res) + '\n'); } catch (e) { this.log.warn('leveltest save: ' + e); }
    }

    /** One line per finished step (for the screen). */
    summary(r) {
        return '#' + r.step + ' ' + LEVEL[r.from] + ' -> ' + LEVEL[r.to] + ' by ' + METHOD_NAME[r.method]
            + (r.sent && !r.sent.ok ? ' (NOT SENT)' : '') + ': ' + (r.reached ? 'reached ' + LEVEL[r.reached] : 'did not move')
            + (r.ok ? ' OK' : '') + ' · avg ' + r.avgStart + ' -> ' + r.avgEnd + ' mm · ' + r.seconds + ' s';
    }

    /** The whole log as plain text (Full text page, phone download). */
    text() {
        const out = ['Ride Height level test log (' + this.results.length + ' steps). Heights: mm from Normal, + = lower.', ''];
        this.results.forEach((r) => {
            out.push('# ' + this.summary(r));
            out.push('  at ' + r.at + (r.sent ? ' · sent ' + r.sent.value + ': ' + r.sent.said : ''));
            r.status.forEach((s) => out.push('  status +' + s[0] + 's ' + s[1]));
            r.condition.forEach((c) => out.push('  allowed +' + c[0] + 's ' + c[1]));
            const sm = r.samples;
            const pick = sm.length <= 12 ? sm : sm.filter((s, i) => i % Math.ceil(sm.length / 12) === 0 || i === sm.length - 1);
            pick.forEach((s) => out.push('  +' + s[0] + 's  FL ' + s[1] + '  FR ' + s[2] + '  RL ' + s[3] + '  RR ' + s[4]));
            out.push('');
        });
        out.push('# raw (one JSON line per step)');
        this.results.forEach((r) => out.push(JSON.stringify(r)));
        return out.join('\n');
    }
}

module.exports = { LevelTest, STEPS, METHODS, METHOD_NAME, LEVEL };
