// Yan bilgi toplama (side.yml): TCDD'nin bir durakta gösterdiği satırların zaman içindeki ham kaydı.
// GET  -> bugünün seçili treni { pick }      (gizli anahtarla, toplayıcı)
// GET ?report[&day=YYYY-MM-DD] -> yönetim paneli "Yan bilgi" sekmesi (yönetici girişiyle): seçilen trenler ve gözlemler
// POST -> { pick } seçimi kaydeder, { rows: [...] } satırları ekler (gizli anahtarla)
import { db, same } from "../../lib/db.js";
import { requireAdmin } from "../../lib/auth.js";

const auth = (request, env) => env.PUSH_SECRET && same(request.headers.get("x-push-secret") || "", env.PUSH_SECRET);
const json = o => new Response(JSON.stringify(o), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const clip = (v, n) => v == null ? null : String(v).slice(0, n);

export async function onRequestGet({ request, env }) {
  const u = new URL(request.url);
  if (u.searchParams.has("report")) return report(request, env, u);
  if (!auth(request, env)) return new Response("Forbidden", { status: 403 });
  const D = await db(env);
  const r = await D.prepare("SELECT v FROM config WHERE k = 'side_pick'").first();
  let pick = null; try { pick = r ? JSON.parse(r.v) : null; } catch {}
  return json({ pick });
}

export async function onRequestPost({ request, env }) {
  if (!auth(request, env)) return new Response("Forbidden", { status: 403 });
  let body; try { body = await request.json(); } catch { return new Response("Bad JSON", { status: 400 }); }
  const D = await db(env), stmts = [];
  if (body.pick && typeof body.pick === "object") {
    const v = JSON.stringify(body.pick).slice(0, 500);
    stmts.push(D.prepare("INSERT INTO config (k, v) VALUES ('side_pick', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(v));
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(body.pick.day)))
      stmts.push(D.prepare("INSERT INTO side_picks (day, v) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET v = excluded.v").bind(body.pick.day, v));
  }
  const rows = Array.isArray(body.rows) ? body.rows.slice(0, 200) : [];
  for (const r of rows) {
    if (!Number.isFinite(+r.ts) || !/^\d+$/.test(String(r.tn))) continue;
    stmts.push(D.prepare("INSERT INTO side_obs (ts, st, tn, t, v, f, svc, idx) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(Math.round(+r.ts), clip(r.st, 40), clip(r.tn, 8), clip(r.t, 5), clip(r.v, 30), r.f ? 1 : 0, clip(r.svc, 10), Number.isInteger(r.idx) ? r.idx : null));
  }
  if (stmts.length) await D.batch(stmts);
  return json({ ok: true, rows: rows.length });
}

// Yönetim paneli: gün listesi + seçilen günün treninin bütün gözlemleri (ve aynı sorgularda görülen diğer tren sayısı)
async function report(request, env, u) {
  const deny = await requireAdmin(request, env); if (deny) return deny;
  const D = await db(env);
  const picks = (await D.prepare("SELECT day, v FROM side_picks ORDER BY day DESC LIMIT 60").all()).results
    .map(r => { try { return JSON.parse(r.v); } catch { return null; } }).filter(Boolean);
  const day = /^\d{4}-\d{2}-\d{2}$/.test(u.searchParams.get("day") || "") ? u.searchParams.get("day") : picks[0]?.day;
  const pick = picks.find(p => p.day === day) || null;
  let rows = [], others = 0;
  if (pick) {
    const [tn, svc] = String(pick.key).split("|");
    rows = (await D.prepare("SELECT ts, st, idx, t, v FROM side_obs WHERE f = 1 AND tn = ? AND svc = ? ORDER BY ts").bind(tn, svc).all()).results;
    if (rows.length) others = (await D.prepare("SELECT COUNT(*) AS n FROM side_obs WHERE f = 0 AND ts BETWEEN ? AND ?").bind(rows[0].ts, rows.at(-1).ts).first()).n;
  }
  return json({ picks, day, pick, rows, others });
}
