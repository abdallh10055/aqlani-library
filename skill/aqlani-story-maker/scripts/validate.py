#!/usr/bin/env python3
"""python3 validate.py stories/<id>/story.json  — يفحص الملف قبل رفعه"""
import json, re, sys
TASH = re.compile('[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED\u0640]')
def key(w): return re.sub(r"^['’-]+|['’-]+$", '', re.sub(r"[^\w'’-]", '', TASH.sub('', w))).lower()
def rngs(x):
    if x is None: return []
    if isinstance(x, int): return [[x, x]]
    return [x] if x and isinstance(x[0], int) else x
def main(p):
    s = json.load(open(p, encoding='utf-8')); err, warn = [], []
    for f in ('title', 'chapters'):
        if f not in s: err.append(f'حقل ناقص: {f}')
    d = {re.sub('^ال', '', key(k)) for k in s.get('dictionary', {})} | {key(k) for k in s.get('dictionary', {})}
    miss = set(); n_units = 0
    for ci, c in enumerate(s.get('chapters', [])):
        if not c.get('units'): err.append(f'الفصل {ci+1} بدون units'); continue
        for ui, u in enumerate(c['units']):
            n_units += 1; at = f'فصل {ci+1} / وحدة {ui+1}'
            if not (u.get('t') or u.get('v')): err.append(f'{at}: لا يوجد t ولا v'); continue
            T = ' '.join(u['v'] if u.get('v') else [u['t']]).split(); N = len(T)
            for fld, k in (('irab', 'i'), ('balagha', 'r')):
                for x in u.get(fld, []):
                    for a, b in rngs(x.get(k)):
                        if not (0 <= a <= b < N): err.append(f'{at}: مدى {fld} خارج الحدود [{a},{b}] (عدد الكلمات {N})')
            for k in (u.get('words') or {}):
                if not k.isdigit() or int(k) >= N: err.append(f'{at}: words["{k}"] غير صالح')
            for w in T:
                k = key(w)
                if k and not any(x in d for x in (k, re.sub('^ال', '', k), re.sub('^[وفبلك]', '', k), re.sub('^[وفبلك]?ال', '', k), re.sub('^[وف]?لل', '', k))): miss.add(k)
    print(f'وحدات: {n_units} | فصول: {len(s.get("chapters", []))} | كلمات بلا قاموس: {len(miss)}')
    if miss: print('  أمثلة:', ' '.join(sorted(miss)[:25]))
    for e in err: print('✗', e)
    print('✓ الملف سليم' if not err else f'✗ {len(err)} خطأ')
    sys.exit(1 if err else 0)
main(sys.argv[1])
