// Yönetici ayarları: rötar geçmişinin herkese açılması ve bu tarayıcı için önizleme anahtarı.
import { db } from "../../lib/db.js";
import { requireAdmin, makeToken } from "../../lib/auth.js";

const getFlag = async D => (await D.prepare("SELECT v FROM config WHERE k = 'history_public'").first())?.v === "1";

export async function onRequestGet({ request, env }) {
  const deny = await requireAdmin(request, env); if (deny) return deny;
  return Response.json({ historyPublic: await getFlag(await db(env)) }, { headers: { "cache-control": "no-store" } });
}

export async function onRequestPost({ request, env }) {
  const deny = await requireAdmin(request, env); if (deny) return deny;
  let b; try { b = await request.json(); } catch { return new Response("Bad JSON", { status: 400 }); }
  const D = await db(env);
  if (b?.preview === true) return Response.json(await makeToken(env, 24 * 30, "preview"), { headers: { "cache-control": "no-store" } });
  if (typeof b?.historyPublic === "boolean") {
    await D.prepare("INSERT INTO config (k, v) VALUES ('history_public', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(b.historyPublic ? "1" : "0").run();
    return Response.json({ historyPublic: b.historyPublic });
  }
  return new Response("Geçersiz istek", { status: 400 });
}
