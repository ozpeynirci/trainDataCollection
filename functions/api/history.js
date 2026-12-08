// Rötar geçmişi özeti (sitede gösterilir). history_public kapalıyken yalnızca önizleme/yönetim anahtarıyla.
// Yanıt: trains[trainNo] = { trips, st: { idx: [ölçüm, %10, ortanca, %90, zamanında(≤5 dk) oranı] } }  (dakika, yaklaşık değerler hariç)
import { db } from "../../lib/db.js";
import { requirePreview } from "../../lib/auth.js";
import { fixOnce, resetOnce } from "../../lib/delays.js";

const DAYS = 60, MIN = 10;
const q = (s, p) => { const x = (s.length - 1) * p, i = Math.floor(x); return Math.round(s[i] + ((s[Math.min(i + 1, s.length - 1)] - s[i]) * (x - i))); };

export async function onRequestGet({ request, env }) {
  const D = await db(env);
  const pub = (await D.prepare("SELECT v FROM config WHERE k = 'history_public'").first())?.v === "1";
  if (!pub) { const deny = await requirePreview(request, env); if (deny) return deny; }
  await resetOnce(D); await fixOnce(D);
  const since = new Date(Date.now() - DAYS * 86400000).toISOString().slice(0, 10);
  const { results } = await D.prepare("SELECT tn, svc, idx, dly FROM delays WHERE approx = 0 AND dly >= -15 AND svc >= ?").bind(since).all();
  const acc = {};
  for (const r of results) {
    const t = acc[r.tn] ||= { svcs: new Set(), st: {} };
    t.svcs.add(r.svc); (t.st[r.idx] ||= []).push(r.dly);
  }
  const trains = {};
  for (const [tn, t] of Object.entries(acc)) {
    const st = {};
    for (const [i, a] of Object.entries(t.st)) { a.sort((x, y) => x - y);
      st[i] = [a.length, q(a, .1), q(a, .5), q(a, .9), Math.round(a.filter(d => d <= 5).length / a.length * 100) / 100]; }
    trains[tn] = { trips: t.svcs.size, st };
  }
  return Response.json({ public: pub, min: MIN, days: DAYS, trains },
    { headers: pub ? { "cache-control": "public, max-age=600" } : { "cache-control": "private, no-store" } });
}
