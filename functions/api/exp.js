// 7 günlük deney: eski yöntem ile olay listesi yöntemi yan yana.
//   GET  ?state=1  (x-push-secret)  olay toplayıcısı: deney sürüyor mu + kendi son durumları
//   POST           (x-push-secret)  olay toplayıcısı: durumlar -> exp_trains / exp_delays / obs_log (siteye yansımaz)
//   GET            (yönetici)       ham ölçüm verisi; ölçütler panelde hesaplanır
//   POST {choice}  (yönetici)       7. gün sonunda seçilen yöntem (alarmı kapatır)
import { db, same } from "../../lib/db.js";
import { requireAdmin } from "../../lib/auth.js";
import { merge } from "../../lib/merge.js";
import { archiveStmts, obsStmts } from "../../lib/delays.js";

const DAYS = 7, DAY = 86400000;
const cfg = async (D, k) => (await D.prepare("SELECT v FROM config WHERE k = ?").bind(k).first())?.v ?? null;
const setCfg = (D, k, v, keep) => D.prepare(`INSERT INTO config (k, v) VALUES (?, ?) ON CONFLICT(k) DO ${keep ? "NOTHING" : "UPDATE SET v = excluded.v"}`).bind(k, String(v));
async function expWindow(D) {
  const start = Number(await cfg(D, "exp_start")) || null;
  const end = start ? start + DAYS * DAY : null, now = Date.now();
  return { start, end, now, active: !start || now < end, choice: await cfg(D, "exp_choice"), choiceAt: Number(await cfg(D, "exp_choice_at")) || null };
}
const bySecret = (request, env) => env.PUSH_SECRET && same(request.headers.get("x-push-secret") || "", env.PUSH_SECRET);

export async function onRequestGet({ request, env }) {
  const D = await db(env), w = await expWindow(D);
  if (new URL(request.url).searchParams.get("state")) {
    if (!bySecret(request, env)) return new Response("Forbidden", { status: 403 });
    const { results } = await D.prepare("SELECT key, v FROM exp_trains WHERE updated > ?").bind(Date.now() - 2 * DAY).all();
    const trains = {}; for (const r of results) { try { trains[r.key] = JSON.parse(r.v); } catch {} }
    return Response.json({ ...w, trains }, { headers: { "cache-control": "no-store" } });
  }
  const deny = await requireAdmin(request, env); if (deny) return deny;
  if (!w.start) return Response.json({ ...w, days: DAYS }, { headers: { "cache-control": "no-store" } });
  const to = Math.min(w.now, w.end);
  const obs = await D.prepare("SELECT m, tn, svc, idx, kind, t, sch, inf, ts FROM obs_log WHERE ts >= ? AND ts <= ? ORDER BY ts").bind(w.start, to).all();
  const since = new Date(w.start - DAY).toISOString().slice(0, 10);
  const old = await D.prepare("SELECT tn, svc, idx, act, sch, approx FROM delays WHERE svc >= ?").bind(since).all();
  const exp = await D.prepare("SELECT tn, svc, idx, act, sch, approx FROM exp_delays WHERE svc >= ?").bind(since).all();
  const load = await D.prepare(`SELECT CASE WHEN run LIKE 'E#%' THEN 'exp' ELSE 'old' END AS m, COUNT(*) AS n, SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS err
      FROM health WHERE ts >= ? AND ts <= ? AND (st IS NULL OR st NOT LIKE '(%') GROUP BY m`).bind(w.start, to).all();
  return Response.json({ ...w, days: DAYS,
    obs: obs.results.map(r => [r.m === "exp" ? 1 : 0, r.tn, r.svc, r.idx, r.kind, r.t, r.sch, r.inf, r.ts]),
    arch: { old: old.results.map(r => [r.tn, r.svc, r.idx, r.act, r.sch, r.approx]), exp: exp.results.map(r => [r.tn, r.svc, r.idx, r.act, r.sch, r.approx]) },
    load: load.results }, { headers: { "cache-control": "no-store" } });
}

export async function onRequestPost({ request, env }) {
  const D = await db(env);
  let body; try { body = await request.json(); } catch { return new Response("Bad JSON", { status: 400 }); }
  if (bySecret(request, env)) {
    const now = Date.now();
    await setCfg(D, "exp_start", now, true).run();          // ilk gönderimle deney başlar (7 gün)
    const w = await expWindow(D);
    if (!w.active) return Response.json({ active: false });
    let saved = 0;
    for (const s of Array.isArray(body?.statuses) ? body.statuses.slice(0, 20) : []) {
      if (!s || !/^\d+$/.test(String(s.trainNo)) || !/^\d{4}-\d{2}-\d{2}$/.test(String(s.service)) || !s.updatedAt) continue;
      const key = `${s.trainNo}|${s.service}`;
      const row = await D.prepare("SELECT v FROM exp_trains WHERE key = ?").bind(key).first();
      let prev = null; try { prev = row ? JSON.parse(row.v) : null; } catch {}
      const merged = merge(prev, s);
      await D.batch([
        D.prepare("INSERT INTO exp_trains (key, v, updated) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET v = excluded.v, updated = excluded.updated").bind(key, JSON.stringify(merged), now),
        ...archiveStmts(D, key, merged, now, prev, "exp_delays"),
        ...obsStmts(D, "exp", s, now),
      ]);
      saved++;
    }
    if (Math.random() < 0.02) await D.prepare("DELETE FROM obs_log WHERE ts < ?").bind(now - 30 * DAY).run();   // ara sıra temizlik
    return Response.json({ active: true, saved });
  }
  const deny = await requireAdmin(request, env); if (deny) return deny;
  if (body?.choice === "old" || body?.choice === "event") {
    await D.batch([setCfg(D, "exp_choice", body.choice), setCfg(D, "exp_choice_at", Date.now())]);
    return Response.json({ ok: true, choice: body.choice });
  }
  return new Response("Geçersiz istek", { status: 400 });
}
