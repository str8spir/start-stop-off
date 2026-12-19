'use strict';
/**
 * catalog.js - READ-ONLY search of the head unit's own SOME/IP interface catalog
 * (/etc/oap/someip/someip-interfaces.json) for anything about the vehicle level / air suspension. Reads one file
 * on the head unit; sends nothing to the car. Finds out whether the head unit itself has a level interface (the
 * way BMW's own app or menus might ask for a level), an alternative to the diagnostic job.
 */
const fs = require('fs');

const CATALOG = '/etc/oap/someip/someip-interfaces.json';
const WANT = /niveau|level|height|hoehe|lcs|ehc|vdp|suspension|chassis|lift|lower|raise|einstieg|entry|loading|ladekante/i;
// the most telling names, shown first
const STRONG = /niveau|vehicle.?level|level.?control|levelling|leveling|ride.?height|vehicle.?height|lcs|ehc|vdp|suspension|air.?spring|luftfeder|einstieg|ladekante|easy.?load|chassis.?height|chassis.?level/i;
const NOT = /battery|fuel|charg|volume|zoom|brightness|oil|soc|log|signal.?level|audio|sound|light|dimm|tank|noise|trust|zoomlevel|accesslevel|warnlevel|levelofdetail|dpi|wifi|bluetooth/i;

function names(x) {
    if (!x) return [];
    if (Array.isArray(x)) return x.map((e) => e && (e.name || e)).filter((n) => typeof n === 'string');
    if (typeof x === 'object') return Object.keys(x);
    return [];
}

/** -> { ok, total, hits: ['Iface.member (field|method|event)', ...] } */
function search(file) {
    let db;
    try { db = JSON.parse(fs.readFileSync(file || CATALOG, 'utf8')); } catch (e) { return { ok: false, reason: String(e && e.message || e), hits: [] }; }
    const ifaces = (db && db.interfaces) || {};
    const hits = [];
    const strongFull = [];
    Object.keys(ifaces).forEach((iface) => {
        const u = ifaces[iface] || {};
        const short = iface.split('.').slice(-2).join('.');
        if (WANT.test(short) && !NOT.test(short)) hits.push(iface + ' (interface)');
        [['fields', 'field'], ['methods', 'method'], ['events', 'event'], ['broadcasts', 'event']].forEach(([k, kind]) => {
            names(u[k]).forEach((n) => {
                if (!(WANT.test(n) && !NOT.test(n))) return;
                hits.push(short + '.' + n + ' (' + kind + ')');
                if (STRONG.test(n)) {
                    const def = (k === 'fields' && u[k] && !Array.isArray(u[k])) ? u[k][n] : null;
                    const modes = def && typeof def === 'object' ? ['getter', 'notifier', 'setter'].filter((m) => m in def).join('/') : '';
                    strongFull.push({ iface, member: n, kind: modes ? kind + ': ' + modes : kind });
                }
            });
        });
    });
    const strong = hits.filter((h) => STRONG.test(h));
    const rest = hits.filter((h) => !STRONG.test(h));
    const ids = (db && db.instanceIDs) || {};
    strongFull.forEach((x) => { const i = ids[x.iface]; x.instances = i && typeof i === 'object' ? Object.keys(i) : []; });
    return { ok: true, total: Object.keys(ifaces).length, strong: strong.length, hits: strong.concat(rest), strongFull };
}

/** Every member of one interface with its full definition (for reading on screen), or { ok:false }. */
function inspect(iface, file) {
    let db;
    try { db = JSON.parse(fs.readFileSync(file || CATALOG, 'utf8')); } catch (e) { return { ok: false, reason: String(e && e.message || e), members: [] }; }
    const u = db && db.interfaces && db.interfaces[iface];
    if (!u) return { ok: false, reason: iface + ' is not in the catalog', members: [] };
    const members = [];
    ['fields', 'methods', 'events', 'broadcasts'].forEach((k) => {
        const part = u[k];
        if (!part) return;
        if (Array.isArray(part)) part.forEach((e) => members.push({ kind: k, name: (e && e.name) || String(e), def: e }));
        else Object.keys(part).forEach((n) => members.push({ kind: k, name: n, def: part[n] }));
    });
    const other = Object.keys(u).filter((k) => ['fields', 'methods', 'events', 'broadcasts'].indexOf(k) < 0);
    const ids = db.instanceIDs && db.instanceIDs[iface];
    return { ok: true, iface, members, other, instances: ids && typeof ids === 'object' ? Object.keys(ids) : [] };
}

/** Instance names the catalog lists for an interface ([] when none / unreadable). */
function instances(iface, file) {
    try {
        const db = JSON.parse(fs.readFileSync(file || CATALOG, 'utf8'));
        const i = db && db.instanceIDs && db.instanceIDs[iface];
        return i && typeof i === 'object' ? Object.keys(i) : [];
    } catch (e) { return []; }
}

/**
 * Find the definitions of data types by name anywhere in the catalog (e.g. the "dataRef" of a field, like
 * de.bmw.chassistypes.ChassisTypes.ControlLevelChangeWrapper), and follow the dataRefs inside them, so the screen
 * can show what values a field holds (struct members, enum values). Read-only. -> [{ name, path, def }]
 */
function types(refs, file, max) {
    let db;
    try { db = JSON.parse(fs.readFileSync(file || CATALOG, 'utf8')); } catch (e) { return []; }
    const out = [];
    const seen = {};
    const queue = refs.slice();
    max = max || 8;
    const find = (name) => {
        const last = name.split('.').pop();
        const hits = [];
        const walk = (o, path, depth) => {
            if (!o || typeof o !== 'object' || depth > 7 || hits.length >= 2) return;
            Object.keys(o).forEach((k) => {
                if (hits.length >= 2) return;
                const v = o[k];
                if ((k === name || k === last) && v && typeof v === 'object' && path.indexOf('interfaces') !== 0) hits.push({ path: path ? path + '/' + k : k, def: v });
                else walk(v, path ? path + '/' + k : k, depth + 1);
            });
        };
        walk(db, '', 0);
        return hits;
    };
    while (queue.length && out.length < max) {
        const name = queue.shift();
        if (seen[name]) continue;
        seen[name] = true;
        const hits = find(name);
        if (!hits.length) { out.push({ name, path: '', def: null }); continue; }
        hits.forEach((h) => {
            out.push({ name, path: h.path, def: h.def });
            JSON.stringify(h.def).replace(/"dataRef"\s*:\s*"([^"]+)"/g, (m, r) => { if (!seen[r]) queue.push(r); return m; });
        });
    }
    return out;
}

/** All dataRef names inside a definition. */
function refsOf(def) {
    const r = [];
    try { JSON.stringify(def).replace(/"dataRef"\s*:\s*"([^"]+)"/g, (m, n) => { if (r.indexOf(n) < 0) r.push(n); return m; }); } catch (e) { /* ignore */ }
    return r;
}

module.exports = { search, inspect, instances, types, refsOf, CATALOG };
