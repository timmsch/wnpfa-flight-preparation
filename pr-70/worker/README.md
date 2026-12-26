# Data proxy (Cloudflare Worker)

The app loads METAR/TAF from aviationweather.gov and NOTAMs from autorouter or the FAA.
None of these services accept calls from a web page on another site (no CORS), and the
FAA needs a key that must not sit in a public page. `proxy.js` is a small Cloudflare
Worker that sits in between: it answers only your app's address and forwards only to
those three services. Winds aloft come from Open-Meteo directly and need no proxy.

## Set up (once, about 10 minutes, works on an iPad)

1. **Cloudflare account**: sign up for free at dash.cloudflare.com.
2. **Create the worker**: Workers & Pages → Create → Create Worker. Name it e.g.
   `wnpfa-proxy` and click Deploy. Then Edit code, replace everything with the contents
   of `proxy.js` from this folder and click Deploy again.
3. **Note the address**: it looks like `https://wnpfa-proxy.<your-name>.workers.dev`.
4. **FAA key (for NOTAMs without autorouter)**: register for free at api.faa.gov and
   request access to the NOTAM API. In the worker: Settings → Variables and Secrets → Add,
   type Secret: `FAA_CLIENT_ID` and `FAA_CLIENT_SECRET`. Optional: each user can instead enter
   their own FAA client ID and secret in the app (Settings → Live data); the app sends them with
   the NOTAM request and the worker uses them in place of its own key.
4a. **openAIP key (VFR routes and the airspace map, for every account)**: create a free API
   client at openaip.net. In the worker: Settings → Variables and Secrets → Add, type Secret:
   `OPENAIP_KEY`. The key never reaches the browser; map tiles come through `/tiles/`.
   Logbook import from photos: free with the Workers AI binding (Settings → Bindings → Add → Workers AI,
   name `AI`; model `@cf/meta/llama-4-scout-17b-16e-instruct`, override with `PHOTO_WAI_MODEL`; uses the free
   daily allowance of 10,000 neurons, roughly 30 photos). Optional and better for handwriting: an Anthropic API key
   from console.anthropic.com as Secret `ANTHROPIC_KEY`, which then takes over. `/photolog` (signed-in users only) sends the photos to the Claude API
   and returns the flights it reads; at most 4 photos per request and 60 per user and day.
   `PHOTO_MODEL` (plain text) changes the model, default `claude-opus-5-5`.
5. **App address**: the worker answers only `https://timmsch.github.io`. For another
   address, add a variable `ALLOWED_ORIGINS` (comma-separated, without a path).
6. **In the app**: Settings → Live data → Data proxy URL = the address from step 3.
   Test proxy should say "Proxy OK".

## User accounts (optional)

Accounts keep settings, the current flight, saved flights and the live-data connection
on all your devices. They live in this worker; new accounts need an invite code.

1. **Storage**: Workers & Pages → KV → Create a namespace, e.g. `wnpfa-accounts`.
2. **Bind it**: your worker → Settings → Bindings → Add → KV namespace. Variable name
   `ACCOUNTS`, namespace `wnpfa-accounts`. Deploy.
3. **Invite code**: Settings → Variables and Secrets → Add, type Secret, name `INVITE_CODE`,
   any phrase. Give it to the people you invite; change it to stop new sign-ups.
4. **In the app**: Sign in (top right) → server URL, e-mail, password, invite code →
   Create account. On other devices just sign in.

Security:

- Passwords are stored only as PBKDF2-SHA256 hashes (100,000 rounds, random salt).
  Sessions last 30 days; only a hash of the session token is stored.
- After 10 wrong passwords an e-mail is locked for 15 minutes.
- The live-data connection (proxy URL and autorouter login) is encrypted in the browser
  with a key derived from your account password, so the worker stores only ciphertext.
- Changing the password signs out your other devices; deleting the account removes all
  its data.
- There is no e-mail confirmation and no "forgot password" (that would need a mail
  service). If you forget the password, delete the user in the KV namespace
  (key `user:<e-mail>`) and register again.
- The free Cloudflare plan allows 1,000 KV writes a day. The app syncs a few seconds after
  a change, which is plenty for personal use. If Cloudflare reports "CPU time limit
  exceeded" at sign-in, add a variable `PBKDF2_ITER` with a lower value, e.g. `50000`
  (applies to passwords set afterwards).

## autorouter (optional, recommended for Europe)

autorouter serves the complete Eurocontrol EAD NOTAM database. API access has to be
enabled for your account first: open a support ticket at autorouter.aero and ask for
API access. Then enter your autorouter e-mail and password in Settings → Live data.

- The login is stored in your browser and, if you use an account, encrypted in it (see
  above). It is never part of share links or the briefing, and is sent only to your
  worker, which exchanges it for an access token.
- The token (valid 1 hour) is kept by the app and reused, because autorouter allows at
  most 20 valid tokens per account.
- If the login fails, the worker falls back to the FAA (the user's key from Settings or the worker's) and the app
  shows why.
- The same login files flight plans: the app sends its ICAO flight plan to `POST /fpl`; the
  worker stores it as an external route in autorouter (no routing) and files it with that route
  ID. Validate, status and cancel go the same way. autorouter forwards the plan to Eurocontrol
  IFPS or, for VFR flights, to the AIS of the countries concerned.

## Routes

| Route | Use |
|---|---|
| `GET /` | Check: `{ok:true, faa:true/false, accounts:true/false}` |
| `GET /wx?ids=EDDS,EDNY` | Latest METAR and TAF per station from aviationweather.gov |
| `POST /notams` | Body `{locations:[...], autorouter?:{user,pass,token}}` → NOTAMs as ICAO text |
| `POST /fpl` | Body `{action, autorouter:{user,pass,token}, fpl?, departure?, eobt?, id?, reason?}`; action `validate` → `{validation}`, `file` → `{flightid, trackingkey, queued}`, `list` → `{rows}`, `cancel` → `{status}` |
| `POST /route` | Body `{action:'start'\|'poll'\|'stop'\|'close'\|'decode', autorouter, departure, destination, alternate?, eobt?, level?, aircraft?, id?, fpl?}` → autorouter IFR route finding (`{id}` or `{msgs}`); `decode` reads your own flight plan route with current navdata (`{pts, dist}`) |
| `POST /aircraft` | Body `{action:'list'\|'get', autorouter, id?}` → the aircraft in your autorouter account (`{rows}`) or one full definition (`{aircraft}`) |
| `POST /airspace` | Body `{bbox:[s,w,n,e]}` → openAIP airspaces `{airspaces:[{name,type,cls,lo,hi,poly}]}` (VFR route finding, key from the secret `OPENAIP_KEY`) |
| `POST /aid` | Body `{base,key}` → Aircraft Info Desk `{at,resources:[{reg,type,status,until,hours,next}],findings:[open ones]}`; signed-in users only when `ACCOUNTS` is bound; cached 10 minutes per key (AID allows 100 requests per hour) |
| `GET /tiles/z/x/y.png` | openAIP map tile (airspace layer) with `OPENAIP_KEY`; only for pages from `ALLOWED_ORIGINS` (Referer) |
| `GET /sigmet` | International SIGMETs from aviationweather.gov |
| `POST /auth/register`, `/auth/login`, `/auth/logout`, `/auth/password`, `/auth/delete` | Accounts |
| `GET`/`PUT /data`, `GET`/`PUT`/`DELETE /data/flights/<id>` | Synced data (settings, flight, logbook, connection) and saved flights (signed in) |

## Tests

`node worker/test.mjs` (Node 18 or later, no install, no network).
