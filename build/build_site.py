"""build/template.html + basemap + hatlar + trenler -> index.html"""
import json
COLORS = {"konya-mavi": "#2563eb", "izmir-mavi": "#9333ea", "dogu": "#d97706", "ankara-eks": "#dc2626",
          "ege": "#0891b2", "pamukkale": "#16a34a", "goller": "#db2777", "guller": "#65a30d",
          "4-eylul": "#4f46e5", "guney": "#a16207", "van-golu": "#0f766e", "karaman-yht": "#c026d3", "ankara-karaman-yht": "#6fbf8e"}
t = open("build/template.html").read().replace("__LINECOLORS__", json.dumps(COLORS))
bm = open("build/basemap.json").read()
lines = json.load(open("build/lines.json"))
lines = {k: {"route": v["route"], "stations": v["stations"]} for k, v in lines.items()}
trains = json.load(open("trains.json"))
for x in trains: x.pop("dir_note", None)
out = t.replace("__BASEMAP__", bm).replace("__LINES__", json.dumps(lines, ensure_ascii=False, separators=(",", ":"))) \
       .replace("__TRAINS__", json.dumps(trains, ensure_ascii=False, separators=(",", ":")))
open("site/index.html", "w").write(out)
print("index.html", len(out) // 1024, "KB")

def mins(t): h, m = map(int, t.split(":")); return h * 60 + m
cat = []
for x in trains:
    dep = mins(x["stops"][0]["d"]); prev = dep; dur = 0; off = [0]
    for s in x["stops"][1:]:
        v = mins(s["a"] or s["d"])
        while v < prev: v += 1440
        prev = v; dur = v - dep; off.append(dur)
    cat.append({"slug": x["slug"], "no": x["no"], "name": x["name"], "line": x["line"], "lineName": x["name"],
                "color": COLORS.get(x["line"], "#64748b"), "from": x["from"], "to": x["to"], "depS": x["stops"][0]["d"], "dep": dep, "dur": dur, "wd": x.get("wd"), "st": [st["name"] for st in x["stops"]], "off": off})
adm = open("build/admin_template.html").read().replace("__CATALOG__", json.dumps(cat, ensure_ascii=False))
open("site/admin.html", "w").write(adm)
print("admin.html", len(adm) // 1024, "KB")

# sunucu tarafı (canlı gösterim oranı örneklemesi) için küçük katalog: tren no, kalkış dakikası, süre, haftalık günler
with open("lib/catalog.js", "w") as f:
    f.write("// build/build_site.py üretir; elle düzenlemeyin\nexport const CATALOG = " + json.dumps([{"no": c["no"], "dep": c["dep"], "dur": c["dur"], "wd": c["wd"]} for c in cat], separators=(",", ":")) + ";\n")
print("lib/catalog.js")
