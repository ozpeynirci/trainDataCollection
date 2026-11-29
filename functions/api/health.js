// Veri toplayıcının sağlık kayıtları.
// POST: toplayıcı her TCDD sorgusunun sonucunu gönderir (x-push-secret gerekir).
// GET : yönetim paneli için özet (Authorization: Bearer gerekir).
import { db, same } from "../../lib/db.js";
import { requireAdmin } from "../../lib/auth.js";

const KEEP_MS = 7 * 86400000;
const clip = (v, n) => v == null ? null : String(v).slice(0, n);

export async function onRequestPost({ request, env }) {
  const secret = env.PUSH_SECRET;
  if (!secret) return new Response("PUSH_SECRET tanımlı değil", { status: 503 });
  if (!same(request.headers.get("x-push-secret") || "", secret)) return new Response("Forbidden", { status: 403 });
  let body; try { body = await request.json(); } catch { return new Response("Bad JSON", { status: 400 }); }
  const list = (Array.isArray(body?.events) ? body.events : []).slice(0, 100);
  const run = clip(body?.run, 40), now = Date.now();
  const D = await db(env);
  const stmts = list.filter(e => e && Number.isFinite(+e.ts)).map(e =>
    D.prepare("INSERT INTO health (ts, ok, ms, tr, st, err, run) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(Math.min(+e.ts, now), e.ok ? 1 : 0, Number.isFinite(+e.ms) ? Math.round(+e.ms) : null, clip(e.tr, 60), clip(e.st, 60), clip(e.err, 200), run));
  stmts.push(D.prepare("DELETE FROM health WHERE ts < ?").bind(now - KEEP_MS));
  await D.batch(stmts);
  return Response.json({ saved: stmts.length - 1 });
}

export async function onRequestGet({ request, env }) {
  const deny = await requireAdmin(request, env); if (deny) return deny;
  const hours = Math.max(6, Math.min(168, parseInt(new URL(request.url).searchParams.get("hours") || "24", 10) || 24));
  const D = await db(env), now = Date.now(), H = 3600000, TR = 3 * H;
  const curHour = Math.floor((now + TR) / H);                 // Türkiye saatine göre saat dilimi
  const from = (curHour - hours + 1) * H - TR;
  const { results } = await D.prepare("SELECT ts, ok, ms FROM health WHERE ts >= ?").bind(from).all();
  const buckets = Array.from({ length: hours }, (_, i) => ({ t: (curHour - hours + 1 + i) * H - TR, ok: 0, fail: 0 }));
  let ok = 0, fail = 0, msSum = 0, msN = 0;
  for (const r of results) {
    const i = Math.floor((r.ts + TR) / H) - (curHour - hours + 1); if (i < 0 || i >= hours) continue;
    if (r.ok) { buckets[i].ok++; ok++; if (r.ms != null) { msSum += r.ms; msN++; } } else { buckets[i].fail++; fail++; }
  }
  const [lastOk, lastFail, lastPush, recent] = await Promise.all([
    D.prepare("SELECT MAX(ts) AS t FROM health WHERE ok = 1").first(),
    D.prepare("SELECT MAX(ts) AS t FROM health WHERE ok = 0").first(),
    D.prepare("SELECT MAX(updated) AS t FROM trains").first(),
    D.prepare("SELECT ts, ok, ms, tr, st, err, run FROM health ORDER BY ts DESC LIMIT 80").all(),
  ]);
  return Response.json({
    now, hours: buckets, ok, fail, avgMs: msN ? Math.round(msSum / msN) : null,
    lastOk: lastOk?.t || null, lastFail: lastFail?.t || null, lastPush: lastPush?.t || null,
    recent: recent.results,
  }, { headers: { "cache-control": "no-store" } });
}
