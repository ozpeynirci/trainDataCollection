// Veri toplayıcının sağlık kayıtları.
// POST: toplayıcı her TCDD sorgusunun sonucunu ve turun çalıştığı makineyi gönderir (x-push-secret gerekir).
// GET : yönetim paneli için özet (Authorization: Bearer gerekir).
import { db, same } from "../../lib/db.js";
import { requireAdmin } from "../../lib/auth.js";
import { CATALOG } from "../../lib/catalog.js";

const KEEP_MS = 7 * 86400000, KEEP_MACHINES_MS = 60 * 86400000, KEEP_HOURLY_MS = 120 * 86400000, HR = 3600000;
const clip = (v, n) => v == null || v === "" ? null : String(v).slice(0, n);
const int = v => Number.isFinite(+v) ? Math.round(+v) : null;
const isSys = st => typeof st === "string" && st.startsWith("(");
// IP bloğu: IPv4 için ilk iki sekizli (a.b.x.x), IPv6 için ilk dört grup
const netOf = ip => !ip ? null : ip.includes(":") ? ip.split(":").slice(0, 4).join(":") + "::/64" : ip.split(".").slice(0, 2).join(".") + ".x.x";

// Saatlik özet (healthh, 17 Aralık 2026): ham kayıtlar 7 gün tutulur, saat başına başarılı/hatalı sayıları 120 gün.
// İlk kez boşsa eldeki ham kayıtlardan bir kez doldurulur (INSERT OR IGNORE: eşzamanlı istekler çift saymaz).
let hhReady = false;
async function fillHourly(D) {
  if (hhReady) return;
  const c = await D.prepare("SELECT COUNT(*) AS n FROM healthh").first();
  if (!c?.n) await D.prepare(`INSERT OR IGNORE INTO healthh (h, ok, fail) SELECT (ts / ${HR}) * ${HR}, SUM(ok = 1), SUM(ok = 0)
    FROM health WHERE st IS NULL OR st NOT LIKE '(%' GROUP BY 1`).run();
  hhReady = true;
}

// "Okunan" sütunu (TCDD'nin gösterdiği satır ve yorumu) sonradan eklendi: yoksa bir kez ekle
let rdReady = false;
async function addRd(D) {
  if (rdReady) return;
  try { await D.prepare("ALTER TABLE health ADD COLUMN rd TEXT").run(); } catch { /* zaten var */ }
  rdReady = true;
}
export async function onRequestPost({ request, env }) {
  const secret = env.PUSH_SECRET;
  if (!secret) return new Response("PUSH_SECRET tanımlı değil", { status: 503 });
  if (!same(request.headers.get("x-push-secret") || "", secret)) return new Response("Forbidden", { status: 403 });
  let body; try { body = await request.json(); } catch { return new Response("Bad JSON", { status: 400 }); }
  const list = (Array.isArray(body?.events) ? body.events : []).slice(0, 100).filter(e => e && Number.isFinite(+e.ts));
  const run = clip(body?.run, 40), now = Date.now();
  const D = await db(env), stmts = []; await addRd(D); await fillHourly(D);
  const m = body?.machine;
  if (run && m && typeof m === "object") stmts.push(D.prepare(
    `INSERT INTO machines (run, ts, last, label, hop, os, image, cpu, cores, mem, ip, net, colo, cc, region, vm) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(run) DO UPDATE SET label=excluded.label, hop=excluded.hop, os=excluded.os, image=excluded.image, cpu=excluded.cpu, cores=excluded.cores,
       mem=excluded.mem, ip=excluded.ip, net=excluded.net, colo=excluded.colo, cc=excluded.cc, region=excluded.region, vm=excluded.vm`)
    .bind(run, now, now, clip(m.label, 40), int(m.hop), clip(m.os, 40), clip(m.image, 60), clip(m.cpu, 80), int(m.cores), int(m.mem),
      clip(m.ip, 45), netOf(clip(m.ip, 45)), clip(m.colo, 8), clip(m.cc, 4), clip(m.region, 40), clip(m.vm, 40)));
  let ok = 0, fail = 0, ms = 0, blocked = 0; const hh = new Map();
  for (const e of list) {
    stmts.push(D.prepare("INSERT INTO health (ts, ok, ms, tr, st, err, run, rd) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(Math.min(+e.ts, now), e.ok ? 1 : 0, int(e.ms), clip(e.tr, 60), clip(e.st, 60), clip(e.err, 200), run, clip(e.rd, 80)));
    if (e.st === "(makine engelli)") blocked = 1;
    if (isSys(e.st)) continue;
    if (e.ok) { ok++; ms += int(e.ms) || 0; } else fail++;
    const h = Math.floor(Math.min(+e.ts, now) / HR) * HR, c = hh.get(h) || [0, 0]; c[e.ok ? 0 : 1]++; hh.set(h, c);
  }
  for (const [h, [o, f]] of hh) stmts.push(D.prepare("INSERT INTO healthh (h, ok, fail) VALUES (?, ?, ?) ON CONFLICT(h) DO UPDATE SET ok = ok + excluded.ok, fail = fail + excluded.fail").bind(h, o, f));
  // olay listesi (gölge) planları: olay zamanı gelene kadar en son plan geçerli; zamanı geçince plan donar
  for (const e of (Array.isArray(body?.shadow) ? body.shadow : []).slice(0, 300)) {
    if (!e || !Number.isFinite(+e.due) || !Number.isFinite(+e.made) || !e.tn || !e.svc || +e.due <= now) continue;
    stmts.push(D.prepare(`INSERT INTO shadow (tn, svc, idx, due, tau, d, lead, made) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(tn, svc, idx) DO UPDATE SET due=excluded.due, tau=excluded.tau, d=excluded.d, lead=excluded.lead, made=excluded.made WHERE shadow.due > ?`)
      .bind(clip(e.tn, 8), clip(e.svc, 10), int(e.idx), int(e.due), int(e.tau), int(e.d), +e.lead || 0, int(e.made), now));
  }
  stmts.push(D.prepare("DELETE FROM shadow WHERE due < ?").bind(now - KEEP_MS));
  if (run) stmts.push(D.prepare("UPDATE machines SET ok = ok + ?, fail = fail + ?, ms = ms + ?, blocked = MAX(blocked, ?), last = ? WHERE run = ?").bind(ok, fail, ms, blocked, now, run));
  stmts.push(D.prepare("DELETE FROM health WHERE ts < ?").bind(now - KEEP_MS));
  stmts.push(D.prepare("DELETE FROM machines WHERE ts < ?").bind(now - KEEP_MACHINES_MS));
  stmts.push(D.prepare("DELETE FROM healthh WHERE h < ?").bind(now - KEEP_HOURLY_MS));
  await D.batch(stmts);
  try { await sampleLiveShare(D, now); } catch {}
  return Response.json({ saved: list.length });
}

// Canlı gösterim oranı (16 Aralık 2026): en çok 10 dakikada bir, toplayıcının sağlık gönderimi sırasında örneklenir.
// Sitedeki kuralın sadeleştirilmişi: kalkış + rötar ile tarife süresi içinde olan, varmamış/kapanmamış seferler yolda;
// TCDD verisi 100 dakikadan yeniyse "Canlı", değilse "Tahmini".
const SAMPLE_MS = 10 * 60000;
async function sampleLiveShare(D, now) {
  const last = await D.prepare("SELECT MAX(ts) AS t FROM liveshare").first();
  if (last?.t && now - last.t < SAMPLE_MS) return;
  const { results } = await D.prepare("SELECT key, v FROM trains WHERE updated > ?").bind(now - 3 * 86400000).all();
  const S = {}; for (const r of results) { try { S[r.key] = JSON.parse(r.v); } catch {} }
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Istanbul", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(now)).map(x => [x.type, x.value]));
  const ymd = `${p.year}-${p.month}-${p.day}`, min = +p.hour * 60 + +p.minute;
  const addD = (d, k) => new Date(Date.parse(d + "T12:00:00Z") + k * 86400000).toISOString().slice(0, 10);
  let live = 0, est = 0;
  for (const c of CATALOG) for (let k = Math.ceil((c.dep + c.dur) / 1440); k >= 0; k--) {
    const sv = addD(ymd, -k);
    if (c.wd && !c.wd.includes(new Date(sv + "T12:00:00Z").getUTCDay())) continue;
    const L = S[c.no + "|" + sv], age = L && L.updatedAt ? (now - Date.parse(L.updatedAt)) / 60000 : Infinity, on = age < 100;
    const d = on && Number.isFinite(L.delayMin) ? Math.max(0, L.delayMin) : 0, t = min + k * 1440 - c.dep - d;
    if (t < 0 || t > c.dur || (L && (L.arrived || L.ended))) continue;
    if (on) live++; else est++;
  }
  await D.batch([
    D.prepare("INSERT OR IGNORE INTO liveshare (ts, live, est) VALUES (?, ?, ?)").bind(now, live, est),
    D.prepare("DELETE FROM liveshare WHERE ts < ?").bind(now - 30 * 86400000),
  ]);
}

// makineleri bir özelliğe göre grupla: tur sayısı, sorgu başarısı, engellenme
function groupBy(rows, key) {
  const g = {};
  for (const r of rows) {
    const k = key(r) || "bilinmiyor";
    const o = g[k] ||= { key: k, runs: 0, blocked: 0, ok: 0, fail: 0, ms: 0 };
    o.runs++; o.blocked += r.blocked ? 1 : 0; o.ok += r.ok; o.fail += r.fail; o.ms += r.ms;
  }
  return Object.values(g).map(o => ({ ...o, rate: o.ok + o.fail ? o.ok / (o.ok + o.fail) : null, avgMs: o.ok ? Math.round(o.ms / o.ok) : null }))
    .sort((a, b) => (b.rate ?? -1) - (a.rate ?? -1) || b.runs - a.runs);
}

export async function onRequestGet({ request, env }) {
  const deny = await requireAdmin(request, env); if (deny) return deny;
  const sp = new URL(request.url).searchParams;
  const hours = Math.max(6, Math.min(168, parseInt(sp.get("hours") || "24", 10) || 24));
  const qHours = Math.max(hours, Math.min(720, parseInt(sp.get("qh") || "0", 10) || 0));   // sorgu grafiği aralığı (saatlik özetten, en çok 30 gün)
  const lsHours = Math.max(hours, Math.min(720, parseInt(sp.get("ls") || "0", 10) || 0));   // canlı gösterim geçmişi (en çok 30 gün)
  const D = await db(env), now = Date.now(), H = 3600000, TR = 3 * H; await addRd(D); await fillHourly(D);
  const curHour = Math.floor((now + TR) / H);                 // Türkiye saatine göre saat dilimi
  const from = (curHour - hours + 1) * H - TR;
  const qFrom = (curHour - qHours + 1) * H - TR;
  const { results } = await D.prepare("SELECT ts, ok, ms, st FROM health WHERE ts >= ?").bind(from).all();
  let qb = null;
  if (qHours > hours) {
    qb = Array.from({ length: qHours }, (_, i) => ({ t: (curHour - qHours + 1 + i) * H - TR, ok: 0, fail: 0 }));
    const hr = await D.prepare("SELECT h, ok, fail FROM healthh WHERE h >= ?").bind(qFrom).all();
    for (const r of hr.results) { const j = Math.floor((r.h + TR) / H) - (curHour - qHours + 1); if (j >= 0 && j < qHours) { qb[j].ok += r.ok; qb[j].fail += r.fail; } }
  }
  const buckets = Array.from({ length: hours }, (_, i) => ({ t: (curHour - hours + 1 + i) * H - TR, ok: 0, fail: 0 }));
  let ok = 0, fail = 0, msSum = 0, msN = 0;
  for (const r of results) {
    if (isSys(r.st)) continue;
    const i = Math.floor((r.ts + TR) / H) - (curHour - hours + 1); if (i < 0 || i >= hours) continue;
    if (r.ok) { buckets[i].ok++; ok++; if (r.ms != null) { msSum += r.ms; msN++; } } else { buckets[i].fail++; fail++; }
  }
  const [lastOk, lastFail, lastPush, recent, mach, ls] = await Promise.all([
    D.prepare("SELECT MAX(ts) AS t FROM health WHERE ok = 1 AND st NOT LIKE '(%'").first(),
    D.prepare("SELECT MAX(ts) AS t FROM health WHERE ok = 0 AND st NOT LIKE '(%'").first(),
    D.prepare("SELECT MAX(updated) AS t FROM trains").first(),
    D.prepare("SELECT ts, ok, ms, tr, st, err, run, rd FROM health ORDER BY ts DESC LIMIT 80").all(),
    D.prepare("SELECT * FROM machines ORDER BY ts DESC LIMIT 500").all(),
    D.prepare("SELECT ts, live, est FROM liveshare WHERE ts >= ? ORDER BY ts").bind((curHour - lsHours + 1) * H - TR).all(),
  ]);
  const M = mach.results;
  return Response.json({
    now, hours: buckets, qhours: qb || buckets, ok, fail, avgMs: msN ? Math.round(msSum / msN) : null,
    lastOk: lastOk?.t || null, lastFail: lastFail?.t || null, lastPush: lastPush?.t || null,
    recent: recent.results,
    liveShare: ls.results.map(r => [r.ts, r.live, r.est]),
    machines: M.slice(0, 30),
    byLabel: groupBy(M, r => r.label), byRegion: groupBy(M, r => r.region || r.colo), byNet: groupBy(M, r => r.net), byCpu: groupBy(M, r => r.cpu),
  }, { headers: { "cache-control": "no-store" } });
}
