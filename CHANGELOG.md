# Changelog

Version numbers are MAJOR.MINOR.PATCH: PATCH for fixes, MINOR for new functions,
MAJOR for changes that need action from the user (for example saved data that must be converted).
Versions before 1.0.0 are pre-releases; 1.0.0 follows once NOTAMs load from a live source.
The newest version stands first and matches `VERSION` in `index.html`.

## 0.25.0 – 2026-12-26

- NOTAMs in a new layout: number with N/R and the NOTAM it replaces, time of issue, plain title from the Q code, badges for VFR/IFR, scope and purpose, then the text, validity with the time left, schedule and height limits. The colour of the bar shows when a NOTAM becomes valid: red during the flight, then by hours after ETD.
- NOTAMs: headings by subject, or sorted by newest or start time; search, stars and the number shown. The arrow opens the original text.
- NOTAM filter for traffic (VFR or IFR as the flight, or all), scope and time (active, 2, 4, 12, 24 hours after ETD, all).
- Hidden NOTAMs stay in their place, dimmed and with the first line only. Tap the number to hide, tap the dimmed NOTAM to show it again.

## 0.24.0 – 2026-12-26 · stable

- Logbook: automatic backup in your account. One copy for every day with changes, kept 60 days, then one per month for good, plus the version before entries are removed or two devices are merged. List, download and restore under Import/Export.
- Logbook: changes made on two devices are put together flight by flight. Before, the device that saved last overwrote the other one.
- Logbook: a reminder when the last backup saved to a device is older than 30 days.
- Restoring a backup file brings everything back. Before, it left out equal flights without off-block time, the signature, the cover picture and some expiry dates.
- CSV export: FSTD sessions keep their start time.
- Accounts: saving works again after a password change; signing out first sends unsent changes.

## 0.23.1 – 2026-12-23

- Removed the explanatory text and the button "Clear flight data" at the end of the briefing page.

## 0.23.0 – 2026-12-23

- Route to the alternate: under the route there is now a field for each destination alternate. On VFR the way around controlled and restricted airspace is found automatically; you can also type your own route (navaids, waypoints, coordinates).
- Fuel: the alternate distance is the length of that route and can no longer be typed, unless an aerodrome position is unknown.
- The route to the alternate is shown on the map, as a leg table and in the briefing.
- Fixed: the VFR route stopped with an error and fell back to the direct line as soon as an airspace had to be avoided. The trip distance and fuel were then those of the direct line.
- VFR route: the airspace of every country along the way is now loaded, not only of the countries of departure, destination and alternates.

## 0.22.3 – 2026-12-23

- Runway choice: a paved runway is always chosen first, grass only where there is none; then the most headwind. Until now grass could win when the crosswind on the paved runway was above your limit.
- A runway picked by hand no longer stays for good: when the wind turns, the automatic choice takes over again. The wind used for the choice is shown.

## 0.22.2 – 2026-12-23

- Alternate on IFR: the field is still there by default but optional. When it is empty the app shows a yellow hint to NCO.OP.140 and its exceptions instead of red.

## 0.22.1 – 2026-12-23

- Logbook: the automatic night time follows the great circle, so long flights and flights across the date line are right. The form says whether the value is automatic, yours, or cannot be worked out because an aerodrome position is unknown.

## 0.22.0 – 2026-12-23

- Logbook, new flight: the aircraft field searches anywhere in the registration, the type and the manufacturer. CHH suggests CS-CHH; a tap fills registration, type and class.

## 0.21.0 – 2026-12-23

- Further alternates: takeoff alternate, en-route alternate and a second destination alternate can be added with the + button under the airports. Each gets its METAR and TAF, its own time window and minima, NOTAMs, a mark on the map and a place in the briefing, the plan B and the flight plan draft (item 16, RALT/ and TALT/).
- Alternate: required for IFR (missing = red, NCO.OP.140). On VFR the field is gone; add it with the + button if you want one.
- Fuel: with two destination alternates the farther one sets the alternate fuel.

## 0.20.1 – 2026-12-23 · stable

- Sign-in: the server field is gone from the form; the app always signs in at its own server.

## 0.20.0 – 2026-12-23 · stable

- Selected versions can be published at https://tsc-aviation.de/briefing/. A version goes there when its heading in this file ends with "· stable", or by hand from GitHub Actions (also an older one). GitHub Pages keeps showing the newest state.
- Sign-in: the account server is filled in, new users no longer have to type it.

## 0.19.0 – 2026-12-23

- Passenger safety cards for D-ELPA and D-EKDM (PDF, front and back, English and German), as download at the passenger briefing item (NCO.OP.130). The card follows the selected aircraft. The places of fire extinguisher, first-aid kit, ELT and life jackets are lines to fill in.

## 0.18.0 – 2026-12-23

- NOTAMs: purely military ones (US DoD procedures, military sites, charts and frequencies) and the US domestic and FDC NOTAMs are no longer loaded. Obstacles, drone areas, parachute jumping and airspace restrictions stay, also where the FAA files them as military.
- Flights with a US aerodrome or FIR get a warning that US domestic NOTAMs and flight restrictions (TFR) are missing.

## 0.17.0 – 2026-12-23

- NOTAMs for the whole world instead of Europe only, including the US domestic and FDC NOTAMs. The FIRs along the route are found from the aerodromes on the way.
- The route corridor for NOTAMs and airspace follows the great circle, so long legs and legs across the date line are right.

## 0.16.2 – 2026-12-23

- NOTAMs: the source line and the briefing say that the FAA is not the official source outside the USA, as the FAA recommends. Flights with a UK aerodrome or FIR get a warning that the N series is missing.

## 0.16.1 – 2026-12-23

- NOTAMs: the full load now includes the military classes of the FAA. Without them NOTAMs that single queries had returned were missing in Germany, for example military procedures. NOTAMs the FAA sends twice are shown once.

## 0.16.0 – 2026-12-23

- NOTAMs: choose the period they are shown for: at flight time (as before), up to ETD + 6, 12, 24 or 48 hours, 7 days, or all. NOTAMs that start after the flight are marked "after the flight". NOTAMs outside the period are not shown at all, only their number. The choice also applies to the briefing and is kept with the flight.

## 0.15.0 – 2026-12-23

- NOTAMs: they come from the data proxy's own copy, as the FAA requires: one full load a day, then only the changes every 5 minutes. A flight no longer causes requests to the FAA and loads faster.
- NOTAMs: the line above the list says how old the FAA data are, and warns when the FAA has sent no update for more than 20 minutes. Only NOTAMs for Europe are kept.

## 0.14.0 – 2026-12-23

- NOTAMs: within departure, destination, alternate and en route they are sorted by subject (aerodrome, runways, navaids, ATC, airspace, warnings, procedures, obstacles, other), in the list, the briefing sheet and the text.
- NOTAMs: the "NOTAM source" card is gone. The source is named above the list, and the FIRs now include every country the route crosses or comes close to.
- Settings: the FAA client ID and secret are gone; the data proxy holds the access for every account. Values saved earlier are deleted.

## 0.13.0 – 2026-12-23

- NOTAMs: a VFR flight shows no NOTAMs that are for IFR traffic only, an IFR flight none that are for VFR traffic only. They stay readable under "Set aside". Closures of an aerodrome, runway or taxiway always stay in the list.
- NOTAMs: checklists of NOTAMs in force are set aside.

## 0.12.1 – 2026-12-23

- NOTAMs: aerodromes and FIRs are requested one after the other, because the FAA allows about one request per second. Loading takes about ten seconds for a flight.
- Accounts: more room for saving flights with many NOTAMs.

## 0.12.0 – 2026-12-23

- NOTAMs: prepared for the FAA's new NOTAM Management Service (NMS). Access starts with the FAA test system, whose NOTAMs are marked in red as test data, not for flight.
- NOTAMs: aerodromes and FIRs for which the source delivered no NOTAM are named in the NOTAM list and in the briefing.

## 0.11.2 – 2026-12-23

- Release notes are published for every version, also when several pull requests are merged in a row. No change in the app itself.

## 0.11.1 – 2026-12-23

- Aircraft: the D-EKDM text names the empty mass from the weighing report of 23.08.2024 instead of asking to enter it.

## 0.11.0 – 2026-12-23

- Fuel: the distance always comes from the route at the top of the page and can no longer be changed by hand. Only when the position of an aerodrome is unknown is it still entered.

## 0.10.0 – 2026-12-23

- Performance: elevation, runway heading, runway length and paved or grass come from the database and can no longer be changed by hand. Runway, dry or wet, and slope are still chosen by the pilot.
- Aerodromes without runway data in the database: the runway is still entered by hand, and no values of the aerodrome chosen before stay in the fields.

## 0.9.0 – 2026-12-23

First numbered version. It contains everything up to pull request #86.
Still missing for 1.0.0: access to a live NOTAM source.

- Briefing: weather, performance, fuel, aircraft, route, flight plan draft, saved briefings.
- Logbook: flights, totals, limits, qualifications, pilots, aircraft, airfields, import, export, print.
- Accounts with sync, settings, signature.
- New: the version is shown at the bottom of every page and links to the release notes.
