/* WNPFA data proxy: a Cloudflare Worker that lets the web app read METAR/TAF from the
 * Aviation Weather Center and NOTAMs from autorouter (Eurocontrol EAD) or the FAA.
 * Those services do not allow calls from a browser page (no CORS) and the FAA needs a key,
 * so the app talks to this worker instead.
 *
 * Settings (Workers → your worker → Settings → Variables and Secrets):
 *   FAA_CLIENT_ID, FAA_CLIENT_SECRET  secrets from api.faa.gov, used when no autorouter login is sent
 *   ALLOWED_ORIGINS                   optional, comma-separated; default https://timmsch.github.io
 *
 * Routes:
 *   GET  /wx?ids=EDDS,EDNY      → {metar:{EDDS:'METAR …'}, taf:{EDDS:'TAF …'}}
 *   POST /notams                 body {locations:['EDDS','EDGG'], autorouter?:{user,pass,token}}
 *                                → {source, notams:[{id, ad, txt}], token?, expires_in?, warning?}
 *   GET  /                       → {ok:true, faa:boolean}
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
export async function fromFaa(locs, env) {
  const all = [];
  for (const l of locs) {
    const r = await fetch(FAA + '?responseFormat=geoJson&pageSize=1000&icaoLocation=' + l, { headers: { client_id: env.FAA_CLIENT_ID, client_secret: env.FAA_CLIENT_SECRET, accept: 'application/json' } });
    if (r.status == 401 || r.status == 403) throw new HttpError(502, 'FAA NOTAM API refused the key (HTTP ' + r.status + '). Check FAA_CLIENT_ID and FAA_CLIENT_SECRET in the worker.');
    if (!r.ok) throw new HttpError(502, 'FAA NOTAM API failed for ' + l + ': HTTP ' + r.status);
    const j = await r.json();
    (j.items || []).forEach(it => all.push(faaToNotam(it)));
  }
  return { source: 'FAA', notams: all };
}
const dedupe = ns => { const s = new Set(); return ns.filter(n => { const k = n.id + '|' + n.ad; if (s.has(k)) return false; s.add(k); return true; }); };

export async function notams(body, env) {
  const locs = [...new Set((body.locations || []).map(x => String(x).toUpperCase().trim()))].filter(x => ID.test(x)).slice(0, MAX_LOC);
  if (!locs.length) throw new HttpError(400, 'No valid ICAO locations.');
  const a = body.autorouter || {}, faaOk = !!(env.FAA_CLIENT_ID && env.FAA_CLIENT_SECRET);
  let res;
  if (a.user && (a.pass || a.token)) {
    try { res = await fromAutorouter(locs, a); }
    catch (e) {
      if (!faaOk) throw e;
      res = await fromFaa(locs, env); res.warning = e.message + ' FAA NOTAMs are shown instead.';
    }
  } else if (faaOk) res = await fromFaa(locs, env);
  else throw new HttpError(400, 'No NOTAM source: enter your autorouter login in Settings, or set FAA_CLIENT_ID and FAA_CLIENT_SECRET in the worker.');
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

function cors(req, env) {
  const allowed = String(env.ALLOWED_ORIGINS || 'https://timmsch.github.io').split(',').map(s => s.trim()).filter(Boolean);
  const o = req.headers.get('origin') || '';
  return { ok: allowed.includes(o), h: { 'access-control-allow-origin': o, 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type', 'access-control-max-age': '86400', vary: 'origin' } };
}
const json = (data, status, h) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...h } });

export default {
  async fetch(req, env) {
    const c = cors(req, env);
    if (!c.ok) return json({ error: 'Origin not allowed. Add it to ALLOWED_ORIGINS.' }, 403, {});
    if (req.method == 'OPTIONS') return new Response(null, { status: 204, headers: c.h });
    const url = new URL(req.url);
    try {
      if (url.pathname == '/' && req.method == 'GET') return json({ ok: true, faa: !!(env.FAA_CLIENT_ID && env.FAA_CLIENT_SECRET) }, 200, c.h);
      if (url.pathname == '/wx' && req.method == 'GET') return json(await wx(url.searchParams.get('ids')), 200, c.h);
      if (url.pathname == '/notams' && req.method == 'POST') {
        const body = await req.json().catch(() => { throw new HttpError(400, 'Body must be JSON.'); });
        return json(await notams(body, env), 200, c.h);
      }
      return json({ error: 'Not found' }, 404, c.h);
    } catch (e) {
      return json({ error: e.message || String(e) }, e.status || 500, c.h);
    }
  }
};
