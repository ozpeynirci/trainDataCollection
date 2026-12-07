"""Arka plan demiryolu katmanı: Türkiye'deki OSM ana hatları (railway=rail, service yok) -> build/basemap.json "osmRail".
Girdi: data_src/osm/rails_all.json (+ data_src/osm/rails.json koridorları)  { wayId: {u: usage, h: 1=hızlı hat, g: [[lat, lon], ...]} }
Yollar birleştirilir ve sadeleştirilir; paralel çift hatlar haritada tek çizgi gibi görünür.
Veri: © OpenStreetMap katkıcıları, ODbL.
"""
import json, math
from shapely.geometry import LineString
from shapely.ops import linemerge, unary_union

LON0, LON1, LAT0, LAT1 = 25.4, 45.2, 35.6, 42.4
KX = math.cos(math.radians(38.4)); W = 2400; SC = W / ((LON1 - LON0) * KX)
def P(lon, lat): return ((lon - LON0) * KX * SC, (LAT1 - lat) * SC)

ways = json.load(open("data_src/osm/rails_all.json"))
# takip edilen hatların koridor verisi de eklenir (ülke geneli çekimde eksik kalan bölgeler için)
SIDE = {"siding", "yard", "spur", "crossover"}
for k, w in json.load(open("data_src/osm/rails.json")).items():
    if k not in ways and w["t"].get("service") not in SIDE and w["t"].get("usage") != "industrial":
        ways[k] = {"g": w["g"]}
lines = [LineString([(lo, la) for la, lo in w["g"]]) for w in ways.values() if len(w["g"]) >= 2]
merged = linemerge(unary_union(lines))
geoms = list(merged.geoms) if hasattr(merged, "geoms") else [merged]
parts = []
for g in geoms:
    if g.length < 0.01: continue          # ~1 km'den kısa parçalar (istasyon içi yollar, makaslar) çizilmez
    s = g.simplify(0.003)
    pts, last = [], None
    for x, y in (P(*c) for c in s.coords):
        t = f"{x:.0f} {y:.0f}"
        if t != last: pts.append(t); last = t
    if len(pts) >= 2: parts.append("M" + "L".join(pts))
d = "".join(parts)
bm = json.load(open("build/basemap.json"))
bm["osmRail"] = d
bm.pop("rail", None)   # eski Natural Earth katmanı artık kullanılmıyor
json.dump(bm, open("build/basemap.json", "w"), ensure_ascii=False, separators=(",", ":"))
print(len(ways), "yol ->", len(parts), "parça,", len(d) // 1024, "KB")
