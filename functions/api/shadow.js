// Olay listesi (gölge) değerlendirmesi (yalnızca yönetici).
// Her plan, eski yöntemin gerçek ölçümüyle (rötar arşivi) karşılaştırılır:
//   isabet: tren geçmeden 1–15 dk önce sorulurdu · erken: 15 dk'dan önce (ikinci sorgu gerekirdi) · kaçan: geçtikten sonra sorulurdu
import { db } from "../../lib/db.js";
import { requireAdmin } from "../../lib/auth.js";

export async function onRequestGet({ request, env }) {
  const deny = await requireAdmin(request, env); if (deny) return deny;
  const D = await db(env), now = Date.now(), since = now - 48 * 3600000;
  const { results } = await D.prepare(
    `SELECT s.tn, s.svc, s.idx, s.due, s.tau, s.d, s.lead, d.dly, d.act, d.approx
       FROM shadow s LEFT JOIN delays d ON d.tn = s.tn AND d.svc = s.svc AND d.idx = s.idx
      WHERE s.due >= ? AND s.due <= ? ORDER BY s.due`).bind(since, now).all();
  const ev = results.map(r => {
    // gerçek geçiş anı = planlanan varış + (gerçek rötar - planlanırken bilinen rötar)
    const real = r.dly != null && !r.approx ? r.tau + (r.dly - r.d) * 60000 : null;
    const margin = real == null ? null : Math.round((real - r.due) / 60000);
    const cls = margin == null ? "bilinmiyor" : margin < 1 ? "kaçan" : margin > 15 ? "erken" : "isabet";
    return [r.tn, r.svc, r.idx, r.due, margin, cls, r.d, r.lead, r.act];
  });
  // saatlik yük: planlanan olay sayısı ile eski yöntemin gerçek sorgu sayısı (son 24 saat)
  const day = now - 24 * 3600000;
  const planned = await D.prepare("SELECT CAST((due + 10800000) / 3600000 AS INTEGER) % 24 AS h, COUNT(*) AS n FROM shadow WHERE due >= ? AND due <= ? GROUP BY h").bind(day, now).all();
  const actual = await D.prepare("SELECT CAST((ts + 10800000) / 3600000 AS INTEGER) % 24 AS h, COUNT(*) AS n FROM health WHERE ts >= ? AND (st IS NULL OR st NOT LIKE '(%') GROUP BY h").bind(day).all();
  return Response.json({ now, events: ev, planned: planned.results, actual: actual.results }, { headers: { "cache-control": "no-store" } });
}
