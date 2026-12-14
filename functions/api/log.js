// Olay kaydı (yalnızca yönetici). GET ?days=90 → { rows: [[ts, kind, title, detail]] }
// POST { kind, title, detail, ts? } → elle kayıt (kod güncellemesi, yeni tren vb.)
import { db } from "../../lib/db.js";
import { requireAdmin } from "../../lib/auth.js";

export async function onRequestGet({ request, env }) {
  const deny = await requireAdmin(request, env); if (deny) return deny;
  const days = Math.max(1, Math.min(3650, parseInt(new URL(request.url).searchParams.get("days") || "365", 10) || 365));
  const D = await db(env);
  const { results } = await D.prepare("SELECT ts, kind, title, detail FROM events WHERE ts > ? ORDER BY ts DESC LIMIT 1000").bind(Date.now() - days * 86400000).all();
  return Response.json({ rows: results.map(r => [r.ts, r.kind, r.title, r.detail]) }, { headers: { "cache-control": "no-store" } });
}

export async function onRequestPost({ request, env }) {
  const deny = await requireAdmin(request, env); if (deny) return deny;
  let b; try { b = await request.json(); } catch { return new Response("Bad JSON", { status: 400 }); }
  const list = Array.isArray(b) ? b : [b], D = await db(env), stmts = [];
  for (const e of list.slice(0, 100)) {
    const kind = String(e?.kind || "not").slice(0, 20), title = String(e?.title || "").trim().slice(0, 200);
    if (!title) continue;
    const ts = Number.isFinite(e.ts) && e.ts > 1.7e12 && e.ts <= Date.now() + 60000 ? e.ts : Date.now();
    stmts.push(D.prepare("INSERT INTO events (ts, kind, title, detail) VALUES (?, ?, ?, ?)").bind(ts, kind, title, String(e.detail || "").slice(0, 2000)));
  }
  if (stmts.length) await D.batch(stmts);
  return Response.json({ added: stmts.length });
}

// Kayıt silme (yalnızca yönetici): ?kind=tarife&from=<ms>&to=<ms> — belirtilen türdeki ve aralıktaki kayıtlar
export async function onRequestDelete({ request, env }) {
  const deny = await requireAdmin(request, env); if (deny) return deny;
  const q = new URL(request.url).searchParams, kind = q.get("kind"), from = Number(q.get("from")), to = Number(q.get("to"));
  if (!kind || !Number.isFinite(from) || !Number.isFinite(to) || to <= from) return new Response("kind, from, to gerekli", { status: 400 });
  const D = await db(env);
  const r = await D.prepare("DELETE FROM events WHERE kind = ? AND ts >= ? AND ts <= ?").bind(kind, from, to).run();
  return Response.json({ deleted: r.meta?.changes ?? null });
}
