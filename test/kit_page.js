'use strict';
/**
 * test/kit_page.js - a built kit app (dist/<id>) on the kit's head-unit stub (kit/tools/hu-stub.js), with every text its
 * page draws: const p = await kitPage('start_stop'); const page = await p.frame(); await p.press('BTN_READ'); p.done().
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

async function kitPage(id, sets) {
    const stage = path.join(__dirname, '..', 'dist', id);
    if (!fs.existsSync(stage)) throw new Error('build first: python3 scripts/mgu_build.py --stub-sdk ' + id);
    const kitDir = path.join(stage, 'source', 'javascript', 'kit');
    const { Recorder } = require(path.join(kitDir, 'record'));
    let drawn = [];
    const text = Recorder.prototype.text;
    Recorder.prototype.text = function (s) { drawn.push(String(s)); return text.apply(this, arguments); };
    const { headUnit } = require(path.join(__dirname, '..', 'kit', 'tools', 'hu-stub.js'));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), id + '-hu-'));
    const errors = [];
    const log = { info: () => {}, warn: () => {}, error: (...a) => errors.push(a.join(' ')), debug: () => {} };
    const hu = headUnit(stage, { dataDir, fresh: true, log, sets, image: () => {} });
    hu.start();
    await new Promise((r) => setTimeout(r, 200));
    return {
        hu, errors,
        async frame() { drawn = []; await hu.loopFn(); return drawn.join(' | '); },
        async press(btn) { await hu.handlers[btn]({}); await new Promise((r) => setTimeout(r, 30)); },
        done() { Recorder.prototype.text = text; },
    };
}

module.exports = { kitPage };
