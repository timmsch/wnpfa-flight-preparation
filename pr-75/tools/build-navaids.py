#!/usr/bin/env python3
"""Build navaids.json from OurAirports navaids.csv (public domain).
Usage: python3 tools/build-navaids.py navaids.csv [waypoints.json] > navaids.json
waypoints.json (optional): IFR waypoints from github.com/euvl/aviation-waypoints (MIT licence,
Copyright (c) 2017 Yev Vlasenko); only entries of type WYP are added, as type FIX.
Rows: [ident, name, type, lat, lon, country, frequency (kHz; MHz for VOR/DME types as text)]"""
import csv, json, sys, datetime
rows = []
for r in csv.DictReader(open(sys.argv[1], encoding='utf-8')):
    try:
        lat, lon = round(float(r['latitude_deg']), 4), round(float(r['longitude_deg']), 4)
    except ValueError:
        continue
    ident = (r['ident'] or '').strip().upper()
    if not ident:
        continue
    f = r['frequency_khz'] or ''
    try:
        k = float(f)
        f = ('%.2f' % (k / 1000)).rstrip('0').rstrip('.') if k >= 10000 else ('%g' % k)
    except ValueError:
        f = ''
    rows.append([ident, (r['name'] or '').strip(), r['type'], lat, lon, r['iso_country'], f])
src = 'OurAirports navaids.csv (public domain)'
if len(sys.argv) > 2:
    have = {(r[0], round(r[3], 1), round(r[4], 1)) for r in rows}
    for w in json.load(open(sys.argv[2], encoding='utf-8')):
        if w.get('type') != 'WYP' or not w.get('coords') or len(w['coords']) < 2:
            continue
        n, lon, lat = str(w.get('name', '')).strip().upper(), float(w['coords'][0]), float(w['coords'][1])
        if n and (n, round(lat, 1), round(lon, 1)) not in have:
            rows.append([n, '', 'FIX', round(lat, 4), round(lon, 4), '', ''])
    src += '; IFR waypoints: euvl/aviation-waypoints, MIT licence, Copyright (c) 2017 Yev Vlasenko (2017 data)'
rows.sort(key=lambda x: (x[0], x[5]))
json.dump({'source': src, 'built': datetime.date.today().isoformat(), 'rows': rows},
          sys.stdout, separators=(',', ':'), ensure_ascii=False)
