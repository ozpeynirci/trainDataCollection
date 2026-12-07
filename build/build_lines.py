"""Hatlar için OpenStreetMap raylarına oturtulmuş güzergah ve istasyon konumları üretir.

Girdi : data_src/tcdd_raw.json            (TCDD sefer detayları: istasyon sırası ve süreler)
        data_src/osm/rails.json           (OSM railway=rail yolları, hat koridorları boyunca)
        data_src/osm/station_match.json   (bizim istasyon -> OSM istasyon koordinatı; build/match_osm_stations.py)
Çıktı : build/lines.json  -> { lineId: { order:[...], route:[[x,y]...], stations:{NAME:{xy:[x,y], s:float}} } }
Koordinatlar build_basemap.py ile aynı projeksiyondadır (W=2400, lon 25.4–45.2, lat 35.6–42.4).

Her istasyonun tek bir koordinatı vardır (OSM); bütün hatlar aynı noktayı kullanır.
Ardışık istasyonlar arası OSM ray grafiğinde en kısa yol çizilir. YHT hatları hızlı hatları,
anahat trenleri konvansiyonel hatları tercih eder. OSM'de bulunamayan birkaç istasyon,
komşuları arasında tarifedeki süre oranıyla yerleştirilir.
Veri: © OpenStreetMap katkıcıları, ODbL.
"""
import json, math
from shapely.geometry import LineString, Point
import networkx as nx
from scipy.spatial import cKDTree

LON0, LON1, LAT0, LAT1 = 25.4, 45.2, 35.6, 42.4
KX = math.cos(math.radians(38.4)); W = 2400; SC = W / ((LON1 - LON0) * KX)
def P(lon, lat): return ((lon - LON0) * KX * SC, (LAT1 - lat) * SC)
def km(a, b): return math.hypot((a[0] - b[0]) * KX, a[1] - b[1]) * 111.0   # (lon, lat)

LINES = {  # hat -> (ileri yön treni, geri yön treni)
  "konya-mavi": ("32007", "72008"),
  "izmir-mavi": ("32005", "22006"),
  "dogu": ("22010", "92009"),
  "ankara-eks": ("22001", "12002"),
  "ege": ("32011", "72018"),
  "pamukkale": ("72014", "72013"),
  "goller": ("32015", "72016"),
  "guller": ("32013", "72012"),
  "4-eylul": ("52019", None),
  "guney": ("52013", None),
  "van-golu": ("22012", None),
  "karaman-yht": ("81340", "81341"),
  "ankara-karaman-yht": ("81271", "81270"),
}
SNAP_KM = 1.5          # istasyon en fazla bu kadar uzaktaki raya oturtulur
SIDE = {"siding", "yard", "spur", "crossover"}

def is_km(n): return n.startswith("KM.")
raw = json.load(open("data_src/tcdd_raw.json"))
ST = json.load(open("data_src/osm/station_match.json"))
RAILS = json.load(open("data_src/osm/rails.json"))

def parse(no):
    out = []
    for row in raw[no]:
        n, a, d = row.split(",")
        if is_km(n): continue
        out.append((n, a or None, d or None))
    return out

# --- OSM ray grafiği (düğüm: (lon, lat)); kenar ağırlığı km x tür çarpanı, YHT/anahat için ayrı ---
G = nx.Graph()
for wid, w in RAILS.items():
    t = w["t"]; side = t.get("service") in SIDE or t.get("usage") == "industrial"
    hs = t.get("highspeed") == "yes"
    cs = [(p[1], p[0]) for p in w["g"]]
    for a, b in zip(cs, cs[1:]):
        if a == b: continue
        d = km(a, b)
        G.add_edge(a, b, d=d,
                   w_yht=d * (4.0 if side else 1.0 if hs else 1.4),
                   w_ana=d * (4.0 if side else 3.0 if hs else 1.0))
# OSM'de birbirine değmeyen uçları (koridor sınırı, eksik bağlantı) 150 m içinde birleştir
nodes = list(G.nodes); arr = [(n[0] * KX, n[1]) for n in nodes]; tree = cKDTree(arr)
for i, n in enumerate(nodes):
    if G.degree(n) != 1: continue
    for j in tree.query_ball_point(arr[i], 0.15 / 111.0):
        m = nodes[j]
        if m != n and not G.has_edge(n, m):
            d = km(n, m); G.add_edge(n, m, d=d, w_yht=d * 4, w_ana=d * 4)
# hâlâ kopuk kalan uçlar: başka bir bileşene en fazla 2 km'lik düz köprü (OSM'de eksik köprü/tünel parçaları)
comp = {}
for ci, c in enumerate(nx.connected_components(G)):
    for n in c: comp[n] = ci
nodes = list(G.nodes); arr = [(n[0] * KX, n[1]) for n in nodes]; tree = cKDTree(arr)
for i, n in enumerate(nodes):
    if G.degree(n) != 1: continue
    best = None
    for j in tree.query_ball_point(arr[i], 2.0 / 111.0):
        m = nodes[j]
        if comp[m] != comp[n] and (best is None or km(n, m) < km(n, best)): best = m
    if best:
        d = km(n, best); G.add_edge(n, best, d=d, w_yht=d * 2, w_ana=d * 2)
# istasyonlar yalnızca ana yol düğümlerine oturtulur (makas/depo hattına değil);
# anahat trenleri hızlı hatta, YHT'ler de mümkünse hızlı hatta (yoksa konvansiyonel istasyon yoluna)
def kind(n):
    hs = side = norm = False
    for m in G[n]:
        e = G.edges[n, m]
        if e["w_ana"] >= e["d"] * 4.0: side = True
        elif e["w_ana"] >= e["d"] * 3.0: hs = True
        else: norm = True
    return hs, norm
KIND = {n: kind(n) for n in G.nodes}
def mk(sel):
    ns = [n for n in G.nodes if sel(*KIND[n])]
    return ns, cKDTree([(n[0] * KX, n[1]) for n in ns])
TREES = {"ana": mk(lambda hs, norm: norm), "yht": mk(lambda hs, norm: hs), "any": mk(lambda hs, norm: hs or norm)}

def snap(lon, lat, mode="any"):
    for m in (["yht", "any"] if mode == "yht" else [mode]):
        ns, tr = TREES[m]; d, i = tr.query((lon * KX, lat))
        if d * 111 <= SNAP_KM: return ns[i]
    return None

def tmin(s):
    h, m = map(int, s.split(":")); return h * 60 + m

def build_line(lid, fwd_no, back_no):
    yht = lid.endswith("-yht"); wk = "w_yht" if yht else "w_ana"
    fwd = parse(fwd_no); back = parse(back_no) if back_no else list(reversed(fwd))
    order = [n for n, _, _ in fwd]
    bnames = [n for n, _, _ in back][::-1]          # geri yöndeki ekstra istasyonları sıraya yerleştir
    for i, n in enumerate(bnames):
        if n not in order:
            prev = next((bnames[j] for j in range(i - 1, -1, -1) if bnames[j] in order), None)
            order.insert(order.index(prev) + 1 if prev else 0, n)
    def times(seq):
        res, prev, base = {}, None, None
        for n, a, d in seq:
            v = tmin(d or a)
            if base is None: base = v; prev = v
            while v < prev: v += 1440
            prev = v; res[n] = v - base
        return res
    tf = times(fwd); tb = times(back)
    T = {n: tf[n] for n in order if n in tf}
    for i, n in enumerate(order):                   # ileri yönde olmayanlar: geri yön süre oranı
        if n in T: continue
        p = next(order[j] for j in range(i - 1, -1, -1) if order[j] in T)
        q = next(order[j] for j in range(i + 1, len(order)) if order[j] in T)
        f = (tb[p] - tb[n]) / (tb[p] - tb[q]) if n in tb and p in tb and q in tb and tb[p] != tb[q] else 0.5
        T[n] = T[p] + (T[q] - T[p]) * f
    # OSM koordinatı olan ve raya oturan istasyonlar güzergahın dayanak noktalarıdır
    pts = {}
    for n in order:
        s = ST.get(n)
        if s and s.get("lat") is not None:
            node = snap(s["lon"], s["lat"], "yht" if yht else "ana")
            if node: pts[n] = ((s["lon"], s["lat"]), node)
    anchors = [n for n in order if n in pts]
    report = [f"{len(anchors)}/{len(order)} istasyon OSM'den"]
    route = []
    for a, b in zip(anchors, anchors[1:]):
        na, nb = pts[a][1], pts[b][1]
        try:
            path = nx.shortest_path(G, na, nb, weight=wk)
            pl = sum(G.edges[p, q]["d"] for p, q in zip(path, path[1:]))
            ok = pl < 2.0 * km(na, nb) + 10
        except nx.NetworkXNoPath:
            ok = False
        if not ok: report.append(f"DÜZ {a}->{b}"); path = [na, nb]
        if route and route[-1] == path[0]: path = path[1:]
        route += path
    RL = LineString(route)
    pos = {n: RL.project(Point(*pts[n][0])) for n in anchors}
    for i in range(1, len(anchors)):               # sıra korunsun
        pos[anchors[i]] = max(pos[anchors[i]], pos[anchors[i - 1]])
    miss = []
    for i, n in enumerate(order):                  # OSM'de olmayanlar: süre oranıyla
        if n in pos: continue
        miss.append(n)
        p = next((order[j] for j in range(i - 1, -1, -1) if order[j] in pos), None)
        q = next((order[j] for j in range(i + 1, len(order)) if order[j] in pos), None)
        if p is None: pos[n] = 0.0; continue
        if q is None: pos[n] = RL.length; continue
        f = (T[n] - T[p]) / (T[q] - T[p]) if T[q] != T[p] else 0.5
        pos[n] = pos[p] + (pos[q] - pos[p]) * f
    if miss: report.append("süre oranıyla: " + ", ".join(miss))
    RLs = RL.simplify(0.0015)   # ~150 m: ekranda fark edilmez, çizim yükü yarıya iner
    route_px = [[round(x, 1), round(y, 1)] for x, y in (P(*c) for c in RLs.coords)]
    PL = LineString(route_px)
    stations = {}
    for n in order:
        pt = RL.interpolate(pos[n]); x, y = P(pt.x, pt.y)
        stations[n] = {"xy": [round(x, 1), round(y, 1)], "s": round(PL.project(Point(x, y)), 2)}
    return {"order": order, "route": route_px, "stations": stations}, report

out = {}
for lid, (f, b) in LINES.items():
    out[lid], rep = build_line(lid, f, b)
    print(lid, len(out[lid]["order"]), "istasyon,", len(out[lid]["route"]), "nokta |", " | ".join(rep))
json.dump(out, open("build/lines.json", "w"), ensure_ascii=False)
