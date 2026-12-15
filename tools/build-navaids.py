#!/usr/bin/env python3
"""Build navaids.json from OurAirports navaids.csv (public domain).
Usage: python3 tools/build-navaids.py navaids.csv > navaids.json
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
rows.sort(key=lambda x: (x[0], x[5]))
json.dump({'source': 'OurAirports navaids.csv (public domain)', 'built': datetime.date.today().isoformat(), 'rows': rows},
          sys.stdout, separators=(',', ':'), ensure_ascii=False)
