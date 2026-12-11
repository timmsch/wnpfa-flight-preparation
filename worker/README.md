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
   type Secret: `FAA_CLIENT_ID` and `FAA_CLIENT_SECRET`.
5. **App address**: the worker answers only `https://timmsch.github.io`. For another
   address, add a variable `ALLOWED_ORIGINS` (comma-separated, without a path).
6. **In the app**: Settings → Live data → Data proxy URL = the address from step 3.
   Test proxy should say "Proxy OK".

## autorouter (optional, recommended for Europe)

autorouter serves the complete Eurocontrol EAD NOTAM database. API access has to be
enabled for your account first: open a support ticket at autorouter.aero and ask for
API access. Then enter your autorouter e-mail and password in Settings → Live data.

- The login is stored only in your browser (not in share links or the briefing) and is
  sent only to your worker, which exchanges it for an access token.
- The token (valid 1 hour) is kept by the app and reused, because autorouter allows at
  most 20 valid tokens per account.
- If the login fails, the worker falls back to the FAA (if its key is set) and the app
  shows why.

## Routes

| Route | Use |
|---|---|
| `GET /` | Check: `{ok:true, faa:true/false}` |
| `GET /wx?ids=EDDS,EDNY` | Latest METAR and TAF per station from aviationweather.gov |
| `POST /notams` | Body `{locations:[...], autorouter?:{user,pass,token}}` → NOTAMs as ICAO text |

## Tests

`node worker/test.mjs` (Node 18 or later, no install, no network).
