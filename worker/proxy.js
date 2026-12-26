/* WNPFA data proxy: a Cloudflare Worker that lets the web app read METAR/TAF from the
 * Aviation Weather Center and NOTAMs from the FAA.
 * Those services do not allow calls from a browser page (no CORS) and the FAA needs a key,
 * so the app talks to this worker instead.
 *
 * Settings (Workers → your worker → Settings → Variables and Secrets):
 *   FAA_CLIENT_ID, FAA_CLIENT_SECRET  secrets for the FAA NOTAM Management Service, used for every account
 *   ALLOWED_ORIGINS                   optional, comma-separated; default: ORIGINS below
 *   OPENAIP_KEY                       secret: openAIP API key for airspace data and map tiles (used for every user)
 *   ACCOUNTS                          KV namespace binding for user accounts (optional)
 *   NOTAMS                            Durable Object binding (class NotamStore, SQLite): the NOTAM store
 *   INVITE_CODE                       secret; needed to create an account (invite-only)
 *
 * Routes:
 *   GET  /wx?ids=EDDS,EDNY      → {metar:{EDDS:'METAR …'}, taf:{EDDS:'TAF …'}}
 *   POST /notams                 body {locations:['EDDS','EDGG'], enroute?:['EDGG'], near?:[aerodromes along the route], route?:[[lat,lon],…]}
 *                                → {source, test, asOf, warning, none, firs:[FIRs found along the route], notams:[{id, ad, txt, iss?}]} from the NOTAM store; iss = time of issue, YYMMDDHHMM
 *   GET  /notams/status          → how full and how fresh the NOTAM store is
 *   POST /airspace               body {bbox:[minLon,minLat,maxLon,maxLat], countries:['DE',…]} → {airspaces:[{name, type, cls, lo, hi, poly:[[lat,lon]]}]}  (openAIP, key OPENAIP_KEY)
 *   GET  /tiles/z/x/y.png        openAIP map tile (airspace, airports, navaids) with OPENAIP_KEY; only for pages from ALLOWED_ORIGINS (Referer)
 *   GET  /sigmet                 → {sigmets:[{fir, hazard, qual, from, to, base, top, coords:[[lat,lon]], raw}]}  (Aviation Weather Center)
 *   POST /aid                    body {base, key} → {at, resources:[{reg,type,status,until,hours,next}], findings:[{id,reg,txt,at,status,rmk,att}], cached?, stale?}
 *                                Aircraft Info Desk status and open findings; signed-in users only when ACCOUNTS is bound; cached 10 min per key
 *   GET  /                       → {ok:true, faa:boolean, accounts:boolean}
 *   Accounts (Authorization: Bearer <session token> unless noted):
 *   POST /auth/register {email,password,invite} · POST /auth/login {email,password} → {token,email,expires}
 *   POST /auth/logout · POST /auth/password {password,newPassword,conn?} · POST /auth/delete {password}
 *   GET  /data → {settings,flight,conn,logbook,at,flights:[{id,name,route,at}]} · PUT /data {settings?,flight?,conn?,logbook?}
 *        PUT with base:{logbook:<at of the copy the change was made on>} answers 409 when the logbook was changed elsewhere since; keep:true also keeps the version it replaces
 *   GET|PUT|DELETE /data/flights/<id>   one saved flight {name,flight}
 *   GET  /data/logbook/backups → {backups:[{id,at,n,why}]} · GET /data/logbook/backups/<id> → {id,at,n,why,logbook}   automatic copies of the logbook
 */
const AWC = 'https://aviationweather.gov/api/data/';
/* FAA NOTAM Management Service (NMS-API 1.0.18). FAA_ENV = "production" uses the operational system; anything else the FAA test system,
   whose NOTAMs are marked as test data. Each system has its own client ID and secret. */
const NMS = { test: 'https://api-staging.cgifederal-aim.com', production: 'https://api-nms.aim.faa.gov' };
export const nmsEnv = env => /^prod(uction)?$/i.test(String(env.FAA_ENV || '').trim()) ? 'production' : 'test';
const ID = /^[A-Z0-9]{4}$/;
const MAX_LOC = 16, MAX_NLOC = 24;

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

const pad = (n, l) => String(n).padStart(l, '0');
/* unix seconds → YYMMDDHHMM (UTC), the NOTAM B)/C) format */
export function ymdhm(sec) {
  const d = new Date(sec * 1000);
  return pad(d.getUTCFullYear() % 100, 2) + pad(d.getUTCMonth() + 1, 2) + pad(d.getUTCDate(), 2) + pad(d.getUTCHours(), 2) + pad(d.getUTCMinutes(), 2);
}
/* one NMS item (GeoJSON) → ICAO text; prefers the FAA's own ICAO formatting. Blank lines go, because the app separates NOTAMs by them */
const isoY = s => { const t = Date.parse(s); return isNaN(t) ? '' : ymdhm(t / 1000); };
export function faaToNotam(item) {
  const core = item?.properties?.coreNOTAMData || item?.coreNOTAMData || {};
  const n = core.notam || {}, num = String(n.number || '').trim(), ser = String(n.series || '').trim(), yy = String(n.year || '').slice(-2);
  const icao = (core.notamTranslation || []).find(t => t && t.type == 'ICAO' && t.formattedText);
  const id = /^[A-Z]\d{4}\/\d{2}$/.test(num) ? num
    : /^[A-Z]$/.test(ser) && /^\d{4}\/\d{2}$/.test(num) ? ser + num
    : /^[A-Z]$/.test(ser) && /^\d{1,4}$/.test(num) && yy ? ser + pad(num, 4) + '/' + yy
    : num || String(n.id || '');
  const loc = String(n.icaoLocation || n.location || '').toUpperCase();
  if (icao) {
    let txt = String(icao.formattedText).replace(/\r/g, '').split('\n').map(x => x.trimEnd()).filter(x => x.trim()).join('\n').trim();
    const own = (txt.match(/^[A-Z]\d{4}\/\d{2}/) || [])[0];
    if (!own && id && !txt.startsWith(id)) txt = /^\S+\s+NOTAM[NRC]\b/.test(txt) ? txt.replace(/^\S+/, () => id) : id + ' ' + txt;
    let ad = (txt.match(/\bA\)\s*([A-Z0-9]{4})\b/) || [])[1];
    if (!ad && loc.length == 4) { ad = loc; txt = txt.replace(/\bA\)\s*[A-Z0-9]{3}\b/, () => 'A) ' + loc); }
    return { id: own || id, ad: ad || loc, txt };
  }
  const est = /^true$/i.test(String(n.estimated)) || /EST/i.test(n.effectiveEnd || '');
  const c = !n.effectiveEnd || /PERM/i.test(n.effectiveEnd) ? 'PERM' : isoY(n.effectiveEnd) + (est ? ' EST' : '');
  const q = n.affectedFir && n.selectionCode ? '\nQ) ' + [n.affectedFir, n.selectionCode, n.traffic || '', n.purpose || '', n.scope || '', n.minimumFl || '000', n.maximumFl || '999', n.coordinates ? n.coordinates + (n.radius ? pad(n.radius, 3) : '') : ''].join('/') : '';
  const txt = id + ' NOTAM' + (n.type || 'N') + q + '\nA) ' + loc + ' B) ' + isoY(n.effectiveStart) + ' C) ' + c + (n.schedule ? '\nD) ' + n.schedule : '')
    + '\nE) ' + String(n.text || '').replace(/\r/g, '').replace(/\n\s*\n/g, '\n').trim() + (n.lowerLimit ? '\nF) ' + n.lowerLimit : '') + (n.upperLimit ? '\nG) ' + n.upperLimit : '');
  return { id, ad: loc, txt };
}

/* NMS sign-in: the bearer token lasts about 30 minutes; it is kept in memory and renewed a minute early */
const TOK = new Map();
async function nmsToken(host, id, sec, where, fresh) {
  const k = host + '|' + id + '|' + sec, t = TOK.get(k);
  if (!fresh && t && t.until > Date.now()) return t.v;
  TOK.delete(k);
  const r = await fetch(host + '/v1/auth/token', { method: 'POST', headers: { authorization: 'Basic ' + btoa(id + ':' + sec), 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: 'grant_type=client_credentials' });
  if (r.status == 400 || r.status == 401 || r.status == 403) throw new HttpError(502, 'The FAA NOTAM service refused the sign-in (HTTP ' + r.status + '). Check ' + where + '; the test and the production system have separate credentials.');
  if (!r.ok) throw new HttpError(502, 'The FAA NOTAM service sign-in failed: HTTP ' + r.status);
  const j = await r.json().catch(() => ({}));
  if (!j.access_token) throw new HttpError(502, 'The FAA NOTAM service sign-in gave no token.');
  if (TOK.size > 50) TOK.clear();
  TOK.set(k, { v: j.access_token, until: Date.now() + Math.max(0, (+j.expires_in || 0) - 60) * 1000 });
  return j.access_token;
}

/* ---------- NOTAM store ----------
   The FAA allows one pull of changes every 3 minutes and one full load every 24 hours. So the worker keeps its own copy of the NOTAMs of the world in
   the SQLite database of one Durable Object: a full load once a day, the changes every 5 minutes. Flights are answered from the copy and never
   cause a request to the FAA. Test and production system have separate copies. */
const MIN = 6e4, DAY = 24 * 60 * MIN, TICK = 5 * MIN, MINGAP = 3 * MIN;
/* the FAA hands out the full load by classification. Each one is loaded at most once in 24 hours, 5 minutes apart; the changes cover all of them.
   US domestic and FDC NOTAMs are not kept. The class MILITARY is loaded because the FAA files most obstacles, drone and parachute areas of Germany
   and other countries there; purely military NOTAMs (US DoD procedures, military sites, charts and frequencies) are dropped */
const CLASSES = ['INTERNATIONAL', 'MILITARY'];
const MILKEEP = /\bQ\)\s*[A-Z]{4}\s*\/\s*Q[ORW]/;
export const civil = (cls, txt) => !/^(DOM|FDC)/i.test(cls) && (!/MIL/i.test(cls) || MILKEEP.test(txt));
const isoZ = ms => new Date(ms).toISOString().slice(0, 19) + 'Z';
const tms = s => { const t = Date.parse(s || ''); return isNaN(t) ? null : t; };
/* all aerodromes and FIRs of field A), else the location of the item */
export function notamLocs(txt, loc) {
  const m = String(txt).match(/\bA\)\s*([A-Z]{4}(?:[\s,]+[A-Z]{4}(?![A-Z0-9)]))*)/), l = m ? m[1].split(/[\s,]+/) : [];
  if (/^[A-Z0-9]{4}$/.test(loc || '')) l.push(loc); else if (/^[A-Z]{3}$/.test(loc || '')) l.push('K' + loc);
  return [...new Set(l)];
}
/* one NMS item → what the store needs; full = from a full load, which holds active NOTAMs only */
export function notamRec(item, now, full) {
  const n = (item?.properties?.coreNOTAMData || item?.coreNOTAMData || {}).notam;
  if (!n) return null;
  const t = faaToNotam(item), est = /^true$/i.test(String(n.estimated)) || /EST/i.test(n.effectiveEnd || ''), end = est ? null : tms(n.effectiveEnd), cnl = tms(n.cancelationDate);
  const kind = (t.txt.match(/^\S+\s+NOTAM([NRC])\b/) || [])[1] || String(n.type || 'N').toUpperCase(), ref = (t.txt.match(/^\S+\s+NOTAM[RC]\s+([A-Z]\d{4}\/\d{2})/) || [])[1] || '';
  /* for an estimated end the FAA repeats that end as the cancellation date: such a NOTAM stays in force until it is replaced or cancelled */
  const gone = kind == 'C' || (end != null && end <= now) || (!full && cnl != null && cnl <= now && !(est && n.cancelationDate == n.effectiveEnd));
  return { k: String(n.id || t.id + '|' + t.ad), num: t.id, ad: t.ad, txt: t.txt, locs: notamLocs(t.txt, t.ad), cls: String(n.classification || ''), upd: tms(n.lastUpdated) || 0, end, ref, gone, iss: isoY(n.issued) };
}
/* reads a JSON text of any size piece by piece and hands over every object that stands directly in the outermost array */
export class JsonItems {
  constructor(cb) { this.cb = cb; this.st = []; this.str = false; this.esc = false; this.cap = ''; this.lvl = 0; this.done = false; this.n = 0; }
  push(s) {
    let from = this.lvl ? 0 : -1;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (this.str) { if (this.esc) this.esc = false; else if (c == 92) this.esc = true; else if (c == 34) this.str = false; continue; }
      if (c == 34) this.str = true;
      else if (c == 123 || c == 91) {
        if (c == 123 && !this.lvl && this.st[this.st.length - 1] == 91) { this.lvl = this.st.length; from = i; }
        this.st.push(c);
      } else if (c == 125 || c == 93) {
        if (this.st.pop() != c - 2) throw new Error('damaged JSON');
        if (this.lvl && this.st.length == this.lvl) { const t = this.cap + s.slice(from, i + 1); this.cap = ''; this.lvl = 0; from = -1; this.n++; this.cb(JSON.parse(t)); }
        if (!this.st.length) this.done = true;
      }
    }
    if (this.lvl) this.cap += s.slice(from);
  }
}
/* bytes of a response, unpacked if they are gzip or zip (the FAA only says "compressed") */
async function* unpacked(head, rd) {
  const src = new ReadableStream({ start(c) { if (head.length) c.enqueue(head); }, async pull(c) { const r = await rd.read(); if (r.done) c.close(); else c.enqueue(r.value); }, cancel() { return rd.cancel(); } });
  let out = src;
  if (head[0] == 0x1f && head[1] == 0x8b) out = src.pipeThrough(new DecompressionStream('gzip'));
  else if (head[0] == 0x50 && head[1] == 0x4b && head[2] == 3) {
    const u = o => head[o] | head[o + 1] << 8, skip = 30 + u(26) + u(28), m = u(8);
    if (m != 8) throw new Error('zip method ' + m + ' not supported');
    let cut = skip;
    out = src.pipeThrough(new TransformStream({ transform(b, c) { if (cut >= b.length) { cut -= b.length; return; } c.enqueue(cut ? b.subarray(cut) : b); cut = 0; } })).pipeThrough(new DecompressionStream('deflate-raw'));
  }
  const r = out.getReader();
  try { for (;;) { const x = await r.read(); if (x.done) return; yield x.value; } } finally { r.cancel().catch(() => {}); }
}
async function readHead(rd, max) {
  const parts = []; let n = 0, end = false;
  while (n < max) { const x = await rd.read(); if (x.done) { end = true; break; } parts.push(x.value); n += x.value.length; }
  const h = new Uint8Array(n); let o = 0; parts.forEach(p => { h.set(p, o); o += p.length; });
  return { h, end };
}
const PART = 6e5;
const pack = r => [r.k, r.num, r.ad, r.upd, r.end, r.txt, qFir(r.txt), ...(r.iss ? [r.iss] : [])];
/* FIR of the Q line; codes for several FIRs (EDXX) do not count */
const qFir = txt => { const m = txt.match(/\bQ\)\s*([A-Z]{4})\s*\//); return m && !/XX$/.test(m[1]) ? m[1] : ''; };
const RAD = Math.PI / 180;
/* great-circle distance in NM between [lat, lon] pairs */
const gcNM = (a, b) => { const x = Math.sin((b[0] - a[0]) * RAD / 2), y = Math.sin((b[1] - a[1]) * RAD / 2); return 2 * 3440.065 * Math.asin(Math.min(1, Math.sqrt(x * x + Math.cos(a[0] * RAD) * Math.cos(b[0] * RAD) * y * y))); };
/* points every 20 NM along the great circles between the given points */
export function gcPoints(R) {
  const V = p => [Math.cos(p[0] * RAD) * Math.cos(p[1] * RAD), Math.cos(p[0] * RAD) * Math.sin(p[1] * RAD), Math.sin(p[0] * RAD)], out = R.length ? [R[0]] : [];
  for (let i = 1; i < R.length; i++) {
    const d = gcNM(R[i - 1], R[i]), w = d / 3440.065, n = Math.max(1, Math.ceil(d / 20)), a = V(R[i - 1]), b = V(R[i]), sw = Math.sin(w);
    for (let k = 1; k <= n; k++) { if (k == n || sw < 1e-9) { out.push(R[i]); continue; } const f = Math.sin((1 - k / n) * w) / sw, g = Math.sin(k / n * w) / sw, v = a.map((x, j) => f * x + g * b[j]); out.push([Math.atan2(v[2], Math.hypot(v[0], v[1])) / RAD, Math.atan2(v[1], v[0]) / RAD]); }
  }
  return out;
}
/* an en-route NOTAM far from the route is not sent: more than its radius + 115 NM away (the app's own corridor is much narrower) */
function farOff(txt, pts) {
  const m = txt.match(/\bQ\)[^\n]*\/\s*(\d{2})(\d{2})([NS])(\d{3})(\d{2})([EW])(\d{3})?/);
  if (!m || !pts.length || +m[7] >= 999) return false;
  const q = [(+m[1] + m[2] / 60) * (m[3] == 'S' ? -1 : 1), (+m[4] + m[5] / 60) * (m[6] == 'W' ? -1 : 1)], r = (+m[7] || 0) + 115;
  return !pts.some(p => Math.abs(p[0] - q[0]) * 60 <= r && gcNM(p, q) <= r);
}
/* One row holds all NOTAMs of one location and one classification: the free plan allows 100,000 written rows a day, and the FAA has more than
   100,000 NOTAMs in force. A NOTAM in a row: [FAA id, number, aerodrome, updated, end, text, FIR] */
/* automatic copies of a logbook, kept in a Durable Object of their own per account ("acct:<uid>"), apart from the account data in KV:
   one copy per day with changes (the last state of that day), kept 60 days, then the last one of every month for good;
   and the version before entries were removed, two devices were merged or an older copy was restored (the newest 100). */
const gz = async (s, dir) => new Response(new Blob([s]).stream().pipeThrough(dir)).arrayBuffer();
const packTxt = async s => { const u = new Uint8Array(await gz(s, new CompressionStream('gzip'))); let o = ''; for (let i = 0; i < u.length; i += 8192) o += String.fromCharCode(...u.subarray(i, i + 8192)); return btoa(o); };
const unpackTxt = async z => new TextDecoder().decode(await gz(Uint8Array.from(atob(z), c => c.charCodeAt(0)), new DecompressionStream('gzip')));
const ROW = 1_500_000, STALE = 90e3, KEEPDAYS = 60, KEEPX = 100;
export class LogCopies {
  constructor(sql) {
    this.sql = sql;
    sql.exec('CREATE TABLE IF NOT EXISTS snap(id TEXT PRIMARY KEY, at INTEGER, n INTEGER, why TEXT) WITHOUT ROWID');
    sql.exec('CREATE TABLE IF NOT EXISTS part(id TEXT, i INTEGER, v TEXT, PRIMARY KEY(id, i)) WITHOUT ROWID');
  }
  rows(q, ...a) { return this.sql.exec(q, ...a).toArray(); }
  last() { return +(this.rows("SELECT v FROM part WHERE id='last'")[0]?.v || 0); }
  write(id, at, n, why, z) {
    this.sql.exec('DELETE FROM part WHERE id=?', id);
    for (let i = 0; i * ROW < z.length; i++) this.sql.exec('INSERT INTO part(id,i,v) VALUES(?,?,?)', id, i, z.slice(i * ROW, (i + 1) * ROW));
    this.sql.exec('INSERT OR REPLACE INTO snap(id,at,n,why) VALUES(?,?,?,?)', id, at, n, why);
  }
  read(id) { return this.rows('SELECT v FROM part WHERE id=? ORDER BY i', id).map(r => r.v).join(''); }
  drop(id) { this.sql.exec('DELETE FROM part WHERE id=?', id); this.sql.exec('DELETE FROM snap WHERE id=?', id); }
  async post(q, now = Date.now()) {
    if (q.op == 'list') return { backups: this.rows('SELECT id, at, n, why FROM snap ORDER BY at DESC, id DESC') };
    if (q.op == 'get') { const r = this.rows('SELECT id, at, n, why FROM snap WHERE id=?', q.id)[0]; return r ? { ...r, logbook: JSON.parse(await unpackTxt(this.read(q.id))) } : { missing: true }; }
    if (q.op == 'clear') { ['snap', 'part'].forEach(t => this.sql.exec('DELETE FROM ' + t)); return { ok: true }; }
    /* put: KV may still show an older version for up to a minute after a change at another place, this object never does */
    const day = t => new Date(t).toISOString().slice(0, 10), l = this.last(), cur = Math.max(q.kvAt || 0, now - l < STALE ? l : 0);
    if (q.base != null && cur > q.base) return { conflict: true };
    let old = q.kvAt ? this.rows('SELECT id, at, n FROM snap WHERE at=?', q.kvAt)[0] : null;
    if (q.kvAt && !old && !q.prev) return { need: true };
    /* compress first: nothing may come in between the writes below */
    const z = await packTxt(q.doc), pz = q.prev && !old ? await packTxt(q.prev) : '';
    if (this.last() !== l) return { conflict: true };
    if (pz) { this.write(day(q.kvAt), q.kvAt, q.prevN, '', pz); old = { id: day(q.kvAt), at: q.kvAt, n: q.prevN }; }
    const at = Math.max(now, cur + 1);
    if (old && (q.keep || old.n > q.n)) this.write('x' + old.at, old.at, old.n, q.keep ? 'before ' + (q.keep == 'restore' ? 'an older copy was restored' : 'changes of two devices were merged') : 'before ' + (old.n - q.n) + (old.n - q.n == 1 ? ' entry was' : ' entries were') + ' removed', this.read(old.id));
    this.write(day(at), at, q.n, '', z);
    this.sql.exec("INSERT OR REPLACE INTO part(id,i,v) VALUES('last',0,?)", String(at));
    this.prune(now); return { at };
  }
  prune(now) {
    const D = this.rows("SELECT id FROM snap WHERE id NOT LIKE 'x%' ORDER BY id").map(r => r.id), lim = new Date(now - KEEPDAYS * 864e5).toISOString().slice(0, 10);
    D.forEach((id, i) => { if (id < lim && D[i + 1] && D[i + 1].slice(0, 7) == id.slice(0, 7)) this.drop(id); });
    this.rows("SELECT id FROM snap WHERE id LIKE 'x%' ORDER BY at DESC").slice(KEEPX).forEach(r => this.drop(r.id));
  }
}
async function copies(env, uid, q) {
  const r = await env.NOTAMS.get(env.NOTAMS.idFromName('acct:' + uid)).fetch('https://store/copies', { method: 'POST', body: JSON.stringify(q) });
  if (!r.ok) throw new HttpError(503, 'The automatic backup did not answer.');
  return r.json();
}

export class NotamStore {
  constructor(ctx, env) {
    this.ctx = ctx; this.env = env; this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID');
    this.sql.exec('CREATE TABLE IF NOT EXISTS p(loc TEXT, cls TEXT, v TEXT, PRIMARY KEY(loc, cls)) WITHOUT ROWID');
    /* version 1 held Europe only, in other tables: start again */
    if (this.get('v') == 2) this.thin();
    if (this.get('v') != 3) { ['n', 'loc', 'meta'].forEach(t => this.sql.exec(t == 'meta' ? 'DELETE FROM meta' : 'DROP TABLE IF EXISTS ' + t)); this.set('v', 3); }
  }
  /* version 2 kept all military and US domestic NOTAMs: drop them without another full load */
  thin() {
    const ids = new Set();
    this.rows("SELECT loc, cls FROM p WHERE cls NOT LIKE '%~%'").forEach(x => {
      if (!/^(DOM|FDC)|MIL/i.test(x.cls)) return;
      const old = this.read(x.loc, x.cls), L = JSON.parse(old).filter(y => civil(x.cls, y[5])); L.forEach(y => ids.add(y[0])); this.write(x.loc, x.cls, old, L);
    });
    const b = this.get('b:MILITARY'); if (b && b.info) this.set('b:MILITARY', { ...b, info: { ...b.info, kept: ids.size } });
    ['DOMESTIC', 'FDC'].forEach(c => this.sql.exec('DELETE FROM meta WHERE k=?', 'b:' + c)); this.set('v', 3);
  }
  rows(q, ...a) { return this.sql.exec(q, ...a).toArray(); }
  get(k) { const r = this.rows('SELECT v FROM meta WHERE k=?', k)[0]; return r ? JSON.parse(r.v) : null; }
  set(k, v) { this.sql.exec('INSERT OR REPLACE INTO meta(k,v) VALUES(?,?)', k, JSON.stringify(v)); }
  /* a location with very many NOTAMs is split into parts (cls~1, cls~2, …): a row may hold 2 MB */
  read(loc, cls) { const r = this.rows("SELECT v FROM p WHERE loc=? AND (cls=? OR cls LIKE ?) ORDER BY cls", loc, cls, cls + '~%'); return r.length < 2 ? (r[0] ? r[0].v : '') : '[' + r.map(x => x.v.slice(1, -1)).join(',') + ']'; }
  write(loc, cls, was, L) {
    /* always in the same order, so that an unchanged location is not written again */
    const T = L.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0).map(x => JSON.stringify(x)), v = T.length ? '[' + T.join(',') + ']' : '';
    if (v == was) return 0;
    const parts = []; let cur = [], n = 0;
    for (const t of T) { if (cur.length && n + t.length > PART) { parts.push(cur); cur = []; n = 0; } cur.push(t); n += t.length + 1; }
    if (cur.length) parts.push(cur);
    if (was.length > PART || !parts.length) this.sql.exec('DELETE FROM p WHERE loc=? AND (cls=? OR cls LIKE ?)', loc, cls, cls + '~%');
    parts.forEach((p, i) => this.sql.exec('INSERT OR REPLACE INTO p(loc,cls,v) VALUES(?,?,?)', loc, i ? cls + '~' + String(i).padStart(3, '0') : cls, '[' + p.join(',') + ']'));
    return parts.length || 1;
  }
  /* changes: new or updated NOTAMs come in, cancelled, replaced and expired ones go. Every location is written once */
  apply(L, now) {
    const by = new Map();
    for (const r of L) for (const l of r.locs) { const k = l + ' ' + r.cls; if (!by.has(k)) by.set(k, []); by.get(k).push(r); }
    let n = 0;
    for (const [k, rs] of by) {
      const i = k.indexOf(' '), loc = k.slice(0, i), cls = k.slice(i + 1), was = this.read(loc, cls); let a = was ? JSON.parse(was) : [];
      for (const r of rs) {
        if (r.ref) a = a.filter(x => x[1] != r.ref || x[0] == r.k);
        const j = a.findIndex(x => x[0] == r.k);
        if (r.gone) { if (j >= 0) a.splice(j, 1); } else if (j < 0) a.push(pack(r)); else if (r.upd > a[j][3]) a[j] = pack(r);
      }
      n += this.write(loc, cls, was, a);
    }
    return n;
  }
  async ask(path, extra) {
    const env = this.env, host = NMS[nmsEnv(env)], id = String(env.FAA_CLIENT_ID).trim(), sec = String(env.FAA_CLIENT_SECRET).trim(), where = 'FAA_CLIENT_ID and FAA_CLIENT_SECRET in the worker';
    const go = tok => fetch(/^https:/.test(path) ? path : host + '/nmsapi' + path, { redirect: 'manual', headers: { ...(/^https:/.test(path) && !path.startsWith(host + '/') ? {} : { authorization: 'Bearer ' + tok, nmsResponseFormat: 'GEOJSON' }), ...extra } });
    let r = await go(await nmsToken(host, id, sec, where));
    if (r.status == 401) r = await go(await nmsToken(host, id, sec, where, true));
    if (r.status >= 400) throw new HttpError(502, 'The FAA NOTAM service answered HTTP ' + r.status + (r.status == 429 ? ' (too many requests)' : '') + '.');
    return r;
  }
  async delta(now) {
    const back = this.get('from') || this.get('since') - 2 * MIN, from = Math.max(back, now - DAY + 5 * MIN);
    if (back < from) this.set('gap', now);
    const r = await this.ask('/v1/notams?lastUpdatedDate=' + isoZ(from), { accept: 'application/json' });
    const j = await r.json().catch(() => null), g = j && j.data && j.data.geojson;
    if (!Array.isArray(g) || /fail/i.test(j.status || '')) throw new HttpError(502, 'The FAA NOTAM service gave no list of changes' + (j && j.errors && j.errors[0] && j.errors[0].message ? ': ' + String(j.errors[0].message).slice(0, 200) : '') + '.');
    /* oldest first, so that a replacement of a replacement ends right */
    const L = g.map(x => notamRec(x, now)).filter(x => x && x.locs.length && (x.gone || civil(x.cls, x.txt))).sort((a, b) => a.upd - b.upd);
    let wrote = 0; this.ctx.storage.transactionSync(() => { wrote = this.apply(L, now); this.set('since', now); this.set('from', now - 2 * MIN); this.set('delta', { at: now, all: g.length, kept: L.length, wrote }); });
  }
  cls(c) { return this.get('b:' + c) || { try: 0, ok: 0, info: null }; }
  async bulk(now, c) {
    const b = this.cls(c), keep = x => { Object.assign(b, x); this.set('b:' + c, b); };
    /* one attempt a day counts once the download starts; a refused request is tried again after half an hour */
    keep({ try: now - this.every() + 30 * MIN });
    /* changes count from before the first load, so none is lost between the classes */
    if (!this.get('since')) this.set('since', now);
    let r = await this.ask('/v1/notams?classification=' + c + '&allowRedirect=false', { accept: 'application/json' }), rd, hd, loc = r.status >= 300 ? r.headers.get('location') : '';
    if (!loc) {
      rd = r.body.getReader(); hd = await readHead(rd, 65536);
      if (hd.end) { let j = null; try { j = JSON.parse(new TextDecoder().decode(hd.h)); } catch (e) {} loc = j && j.data && j.data.url; if (!loc && j && /fail/i.test(j.status || '')) throw new HttpError(502, 'The FAA NOTAM service refused the full load.'); }
    }
    keep({ try: now });
    if (loc) { r = await this.ask(String(loc).replace(/^\/nmsapi(?=\/)/, ''), { accept: 'application/octet-stream' }); rd = r.body.getReader(); hd = await readHead(rd, 1024); }
    const by = new Map(), cls = new Set(), was = b.ok && b.info ? b.info.kept : 0, dec = new TextDecoder(); let all = 0, kept = 0, bytes = 0;
    const js = new JsonItems(it => { const x = notamRec(it, now, true); if (!x) return; all++; if (x.gone || !x.locs.length || !civil(x.cls, x.txt)) return; kept++; cls.add(x.cls); const t = JSON.stringify(pack(x)); x.locs.forEach(l => { const k = l + ' ' + x.cls; if (!by.has(k)) by.set(k, []); by.get(k).push(t); }); });
    try { for await (const b of unpacked(hd.h, rd)) { bytes += b.length; js.push(dec.decode(b, { stream: true })); } }
    catch (e) { if (!js.done) throw e; }
    const info = { at: now, all, kept, rows: by.size, mb: +(bytes / 1e6).toFixed(1), s: Math.round((Date.now() - now) / 1000) };
    keep({ last: info });
    if (!js.done || (!kept && c == CLASSES[0]) || kept < was * 0.5) throw new HttpError(502, 'The full load from the FAA was incomplete (' + c + ', ' + all + ' NOTAMs, ' + kept + ' in force).');
    /* the file replaces the rows of its classification. It may be some minutes old: NOTAMs changed in the last hour stay, and the next pull of changes goes back one hour */
    const recent = now - 60 * MIN; let wrote = 0;
    this.ctx.storage.transactionSync(() => {
      for (const k of by.keys()) {
        const i = k.indexOf(' '), loc = k.slice(0, i), cl = k.slice(i + 1), old = this.read(loc, cl), a = by.get(k).map(t => JSON.parse(t)); by.set(k, null);
        if (old) for (const x of JSON.parse(old)) if (x[3] > recent) { const j = a.findIndex(y => y[0] == x[0]); if (j < 0) a.push(x); else if (x[3] > a[j][3]) a[j] = x; }
        wrote += this.write(loc, cl, old, a);
      }
      this.rows("SELECT loc, cls FROM p WHERE cls NOT LIKE '%~%'").forEach(x => { if (cls.has(x.cls) && !by.has(x.loc + ' ' + x.cls)) { const old = this.read(x.loc, x.cls); wrote += this.write(x.loc, x.cls, old, JSON.parse(old).filter(y => y[3] > recent)); } });
      this.set('from', Math.min(this.get('from') || now, recent)); keep({ ok: now, info: { ...info, wrote }, last: undefined });
    });
  }
  gap() { const g = this.get('gap') || 0; return CLASSES.some(c => { const b = this.cls(c); return b.ok && b.ok < g; }); }
  every() { const h = nmsEnv(this.env) == 'test' ? +this.env.FAA_BULK_HOURS || 24 : 24; return h * 60 * MIN; }
  async alarm() {
    const now = Date.now(), last = this.get('lastPull') || 0;
    if (now - last < MINGAP) { await this.ctx.storage.setAlarm(last + MINGAP + 5000); return; }
    await this.ctx.storage.setAlarm(now + TICK);
    if (!this.env.FAA_CLIENT_ID || !this.env.FAA_CLIENT_SECRET) return;
    const gap = this.get('gap') || 0, next = CLASSES.find(c => { const b = this.cls(c); return (!b.ok || b.ok < gap || now - b.ok >= this.every()) && now - b.try >= this.every(); }), first = this.cls(CLASSES[0]).ok;
    /* never two full loads in a row while changes wait for more than 15 minutes */
    const load = next && (!first || now - this.get('since') < 15 * MIN);
    if (!load && !first) return;
    this.set('lastPull', now);
    try { if (load) await this.bulk(now, next); else await this.delta(now); if (this.get('err')) this.set('err', null); }
    catch (e) { const m = String(e && e.message || e).slice(0, 300); this.set('err', { at: now, m }); console.log(JSON.stringify({ notams: 'pull failed', m })); }
  }
  async fetch(req) {
    /* the same class also serves the logbook copies of one account each; those objects have no alarm */
    if (new URL(req.url).pathname == '/copies') return new Response(JSON.stringify(await (this.copy ||= new LogCopies(this.sql)).post(await req.json())), { headers: { 'content-type': 'application/json' } });
    if (await this.ctx.storage.getAlarm() == null) await this.ctx.storage.setAlarm(Date.now());
    const H = { 'content-type': 'application/json; charset=utf-8' }, now = Date.now(), J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: H });
    const sys = nmsEnv(this.env), since = this.get('since'), err = this.get('err');
    if (req.method == 'GET') return J({ system: sys, asOf: since ? isoZ(since) : null, bulk: Object.fromEntries(CLASSES.map(c => [c, this.cls(c).info])), delta: this.get('delta'), gap: this.gap(), error: err });
    if (!this.cls(CLASSES[0]).ok) return J({ error: 'The NOTAM store is being filled from the FAA. Try again in a few minutes.' + (err ? ' Last error: ' + err.m : '') }, 503);
    const q = await req.json(), locs = q.locations, by = new Map(), none = [], pts = gcPoints(q.route), all = l => this.rows('SELECT v FROM p WHERE loc=?', l).flatMap(r => JSON.parse(r.v));
    const far = new Set(q.enroute), add = (L, cut) => L.forEach(x => { if ((x[4] != null && x[4] <= now) || (cut && farOff(x[5], pts))) return; by.set(x[1] + '|' + x[5].replace(/\s+/g, ' '), { id: x[1], ad: x[2], txt: x[5], ...(x[7] ? { iss: x[7] } : {}) }); });
    /* the FIRs crossed: those the NOTAMs of the aerodromes along the route name in their Q line */
    const firs = new Set(), take = L => L.forEach(x => { if (x[6]) firs.add(x[6]); });
    for (const l of locs) { const L = all(l); if (!far.has(l)) take(L); if (!L.length) none.push(l); add(L, far.has(l)); }
    for (const l of q.near) if (!locs.includes(l)) take(all(l));
    const more = [...firs].filter(f => !locs.includes(f)).slice(0, 40); more.forEach(f => add(all(f), true));
    const warn = [], miss = CLASSES.filter(c => !this.cls(c).ok);
    if (now - since > 20 * MIN) warn.push('The FAA has sent no update since ' + isoZ(since).slice(0, 16).replace('T', ' ') + 'Z: newer NOTAMs are missing.');
    if (miss.length) warn.push('Still being loaded: obstacles and drone areas.');
    if (this.gap()) warn.push('Changes from an interruption may be missing until the next full load.');
    return J({ source: sys == 'test' ? 'FAA test system' : 'FAA', test: sys == 'test', asOf: isoZ(since), warning: warn.join(' '), none, firs: more, notams: [...by.values()] });
  }
}
const store = env => { if (!env.NOTAMS) throw new HttpError(503, 'The data proxy has no NOTAM store (Durable Object binding NOTAMS).'); return env.NOTAMS.get(env.NOTAMS.idFromName(nmsEnv(env))); };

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
  const locs = [...new Set((body.locations || []).map(x => String(x).toUpperCase().trim()))].filter(x => ID.test(x)).slice(0, MAX_NLOC);
  if (!locs.length) throw new HttpError(400, 'No valid ICAO locations.');
  const faaOk = !!(env.FAA_CLIENT_ID && env.FAA_CLIENT_SECRET);
  if (!faaOk) throw new HttpError(400, 'No NOTAM source: set FAA_CLIENT_ID and FAA_CLIENT_SECRET in the worker.');
  const ids = (x, n) => [...new Set((Array.isArray(x) ? x : []).map(v => String(v).toUpperCase().trim()))].filter(v => ID.test(v)).slice(0, n);
  const route = (Array.isArray(body.route) ? body.route : []).slice(0, 6).map(p => [+(p || [])[0], +(p || [])[1]]).filter(p => Math.abs(p[0]) <= 90 && Math.abs(p[1]) <= 180);
  return store(env).fetch('https://store/notams', { method: 'POST', body: JSON.stringify({ locations: locs, enroute: ids(body.enroute, MAX_NLOC), near: ids(body.near, 150), route: route.length > 1 ? route : [] }) });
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
const MAXBODY = 4_000_000, SESSION_DAYS = 30, MAX_FAILS = 10, FAIL_TTL = 900, MAX_FLIGHTS = 200;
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

/* times per part; a password change used to overwrite them with one number */
const atOf = d => d.at && typeof d.at == 'object' ? d.at : {};
const logN = l => l && Array.isArray(l.list) ? l.list.length : -1;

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
    if ('conn' in b) { const d = await K.get(D, 'json') || {}; d.conn = b.conn; d.at = { ...atOf(d), conn: Date.now() }; await K.put(D, JSON.stringify(d)); }
    return { ok: true };
  }
  if (path == '/auth/delete' && m == 'POST') {
    const b = await body(req); await checkPw(env, s.email, b.password);
    const list = await K.get(FL, 'json') || [], ss = (await K.get('sessions:' + s.uid, 'json')) || [];
    if (env.NOTAMS) await copies(env, s.uid, { op: 'clear' });
    await Promise.all([...list.map(f => K.delete(F(f.id))), ...ss.map(x => K.delete(x.key)), K.delete('sessions:' + s.uid), K.delete(FL), K.delete(D), K.delete('user:' + s.email), K.delete(s.key)]);
    return { ok: true };
  }
  if (path == '/data' && m == 'GET') { const d = await K.get(D, 'json') || {}; return { settings: d.settings ?? null, flight: d.flight ?? null, conn: d.conn ?? null, logbook: d.logbook ?? null, at: atOf(d), flights: await K.get(FL, 'json') || [] }; }
  if (path == '/data' && m == 'PUT') {
    const b = await body(req), d = await K.get(D, 'json') || {}, now = Date.now(); d.at = atOf(d);
    let logAt = now, backup;
    if ('logbook' in b) {
      if (logN(b.logbook) < 0) throw new HttpError(400, 'The logbook is not complete and was not saved.');
      const base = b.base && isFinite(b.base.logbook) ? +b.base.logbook : null, was = +d.at.logbook || 0, clash = () => new HttpError(409, 'The logbook was changed on another device.');
      if (base != null && was > base) throw clash();
      if (env.NOTAMS) {
        const q = { op: 'put', base, kvAt: logN(d.logbook) >= 0 ? was : 0, n: logN(b.logbook), doc: JSON.stringify(b.logbook), keep: b.keep || '' };
        /* the logbook is saved even if the copy fails; the app is told */
        let r = null; try { r = await copies(env, s.uid, q); if (r.need) r = await copies(env, s.uid, { ...q, prev: JSON.stringify(d.logbook), prevN: logN(d.logbook) }); } catch { r = null; }
        if (r && r.conflict) throw clash();
        backup = !!(r && r.at); if (backup) logAt = r.at;
      }
    }
    ['settings', 'flight', 'conn', 'logbook'].forEach(k => { if (k in b) { d[k] = b[k]; d.at[k] = k == 'logbook' ? logAt : now; } });
    await K.put(D, JSON.stringify(d)); return { ok: true, at: d.at, ...(backup === undefined ? {} : { backup }) };
  }
  const bm = path.match(/^\/data\/logbook\/backups(?:\/([0-9x-]{2,20}))?$/);
  if (bm && m == 'GET') {
    if (!env.NOTAMS) throw new HttpError(501, 'The data proxy has no store for automatic backups.');
    const r = await copies(env, s.uid, bm[1] ? { op: 'get', id: bm[1] } : { op: 'list' });
    if (r.missing) throw new HttpError(404, 'This backup no longer exists.');
    return r;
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

/* pages that may use this proxy (no path) */
const ORIGINS = 'https://timmsch.github.io,https://tsc-aviation.de,https://www.tsc-aviation.de';
/* openAIP map tiles through the proxy, so the key stays on the server; images send no Origin, so the Referer must be an allowed page */
async function tile(req, env, m) {
  const allowed = String(env.ALLOWED_ORIGINS || ORIGINS).split(',').map(s => s.trim()).filter(Boolean);
  let ref = ''; try { ref = new URL(req.headers.get('referer') || '').origin; } catch (e) {}
  if (!allowed.includes(ref)) return new Response('Forbidden', { status: 403 });
  const [z, x, y] = m.slice(1).map(Number);
  if (z > 14 || x >= 2 ** z || y >= 2 ** z || !env.OPENAIP_KEY) return new Response('Not found', { status: 404 });
  const r = await fetch('https://api.tiles.openaip.net/api/data/openaip/' + z + '/' + x + '/' + y + '.png?apiKey=' + encodeURIComponent(env.OPENAIP_KEY), { cf: { cacheEverything: true, cacheTtl: 86400 } });
  if (!r.ok) return new Response('Tile not available', { status: r.status == 404 ? 404 : 502 });
  return new Response(r.body, { status: 200, headers: { 'content-type': r.headers.get('content-type') || 'image/png', 'cache-control': 'public, max-age=86400' } });
}
function cors(req, env) {
  const allowed = String(env.ALLOWED_ORIGINS || ORIGINS).split(',').map(s => s.trim()).filter(Boolean);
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
/* AID server and key are the same for every user: set AID_URL (plain text) and the secret AID_KEY in the worker.
   A base and key sent by the app are only used when the worker has none (older app versions, tests). */
function aidConf(body, env) {
  const key = String(env.AID_KEY || body.key || '').trim(), url = String(env.AID_URL || body.base || '').trim();
  if (!key || !url) throw new HttpError(400, 'Aircraft Info Desk is not set up on the server yet (AID_URL and AID_KEY in the worker).');
  return { key, base: aidBase(url) };
}
export async function aid(body, env) {
  const { key, base } = aidConf(body, env);
  const store = env.ACCOUNTS, h = await sha(base + '|' + key), ck = 'aid:' + h, bk = 'aidb:' + h;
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
  const { key, base } = aidConf(body, env), me = String(body.cust || '').trim();
  if (!/^[A-Za-z0-9_-]{1,20}$/.test(me)) throw new HttpError(400, 'Enter your AID customer number under Settings → Live data.');
  const from = String(body.from || ''), to = String(body.to || ''), d = /^\d{4}-\d{2}-\d{2}$/;
  if (!d.test(from) || !d.test(to) || from > to) throw new HttpError(400, 'Choose a valid date range.');
  if ((Date.parse(to) - Date.parse(from)) / 864e5 > 366) throw new HttpError(400, 'At most one year at a time.');
  const store = env.ACCOUNTS, h = await sha(base + '|' + key), bk = 'aidb:' + h;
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
      if (url.pathname == '/' && req.method == 'GET') return json({ ok: true, faa: !!(env.FAA_CLIENT_ID && env.FAA_CLIENT_SECRET), faaEnv: nmsEnv(env), accounts: !!env.ACCOUNTS, openaip: !!env.OPENAIP_KEY, photo: env.ANTHROPIC_KEY ? 'claude' : env.AI ? 'workers-ai' : '' }, 200, c.h);
      if (url.pathname == '/wx' && req.method == 'GET') return json(await wx(url.searchParams.get('ids')), 200, c.h);
      if (url.pathname == '/notams' && req.method == 'POST') {
        const body = await req.json().catch(() => { throw new HttpError(400, 'Body must be JSON.'); });
        const r = await notams(body, env);
        return new Response(r.body, { status: r.status, headers: { ...c.h, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
      }
      if (url.pathname == '/notams/status' && req.method == 'GET') {
        const r = await store(env).fetch('https://store/status');
        return new Response(r.body, { status: r.status, headers: { ...c.h, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
      }
      if (url.pathname == '/airspace' && req.method == 'POST') return json(await airspace(await req.json().catch(() => ({})), env), 200, c.h);
      if (url.pathname == '/sigmet' && req.method == 'GET') return json(await sigmets(), 200, c.h);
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
      if (url.pathname.startsWith('/auth/') || url.pathname == '/data' || url.pathname.startsWith('/data/')) return json(await accounts(req, env, url.pathname), 200, c.h);
      return json({ error: 'Not found' }, 404, c.h);
    } catch (e) {
      return json({ error: e.message || String(e) }, e.status || 500, c.h);
    }
  }
};
