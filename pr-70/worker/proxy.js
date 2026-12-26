/* WNPFA data proxy: a Cloudflare Worker that lets the web app read METAR/TAF from the
 * Aviation Weather Center and NOTAMs from autorouter (Eurocontrol EAD) or the FAA.
 * Those services do not allow calls from a browser page (no CORS) and the FAA needs a key,
 * so the app talks to this worker instead.
 *
 * Settings (Workers → your worker → Settings → Variables and Secrets):
 *   FAA_CLIENT_ID, FAA_CLIENT_SECRET  secrets from api.faa.gov, used when no autorouter login is sent
 *   ALLOWED_ORIGINS                   optional, comma-separated; default https://timmsch.github.io
 *   OPENAIP_KEY                       secret: openAIP API key for airspace data and map tiles (used for every user)
 *   ACCOUNTS                          KV namespace binding for user accounts (optional)
 *   INVITE_CODE                       secret; needed to create an account (invite-only)
 *
 * Routes:
 *   GET  /wx?ids=EDDS,EDNY      → {metar:{EDDS:'METAR …'}, taf:{EDDS:'TAF …'}}
 *   POST /notams                 body {locations:['EDDS','EDGG'], autorouter?:{user,pass,token}, faa?:{id,secret}}
 *                                → {source, notams:[{id, ad, txt}], token?, expires_in?, warning?}
 *   POST /fpl                    body {action, autorouter:{user,pass,token}, fpl?, eobt?, departure?, id?, reason?}
 *                                action validate → {validation} · file → {flightid, trackingkey, queued, routeid}
 *                                list → {rows:[{id, ifplid, eobt, departure, destination, callsign, status}]} · cancel → {status}
 *   POST /route                  body {action:'start'|'poll'|'stop'|'close', autorouter, departure?, destination?, alternate?, departuretime?, minlevel?, maxlevel?, id?}
 *                                start → {id} · poll → {msgs:[{cmd, status, error, fpl?, dist?, time?, pts?:[{name,icao,lat,lon,alt,rules,via}]}]}
 *   POST /airspace               body {bbox:[minLon,minLat,maxLon,maxLat], countries:['DE',…]} → {airspaces:[{name, type, cls, lo, hi, poly:[[lat,lon]]}]}  (openAIP, key OPENAIP_KEY)
 *   GET  /tiles/z/x/y.png        openAIP map tile (airspace, airports, navaids) with OPENAIP_KEY; only for pages from ALLOWED_ORIGINS (Referer)
 *   POST /aircraft               {action:'list'|'get', autorouter, id?} → {rows} | {aircraft}  (the user's autorouter aircraft)
 *   GET  /sigmet                 → {sigmets:[{fir, hazard, qual, from, to, base, top, coords:[[lat,lon]], raw}]}  (Aviation Weather Center)
 *   POST /aid                    body {base, key} → {at, resources:[{reg,type,status,until,hours,next}], findings:[{id,reg,txt,at,status,rmk,att}], cached?, stale?}
 *                                Aircraft Info Desk status and open findings; signed-in users only when ACCOUNTS is bound; cached 10 min per key
 *   GET  /                       → {ok:true, faa:boolean, accounts:boolean}
 *   Accounts (Authorization: Bearer <session token> unless noted):
 *   POST /auth/register {email,password,invite} · POST /auth/login {email,password} → {token,email,expires}
 *   POST /auth/logout · POST /auth/password {password,newPassword,conn?} · POST /auth/delete {password}
 *   GET  /data → {settings,flight,conn,logbook,at,flights:[{id,name,route,at}]} · PUT /data {settings?,flight?,conn?,logbook?}
 *   GET|PUT|DELETE /data/flights/<id>   one saved flight {name,flight}
 */
const AWC = 'https://aviationweather.gov/api/data/';
const AR = 'https://api.autorouter.aero/v1.0/';
const FAA = 'https://external-api.faa.gov/notamapi/v1/notams';
const ID = /^[A-Z0-9]{4}$/;
const MAX_LOC = 16, AR_PAGE = 100, AR_MAX = 1000;

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

const pad = (n, l) => String(n).padStart(l, '0');
/* unix seconds → YYMMDDHHMM (UTC), the NOTAM B)/C) format */
export function ymdhm(sec) {
  const d = new Date(sec * 1000);
  return pad(d.getUTCFullYear() % 100, 2) + pad(d.getUTCMonth() + 1, 2) + pad(d.getUTCDate(), 2) + pad(d.getUTCHours(), 2) + pad(d.getUTCMinutes(), 2);
}
/* Garmin semicircle-like units used by autorouter: value * 90 / 2^30 = degrees */
const garmin = v => v * 90 / 1073741824;
function qPos(lat, lon) {
  const f = (v, w, p, n) => { const a = Math.abs(v) + 1e-9, d = Math.floor(a), m = Math.floor((a - d) * 60); return pad(d, w) + pad(m, 2) + (v < 0 ? n : p); };
  return f(lat, 2, 'N', 'S') + f(lon, 3, 'E', 'W');
}

/* one autorouter row (see autorouter.aero/wiki/api/notams) → ICAO text */
export function arToNotam(r) {
  const yy = pad((r.year ?? 0) % 100, 2);
  const id = (r.series || '') + pad(r.number ?? 0, 4) + '/' + yy;
  const ref = r.referrednumber != null && r.referredseries ? ' ' + r.referredseries + pad(r.referrednumber, 4) + '/' + pad((r.referredyear ?? 0) % 100, 2) : '';
  const items = Array.isArray(r.itema) ? r.itema : r.itema ? [r.itema] : [];
  const tr = s => String(s ?? '').trim();
  let q = '';
  if (r.fir) {
    const pos = r.lat != null && r.lon != null ? qPos(garmin(r.lat), garmin(r.lon)) + pad(r.radius ?? 999, 3) : '';
    q = 'Q) ' + r.fir + '/Q' + tr(r.code23) + tr(r.code45) + '/' + tr(r.traffic) + '/' + tr(r.purpose) + '/' + tr(r.scope) + '/' + pad(r.lower ?? 0, 3) + '/' + pad(r.upper ?? 999, 3) + '/' + pos + '\n';
  }
  const end = r.endvalidity;
  const c = end == null || end >= 4294967295 || end >= 4102444800 ? 'PERM' : ymdhm(end) + (r.estimation ? ' EST' : '');
  let txt = id + ' NOTAM' + (r.type || 'N') + ref + '\n' + q + 'A) ' + items.join(' ') + ' B) ' + ymdhm(r.startvalidity ?? 0) + ' C) ' + c + '\n';
  if (tr(r.itemd)) txt += 'D) ' + tr(r.itemd) + '\n';
  txt += 'E) ' + tr(r.iteme);
  if (tr(r.itemf) || tr(r.itemg)) txt += '\nF) ' + (tr(r.itemf) || '-') + ' G) ' + (tr(r.itemg) || '-');
  return { id, ad: items[0] || '', txt };
}

/* one FAA NOTAM API item (geoJson) → ICAO text; prefers the API's own ICAO formatting */
const isoY = s => { const t = Date.parse(s); return isNaN(t) ? '' : ymdhm(t / 1000); };
export function faaToNotam(item) {
  const core = item?.properties?.coreNOTAMData || item?.coreNOTAMData || {};
  const n = core.notam || {};
  const icao = (core.notamTranslation || []).find(t => t && t.type == 'ICAO' && t.formattedText);
  const ad = n.icaoLocation || n.location || '';
  if (icao) {
    const txt = String(icao.formattedText).trim();
    const id = (txt.match(/^[A-Z]\d{4}\/\d{2}/) || [])[0] || n.number || '';
    return { id, ad: (txt.match(/\bA\)\s*([A-Z0-9]{4})/) || [])[1] || ad, txt };
  }
  const id = /^[A-Z]\d{4}\/\d{2}$/.test(n.number || '') ? n.number : (n.series || '') + (n.number || n.id || '');
  const c = !n.effectiveEnd || /PERM/i.test(n.effectiveEnd) ? 'PERM' : isoY(n.effectiveEnd) + (/EST/i.test(n.effectiveEnd) ? ' EST' : '');
  const txt = id + ' NOTAM' + (n.type || 'N') + '\nA) ' + ad + ' B) ' + isoY(n.effectiveStart) + ' C) ' + c + '\nE) ' + String(n.text || '').trim();
  return { id, ad, txt };
}

async function arToken(user, pass) {
  const r = await fetch(AR + 'oauth2/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: user, client_secret: pass }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new HttpError(401, 'autorouter login failed: ' + (j.error_description || j.error || 'HTTP ' + r.status) + '. Check e-mail and password, and that API access is enabled for your account.');
  return { token: j.access_token, expires_in: j.expires_in || 3600 };
}
async function arPage(token, locs, offset) {
  const u = AR + 'notam?itemas=' + encodeURIComponent(JSON.stringify(locs)) + '&offset=' + offset + '&limit=' + AR_PAGE;
  return fetch(u, { headers: { authorization: 'Bearer ' + token, accept: 'application/json' } });
}
export async function fromAutorouter(locs, a) {
  let token = a.token || '', fresh = null, rows = [], offset = 0, total = Infinity;
  if (!token) { fresh = await arToken(a.user, a.pass); token = fresh.token; }
  while (offset < total && offset < AR_MAX) {
    let r = await arPage(token, locs, offset);
    if (r.status == 401 && !fresh) { fresh = await arToken(a.user, a.pass); token = fresh.token; r = await arPage(token, locs, offset); }
    if (!r.ok) throw new HttpError(502, 'autorouter NOTAM query failed: HTTP ' + r.status);
    const j = await r.json();
    const page = Array.isArray(j.rows) ? j.rows : [];
    rows = rows.concat(page); total = Number.isFinite(j.total) ? j.total : rows.length;
    if (page.length < AR_PAGE) break;
    offset += AR_PAGE;
  }
  const out = { source: 'autorouter', notams: rows.map(arToNotam) };
  if (fresh) { out.token = fresh.token; out.expires_in = fresh.expires_in; }
  return out;
}
export async function fromFaa(locs, env, own) {
  const id = own ? own.id : env.FAA_CLIENT_ID, sec = own ? own.secret : env.FAA_CLIENT_SECRET, where = own ? 'your FAA client ID and secret in Settings' : 'FAA_CLIENT_ID and FAA_CLIENT_SECRET in the worker';
  const all = [];
  for (const l of locs) {
    const r = await fetch(FAA + '?responseFormat=geoJson&pageSize=1000&icaoLocation=' + l, { headers: { client_id: id, client_secret: sec, accept: 'application/json' } });
    if (r.status == 401 || r.status == 403) throw new HttpError(502, 'FAA NOTAM API refused the key (HTTP ' + r.status + '). Check ' + where + '.');
    if (!r.ok) throw new HttpError(502, 'FAA NOTAM API failed for ' + l + ': HTTP ' + r.status);
    const j = await r.json();
    (j.items || []).forEach(it => all.push(faaToNotam(it)));
  }
  return { source: 'FAA', notams: all };
}
const dedupe = ns => { const s = new Set(); return ns.filter(n => { const k = n.id + '|' + n.ad; if (s.has(k)) return false; s.add(k); return true; }); };

/* flight plans through autorouter (autorouter.aero/wiki/api/flightplan and /routes): the ICAO plan from the
   app is stored as an external route (no routing), then filed with that route ID; validate asks IFPS */
const FPL_RE = /^\(FPL-[A-Z0-9]{2,7}-[IVYZ][GSNMX]\s?-[\s\S]{8,3000}\)$/;
async function arReq(a, st, method, path, payload, form) {
  if (!st.token) { st.fresh = await arToken(a.user, a.pass); st.token = st.fresh.token; }
  const go = () => fetch(AR + path, { method, headers: { authorization: 'Bearer ' + st.token, accept: 'application/json',
    ...(payload ? { 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json' } : {}) },
    body: payload ? (form ? new URLSearchParams(payload) : JSON.stringify(payload)) : undefined });
  let r = await go();
  if (r.status == 401 && !st.fresh && a.pass) { st.fresh = await arToken(a.user, a.pass); st.token = st.fresh.token; r = await go(); }
  const txt = await r.text(); let j; try { j = JSON.parse(txt); } catch (e) { j = txt.trim(); }
  const err = j && typeof j == 'object' && !Array.isArray(j) ? j.error : null;
  if (!r.ok || err) throw new HttpError(r.ok ? 400 : r.status >= 500 ? 502 : r.status == 401 ? 401 : 400,
    'autorouter: ' + (Array.isArray(err) ? err.join('; ') : err || (typeof j == 'string' && j ? j.slice(0, 300) : 'HTTP ' + r.status)));
  return j;
}
export async function fpl(body) {
  const a = body.autorouter || {}, act = String(body.action || '');
  if (!a.user || !(a.pass || a.token)) throw new HttpError(400, 'Enter your autorouter login in Settings to file flight plans.');
  const st = { token: a.token || '', fresh: null }, out = {};
  const f = String(body.fpl || '').replace(/\s+/g, ' ').trim().toUpperCase();
  if ((act == 'validate' || act == 'file') && !FPL_RE.test(f)) throw new HttpError(400, 'Not an ICAO flight plan message (FPL-…).');
  if (act == 'validate') {
    const j = await arReq(a, st, 'GET', 'flightplan/validate?fpl=' + encodeURIComponent(f));
    out.validation = typeof j == 'string' ? j : String(j.validation ?? '');
  } else if (act == 'file') {
    const dep = String(body.departure || '').toUpperCase(), eobt = Math.round(+body.eobt || 0);
    if (!/^[A-Z0-9]{4}$/.test(dep)) throw new HttpError(400, 'Departure aerodrome missing.');
    if (!(eobt > Date.now() / 1000 - 1800)) throw new HttpError(400, 'The off-block time is in the past.');
    const r = await arReq(a, st, 'POST', 'router', { departure: dep, departuretime: eobt, aircraftid: 0, fpl: f });
    const rid = typeof r == 'string' ? r.replace(/^"|"$/g, '') : r.routeid || r.id || '';
    if (!rid) throw new HttpError(502, 'autorouter did not return a route ID.');
    try { await arReq(a, st, 'PUT', 'router/' + encodeURIComponent(rid), { fpl: f, departuretime: eobt }); } catch (e) { /* stored as solution already */ }
    const j = await arReq(a, st, 'POST', 'flightplan/file/' + encodeURIComponent(rid), { fpl: f, briefing: { requested: [] }, gfs: true, force: false });
    if (!j || !j.flightid) throw new HttpError(502, 'autorouter did not confirm the filing.');
    Object.assign(out, { flightid: j.flightid, trackingkey: j.trackingkey || '', queued: !!j.queued, routeid: rid });
  } else if (act == 'list') {
    const j = await arReq(a, st, 'GET', 'flightplan/file?offset=0&limit=10&sidx=eobt&order=desc');
    out.rows = (j.rows || []).map(x => ({ id: x.flightplanid, ifplid: x.ifplid || '', eobt: x.eobt, departure: x.departure, destination: x.destination, callsign: x.callsign, status: x.status }));
  } else if (act == 'cancel') {
    const id = parseInt(body.id, 10); if (!(id > 0)) throw new HttpError(400, 'Flight plan ID missing.');
    const j = await arReq(a, st, 'POST', 'flightplan/file/' + id + '/cancel', { reason: String(body.reason || 'Cancelled by the pilot').slice(0, 200) }, true);
    out.status = j.status || 'success';
  } else throw new HttpError(400, 'Unknown flight plan action.');
  if (st.fresh) { out.token = st.fresh.token; out.expires_in = st.fresh.expires_in; }
  return out;
}
/* IFR route finding with the autorouter router: start, then poll the long-poll channel until a solution arrives.
   A solution is a flight plan that passed IFPS validation; the browser picks the one it prefers. */
const ptOf = w => ({ name: String(w.name || ''), icao: String(w.icao || ''), lat: +w.coordlatdeg, lon: +w.coordlondeg, alt: +w.altitude || 0,
  altmode: w.altmode || '', rules: w.flightrules || '', path: w.pathcode || '', via: w.pathname || '', type: w.type || '', t: +w.flighttime || 0 });
export const routeMsg = c => {
  const o = { cmd: String(c.cmdname || ''), status: c.status || '', error: c.error ? String(c.error) : '' };
  if (c.cmdname == 'solution' || c.cmdname == 'fpl') Object.assign(o, { fpl: String(c.fpl || ''), dist: +c.routedist || 0, time: +c.routetime || 0, gc: +c.gcdist || 0,
    maxalt: +c.maxaltitude || 0, maxmode: c.maxaltitudemode || '', pts: (c.fplan || []).filter(w => w && (w.name || w.icao) && isFinite(+w.coordlatdeg)).map(ptOf) });
  if (c.cmdname == 'autoroute' && c.status == 'stopping') o.success = !!c.routesuccess;
  if (c.cmdname == 'log' && c.item == 'fplvalidation') o.text = String(c.text || '').slice(0, 300);
  return o;
};
export async function route(body) {
  const a = body.autorouter || {}, act = String(body.action || '');
  if (!a.user || !(a.pass || a.token)) throw new HttpError(400, 'Enter your autorouter login in Settings to find IFR routes.');
  const st = { token: a.token || '', fresh: null }, out = {};
  const id = String(body.id || '');
  if (act == 'start') {
    const dep = String(body.departure || '').toUpperCase(), dst = String(body.destination || '').toUpperCase(), alt = String(body.alternate || '').toUpperCase();
    if (!ID.test(dep) || !ID.test(dst)) throw new HttpError(400, 'IFR routing needs departure and destination with ICAO codes.');
    const t = Math.round(+body.departuretime || 0);
    const req = { departure: dep, destination: dst, departuretime: t > 0 ? t : undefined, aircraftid: +body.aircraftid || 0,
      forceenrouteifr: true, vfr: true, usewind: true, optimize: 'time',
      minlevel: Math.max(10, Math.min(450, +body.minlevel || 50)), maxlevel: Math.max(30, Math.min(450, +body.maxlevel || 120)), maxrouterruntime: 300 };
    if (ID.test(alt)) req.alternate1 = alt;
    const r = await arReq(a, st, 'POST', 'router', req);
    out.id = typeof r == 'string' ? r.replace(/^"|"$/g, '') : r.routeid || r.id || '';
    if (!out.id) throw new HttpError(502, 'autorouter did not return a route ID.');
  } else if (act == 'decode') {
    /* your own route: autorouter parses the ICAO flight plan with current navdata (fixes, navaids, airways expanded) without routing */
    const fpl = String(body.fpl || '').replace(/\s+/g, ' ').trim();
    if (!/^\(FPL-.{10,2000}\)$/.test(fpl)) throw new HttpError(400, 'Flight plan text missing.');
    const r = await arReq(a, st, 'POST', 'router', { fpl, aircraftid: +body.aircraftid || 0 });
    const rid = typeof r == 'string' ? r.replace(/^"|"$/g, '') : r.routeid || r.id || '';
    if (!rid) throw new HttpError(502, 'autorouter did not return a route ID.');
    let got = null, err = '', note = '';
    for (let i = 0; i < 6 && !got && !err; i++) {
      const j = await arReq(a, st, 'PUT', 'router/' + encodeURIComponent(rid) + '/longpoll');
      (Array.isArray(j) ? j : []).map(routeMsg).forEach(m => { if (m.error) err = m.error; if (m.cmd == 'log' && m.text) note = m.text; if ((m.cmd == 'solution' || m.cmd == 'fpl') && m.pts && m.pts.length > 1 && !got) got = m; });
    }
    try { await arReq(a, st, 'PUT', 'router/' + encodeURIComponent(rid) + '/close'); } catch (e) { /* already closed */ }
    if (!got) throw new HttpError(422, 'autorouter could not read the route' + (err ? ': ' + err : note ? ': ' + note : '.'));
    Object.assign(out, { pts: got.pts, dist: got.dist, fpl: got.fpl, note });
  } else if (act == 'poll') {
    if (!/^[A-Z0-9_.-]{3,80}$/i.test(id)) throw new HttpError(400, 'Route ID missing.');
    const j = await arReq(a, st, 'PUT', 'router/' + encodeURIComponent(id) + '/longpoll');
    out.msgs = (Array.isArray(j) ? j : []).map(routeMsg).filter(m => m.error || /^(solution|autoroute|log|pollagain)$/.test(m.cmd) && (m.cmd != 'log' || m.text));
  } else if (act == 'stop' || act == 'close') {
    if (!/^[A-Z0-9_.-]{3,80}$/i.test(id)) throw new HttpError(400, 'Route ID missing.');
    try { await arReq(a, st, 'PUT', 'router/' + encodeURIComponent(id) + '/' + act); } catch (e) { /* already closed */ }
    out.ok = true;
  } else throw new HttpError(400, 'Unknown route action.');
  if (st.fresh) { out.token = st.fresh.token; out.expires_in = st.fresh.expires_in; }
  return out;
}
/* the user's aircraft stored in autorouter: list (with performance summary) and full definition */
export async function aircraft(body) {
  const a = body.autorouter || {}, act = String(body.action || '');
  if (!a.user || !(a.pass || a.token)) throw new HttpError(400, 'Enter your autorouter login in Settings to load your aircraft.');
  const st = { token: a.token || '', fresh: null }, out = {};
  if (act == 'list') {
    const j = await arReq(a, st, 'GET', 'aircraft?page=1&rows=100&sidx=callsign&sord=asc&details=yes');
    out.rows = (j && Array.isArray(j.rows) ? j.rows : []).map(x => ({ id: +x.id, callsign: String(x.callsign || ''), manufacturer: String(x.manufacturer || ''),
      model: String(x.model || ''), year: +x.year || 0, def: !!x.defaultaircraft, checked: !!x.modelchecked, mtom: +x.mtom || 0, fuelunit: x.fuelunit || '', massunit: x.massunit || '' }));
  } else if (act == 'get') {
    const id = parseInt(body.id, 10); if (!(id > 0)) throw new HttpError(400, 'Aircraft ID missing.');
    const j = await arReq(a, st, 'GET', 'aircraft/' + id);
    if (!j || typeof j != 'object' || Array.isArray(j)) throw new HttpError(502, 'autorouter returned no aircraft definition.');
    out.aircraft = j;
  } else throw new HttpError(400, 'Unknown aircraft action.');
  if (st.fresh) { out.token = st.fresh.token; out.expires_in = st.fresh.expires_in; }
  return out;
}
/* airspaces for VFR route finding from openAIP (the server key OPENAIP_KEY), reduced to polygons with limits */
const OAIP = 'https://api.core.openaip.net/api/airspaces';
const lim = l => l ? { v: +l.value || 0, u: +l.unit || 0, d: +l.referenceDatum || 0 } : null;
/* openAIP answers airspace queries by country (area queries are refused for third-party keys): the countries along the route are
   loaded, cached for a day at Cloudflare, and cut down to the airspaces that touch the bounding box */
export async function airspace(body, env = {}) {
  const key = String(env.OPENAIP_KEY || '').trim(), b = (body.bbox || []).map(Number);
  const cc = [...new Set((Array.isArray(body.countries) ? body.countries : []).map(x => String(x).toUpperCase()).filter(x => /^[A-Z]{2}$/.test(x)))].slice(0, 8);
  if (!key) throw new HttpError(503, 'The data proxy has no openAIP key (secret OPENAIP_KEY).');
  if (b.length != 4 || b.some(x => !isFinite(x)) || b[2] - b[0] > 20 || b[3] - b[1] > 15) throw new HttpError(400, 'Bounding box missing or too large.');
  if (!cc.length) throw new HttpError(400, 'Countries along the route missing.');
  const out = [];
  for (const c of cc) for (let page = 1; page <= 10; page++) {
    const r = await fetch(OAIP + '?page=' + page + '&limit=1000&country=' + c, { headers: { accept: 'application/json', 'x-openaip-api-key': key, 'user-agent': 'FlightPreparation/1.0 (data proxy)' }, cf: { cacheEverything: true, cacheTtl: 86400 } });
    if (r.status == 401 || r.status == 403) throw new HttpError(401, 'openAIP refused the request (HTTP ' + r.status + ').');
    if (!r.ok) throw new HttpError(502, 'openAIP failed: HTTP ' + r.status);
    const j = await r.json();
    (j.items || []).forEach(x => { const g = x.geometry || {}; if (g.type != 'Polygon' || !Array.isArray(g.coordinates) || !g.coordinates[0]) return;
      const poly = g.coordinates[0].map(p => [+p[1], +p[0]]), la = poly.map(p => p[0]), lo = poly.map(p => p[1]);
      if (Math.max(...lo) < b[0] || Math.min(...lo) > b[2] || Math.max(...la) < b[1] || Math.min(...la) > b[3]) return;
      out.push({ name: String(x.name || ''), type: +x.type, cls: x.icaoClass ?? null, lo: lim(x.lowerLimit), hi: lim(x.upperLimit), poly }); });
    if (!(j.totalPages > page)) break;
  }
  return { airspaces: out };
}
/* SIGMETs worldwide from the Aviation Weather Center (international SIGMET feed), reduced to what the route check needs */
export async function sigmets() {
  const r = await fetch(AWC + 'isigmet?format=json', { headers: { accept: 'application/json' } });
  if (r.status == 204) return { sigmets: [] };
  if (!r.ok) throw new HttpError(502, 'aviationweather.gov isigmet failed: HTTP ' + r.status);
  const d = await r.json();
  return { sigmets: (Array.isArray(d) ? d : []).filter(x => Array.isArray(x.coords) && x.coords.length > 2).map(x => ({
    fir: x.firId || '', name: x.firName || '', hazard: x.hazard || '', qual: x.qualifier || '', from: +x.validTimeFrom || 0, to: +x.validTimeTo || 0,
    base: x.base ?? null, top: x.top ?? null, coords: x.coords.map(c => [+c.lat, +c.lon]), raw: String(x.rawSigmet || '').slice(0, 1200) })) };
}
export async function notams(body, env) {
  const locs = [...new Set((body.locations || []).map(x => String(x).toUpperCase().trim()))].filter(x => ID.test(x)).slice(0, MAX_LOC);
  if (!locs.length) throw new HttpError(400, 'No valid ICAO locations.');
  const a = body.autorouter || {}, f = body.faa || {};
  const own = f.id && f.secret ? { id: String(f.id).trim().slice(0, 200), secret: String(f.secret).trim().slice(0, 200) } : null;
  const faaOk = !!(own || (env.FAA_CLIENT_ID && env.FAA_CLIENT_SECRET));
  let res;
  if (a.user && (a.pass || a.token)) {
    try { res = await fromAutorouter(locs, a); }
    catch (e) {
      if (!faaOk) throw e;
      res = await fromFaa(locs, env, own); res.warning = e.message + ' FAA NOTAMs are shown instead.';
    }
  } else if (faaOk) res = await fromFaa(locs, env, own);
  else throw new HttpError(400, 'No NOTAM source: enter your autorouter login or your FAA NOTAM API client ID and secret in Settings (both free), or set FAA_CLIENT_ID and FAA_CLIENT_SECRET in the worker.');
  res.notams = dedupe(res.notams);
  return res;
}

export async function wx(ids) {
  const list = [...new Set(String(ids || '').toUpperCase().split(',').map(s => s.trim()))].filter(x => ID.test(x)).slice(0, MAX_LOC);
  if (!list.length) throw new HttpError(400, 'No valid ICAO locations.');
  const get = async kind => { const r = await fetch(AWC + kind + '?format=json&ids=' + list.join(','), { headers: { accept: 'application/json' } }); if (r.status == 204) return []; if (!r.ok) throw new HttpError(502, 'aviationweather.gov ' + kind + ' failed: HTTP ' + r.status); return r.json(); };
  const [m, t] = await Promise.all([get('metar'), get('taf')]);
  const metar = {}, taf = {};
  (m || []).forEach(x => { if (x.icaoId && x.rawOb && !metar[x.icaoId]) metar[x.icaoId] = x.rawOb; });
  (t || []).forEach(x => { if (x.icaoId && x.rawTAF && !taf[x.icaoId]) taf[x.icaoId] = x.rawTAF; });
  return { metar, taf, at: Date.now() };
}


/* ---------- Accounts (Cloudflare KV) ---------- */
const enc = new TextEncoder();
const b64 = u8 => btoa(String.fromCharCode(...u8)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const rnd = n => b64(crypto.getRandomValues(new Uint8Array(n)));
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const sha = async s => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
const MAXBODY = 1_000_000, SESSION_DAYS = 30, MAX_FAILS = 10, FAIL_TTL = 900, MAX_FLIGHTS = 200;
export async function pwHash(pw, salt, iter) {
  const k = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
  return b64(new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: iter }, k, 256)));
}
const same = (a, b) => { if (typeof a != 'string' || typeof b != 'string' || a.length != b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };
const normEmail = e => String(e || '').trim().toLowerCase();
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
function kv(env) { if (!env.ACCOUNTS) throw new HttpError(501, 'Accounts are not set up in the worker (KV binding ACCOUNTS missing).'); return env.ACCOUNTS; }
async function body(req) {
  const t = await req.text(); if (t.length > MAXBODY) throw new HttpError(413, 'Too much data.');
  try { return t ? JSON.parse(t) : {}; } catch { throw new HttpError(400, 'Body must be JSON.'); }
}
async function newSession(env, u) {
  const K = kv(env), token = rnd(32), exp = Date.now() + SESSION_DAYS * 864e5, key = 'sess:' + await sha(token);
  await K.put(key, JSON.stringify({ uid: u.uid, email: u.email, exp }), { expirationTtl: SESSION_DAYS * 86400 });
  /* remember the user's sessions, so a password change or account deletion can end them */
  const list = ((await K.get('sessions:' + u.uid, 'json')) || []).filter(x => x.exp > Date.now()).slice(-49);
  list.push({ key, exp }); await K.put('sessions:' + u.uid, JSON.stringify(list));
  return { token, email: u.email, expires: exp };
}
async function session(req, env) {
  const m = (req.headers.get('authorization') || '').match(/^Bearer\s+(\S+)$/);
  if (!m) throw new HttpError(401, 'Not signed in.');
  const key = 'sess:' + await sha(m[1]), s = await kv(env).get(key, 'json');
  if (!s || s.exp < Date.now()) throw new HttpError(401, 'Session expired. Sign in again.');
  return { ...s, key };
}
async function checkPw(env, email, pw) {
  const K = kv(env), fk = 'fail:' + email, fails = +(await K.get(fk) || 0);
  if (fails >= MAX_FAILS) throw new HttpError(429, 'Too many failed sign-ins. Try again in 15 minutes.');
  const u = await K.get('user:' + email, 'json');
  /* hash even for unknown e-mails, so the answer time does not reveal which accounts exist */
  const ok = u ? same(await pwHash(String(pw || ''), u.salt, u.iter), u.hash) : (await pwHash(String(pw || ''), 'no-such-user', Math.min(100000, +env.PBKDF2_ITER || 100000)), false);
  if (!ok) { await K.put(fk, String(fails + 1), { expirationTtl: FAIL_TTL }); throw new HttpError(401, 'E-mail or password is wrong.'); }
  if (fails) await K.delete(fk);
  return u;
}
const pwRule = pw => { if (typeof pw != 'string' || pw.length < 10) throw new HttpError(400, 'The password needs at least 10 characters.'); };
async function setPw(u, pw, env) { u.salt = rnd(16); u.iter = Math.min(100000, +env.PBKDF2_ITER || 100000); u.hash = await pwHash(pw, u.salt, u.iter); }
const flightMeta = (id, name, f, at) => ({ id, name: String(name || '').slice(0, 80) || 'Flight', route: f && typeof f == 'object' ? [f.dep, f.dst].filter(Boolean).join('–') : '', etd: f && f.etd || '', at });

export async function accounts(req, env, path) {
  const K = kv(env), m = req.method;
  if (path == '/auth/register' && m == 'POST') {
    const b = await body(req), email = normEmail(b.email);
    if (!env.INVITE_CODE) throw new HttpError(403, 'Registration is closed.');
    if (!same(String(b.invite || ''), String(env.INVITE_CODE))) throw new HttpError(403, 'The invite code is wrong.');
    if (!EMAIL.test(email)) throw new HttpError(400, 'Enter a valid e-mail address.');
    pwRule(b.password);
    if (await K.get('user:' + email)) throw new HttpError(409, 'An account with this e-mail already exists. Sign in instead.');
    const u = { uid: rnd(12), email, created: Date.now() }; await setPw(u, b.password, env);
    await K.put('user:' + email, JSON.stringify(u));
    return newSession(env, u);
  }
  if (path == '/auth/login' && m == 'POST') { const b = await body(req); return newSession(env, await checkPw(env, normEmail(b.email), b.password)); }
  const s = await session(req, env), D = 'data:' + s.uid, FL = 'flights:' + s.uid, F = id => 'flight:' + s.uid + ':' + id;
  if (path == '/auth/logout' && m == 'POST') { await K.delete(s.key); const ss = (await K.get('sessions:' + s.uid, 'json')) || []; await K.put('sessions:' + s.uid, JSON.stringify(ss.filter(x => x.key != s.key))); return { ok: true }; }
  if (path == '/auth/password' && m == 'POST') {
    const b = await body(req), u = await checkPw(env, s.email, b.password); pwRule(b.newPassword);
    await setPw(u, b.newPassword, env); await K.put('user:' + s.email, JSON.stringify(u));
    const ss = (await K.get('sessions:' + s.uid, 'json')) || [];
    await Promise.all(ss.filter(x => x.key != s.key).map(x => K.delete(x.key))); await K.put('sessions:' + s.uid, JSON.stringify(ss.filter(x => x.key == s.key)));
    if ('conn' in b) { const d = await K.get(D, 'json') || {}; d.conn = b.conn; d.at = Date.now(); await K.put(D, JSON.stringify(d)); }
    return { ok: true };
  }
  if (path == '/auth/delete' && m == 'POST') {
    const b = await body(req); await checkPw(env, s.email, b.password);
    const list = await K.get(FL, 'json') || [], ss = (await K.get('sessions:' + s.uid, 'json')) || [];
    await Promise.all([...list.map(f => K.delete(F(f.id))), ...ss.map(x => K.delete(x.key)), K.delete('sessions:' + s.uid), K.delete(FL), K.delete(D), K.delete('user:' + s.email), K.delete(s.key)]);
    return { ok: true };
  }
  if (path == '/data' && m == 'GET') { const d = await K.get(D, 'json') || {}; return { settings: d.settings ?? null, flight: d.flight ?? null, conn: d.conn ?? null, logbook: d.logbook ?? null, at: d.at || {}, flights: await K.get(FL, 'json') || [] }; }
  if (path == '/data' && m == 'PUT') {
    const b = await body(req), d = await K.get(D, 'json') || {}, now = Date.now(); d.at = d.at || {};
    ['settings', 'flight', 'conn', 'logbook'].forEach(k => { if (k in b) { d[k] = b[k]; d.at[k] = now; } });
    await K.put(D, JSON.stringify(d)); return { ok: true, at: d.at };
  }
  const fm = path.match(/^\/data\/flights\/([A-Za-z0-9_-]{6,40})$/);
  if (fm) {
    const id = fm[1], list = await K.get(FL, 'json') || [];
    if (m == 'GET') { const f = await K.get(F(id), 'json'); if (!f) throw new HttpError(404, 'Flight not found.'); return f; }
    if (m == 'PUT') {
      const b = await body(req); if (!b.flight || typeof b.flight != 'object') throw new HttpError(400, 'No flight data.');
      const i = list.findIndex(f => f.id == id); if (i < 0 && list.length >= MAX_FLIGHTS) throw new HttpError(400, 'Too many saved flights. Delete some first.');
      const meta = flightMeta(id, b.name, b.flight, Date.now());
      await K.put(F(id), JSON.stringify({ ...meta, flight: b.flight }));
      if (i < 0) list.unshift(meta); else list[i] = meta;
      await K.put(FL, JSON.stringify(list)); return { ok: true, flights: list };
    }
    if (m == 'DELETE') { await K.delete(F(id)); const l2 = list.filter(f => f.id != id); await K.put(FL, JSON.stringify(l2)); return { ok: true, flights: l2 }; }
  }
  throw new HttpError(404, 'Not found');
}

/* openAIP map tiles through the proxy, so the key stays on the server; images send no Origin, so the Referer must be an allowed page */
async function tile(req, env, m) {
  const allowed = String(env.ALLOWED_ORIGINS || 'https://timmsch.github.io').split(',').map(s => s.trim()).filter(Boolean);
  let ref = ''; try { ref = new URL(req.headers.get('referer') || '').origin; } catch (e) {}
  if (!allowed.includes(ref)) return new Response('Forbidden', { status: 403 });
  const [z, x, y] = m.slice(1).map(Number);
  if (z > 14 || x >= 2 ** z || y >= 2 ** z || !env.OPENAIP_KEY) return new Response('Not found', { status: 404 });
  const r = await fetch('https://api.tiles.openaip.net/api/data/openaip/' + z + '/' + x + '/' + y + '.png?apiKey=' + encodeURIComponent(env.OPENAIP_KEY), { cf: { cacheEverything: true, cacheTtl: 86400 } });
  if (!r.ok) return new Response('Tile not available', { status: r.status == 404 ? 404 : 502 });
  return new Response(r.body, { status: 200, headers: { 'content-type': r.headers.get('content-type') || 'image/png', 'cache-control': 'public, max-age=86400' } });
}
function cors(req, env) {
  const allowed = String(env.ALLOWED_ORIGINS || 'https://timmsch.github.io').split(',').map(s => s.trim()).filter(Boolean);
  const o = req.headers.get('origin') || '';
  return { ok: allowed.includes(o), h: { 'access-control-allow-origin': o, 'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS', 'access-control-allow-headers': 'content-type, authorization', 'access-control-max-age': '86400', vary: 'origin' } };
}
const json = (data, status, h) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...h } });

/* ---- Aircraft Info Desk (AID) public API: aircraft status and open findings (defects) ----
   The browser sends its AID server address and API key (stored encrypted in the user's account).
   AID allows 100 requests per hour per key and bans repeated overruns, so the answer is cached in KV
   for 10 minutes per key; if AID fails, the last answer (up to a day old) is returned marked stale. */
const AID_UA = 'WNPFA-FlightPreparation/1.0';
const AID_OPEN = ['pending', 'in progress', 'hold item'];
const AID_NOT_AC = ['ROOM', 'CAR'];   /* bookable resources that are not aircraft or simulators */
export function aidBase(u) {
  let x; try { x = new URL(String(u || '').trim()); } catch { throw new HttpError(400, 'Enter the AID server address.'); }
  if (x.protocol != 'https:') throw new HttpError(400, 'The AID server address must start with https://.');
  let p = x.pathname.replace(/\/+$/, '');
  if (!/\/api\/public\/v1$/.test(p)) p += '/api/public/v1';
  return x.origin + p;
}
/* AID errors are {error:{code,message,details}}. After an error the worker stops asking AID for this key
   for a while, so a broken key or a busy server never turns into repeated requests that AID would ban:
   400 a day (client-side problem, no blind retry), 401/403 a day, IP ban a week, 429/503 the Retry-After time,
   500/502/network/timeout/unreadable answers 10 min doubling with each failure in a row (at most a day).
   Events are logged with status, code and wait time, never with the key. */
const AID_WAIT = { 400: 86400, 401: 86400, 403: 86400, 429: 600, 503: 300 };
const AID_TIMEOUT = 15000;
function aidErr(status, code, msg, wait) { const e = new HttpError(status, msg); e.code = code; e.wait = wait; e.transient = !(status == 400 || status == 403); return e; }
async function aidGet(base, key, path) {
  const out = [];
  for (let off = 0, i = 0; i < 4; i++) {
    let r;
    try { r = await fetch(base + path + (path.includes('?') ? '&' : '?') + 'limit=500&offset=' + off, { headers: { 'X-API-Key': key, 'User-Agent': AID_UA, accept: 'application/json' }, signal: AbortSignal.timeout(AID_TIMEOUT) }); }
    catch (x) { throw aidErr(504, 'NETWORK', x && x.name == 'TimeoutError' ? 'AID did not answer within 15 s.' : 'AID could not be reached.', 0); }
    if (!r.ok) {
      const j = await r.json().catch(() => ({})), er = (j && j.error) || {}, code = String(er.code || ''), ra = parseInt(r.headers.get('retry-after') || '', 10);
      const msg = code == 'IP_BANNED' ? 'AID has banned this server\'s IP address. Contact info@aircraft-info.de.'
        : code == 'KEY_DEACTIVATED' ? 'The AID API key is deactivated.'
        : code == 'ROUTE_NOT_ALLOWED' || r.status == 403 && code == 'ACCESS_DENIED' ? 'The AID API key is not allowed to read ' + path + '.'
        : r.status == 401 || r.status == 403 ? 'AID rejected the API key.'
        : r.status == 400 ? 'AID refused the request (' + (code || 'HTTP 400') + (er.message ? ': ' + String(er.message).slice(0, 200) : '') + ').'
        : r.status == 429 ? 'AID request limit reached.'
        : r.status == 503 ? 'AID is in maintenance.'
        : 'AID answered HTTP ' + r.status + (code ? ' (' + code + ')' : '') + '.';
      throw aidErr(r.status == 429 ? 429 : r.status == 400 ? 400 : r.status == 401 || r.status == 403 ? 403 : 502, code, msg,
        code == 'IP_BANNED' ? 7 * 86400 : ra > 0 ? Math.min(ra, 86400) : AID_WAIT[r.status] || 0);
    }
    const j = await r.json().catch(() => null);
    if (!j || !Array.isArray(j.data)) throw aidErr(502, 'BAD_RESPONSE', 'AID sent an answer that could not be read.', 0);
    const d = j.data;
    out.push(...d); off += d.length;
    if (!d.length || !j.meta || off >= +j.meta.total) break;
  }
  return out;
}
export async function aid(body, env) {
  const key = String(body.key || '').trim();
  if (!key) throw new HttpError(400, 'Enter the AID API key.');
  const base = aidBase(body.base), store = env.ACCOUNTS, h = await sha(base + '|' + key), ck = 'aid:' + h, bk = 'aidb:' + h;
  const old = store ? await store.get(ck, 'json') : null;
  if (old && Date.now() - old.at < 600e3) return { ...old, cached: true };
  const blk = store ? await store.get(bk, 'json') : null;
  if (blk && blk.until > Date.now()) {
    const msg = blk.msg + ' Next try after ' + new Date(blk.until).toISOString().slice(11, 16) + ' UTC.';
    if (old) return { ...old, cached: true, stale: msg };
    throw new HttpError(blk.status || 503, msg);
  }
  const num = v => v === null || v === undefined || v === '' || isNaN(+v) ? null : +v;
  try {
    const res = await aidGet(base, key, '/basics/resources');
    let fnd = [], warn = '';
    try { fnd = await aidGet(base, key, '/maintenance/findingsfromflight'); }
    catch (e) { if (e.code == 'ROUTE_NOT_ALLOWED' || e.code == 'ACCESS_DENIED') warn = 'This AID key may not read the fault book, so defects are not shown.'; else throw e; }
    const out = { at: Date.now(),
      resources: res.filter(r => !AID_NOT_AC.includes(String(r.resource_type || '').toUpperCase())).map(r => ({ reg: String(r.callsign || ''), type: String(r.resource_type || ''), status: String(r.status || '').toLowerCase(), until: String(r.status_until || ''), hours: num(r.current_hours), next: num(r.next_check_at_hours) })),
      findings: fnd.filter(f => AID_OPEN.includes(String(f.status || '').toLowerCase())).map(f => ({ id: f.id, reg: String(f.callsign || ''), txt: String(f.incident || ''), at: String(f.reported_at || ''), status: String(f.status || '').toLowerCase(), rmk: String(f.remarks || ''), att: +f.no_of_attachments || 0 })) };
    if (warn) out.warn = warn;
    if (store) { await store.put(ck, JSON.stringify(out), { expirationTtl: 86400 }); if (blk) await store.delete(bk); }
    return out;
  } catch (e) {
    if (e.code !== undefined) {
      const n = (blk && blk.n || 0) + 1, wait = e.wait || Math.min(86400, 600 * 2 ** (n - 1));
      console.log(JSON.stringify({ aid: new URL(base).host, status: e.status, code: e.code, wait, n }));
      if (store) await store.put(bk, JSON.stringify({ until: Date.now() + wait * 1000, msg: e.message, status: e.status, n }), { expirationTtl: 86400 * 8 });
    }
    if (old) return { ...old, cached: true, stale: e.message };
    throw e;
  }
}

/* ---------- AID flights for the logbook: only the signed-in pilot's own flights (by customer number), names of the other crew only ---------- */
const hhmm = v => { const m = String(v || '').match(/^(\d{1,3}):(\d{2})/); return m ? +m[1] + ':' + m[2] : ''; };
const clk = v => { const m = String(v || '').match(/^(\d{1,2}):(\d{2})/); return m && +m[1] < 24 ? m[1].padStart(2, '0') + ':' + m[2] : ''; };
async function aidUser(base, key, no) {
  let r;
  try { r = await fetch(base + '/basics/users/' + encodeURIComponent(no), { headers: { 'X-API-Key': key, 'User-Agent': AID_UA, accept: 'application/json' }, signal: AbortSignal.timeout(AID_TIMEOUT) }); }
  catch (x) { return ''; }
  if (!r.ok) return '';
  const j = await r.json().catch(() => null), u = j && (j.data && !Array.isArray(j.data) ? j.data : j);
  return u ? [u.firstName, u.lastName].map(x => String(x || '').trim()).filter(Boolean).join(' ') : '';
}
export async function aidFlights(body, env) {
  const key = String(body.key || '').trim(), me = String(body.cust || '').trim();
  if (!key) throw new HttpError(400, 'Enter the AID API key.');
  if (!/^[A-Za-z0-9_-]{1,20}$/.test(me)) throw new HttpError(400, 'Enter your AID customer number under Settings → Live data.');
  const from = String(body.from || ''), to = String(body.to || ''), d = /^\d{4}-\d{2}-\d{2}$/;
  if (!d.test(from) || !d.test(to) || from > to) throw new HttpError(400, 'Choose a valid date range.');
  if ((Date.parse(to) - Date.parse(from)) / 864e5 > 366) throw new HttpError(400, 'At most one year at a time.');
  const base = aidBase(body.base), store = env.ACCOUNTS, h = await sha(base + '|' + key), bk = 'aidb:' + h;
  const blk = store ? await store.get(bk, 'json') : null;
  if (blk && blk.until > Date.now()) throw new HttpError(blk.status || 503, blk.msg + ' Next try after ' + new Date(blk.until).toISOString().slice(11, 16) + ' UTC.');
  let all;
  try { all = await aidGet(base, key, '/basics/flights?from_date=' + from + '&to_date=' + to); }
  catch (e) {
    if (e.code !== undefined) {
      const n = (blk && blk.n || 0) + 1, wait = e.wait || Math.min(86400, 600 * 2 ** (n - 1));
      console.log(JSON.stringify({ aid: new URL(base).host, route: 'flights', status: e.status, code: e.code, wait, n }));
      if (store) await store.put(bk, JSON.stringify({ until: Date.now() + wait * 1000, msg: e.message, status: e.status, n }), { expirationTtl: 86400 * 8 });
    }
    throw e;
  }
  const mine = all.filter(f => [f.customerNoCrew1, f.customerNoCrew2, f.customerNoInstructor].map(x => String(x || '').trim()).includes(me));
  /* names of the other crew: looked up once each (at most 15 per request), kept for 30 days */
  const others = [...new Set(mine.flatMap(f => [f.customerNoCrew1, f.customerNoCrew2, f.customerNoInstructor].map(x => String(x || '').trim())).filter(x => x && x != me))];
  const names = {}; let looked = 0;
  for (const no of others) {
    const nk = 'aidn:' + h + ':' + no, c = store ? await store.get(nk) : null;
    if (c !== null) { names[no] = c; continue; }
    if (looked >= 15) continue;
    looked++; names[no] = await aidUser(base, key, no);
    if (store) await store.put(nk, names[no], { expirationTtl: 30 * 86400 });
  }
  const nm = no => { no = String(no || '').trim(); return !no ? '' : no == me ? 'SELF' : names[no] || ('AID ' + no); };
  const flights = mine.map(f => {
    const c1 = String(f.customerNoCrew1 || '').trim(), c2 = String(f.customerNoCrew2 || '').trim(), fi = String(f.customerNoInstructor || '').trim(), picIsFi = f.picOnBoard == 'instructor' && fi;
    const role = fi == me ? 'fi' : c1 == me ? 'c1' : 'c2';
    const fn = role == 'fi' ? (picIsFi ? 'PIC INSTR' : '') : role == 'c1' ? (picIsFi ? 'DUAL' : 'PIC') : '';
    const pic = picIsFi ? nm(fi) : nm(c1), crew = [c1, c2, fi].filter(x => x && x != me && nm(x) != pic).map(nm).join(', ');
    const lt = Math.max(0, +f.landings || 0), ln = Math.min(lt, Math.max(0, +f.landingsNight || 0));
    const rmk = [f.flightType, f.licProficiencyCheck ? 'Proficiency check' : f.licCheckFlight ? 'Check flight' : '', (f.lessons || []).map(l => l && l.abbreviation).filter(Boolean).join(' '), f.comment].map(x => String(x || '').trim()).filter(Boolean).join(' · ');
    return { aid: String(f.id || ''), date: String(f.flightDate || ''), dep: String(f.departureLoc || ''), off: clk(f.blockOffTime), arr: String(f.landingLoc || ''), on: clk(f.blockOnTime),
      reg: String(f.callsign || ''), tot: hhmm(f.blockTime), night: hhmm(f.nightTime), ifr: hhmm(f.ifrTime), ldgD: String(lt - ln), ldgN: String(ln), picName: pic, crew, fnRaw: fn, rmk: rmk.slice(0, 300),
      unsure: fn ? [] : ['fnRaw'] };
  });
  if (store && blk) await store.delete(bk);
  return { flights, total: all.length, skipped: looked >= 15 && others.length > looked ? others.length - looked : 0 };
}

/* ---------- Logbook photos: Claude reads flights from photos of logbook pages or printed lists ---------- */
const PH_FIELDS = ['date', 'dep', 'off', 'arr', 'on', 'type', 'reg', 'tot', 'se', 'me', 'mp', 'night', 'ifr', 'picName', 'ldgD', 'ldgN', 'picTime', 'cop', 'dual', 'instr', 'crew', 'fnRaw', 'rmk', 'sim', 'fstdType', 'fstdTime'];
const PH_MAX_IMG = 4, PH_MAX_B64 = 5.2e6, PH_DAY = 60;
const PH_PROMPT = `You read pilot logbook pages and printed or on-screen flight lists from photos and copy every flight into JSON.
Rules:
- One object per flight line, in the order they appear. Copy what is written; do not invent values. Leave a field as "" when the line has no value for it.
- Skip header lines, column titles, "total this page", "brought forward" and "total to date" lines.
- date: YYYY-MM-DD. If a line repeats the previous date with ditto marks or leaves it out, use the date above. If only day and month are written, take the year from the page.
- dep, arr: aerodrome codes as written (ICAO preferred).
- off, on: block or take-off/landing times as HH:MM. They are UTC in EASA logbooks.
- tot, se, me, mp, night, ifr, picTime, cop, dual, instr, fstdTime: durations as H:MM. Paper logbooks split hours and minutes into two columns: join them ("1" and "35" → "1:35"). Decimal hours stay decimal ("1.5").
- picName: name of the pilot in command as written ("SELF" stays "SELF"). crew: other crew or student names.
- fnRaw: pilot function if a column or remark says so (PIC, COP, DUAL, INSTR, PICUS).
- ldgD, ldgN: day and night landings as whole numbers.
- sim: "1" for a simulator (FSTD) session, then fstdType is the device and fstdTime its time.
- rmk: remarks as written.
- unsure: names of the fields of this line you could not read with confidence (smudged, ambiguous digits, cut off).
Answer with the JSON only.`;
const PH_SCHEMA = { type: 'object', additionalProperties: false, required: ['flights', 'note'], properties: {
  note: { type: 'string', description: 'Short note about the photos, e.g. pages cut off or unreadable; empty if none.' },
  flights: { type: 'array', items: { type: 'object', additionalProperties: false, required: [...PH_FIELDS, 'unsure'],
    properties: Object.assign(Object.fromEntries(PH_FIELDS.map(k => [k, { type: 'string' }])), { unsure: { type: 'array', items: { type: 'string', enum: PH_FIELDS } } }) } } } };
const phClean = list => (Array.isArray(list) ? list : []).map(f => { const o = {}; PH_FIELDS.forEach(k => { o[k] = String(f && f[k] != null ? f[k] : '').trim().slice(0, 200); }); o.unsure = (Array.isArray(f && f.unsure) ? f.unsure : []).filter(k => PH_FIELDS.includes(k)); return o; });
/* free path: Cloudflare Workers AI (vision model, JSON schema), one photo per call; uses the account's free daily allowance */
const WAI_MODEL = '@cf/meta/llama-4-scout-17b-16e-instruct';
async function photoWai(imgs, ask, env) {
  const flights = [], notes = [];
  for (let i = 0; i < imgs.length; i++) {
    const im = imgs[i];
    let r;
    try {
      r = await env.AI.run(env.PHOTO_WAI_MODEL || WAI_MODEL, { max_tokens: 6000, temperature: 0,
        response_format: { type: 'json_schema', json_schema: PH_SCHEMA },
        messages: [{ role: 'system', content: PH_PROMPT }, { role: 'user', content: [{ type: 'text', text: imgs.length > 1 ? 'Copy every flight from this photo (photo ' + (i + 1) + ' of ' + imgs.length + ').' + ask.replace(/^[^.]*\./, '') : ask }, { type: 'image_url', image_url: { url: 'data:' + im.type + ';base64,' + im.data } }] }] });
    } catch (e) {
      const m = String(e && e.message || e);
      console.log(JSON.stringify({ photo: 'workers-ai', err: m.slice(0, 200) }));
      if (/neuron|limit|quota|4006|capacity/i.test(m)) throw new HttpError(429, 'The free daily allowance for reading photos is used up. Try again tomorrow (it resets at 00:00 UTC).');
      throw new HttpError(502, 'The photo reader failed (' + m.slice(0, 160) + ').');
    }
    let out = r && r.response;
    if (typeof out == 'string') { const t = out.replace(/^```(?:json)?\s*|\s*```$/g, '').trim(); try { out = JSON.parse(t); } catch (e) { const a = t.indexOf('{'), b = t.lastIndexOf('}'); try { out = JSON.parse(t.slice(a, b + 1)); } catch (x) { out = null; } } }
    if (!out || typeof out != 'object') { notes.push('Photo ' + (i + 1) + ' could not be read.'); continue; }
    flights.push(...phClean(out.flights));
    if (out.note) notes.push(String(out.note));
  }
  return { flights, note: notes.join(' ').slice(0, 500), engine: 'workers-ai' };
}
export async function photoLog(body, env, who) {
  if (!env.ANTHROPIC_KEY && !env.AI) throw new HttpError(503, 'Photo import is not set up on the server yet (no Workers AI binding and no ANTHROPIC_KEY).');
  const imgs = Array.isArray(body.images) ? body.images : [];
  if (!imgs.length) throw new HttpError(400, 'Choose at least one photo.');
  if (imgs.length > PH_MAX_IMG) throw new HttpError(400, 'At most ' + PH_MAX_IMG + ' photos at a time.');
  const content = [];
  for (const im of imgs) {
    const type = String(im && im.type || ''), data = String(im && im.data || '');
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(type) || !/^[A-Za-z0-9+/]+=*$/.test(data)) throw new HttpError(400, 'Photos must be JPEG, PNG or WebP.');
    if (data.length > PH_MAX_B64) throw new HttpError(413, 'A photo is too large.');
    content.push({ type: 'image', source: { type: 'base64', media_type: type, data } });
  }
  content.push({ type: 'text', text: 'Copy every flight from ' + (imgs.length > 1 ? 'these ' + imgs.length + ' photos' : 'this photo') + '.' + (body.year ? ' The logbook is from about ' + String(body.year).slice(0, 4) + '.' : '') });
  const store = env.ACCOUNTS, day = new Date().toISOString().slice(0, 10), ck = 'phq:' + (who || 'anon') + ':' + day;
  const used = store ? +(await store.get(ck) || 0) : 0;
  if (used + imgs.length > PH_DAY) throw new HttpError(429, 'Daily limit of ' + PH_DAY + ' photos reached. Try again tomorrow.');
  if (store) await store.put(ck, String(used + imgs.length), { expirationTtl: 2 * 86400 });
  if (!env.ANTHROPIC_KEY) return { ...(await photoWai(imgs, content[content.length - 1].text, env)), left: PH_DAY - used - imgs.length };
  let r;
  try {
    r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', signal: AbortSignal.timeout(120e3),
      headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_KEY, 'anthropic-version': '2026-10-21', 'anthropic-beta': 'server-side-fallback-2026-07-01' },
      body: JSON.stringify({ model: env.PHOTO_MODEL || 'claude-opus-5-5', max_tokens: 16000, fallbacks: 'default',
        output_config: { effort: 'medium', format: { type: 'json_schema', schema: PH_SCHEMA } },
        system: PH_PROMPT, messages: [{ role: 'user', content }] }) });
  } catch (e) { throw new HttpError(504, 'The photo reader did not answer in time. Try fewer photos at once.'); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    console.log(JSON.stringify({ photo: r.status, type: j.error && j.error.type }));
    throw new HttpError(r.status == 429 || r.status == 529 ? 503 : 502, r.status == 429 || r.status == 529 ? 'The photo reader is busy. Try again in a minute.' : 'The photo reader failed (' + ((j.error && j.error.message) || 'HTTP ' + r.status) + ').');
  }
  if (j.stop_reason == 'refusal') throw new HttpError(422, 'The photo reader declined these photos.');
  if (j.stop_reason == 'max_tokens') throw new HttpError(422, 'Too many flights in one go. Import fewer pages at a time.');
  const txt = (j.content || []).filter(b => b.type == 'text').map(b => b.text).join('');
  let out; try { out = JSON.parse(txt); } catch (e) { throw new HttpError(502, 'The photo reader gave no readable answer.'); }
  return { flights: phClean(out.flights), note: String(out.note || '').slice(0, 500), left: PH_DAY - used - imgs.length, engine: 'claude' };
}

export default {
  async fetch(req, env) {
    const tm = req.method == 'GET' && new URL(req.url).pathname.match(/^\/tiles\/(\d{1,2})\/(\d{1,6})\/(\d{1,6})\.png$/);
    if (tm) return tile(req, env, tm);
    const c = cors(req, env);
    if (!c.ok) return json({ error: 'Origin not allowed. Add it to ALLOWED_ORIGINS.' }, 403, {});
    if (req.method == 'OPTIONS') return new Response(null, { status: 204, headers: c.h });
    const url = new URL(req.url);
    try {
      if (url.pathname == '/' && req.method == 'GET') return json({ ok: true, faa: !!(env.FAA_CLIENT_ID && env.FAA_CLIENT_SECRET), accounts: !!env.ACCOUNTS, openaip: !!env.OPENAIP_KEY, photo: env.ANTHROPIC_KEY ? 'claude' : env.AI ? 'workers-ai' : '' }, 200, c.h);
      if (url.pathname == '/wx' && req.method == 'GET') return json(await wx(url.searchParams.get('ids')), 200, c.h);
      if (url.pathname == '/notams' && req.method == 'POST') {
        const body = await req.json().catch(() => { throw new HttpError(400, 'Body must be JSON.'); });
        return json(await notams(body, env), 200, c.h);
      }
      if (url.pathname == '/airspace' && req.method == 'POST') return json(await airspace(await req.json().catch(() => ({})), env), 200, c.h);
      if (url.pathname == '/sigmet' && req.method == 'GET') return json(await sigmets(), 200, c.h);
      if (url.pathname == '/aircraft' && req.method == 'POST') return json(await aircraft(await req.json().catch(() => ({}))), 200, c.h);
      if (url.pathname == '/route' && req.method == 'POST') return json(await route(await req.json().catch(() => ({}))), 200, c.h);
      if (url.pathname == '/aid/flights' && req.method == 'POST') {
        if (env.ACCOUNTS) await session(req, env);
        return json(await aidFlights(await req.json().catch(() => ({})), env), 200, c.h);
      }
      if (url.pathname == '/aid' && req.method == 'POST') {
        if (env.ACCOUNTS) await session(req, env);
        return json(await aid(await req.json().catch(() => ({})), env), 200, c.h);
      }
      if (url.pathname == '/photolog' && req.method == 'POST') {
        const s = env.ACCOUNTS ? await session(req, env) : null;
        return json(await photoLog(await req.json().catch(() => ({})), env, s && s.uid), 200, c.h);
      }
      if (url.pathname == '/fpl' && req.method == 'POST') {
        const body = await req.json().catch(() => { throw new HttpError(400, 'Body must be JSON.'); });
        return json(await fpl(body), 200, c.h);
      }
      if (url.pathname.startsWith('/auth/') || url.pathname == '/data' || url.pathname.startsWith('/data/')) return json(await accounts(req, env, url.pathname), 200, c.h);
      return json({ error: 'Not found' }, 404, c.h);
    } catch (e) {
      return json({ error: e.message || String(e) }, e.status || 500, c.h);
    }
  }
};
