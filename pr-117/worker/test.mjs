/* Tests for the data proxy. Run: node worker/test.mjs  (no install, no network: fetch is mocked) */
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync, deflateRawSync } from 'node:zlib';
import worker, { faaToNotam, ymdhm, NotamStore, JsonItems, notamLocs, notamRec, gcPoints, civil } from './proxy.js';

let pass = 0, fail = 0;
const T = async (name, fn) => { try { await fn(); pass++; console.log('pass', name); } catch (e) { fail++; console.log('FAIL', name, '\n ', e.message); } };
const ORIGIN = 'https://timmsch.github.io';
const call = (path, init = {}, env = {}) => worker.fetch(new Request('https://proxy.example' + path, { ...init, headers: { origin: ORIGIN, 'content-type': 'application/json', ...(init.headers || {}) } }), env);
let calls = [];
const mock = handler => { calls = []; globalThis.fetch = async (u, init = {}) => { calls.push({ u: String(u), init }); return handler(String(u), init); }; };
const J = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'content-type': 'application/json' } });

await T('Unix time to NOTAM time (UTC)', () => assert.equal(ymdhm(1485763560), '1701300806'));
await T('FAA item: uses the ICAO formatted text', () => {
  const it = { properties: { coreNOTAMData: { notam: { number: 'A0487/26', icaoLocation: 'EDDS' }, notamTranslation: [{ type: 'LOCAL_FORMAT', simpleText: 'x' }, { type: 'ICAO', formattedText: 'A0487/26 NOTAMN\nQ) EDGG/QMXLC/IV/M/A/000/999/4841N00913E005\nA) EDDS B) 2612050600 C) 2612202000\nE) TWY B CLSD.' }] } } };
  const n = faaToNotam(it); assert.equal(n.id, 'A0487/26'); assert.equal(n.ad, 'EDDS'); assert.match(n.txt, /E\) TWY B CLSD\.$/);
});
await T('FAA item without ICAO text is built from its fields', () => {
  const n = faaToNotam({ properties: { coreNOTAMData: { notam: { number: 'B1203/26', type: 'N', icaoLocation: 'EDNY', effectiveStart: '2026-12-01T00:00:00.000Z', effectiveEnd: 'PERM', text: 'RWY 24 PAPI U/S.' } } } });
  assert.equal(n.txt, 'B1203/26 NOTAMN\nA) EDNY B) 2612010000 C) PERM\nE) RWY 24 PAPI U/S.');
});
await T('Requests from other origins are refused', async () => {
  const r = await worker.fetch(new Request('https://proxy.example/wx?ids=EDDS', { headers: { origin: 'https://evil.example' } }), {});
  assert.equal(r.status, 403);
});
await T('The published page at tsc-aviation.de may use the proxy, only over https', async () => {
  const st = o => worker.fetch(new Request('https://proxy.example/', { headers: { origin: o } }), {}).then(r => r.status);
  assert.equal(await st('https://tsc-aviation.de'), 200); assert.equal(await st('https://www.tsc-aviation.de'), 200);
  assert.equal(await st('http://tsc-aviation.de'), 403); assert.equal(await st('https://shop.tsc-aviation.de'), 403);
});
await T('CORS preflight answers for the app origin', async () => {
  const r = await call('/notams', { method: 'OPTIONS' }); assert.equal(r.status, 204); assert.equal(r.headers.get('access-control-allow-origin'), ORIGIN);
});
await T('/wx returns the latest METAR and TAF per station from aviationweather.gov', async () => {
  mock(u => u.includes('/metar') ? J([{ icaoId: 'EDDS', rawOb: 'METAR EDDS 111350Z 28012KT 9999 FEW033 05/M01 Q1012' }, { icaoId: 'EDDS', rawOb: 'older' }]) : J([{ icaoId: 'EDDS', rawTAF: 'TAF EDDS 111100Z 1112/1212 29012KT 9999 FEW020' }]));
  const r = await call('/wx?ids=edds,EDNY,bad!'); const j = await r.json();
  assert.equal(r.status, 200); assert.equal(j.metar.EDDS, 'METAR EDDS 111350Z 28012KT 9999 FEW033 05/M01 Q1012'); assert.equal(j.taf.EDDS, 'TAF EDDS 111100Z 1112/1212 29012KT 9999 FEW020');
  assert.match(calls[0].u, /ids=EDDS,EDNY$/);
});
/* a Durable Object with a real SQLite database and a clock the test moves */
let NOW = Date.UTC(2026, 11, 23, 12); const realNow = Date.now;
function fakeStore(env) {
  const db = new DatabaseSync(':memory:'), A = { at: null };
  const sql = { exec: (q, ...a) => { const s = db.prepare(q); const r = /^\s*SELECT/i.test(q) ? s.all(...a) : (s.run(...a), []); return { toArray: () => r }; } };
  const storage = { sql, setAlarm: async t => { A.at = t; }, getAlarm: async () => A.at, transactionSync: f => { db.exec('BEGIN'); try { f(); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; } } };
  const o = new NotamStore({ storage }, env); env.NOTAMS = { idFromName: x => x, get: () => ({ fetch: (u, i) => o.fetch(new Request(u, i)) }) };
  /* run every alarm that is due up to now + min minutes */
  o.run = async min => { const end = NOW + min * 6e4; while (A.at != null && A.at <= end) { NOW = Math.max(NOW, A.at); await o.alarm(); } NOW = end; };
  return o;
}
const clock = async f => { NOW = Date.UTC(2026, 11, 23, 12); Date.now = () => NOW; try { await f(); } finally { Date.now = realNow; } };
const TOKEN = { access_token: 'tok1', expires_in: '1799', token_type: 'BearerToken' };
const it = (id, num, loc, x = {}, a = loc) => ({ type: 'Feature', properties: { coreNOTAMData: { notam: { id: 'NMS_ID_' + id, number: num, type: 'N', location: loc, icaoLocation: loc, classification: 'INTL', lastUpdated: '2026-12-20T10:00:00Z', effectiveStart: '2026-12-01T00:00:00Z', effectiveEnd: '2027-01-31T00:00:00Z', text: 'T{"[' + id, ...x }, notamTranslation: [{ type: 'ICAO', formattedText: num + ' ' + (x.h || 'NOTAMN') + '\nQ) EDGG/QXXXX/IV/BO/A/000/999/4841N00913E005\nA) ' + a + ' B) 2612010000 C) PERM\nE) T{"[' + id }] } } });
const list = (...n) => ({ status: 'Success', data: { geojson: n } });
const post = (b, env) => call('/notams', { method: 'POST', body: JSON.stringify(b) }, env);
/* the FAA side: token, link to the full load, the file, the changes */
const faa = o => mock(u => (o.on && !u.endsWith('/token') && !u.includes('/content/') && o.on(u)) || u.endsWith('/token') ? J(TOKEN) : /=(MILITARY|DOMESTIC|FDC)&/.test(u) ? J({ status: 'Success', data: { url: '/v1/content/' + u.match(/=(MIL|DOM|FDC)/)[1].toLowerCase() } }) : /content\/(mil|dom|fdc)$/.test(u) ? new Response((o[u.slice(-3)] || (() => JSON.stringify(list())))()) : u.includes('classification=') ? (o.bulk || (() => J({ status: 'Success', data: { url: '/v1/content/abc' } })))() : u.includes('/content/') ? new Response(o.file()) : u.includes('lastUpdatedDate=') ? o.delta(u) : J({}, 404));
const nEnv = (x = {}) => ({ FAA_CLIENT_ID: 'id' + Math.random(), FAA_CLIENT_SECRET: 's', ...x });
const pulls = () => calls.filter(c => /classification=|lastUpdatedDate=/.test(c.u));
await T('NOTAM store: one full load, then changes; flights never ask the FAA', () => clock(async () => {
  const env = nEnv(), o = fakeStore(env); let changes = [];
  faa({ file: () => gzipSync(JSON.stringify(list(it(1, 'A0001/26', 'EDDS'), it(2, 'B0002/26', 'EDGG', {}, 'EDGG EDWW EDMM'), it(3, 'A0003/26', 'KJFK'), it(4, 'A0004/26', 'EDDS', { effectiveEnd: '2026-12-22T00:00:00Z' })))), delta: () => J(list(...changes)) });
  let r = await post({ locations: ['EDDS'] }, env); assert.equal(r.status, 503); assert.match((await r.json()).error, /being filled/); assert.equal(calls.length, 0);
  await o.run(1);
  assert.equal(calls[1].init.headers.authorization, 'Bearer tok1'); assert.equal(calls[1].init.headers.nmsResponseFormat, 'GEOJSON'); assert.match(calls[1].u, /^https:\/\/api-staging.*classification=INTERNATIONAL&allowRedirect=false$/); assert.match(calls[2].u, /\/nmsapi\/v1\/content\/abc$/);
  const n0 = calls.length; let j = await (await post({ locations: ['EDDS', 'EDWW', 'EDNY', 'KJFK'] }, env)).json();
  assert.equal(calls.length, n0, 'no request for a flight'); assert.deepEqual([j.test, j.notams.map(n => n.id), j.none, j.asOf], [true, ['A0001/26', 'B0002/26', 'A0003/26'], ['EDNY'], '2026-12-23T12:00:00Z'], 'worldwide'); assert.match(j.notams[0].txt, /T\{"\[1/);
  changes = [it(5, 'A0005/26', 'EDNY'), it(6, 'A0006/26', 'EDDS', { h: 'NOTAMR A0001/26', type: 'R' })]; await o.run(25);
  j = await (await post({ locations: ['EDDS', 'EDNY'] }, env)).json(); assert.deepEqual(j.notams.map(n => n.id), ['A0006/26', 'A0005/26', 'B0002/26'], 'replaced; EDGG comes with it'); assert.equal(j.warning, '');
  assert.match(calls.find(c => /lastUpdatedDate/.test(c.u)).u, /lastUpdatedDate=2026-12-23T11:\d\d:00Z$/, 'one hour back after a full load');
  changes = [it(7, 'A0007/26', 'EDDS', { h: 'NOTAMC A0006/26', type: 'C' }), it(2, 'B0002/26', 'EDGG', { cancelationDate: '2026-12-23T12:01:00Z', lastUpdated: '2026-12-23T12:01:00Z' }, 'EDGG EDWW EDMM')]; await o.run(10);
  j = await (await post({ locations: ['EDDS', 'EDNY', 'EDWW'] }, env)).json(); assert.deepEqual([j.notams.map(n => n.id), j.none], [['A0005/26'], ['EDDS', 'EDWW']], 'cancelled');
}));
const itQ = (id, num, loc, q, o = {}) => { const n = it(id, num, loc, o); n.properties.coreNOTAMData.notamTranslation[0].formattedText = num + ' NOTAMN\nQ) EDGG/' + q + '/IV/BO/E/000/999/4830N00930E005\nA) ' + loc + ' B) 2612010000 C) PERM\nE) X ' + id; return n; };
await T('NOTAM store: both classes come 5 minutes apart, each once a day; military and US domestic NOTAMs are dropped, obstacles and drones stay', () => clock(async () => {
  const env = nEnv(), o = fakeStore(env), at = [], t0 = NOW, M = { classification: 'MIL' };
  faa({ on: u => { at.push([Math.round((NOW - t0) / 6e4), (u.match(/classification=(\w+)/) || [, 'changes'])[1], u.slice(-20)]); }, file: () => JSON.stringify(list(it(1, 'A0001/26', 'EDDS'), it(11, 'A0001/26', 'EDDS', { text: 'x' }))),
    mil: () => JSON.stringify(list(itQ(20, 'F0020/26', 'EDDS', 'QOBCE', M), itQ(21, 'M0021/26', 'EDDS', 'QWULW', M), itQ(22, 'V0022/26', 'EDDS', 'QPICH', M), itQ(23, 'P0023/26', 'EDDS', 'QFALC', M), it(24, 'U0024/26', 'EDDS', M))),
    delta: () => J(list(it(30, '12/445', 'KJFK', { classification: 'DOM' }), it(31, '6/1234', 'KJFK', { classification: 'FDC' }), itQ(25, 'P0025/26', 'EDDS', 'QFALC', M), itQ(26, 'M0026/26', 'EDDS', 'QRRCA', M))) });
  await post({ locations: ['EDDS'] }, env); await o.run(1); let j = await (await post({ locations: ['EDDS'] }, env)).json(); assert.match(j.warning, /Still being loaded: obstacles and drone areas/);
  await o.run(24); assert.deepEqual(at.slice(0, 5).map(x => x.slice(0, 2)), [[0, 'INTERNATIONAL'], [5, 'MILITARY'], [10, 'changes'], [15, 'changes'], [20, 'changes']]);
  assert.match(at[2][2], /T11:/, 'one hour back'); assert.match(at[3][2], /T12:08/, 'then two minutes');
  j = await (await post({ locations: ['EDDS', 'KJFK'] }, env)).json(); assert.equal(j.warning, ''); assert.deepEqual([...new Set(j.notams.map(n => n.id))].sort(), ['A0001/26', 'F0020/26', 'M0021/26', 'M0026/26']); assert.deepEqual(j.none, ['KJFK']);
  await o.run(24 * 60 - 31); assert.equal(at.filter(x => x[1] != 'changes').length, 2, 'not before 24 hours'); await o.run(60); assert.equal(at.filter(x => x[1] != 'changes').length, 4);
  assert.ok(at.every((x, i) => !i || x[0] - at[i - 1][0] >= 3), 'pulls too close');
}));
await T('NOTAM store of version 0.17.0: military and US domestic NOTAMs go without another full load', () => clock(async () => {
  const env = nEnv(), o = fakeStore(env), M = { classification: 'MIL' }; let full = 0;
  faa({ on: u => { if (/classification=/.test(u)) full++; }, file: () => JSON.stringify(list(it(1, 'A0001/26', 'EDDS'))), mil: () => JSON.stringify(list(itQ(20, 'F0020/26', 'EDDS', 'QOBCE', M))), delta: () => J(list()) });
  await post({ locations: ['EDDS'] }, env); await o.run(12); assert.equal(full, 2);
  o.apply([itQ(22, 'V0022/26', 'EDDS', 'QPICH', M), it(30, '12/445', 'KJFK', { classification: 'DOM' })].map(x => notamRec(x, NOW)), NOW); o.set('b:DOMESTIC', { ok: 1, try: 1 }); o.set('b:MILITARY', { ...o.cls('MILITARY'), info: { kept: 5336 } }); o.set('v', 2);
  const p = new NotamStore(o.ctx, env); assert.deepEqual(p.rows('SELECT loc, cls FROM p ORDER BY cls').map(x => x.loc + x.cls).filter(x => /KJFK|DOM/.test(x)), []); assert.equal(JSON.parse(p.read('EDDS', 'MIL')).length, 1);
  assert.equal(p.cls('MILITARY').info.kept, 1); assert.ok(p.cls('MILITARY').ok); assert.equal(p.get('b:DOMESTIC'), null); assert.equal(p.get('v'), 3); await o.run(60); assert.equal(full, 2, 'no further full load');
}));
await T('Which NOTAM classes are kept', () => { assert.deepEqual([civil('INTL', 'x'), civil('INTERNATIONAL', 'Q) EDGG/QFALC/'), civil('DOM', 'Q) KZNY/QOBCE/'), civil('FDC', ''), civil('MIL', 'Q) EDGG/QOLAS/IV'), civil('MILITARY', 'Q) EDGG/QPICH/I'), civil('LMIL', '')], [true, true, false, false, true, false, false]); });
await T('NOTAM store: a full load keeps what changed in the last hour', () => clock(async () => {
  const env = nEnv(), o = fakeStore(env), z = m => new Date(NOW + m * 6e4).toISOString(); let ch = [], file = [it(1, 'A0001/26', 'EDDS')];
  faa({ file: () => JSON.stringify(list(...file)), delta: () => J(list(...ch)) }); await post({ locations: ['EDDS'] }, env); await o.run(24 * 60 - 1);
  o.apply([notamRec(it(5, 'A0005/26', 'EDDS', { lastUpdated: z(-10) }), NOW), notamRec(it(6, 'A0006/26', 'EDDS', { lastUpdated: z(-300) }), NOW)], NOW); await o.run(3);
  assert.deepEqual((await (await post({ locations: ['EDDS'] }, env)).json()).notams.map(n => n.id), ['A0001/26', 'A0005/26']);
}));
await T('NOTAM store: writes stay far below the free daily allowance; unchanged NOTAMs write nothing', () => clock(async () => {
  const env = nEnv(), o = fakeStore(env), L = Array.from({ length: 3000 }, (_, i) => it(1000 + i, 'A' + String(i).padStart(4, '0') + '/26', 'ED' + String.fromCharCode(65 + i % 20, 65 + (i >> 5) % 5)));
  faa({ file: () => JSON.stringify(list(...L)), delta: () => J(list(...L.slice(0, 50))) }); await post({ locations: ['EDDS'] }, env); await o.run(30);
  const s = await (await call('/notams/status', {}, env)).json(); assert.equal(s.bulk.INTERNATIONAL.kept, 3000); assert.ok(s.bulk.INTERNATIONAL.wrote <= 100, 'one row per location'); assert.equal(s.delta.wrote, 0);
}));
await T('NOTAM store: FIRs along the route come from the Q lines; far en-route NOTAMs are left out', () => clock(async () => {
  const env = nEnv(), o = fakeStore(env), q = (id, loc, fir, pos) => { const n = it(id, 'A' + String(id).padStart(4, '0') + '/26', loc); n.properties.coreNOTAMData.notamTranslation[0].formattedText = 'A' + String(id).padStart(4, '0') + '/26 NOTAMN\nQ) ' + fir + '/QXXXX/IV/BO/E/000/999/' + pos + '\nA) ' + loc + ' B) 2612010000 C) PERM\nE) X'; return n; };
  faa({ file: () => JSON.stringify(list(q(1, 'OMDB', 'OMAE', '2515N05522E005'), q(2, 'OOMS', 'OOMM', '2335N05817E005'), q(3, 'OOMM', 'OOMM', '2400N05700E010'), q(4, 'OOMM', 'OOMM', '1700N05400E010'), q(5, 'OOMM', 'OOMM', '1700N05400E999'), q(6, 'OMAE', 'OMAE', '2400N05400E010'), q(7, 'OOSA', 'EDXX', '1702N05405E005'))), delta: () => J(list()) });
  await post({ locations: ['OMDB'] }, env); await o.run(1);
  const j = await (await post({ locations: ['OMDB'], near: ['OOMS', 'OOSA', 'EDDS'], route: [[25.25, 55.36], [23.6, 58.28]] }, env)).json();
  assert.deepEqual(j.firs, ['OMAE', 'OOMM']); assert.deepEqual(j.notams.map(n => n.id).sort(), ['A0001/26', 'A0003/26', 'A0005/26', 'A0006/26']); assert.deepEqual(j.none, []);
  const e = await (await post({ locations: ['OMDB', 'OOMM'], enroute: ['OOMM'] }, env)).json(); assert.equal(e.notams.filter(n => n.ad == 'OOMM').length, 3, 'no route: nothing is cut');
}));
await T('NOTAM store: a location with very many NOTAMs is split into parts and shrinks again', () => clock(async () => {
  const env = nEnv(), o = fakeStore(env), R = n => Array.from({ length: n }, (_, i) => notamRec(it(5000 + i, 'A' + String(i).padStart(4, '0') + '/26', 'KFDC', { text: 'x' }), NOW)).map(r => ({ ...r, txt: r.txt + 'y'.repeat(2000) }));
  o.write('KFDC', 'FDC', '', R(900).map(r => [r.k, r.num, r.ad, r.upd, r.end, r.txt, '']));
  const n = () => o.rows('SELECT cls, length(v) AS n FROM p WHERE loc=?', 'KFDC'); assert.ok(n().length > 2); assert.ok(n().every(x => x.n < 7e5)); assert.equal(JSON.parse(o.read('KFDC', 'FDC')).length, 900);
  assert.equal(o.write('KFDC', 'FDC', o.read('KFDC', 'FDC'), JSON.parse(o.read('KFDC', 'FDC'))), 0, 'unchanged');
  o.write('KFDC', 'FDC', o.read('KFDC', 'FDC'), JSON.parse(o.read('KFDC', 'FDC')).slice(0, 5)); assert.equal(n().length, 1); assert.equal(JSON.parse(o.read('KFDC', 'FDC')).length, 5);
}));
await T('Great circle points cross the date line and the pole region', () => {
  const p = gcPoints([[21, -158], [13.5, 144.8]]); assert.ok(p.length > 150); assert.ok(p.some(x => Math.abs(x[1]) > 179)); const n = gcPoints([[52, 13], [61, -150]]); assert.ok(Math.max(...n.map(x => x[0])) > 80); assert.deepEqual(gcPoints([]), []);
});
await T('An older store with other tables starts again', () => { const db = new DatabaseSync(':memory:'); const sql = { exec: (q, ...a) => { const s = db.prepare(q); const r = /^\s*SELECT/i.test(q) ? s.all(...a) : (s.run(...a), []); return { toArray: () => r }; } };
  db.exec("CREATE TABLE n(k TEXT); CREATE TABLE loc(loc TEXT); CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID; INSERT INTO meta VALUES('since','5'),('b:INTERNATIONAL','{\"ok\":5,\"try\":5}')");
  const o = new NotamStore({ storage: { sql } }, {}); assert.equal(o.get('since'), null); assert.equal(o.cls('INTERNATIONAL').ok, 0); assert.equal(new NotamStore({ storage: { sql } }, {}).get('v'), 3);
});
await T('NOTAM store keeps the FAA limits: 3 minutes between pulls, 24 hours between full loads', () => clock(async () => {
  const env = nEnv(), o = fakeStore(env); const at = [], full = [];
  faa({ bulk: () => { at.push(NOW); full.push(NOW); return J({ data: { url: '/v1/content/a' } }); }, file: () => JSON.stringify(list(it(1, 'A0001/26', 'EDDS'))), delta: () => { at.push(NOW); return J(list()); } });
  await post({ locations: ['EDDS'] }, env); await o.run(50 * 60);
  for (let k = 0; k < 3; k++) { await o.alarm(); } // called again at once
  assert.ok(at.every((t, i) => !i || t - at[i - 1] >= 18e4), 'pulls too close'); assert.ok(at.length > 500, 'pulls ' + at.length); assert.equal(full.length, 3); assert.ok(full.every((t, i) => !i || t - full[i - 1] >= 864e5), 'full loads too close');
}));
await T('NOTAM store: a full load drops what is gone; a broken or tiny one drops nothing and is not repeated the same day', () => clock(async () => {
  const env = nEnv(), o = fakeStore(env), A = it(1, 'A0001/26', 'EDDS'), B = it(2, 'A0002/26', 'EDDS'), C = it(3, 'A0003/26', 'EDDS'), M = itQ(9, 'V0009/26', 'EDDS', 'QOBCE', { classification: 'MIL' });
  let file = JSON.stringify(list(A, B, C)), ch = [M]; faa({ file: () => file, delta: () => J(list(...ch)) }); const ids = async () => (await (await post({ locations: ['EDDS'] }, env)).json()).notams.map(n => n.id).sort();
  await post({ locations: ['EDDS'] }, env); await o.run(22); ch = []; assert.deepEqual(await ids(), ['A0001/26', 'A0002/26', 'A0003/26', 'V0009/26']);
  file = JSON.stringify(list(A, B, C)).slice(0, -900); await o.run(24 * 60); assert.equal((await ids()).length, 4, 'broken'); const f = calls.filter(c => /content\/abc/.test(c.u)).length; assert.equal(f, 2);
  file = JSON.stringify(list(A)); await o.run(24 * 60); assert.equal((await ids()).length, 4, 'tiny'); assert.equal(calls.filter(c => /content\/abc/.test(c.u)).length, 3);
  file = JSON.stringify(list(A, C)); await o.run(24 * 60); assert.deepEqual(await ids(), ['A0001/26', 'A0003/26', 'V0009/26'], 'gone from the full load; other classes stay');
}));
await T('NOTAM store: FAA errors keep the old NOTAMs, are named, and stale data are marked', () => clock(async () => {
  const env = nEnv(), o = fakeStore(env); let bad = null;
  faa({ file: () => JSON.stringify(list(it(1, 'A0001/26', 'EDDS'))), delta: () => bad ? bad() : J(list()) });
  await post({ locations: ['EDDS'] }, env); await o.run(26);
  for (const b of [() => J({}, 429), () => J({ status: 'Failure', data: { geojson: [] } }), () => new Response('<html>'), () => J({ status: 'Success', data: {} })]) {
    bad = b; await o.run(30); const j = await (await post({ locations: ['EDDS'] }, env)).json(); assert.equal(j.notams.length, 1); assert.match(j.warning, /no update since 2026-12-\d\d \d\d:/);
    assert.ok((await (await call('/notams/status', {}, env)).json()).error, 'error in status');
  }
  bad = null; await o.run(6); assert.equal((await (await post({ locations: ['EDDS'] }, env)).json()).warning, '');
}));
await T('NOTAM store: a refused sign-in is named; a refused full load is tried again after half an hour', () => clock(async () => {
  let env = nEnv(), o = fakeStore(env); mock(() => J({}, 401)); await post({ locations: ['EDDS'] }, env); await o.run(1);
  assert.match((await (await post({ locations: ['EDDS'] }, env)).json()).error, /refused the sign-in.*in the worker/);
  env = nEnv({ FAA_ENV: 'production' }); o = fakeStore(env); let n = 0; faa({ bulk: () => ++n == 1 ? J({}, 429) : J({ data: { url: '/v1/content/a' } }), file: () => JSON.stringify(list(it(1, 'A0001/26', 'EDDS'))), delta: () => J(list()) });
  await post({ locations: ['EDDS'] }, env); await o.run(20); assert.equal(n, 1); await o.run(20); assert.equal(n, 2);
  const j = await (await post({ locations: ['EDDS'] }, env)).json(); assert.deepEqual([j.source, j.test, j.notams.length], ['FAA', false, 1]); assert.ok(calls.every(c => c.u.startsWith('https://api-nms.aim.faa.gov/')));
}));
await T('NOTAM store: credentials sent by a page are ignored; without worker secrets or store a clear error', async () => {
  mock(() => J({})); let r = await post({ locations: ['EDDS'], faa: { id: 'x', secret: 'y' } }, {}); assert.equal(r.status, 400); assert.equal(calls.length, 0);
  r = await post({ locations: ['EDDS'] }, nEnv()); assert.equal(r.status, 503); assert.match((await r.json()).error, /no NOTAM store/);
});
await T('Full load as zip, gzip or plain text, cut anywhere', () => clock(async () => {
  const txt = JSON.stringify(list(it(1, 'A0001/26', 'EDDS'), it(2, 'A0002/26', 'LSZH'))), d = deflateRawSync(txt), h = Buffer.alloc(30 + 5); h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(8, 8); h.writeUInt16LE(5, 26); h.write('a.jsn', 30);
  for (const f of [Buffer.concat([h, d, Buffer.from('PK\x01\x02 directory')]), gzipSync(txt), txt]) { const env = nEnv(), o = fakeStore(env); faa({ file: () => f, delta: () => J(list()) }); await post({ locations: ['EDDS'] }, env); await o.run(1); assert.equal((await (await post({ locations: ['EDDS', 'LSZH'] }, env)).json()).notams.length, 2); }
  for (const c of [1, 2, 7, 33]) { const got = [], p = new JsonItems(x => got.push(x)); for (let i = 0; i < txt.length; i += c) p.push(txt.slice(i, i + c)); assert.ok(p.done); assert.deepEqual(got, JSON.parse(txt).data.geojson); }
}));
await T('Locations from field A) and NOTAMs with an estimated end', () => {
  assert.deepEqual(notamLocs('X\nA) EDGG EDWW EDMM B) 2612010000', 'EDGG'), ['EDGG', 'EDWW', 'EDMM']); assert.deepEqual(notamLocs('A) EDDS\nB) 26 E) RWAY CLSD', 'EDDS'), ['EDDS']); assert.deepEqual(notamLocs('no field', 'LOWI'), ['LOWI']);
  const now = Date.UTC(2026, 11, 23), e = '2026-12-20T00:00:00Z';
  assert.equal(notamRec(it(1, 'A0001/26', 'EDDS', { estimated: 'true', effectiveEnd: e, cancelationDate: e }), now).gone, false, 'EST stays'); assert.equal(notamRec(it(1, 'A0001/26', 'EDDS', { effectiveEnd: e }), now).gone, true);
  assert.equal(notamRec(it(1, 'A0001/26', 'EDDS', { effectiveEnd: 'PERM' }), now).gone, false);
});
await T('NMS item: US domestic number, blank lines removed, aerodrome from the ICAO code', () => {
  const n = faaToNotam({ properties: { coreNOTAMData: { notam: { series: 'A', number: '01/123', year: '2025', icaoLocation: 'KCLT', location: 'CLT' }, notamTranslation: [{ type: 'LOCAL_FORMAT', simpleText: '!CLT' }, { type: 'ICAO', formattedText: '01/123 NOTAMR \nQ) Q_CODE \nA) CLT \nB) 2503171702 \nC) 2509182111EST \n\nE) SAMPLE NOTAM \n U/S' }] } } });
  assert.equal(n.id, '01/123'); assert.equal(n.ad, 'KCLT'); assert.equal(n.txt, '01/123 NOTAMR\nQ) Q_CODE\nA) KCLT\nB) 2503171702\nC) 2509182111EST\nE) SAMPLE NOTAM\n U/S');
});
await T('NMS item without ICAO text keeps Q line, schedule, limits and EST', () => {
  const n = faaToNotam({ properties: { coreNOTAMData: { notam: { series: 'D', number: '0012/26', type: 'N', affectedFir: 'EDGG', selectionCode: 'QRRCA', traffic: 'IV', purpose: 'BO', scope: 'W', minimumFl: '000', maximumFl: '055', coordinates: '4830N00930E', radius: '5', location: 'EDGG', effectiveStart: '2026-12-01T00:00:00Z', effectiveEnd: '2026-12-24T12:00:00Z', estimated: 'true', schedule: 'DAILY 0500-1900', lowerLimit: 'GND', upperLimit: 'FL055', text: 'ED-R 132 ACT.' } } } });
  assert.equal(n.txt, 'D0012/26 NOTAMN\nQ) EDGG/QRRCA/IV/BO/W/000/055/4830N00930E005\nA) EDGG B) 2612010000 C) 2612241200 EST\nD) DAILY 0500-1900\nE) ED-R 132 ACT.\nF) GND\nG) FL055');
});
await T('No source configured gives a clear error', async () => {
  const r = await call('/notams', { method: 'POST', body: JSON.stringify({ locations: ['EDDS'] }) });
  assert.equal(r.status, 400); assert.match((await r.json()).error, /set FAA_CLIENT_ID and FAA_CLIENT_SECRET in the worker/);
});

await T('NOTAMs carry the time of issue', async () => { const r = notamRec({ properties: { coreNOTAMData: { notam: { id: '1', number: 'A0001/26', type: 'N', issued: '2026-12-22T08:14:00.000Z', effectiveStart: '2026-12-22T09:00:00Z', effectiveEnd: 'PERM', text: 'X', icaoLocation: 'EDDS' } } } }, Date.UTC(2026, 11, 26)); assert.equal(r.iss, '2612220814'); });

/* ---------- accounts ---------- */
function memKV() { const m = new Map(); return { m,
  async get(k, t) { const e = m.get(k); if (!e || (e.exp && e.exp < Date.now())) return null; return t == 'json' ? JSON.parse(e.v) : e.v; },
  async put(k, v, o = {}) { m.set(k, { v, exp: o.expirationTtl ? Date.now() + o.expirationTtl * 1000 : 0 }); },
  async delete(k) { m.delete(k); } }; }
const AENV = () => ({ ACCOUNTS: memKV(), INVITE_CODE: 'fly-safe', PBKDF2_ITER: '1000' });
const A = (env, path, method = 'GET', b, token) => call(path, { method, body: b === undefined ? undefined : JSON.stringify(b), headers: token ? { authorization: 'Bearer ' + token } : {} }, env);
const reg = async (env, email = 'Pilot@Example.com', password = 'correct horse') => (await A(env, '/auth/register', 'POST', { email, password, invite: 'fly-safe' })).json();

await T('Accounts: registration needs the invite code', async () => {
  const env = AENV();
  assert.equal((await A(env, '/auth/register', 'POST', { email: 'a@b.de', password: 'long enough pw', invite: 'nope' })).status, 403);
  assert.equal((await A({ ACCOUNTS: memKV() }, '/auth/register', 'POST', { email: 'a@b.de', password: 'long enough pw', invite: '' })).status, 403);
});
await T('Accounts: register, password stored only as PBKDF2 hash, duplicate refused', async () => {
  const env = AENV(), j = await reg(env);
  assert.equal(j.email, 'pilot@example.com'); assert.ok(j.token.length >= 40);
  const u = JSON.parse(env.ACCOUNTS.m.get('user:pilot@example.com').v);
  assert.ok(u.hash && u.salt && !JSON.stringify(u).includes('correct horse'));
  assert.ok(![...env.ACCOUNTS.m.keys()].some(k => k.includes(j.token)), 'raw session token stored');
  assert.equal((await A(env, '/auth/register', 'POST', { email: 'pilot@example.com', password: 'correct horse', invite: 'fly-safe' })).status, 409);
  assert.equal((await A(env, '/auth/register', 'POST', { email: 'x@y.de', password: 'short', invite: 'fly-safe' })).status, 400);
});
await T('Accounts: login, wrong password, lockout after 10 failures', async () => {
  const env = AENV(); await reg(env);
  const ok = await A(env, '/auth/login', 'POST', { email: ' PILOT@example.com', password: 'correct horse' }); assert.equal(ok.status, 200);
  const bad = await A(env, '/auth/login', 'POST', { email: 'pilot@example.com', password: 'wrong' }); assert.equal(bad.status, 401);
  assert.equal((await A(env, '/auth/login', 'POST', { email: 'nobody@example.com', password: 'wrong' })).status, 401);
  for (let i = 0; i < 9; i++) await A(env, '/auth/login', 'POST', { email: 'pilot@example.com', password: 'wrong' });
  assert.equal((await A(env, '/auth/login', 'POST', { email: 'pilot@example.com', password: 'correct horse' })).status, 429);
});
await T('Accounts: data needs a session; settings, flight and conn are stored per user', async () => {
  const env = AENV(), { token } = await reg(env), other = (await reg(env, 'two@example.com')).token;
  assert.equal((await A(env, '/data')).status, 401); assert.equal((await A(env, '/data', 'GET', undefined, 'bogus')).status, 401);
  assert.equal((await A(env, '/data', 'PUT', { settings: { vfrCeil: 2000 }, conn: { iv: 'x', ct: 'y' }, logbook: { v: 1, list: [{ id: 'a', date: '2026-12-12' }] } }, token)).status, 200);
  const d = await (await A(env, '/data', 'GET', undefined, token)).json();
  assert.deepEqual([d.settings, d.conn, d.flight, d.logbook.list[0].id], [{ vfrCeil: 2000 }, { iv: 'x', ct: 'y' }, null, 'a']); assert.ok(d.at.settings > 0);
  assert.equal((await (await A(env, '/data', 'GET', undefined, other)).json()).settings, null);
});
await T('Accounts: saved flights list, open, overwrite, delete', async () => {
  const env = AENV(), { token } = await reg(env);
  let r = await (await A(env, '/data/flights/abc123', 'PUT', { name: 'Bodensee', flight: { dep: 'EDDS', dst: 'EDNY', etd: '2026-12-09T11:00' } }, token)).json();
  assert.deepEqual(r.flights.map(f => [f.id, f.name, f.route]), [['abc123', 'Bodensee', 'EDDS–EDNY']]);
  await A(env, '/data/flights/def456', 'PUT', { name: 'Two', flight: { dep: 'EDTY' } }, token);
  await A(env, '/data/flights/abc123', 'PUT', { name: 'Bodensee 2', flight: { dep: 'EDDS', dst: 'EDNY' } }, token);
  const d = await (await A(env, '/data', 'GET', undefined, token)).json(); assert.deepEqual(d.flights.map(f => f.name), ['Two', 'Bodensee 2']);
  assert.equal((await (await A(env, '/data/flights/abc123', 'GET', undefined, token)).json()).flight.dep, 'EDDS');
  r = await (await A(env, '/data/flights/abc123', 'DELETE', undefined, token)).json(); assert.deepEqual(r.flights.map(f => f.id), ['def456']);
  assert.equal((await A(env, '/data/flights/abc123', 'GET', undefined, token)).status, 404);
});
await T('Accounts: change password (re-encrypted conn saved), logout, delete account', async () => {
  const env = AENV(), { token } = await reg(env);
  assert.equal((await A(env, '/auth/password', 'POST', { password: 'wrong', newPassword: 'another long one' }, token)).status, 401);
  assert.equal((await A(env, '/auth/password', 'POST', { password: 'correct horse', newPassword: 'another long one', conn: { iv: '1', ct: '2' } }, token)).status, 200);
  assert.deepEqual((await (await A(env, '/data', 'GET', undefined, token)).json()).conn, { iv: '1', ct: '2' });
  assert.equal((await A(env, '/auth/login', 'POST', { email: 'pilot@example.com', password: 'another long one' })).status, 200);
  const elsewhere = (await (await A(env, '/auth/login', 'POST', { email: 'pilot@example.com', password: 'another long one' })).json()).token;
  await A(env, '/auth/password', 'POST', { password: 'another long one', newPassword: 'another long one' }, token);
  assert.equal((await A(env, '/data', 'GET', undefined, elsewhere)).status, 401, 'other device still signed in after password change');
  await A(env, '/auth/logout', 'POST', {}, token); assert.equal((await A(env, '/data', 'GET', undefined, token)).status, 401);
  const t2 = (await (await A(env, '/auth/login', 'POST', { email: 'pilot@example.com', password: 'another long one' })).json()).token;
  await A(env, '/data/flights/abc123', 'PUT', { name: 'x', flight: { dep: 'EDDS' } }, t2);
  assert.equal((await A(env, '/auth/delete', 'POST', { password: 'another long one' }, t2)).status, 200);
  assert.deepEqual([...env.ACCOUNTS.m.keys()].filter(k => !k.startsWith('fail:')), []);
});
/* accounts with the store for logbook copies: one object per name, each with its own database */
const CENV = () => { const O = new Map(), env = AENV(); env.NOTAMS = { idFromName: n => n, get: n => { if (!O.has(n)) { const db = new DatabaseSync(':memory:'), sql = { exec: (q, ...a) => { const s = db.prepare(q), r = /^\s*SELECT/i.test(q) ? s.all(...a) : (s.run(...a), []); return { toArray: () => r }; } }; O.set(n, new NotamStore({ storage: { sql, getAlarm: async () => { throw new Error('alarm touched'); }, setAlarm: async () => { throw new Error('alarm set'); } } }, env)); } const o = O.get(n); return { fetch: (u, x) => o.fetch(new Request(u, x)) }; } }; env.O = O; return env; };
const LB = (ids, x = {}) => ({ v: 1, list: ids.map(id => ({ id, date: '2026-12-12', rmk: 'Ä "x" ' + id })), meta: {}, ...x });
const atTime = async (iso, f) => { const o = Date.now; Date.now = () => Date.parse(iso); try { return await f(); } finally { Date.now = o; } };
await T('Logbook copies: one per day with the last state, the version before entries are removed, separate per account', async () => {
  const env = CENV(), put = (l, t, x = {}) => A(env, '/data', 'PUT', { logbook: l, ...x }, t).then(r => r.json()), ls = async t => (await (await A(env, '/data/logbook/backups', 'GET', undefined, t)).json()).backups;
  await atTime('2026-12-20T10:00:00Z', async () => { const { token } = await reg(env); env.t = token; const r = await put(LB(['a', 'b']), token); assert.equal(r.backup, true); assert.deepEqual((await ls(token)).map(x => [x.id, x.n]), [['2026-12-20', 2]]); });
  await atTime('2026-12-20T18:00:00Z', () => put(LB(['a', 'b', 'c']), env.t));
  await atTime('2026-12-22T08:00:00Z', async () => {
    await put(LB(['a', 'b', 'c', 'd']), env.t); await put(LB(['d']), env.t);
    const L = await ls(env.t); assert.deepEqual(L.map(x => x.n).sort(), [1, 3, 4]); const x = L.find(y => y.n == 4); assert.match(x.why, /3 entries were removed/);
    const g = await (await A(env, '/data/logbook/backups/' + x.id, 'GET', undefined, env.t)).json(); assert.deepEqual(g.logbook, LB(['a', 'b', 'c', 'd']));
    assert.deepEqual((await (await A(env, '/data/logbook/backups/2026-12-20', 'GET', undefined, env.t)).json()).logbook, LB(['a', 'b', 'c']));
    assert.equal((await A(env, '/data/logbook/backups/2020-01-01', 'GET', undefined, env.t)).status, 404);
    const o = (await reg(env, 'two@example.com')).token; assert.deepEqual(await ls(o), []); assert.equal((await A(env, '/data/logbook/backups')).status, 401);
    assert.equal((await A(env, '/auth/delete', 'POST', { password: 'correct horse' }, env.t)).status, 200); assert.equal([...env.O.values()][0].copy.rows('SELECT * FROM part').length, 0, 'copies deleted with the account');
  });
});
await T('Logbook copies: the state from before this function is kept at the first save', async () => {
  const env = CENV(), { token } = await reg(env), N = env.NOTAMS; delete env.NOTAMS;
  await atTime('2026-12-20T10:00:00Z', () => 0); const r0 = await (await A(env, '/data', 'PUT', { logbook: LB(['a', 'b', 'c']) }, token)).json(); assert.ok(!('backup' in r0)); env.NOTAMS = N;
  await A(env, '/data', 'PUT', { logbook: LB(['a']) }, token);
  const L = (await (await A(env, '/data/logbook/backups', 'GET', undefined, token)).json()).backups; assert.deepEqual(L.map(x => x.n).sort(), [1, 3]);
});
await T('Logbook: a change based on an old copy is refused, also while KV still shows the old version', async () => {
  const env = CENV(), { token } = await reg(env), put = (l, base, x = {}) => A(env, '/data', 'PUT', { logbook: l, base: { logbook: base }, settings: { v: base }, ...x }, token);
  const a = await (await put(LB(['a']), 0)).json(), old = env.ACCOUNTS.m.get([...env.ACCOUNTS.m.keys()].find(k => k.startsWith('data:'))), oldV = { ...old };
  const b = await (await put(LB(['a', 'b']), a.at.logbook)).json(); assert.ok(b.at.logbook > a.at.logbook);
  assert.equal((await put(LB(['a', 'c']), a.at.logbook)).status, 409);
  const d = await (await A(env, '/data', 'GET', undefined, token)).json(); assert.deepEqual(d.logbook.list.map(x => x.id), ['a', 'b']); assert.equal(d.settings.v, a.at.logbook, 'nothing of the refused request is saved');
  env.ACCOUNTS.m.set([...env.ACCOUNTS.m.keys()].find(k => k.startsWith('data:')), oldV); assert.equal((await put(LB(['a', 'c']), a.at.logbook)).status, 409, 'stale KV');
  assert.equal((await A(env, '/data', 'PUT', { logbook: { v: 1 } }, token)).status, 400); assert.equal((await A(env, '/data', 'PUT', { logbook: LB(['z']) }, token)).status, 200, 'an app without base still saves');
});
await T('Logbook copies: after 60 days one per month stays; large logbooks are split and come back unchanged', async () => {
  const env = CENV(), { token } = await atTime('2026-01-01T08:00:00Z', () => reg(env)); const o = env.NOTAMS.get('acct:t'), post = q => o.fetch('https://store/copies', { method: 'POST', body: JSON.stringify(q) }).then(r => r.json());
  let at = 0; for (let i = 0; i < 200; i++) await atTime(new Date(Date.UTC(2026, 0, 1 + i, 12)).toISOString(), async () => { at = (await post({ op: 'put', base: at, kvAt: at, n: i, doc: '{"list":[]}' })).at; });
  const ids = (await post({ op: 'list' })).backups.map(x => x.id); assert.equal(ids[0], '2026-07-19'); assert.ok(ids.includes('2026-01-31') && ids.includes('2026-02-28') && ids.includes('2026-04-30') && !ids.includes('2026-03-15')); assert.ok(ids.length >= 60 && ids.length <= 66, ids.length);
  let big = ''; for (let i = 0; i < 90000; i++) big += (Math.random() * 2 ** 53).toString(36) + (Math.random() * 2 ** 53).toString(36); const doc = JSON.stringify({ list: [], big }); const r = await post({ op: 'put', base: at, kvAt: at, n: 0, doc }); assert.ok(r.at);
  const g = (await post({ op: 'list' })).backups[0]; assert.equal((await post({ op: 'get', id: g.id })).logbook.big, big);
});
await T('Logbook: saved even if the copy fails, and the app is told; saving works after a password change', async () => {
  const env = CENV(), { token } = await reg(env), N = env.NOTAMS; env.NOTAMS = { idFromName: n => n, get: () => ({ fetch: async () => { throw new Error('down'); } }) };
  const r = await (await A(env, '/data', 'PUT', { logbook: LB(['a']) }, token)).json(); assert.equal(r.backup, false); env.NOTAMS = N;
  assert.equal((await A(env, '/auth/password', 'POST', { password: 'correct horse', newPassword: 'another long one', conn: { iv: '1' } }, token)).status, 200);
  const d = await (await A(env, '/data', 'GET', undefined, token)).json(); assert.equal(d.at.logbook, r.at.logbook, 'times kept');
  assert.equal((await A(env, '/data', 'PUT', { logbook: LB(['a', 'b']) }, token)).status, 200);
  const k = [...env.ACCOUNTS.m.keys()].find(x => x.startsWith('data:')), v = JSON.parse(env.ACCOUNTS.m.get(k).v); v.at = 123; env.ACCOUNTS.m.set(k, { v: JSON.stringify(v), exp: 0 });
  assert.equal((await A(env, '/data', 'PUT', { settings: { a: 1 } }, token)).status, 200, 'account damaged by an earlier password change');
});
await T('Accounts: clear error when KV is not bound; CORS allows Authorization', async () => {
  const r = await A({}, '/auth/login', 'POST', { email: 'a@b.de', password: 'x' }); assert.equal(r.status, 501);
  const p = await call('/data', { method: 'OPTIONS' }); assert.match(p.headers.get('access-control-allow-headers'), /authorization/); assert.match(p.headers.get('access-control-allow-methods'), /PUT/);
});

const FPL = '(FPL-DELPA-VG -P28A/L -SDFGY/S -EDDS1200 -N0110VFR DCT -EDNY0050 EDTY -DOF/261220 -E/0430 P/2 R/V S/M J/L A/WHITE BLUE C/PILOT)';
await T('SIGMETs are reduced to polygons; the autorouter routes are gone', async () => {
  mock(() => J({}));
  for (const r of ['/route', '/fpl', '/aircraft']) assert.equal((await call(r, { method: 'POST', body: '{}' })).status, 404, r);
  assert.equal(calls.length, 0);
  mock(u => J([{ firId: 'EDGG', firName: 'LANGEN', hazard: 'TS', qualifier: 'EMBD', validTimeFrom: 1, validTimeTo: 2, base: 0, top: 30000, coords: [{ lat: 50, lon: 8 }, { lat: 50, lon: 9 }, { lat: 49, lon: 9 }], rawSigmet: 'EDGG SIGMET 1' }, { firId: 'X', coords: [] }]));
  const j = await (await call('/sigmet')).json();
  assert.equal(j.sigmets.length, 1); assert.deepEqual(j.sigmets[0].coords[1], [50, 9]); assert.equal(j.sigmets[0].hazard, 'TS');
  assert.match(calls[0].u, /isigmet\?format=json/);
});

await T('Tiles: openAIP tile with the server key, only for allowed pages (Referer), cached for a day', async () => {
  mock(() => new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { 'content-type': 'image/png' } }));
  const env = { OPENAIP_KEY: 'k&1' }, get = (p, ref) => worker.fetch(new Request('https://proxy.example' + p, { headers: ref ? { referer: ref } : {} }), env);
  let r = await get('/tiles/8/134/88.png', 'https://timmsch.github.io/wnpfa-flight-preparation/');
  assert.equal(r.status, 200); assert.equal(r.headers.get('content-type'), 'image/png'); assert.match(r.headers.get('cache-control'), /max-age=86400/);
  assert.equal(calls[0].u, 'https://api.tiles.openaip.net/api/data/openaip/8/134/88.png?apiKey=k%261');
  assert.equal((await get('/tiles/8/134/88.png', 'https://evil.example/')).status, 403);
  assert.equal((await get('/tiles/8/134/88.png')).status, 403);
  assert.equal((await get('/tiles/3/9/1.png', 'https://timmsch.github.io/')).status, 404);
  assert.equal(calls.length, 1);
});
await T('Airspace: openAIP polygons with limits, the key goes in the header; key from the server secret OPENAIP_KEY; refuses without it or with a huge box', async () => {
  mock((u, init) => J({ totalPages: 1, items: [{ name: 'STUTTGART CTR', type: 4, icaoClass: 3, lowerLimit: { value: 0, unit: 1, referenceDatum: 0 }, upperLimit: { value: 3500, unit: 1, referenceDatum: 1 },
    geometry: { type: 'Polygon', coordinates: [[[9.1, 48.6], [9.3, 48.6], [9.3, 48.8], [9.1, 48.6]]] } }, { name: 'X', type: 1, geometry: { type: 'Point', coordinates: [1, 2] } }] }));
  const j = await (await call('/airspace', { method: 'POST', body: JSON.stringify({ key: 'ignored', bbox: [8, 48, 11, 50], countries: ['de', 'DE', 'xx1'] }) }, { OPENAIP_KEY: 'k1' })).json();
  assert.equal(j.airspaces.length, 1); assert.deepEqual(j.airspaces[0].poly[1], [48.6, 9.3]); assert.deepEqual(j.airspaces[0].hi, { v: 3500, u: 1, d: 1 });
  assert.equal(calls[0].init.headers['x-openaip-api-key'], 'k1'); assert.match(calls[0].u, /country=DE$/); assert.equal(calls.length, 1);
  const far = await (await call('/airspace', { method: 'POST', body: JSON.stringify({ bbox: [0, 40, 2, 42], countries: ['DE'] }) }, { OPENAIP_KEY: 'k1' })).json(); assert.equal(far.airspaces.length, 0);
  assert.equal((await call('/airspace', { method: 'POST', body: JSON.stringify({ bbox: [8, 48, 11, 50] }) }, { OPENAIP_KEY: 'k1' })).status, 400);
  mock(() => J({}));
  assert.equal((await call('/airspace', { method: 'POST', body: JSON.stringify({ key: 'k', bbox: [8, 48, 11, 50], countries: ['DE'] }) })).status, 503);
  assert.equal((await call('/airspace', { method: 'POST', body: JSON.stringify({ bbox: [0, 30, 40, 70], countries: ['DE'] }) }, { OPENAIP_KEY: 'k1' })).status, 400);
  assert.equal(calls.length, 0);
});

/* ---------- Aircraft Info Desk ---------- */
const AID_RES = { data: [{ callsign: 'D-EABC', resource_type: 'MOT', status: 'airworthy', status_until: '', current_hours: 1234.5, next_check_at_hours: 1300 },
  { callsign: 'D-ELPA', resource_type: 'MOT', status: 'Grounded', status_until: 'until 20.12.', current_hours: '812.3', next_check_at_hours: null },
  { callsign: 'Theorie', resource_type: 'ROOM', status: 'airworthy', status_until: '', current_hours: 0, next_check_at_hours: 50 }], meta: { limit: 500, offset: 0, total: 3 } };
const AID_FND = { data: [{ id: 1, callsign: 'D-EABC', incident: 'Oil leak observed near cowling', reported_at: '2026-01-15 09:00:00', status: 'pending', remarks: 'To be inspected by mechanic', no_of_attachments: 1, attachments: [] },
  { id: 2, callsign: 'D-EABC', incident: 'Old one', reported_at: '2025-01-15 09:00:00', status: 'done', remarks: '', no_of_attachments: 0, attachments: [] },
  { id: 3, callsign: 'D-ELPA', incident: 'Landing light u/s', reported_at: '2026-02-01 10:00:00', status: 'hold item', remarks: '', no_of_attachments: 0, attachments: [] }], meta: { limit: 500, offset: 0, total: 3 } };
const aidMock = () => mock(u => /resources/.test(u) ? J(AID_RES) : /findingsfromflight/.test(u) ? J(AID_FND) : J({}, 404));
await T('AID: address and key come from the worker settings for everyone; the app sends neither', async () => {
  const env = { ACCOUNTS: memKV(), AID_URL: 'https://aid.example/srv', AID_KEY: 'server-key' }; aidMock();
  const { aid } = await import('./proxy.js');
  const j = await aid({}, env);
  assert.ok(Array.isArray(j.resources) && j.resources.length);
  assert.ok(calls.length && calls.every(c => c.u.startsWith('https://aid.example/srv/api/public/v1/') && c.init.headers['X-API-Key'] == 'server-key'), 'server address and key used');
  await assert.rejects(aid({}, { ACCOUNTS: memKV() }), e => e.status == 400 && /not set up on the server/.test(e.message));
});
await T('AID: status and open findings, key in X-API-Key, base completed, signed-in only, cached 10 min', async () => {
  const env = AENV(), { token } = await reg(env);
  aidMock();
  assert.equal((await A(env, '/aid', 'POST', { base: 'https://aid.example/club', key: 'k1' })).status, 401);
  const j = await (await A(env, '/aid', 'POST', { base: 'https://aid.example/club/', key: 'k1' }, token)).json();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].u, 'https://aid.example/club/api/public/v1/basics/resources?limit=500&offset=0');
  assert.equal(calls[0].init.headers['X-API-Key'], 'k1'); assert.match(calls[0].init.headers['User-Agent'], /WNPFA/);
  assert.deepEqual(j.resources[1], { reg: 'D-ELPA', type: 'MOT', status: 'grounded', until: 'until 20.12.', hours: 812.3, next: null });
  assert.deepEqual(j.findings.map(f => f.id), [1, 3]); assert.equal(j.findings[0].att, 1); assert.equal(j.findings[1].status, 'hold item');
  const k = await (await A(env, '/aid', 'POST', { base: 'https://aid.example/club/api/public/v1', key: 'k1' }, token)).json();
  assert.equal(calls.length, 2); assert.equal(k.cached, true);
});
await T('AID: pages through long lists', async () => {
  const many = n => Array.from({ length: n }, (_, i) => ({ callsign: 'D-E' + i, status: 'airworthy' }));
  mock(u => /resources/.test(u) ? J({ data: /offset=0/.test(u) ? many(500) : many(20), meta: { total: 520 } }) : J({ data: [], meta: { total: 0 } }));
  const j = await (await call('/aid', { method: 'POST', body: JSON.stringify({ base: 'https://aid.example/x', key: 'k' }) })).json();
  assert.equal(j.resources.length, 520); assert.equal(calls.length, 3); assert.match(calls[1].u, /offset=500/);
});
await T('AID: rejected key is 403 (does not sign the user out), http and missing key refused, stale answer when AID fails', async () => {
  mock(() => J({ error: 'nope' }, 401));
  let r = await call('/aid', { method: 'POST', body: JSON.stringify({ base: 'https://aid.example/x', key: 'bad' }) });
  assert.equal(r.status, 403); assert.match((await r.json()).error, /rejected the API key/);
  assert.equal((await call('/aid', { method: 'POST', body: JSON.stringify({ base: 'http://aid.example/x', key: 'k' }) })).status, 400);
  assert.equal((await call('/aid', { method: 'POST', body: JSON.stringify({ base: 'https://aid.example/x' }) })).status, 400);
  const env = { ACCOUNTS: memKV() }; aidMock();
  const old = { at: Date.now() - 3600e3, resources: [{ reg: 'D-EABC', status: 'airworthy' }], findings: [] };
  const { aid } = await import('./proxy.js');
  const ck = 'aid:' + Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('https://aid.example/x/api/public/v1|k')))).map(b => b.toString(16).padStart(2, '0')).join('');
  await env.ACCOUNTS.put(ck, JSON.stringify(old));
  mock(() => J({}, 429));
  const j = await aid({ base: 'https://aid.example/x', key: 'k' }, env);
  assert.equal(j.cached, true); assert.match(j.stale, /request limit/); assert.equal(j.resources[0].reg, 'D-EABC');
});

await T('AID: Retry-After is honoured, a rejected key or IP ban stops further requests, a key without fault-book access still shows the status', async () => {
  const env = { ACCOUNTS: memKV() }, { aid } = await import('./proxy.js'), body = { base: 'https://aid.example/y', key: 'k2' };
  mock(() => new Response(JSON.stringify({ error: { code: 'RATE_LIMITED', message: 'Rate limit exceeded.', details: [{ limit: 100, retryAfter: 120 }] } }), { status: 429, headers: { 'retry-after': '120' } }));
  await assert.rejects(aid(body, env), e => e.status == 429 && /request limit/.test(e.message));
  assert.equal(calls.length, 1);
  await assert.rejects(aid(body, env), e => /Next try after/.test(e.message));
  assert.equal(calls.length, 1, 'no request during Retry-After');
  const env2 = { ACCOUNTS: memKV() };
  mock(() => J({ error: { code: 'IP_BANNED', message: 'banned', details: [] } }, 403));
  await assert.rejects(aid(body, env2), e => e.status == 403 && /banned this server/.test(e.message));
  await assert.rejects(aid(body, env2)); assert.equal(calls.length, 1, 'no request after a ban');
  const env3 = { ACCOUNTS: memKV() };
  mock(u => /resources/.test(u) ? J(AID_RES) : J({ error: { code: 'ROUTE_NOT_ALLOWED', message: 'no', details: [] } }, 403));
  const j = await aid(body, env3);
  assert.equal(j.resources.length, 2); assert.deepEqual(j.findings, []); assert.match(j.warn, /fault book/);
});

await T('AID: 400 is not retried, unreadable answers and network errors pause with doubling waits, logs never contain the key, success clears the pause', async () => {
  const { aid } = await import('./proxy.js'), body = { base: 'https://aid.example/z', key: 'SECRET-KEY-123' }, logs = [], cl = console.log;
  console.log = (...a) => logs.push(a.join(' '));
  try {
    let env = { ACCOUNTS: memKV() };
    mock(() => J({ error: { code: 'INVALID_PARAMETERS', message: 'limit must be 1..500', details: [{ field: 'limit' }] } }, 400));
    await assert.rejects(aid(body, env), e => e.status == 400 && /INVALID_PARAMETERS: limit must be 1\.\.500/.test(e.message));
    await assert.rejects(aid(body, env)); assert.equal(calls.length, 1, 'no blind retry after 400');
    env = { ACCOUNTS: memKV() };
    mock(() => new Response('<html>oops</html>', { status: 200 }));
    await assert.rejects(aid(body, env), e => e.status == 502 && /could not be read/.test(e.message));
    const h = Object.keys(Object.fromEntries(env.ACCOUNTS.m)).find(k => k.startsWith('aidb:'));
    let b = JSON.parse(env.ACCOUNTS.m.get(h).v); assert.equal(b.n, 1); assert.ok(b.until - Date.now() > 590e3 && b.until - Date.now() <= 600e3);
    b.until = 0; await env.ACCOUNTS.put(h, JSON.stringify(b));
    mock(() => { throw new TypeError('fetch failed'); });
    await assert.rejects(aid(body, env), e => e.status == 504 && /could not be reached/.test(e.message));
    b = JSON.parse(env.ACCOUNTS.m.get(h).v); assert.equal(b.n, 2); assert.ok(b.until - Date.now() > 1190e3, 'second failure waits 20 min');
    b.until = 0; await env.ACCOUNTS.put(h, JSON.stringify(b)); aidMock();
    const j = await aid(body, env); assert.equal(j.resources.length, 2); assert.equal(env.ACCOUNTS.m.has(h), false, 'pause cleared');
    assert.ok(logs.length >= 3); assert.ok(logs.every(l => !l.includes('SECRET-KEY-123')), 'no key in logs');
    assert.equal(calls[0].init.headers.accept, 'application/json'); assert.ok(calls[0].init.signal, 'request has a timeout');
  } finally { console.log = cl; }
});

const PHOTO = 'iVBORw0KGgo=';
const phAnswer = (flights, extra = {}) => J({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ flights, note: '' }) }], ...extra });
await T('Photo import: signed-in only, sends images with schema to Claude, returns cleaned flights', async () => {
  const env = { ...AENV(), ANTHROPIC_KEY: 'sk-test' }, { token } = await reg(env);
  mock(() => phAnswer([{ date: '2024-05-01', dep: 'EDNY', arr: 'EDTY', off: '09:10', on: '10:05', tot: '0:55', reg: 'D-ELPA', type: 'P28A', picName: 'SELF', ldgD: '1', ldgN: '', unsure: ['on', 'bogus'], extra: 'x' }]));
  assert.equal((await A(env, '/photolog', 'POST', { images: [{ type: 'image/jpeg', data: PHOTO }] })).status, 401);
  const r = await A(env, '/photolog', 'POST', { images: [{ type: 'image/jpeg', data: PHOTO }], year: 2024 }, token), j = await r.json();
  assert.equal(r.status, 200);
  const c = calls.find(x => /anthropic/.test(x.u)), b = JSON.parse(c.init.body);
  assert.equal(c.u, 'https://api.anthropic.com/v1/messages'); assert.equal(c.init.headers['x-api-key'], 'sk-test');
  assert.equal(b.model, 'claude-opus-5-5'); assert.equal(b.output_config.format.type, 'json_schema'); assert.equal(b.fallbacks, 'default');
  assert.equal(b.messages[0].content[0].type, 'image'); assert.equal(b.messages[0].content[0].source.data, PHOTO); assert.match(b.messages[0].content[1].text, /2024/);
  assert.equal(j.flights.length, 1); assert.equal(j.flights[0].dep, 'EDNY'); assert.equal(j.flights[0].ldgN, ''); assert.deepEqual(j.flights[0].unsure, ['on']); assert.equal(j.flights[0].extra, undefined);
});
await T('Photo import: refuses bad input, missing key, refusals and the daily limit', async () => {
  const env = { ...AENV(), ANTHROPIC_KEY: 'sk-test' }, { token } = await reg(env), P = b => A(env, '/photolog', 'POST', b, token);
  mock(() => phAnswer([]));
  assert.equal((await P({ images: [] })).status, 400);
  assert.equal((await P({ images: [{ type: 'application/pdf', data: PHOTO }] })).status, 400);
  assert.equal((await P({ images: Array(5).fill({ type: 'image/jpeg', data: PHOTO }) })).status, 400);
  const e2 = AENV(), t2 = (await reg(e2)).token;
  assert.equal((await A(e2, '/photolog', 'POST', { images: [{ type: 'image/jpeg', data: PHOTO }] }, t2)).status, 503);
  mock(() => J({ stop_reason: 'refusal', content: [] }));
  assert.equal((await P({ images: [{ type: 'image/jpeg', data: PHOTO }] })).status, 422);
  mock(() => phAnswer([]));
  for (let i = 0; i < 14; i++) await P({ images: Array(4).fill({ type: 'image/jpeg', data: PHOTO }) });
  assert.equal((await P({ images: Array(4).fill({ type: 'image/jpeg', data: PHOTO }) })).status, 429);
});

await T('Photo import without an Anthropic key: Workers AI reads each photo with the JSON schema, free allowance errors are clear', async () => {
  const seen = [], AI = { run: async (m, inp) => { seen.push({ m, inp }); return seen.length == 1 ? { response: { flights: [{ date: '2024-05-01', dep: 'EDNY', arr: 'EDTY', tot: '0:55', unsure: [] }], note: '' } } : { response: '```json\n{"flights":[{"date":"2024-05-02","dep":"EDTY","arr":"EDNY","tot":"1:05","unsure":["tot"]}],"note":"blurred"}\n```' }; } };
  const env = { ...AENV(), AI }, { token } = await reg(env);
  mock(() => J({}, 500));
  const j = await (await A(env, '/photolog', 'POST', { images: [{ type: 'image/jpeg', data: PHOTO }, { type: 'image/png', data: PHOTO }], year: 2024 }, token)).json();
  assert.equal(calls.filter(c => /anthropic/.test(c.u)).length, 0, 'no paid API call');
  assert.equal(seen.length, 2); assert.equal(seen[0].m, '@cf/meta/llama-4-scout-17b-16e-instruct'); assert.equal(seen[0].inp.response_format.type, 'json_schema');
  const u = seen[1].inp.messages[1].content; assert.equal(u[1].image_url.url, 'data:image/png;base64,' + PHOTO); assert.match(u[0].text, /photo 2 of 2.*2024/);
  assert.equal(j.engine, 'workers-ai'); assert.deepEqual(j.flights.map(f => f.date), ['2024-05-01', '2024-05-02']); assert.deepEqual(j.flights[1].unsure, ['tot']); assert.equal(j.note, 'blurred');
  const env2 = { ...AENV(), AI: { run: async () => { throw new Error('4006: you have used up your daily free allocation of 10,000 neurons'); } } }, t2 = (await reg(env2)).token;
  const r = await A(env2, '/photolog', 'POST', { images: [{ type: 'image/jpeg', data: PHOTO }] }, t2);
  assert.equal(r.status, 429); assert.match((await r.json()).error, /free daily allowance/);
});

const AIDF = { data: [
  { id: '1', callsign: 'D-EKDM', flightDate: '2026-11-02', customerNoCrew1: '500', customerNoCrew2: '', customerNoInstructor: '', picOnBoard: 'crew1', departureLoc: 'EDDR', landingLoc: 'EDDR', blockOffTime: '09:25:00', blockOnTime: '10:50:00', blockTime: '01:25:00', ifrTime: '00:00', nightTime: '00:00', landings: 3, landingsNight: 0, flightType: 'Reiseflug', comment: '', lessons: [], licCheckFlight: false, licProficiencyCheck: false },
  { id: '2', callsign: 'D-EKDM', flightDate: '2026-11-03', customerNoCrew1: '777', customerNoCrew2: '', customerNoInstructor: '500', picOnBoard: 'instructor', departureLoc: 'EDDR', landingLoc: 'EDRZ', blockOffTime: '17:00:00', blockOnTime: '18:10:00', blockTime: '01:10:00', ifrTime: '00:00', nightTime: '00:40', landings: 2, landingsNight: 2, flightType: 'Schulung', comment: 'ok', lessons: [{ abbreviation: 'N1' }], licCheckFlight: false, licProficiencyCheck: false },
  { id: '3', callsign: 'D-ECVK', flightDate: '2026-11-03', customerNoCrew1: '888', customerNoCrew2: '', customerNoInstructor: '', picOnBoard: 'crew1', departureLoc: 'EDDR', landingLoc: 'EDDR', blockOffTime: '12:00:00', blockOnTime: '12:30:00', blockTime: '00:30:00', landings: 1, landingsNight: 0 }],
  meta: { limit: 500, offset: 0, total: 3 } };
await T('AID flights: only own flights, function from the crew role, other crew by name, signed-in only', async () => {
  const env = AENV(), { token } = await reg(env);
  mock(u => /basics\/flights/.test(u) ? J(AIDF) : /basics\/users\/777/.test(u) ? J({ customerNo: '777', firstName: 'Stu', lastName: 'Dent', email: 'x@y', phoneMobile: '1' }) : J({}, 404));
  const q = { base: 'https://aid.example/club', key: 'k1', cust: '500', from: '2026-11-01', to: '2026-11-30' };
  assert.equal((await A(env, '/aid/flights', 'POST', q)).status, 401);
  const j = await (await A(env, '/aid/flights', 'POST', q, token)).json();
  assert.equal(calls[0].u, 'https://aid.example/club/api/public/v1/basics/flights?from_date=2026-11-01&to_date=2026-11-30&limit=500&offset=0');
  assert.equal(j.flights.length, 2); assert.equal(j.total, 3);
  const [a, b] = j.flights;
  assert.deepEqual([a.date, a.dep, a.off, a.on, a.reg, a.tot, a.ldgD, a.ldgN, a.picName, a.fnRaw, a.crew], ['2026-11-02', 'EDDR', '09:25', '10:50', 'D-EKDM', '1:25', '3', '0', 'SELF', 'PIC', '']);
  assert.deepEqual([b.picName, b.fnRaw, b.crew, b.night, b.ldgD, b.ldgN, b.rmk], ['SELF', 'PIC INSTR', 'Stu Dent', '0:40', '0', '2', 'Schulung · N1 · ok']);
  assert.ok(!JSON.stringify(j).includes('x@y'), 'no contact data of others');
  const n = calls.length; await A(env, '/aid/flights', 'POST', q, token); assert.equal(calls.filter(c => /users/.test(c.u)).length, 1, 'names cached'); assert.ok(calls.length > n);
});
await T('AID flights: checks customer number and date range', async () => {
  const env = AENV(), { token } = await reg(env), P = b => A(env, '/aid/flights', 'POST', { base: 'https://aid.example/club', key: 'k1', cust: '500', from: '2026-01-01', to: '2026-01-31', ...b }, token);
  mock(() => J(AIDF));
  assert.equal((await P({ cust: '' })).status, 400); assert.equal((await P({ from: '2026-02-01' })).status, 400); assert.equal((await P({ from: '2024-01-01' })).status, 400);
  assert.equal(calls.length, 0);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
