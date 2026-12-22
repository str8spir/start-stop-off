'use strict';
/**
 * roof.js - what there is above your head, and whether it can take a colour.
 *
 * Two kinds of lamps, as BMW's public BDC_G05 description has them:
 *   colour modules   on the two ambient LIN buses (lib/upstream/lin.js): red, green and blue each. The places in the
 *                    roof: the panoramic roof's light strips (Sky Lounge), the light blades, and some newer cars' hubs.
 *   lamp units       INNENLICHTEINHEIT ILE1..5, the units with the reading and cabin lamps: BMW describes on / off for
 *                    each lamp (reading left / right, cabin, welcome, ambient), and no colour. The ambient
 *                    ones do have a colour in the car: BMW's menu colour (overhead.js).
 *
 * check() asks the body module for the status of each lamp unit (routine INNENLICHT_ILE, 31 01 A621 <unit>, whose only
 * argument is which unit): nothing is switched. Only when pressed.
 * Strict Node 8.16.2 (ES2017).
 */
const ROOF = [0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x3b, 0x3c, 0x3d, 0x3e, 0x6f, 0x70];
const UNITS = 5;

/** The colour modules in the roof, of the lights found (lights.js). */
const roofLights = (lights) => (lights || []).filter((l) => ROOF.indexOf(l.loc) >= 0);
/** Lights at a place BMW's list does not name: they may be anywhere, the roof too. */
const unnamed = (lights) => (lights || []).filter((l) => !l.blind && /^Light [0-9A-F]+$/.test(l.name || ''));

/** 71 01 A6 21 <9 status bytes ...> -> { reading, cabin, on: [...] }, or null. */
function parseUnit(u) {
    if (!u || u[0] !== 0x71 || u[1] !== 0x01 || u[2] !== 0xa6 || u[3] !== 0x21 || u.length < 11) return null;
    const b = u.slice(4), on = [];
    [[2, 'cabin'], [3, 'reading left'], [4, 'reading right'], [5, 'welcome'], [6, 'ambient']].forEach((x) => { if (b[x[0]] === 1) on.push(x[1]); });
    return { reading: b[0] === 1, cabin: b[1] === 1, on };
}

class Roof {
    constructor(o) { this.diag = o.diag; this.lights = o.lights; this.log = o.log; this.busy = false; this.units = null; }

    async check() {
        if (this.busy) return this.units;
        this.busy = true;
        const out = [];
        try {
            // one request at a time on the gateway: the colour writes wait meanwhile
            await this.lights.hold('roof', true);
            for (let i = 0; i < UNITS; i++) {
                let r = null, err = null;
                try {
                    r = await this.diag.physical(this.lights.bdc, 0x31, [0x01, 0xa6, 0x21, i], 3000,
                        (u) => (u[0] === 0x71 && u[2] === 0xa6 && u[3] === 0x21) || (u[0] === 0x7f && u[1] === 0x31), { hardTimeoutMs: 6000 });
                } catch (e) { err = String(e && e.message || e); }
                const raw = r ? r.map((x) => ('0' + x.toString(16)).slice(-2)).join(' ').toUpperCase() : null;
                this.log.info('roof: lamp unit ' + (i + 1) + ': ' + (raw || err || 'no answer'));
                out.push({ unit: i + 1, raw, state: parseUnit(r), refused: !!r && r[0] === 0x7f });
            }
        } finally {
            this.lights.hold('roof', false);
            this.busy = false;
            this.units = out;
        }
        return out;
    }
}

/** One lamp unit in words. */
function unitWords(u) {
    if (!u.state) return u.refused ? 'refused (' + u.raw + ')' : u.raw ? 'answer not understood (' + u.raw + ')' : 'no answer';
    if (!u.state.reading && !u.state.cabin) return 'not fitted';
    const has = [u.state.reading && 'reading lamps', u.state.cabin && 'cabin lamp'].filter(Boolean).join(' + ');
    return has + ', on now: ' + (u.state.on.join(', ') || 'none');
}

module.exports = { Roof, ROOF, roofLights, unnamed, parseUnit, unitWords };
