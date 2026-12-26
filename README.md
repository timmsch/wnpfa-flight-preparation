# Flight Preparation

Single-page web app for VFR and IFR flight preparation following the WNPFA scheme
(Weather, NOTAMs, Performance, Fuel, Aircraft). It ends in a briefing laid out as a
flight preparation record under EASA Part-NCO, SERA and ICAO Annex 2 / Annex 6 Part II.

Everything lives in `index.html`: open it in a browser, no build step.

## Features

- METAR/TAF loaded from aviationweather.gov (or pasted) and decoded, flight category (VFR, MVFR, IFR, LIFR) and approach category
  (CAT I, II, IIIA–C), checked against personal minima in a ±1 h window around ETD/ETA.
- Aircraft Info Desk (AID): the club's AID server and API key are set once in the worker for all users,
  the Aircraft section and the briefing show the aircraft's status (airworthy, grounded, maintenance due),
  the hours left to the next check against the planned flight time and the open defects from the fault book.
  They also go into Open items. Loaded with the briefing, cached 10 minutes by the proxy.
- D-ATIS where the airport publishes one: read directly from the free FAA D-ATIS mirror atis.info
  (US airports only, separate arrival and departure ATIS kept). Airports without D-ATIS show nothing.
- Further alternates on demand (takeoff, en route, second destination alternate) with weather, NOTAMs,
  map, briefing and flight plan; each destination alternate has its own route from the destination
  (found around airspace on VFR, or typed), and the longer one sets the alternate fuel
- NOTAMs loaded by themselves for departure, destination, alternate and the en-route FIRs from the
  FAA NOTAM Management Service (NMS) through the data proxy, which holds the access for every account. The proxy keeps its own copy of the NOTAMs of the world (international ones, plus obstacles, drone areas and airspace the FAA files as military, one full load a day, changes every 5 minutes, as the FAA requires); the age of the data is shown. NOTAMs from the FAA test system are marked as test data in the list and the briefing. Sorted into
  departure, destination, alternate and en route by field A), then by subject from the Q code
  (aerodrome, runways, navaids, ATC, airspace, warnings, procedures, obstacles); NOTAMs not valid in the chosen period (at flight time, ETD + 6 h to 7 days, or all)
  are not shown, only counted; those outside the route corridor are set aside, as are IFR-only NOTAMs on a VFR flight, VFR-only NOTAMs on
  an IFR flight (traffic field of the Q line; closures always stay) and checklists; others can be hidden as not relevant.
- Live data load by themselves, with no button: METAR/TAF and NOTAMs through the proxy, and the
  model forecast for departure, midpoint and destination at the times of the flight; again when
  the aerodromes, ETD or cruise altitude change or the data are old.
- Winds aloft from the ICON-D2, ICON-EU, ECMWF and GFS models (Open-Meteo, no key needed). The
  mean wind component along the track goes straight into the fuel plan (trip time, trip fuel,
  endurance).
- Flight plan: the ICAO flight plan is shown in the flight plan card; "Copy flight plan" copies the
  ICAO text for filing (e.g. DFS AIS homebriefing).
- Takeoff and landing distances for D-ELPA (Piper PA-28-181) from the POH charts,
  with surface, slope and safety factors.
- Fuel plan with legal (Part-NCO) and personal reserves.
- Mass and balance with CG envelope from the D-ELPA weighing report (27.01.2016).
- D-EKDM (Reims Cessna F172N, Lycoming O-360-A4M 180 hp, Penn Yan STC SA703GL) as a second built-in
  aircraft: takeoff and landing from the 172N POH (Fig. 5-4, 5-10) with the Cessna wind rule, cruise TAS from
  Fig. 5-7 (conservative for 180 hp) with the O-360 fuel flow, MTOM 2550 lb and CG limits from the STC,
  loading arms from POH Section 6, 40 US gal usable, flight plan type C172 and equipment SDFGY/EB1.
  Empty mass 728.0 kg at 1.108 m from the weighing report of 23.08.2024 (Aero Avionik, after the avionics upgrade).
- European aerodromes by ICAO code or name, with runways, true headings and lengths.
- Automatic day/night from the sun position, light/dark theme, personal minima settings.
- ICAO flight plan draft (Doc 4444), alternative course of action, share links, briefing as PDF (print button at the end: the briefing alone in A4 portrait, light colours, file named after the route and date).
- Pilot logbook in the EASA format (FCL.050, AMC1 FCL.050): flights and FSTD sessions, night
  time filled in from the times (sun more than 6° below the horizon, minute by minute along the
  route; a typed value is kept), brought-forward totals, passenger
  recency (FCL.060), SEP revalidation by experience (FCL.740.A), rating/medical/LP expiry
  dates with warnings in the pilot check, sections Import / Export (CSV import, CSV export, JSON backup) and Print (EASA logbook pages in A4 landscape, also on printers that only print portrait, with an optional cover page: holder from the name in your account, licence number from your highest licence under Qualifications, period, total time and a picture; a note says what is missing). Aircraft can be copied as a new aircraft. Total hours has a chart of the hours by function (PIC, of which instructor and examiner, PICUS, co-pilot, dual).
- Add a flight with the round plus button at the bottom right of every logbook page. It opens a
  full-screen sheet in sections (flight, times, landings, crew, remarks) with a section bar at
  the bottom: one-tap toggles for the pilot function, steppers for day and night landings (starting at 0, also the take-offs and landings of an FSTD session), and a button that copies aircraft, crew and departure (the last
  arrival) from the last flight.
- Logbook sections: total hours with filters (period, type, registration, class, pilot function,
  categories such as instruction, night, IFR, VFR, cross-country) and grouping; qualifications
  (licences, ratings, certificates with expiry); limits per Part-FCL/Part-MED (FCL.060,
  FCL.740.A, FCL.140.A, MED.A.045, FCL.055) with your summed times; pilots, aircraft (a known
  registration fills in the flight form) and airfields (search, visited airfields, own airfields).
  The flights list can be filtered by free text, aircraft, pilot and airfield (with the total of
  the filtered entries); total hours also by pilot and airfield. The pilot, aircraft and
  qualification lists have a filter and a Flights button; renaming a pilot or a registration
  changes it in the flights too.
  Language proficiency is entered as a qualification (category Language proficiency, with the
  level): level 6 has no expiry, level 4 and 5 are valid 4 and 6 years from the assessment.
- Logbook check: a Check tab lists entries that may be wrong: total not matching out and in, no
  flight time, night or IFR over the total, overlapping flights, entries entered twice, PIC
  flights without a landing, night landings without night time, unknown aerodromes, speeds too
  high for the distance, dates in the future, and an aircraft departing elsewhere than it landed.
  Tap an entry to edit it, or tick a finding that is correct; the tab shows the number of open errors.
- Professional and instructor use: PICUS (logged as PIC), other crew or student per flight,
  FFS sessions with the type represented and their take-offs and landings (count for FCL.060
  per type), recency per class and type, multi-pilot type rating revalidation (FCL.740.A(a):
  route sectors and proficiency-check window), FI certificate revalidation (FCL.940.FI, 2 of 3),
  medical class 1 and 2 (MED.A.045), IR expiry (FCL.625.A) and flight time limits
  (ORO.FTL.210(b): 100 h / 28 days, 1000 h / 12 calendar months, 900 h / calendar year),
  shown once a CPL, ATPL or MPL is entered. Rule texts checked against the EASA Easy Access Rules
  for Aircrew (Nov 2025, incl. Reg. (EU) 2024/2076 and 2025/134) and Reg. (EU) No 83/2014.
  Pilot functions PIC, PICUS, SIC and dual; as PIC you can also be instructor and examiner at once
  (AMC1 FCL.050); a valid IR replaces night
  recency (FCL.060(b)(2)); no SEP refresher training after a proficiency check, skill test, EBT
  assessment or assessment of competence (FCL.740.A(b)(1)). Pilots with roles (student, instructor, examiner,
  captain, first officer) and the time flown together or instructed.
- Logbook import from Aircraft Info Desk (Import / Export): flights in a date range where the pilot's AID customer
  number (Settings → Live data) is pilot, co-pilot or instructor (worker route `/aid/flights`); function from the crew
  role, names of the other crew looked up in AID; the same review table as the photo import; the AID flight id
  prevents importing a flight twice.
- Logbook import from photos (Import / Export): pages of a paper logbook or a printed or on-screen list are read
  on the server (worker route `/photolog`): free with Cloudflare Workers AI (Llama 4 Scout, binding `AI`), or with Claude when the secret `ANTHROPIC_KEY` is set; every line is shown for checking,
  with hard-to-read fields in yellow, unreadable lines in red and duplicates greyed out, and is editable
  before the ticked lines are added. The lines go through the same parser as the CSV import.
- Logbook import from other apps' CSV exports (PILOTLOG/mccPILOTLOG, ForeFlight, LogTen,
  myFlightbook, …): columns recognised by name and adjustable, date and time formats detected,
  duplicates skipped. From a PILOTLOG export the class follows the engine and power column
  (single/multi piston, turbine → type rating), co-pilot, PICUS and relief time make it multi-pilot,
  motor gliders become TMG, simulator rows become FSTD sessions, IATA aerodrome codes become ICAO
  codes (from the airfield database) and registrations get their hyphen back (DELPA → D-ELPA).
  The import also adds the aircraft (registration, type, manufacturer, class) and the pilots
  (name, role, e-mail and phone where the file has them) of the imported flights to the lists.
  Aerodromes are always shown with their four-letter ICAO code: IATA codes typed in the flight
  form or the own-airfield list, or saved in earlier flights, are converted too, and searching
  the airfields for an IATA code finds the ICAO aerodrome. A code not in the database is listed under Airfields → Visited airfields, where it
  can be assigned the right ICAO code in all flights at once, or added as an own airfield.
  JSON backup and restore of the whole logbook. Signed in, the account also keeps automatic copies (one per day with changes for
  60 days, then one per month, and the version before entries are removed or devices are merged); changes from two devices are merged per entry.
- Sign-in required on the web version (GitHub Pages): without an account only the sign-in page
  is open; the briefing, logbook and
  settings appear once signed in. The account sits behind the account icon in the header.
  Copies that cannot reach the account server (a Claude artifact, a local file) stay open
  without an account and keep the data in the browser.
- Pilot profile in the account: name and a signature (drawn on the screen or uploaded as an
  image). Both go at the end of the briefing with the UTC date and time it was generated; the
  signature only when the PIC is the profile pilot. An uploaded signature is locked:
  it cannot be drawn over until it is cleared.
- Save briefing (Briefing section): stores the sheet as it is together with the flight in the account; View shows and prints the saved sheet unchanged, Open loads the flight for editing.
- User accounts (invite-only) that sync settings, the current flight, saved flights,
  the logbook and the live-data connection across devices; see [worker/README.md](worker/README.md).

- Route finding: VFR routes avoid restricted, danger and prohibited areas, CTR, ATZ and
  class A–D TMA/CTA below the cruise altitude (airspace from openAIP through the data proxy, which holds the key);
  IFR routes are typed into the route field (direct line until then). The route length goes into the
  fuel plan and the route into item 15.
- Route definition at the top, below the aerodromes: cruise altitude in feet or flight level (4500, FL065), item 15 route (found automatically,
  type to override) and an interactive route map (drag, wheel or pinch to zoom, fit button) on OpenStreetMap with the openAIP airspace layer (tiles through the data proxy), the
  airspace the VFR route goes around, SIGMETs and the alternate.
- Weather along the route: Open-Meteo forecast at the time over each point, with the
  regional high-resolution model chosen automatically (ICON-CH1, ICON-D2, AROME, ICON-2I,
  UKV, else ICON-EU/GFS), a vertical section (cloud, base, 0 °C level, terrain, profile),
  hazard hints, and the forecast wind at cruise altitude in the fuel plan.
- SIGMETs crossing the route at the planned time and altitude (aviationweather.gov).
- Convection check: the weather item "Radar and satellite, convection along the route" ticks itself when the route forecast (CAPE, thunder codes), METAR/TAF (TS, CB, TCU in the time window) and SIGMETs show no sign of convection, and stays open with the reason otherwise.
- Weather layers on the route map: radar (RainViewer, last 2 hours, Europe), satellite and lightning (Deutscher Wetterdienst, free map service).
- Surface pressure and fronts: DWD analysis and ICON forecasts up to 108 h (CC BY 4.0), chosen by the ETD. The Met Office charts are only linked: its terms do not allow embedding its images.
- Significant weather chart (SWC): WAFC mid-level Europe chart FL100–FL450 or the high-level chart FL250–FL630 (aviationweather.gov).
- Runway wind by arrival time: METAR near ETD/ETA, else the TAF group in force, else the model.
- Elevation, runway heading, length and paved or grass come from the aerodrome database and are fixed; only aerodromes without runway data are entered by hand.
- Runway choice: a paved runway always comes first, grass only where there is none; among those the one with the most headwind for the time of takeoff or landing, then the least crosswind and the longest. Your own pick holds until the wind turns the recommendation.
- Gusts: limits (wind, crosswind, tailwind) are judged on the steady wind; gusts beyond them give a yellow hint for takeoff or landing.
- Safety factors by operation: Part-NCO and Part-NCC (no factor in the rules) or Part-CAT with performance class A (turbojet 60 % / turboprop 70 % of the LDA), B (take-off × 1.25 within the TORA, landing within 70 % of the LDA) or C; the larger of the legal and your personal factor applies. Surface and slope factors are the EASA AMC values (grass dry 1.2 / 1.15, wet 1.3 / 1.32, wet paved 1.0 / 1.15, 5 % per 1 % slope).

## Live data

METAR/TAF and NOTAMs go through a small data proxy (a free Cloudflare Worker), because
those services do not accept calls from a web page and the FAA needs a key. Setup:
[worker/README.md](worker/README.md). Without a proxy the app still works
with pasted METAR/TAF; winds aloft need no proxy.

## Tests

`tests.html` loads the app in a hidden frame and checks the calculations against
hand-computed values: POH charts, METAR/TAF parsing, flight and approach categories,
weather checks, performance, fuel, mass and balance, runways, sun and night, NOTAMs,
the ICAO flight plan, the alternative course of action and the briefing (including
HTML escaping). No install needed:

```
python -m http.server 8000
```

then open http://localhost:8000/tests.html. The page shows "N passed, M failed". The tests
put your saved flight, settings and login back when they finish. The proxy has its own
tests: `node worker/test.mjs`.

## Data

`airports.json` is the aerodrome data embedded in `index.html`, built from
[OurAirports](https://ourairports.com/data/) (public domain): European aerodromes with
an ICAO code, one record per line:
`[icao, name, lat, lon, elevFt, country, [[le, he, lengthM, leHdgTrue, heHdgTrue, surface, leDisplacedM, heDisplacedM], ...]]`.

IFR waypoints in your own route come from the offline list below.

`navaids.json` holds about 11,000 navaids worldwide (VOR, DME, NDB, TACAN; OurAirports, public domain) and about 6,500 IFR
waypoints, mainly Europe (github.com/euvl/aviation-waypoints, MIT licence, Copyright (c) 2017 Yev Vlasenko; 2017 data, so
positions are marked for checking). It is
loaded when you type your own route in the route field (e.g. `DCT WRB DCT`): navaids, aerodromes, ICAO
coordinates and navaid bearing/distance become waypoints, and distance, fuel, route weather, map and item 15
follow that route. Rebuild it with `python3 tools/build-navaids.py navaids.csv waypoints.json > navaids.json` from the current
[navaids.csv](https://raw.githubusercontent.com/davidmegginson/ourairports-data/main/navaids.csv) and
[waypoints.json](https://raw.githubusercontent.com/euvl/aviation-waypoints/master/waypoints.json).

`airfields.json` is the large airfield database (about 49,000 active aerodromes
worldwide, OurAirports, public domain), loaded when the logbook or the aerodrome picker is opened.
The briefing picker searches it (and your own airfields) after the built-in list; those
aerodromes have position and elevation but no runways, which are entered by hand. Aerodromes
without a four-letter ICAO code go into the flight plan as ZZZZ with DEP/, DEST/ or ALTN/. Rebuild it with
`python3 tools/build-airfields.py airports.csv > airfields.json` from the current
[airports.csv](https://raw.githubusercontent.com/davidmegginson/ourairports-data/main/airports.csv).

The passenger safety cards in `safety-cards/` (download at the passenger briefing item) are built with
`node tools/safety-cards.js` (needs Playwright).

## Version

The version (`VERSION` in `index.html`) is shown at the bottom of every page with the branch, commit and
date of the build. Raise it and add an entry to `CHANGELOG.md` in every pull request; a test compares the two. On `main`
the deploy workflow then publishes a GitHub release `v<version>` with that entry as release notes.
Versions stay below 1.0.0 (pre-releases) until NOTAMs load from a live source.

## To-do

Planned functions and open checks are in [TODO.md](TODO.md).

## Disclaimer

Planning aid, not an approved flight-planning system. The aircraft flight manual, the AIP
and official weather and NOTAM sources prevail.

## Published versions (tsc-aviation.de/briefing)

GitHub Pages always shows `main`. Selected versions also go to https://tsc-aviation.de/briefing/ on the STRATO webspace
(`.github/workflows/strato.yml`): mark the newest version in `CHANGELOG.md` as `## 1.0.0 – 2027-01-15 · stable`, or start
Actions → "Publish to tsc-aviation.de" by hand with a version number, also an older one to go back. A manual start is a dry run
unless you untick it. Needs the repository secrets `STRATO_SFTP_HOST`, `STRATO_SFTP_USER`, `STRATO_SFTP_PASSWORD` and
(recommended) `STRATO_KNOWN_HOSTS`, the same values as in dto-learning-center.
