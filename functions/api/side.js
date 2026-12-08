// Yan bilgi toplama (side.yml): TCDD'nin bir durakta gösterdiği satırların zaman içindeki ham kaydı.
// GET  -> bugünün seçili treni { pick }      (gizli anahtarla)
// POST -> { pick } seçimi kaydeder, { rows: [...] } satırları ekler (gizli anahtarla)
import { db, same } from "../../lib/db.js";

const auth = (request, env) => env.PUSH_SECRET && same(request.headers.get("x-push-secret") || "", env.PUSH_SECRET);
const json = o => new Response(JSON.stringify(o), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const clip = (v, n) => v == null ? null : String(v).slice(0, n);

export async function onRequestGet({ request, env }) {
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
  if (body.pick && typeof body.pick === "object")
    stmts.push(D.prepare("INSERT INTO config (k, v) VALUES ('side_pick', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(JSON.stringify(body.pick).slice(0, 500)));
  const rows = Array.isArray(body.rows) ? body.rows.slice(0, 200) : [];
  for (const r of rows) {
    if (!Number.isFinite(+r.ts) || !/^\d+$/.test(String(r.tn))) continue;
    stmts.push(D.prepare("INSERT INTO side_obs (ts, st, tn, t, v, f, svc, idx) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(Math.round(+r.ts), clip(r.st, 40), clip(r.tn, 8), clip(r.t, 5), clip(r.v, 30), r.f ? 1 : 0, clip(r.svc, 10), Number.isInteger(r.idx) ? r.idx : null));
  }
  if (stmts.length) await D.batch(stmts);
  return json({ ok: true, rows: rows.length });
}
