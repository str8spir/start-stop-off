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

module.exports = { search, inspect, instances, CATALOG };
