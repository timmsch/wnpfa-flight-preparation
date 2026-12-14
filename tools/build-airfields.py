#!/usr/bin/env python3
"""Build airfields.json (logbook airfield database) from OurAirports (public domain).

Usage: python3 tools/build-airfields.py airports.csv > airfields.json
airports.csv: https://raw.githubusercontent.com/davidmegginson/ourairports-data/main/airports.csv

Keeps every active aerodrome (small, medium and large airports, seaplane bases),
worldwide; heliports, balloon ports and closed aerodromes are left out.
Row: [code, name, lat, lon, elevFt, country, type, municipality]
iata: IATA code → ICAO code, for aerodromes that have both (the logbook import turns "ZRH" into "LSZH").
code = ICAO code, else GPS code, else the OurAirports ident (e.g. DE-0005);
type = l(arge), m(edium), s(mall) or w(ater).
"""
import csv, datetime, json, sys

# IATA codes that OurAirports does not list for these aerodromes (checked against a real PILOTLOG export)
IATA_EXTRA = {'QEF': 'EDFE', 'ZNV': 'EDRK', 'ZQC': 'EDRY', 'QMZ': 'EDFZ', 'QXH': 'EDAZ', 'SAY': 'LIQS', 'QPA': 'LIPU'}
TYPES = {'large_airport': 'l', 'medium_airport': 'm', 'small_airport': 's', 'seaplane_base': 'w'}
rows = []
iata = {}
with open(sys.argv[1], encoding='utf-8') as f:
    for a in csv.DictReader(f):
        t = TYPES.get(a['type'])
        if not t:
            continue
        code = (a['icao_code'] or a['gps_code'] or a['ident']).strip().upper()
        try:
            lat, lon = round(float(a['latitude_deg']), 4), round(float(a['longitude_deg']), 4)
        except ValueError:
            continue
        elev = int(float(a['elevation_ft'])) if a['elevation_ft'] else None
        ia, ic = a['iata_code'].strip().upper(), a['icao_code'].strip().upper()
        if len(ia) == 3 and len(ic) == 4 and code == ic and ia not in iata:
            iata[ia] = ic
        rows.append([code, a['name'].strip(), lat, lon, elev, a['iso_country'], t, a['municipality'].strip()])
rows.sort(key=lambda r: r[0])
codes = {r[0] for r in rows}
for ia, ic in IATA_EXTRA.items():
    if ic in codes:
        iata.setdefault(ia, ic)
out = {'source': 'OurAirports (public domain), https://ourairports.com/data/',
       'built': datetime.date.today().isoformat(),
       'cols': ['code', 'name', 'lat', 'lon', 'elevFt', 'country', 'type', 'municipality'],
       'iata': dict(sorted(iata.items())),
       'rows': rows}
sys.stdout.write('{' + ',\n'.join(json.dumps(k) + ':' + (
    '[\n' + ',\n'.join(json.dumps(r, ensure_ascii=False, separators=(',', ':')) for r in v) + '\n]'
    if k == 'rows' else json.dumps(v, ensure_ascii=False)) for k, v in out.items()) + '}\n')
