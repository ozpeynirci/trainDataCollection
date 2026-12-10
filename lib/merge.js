// Sefer durumunu öncekiyle birleştirir: istasyon geçmişi (planlanan / son beklenen / gerçekleşen) ve gecikme.
const KEEP = ["trainNo", "slug", "service", "updatedAt", "lastPassedIdx", "nextIdx", "lastPassed", "next",
  "nextExpected", "arrived", "ended", "queries"];
const toMin = t => { const [h, m] = String(t).split(":").map(Number); return h * 60 + m; };
const fmt = m => { m = ((Math.round(m) % 1440) + 1440) % 1440; return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`; };
export const diff = (a, b) => { let d = toMin(a) - toMin(b); if (d < -720) d += 1440; if (d > 720) d -= 1440; return d; };   // a - b (dk)
const okTime = t => typeof t === "string" && /^\d{2}:\d{2}$/.test(t);
const EARLY = -15;   // uzun yol treni istasyondan bundan daha erken kalkmaz: daha erken görünen değer şüphelidir

export function merge(prev, s) {
  const out = Object.fromEntries(KEEP.filter(k => k in s).map(k => [k, s[k]]));
  const hist = { ...(prev && prev.hist || {}) };
  const nowTr = fmt(new Date(Date.parse(s.updatedAt) + 180 * 60000).getUTCHours() * 60 + new Date(Date.parse(s.updatedAt) + 180 * 60000).getUTCMinutes());
  const prevDelay = prev && Number.isFinite(prev.delayMin) ? prev.delayMin : 0;
  const approxDelay = Math.max(0, Number.isFinite(s.delayMin) ? s.delayMin : prevDelay);
  for (const o of Array.isArray(s.obs) ? s.obs : []) {
    if (!Number.isInteger(o.idx) || !okTime(o.sched)) continue;
    const h = { ...(hist[o.idx] || {}), s: o.sched };
    if (o.kind === "expected" && okTime(o.time)) {
      h.e = o.time;
      // yaklaşık "geçti" kaydı varken ileri saatli yeni tahmin: tren aslında oraya varmamış, kayıt geri alınır
      // (8 Aralık, Doğu Ekspresi: Horasan–Topdağı "geçti" sayılmıştı, Topdağı'nda 20:00 bekleniyordu)
      if (h.a && h.x && diff(o.time, nowTr) > 2) { delete h.a; delete h.x; }
    }
    // yaklaşık kayıt TCDD'nin gerçek "GİTTİ"siyle teyit edildi: son okunan saat ölçüm sayılır
    if (o.kind === "passed" && h.a && h.x && !o.inferred && h.e && diff(h.e, nowTr) <= 2 && diff(h.e, o.sched) >= EARLY) { h.a = h.e; delete h.x; }
    if (o.kind === "passed" && !h.a) {
      if (h.e) h.a = h.e;                                    // geçmeden önce TCDD'nin verdiği son beklenen saat
      else { h.a = fmt(toMin(o.sched) + approxDelay); h.x = 1; } // daha önce görülmedi: tarifeye bilinen gecikme eklenir (yaklaşık)
      // Geçiş TCDD'nin "GİTTİ"si değil de çıkarımsa son beklenen saat ölçüm sayılmaz: TCDD rötarı öğrenene kadar
      // tarifedeki saati beklenen diye gösterir (8 Aralık Doğu Ekspresi: 5 saat geç tren duraklarda "zamanında" görünmüştü)
      if (o.inferred) h.x = 1;
      // gelecekte olamaz: konum yanlış ilerletilmiş demektir, bu değer ölçüm sayılmaz (eskiden "şimdi"ye kırpılıp gerçek sayılıyordu)
      if (diff(h.a, nowTr) > 2 || diff(h.a, o.sched) < EARLY) { h.a = diff(h.a, nowTr) > 0 ? nowTr : h.a; h.x = 1; }
    }
    hist[o.idx] = h;
  }
  // tek sorgulu kontrolde geçilen istasyon yeniden sorulmaz: tren artık sıradaki istasyonun ilerisindeyse,
  // gerisinde kalan ve TCDD'den beklenen saati görülmüş istasyonları gerçekleşmiş say
  const front = s.arrived ? Infinity : Number.isInteger(s.nextIdx) ? s.nextIdx : Number.isInteger(s.lastPassedIdx) ? s.lastPassedIdx + 1 : -1;
  for (const k of Object.keys(hist)) { const i = Number(k), h = hist[k];
    if (i < front && h.e && !h.a) hist[k] = { ...h, a: diff(h.e, nowTr) > 0 ? nowTr : h.e, x: 1 };   // geçişi görülmedi: yaklaşık
    // konum geri alındıysa (sıradaki durak bu kaydın gerisinde) yaklaşık "geçti" kaydı geçersizdir
    else if (i >= front && h.a && h.x) { const { a, x, ...rest } = h; hist[k] = rest; } }
  // Sonraki kesin ölçümle tutarlı tahmin ölçüme yükseltilir: TCDD'nin o durak için verdiği saatin rötarı, bir sonraki
  // gerçek ölçümün rötarından en fazla 10 dk farklıysa (tren zamanında giderken duraklar "ölçülmedi" görünmesin)
  const idxs = Object.keys(hist).map(Number).sort((a, b) => a - b);
  let nextReal = null;
  for (let n = idxs.length - 1; n >= 0; n--) { const i = idxs[n], h = hist[i];
    if (h.a && !h.x) { nextReal = diff(h.a, h.s); continue; }
    if (h.a && h.x && h.e && nextReal != null && Math.abs(diff(h.e, h.s) - nextReal) <= 10 && diff(h.e, nowTr) <= 0) hist[i] = { ...h, a: h.e, x: undefined }; }
  for (const k of Object.keys(hist)) if (hist[k].x === undefined) delete hist[k].x;
  out.hist = hist;
  // son geçilen istasyondaki gecikme (gerçekleşen - planlanan)
  // (yaklaşık değerler, yani TCDD'den gerçek saat görülmeyenler, gecikmeyi belirlemez)
  const passed = Object.keys(hist).map(Number).filter(i => hist[i].a).sort((a, b) => b - a);
  const real = passed.filter(i => !hist[i].x);
  out.lastStationIdx = real.length ? real[0] : null;
  out.lastStationDelay = real.length ? diff(hist[real[0]].a, hist[real[0]].s) : null;
  out.nextDelay = Number.isFinite(s.delayMin) ? s.delayMin : null;
  // tahmin için kullanılan gecikme: son gerçek istasyon; o daha eskiyse ya da yoksa sıradaki istasyonun beklenen saati
  // En yeni gözlem kazanır: TCDD'nin sıradaki istasyon için verdiği beklenen saat, son geçilen istasyondan daha yenidir.
  // (Eskiden geçilen istasyon tercih ediliyordu: 4 Aralık'ta Karaman +10 dk beklenirken site "zamanında" gösterdi.)
  // Uzaktaki bir istasyonun beklenen saati rötarı henüz yansıtmayabilir; o yüzden rötar azalmasına yalnızca
  // sıradaki istasyon 60 dk içindeyse güvenilir, değilse ikisinin büyüğü alınır.
  const ld = out.lastStationDelay, nd = out.nextDelay;
  const near = okTime(s.nextExpected) && diff(s.nextExpected, nowTr) >= -5 && diff(s.nextExpected, nowTr) <= 60;
  out.delayMin = nd == null ? (ld ?? (prev && Number.isFinite(prev.delayMin) ? prev.delayMin : null))
    : ld == null ? nd : near ? nd : Math.max(ld, nd);
  return out;
}
