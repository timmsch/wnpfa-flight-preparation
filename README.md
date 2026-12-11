# WNPFA Flight Preparation

Single-page web app for VFR and IFR flight preparation following the WNPFA scheme
(Weather, NOTAMs, Performance, Fuel, Aircraft). It ends in a briefing laid out as a
flight preparation record under EASA Part-NCO, SERA and ICAO Annex 2 / Annex 6 Part II.

Everything lives in `index.html`: open it in a browser, no build step.

## Features

- METAR/TAF decoding, flight category (VFR, MVFR, IFR, LIFR) and approach category
  (CAT I, II, IIIA–C), checked against personal minima in a ±1 h window around ETD/ETA.
- NOTAM splitting and highlighting, sorted into departure, destination, alternate and en route
  by the aerodrome in field A); NOTAMs not relevant to the flight can be hidden.
- Takeoff and landing distances for D-ELPA (Piper PA-28-181) from the POH charts,
  with surface, slope and safety factors.
- Fuel plan with legal (Part-NCO) and personal reserves.
- Mass and balance with CG envelope from the D-ELPA weighing report (27.01.2016).
- European aerodromes by ICAO code or name, with runways, true headings and lengths.
- Automatic day/night from the sun position, light/dark theme, personal minima settings.
- ICAO flight plan draft (Doc 4444), alternative course of action, share links.

## Tests

`tests.html` loads the app in a hidden frame and checks the calculations against
hand-computed values: POH charts, METAR/TAF parsing, flight and approach categories,
weather checks, performance, fuel, mass and balance, runways, sun and night, NOTAMs,
the ICAO flight plan, the alternative course of action and the briefing (including
HTML escaping). No install needed:

```
python -m http.server 8000
```

then open http://localhost:8000/tests.html. The page shows "N passed, M failed".

## Data

`airports.json` is the aerodrome data embedded in `index.html`, built from
[OurAirports](https://ourairports.com/data/) (public domain): European aerodromes with
an ICAO code, one record per line:
`[icao, name, lat, lon, elevFt, country, [[le, he, lengthM, leHdgTrue, heHdgTrue, surface, leDisplacedM, heDisplacedM], ...]]`.

## Disclaimer

Planning aid, not an approved flight-planning system. The aircraft flight manual, the AIP
and official weather and NOTAM sources prevail.
