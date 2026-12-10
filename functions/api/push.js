// Veri çekicinin gönderdiği canlı durumları kaydeder (yalnızca doğru gizli anahtarla).
import { db, same } from "../../lib/db.js";
import { merge } from "../../lib/merge.js";
import { archiveStmts, resetOnce } from "../../lib/delays.js";

export async function onRequestPost({ request, env }) {
  const secret = env.PUSH_SECRET;
  if (!secret) return new Response("PUSH_SECRET tanımlı değil", { status: 503 });
  if (!same(request.headers.get("x-push-secret") || "", secret)) return new Response("Forbidden", { status: 403 });
  let body; try { body = await request.json(); } catch { return new Response("Bad JSON", { status: 400 }); }
  const list = Array.isArray(body?.statuses) ? body.statuses : [];
  const D = await db(env), now = Date.now(); let saved = 0, skipped = 0; await resetOnce(D);
  for (const s of list) {
    if (!s || !/^\d+$/.test(String(s.trainNo)) || !/^\d{4}-\d{2}-\d{2}$/.test(String(s.service)) || !s.updatedAt) continue;
    const key = `${s.trainNo}|${s.service}`;
    const row = await D.prepare("SELECT v, updated FROM trains WHERE key = ?").bind(key).first();
    let prev = null; try { prev = row ? JSON.parse(row.v) : null; } catch {}
    const merged = merge(prev, s), v = JSON.stringify(merged);
    // Yazma sınırı (D1 ücretsiz: günde 100 bin satır): yalnızca zaman damgası ve sorgu sayacı değiştiyse
    // kayıt 20 dakikada bir tazelenir (sitede "canlı" sayılması için updatedAt 100 dk içinde olmalı).
    const strip = o => JSON.stringify({ ...o, updatedAt: 0, queries: 0, ok: 0 });
    if (prev && row && now - row.updated < 20 * 60000 && strip(prev) === strip(merged)) { skipped++; continue; }
    await D.batch([
      D.prepare("INSERT INTO trains (key, v, updated) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET v = excluded.v, updated = excluded.updated").bind(key, v, now),
      ...archiveStmts(D, key, merged, now, prev),
    ]);
    saved++;
  }
  if (Math.random() < 0.05) await D.prepare("DELETE FROM trains WHERE updated < ?").bind(now - 3 * 86400000).run();
  return Response.json({ saved, skipped });
}
