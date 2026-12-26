# To-do

What is still to be built into the web app. Finished items are removed here and described in [CHANGELOG.md](CHANGELOG.md).

## New functions

- [ ] **Rain prediction**: show where and when rain is expected along the route, for example as a forecast with a time slider on the route map. Today the map shows only the radar of the last 2 hours, and the route weather warns of rain from 2 mm/h.

- [ ] **NOTAMs for the United Kingdom**: the FAA does not receive the UK N series. Find another source for them (UK AIS / NATS). Until then the app warns on flights with a UK aerodrome or FIR.

## On the way to version 1.0.0 (NOTAMs from the live source)

- [ ] Compare the NOTAMs of a flight with the official DFS briefing.

## Checks

- [ ] Test the app on a real iPad and iPhone (Safari); so far the automatic tests run in Chrome only.

- [ ] **Safety cards** (D-ELPA and D-EKDM): enter the places of fire extinguisher, first-aid kit, ELT/PLB and life jackets; they are blank lines today. Text in `tools/safety-cards.js`, then rebuild the PDFs.

- [ ] **Safety cards**: compare door handles, belts and exits with the aircraft before passengers get the cards. D-EKDM: door handle (LOCK, CLOSE, OPEN) and belts come from the Cessna 172P handbook. D-ELPA: side handle and exit over the right wing come from the general PA-28 type.
