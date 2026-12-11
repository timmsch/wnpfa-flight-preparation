/* Tests for the data proxy. Run: node worker/test.mjs  (no install, no network: fetch is mocked) */
import assert from 'node:assert/strict';
import worker, { arToNotam, faaToNotam, ymdhm } from './proxy.js';

let pass = 0, fail = 0;
const T = async (name, fn) => { try { await fn(); pass++; console.log('pass', name); } catch (e) { fail++; console.log('FAIL', name, '\n ', e.message); } };
const ORIGIN = 'https://timmsch.github.io';
const call = (path, init = {}, env = {}) => worker.fetch(new Request('https://proxy.example' + path, { ...init, headers: { origin: ORIGIN, 'content-type': 'application/json', ...(init.headers || {}) } }), env);
let calls = [];
const mock = handler => { calls = []; globalThis.fetch = async (u, init = {}) => { calls.push({ u: String(u), init }); return handler(String(u), init); }; };
const J = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'content-type': 'application/json' } });

/* the documented autorouter example row (autorouter.aero/wiki/api/notams) */
const AR_ROW = { code23: 'FA', code45: 'LT', endvalidity: 1493596740, estimation: null, fir: 'EDGG', id: 1499589, itema: ['EDDS'], itemd: null,
  iteme: 'MIL SIDE NO TRANSIENT ALERT AVBL DLY 2000-0400, EXCEPT SELECTED\nFLIGHTS.', itemf: null, itemg: null, lat: 580814790, lon: 109959116, lower: 0,
  nof: 'ETCZ', number: 825, purpose: 'NBO ', radius: 5, referrednumber: 7633, referredseries: 'P', referredyear: 16, scope: 'A  ', series: 'P',
  startvalidity: 1485763560, traffic: 'IV', type: 'R', upper: 999, year: 17 };

await T('Unix time to NOTAM time (UTC)', () => assert.equal(ymdhm(1485763560), '1701300806'));
await T('autorouter row becomes an ICAO NOTAM text (documented example)', () => {
  const n = arToNotam(AR_ROW);
  assert.equal(n.id, 'P0825/17'); assert.equal(n.ad, 'EDDS');
  assert.equal(n.txt, 'P0825/17 NOTAMR P7633/16\nQ) EDGG/QFALT/IV/NBO/A/000/999/4840N00912E005\nA) EDDS B) 1701300806 C) 1704302359\nE) MIL SIDE NO TRANSIENT ALERT AVBL DLY 2000-0400, EXCEPT SELECTED\nFLIGHTS.');
});
await T('autorouter: open end is PERM, estimated end is EST, F) and G) kept', () => {
  const n = arToNotam({ ...AR_ROW, type: 'N', referrednumber: null, endvalidity: 4294967295, itemf: 'GND', itemg: '5500FT AMSL' });
  assert.match(n.txt, /^P0825\/17 NOTAMN\n/); assert.match(n.txt, /C\) PERM\n/); assert.match(n.txt, /\nF\) GND G\) 5500FT AMSL$/);
  assert.match(arToNotam({ ...AR_ROW, estimation: 'EST' }).txt, /C\) 1704302359 EST/);
});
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
await T('CORS preflight answers for the app origin', async () => {
  const r = await call('/notams', { method: 'OPTIONS' }); assert.equal(r.status, 204); assert.equal(r.headers.get('access-control-allow-origin'), ORIGIN);
});
await T('/wx returns the latest METAR and TAF per station from aviationweather.gov', async () => {
  mock(u => u.includes('/metar') ? J([{ icaoId: 'EDDS', rawOb: 'METAR EDDS 111350Z 28012KT 9999 FEW033 05/M01 Q1012' }, { icaoId: 'EDDS', rawOb: 'older' }]) : J([{ icaoId: 'EDDS', rawTAF: 'TAF EDDS 111100Z 1112/1212 29012KT 9999 FEW020' }]));
  const r = await call('/wx?ids=edds,EDNY,bad!'); const j = await r.json();
  assert.equal(r.status, 200); assert.equal(j.metar.EDDS, 'METAR EDDS 111350Z 28012KT 9999 FEW033 05/M01 Q1012'); assert.equal(j.taf.EDDS, 'TAF EDDS 111100Z 1112/1212 29012KT 9999 FEW020');
  assert.match(calls[0].u, /ids=EDDS,EDNY$/);
});
await T('NOTAMs via autorouter: login, paging, token returned to the app', async () => {
  const rows = Array.from({ length: 130 }, (_, i) => ({ ...AR_ROW, number: i + 1, type: 'N', referrednumber: null }));
  mock((u, init) => {
    if (u.endsWith('oauth2/token')) { assert.match(String(init.body), /client_id=me%40x.de/); return J({ access_token: 'tok1', expires_in: 3600, token_type: 'Bearer' }); }
    const off = +new URL(u).searchParams.get('offset'); assert.equal(init.headers.authorization, 'Bearer tok1');
    assert.deepEqual(JSON.parse(new URL(u).searchParams.get('itemas')), ['EDDS', 'EDGG']);
    return J({ total: 130, rows: rows.slice(off, off + 100) });
  });
  const r = await call('/notams', { method: 'POST', body: JSON.stringify({ locations: ['EDDS', 'EDGG'], autorouter: { user: 'me@x.de', pass: 'pw' } }) });
  const j = await r.json();
  assert.equal(r.status, 200); assert.equal(j.source, 'autorouter'); assert.equal(j.notams.length, 130); assert.equal(j.token, 'tok1');
  assert.equal(calls.filter(c => c.u.endsWith('oauth2/token')).length, 1);
});
await T('autorouter: a stored token is reused, and renewed once when expired', async () => {
  mock((u, init) => { if (u.endsWith('oauth2/token')) return J({ access_token: 'tok2', expires_in: 3600 }); return init.headers.authorization == 'Bearer old' ? J({}, 401) : J({ total: 1, rows: [AR_ROW] }); });
  const j = await (await call('/notams', { method: 'POST', body: JSON.stringify({ locations: ['EDDS'], autorouter: { user: 'me@x.de', pass: 'pw', token: 'old' } }) })).json();
  assert.equal(j.token, 'tok2'); assert.equal(j.notams.length, 1);
  mock(() => J({ total: 1, rows: [AR_ROW] }));
  const k = await (await call('/notams', { method: 'POST', body: JSON.stringify({ locations: ['EDDS'], autorouter: { user: 'me@x.de', pass: 'pw', token: 'good' } }) })).json();
  assert.equal(k.token, undefined); assert.equal(calls.length, 1);
});
await T('Wrong autorouter login falls back to the FAA with a warning', async () => {
  mock(u => u.endsWith('oauth2/token') ? J({ error: 'invalid_client', error_description: 'The client credentials are invalid' }, 403)
    : J({ items: [{ properties: { coreNOTAMData: { notam: { number: 'A0001/26', icaoLocation: 'EDDS', effectiveStart: '2026-12-01T00:00:00Z', effectiveEnd: 'PERM', text: 'X' } } } }] }));
  const j = await (await call('/notams', { method: 'POST', body: JSON.stringify({ locations: ['EDDS'], autorouter: { user: 'me@x.de', pass: 'bad' } }) }, { FAA_CLIENT_ID: 'id', FAA_CLIENT_SECRET: 's' })).json();
  assert.equal(j.source, 'FAA'); assert.match(j.warning, /credentials are invalid/); assert.equal(j.notams[0].id, 'A0001/26');
});
await T('Without autorouter login the FAA is used with the worker secrets', async () => {
  mock((u, init) => { assert.equal(init.headers.client_id, 'id'); return J({ items: [] }); });
  const j = await (await call('/notams', { method: 'POST', body: JSON.stringify({ locations: ['EDDS', 'EDNY'] }) }, { FAA_CLIENT_ID: 'id', FAA_CLIENT_SECRET: 's' })).json();
  assert.equal(j.source, 'FAA'); assert.equal(calls.length, 2); assert.match(calls[1].u, /icaoLocation=EDNY/);
});
await T('No source configured gives a clear error', async () => {
  const r = await call('/notams', { method: 'POST', body: JSON.stringify({ locations: ['EDDS'] }) });
  assert.equal(r.status, 400); assert.match((await r.json()).error, /autorouter login in Settings/);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
