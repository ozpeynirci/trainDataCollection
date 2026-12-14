// Tarife düzeltmeleri. GET (herkese açık): { tt: { trenNo: { durakSırası: dakikaKayması } } }
// POST (yalnızca veri toplayıcı, x-push-secret): { tn, idx, dm, st, seen, was } — dm = 0 özgün tarifeye dönüş.
// Her değişiklik olay kaydına ("tarife") yazılır.
// 14 Aralık 2026: kapatıldı — farklar rötardı. POST artık kabul edilmez; DELETE (yönetici) tabloyu boşaltır.
import { db, same } from "../../lib/db.js";
import { requireAdmin } from "../../lib/auth.js";

export async function onRequestGet({ env }) {
  const D = await db(env);
  const { results } = await D.prepare("SELECT tn, idx, dm FROM tt").all();
  const tt = {}; for (const r of results) (tt[r.tn] ||= {})[r.idx] = r.dm;
  return Response.json({ tt }, { headers: { "cache-control": "public, max-age=300", "access-control-allow-origin": "*" } });
}

export async function onRequestPost() { return new Response("Tarife düzeltmesi kapalı", { status: 410 }); }

async function oldPost({ request, env }) {
  const secret = env.PUSH_SECRET;
  if (!secret || !same(request.headers.get("x-push-secret") || "", secret)) return new Response("Forbidden", { status: 403 });
  let b; try { b = await request.json(); } catch { return new Response("Bad JSON", { status: 400 }); }
  const tn = String(b?.tn || ""), idx = Number(b?.idx), dm = Number(b?.dm);
  const t = x => (typeof x === "string" && /^\d{2}:\d{2}$/.test(x) ? x : null);
  if (!/^\d+$/.test(tn) || !Number.isInteger(idx) || !Number.isInteger(dm) || Math.abs(dm) > 60) return new Response("Bad request", { status: 400 });
  const D = await db(env), now = Date.now(), st = String(b.st || "").slice(0, 60), name = String(b.name || "").slice(0, 80);
  const prev = await D.prepare("SELECT dm FROM tt WHERE tn = ? AND idx = ?").bind(tn, idx).first();
  if ((prev?.dm || 0) === dm) return Response.json({ changed: false });
  const sg = v => (v > 0 ? "+" : "") + v + " dk";
  const title = dm === 0 ? `${tn} ${name} · ${st}: özgün tarifeye döndü` : `${tn} ${name} · ${st}: ${t(b.was) || "?"} → ${t(b.seen) || "?"} (${sg(dm)})`;
  const detail = `TCDD istasyon listesi ${t(b.seen) || "?"} gösterdi; Peronda tarifesi ${t(b.was) || "?"} idi. Durağın varış ve kalkışı özgün tarifeye göre ${sg(dm)} kaydırıldı.`;
  await D.batch([
    dm === 0 ? D.prepare("DELETE FROM tt WHERE tn = ? AND idx = ?").bind(tn, idx)
      : D.prepare("INSERT INTO tt (tn, idx, dm, st, seen, was, upd) VALUES (?,?,?,?,?,?,?) ON CONFLICT(tn, idx) DO UPDATE SET dm = excluded.dm, st = excluded.st, seen = excluded.seen, was = excluded.was, upd = excluded.upd")
        .bind(tn, idx, dm, st, t(b.seen), t(b.was), now),
    D.prepare("INSERT INTO events (ts, kind, title, detail) VALUES (?, 'tarife', ?, ?)").bind(now, title, detail),
  ]);
  return Response.json({ changed: true });
}

export async function onRequestDelete({ request, env }) {
  const deny = await requireAdmin(request, env); if (deny) return deny;
  const D = await db(env);
  const n = (await D.prepare("SELECT COUNT(*) AS n FROM tt").first())?.n || 0;
  await D.prepare("DELETE FROM tt").run();
  return Response.json({ deleted: n });
}
