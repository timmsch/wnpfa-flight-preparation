# To-do

What is still to be built into the web app. Finished items are removed here and described in [CHANGELOG.md](CHANGELOG.md).

## New functions

- [ ] **Rain prediction**: show where and when rain is expected along the route, for example as a forecast with a time slider on the route map. Today the map shows only the radar of the last 2 hours, and the route weather warns of rain from 2 mm/h.

## On the way to version 1.0.0 (NOTAMs from the live source)

- [ ] Test the daily full load of the NOTAM store with the FAA test system: size, format, computing time.
- [ ] Switch the data proxy to the FAA production system: enter the production credentials, set `FAA_ENV` to `production`.
- [ ] Compare the NOTAMs of a flight with the official DFS briefing.

## Checks

- [ ] Test the app on a real iPad and iPhone (Safari); so far the automatic tests run in Chrome only.
