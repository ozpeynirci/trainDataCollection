// Deney: eski yöntem ile yeni yöntemler yan yana. Deney 1: olay listesi (4 Ara, 3,5 saat) · Deney 2: hibrit ilk sürüm
// (teyitli, 4–6 Ara) · Deney 3: olay listesi + ara kontrol (6 Ara → 10 Ara 23:47). Veriler silinmez.
//   GET  ?state=1[&v=hyb] (x-push-secret)  toplayıcı: deney sürüyor mu + kendi son durumları
//   POST {v, statuses}    (x-push-secret)  toplayıcı: durumlar -> <v>_trains / <v>_delays / obs_log (siteye yansımaz)
//   GET                   (yönetici)       ham ölçüm verisi; ölçütler panelde hesaplanır
//   POST {choice}         (yönetici)       hibrit aşaması bitince seçilen yöntem (alarmı kapatır)
import { db, same } from "../../lib/db.js";
import { requireAdmin } from "../../lib/auth.js";
import { merge } from "../../lib/merge.js";
import { archiveStmts, obsStmts } from "../../lib/delays.js";

const DAY = 86400000, EV_DAYS = 7, HYB_DAYS = 6;
const V = { exp: { t: "exp_trains", d: "exp_delays" }, hyb: { t: "hyb_trains", d: "hyb_delays" }, h3: { t: "h3_trains", d: "h3_delays" } };
const cfg = async (D, k) => (await D.prepare("SELECT v FROM config WHERE k = ?").bind(k).first())?.v ?? null;
const setCfg = (D, k, v, keep) => D.prepare(`INSERT INTO config (k, v) VALUES (?, ?) ON CONFLICT(k) DO ${keep ? "NOTHING" : "UPDATE SET v = excluded.v"}`).bind(k, String(v));
// aşamalar: deney 1 [exp_start, son gözlem+30 dk] · deney 2 [hyb_start, h3_start) · deney 3 [h3_start, hyb_start + 6 gün)
async function phases(D) {
  const now = Date.now(), es = Number(await cfg(D, "exp_start")) || null, hs = Number(await cfg(D, "hyb_start")) || null, ts = Number(await cfg(D, "h3_start")) || null;
  const lastEv = (await D.prepare("SELECT MAX(ts) AS t FROM obs_log WHERE m = 'exp'").first())?.t || null;
  const evCap = hs || (es ? es + EV_DAYS * DAY : null);
  const ev = { start: es, end: evCap && lastEv && hs ? Math.min(evCap, lastEv + 30 * 60000) : evCap };
  const END = hs ? hs + HYB_DAYS * DAY : null;               // deneyin bitişi sabit: 10 Aralık 23:47
  const hyb = { start: hs, end: ts || END };
  const h3 = { start: ts, end: END };
  return { now, ev, hyb, h3, active: !END || now < END, choice: await cfg(D, "exp_choice"), choiceAt: Number(await cfg(D, "exp_choice_at")) || null };
}
const bySecret = (request, env) => env.PUSH_SECRET && same(request.headers.get("x-push-secret") || "", env.PUSH_SECRET);
const LOADQ = `SELECT CASE WHEN run LIKE 'E#%' THEN 'exp' WHEN run LIKE 'H#%' THEN 'hyb' WHEN run LIKE 'K#%' THEN 'h3' ELSE 'old' END AS m, COUNT(*) AS n, SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS err
  FROM health WHERE ts >= ? AND ts <= ? AND (st IS NULL OR st NOT LIKE '(%') GROUP BY m`;

export async function onRequestGet({ request, env }) {
  const D = await db(env), P = await phases(D), u = new URL(request.url);
  if (u.searchParams.get("state")) {
    if (!bySecret(request, env)) return new Response("Forbidden", { status: 403 });
    const v = V[u.searchParams.get("v")] ? u.searchParams.get("v") : "exp";
    const active = P.active && (v === "h3" || (v === "hyb" ? !P.h3.start : !P.hyb.start));   // yeni aşama başlayınca eskisi durur
    const { results } = await D.prepare(`SELECT key, v FROM ${V[v].t} WHERE updated > ?`).bind(Date.now() - 2 * DAY).all();
    const trains = {}; for (const r of results) { try { trains[r.key] = JSON.parse(r.v); } catch {} }
    return Response.json({ active, trains }, { headers: { "cache-control": "no-store" } });
  }
  const deny = await requireAdmin(request, env); if (deny) return deny;
  const out = { ...P, hybDays: HYB_DAYS };
  if (!P.ev.start) return Response.json(out, { headers: { "cache-control": "no-store" } });
  const to = Math.min(P.now, P.h3.end || P.now);
  const obs = await D.prepare("SELECT m, tn, svc, idx, kind, t, sch, inf, ts FROM obs_log WHERE ts >= ? AND ts <= ? ORDER BY ts").bind(P.ev.start, to).all();
  const since = new Date(P.ev.start - DAY).toISOString().slice(0, 10), arch = {};
  for (const [k, tb] of [["old", "delays"], ["exp", "exp_delays"], ["hyb", "hyb_delays"], ["h3", "h3_delays"]])
    arch[k] = (await D.prepare(`SELECT tn, svc, idx, act, sch, approx FROM ${tb} WHERE svc >= ?`).bind(since).all()).results.map(r => [r.tn, r.svc, r.idx, r.act, r.sch, r.approx]);
  const evTo = Math.min(P.now, P.ev.end);
  const lq = async ph => ph.start ? (await D.prepare(LOADQ).bind(ph.start, Math.min(P.now, ph.end)).all()).results : [];
  const load = { ev: (await D.prepare(LOADQ).bind(P.ev.start, evTo).all()).results, hyb: await lq(P.hyb), h3: await lq(P.h3) };
  return Response.json({ ...out, obs: obs.results.map(r => [r.m === "exp" ? 1 : r.m === "hyb" ? 2 : r.m === "h3" ? 3 : 0, r.tn, r.svc, r.idx, r.kind, r.t, r.sch, r.inf, r.ts]), arch, load },
    { headers: { "cache-control": "no-store" } });
}

export async function onRequestPost({ request, env }) {
  const D = await db(env);
  let body; try { body = await request.json(); } catch { return new Response("Bad JSON", { status: 400 }); }
  if (bySecret(request, env)) {
    const now = Date.now(), v = V[body?.v] ? body.v : "exp";
    await setCfg(D, { exp: "exp_start", hyb: "hyb_start", h3: "h3_start" }[v], now, true).run();   // her aşama ilk gönderimiyle başlar
    const P = await phases(D);
    if (!P.active || (v === "exp" && P.hyb.start) || (v === "hyb" && P.h3.start)) return Response.json({ active: false });
    let saved = 0;
    for (const s of Array.isArray(body?.statuses) ? body.statuses.slice(0, 20) : []) {
      if (!s || !/^\d+$/.test(String(s.trainNo)) || !/^\d{4}-\d{2}-\d{2}$/.test(String(s.service)) || !s.updatedAt) continue;
      const key = `${s.trainNo}|${s.service}`;
      const row = await D.prepare(`SELECT v FROM ${V[v].t} WHERE key = ?`).bind(key).first();
      let prev = null; try { prev = row ? JSON.parse(row.v) : null; } catch {}
      const merged = merge(prev, s);
      await D.batch([
        D.prepare(`INSERT INTO ${V[v].t} (key, v, updated) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET v = excluded.v, updated = excluded.updated`).bind(key, JSON.stringify(merged), now),
        ...archiveStmts(D, key, merged, now, prev, V[v].d),
        ...obsStmts(D, v, s, now),
      ]);
      saved++;
    }
    return Response.json({ active: true, saved });
  }
  const deny = await requireAdmin(request, env); if (deny) return deny;
  if (["old", "event", "hybrid"].includes(body?.choice)) {
    await D.batch([setCfg(D, "exp_choice", body.choice), setCfg(D, "exp_choice_at", Date.now())]);
    return Response.json({ ok: true, choice: body.choice });
  }
  return new Response("Geçersiz istek", { status: 400 });
}
