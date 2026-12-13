// Rötar arşivi raporu (yalnızca yönetici). İlk çağrıda trains tablosundaki son 3 günün seferleri arşive aktarılır.
import { db } from "../../lib/db.js";
import { requireAdmin } from "../../lib/auth.js";
import { archiveStmts, fixOnce, resetOnce, LAST } from "../../lib/delays.js";

async function backfill(D) {
  const done = await D.prepare("SELECT v FROM config WHERE k = 'delays_backfill'").first();
  if (done) return;
  const now = Date.now(), { results } = await D.prepare("SELECT key, v FROM trains").all();
  let stmts = [];
  for (const r of results) { let v; try { v = JSON.parse(r.v); } catch { continue; } stmts.push(...archiveStmts(D, r.key, v, now)); }
  for (let i = 0; i < stmts.length; i += 50) await D.batch(stmts.slice(i, i + 50));
  await D.prepare("INSERT INTO config (k, v) VALUES ('delays_backfill', ?) ON CONFLICT(k) DO NOTHING").bind(new Date(now).toISOString()).run();
}

// 13 Aralık 2026: toplayıcı döngüsü yüzünden seferler ölçülemedi, varışlar sahte 0 dk göründü
const SKIP = new Set(["2026-12-13"]);

export async function onRequestGet({ request, env }) {
  const deny = await requireAdmin(request, env); if (deny) return deny;
  const days = Math.max(1, Math.min(365, parseInt(new URL(request.url).searchParams.get("days") || "60", 10) || 60));
  const D = await db(env);
  await resetOnce(D); await backfill(D); await fixOnce(D);
  const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
  const { results } = await D.prepare("SELECT tn, svc, idx, sch, act, dly, approx FROM delays WHERE svc >= ? ORDER BY tn, svc, idx").bind(since).all();
  const first = await D.prepare("SELECT MIN(svc) AS f, COUNT(*) AS n FROM delays").first();   // n: eski ara durak satırları dahil
  return Response.json({ days, since, first: first?.f || null, total: first?.n || 0,
    rows: results.filter(r => r.idx === LAST[r.tn] && !SKIP.has(r.svc)).map(r => [r.tn, r.svc, r.idx, r.sch, r.act, r.dly, r.approx]) }, { headers: { "cache-control": "no-store" } });
}
