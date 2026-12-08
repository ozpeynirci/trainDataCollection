// Rayda zamanlayıcısı: GitHub'ın planlı işleri güvenilmez olduğu için veri toplayıcıyı saatte bir buradan başlatır.
// GH_TOKEN: yalnızca trainDataCollection reposunda "Actions: Read and write" izni olan GitHub anahtarı (gizli).
// (4–10 Aralık deneyinde olay.yml de buradan başlatılıyordu; deney bitti, olay listesi artık collect.yml'nin yöntemi.)
const WF = ["collect.yml", "side.yml"];   // side.yml: yan bilgi toplama (8 Aralık 2026)
const URL_ = f => `https://api.github.com/repos/ozpeynirci/trainDataCollection/actions/workflows/${f}/dispatches`;

async function dispatch(env) {
  if (!env.GH_TOKEN) { console.log("GH_TOKEN tanımlı değil"); return 503; }
  let last = 0;
  for (const f of WF) last = await dispatchOne(env, f);
  return last;
}
async function dispatchOne(env, f) {
  const r = await fetch(URL_(f), {
    method: "POST",
    headers: { authorization: `Bearer ${env.GH_TOKEN}`, accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28", "user-agent": "rayda-cron", "content-type": "application/json" },
    body: JSON.stringify({ ref: "main" }),
  });
  console.log("dispatch", f, r.status, r.status === 204 ? "" : await r.text());
  return r.status;
}

export default {
  async scheduled(event, env, ctx) { ctx.waitUntil(dispatch(env)); },
  async fetch() { return new Response("Rayda zamanlayıcısı çalışıyor.", { headers: { "content-type": "text/plain; charset=utf-8" } }); },
};
