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
await T('FAA NOTAMs with the client ID and secret from Settings, even without worker secrets', async () => {
  mock((u, init) => { assert.equal(init.headers.client_id, 'mine'); assert.equal(init.headers.client_secret, 'pw2'); return J({ items: [] }); });
  const j = await (await call('/notams', { method: 'POST', body: JSON.stringify({ locations: ['EDDS'], faa: { id: ' mine ', secret: 'pw2' } }) })).json();
  assert.equal(j.source, 'FAA'); assert.equal(calls.length, 1);
  mock(() => J({}, 401));
  const r = await call('/notams', { method: 'POST', body: JSON.stringify({ locations: ['EDDS'], faa: { id: 'x', secret: 'y' } }) });
  assert.equal(r.status, 502); assert.match((await r.json()).error, /in Settings/);
});
await T('No source configured gives a clear error', async () => {
  const r = await call('/notams', { method: 'POST', body: JSON.stringify({ locations: ['EDDS'] }) });
  assert.equal(r.status, 400); assert.match((await r.json()).error, /autorouter login or your FAA NOTAM API client ID and secret in Settings/);
});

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
await T('Accounts: clear error when KV is not bound; CORS allows Authorization', async () => {
  const r = await A({}, '/auth/login', 'POST', { email: 'a@b.de', password: 'x' }); assert.equal(r.status, 501);
  const p = await call('/data', { method: 'OPTIONS' }); assert.match(p.headers.get('access-control-allow-headers'), /authorization/); assert.match(p.headers.get('access-control-allow-methods'), /PUT/);
});

const FPL = '(FPL-DELPA-VG -P28A/L -SDFGY/S -EDDS1200 -N0110VFR DCT -EDNY0050 EDTY -DOF/261220 -E/0430 P/2 R/V S/M J/L A/WHITE BLUE C/PILOT)';
await T('Flight plan: file stores an external route, then files it with that route ID', async () => {
  const eobt = Math.round(Date.now() / 1000) + 7200;
  mock((u, init) => {
    if (u.endsWith('oauth2/token')) return J({ access_token: 'tok', expires_in: 3600 });
    if (u.endsWith('/router') && init.method == 'POST') return J('EDDS-EDNY-abc123');
    if (/\/router\/EDDS-EDNY-abc123$/.test(u) && init.method == 'PUT') return J({ status: 'success' });
    if (/flightplan\/file\/EDDS-EDNY-abc123$/.test(u)) return J({ flightid: 2763, trackingkey: 'L5ZS', queued: false });
    return J({ error: 'unexpected ' + u }, 500);
  });
  const r = await call('/fpl', { method: 'POST', body: JSON.stringify({ action: 'file', autorouter: { user: 'u@x.de', pass: 'p' }, fpl: FPL, departure: 'EDDS', eobt }) });
  const j = await r.json(); assert.equal(r.status, 200, JSON.stringify(j));
  assert.deepEqual([j.flightid, j.trackingkey, j.queued, j.routeid, j.token], [2763, 'L5ZS', false, 'EDDS-EDNY-abc123', 'tok']);
  const rb = JSON.parse(calls.find(c => c.u.endsWith('/router')).init.body); assert.equal(rb.fpl, FPL); assert.equal(rb.departuretime, eobt); assert.equal(rb.aircraftid, 0);
  const fb = JSON.parse(calls.find(c => /flightplan\/file\//.test(c.u)).init.body); assert.equal(fb.fpl, FPL); assert.equal(fb.force, false);
  assert.equal(calls.find(c => /flightplan\/file\//.test(c.u)).init.headers.authorization, 'Bearer tok');
});
await T('Flight plan: validate returns the IFPS answer; errors from autorouter are passed on', async () => {
  mock(u => u.includes('flightplan/validate') ? J({ validation: 'NO ERRORS' }) : J({ access_token: 't2' }));
  let j = await (await call('/fpl', { method: 'POST', body: JSON.stringify({ action: 'validate', autorouter: { user: 'u', pass: 'p' }, fpl: FPL }) })).json();
  assert.equal(j.validation, 'NO ERRORS'); assert.match(calls.find(c => c.u.includes('validate')).u, /fpl=(\(|%28)FPL-DELPA-VG/);
  mock(u => u.includes('flightplan/file') ? J({ error: 'ROUTE52: THE DCT SEGMENT IS NOT AVAILABLE' }) : u.endsWith('/router') ? J({ routeid: 'R1' }) : J({ access_token: 't3' }));
  const r = await call('/fpl', { method: 'POST', body: JSON.stringify({ action: 'file', autorouter: { user: 'u', pass: 'p' }, fpl: FPL, departure: 'EDDS', eobt: Date.now() / 1000 + 3600 }) });
  assert.equal(r.status, 400); assert.match((await r.json()).error, /ROUTE52/);
});
await T('Flight plan: refuses without login, with a malformed plan or a past EOBT; cancel posts the reason', async () => {
  mock(() => J({}));
  assert.equal((await call('/fpl', { method: 'POST', body: JSON.stringify({ action: 'file', fpl: FPL }) })).status, 400);
  assert.equal((await call('/fpl', { method: 'POST', body: JSON.stringify({ action: 'validate', autorouter: { user: 'u', pass: 'p' }, fpl: 'hello' }) })).status, 400);
  assert.equal((await call('/fpl', { method: 'POST', body: JSON.stringify({ action: 'file', autorouter: { user: 'u', pass: 'p' }, fpl: FPL, departure: 'EDDS', eobt: 1000 }) })).status, 400);
  assert.equal(calls.length, 0, 'nothing sent to autorouter');
  mock(u => u.includes('/cancel') ? J({ status: 'success' }) : J({ access_token: 't4' }));
  const j = await (await call('/fpl', { method: 'POST', body: JSON.stringify({ action: 'cancel', autorouter: { user: 'u', pass: 'p' }, id: 2763, reason: 'Weather' }) })).json();
  assert.equal(j.status, 'success'); const c = calls.find(x => x.u.includes('/cancel')); assert.match(c.u, /flightplan\/file\/2763\/cancel$/); assert.equal(String(c.init.body), 'reason=Weather');
});

await T('IFR route: start sends the request to the autorouter router, poll returns solutions with waypoints', async () => {
  mock((u, init) => {
    if (u.endsWith('oauth2/token')) return J({ access_token: 'tok', expires_in: 3600 });
    if (u.endsWith('/router') && init.method == 'POST') return J('EDDS-EDDN-xyz');
    if (u.includes('/longpoll')) return J([{ cmdname: 'autoroute', status: 'starting' }, { cmdname: 'log', item: 'fplvalidation', text: 'NO ERRORS' },
      { cmdname: 'solution', fpl: '(FPL-ZZZZZ-IG -P28A/L -SDFGY/S -EDDS0900 -N0120F070 ROTWE DCT TEDGO -EDDN0045)', routedist: 81.2, routetime: 2700, gcdist: 79.5, maxaltitude: 7000, maxaltitudemode: 'std',
        fplan: [{ name: 'STUTTGART', icao: 'EDDS', coordlatdeg: 48.69, coordlondeg: 9.22, altitude: 1200, flightrules: 'ifr', flighttime: 0 }, { name: '', coordlatdeg: 49, coordlondeg: 10 },
          { name: 'TEDGO', icao: '', coordlatdeg: 49.2, coordlondeg: 10.5, altitude: 7000, altmode: 'std', flightrules: 'ifr', pathcode: 'Airway', pathname: 'T123', flighttime: 1500 },
          { name: 'NUERNBERG', icao: 'EDDN', coordlatdeg: 49.5, coordlondeg: 11.08, altitude: 1046, flightrules: 'ifr', flighttime: 2700 }] },
      { cmdname: 'autoroute', status: 'stopping', routesuccess: true }]);
    return J({ error: 'unexpected ' + u }, 500);
  });
  let j = await (await call('/route', { method: 'POST', body: JSON.stringify({ action: 'start', autorouter: { user: 'u', pass: 'p' }, departure: 'edds', destination: 'EDDN', alternate: 'EDQD', departuretime: 1800000000, minlevel: 50, maxlevel: 100 }) })).json();
  assert.equal(j.id, 'EDDS-EDDN-xyz');
  const rb = JSON.parse(calls.find(c => c.u.endsWith('/router')).init.body);
  assert.deepEqual([rb.departure, rb.destination, rb.alternate1, rb.minlevel, rb.maxlevel, rb.forceenrouteifr, rb.usewind], ['EDDS', 'EDDN', 'EDQD', 50, 100, true, true]);
  j = await (await call('/route', { method: 'POST', body: JSON.stringify({ action: 'poll', autorouter: { user: 'u', token: 'tok' }, id: 'EDDS-EDDN-xyz' }) })).json();
  const sol = j.msgs.find(m => m.cmd == 'solution');
  assert.equal(sol.dist, 81.2); assert.equal(sol.pts.length, 3, 'unnamed points dropped'); assert.equal(sol.pts[1].via, 'T123');
  assert.ok(j.msgs.some(m => m.cmd == 'autoroute' && m.success === true)); assert.ok(j.msgs.some(m => m.text == 'NO ERRORS'));
  assert.match(calls.find(c => c.u.includes('longpoll')).init.method, /PUT/);
});
await T('Your own route: autorouter decodes the flight plan with current navdata (no routing), then the session is closed', async () => {
  mock((u, init) => {
    if (u.endsWith('oauth2/token')) return J({ access_token: 'tok', expires_in: 3600 });
    if (u.endsWith('/router') && init.method == 'POST') return J('EDDS-EDDK-dec');
    if (u.includes('/longpoll')) return J([{ cmdname: 'fpl', fpl: '(FPL-X)', routedist: 190.4, fplan: [{ name: 'STUTTGART', icao: 'EDDS', coordlatdeg: 48.69, coordlondeg: 9.22 },
      { name: 'TEDGO', icao: '', coordlatdeg: 49.4, coordlondeg: 9.6, pathname: 'T161' }, { name: 'WARBURG', icao: 'WRB', coordlatdeg: 51.5057, coordlondeg: 9.1109 }, { name: 'KOELN', icao: 'EDDK', coordlatdeg: 50.87, coordlondeg: 7.14 }] }]);
    if (u.includes('/close')) return J(true);
    return J({ error: 'unexpected ' + u }, 500);
  });
  const fpl = '(FPL-DELPA-IG -P28A/L -SDFGY/S -EDDS0900 -N0110F070 DCT TEDGO T161 WRB DCT -EDDK0200 -0)';
  const j = await (await call('/route', { method: 'POST', body: JSON.stringify({ action: 'decode', autorouter: { user: 'u', pass: 'p' }, fpl, aircraftid: 7 }) })).json();
  assert.equal(j.pts.length, 4); assert.equal(j.pts[1].via, 'T161'); assert.equal(j.dist, 190.4);
  const rb = JSON.parse(calls.find(c => c.u.endsWith('/router')).init.body); assert.equal(rb.fpl, fpl); assert.equal(rb.aircraftid, 7); assert.equal(rb.departure, undefined, 'no routing');
  assert.ok(calls.some(c => c.u.includes('/close')), 'closed');
  mock(() => J({}));
  assert.equal((await call('/route', { method: 'POST', body: JSON.stringify({ action: 'decode', autorouter: { user: 'u', pass: 'p' }, fpl: 'DCT WRB' }) })).status, 400);
});
await T('IFR route: refuses without login or ICAO codes; SIGMETs are reduced to polygons', async () => {
  mock(() => J({}));
  assert.equal((await call('/route', { method: 'POST', body: JSON.stringify({ action: 'start', departure: 'EDDS', destination: 'EDDN' }) })).status, 400);
  assert.equal((await call('/route', { method: 'POST', body: JSON.stringify({ action: 'start', autorouter: { user: 'u', pass: 'p' }, departure: 'DE-0280', destination: 'EDDN' }) })).status, 400);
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

await T('Aircraft: list with performance summary and full definition, token from the login', async () => {
  mock((u, init) => {
    if (u.endsWith('/oauth2/token')) return J({ access_token: 'tok', expires_in: 3600 });
    if (u.includes('/aircraft?')) return J({ page: 1, total: 1, records: 1, rows: [{ id: 123, uid: 42, callsign: 'DEXXX', manufacturer: 'Piper', model: 'PA-28-181', year: 1979, defaultaircraft: true, modelchecked: true, mtom: 2550, fuelunit: 'usgal', massunit: 'lb' }] });
    if (/\/aircraft\/123$/.test(u)) return J({ callsign: 'DEXXX', icaotypename: 'P28A', equipment: 'SDFGY', transponder: 'S' });
    return J({ error: 'unexpected ' + u }, 500);
  });
  let r = await call('/aircraft', { method: 'POST', body: JSON.stringify({ action: 'list', autorouter: { user: 'a@b.c', pass: 'x' } }) });
  let j = await r.json();
  assert.equal(r.status, 200); assert.equal(j.rows.length, 1); assert.equal(j.rows[0].callsign, 'DEXXX'); assert.equal(j.rows[0].def, true); assert.equal(j.token, 'tok');
  assert.match(calls[1].u, /details=yes/); assert.equal(calls[1].init.headers.authorization, 'Bearer tok');
  r = await call('/aircraft', { method: 'POST', body: JSON.stringify({ action: 'get', id: 123, autorouter: { user: 'a@b.c', token: 'tok' } }) });
  j = await r.json(); assert.equal(j.aircraft.icaotypename, 'P28A'); assert.equal(calls.length, 3); assert.match(calls[2].u, /aircraft\/123$/);
  r = await call('/aircraft', { method: 'POST', body: JSON.stringify({ action: 'get', id: 'x', autorouter: { user: 'a@b.c', token: 'tok' } }) }); assert.equal(r.status, 400);
  r = await call('/aircraft', { method: 'POST', body: JSON.stringify({ action: 'list' }) }); assert.equal(r.status, 400);
});

/* ---------- Aircraft Info Desk ---------- */
const AID_RES = { data: [{ callsign: 'D-EABC', resource_type: 'MOT', status: 'airworthy', status_until: '', current_hours: 1234.5, next_check_at_hours: 1300 },
  { callsign: 'D-ELPA', resource_type: 'MOT', status: 'Grounded', status_until: 'until 20.12.', current_hours: '812.3', next_check_at_hours: null },
  { callsign: 'Theorie', resource_type: 'ROOM', status: 'airworthy', status_until: '', current_hours: 0, next_check_at_hours: 50 }], meta: { limit: 500, offset: 0, total: 3 } };
const AID_FND = { data: [{ id: 1, callsign: 'D-EABC', incident: 'Oil leak observed near cowling', reported_at: '2026-01-15 09:00:00', status: 'pending', remarks: 'To be inspected by mechanic', no_of_attachments: 1, attachments: [] },
  { id: 2, callsign: 'D-EABC', incident: 'Old one', reported_at: '2025-01-15 09:00:00', status: 'done', remarks: '', no_of_attachments: 0, attachments: [] },
  { id: 3, callsign: 'D-ELPA', incident: 'Landing light u/s', reported_at: '2026-02-01 10:00:00', status: 'hold item', remarks: '', no_of_attachments: 0, attachments: [] }], meta: { limit: 500, offset: 0, total: 3 } };
const aidMock = () => mock(u => /resources/.test(u) ? J(AID_RES) : /findingsfromflight/.test(u) ? J(AID_FND) : J({}, 404));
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
