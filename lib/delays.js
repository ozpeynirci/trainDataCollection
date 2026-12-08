// Rötar arşivi: her seferin istasyon bazında gerçekleşen saatleri kalıcı olarak saklanır (trains tablosu 3 günde silinir).
// approx = 1: TCDD'den saat görülmeden tarifeye bilinen gecikme eklenerek bulunan yaklaşık değer (istatistikte ayrı tutulur).
import { diff } from "./merge.js";
const okTime = t => typeof t === "string" && /^\d{2}:\d{2}$/.test(t);

// 8 Aralık 2026: eski kod ara durakları çıkarımla "zamanında geçti" sayıyordu (TCDD rötarı geç yansıtınca tarifedeki
// saati gösteriyor). O güne kadarki arşiv delays_pre_20261208 tablosuna taşındı ve hesaplara girmiyor.
// Yeni toplayıcı kodu 8 Aralık ~12:55 turuyla devreye girdi: daha önce kalkan seferler (gözlemi eski kodla başlamış) arşive yazılmaz.
export const FRESH_FROM = { svc: "2026-12-08", dep: "13:00" };
const fresh = (svc, hist) => svc > FRESH_FROM.svc || (svc === FRESH_FROM.svc && okTime(hist[0]?.s) && hist[0].s >= FRESH_FROM.dep);

export function archiveStmts(D, key, v, now, prev, table = "delays") {
  const old = prev && prev.hist || {};
  const [tn, svc] = String(key).split("|");
  const hist = v && v.hist || {};
  if (table === "delays" && !fresh(svc, hist)) return [];
  const out = [];
  // geri alınan "geçti" kaydı (tren aslında varmamıştı) arşivden de silinir
  for (const k of Object.keys(old)) if (old[k] && old[k].a && !(hist[k] && hist[k].a))
    out.push(D.prepare(`DELETE FROM ${table} WHERE tn = ? AND svc = ? AND idx = ?`).bind(tn, svc, Number(k)));
  for (const k of Object.keys(hist)) {
    const h = hist[k], idx = Number(k);
    if (!Number.isInteger(idx) || !okTime(h.s) || !okTime(h.a)) continue;
    const o = old[k];
    if (o && o.a === h.a && o.s === h.s && !!o.x === !!h.x) continue;   // değişmeyen istasyon yeniden yazılmaz
    out.push(D.prepare(
      `INSERT INTO ${table} (tn, svc, idx, sch, act, dly, approx, upd) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ` +
      "ON CONFLICT(tn, svc, idx) DO UPDATE SET sch = excluded.sch, act = excluded.act, dly = excluded.dly, approx = excluded.approx, upd = excluded.upd"
    ).bind(tn, svc, idx, h.s, h.a, diff(h.a, h.s), (h.x || diff(h.a, h.s) < -15) ? 1 : 0, now));
  }
  return out;
}

// Bir kerelik: 8 Aralık öncesi arşivi ayrı tabloya taşı, ana tabloyu boşalt (silinmez, hesaplara girmez)
let resetDone = false;
export async function resetOnce(D) {
  if (resetDone) return;
  const done = await D.prepare("SELECT v FROM config WHERE k = 'delays_reset_20261208'").first();
  if (!done) await D.batch([
    D.prepare("CREATE TABLE IF NOT EXISTS delays_pre_20261208 AS SELECT * FROM delays"),
    D.prepare("DELETE FROM delays"),
    D.prepare("INSERT INTO config (k, v) VALUES ('delays_reset_20261208', ?) ON CONFLICT(k) DO NOTHING").bind(new Date().toISOString()),
  ]);
  resetDone = true;
}

// Bir kerelik: eski bir konum hatasından kalan, saatlerce "erken" görünen sahte ölçümleri yaklaşık olarak işaretle
export async function fixOnce(D) {
  const done = await D.prepare("SELECT v FROM config WHERE k = 'delays_fix_early'").first();
  if (done) return;
  await D.batch([
    D.prepare("UPDATE delays SET approx = 1 WHERE approx = 0 AND dly < -15"),
    D.prepare("INSERT INTO config (k, v) VALUES ('delays_fix_early', ?) ON CONFLICT(k) DO NOTHING").bind(new Date().toISOString()),
  ]);
}

// Deney için ham gözlem kaydı: hangi yöntem (old / exp) ne zaman neyi gördü
export function obsStmts(D, m, s, now) {
  const out = [];
  for (const o of Array.isArray(s?.obs) ? s.obs : []) {
    if (!Number.isInteger(o.idx) || (o.kind !== "passed" && o.kind !== "expected")) continue;
    out.push(D.prepare("INSERT INTO obs_log (m, tn, svc, idx, kind, t, sch, inf, ts) VALUES (?,?,?,?,?,?,?,?,?)")
      .bind(m, String(s.trainNo), String(s.service), o.idx, o.kind === "expected" ? 1 : 0, okTime(o.time) ? o.time : null, okTime(o.sched) ? o.sched : null, o.inferred ? 1 : 0, now));
  }
  return out;
}
