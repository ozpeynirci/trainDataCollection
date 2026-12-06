"""data_src/tcdd_raw.json -> trains.json (site ve veri çekici ortak kullanır)."""
import json
raw = json.load(open("data_src/tcdd_raw.json"))
lines = json.load(open("build/lines.json"))
META = [  # slug, trenNo, ad, hat, yön(+1 ileri / -1 geri)
  ("konya-mavi-izmir-konya", "32007", "Konya Mavi Treni", "konya-mavi", 1),
  ("konya-mavi-konya-izmir", "72008", "Konya Mavi Treni", "konya-mavi", -1),
  ("izmir-mavi-izmir-ankara", "32005", "İzmir Mavi Treni", "izmir-mavi", 1),
  ("izmir-mavi-ankara-izmir", "22006", "İzmir Mavi Treni", "izmir-mavi", -1),
  ("dogu-ankara-kars", "22010", "Doğu Ekspresi", "dogu", 1),
  ("dogu-kars-ankara", "92009", "Doğu Ekspresi", "dogu", -1),
  ("ankara-eks-ankara-istanbul", "22001", "Ankara Ekspresi", "ankara-eks", 1),
  ("ankara-eks-istanbul-ankara", "12002", "Ankara Ekspresi", "ankara-eks", -1),
  ("ege-izmir-eskisehir", "32011", "Ege Ekspresi", "ege", 1),
  ("ege-eskisehir-izmir", "72018", "Ege Ekspresi", "ege", -1),
  ("pamukkale-eskisehir-denizli", "72014", "Pamukkale Ekspresi", "pamukkale", 1),
  ("pamukkale-denizli-eskisehir", "72013", "Pamukkale Ekspresi", "pamukkale", -1),
  ("goller-izmir-isparta", "32015", "Göller Ekspresi", "goller", 1),
  ("goller-isparta-izmir", "72016", "Göller Ekspresi", "goller", -1),
  ("guller-izmir-isparta", "32013", "Güller Ekspresi", "guller", 1),
  ("guller-isparta-izmir", "72012", "Güller Ekspresi", "guller", -1),
  ("4-eylul-malatya-ankara", "52019", "4 Eylül Mavi Treni", "4-eylul", 1),
  ("guney-kurtalan-ankara", "52013", "Güney Ekspresi", "guney", 1),
  ("van-golu-ankara-tatvan", "22012", "Van Gölü Ekspresi", "van-golu", 1),
  ("karaman-yht-istanbul-karaman", "81340", "İstanbul–Karaman YHT", "karaman-yht", 1),
  ("karaman-yht-karaman-istanbul", "81341", "İstanbul–Karaman YHT", "karaman-yht", -1),
  # Ankara – Karaman YHT (TCDD e-bilet sefer detayı, 7 Aralık 2026): her yönde günde iki sefer
  ("ankara-karaman-yht-sabah", "81271", "Ankara–Karaman YHT", "ankara-karaman-yht", 1),
  ("ankara-karaman-yht-ogleden-sonra", "81273", "Ankara–Karaman YHT", "ankara-karaman-yht", 1),
  ("karaman-ankara-yht-sabah", "81270", "Ankara–Karaman YHT", "ankara-karaman-yht", -1),
  ("karaman-ankara-yht-aksam", "81272", "Ankara–Karaman YHT", "ankara-karaman-yht", -1),
]
# Hat sonu dönüşleri: Denizli ve Burdur'a giren tren aynı yoldan geri döner, Gonçalı ve Gümüşgün'den iki kez geçer.
# TCDD sefer detayı durağı bir kez yazar, istasyon listesi ise bazen öbür geçişin saatini gösterir (6 Aralık kayıtları).
ALT = {("32013", "GONCALI"): "15:25", ("32013", "GÜMÜŞGÜN"): "19:04", ("32015", "GONCALI"): "04:28",
       ("72012", "GÜMÜŞGÜN"): "11:13", ("72016", "GONCALI"): "01:34"}
# kalkış günleri (0=Pazar … 6=Cumartesi); yazılmayanlar her gün
WEEKDAYS = {"52019": [5, 0], "52013": [1, 3, 5, 6, 0], "22012": [2, 0]}
def title(n):
    import re
    n = re.sub(r"^İSTANBUL\((.+)\)$", r"İSTANBUL (\1)", n).replace("İZMİT YHT", "İZMİT")
    n = re.sub(r" YHT \(KONYA\)$", " (KONYA)", n); n = re.sub(r" YHT$", "", n)
    s = n.lower().replace("i̇", "i")
    s = n.translate(str.maketrans("İIÇŞĞÜÖ", "iıçşğüö")).lower()
    out, up = [], True
    for ch in s:
        if up and ch.isalpha():
            out.append(ch.translate(str.maketrans("iıçşğüö", "İIÇŞĞÜÖ")).upper()); up = False
        else:
            out.append(ch)
        if ch in " (.-/": up = True
    return "".join(out)
trains = []
for slug, no, name, line, d in META:
    stops = []
    for row in raw[no]:
        n, a, dep = row.split(",")
        if n.startswith("KM."): continue
        st = {"tcdd": n, "name": title(n), "a": a or None, "d": dep or None}
        if (no, n) in ALT: st["alt"] = ALT[(no, n)]   # aynı durağa öbür geçiş saati
        stops.append(st)
    trains.append({"slug": slug, "no": no, "name": name, "line": line, "dir": d, "wd": WEEKDAYS.get(no),
                   "type": "yht" if "YHT" in name else "anahat",   # TCDD'nin ayrımı: YHT / Anahat
                   "from": stops[0]["name"], "to": stops[-1]["name"], "stops": stops})
json.dump(trains, open("trains.json", "w"), ensure_ascii=False, indent=1)
for t in trains: print(t["no"], t["name"], t["from"], "→", t["to"], len(t["stops"]), t["stops"][0]["d"], t["stops"][-1]["a"])
print([s["name"] for s in trains[4]["stops"]][:12])
