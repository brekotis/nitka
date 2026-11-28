"""Подсказки по треку: ночёвки в концах дней и перевалы/вершины по маршруту из каталога Вестры (тот же, что на nakarte.me).

Ничего не добавляет само — возвращает списки, человек выбирает.
"""
import gzip, json, math, os, re, time, urllib.parse, urllib.request
from datetime import date, timedelta
from . import mapkit
from .classify import OBJ_TYPES, dist

WESTRA_URL = 'https://nakarte.me/westraPasses/westra_passes.json'
GR = {'1a': '1А', '1b': '1Б', '2a': '2А', '2b': '2Б', '3a': '3А', '3b': '3Б', 'nograde': 'н/к'}
_cat = None

def _path(): return os.path.join(mapkit.CACHE, 'westra_passes.json')

def refresh(max_age_days=7):
    """Скачивает каталог, если его нет или он старше max_age_days. Сбой сети старый файл не портит."""
    path = _path()
    if os.path.exists(path) and time.time() - os.path.getmtime(path) < max_age_days * 86400: return False
    req = urllib.request.Request(WESTRA_URL, headers={'User-Agent': mapkit.UA})
    with urllib.request.urlopen(req, timeout=60) as r: data = r.read()
    if data[:2] == b'\x1f\x8b': data = gzip.decompress(data)          # nakarte отдаёт файл сжатым, о чём бы ни просили
    if len(json.loads(data)) < 1000: raise ValueError('каталог подозрительно короткий')
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path + '.tmp', 'wb') as f: f.write(data)
    os.replace(path + '.tmp', path)
    return True

def catalog():
    """Каталог перевалов с диска (сервер обновляет его в фоне раз в неделю); если файла ещё нет — качаем сейчас."""
    global _cat
    path = _path()
    if not os.path.exists(path):
        try: refresh()
        except Exception: raise RuntimeError('Каталог перевалов сейчас недоступен — попробуйте позже.')
    mt = os.path.getmtime(path)
    if _cat is None or _cat[0] != mt:
        with open(path, encoding='utf-8') as f: _cat = (mt, json.load(f))
    return _cat[1]

def info():
    path = _path()
    return dict(n=len(catalog()), updated=os.path.getmtime(path)) if os.path.exists(path) else None

def day_chains(proj):
    """{день: [(lat, lon), ...]} — нитка дня по порядку кусков; без разбивки по дням всё считается днём 1."""
    pcs = [p for p in sorted(proj.get('pieces', []), key=lambda p: p.get('order', 0)) if p.get('role') in ('main', 'radial') and len(p.get('pts', [])) > 1]
    any_day = any(p.get('day') for p in pcs); out = {}
    for p in pcs:
        d = p.get('day') if any_day else 1
        if not d: continue
        out.setdefault(int(d), []).extend((q[0], q[1]) for q in p['pts'])
    return dict(sorted(out.items()))

def _seg_dist(p, a, b, k):
    """Расстояние (м) от точки p до отрезка ab; k — cos широты."""
    ax, ay = (a[1] - p[1]) * k, a[0] - p[0]; bx, by = (b[1] - p[1]) * k, b[0] - p[0]
    dx, dy = bx - ax, by - ay; L2 = dx * dx + dy * dy
    t = 0.0 if L2 == 0 else max(0.0, min(1.0, -(ax * dx + ay * dy) / L2))
    return math.hypot(ax + dx * t, ay + dy * t) * 111195.0

OVERPASS = ('https://maps.mail.ru/osm/tools/overpass/api/interpreter', 'https://overpass-api.de/api/interpreter')

def osm_peaks(la0, la1, lo0, lo1):
    """Именованные вершины OpenStreetMap в прямоугольнике: [(lat, lon, name, ele)]. Кэш на 30 дней; нет связи — пусто."""
    key = f'{la0:.2f}_{la1:.2f}_{lo0:.2f}_{lo1:.2f}'
    path = os.path.join(mapkit.CACHE, 'osm_peaks', key + '.json')
    try:
        if time.time() - os.path.getmtime(path) < 30 * 86400:
            with open(path, encoding='utf-8') as f: return json.load(f)
    except OSError: pass
    q = f'[out:json][timeout:40];node["natural"~"^(peak|volcano)$"]["name"]({la0:.4f},{lo0:.4f},{la1:.4f},{lo1:.4f});out;'
    for url in OVERPASS:
        try:
            req = urllib.request.Request(url, data=urllib.parse.urlencode(dict(data=q)).encode(), headers={'User-Agent': mapkit.UA})
            with urllib.request.urlopen(req, timeout=50) as r: d = json.loads(r.read().decode('utf-8'))
        except Exception: continue
        out = []
        for e in d.get('elements', []):
            t = e.get('tags', {})
            try: ele = int(float(str(t.get('ele', '')).replace(',', '.').split()[0])) if t.get('ele') else None
            except (ValueError, IndexError): ele = None
            out.append((e['lat'], e['lon'], t.get('name:ru') or t.get('name'), ele))
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, 'w', encoding='utf-8') as f: json.dump(out, f, ensure_ascii=False)
        return out
    return []

CAMP_KIND = {'camp_site': 'стоянка', 'alpine_hut': 'приют', 'wilderness_hut': 'хижина', 'shelter': 'укрытие'}

def osm_camps(la0, la1, lo0, lo1):
    """Стоянки из OpenStreetMap — кемпинги, приюты, хижины, укрытия: [(lat, lon, name, kind)].
    Охват округляется до сетки 0,1° — соседние запросы берут тот же кэш (30 дней); нет связи — пусто."""
    f = lambda v, up: (math.ceil(v * 10) if up else math.floor(v * 10)) / 10
    la0, la1, lo0, lo1 = f(la0, 0), f(la1, 1), f(lo0, 0), f(lo1, 1)
    if (la1 - la0) * (lo1 - lo0) > 4: return []
    key = f'{la0:.1f}_{la1:.1f}_{lo0:.1f}_{lo1:.1f}'
    path = os.path.join(mapkit.CACHE, 'osm_camps', key + '.json')
    try:
        if time.time() - os.path.getmtime(path) < 30 * 86400:
            with open(path, encoding='utf-8') as fh: return json.load(fh)
    except OSError: pass
    bb = f'({la0:.4f},{lo0:.4f},{la1:.4f},{lo1:.4f})'
    q = (f'[out:json][timeout:40];(nwr["tourism"~"^(camp_site|alpine_hut|wilderness_hut)$"]{bb};nwr["amenity"="shelter"]{bb};);out center;')
    for url in OVERPASS:
        try:
            req = urllib.request.Request(url, data=urllib.parse.urlencode(dict(data=q)).encode(), headers={'User-Agent': mapkit.UA})
            with urllib.request.urlopen(req, timeout=50) as r: d = json.loads(r.read().decode('utf-8'))
        except Exception: continue
        out = []
        for e in d.get('elements', []):
            t = e.get('tags', {}); c = e if 'lat' in e else e.get('center') or {}
            if 'lat' not in c: continue
            kind = CAMP_KIND.get(t.get('tourism')) or ('укрытие' if t.get('amenity') == 'shelter' else 'стоянка')
            out.append((round(c['lat'], 6), round(c['lon'], 6), t.get('name:ru') or t.get('name') or '', kind))
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, 'w', encoding='utf-8') as fh: json.dump(out, fh, ensure_ascii=False)
        return out
    return []

def passes(proj, radius=400.0, sure=150.0):
    """Перевалы и вершины каталога у нитки: [{type, name, grade, h, lat, lon, day, dist, sure, note}] по ходу маршрута."""
    chains = day_chains(proj)
    if not chains: return []
    allp = [q for pts in chains.values() for q in pts]
    la0, la1 = min(q[0] for q in allp) - 0.006, max(q[0] for q in allp) + 0.006
    lo0, lo1 = min(q[1] for q in allp) - 0.009, max(q[1] for q in allp) + 0.009
    have = [(q['lat'], q['lon']) for q in proj.get('points', []) if q.get('type') in OBJ_TYPES]
    out = []
    for c in catalog():
        try: la, lo = float(c['latlon'][0]), float(c['latlon'][1])
        except Exception: continue
        if not (la0 <= la <= la1 and lo0 <= lo <= lo1): continue
        k = math.cos(math.radians(la)); best = None
        for d, pts in chains.items():
            for i in range(len(pts) - 1):
                a, b = pts[i], pts[i + 1]
                if min(abs(a[0] - la), abs(b[0] - la)) > 0.02 or min(abs(a[1] - lo), abs(b[1] - lo)) > 0.03: continue
                dd = _seg_dist((la, lo), a, b, k)
                if best is None or dd < best[0] - 1e-6: best = (dd, d, i)
        if not best or best[0] > radius: continue
        if any(dist(h, (la, lo)) < 300 for h in have): continue
        summit = bool(c.get('is_summit'))
        raw = str(c.get('name') or '').strip()
        name = (('в. ' if summit else 'пер. ') + raw) if raw else ('вершина' if summit else 'перевал')
        try: h = int(float(c.get('elevation'))) if c.get('elevation') else None
        except Exception: h = None
        note = '; '.join(x for x in [str(c.get('connects') or '').strip(), ('склоны: ' + str(c['slopes']).strip()) if c.get('slopes') else ''] if x)
        out.append(dict(type='peak' if summit else 'pass', name=name, grade=GR.get(str(c.get('grade_eng') or '').lower()), h=h, lat=round(la, 6), lon=round(lo, 6),
                        day=best[1], i=best[2], dist=int(round(best[0])), sure=best[0] <= sure, note=note[:240], alt=(c.get('altnames') or '')[:80]))
    # горы без категории — из OpenStreetMap: нитка проходит через вершину или рядом (Лявйок, Чивруайлатв…)
    norm = lambda n: re.sub(r'^(г\.|гора|в\.|вершина|пик)\s*', '', (n or '').lower()).replace('ё', 'е').strip()
    names = {norm(q.get('name')) for q in proj.get('points', []) if q.get('type') in OBJ_TYPES} | {norm(o['name']) for o in out}
    for la, lo, nm, ele in osm_peaks(la0, la1, lo0, lo1):
        if not nm or norm(nm) in names: continue
        k = math.cos(math.radians(la)); best = None
        for d, pts in chains.items():
            for i in range(len(pts) - 1):
                a, b = pts[i], pts[i + 1]
                if min(abs(a[0] - la), abs(b[0] - la)) > 0.02 or min(abs(a[1] - lo), abs(b[1] - lo)) > 0.03: continue
                dd = _seg_dist((la, lo), a, b, k)
                if best is None or dd < best[0] - 1e-6: best = (dd, d, i)
        if not best or best[0] > radius: continue
        if any(dist(h, (la, lo)) < 300 for h in have) or any(dist((o['lat'], o['lon']), (la, lo)) < 300 for o in out): continue
        names.add(norm(nm))
        out.append(dict(type='peak', name='г. ' + nm if not re.match(r'(г\.|гора|пик|вершина)\s', nm, re.I) else nm, grade=None, h=ele, lat=round(la, 6), lon=round(lo, 6),
                        day=best[1], i=best[2], dist=int(round(best[0])), sure=best[0] <= sure, note='вершина по карте OpenStreetMap', alt=''))
    out.sort(key=lambda o: (o['day'], o['i']))
    for o in out: o.pop('i')
    return out

def camps(proj):
    """Ночёвки в концах дней: [{lat, lon, date|None, after_day, nights, note}] — там, где ночёвка ещё не отмечена."""
    pcs = [p for p in sorted(proj.get('pieces', []), key=lambda p: p.get('order', 0)) if p.get('role') in ('main', 'radial') and p.get('day') and len(p.get('pts', [])) > 1]
    days = {}
    for p in pcs: days.setdefault(int(p['day']), dict(main=[], rad=[]))['rad' if p.get('role') == 'radial' else 'main'].append(p['pts'])
    ds = sorted(days)
    if len(ds) < 2: return []
    start = date.fromisoformat(proj['meta']['start_date']) if proj.get('meta', {}).get('start_date') else None
    def ends(d):
        D = days[d]
        if D['main']: return tuple(D['main'][0][0][:2]), tuple(D['main'][-1][-1][:2])
        return tuple(D['rad'][0][0][:2]), tuple(D['rad'][0][0][:2])       # только радиалка: вышли и вернулись
    have = [q for q in proj.get('points', []) if q.get('type') == 'camp']
    sites = [(q['lat'], q['lon']) for q in proj.get('points', []) if q.get('type') in ('camp', 'campsite')]      # уже отмеченные стоянки любого вида
    out = []
    for d, nxt in zip(ds, ds[1:]):
        _, e = ends(d); s2, _ = ends(nxt)
        gap = dist(e, s2)
        pt = e if gap > 300 else ((e[0] + s2[0]) / 2, (e[1] + s2[1]) / 2)
        dt = (start + timedelta(days=d - 1)).isoformat() if start else None
        if any(dist((q['lat'], q['lon']), pt) < 400 and (not dt or not q.get('date') or q['date'] == dt) for q in have): continue
        if dt and any(q.get('date') == dt for q in have): continue
        if any(dist(sp, pt) < 400 for sp in sites): continue
        note = f'конец дня {d}' + (f' и начало дня {nxt}' if gap <= 300 else f'; день {nxt} начинается в {gap / 1000:.1f} км отсюда — возможно, был переезд'.replace('.', ','))
        out.append(dict(lat=round(pt[0], 6), lon=round(pt[1], 6), date=dt, after_day=d, nights=nxt - d, note=note))
    return out


# ---------------------------------------------------------------- название варианта маршрута — по карте
_OSM_KIND = (('waterway', 'river', 'р. ', r'\bрека\b|^р\.'), ('waterway', 'stream', 'руч. ', r'руч|река|^р\.'), ('natural', 'water', 'оз. ', r'оз|lake|вдхр|водохр'),
             ('natural', 'glacier', 'лед. ', r'ледн|^лед\.|glacier'), ('natural', 'valley', 'дол. ', r'долин|ущел|^дол\.'), ('natural', 'saddle', 'пер. ', r'перевал|^пер\.'),
             ('mountain_pass', 'yes', 'пер. ', r'перевал|^пер\.'), ('natural', 'peak', 'г. ', r'^г\.|гора|пик|вершина'))
_PLACE_RANK = {'town': 0, 'village': 0, 'hamlet': 1, 'isolated_dwelling': 2, 'locality': 2}

def osm_names(anchors, radius=1500):
    """Подписи карты OpenStreetMap у опорных точек: реки, ручьи, озёра, ледники, урочища, посёлки, перевалы, вершины.
    [(название с сокращением рода, [(lat, lon) — геометрия], вес)]; вес меньше — название важнее. Кэш на 30 дней."""
    anchors = [(round(a[0], 3), round(a[1], 3)) for a in anchors]
    key = '_'.join(f'{a[0]:.3f},{a[1]:.3f}' for a in anchors) + f'_{radius}'
    path = os.path.join(mapkit.CACHE, 'osm_names', re.sub(r'[^0-9_,.-]', '', key)[:180] + '.json')
    try:
        if time.time() - os.path.getmtime(path) < 30 * 86400:
            with open(path, encoding='utf-8') as fh: return [(n, [tuple(q) for q in g], w) for n, g, w in json.load(fh)]
    except OSError: pass
    parts = []
    for la, lo in anchors:
        ar = f'(around:{radius},{la:.4f},{lo:.4f})'; far = f'(around:{radius + 1500},{la:.4f},{lo:.4f})'
        parts += [f'way["waterway"~"^(river|stream)$"]["name"]{ar};', f'nwr["natural"~"^(water|glacier|valley|saddle|peak)$"]["name"]{ar};',
                  f'node["mountain_pass"="yes"]["name"]{ar};', f'node["place"~"^(town|village|hamlet|isolated_dwelling|locality)$"]["name"]{far};']
    q = '[out:json][timeout:40];(' + ''.join(parts) + ');out tags geom;'
    for url in OVERPASS:
        try:
            req = urllib.request.Request(url, data=urllib.parse.urlencode(dict(data=q)).encode(), headers={'User-Agent': mapkit.UA})
            with urllib.request.urlopen(req, timeout=50) as r: d = json.loads(r.read().decode('utf-8'))
        except Exception: continue
        out = []
        for e in d.get('elements', []):
            t = e.get('tags', {}); nm = (t.get('name:ru') or t.get('name') or '').strip()
            if not nm or not re.search(r'[A-Za-zА-Яа-яЁё]', nm): nm = (t.get('name:en') or t.get('int_name') or '').strip()
            if not nm: continue
            geom = [(e['lat'], e['lon'])] if 'lat' in e else [(g['lat'], g['lon']) for g in e.get('geometry') or []] or \
                   [(g['lat'], g['lon']) for mb in e.get('members') or [] for g in mb.get('geometry') or []]
            if not geom: continue
            if t.get('place'):
                out.append((nm, geom[:1], 1 + _PLACE_RANK.get(t['place'], 2))); continue
            for i, (k, v, pre, has) in enumerate(_OSM_KIND):
                if t.get(k) == v:
                    out.append((nm if re.search(has, nm.lower()) else pre + nm, geom[::max(1, len(geom) // 400)], 2 if i < 4 else 3)); break
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, 'w', encoding='utf-8') as fh: json.dump(out, fh, ensure_ascii=False)
        return out
    return None

def variant_name(proj, vid):
    """Название варианта «откуда → через → куда», как у нитки дня: свои точки похода на линии варианта, перевалы и вершины
    каталога, а если названий меньше трёх — подписи карты у начала, середины и конца. dict(ok, title, msg)."""
    pcs = [p for p in sorted(proj.get('pieces', []), key=lambda p: p.get('order', 0)) if p.get('var') == vid and len(p.get('pts', [])) > 1]
    if not pcs: return dict(ok=False, msg='У варианта нет линии.')
    line = [(q[0], q[1]) for p in pcs for q in p['pts']]
    cum = [0.0]
    for a, b in zip(line, line[1:]): cum.append(cum[-1] + dist(a, b))
    L = cum[-1] or 1.0
    def along(pt, reach):
        """(расстояние до линии, положение вдоль неё) или None."""
        k = math.cos(math.radians(pt[0])); best = None
        for i in range(len(line) - 1):
            a, b = line[i], line[i + 1]
            if min(abs(a[0] - pt[0]), abs(b[0] - pt[0])) > 0.03 or min(abs(a[1] - pt[1]), abs(b[1] - pt[1])) > 0.05: continue
            dd = _seg_dist(pt, a, b, k)
            if best is None or dd < best[0]: best = (dd, cum[i] + min(dist(a, pt), cum[i + 1] - cum[i]))
        return best if best and best[0] <= reach else None
    cand = []                                   # (положение, название, вес)
    for q in proj.get('points', []):            # свои точки: перевалы и вершины, ориентиры, вода, посёлки
        nm = (q.get('name') or '').strip()
        if not nm or q.get('type') in ('skip', 'photo', 'campsite'): continue
        if q.get('type') == 'camp' and not nm: continue
        a = along((q['lat'], q['lon']), 250)
        if a: cand.append((a[1], nm + (f" ({q['grade']})" if q.get('grade') and q.get('type') in ('pass', 'peak') else ''), 0, (q['lat'], q['lon'])))
    la0, la1 = min(q[0] for q in line) - 0.004, max(q[0] for q in line) + 0.004; lo0, lo1 = min(q[1] for q in line) - 0.006, max(q[1] for q in line) + 0.006
    try: cat = catalog()
    except RuntimeError: cat = []
    for c in cat:
        try: la, lo = float(c['latlon'][0]), float(c['latlon'][1])
        except Exception: continue
        if not (la0 <= la <= la1 and lo0 <= lo <= lo1): continue
        a = along((la, lo), 250)
        if not a or any(dist(x[3], (la, lo)) < 300 for x in cand): continue
        raw = str(c.get('name') or '').strip()
        if not raw: continue
        g = GR.get(str(c.get('grade_eng') or '').lower())
        cand.append((a[1], ('в. ' if c.get('is_summit') else 'пер. ') + raw + (f' ({g})' if g and g != 'н/к' else ''), 1, (la, lo)))
    edge = max(400.0, 0.12 * L)
    def pick(lo_, hi_, anchor, osm):
        """Лучшее название на участке линии [lo_, hi_]; нет своего — подпись карты у опорной точки."""
        own = sorted((x for x in cand if lo_ <= x[0] <= hi_), key=lambda x: (x[2], abs(x[0] - (cum[0] if anchor is line[0] else L if anchor is line[-1] else L / 2))))
        if own: return own[0][1]
        best = None
        for nm, geom, w in osm or []:
            d_ = min(dist(anchor, g) for g in geom)
            # ближнее важнее дальнего; посёлок может быть и в трёх километрах, остальное — до полутора
            if d_ <= (3000 if len(geom) == 1 and w <= 2 else 1500):
                score = d_ + (0 if w <= 2 else 300)
                if best is None or score < best[0]: best = (score, nm)
        return best[1] if best else None
    mid_pt = line[min(range(len(line)), key=lambda i: abs(cum[i] - L / 2))]
    via = [x[1] for x in sorted((x for x in cand if edge < x[0] < L - edge), key=lambda x: x[0])]
    via = [n for i, n in enumerate(via) if n not in via[:i]][:3]
    start = pick(0, edge, line[0], None); end = pick(L - edge, L, line[-1], None)
    if not (start and end and via):             # своих названий не хватает — спрашиваем карту
        osm = osm_names([line[0], mid_pt, line[-1]])
        if osm is None and not (start or end or via): return dict(ok=False, msg='Карта OpenStreetMap сейчас не отвечает — попробуй позже или назови сам.')
        start = start or pick(0, edge, line[0], osm); end = end or pick(L - edge, L, line[-1], osm)
        if not via:
            m = pick(L, -1, mid_pt, osm)        # участок пустой: только подпись карты у середины
            via = [m] if m else []
    import difflib
    norm = lambda n: re.sub(r'[^a-zа-я0-9]', '', n.lower().replace('ё', 'е'))
    same = lambda a, b: difflib.SequenceMatcher(None, norm(a), norm(b)).ratio() > 0.8      # «Местиачала» и «Местиячала» — одна река
    names = []
    for n in [start, *via, end]:
        if n and not any(same(n, x) for x in names): names.append(n)
    if not names: return dict(ok=False, msg='Рядом с вариантом нет подписанных мест — назови его сам.')
    if len(names) == 1:
        if start and end: title = ('вдоль ' if re.match(r'(р\.|руч\.|река)', names[0]) else 'у ') + names[0]      # начало и конец — у одной реки
        elif via and names[0] == via[0]: title = 'через ' + names[0]
        else: return dict(ok=False, msg=f'На карте рядом подписано только «{names[0]}» — этого мало для названия, назови вариант сам.')
        return dict(ok=True, title=title[:80], msg='Название собрано по карте — поправь, если нужно.')
    return dict(ok=True, title=' → '.join(names)[:80], msg='Название собрано по карте — поправь, если нужно.')
