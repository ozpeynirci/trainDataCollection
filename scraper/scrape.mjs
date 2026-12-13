// TCDD "Trenim Nerede" sayfasını sıradan bir ziyaretçi gibi açar; o an yolda olan seferler için
// birkaç istasyon sorgular, GİTTİ / beklenen saat sınırından konum ve rötarı bulur.
// Akıllı zamanlama: TCDD verisi yalnızca tren bir istasyondan geçince değişir. Bu yüzden her sefer,
// sıradaki istasyondan geçmesi beklenen saatte (tarife + son rötar) tek sorguyla kontrol edilir.
// Sonuç siteye canlı durum olarak gönderilir (POST /api/push). Kalıcı kayıt tutulmaz.
//
//   node scrape.mjs            # tüm aktif seferlere bir kez bak
//   node scrape.mjs --loop     # LOOP_MIN dk boyunca, vakti gelen seferleri kontrol ederek çalışır (Actions böyle çağırır)
//   node scrape.mjs --dry      # sadece ekrana yaz, gönderme/kaydetme
// Ortam: SITE_URL, PUSH_SECRET, TCDD_URL (test için), CHROME_PATH (test için)

import { planEvents, LEAD_MIN, MID_GAP, nextOpen, stationChecks, BAD_STATIONS } from "./events.mjs";
import { chromium } from "playwright-core";
import { existsSync as fileExists } from "node:fs";
import { TRAINS, setShift, activeServices, queryableRange, estimateIndex, findBoundary, classify, schedAt, istanbulNow, toMin, delayFrom, blindDay } from "./logic.mjs";

const PAGE = process.env.TCDD_URL || "https://ebilet.tcddtasimacilik.gov.tr/trenim-nerede";
const SITE = (process.env.SITE_URL || "").replace(/\/$/, "");
const SECRET = process.env.PUSH_SECRET || "";
const DRY = process.argv.includes("--dry");
const MIN_GAP_MS = 2000;          // TCDD'ye iki sorgu arası en az bu kadar
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// yönetim panelinde açık bırakılan seferler (okunamazsa hepsi)
async function enabledSlugs() {
  if (!SITE) return null;
  try { const r = await fetch(SITE + "/api/config"); if (!r.ok) return null; const j = await r.json(); return Array.isArray(j.enabled) ? new Set(j.enabled) : null; }
  catch { return null; }
}
async function previousStatus() {
  if (SITE) try {
    const r = await fetch(SITE + "/api/status", { headers: { "cache-control": "no-cache" } });
    if (r.ok) { const j = await r.json(); if (j && j.trains) return j.trains; }
  } catch {}
  return {};
}

// ---- tarife düzeltmeleri (13 Aralık 2026) ----
// TCDD istasyon listesindeki saat tarifemizden en çok 20 dk farklıysa güncel tarife o sayılır (TCDD saatleri değiştirebiliyor:
// 13 Aralık, 81341 İzmit 20:35 → 20:39, Gebze 21:07 → 21:09 …). Kayma siteye yazılır, sonraki turlar ve site de kullanır.
async function loadTT() {
  if (!SITE) return;
  try { const r = await fetch(SITE + "/api/tt", { headers: { "cache-control": "no-cache" } }); if (!r.ok) return;
    const { tt } = await r.json(); let n = 0;
    for (const T of TRAINS) for (const [i, dm] of Object.entries(tt?.[T.no] || {})) if (T.orig[+i]) { setShift(T, +i, dm); n++; }
    if (n) log(`tarife düzeltmesi: ${n} durak`);
  } catch {}
}
async function noteTT(T, i, dm, was, seen) {
  log(`  [tarife] ${T.no} ${T.stops[i].tcdd}: ${was} → ${seen} (özgün tarifeye göre ${dm > 0 ? "+" : ""}${dm} dk)`);
  if (DRY || !SITE || !SECRET) return;
  try { await fetch(SITE + "/api/tt", { method: "POST", headers: { "content-type": "application/json", "x-push-secret": SECRET },
    body: JSON.stringify({ tn: T.no, name: T.name, idx: i, dm, st: T.stops[i].name || T.stops[i].tcdd, seen, was }) }); } catch {}
}

// ---- TCDD sayfası ----
let page, lastQueryAt = 0;
const cache = new Map();   // "İSTASYON|mod" -> { trenNo: [hücreler] }
let lastFromCache = false, lastReused = false; // son cevap TCDD'den değil önbellekten mi geldi (sağlık kaydına TCDD sorgusu diye yazılmaz)
// ---- sağlık kayıtları: her TCDD sorgusunun sonucu siteye gönderilir (yönetim → Sağlık) ----
// Varsayılan yöntem olay listesidir (4–10 Aralık deneylerinin 3. sürümü). Eski yöntem arşiv için duruyor: MODE=classic
const MODE = ["classic", "side"].includes(process.env.MODE) ? process.env.MODE : "event";
const RUN = (process.env.GITHUB_RUN_NUMBER ? `${MODE === "side" ? "Y" : ""}#${process.env.GITHUB_RUN_NUMBER}` : (process.env.RUN_LABEL || "yerel"));
const HEALTH = [];
let MACHINE = null, machineSent = false;
// Bu turun çalıştığı makine: GitHub makine tipi, IP, Cloudflare'in gördüğü bölge, işlemci, bellek
async function machineInfo() {
  const os = await import("node:os");
  const cpus = os.cpus() || [];
  const m = { label: process.env.RUNNER_LABEL || (process.env.GITHUB_ACTIONS ? "github" : "yerel"), hop: HOP,
    os: `${os.platform()} ${os.arch()}`, image: [process.env.ImageOS, process.env.ImageVersion].filter(Boolean).join(" ") || null,
    cpu: cpus[0]?.model?.replace(/\s+/g, " ").trim() || null, cores: cpus.length || null, mem: Math.round(os.totalmem() / 1073741824) || null };
  const get = async (url, opts = {}, ms = 4000) => { const c = new AbortController(); const t = setTimeout(() => c.abort(), ms);
    try { const r = await fetch(url, { ...opts, signal: c.signal }); return r.ok ? await r.text() : null; } catch { return null; } finally { clearTimeout(t); } };
  const trace = await get("https://www.cloudflare.com/cdn-cgi/trace");
  if (trace) { const kv = Object.fromEntries(trace.trim().split("\n").map(l => l.split("="))); m.ip = kv.ip || null; m.colo = kv.colo || null; m.cc = kv.loc || null; }
  // Azure bölgesi ve makine boyu (GitHub makinelerinde çoğu zaman erişilebilir; değilse boş kalır)
  const imds = await get("http://169.254.169.254/metadata/instance/compute?api-version=2021-02-01", { headers: { Metadata: "true" } }, 1500);
  if (imds) try { const j = JSON.parse(imds); m.region = j.location || null; m.vm = j.vmSize || null; } catch {}
  return m;
}
const health = (ok, extra = {}) => { const e = { ts: Date.now(), ok: ok ? 1 : 0, ...extra }; HEALTH.push(e); return e; };
const SHADOW = [];   // olay listesi (gölge) planları; sağlık kaydıyla birlikte gönderilir
async function flushHealth() {
  if (DRY || !SITE || !SECRET || (!HEALTH.length && !SHADOW.length)) return;
  const events = HEALTH.splice(0, 100), shadow = SHADOW.splice(0, 300);
  try {
    const body = { run: RUN, events, shadow }; if (MACHINE && !machineSent) body.machine = MACHINE;
    const r = await fetch(SITE + "/api/health", { method: "POST", headers: { "content-type": "application/json", "x-push-secret": SECRET }, body: JSON.stringify(body) });
    if (!r.ok) log(`  sağlık kaydı gönderilemedi: ${r.status}`); else if (body.machine) machineSent = true;
  } catch (e) { log("  sağlık kaydı gönderilemedi:", e.message); }
}

const REUSE = process.env.REUSE !== "0";   // sayfayı yeniden yüklemeden sorgu (yan toplayıcıda denendi, 9 Ara 2026 ana toplayıcıya açıldı)
const REUSE_MAX = 60;              // bu kadar sorguda bir sayfayı tazele
let pageReady = false, pageUses = 0, reuseFails = 0, reuseHits = 0;
const tableSig = () => page.evaluate(() => { const b = document.querySelector("table.b-table tbody"); return b ? b.textContent.replace(/\s+/g, " ").slice(0, 4000) : ""; }).catch(() => "");
async function fillAndSubmit(name, term, mode, reuse) {
  let before = "";
  if (reuse) { before = await tableSig(); reuseHits++; pageUses++; }
  else {
    pageReady = false; pageUses = 1;
    await page.goto(PAGE, { waitUntil: "domcontentloaded" });
  }
  await page.getByRole("button", { name: "Sorgula" }).waitFor();
  const box = page.locator("input.dropdown-toggle").first();
  await box.click(); await box.press("Control+A"); await box.pressSequentially(term, { delay: 40 });
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const option = page.locator(".dropdown-menu.show button.dropdown-item.station").filter({ hasText: new RegExp(`(^|\\s)${esc}\\s*$`) }).first();
  await option.waitFor(); await option.click();
  await page.getByRole("button", { name: mode }).click();
  if (reuse) {
    // sonuç isteğinin cevabını, sonra tablonun değişmesini bekle (sabit bekleme yok)
    const resp = page.waitForResponse(r => ["xhr", "fetch"].includes(r.request().resourceType()) && !/station-pairs|challenges\.cloudflare/.test(r.url()), { timeout: 20000 });
    await page.getByRole("button", { name: "Sorgula" }).click();
    await resp;
    await page.locator("table.b-table").first().waitFor();
    // tablo değişmediyse eski istasyonun sonucunu okumayalım: hata say, tam yüklemeye düş
    await page.waitForFunction(b => { const t = document.querySelector("table.b-table tbody"); return t && t.textContent.replace(/\s+/g, " ").slice(0, 4000) !== b; }, before, { timeout: 3000 })
      .catch(() => { throw new Error("tablo değişmedi"); });
    await page.waitForTimeout(250);
  } else {
    await page.getByRole("button", { name: "Sorgula" }).click();
    await page.locator("table.b-table").first().waitFor();
    await page.waitForLoadState("networkidle").catch(() => {});
    await page.waitForTimeout(600);
    pageReady = true;
  }
}

async function stationRows(browser, name, mode) {
  const key = `${name}|${mode}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 60000) { lastFromCache = true; return hit.rows; }
  lastFromCache = false;
  const wait = MIN_GAP_MS - (Date.now() - lastQueryAt); if (wait > 0) await sleep(wait);
  lastQueryAt = Date.now();
  if (!page) {
    page = await browser.newPage({ locale: "tr-TR", timezoneId: "Europe/Istanbul" });
    page.setDefaultTimeout(25000);
    // görsel, font ve medya indirme: sayfa daha hızlı açılsın, TCDD'ye daha az yük
    await page.route("**/*", r => ["image", "font", "media"].includes(r.request().resourceType()) ? r.abort() : r.continue());
  }
  const term = name.replace(/^İZMİR \(BASMANE\)$/, "BASMANE").replace(/^İSTANBUL\((.+)\)$/, "$1").replace(/ YHT$/, "").replace(/\s*A\.ÇETİNKAYA$/, "").replace(/ GAR$/, "");
  // Sayfa açık ve hazırsa yeniden yüklemeden yalnızca istasyonu değiştir (REUSE). Hata olursa bir kez tam yüklemeyle dene.
  const canReuse = REUSE && pageReady && pageUses < REUSE_MAX && !page.isClosed();
  lastReused = canReuse;
  try { await fillAndSubmit(name, term, mode, canReuse); }
  catch (e) {
    if (!canReuse) throw e;
    reuseFails++; log(`  sayfa yeniden kullanılamadı (${e.message.split("\n")[0]}), tam yükleme`);
    lastReused = false; await fillAndSubmit(name, term, mode, false);
  }
  // tüm satırlar tek sayfada olsun
  const sel = page.locator("select.custom-select:visible").first();
  if (await sel.count() && (await sel.inputValue().catch(() => "")) !== "50") { await sel.selectOption("50").catch(() => {}); await page.waitForTimeout(400); }
  const rows = await page.evaluate(() => {
    const out = {};
    for (const tr of document.querySelectorAll("table.b-table tbody tr")) {
      const c = [...tr.cells].map(x => x.textContent.replace(/\s+/g, " ").trim());
      if (c.length >= 5 && /^\d+$/.test(c[0])) out[c[0]] = c;
    }
    return out;
  });
  cache.set(key, { rows, at: Date.now() });
  log(`  ${name} (${mode}): ${Object.keys(rows).length} tren`);
  return rows;
}

// ---- engel algılama ----
let runOk = 0, consecFail = 0;         // bu turdaki başarılı sorgular, art arda zaman aşımı
function makeQuery(browser, T) {
  let gaveUp = false;                   // erken vazgeçme: bu kontrolde bir sorgu düştüyse kalanları sorma
  return async i => {
    if (gaveUp) return { kind: "skipped" };
    const mode = i === T.LAST ? "Gelen Seferler" : "Giden Seferler";
    let rows, he = null; const q0 = Date.now(), tr = `${T.no} ${T.name}`;
    try { rows = await stationRows(browser, T.stops[i].tcdd, mode); if (!lastFromCache) { he = health(true, { ms: Date.now() - q0, tr: lastReused ? `${tr} (hızlı)` : tr, st: T.stops[i].tcdd }); runOk++; consecFail = 0; } }
    catch (e) {
      gaveUp = true; consecFail++;
      // hangi adımda takıldı? (istasyon listesi mi, sonuç tablosu mu…) teşhis için hata metnine ekle
      const step = (e.message.match(/waiting for (?:locator\('([^']+)'\)|getByRole\(([^)]+)\))/) || []).slice(1).find(Boolean);
      const where = !step ? "" : step.includes("dropdown-item") ? " [istasyon listesi gelmedi]" : step.includes("b-table") ? " [sonuç tablosu gelmedi]" : step.includes("Sorgula") ? " [sayfa açılmadı]" : ` [${step.slice(0, 40)}]`;
      health(false, { ms: Date.now() - q0, tr, st: T.stops[i].tcdd, err: e.message.split("\n")[0] + where });
      log(`  ${T.stops[i].tcdd}: hata (${e.message.split("\n")[0]})`);
      try { await page?.close(); } catch {} page = null; pageReady = false;
      return { kind: "unknown", error: true };
    }
    const row = rows[T.no];
    const res = (() => {
    const { min: nowMin } = istanbulNow(new Date());
    const ago = t => { let d = nowMin - toMin(t); if (d < -720) d += 1440; if (d > 720) d -= 1440; return d; };  // + : geçmişte
    if (!row) {
      // TCDD istasyon listesinden geçmiş trenleri bir süre sonra kaldırıyor: tarifesi geçmişse geçti say
      if (ago(schedAt(T, i)) > 3) { log(`    ${T.no}@${T.stops[i].tcdd}: listede yok, tarifesi geçmiş -> GİTTİ sayıldı`); return { kind: "passed", inferred: true }; }
      log(`    ${T.no}@${T.stops[i].tcdd}: listede yok`); return { kind: "absent" };
    }
    const rowTime = (row[3].match(/\d{1,2}:\d{2}/) || [""])[0].padStart(5, "0");
    // TCDD'nin "Kalkış/Varış Saati" sütunu bazen varışı bazen kalkışı gösteriyor: ikisinden biri tutuyorsa satır doğru
    const okTimes = [schedAt(T, i), T.stops[i].a, T.stops[i].d, T.stops[i].alt].filter(Boolean);
    if (!okTimes.includes(rowTime)) {
      // tarife değişmiş olabilir: satır saati durağın varış ya da kalkışına en çok 20 dk yakınsa TCDD'nin saatini esas al
      const wrap = d => (d > 720 ? d - 1440 : d < -720 ? d + 1440 : d);
      const cands = [T.stops[i].a, T.stops[i].d].filter(Boolean).map(t => wrap(toMin(rowTime) - toMin(t)));
      const d = cands.sort((x, y) => Math.abs(x) - Math.abs(y))[0];
      if (!/^\d{2}:\d{2}$/.test(rowTime) || d == null || Math.abs(d) > 20) { log(`    ${T.no}@${T.stops[i].tcdd}: tutarsız satır ${rowTime}`); return { kind: "unknown" }; }
      const was = schedAt(T, i), dm = (T.stops[i].dm || 0) + d;
      setShift(T, i, dm); noteTT(T, i, dm, was, schedAt(T, i));
    }
    let c = classify(row[4]);
    // Hat sonu dönüşü (Gonçalı, Gümüşgün): satır durağa öbür geçişi gösteriyorsa saati bizim geçişe kaydır.
    // Öbür geçiş daha erkense "GİTTİ" yalnızca o geçişi anlatır, bizim geçiş için bilgi değildir.
    const alt = T.stops[i].alt;
    if (alt && rowTime === alt && ![schedAt(T, i), T.stops[i].a, T.stops[i].d].includes(alt)) {
      let off = toMin(alt) - toMin(schedAt(T, i)); if (off > 720) off -= 1440; if (off < -720) off += 1440;
      if (c.time) c = { ...c, time: fmtMin(toMin(c.time) - off) };
      else if (c.kind === "passed" && off < 0) { log(`    ${T.no}@${T.stops[i].tcdd}: öbür (önceki) geçiş görünüyor`); return { kind: "unknown" }; }
    }
    // "PERONA GİDİNİZ": tren peronda, kalkmak üzere. Tarifedeki saatte bekleniyor say; saati geçtiyse en az şimdiye kadar gecikmiş
    if (c.kind === "unknown" && /PERONA/i.test(String(row[4]).toLocaleUpperCase("tr-TR"))) {
      const sch = schedAt(T, i), late = ago(sch);
      c = { kind: "expected", time: late > 0 ? fmtMin(nowMin) : sch };
    }
    // Son istasyonda vardıktan sonra (Gelen listesi) ve kalkış istasyonunda kalktıktan sonra TCDD saat yerine "-" yazıyor:
    // tarifesi geçmişse tren varmış/kalkmış demektir (varış saati olarak merge son beklenen saati kullanır)
    if (c.kind === "unknown" && (i === T.LAST || i === 0) && String(row[4]).trim() === "-" && ago(schedAt(T, i)) > 0) {
      log(`    ${T.no}@${T.stops[i].tcdd}: "-" ve tarifesi geçmiş -> ${i === 0 ? "kalktı" : "vardı"} sayıldı`); return { kind: "passed", inferred: true };
    }
    // Beklenen saat çoktan geçmişse tren o istasyonu geçmiştir (TCDD bazen "GİTTİ" yazmayı unutuyor)
    if (c.kind === "expected") {
      // Geçmişte kalmış beklenen saat geçiş kanıtı değildir: TCDD rötarı öğrenene kadar tarifedeki saati gösterir
      // (8 Aralık, Doğu Ekspresi 5+ saat geç: Sarıkent/Şefaatli "05:32" gösterip "zamanında geçti" sayılmıştı).
      if (ago(c.time) > 3) { log(`    ${T.no}@${T.stops[i].tcdd}: "${row[4]}" geçmişte, bilgi eski`); return { kind: "unknown", stale: true }; }
    }
    log(`    ${T.no}@${T.stops[i].tcdd}: "${row[4]}" -> ${c.kind}`);
    return c;
    })();
    // sağlık kaydına TCDD'nin gösterdiği satır ve bizim yorumumuz (yönetim panelinde "Okunan" sütunu)
    if (he) {
      const raw = row ? `${(row[3].match(/\d{1,2}:\d{2}/) || [""])[0]} ${String(row[4]).trim()}`.trim() : "listede yok";
      const yorum = res.kind === "passed" ? (res.inferred ? "geçti sayıldı" : "geçti") : res.kind === "expected" ? `bekleniyor ${res.time}` : res.kind === "absent" ? "henüz yok" : res.stale ? "saat geçmiş, bilgi eski" : "bilgi yok";
      he.rd = `${raw} → ${yorum}`;
    }
    return res;
  };
}

const fmtMin = m => { m = ((m % 1440) + 1440) % 1440; return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`; };

// ---- ana akış ----
const LOOP = process.argv.includes("--loop");
const HOP = Number(process.env.HOP || 0);                 // bu tur kaçıncı makine değişimi (saat başı 0'dan başlar)
const MAX_HOPS = Number(process.env.MAX_HOPS || 3);
// sırayla denenecek GitHub makine tipleri (her biri ayrı havuz, farklı IP aralıkları)
const RUNNERS = (process.env.RUNNER_ROTATION || "ubuntu-latest,windows-latest,ubuntu-24.04-arm").split(",");
const BLOCK_START = 3, BLOCK_MID = 5;   // tur başında 3, tur ortasında 5 art arda zaman aşımı = makine engelli
async function requestNewMachine() {
  const token = process.env.GH_TOKEN, repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo || HOP >= MAX_HOPS) return false;
  const cur = process.env.RUNNER_LABEL || RUNNERS[0], next = RUNNERS[(Math.max(0, RUNNERS.indexOf(cur)) + 1) % RUNNERS.length];
  try {
    const r = await fetch(`${process.env.GITHUB_API_URL || "https://api.github.com"}/repos/${repo}/actions/workflows/${process.env.WORKFLOW_FILE || "collect.yml"}/dispatches`, { method: "POST",
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "content-type": "application/json" },
      body: JSON.stringify({ ref: process.env.GITHUB_REF_NAME || "main", inputs: { hop: String(HOP + 1), runner: next } }) });
    log(`yeni makine istendi (${next}, değişim ${HOP + 1}/${MAX_HOPS}): ${r.status}`);
    return r.status === 204 ? next : false;
  } catch (e) { log("yeni makine istenemedi:", e.message); return false; }
}
// Deneyde zamanlayıcıya bağlı kalmamak için: tur süresi dolunca bir sonraki turu toplayıcı kendisi başlatır
// (aynı grupta sıraya girer, bu tur bitince başlar)
async function chainNext() {
  const token = process.env.GH_TOKEN, repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo) return false;
  try {
    const r = await fetch(`${process.env.GITHUB_API_URL || "https://api.github.com"}/repos/${repo}/actions/workflows/${process.env.WORKFLOW_FILE || "collect.yml"}/dispatches`, { method: "POST",
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "content-type": "application/json" },
      body: JSON.stringify({ ref: process.env.GITHUB_REF_NAME || "main", inputs: { hop: "0", runner: process.env.RUNNER_LABEL || RUNNERS[0] } }) });
    log(`sonraki tur istendi: ${r.status}`); return r.status === 204;
  } catch (e) { log("sonraki tur istenemedi:", e.message); return false; }
}
const LOOP_MIN = Number(process.env.LOOP_MIN || 50);   // Actions 180 verir: makine cevap verdiği sürece 3 saat aynı makinede kalınır
const RECHECK_MIN = 30;          // her tren en fazla bu kadar dakikada bir kontrol edilir (rötar bilgisi en çok 30 dk eski)
const AFTER_PASS_MIN = 2;        // TCDD "GİTTİ"yi geçişten 1–2 dk sonra yazıyor

const CHROME = process.env.CHROME_PATH || ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"].find(p => fileExists(p));

// sefer günü + tarifedeki dakika -> mutlak zaman (İstanbul, UTC+3)
const absMs = (service, minFromMidnight) => Date.parse(service + "T00:00:00+03:00") + minFromMidnight * 60000;
// "HH:MM" -> tarifedeki geçişe en yakın gerçek an
function clockNear(hhmm, nearMs) {
  const [h, m] = hhmm.split(":").map(Number), d = new Date(nearMs + 180 * 60000);
  let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), h, m) - 180 * 60000;
  while (t - nearMs > 720 * 60000) t -= 86400000;
  while (nearMs - t > 720 * 60000) t += 86400000;
  return t;
}
const STATE = new Map();         // "trenNo|seferGünü" -> son durum
const fresh = st => st && (st.lastPassedIdx != null || st.nextIdx != null) && Date.now() - Date.parse(st.updatedAt) < 90 * 60000;

// bu sefere ne zaman bakılmalı?
function dueAt(T, service, st) {
  if (!fresh(st)) return 0;                                           // durum yok/eski: hemen tam arama
  if (st.arrived) return Infinity;
  const upd = Date.parse(st.updatedAt);
  // sabit aralık: TCDD'ye yük azalsın; site iki kontrol arasında treni tarife + son rötarla zaten yürütür
  return upd + RECHECK_MIN * 60000;
}

// Konumu bilinen tren için hızlı kontrol: tarife + rötara göre "sıradaki olmalı" istasyonu sor.
// Beklenen saat gelirse rötar oradan çıkar (çoğu kontrol tek sorgu); "geçti" derse bir sonrakine bak (en çok 3).
async function quickCheck(T, query, guess, hi) {
  const obs = new Map(); let n = 0, L = null, R = null;
  for (let i = guess; i <= hi && n < 3; i++) {
    n++; const r = await query(i); obs.set(i, r);
    if (r.kind === "passed") { L = i; continue; }
    if (r.kind === "expected") R = i;
    break;                                   // beklenen bulundu ya da sorgu düştü/atlandı
  }
  const o = R != null ? obs.get(R) : null;
  return { ok: L != null || R != null, lastPassedIdx: L, nextIdx: R, nextExpected: o?.time || null,
    delayMin: o?.time ? delayFrom(o.time, schedAt(T, R)) : null, arrived: L === T.LAST, queries: n,
    observations: [...obs.entries()].sort((a, b) => a[0] - b[0])
      .map(([idx, x]) => ({ idx, station: T.stops[idx].tcdd, sched: schedAt(T, idx), kind: x.kind, time: x.time || null, inferred: false })) };
}

async function check(browser, { T, service, elapsed, delay }) {
  const now = new Date(), key = `${T.no}|${service}`, st = STATE.get(key);
  const { lo, hi } = queryableRange(T, service, now);
  if (lo !== null && blindDay(T, service, istanbulNow(now).ymd)) { log(`${T.no}/${service}: bugünkü durakları TCDD listesinde yok (bugün kalkışı yok), sorgulanmadı`); STATE.set(key, { ...(st || {}), skipUntil: Date.now() + 60 * 60000 }); return; }
  if (lo === null) { log(`${T.no}/${service}: bugün listelenen istasyonu yok, atlandı`); STATE.set(key, { ...(st || {}), updatedAt: now.toISOString(), skipUntil: Date.now() + 30 * 60000 }); return; }
  const known = fresh(st) && st.nextIdx != null;
  const start = Math.max(lo, Math.min(hi, known ? st.nextIdx : estimateIndex(T, elapsed, delay)));
  log(`${T.no} ${T.name} ${T.from}→${T.to} [${service}] ${known ? "sıradaki" : "tahmini"}: ${T.stops[start].tcdd}`);
  // konum biliniyorsa önceki "geçti" istasyonları geçilmiş say (tren geri gitmez): çoğu kontrol tek sorguda biter
  const lo2 = known && Number.isInteger(st.lastPassedIdx) ? Math.min(hi, Math.max(lo, st.lastPassedIdx + 1)) : lo;
  // aramaya trenin tarife + rötara göre şu an olması gereken yerden başla (30 dk'da 1–3 istasyon ilerlemiş olabilir)
  const guess = known ? Math.max(lo2, Math.min(hi, estimateIndex(T, elapsed, delay))) : start;
  const r = known ? await quickCheck(T, makeQuery(browser, T), guess, hi) : await findBoundary(T, makeQuery(browser, T), start, lo, hi, 5);
  if (known && r.lastPassedIdx == null && Number.isInteger(st.lastPassedIdx)) r.lastPassedIdx = st.lastPassedIdx;   // eski "geçti" hâlâ geçerli
  const s = {
    trainNo: T.no, slug: T.slug, service, updatedAt: new Date().toISOString(), ok: r.ok,
    lastPassedIdx: r.lastPassedIdx, nextIdx: r.nextIdx,
    lastPassed: r.lastPassedIdx != null ? T.stops[r.lastPassedIdx].tcdd : null,
    next: r.nextIdx != null ? T.stops[r.nextIdx].tcdd : null,
    nextExpected: r.nextExpected, delayMin: r.delayMin,
    lastDelay: Number.isFinite(r.delayMin) ? r.delayMin : (st && Number.isFinite(st.lastDelay) ? st.lastDelay : null),
    arrived: r.arrived, queries: r.queries,
    obs: r.observations.filter(o => o.kind === "passed" || o.kind === "expected")
      .map(o => ({ idx: o.idx, sched: o.sched, kind: o.kind, time: o.time, inferred: o.inferred })),
  };
  log(`  -> geçti: ${s.lastPassed ?? "-"} | sıradaki: ${s.next ?? "-"} ${s.nextExpected ?? ""} | rötar: ${s.delayMin ?? "?"} | ${r.queries} sorgu`);
  if (!r.ok) { STATE.set(key, { ...(st || {}), skipUntil: Date.now() + 10 * 60000 }); return; }
  if (!Number.isFinite(s.delayMin) && st && Number.isFinite(st.delayMin)) s.delayMin = st.delayMin;  // yeni bilgi yoksa eski rötar
  STATE.set(key, s);
  // olay listesi (gölge): bu bilgiyle sıradaki varışlar ne zaman sorgulanırdı? (sorgu atılmaz)
  try { for (const e of planEvents(T, service, s)) SHADOW.push({ tn: T.no, svc: service, ...e, made: Date.now() }); } catch (e) { log("  gölge plan hatası:", e.message); }
  if (!DRY && SITE && SECRET) {
    try {
      const res = await fetch(SITE + "/api/push", { method: "POST", headers: { "content-type": "application/json", "x-push-secret": SECRET }, body: JSON.stringify({ statuses: [s] }) });
      log(`  siteye gönderildi: ${res.status}`);
      if (!res.ok) health(false, { tr: `${T.no} ${T.name}`, st: "(siteye gönderim)", err: `HTTP ${res.status}` });
    } catch (e) { log("  siteye gönderilemedi:", e.message); health(false, { tr: `${T.no} ${T.name}`, st: "(siteye gönderim)", err: e.message }); }
  }
}

// =====================================================================================================
// OLAY LİSTESİ YÖNTEMİ (varsayılan). Sonuçlar siteye canlı durum olarak gider (/api/push).
// 4–10 Aralık 2026'da eski yöntemle yan yana denendi (deney 1–3); deney 3 sürümü kalıcı oldu.
// Her tren için sıradaki istasyon varışı bir olaydır; varıştan biraz önce (planEvents) o istasyon sorgulanır.
//   beklenen saat  -> uzaksa o saatin 5 dk öncesine yeniden kur; yakınsa sıradaki istasyona geç
//   geçti / yok    -> olay kaçmış: sıradaki istasyonu hemen sor (bir adım ileri)
//   hata           -> 2 dk sonra aynı yeri tekrar dene
//   arka arkaya 2 boş sonuç -> tarife + son rötarla ilerle, sıradaki doğal olayı bekle
// =====================================================================================================
async function runEvents(browser) {
  const ES = new Map();                       // "trenNo|sefer" -> durum
  await loadTT();
  for (const [k, v] of Object.entries(await previousStatus())) ES.set(k, { saved: v });   // sitedeki son durumlar (önceki turdan)
  let refreshedAt = 0, services = [];
  const pushExp = async (x, extra) => {
    const nx = x.next > x.T.LAST ? null : x.next;
    const s = { trainNo: x.T.no, slug: x.T.slug, service: x.service, updatedAt: new Date().toISOString(), ok: true,
      lastPassedIdx: x.last, nextIdx: nx, lastPassed: x.last != null ? x.T.stops[x.last].tcdd : null, next: nx != null ? x.T.stops[nx].tcdd : null,
      nextExpected: x.e[x.next] || null, delayMin: x.delay, lastDelay: x.delay, arrived: !!x.arrived, queries: x.q, obs: extra };
    // değişmeyen durum 10 dk içinde yeniden gönderilmez (istek sınırı: günde 100 bin)
    const sig = JSON.stringify({ ...s, updatedAt: 0, queries: 0 });
    if (x.pushSig === sig && Date.now() - x.pushAt < 10 * 60000) return true;
    x.pushSig = sig; x.pushAt = Date.now();
    if (DRY || !SITE || !SECRET) return true;
    try {
      const res = await fetch(SITE + "/api/push", { method: "POST", headers: { "content-type": "application/json", "x-push-secret": SECRET }, body: JSON.stringify({ statuses: [s] }) });
      if (!res.ok) health(false, { tr: `${x.T.no} ${x.T.name}`, st: "(siteye gönderim)", err: `HTTP ${res.status}` });
    } catch (e) { log("  siteye gönderilemedi:", e.message); health(false, { tr: `${x.T.no} ${x.T.name}`, st: "(siteye gönderim)", err: e.message }); }
    return true;
  };
  const pushEnded = async (T, svc, saved) => {
    const x = ES.get(`${T.no}|${svc}`), base = saved || (x && x.T ? { lastPassedIdx: x.last, nextIdx: x.next > T.LAST ? null : x.next,
      lastPassed: x.last != null ? T.stops[x.last].tcdd : null, next: x.next != null && x.next <= T.LAST ? T.stops[x.next].tcdd : null,
      nextExpected: x.e[x.next] || null, delayMin: x.delay, queries: x.q } : {});
    const s = { ...base, trainNo: T.no, slug: T.slug, service: svc, updatedAt: new Date().toISOString(), ok: true, arrived: false, ended: true };
    delete s.hist; delete s.obs;
    if (DRY || !SITE || !SECRET) return true;
    try { const r = await fetch(SITE + "/api/push", { method: "POST", headers: { "content-type": "application/json", "x-push-secret": SECRET }, body: JSON.stringify({ statuses: [s] }) }); return r.ok; }
    catch (e) { log("  siteye gönderilemedi:", e.message); return false; }
  };
  // sıradaki açık istasyona geç: önce tarifeye göre, rötar varsa bir de rötar kadar kaydırılmış saatte bak
  const toStation = (x, i, now) => {
    if (x.arrived) { x.due = Infinity; return; }
    const n = i == null ? null : nextOpen(x.T, x.service, Math.max(0, i));
    if (n == null) { x.target = null; x.due = Infinity; return; }
    x.target = n; x.phase = "lead";
    let c = stationChecks(x.T, x.service, n, x.delay); while (c.length > 1 && c[1] <= now) c.shift();
    x.due = midOr(now, c[0]); if (x.due === c[0] || x.due <= now) { x.due = Math.max(now, c.shift()); } x.checks = c;
  };
  // sıradaki sorgu uzaksa (> MID_GAP) arada bir kez bak: TCDD o durağın tahmini saatini tren ilerledikçe günceller
  const midOr = (now, t) => (t - now > MID_GAP * 60000 ? now + (t - now) / 2 : t);
  const stErr = {};                            // bu turda durağa özgü hata sayısı (makine engeliyle karışmasın diye yalnızca başka sorgular çalışırken sayılır)
  const replan = (x, now) => toStation(x, x.next, now);
  let ended = false;                          // makine değişti: zincirleme yok (yeni makine turu devralır)
  log("olay listesi yöntemi başladı");
  health(true, { st: "(tur başladı)", tr: `olay listesi · ${MACHINE?.label || "?"}${HOP ? " · değişim " + HOP : ""}` }); await flushHealth();
  while (Date.now() < deadline) {
    // makine engelli mi? Döngü başında bakılır: yer bulma başarısız olunca aşağıdaki "continue" kontrolü atlıyordu
    await flushHealth();
    if (consecFail >= BLOCK_MID || (runOk === 0 && consecFail >= BLOCK_START)) {
      const next = await requestNewMachine();
      log(next ? `bu makine TCDD'ye ulaşamıyor; ${next} makinesine geçiliyor` : "makine değişim hakkı bitti");
      health(false, { st: next ? "(makine engelli)" : "(tur durdu)", tr: next ? `yeni makine: ${next}` : "makine değişim hakkı bitti", err: `${consecFail} art arda zaman aşımı` }); await flushHealth();
      ended = !!next; break;
    }
    const now = Date.now();
    if (now - refreshedAt > 5 * 60000) {        // aktif seferler ve yönetimde açık trenler 5 dk'da bir yenilenir
      refreshedAt = now;
      const en = await enabledSlugs();
      services = activeServices(new Date(), Object.fromEntries([...ES].map(([k, v]) => { const b = v.T ? v : (v.saved || {});
        return [k, { arrived: !!(b.arrived || b.ended), delayMin: v.T ? v.delay : b.delayMin }]; }))).filter(x => !en || en.has(x.T.slug));
      // Takip penceresi (tarife + rötar + 60 dk) dolduğu hâlde "varmadı" kalan seferler kapatılır. Eskiden son kayıt
      // "yolda" kalıyor, durum listesinde günlerce (ör. 22010, 6 Ara) rötarlı görünüyordu. "arrived" değil "ended"
      // yazılır: varış görülmedi, istasyon geçmişine tahmini saat eklenmez.
      const act = new Set(services.map(sv => `${sv.T.no}|${sv.service}`));
      for (const [key, x] of ES) {
        const b = x.T ? x : x.saved; if (!b || x.closed || b.arrived || b.ended || act.has(key)) continue;
        const [tn, svc] = key.split("|"), T = x.T || TRAINS.find(t => t.no === tn); if (!T) continue;
        const d = Math.max(0, Number.isFinite(x.T ? x.delay : b.delayMin) ? (x.T ? x.delay : b.delayMin) : 0);
        if ((now - absMs(svc, T.DEP)) / 60000 - d <= T.TOTAL + 60) continue;   // henüz bitmedi (kapalı tren ya da başlamamış)
        x.closed = true; if (x.T) x.due = Infinity;
        if (await pushEnded(T, svc, x.T ? null : b)) log(`[olay] ${T.no} [${svc}] takip süresi doldu, sefer kapatıldı`);
      }
      for (const sv of services) {
        const key = `${sv.T.no}|${sv.service}`, cur = ES.get(key);
        if (cur && cur.T) continue;
        const sv0 = cur?.saved;                  // sitedeki son durum (önceki turdan)
        const x = { T: sv.T, service: sv.service, e: {}, q: 0, empty: 0, err: 0, arrived: !!(sv0?.arrived || sv0?.ended),
          last: Number.isInteger(sv0?.lastPassedIdx) ? sv0.lastPassedIdx : null,
          next: Number.isInteger(sv0?.nextIdx) ? sv0.nextIdx : null, delay: Number.isFinite(sv0?.delayMin) ? sv0.delayMin : 0,
          fresh: sv0 && Date.now() - Date.parse(sv0.updatedAt) < 90 * 60000 };
        if (!x.fresh || x.next == null) { x.locate = true; x.due = now; } else replan(x, now);
        ES.set(key, x);
      }
    }
    const list = [...ES.values()].filter(x => x.T && !x.arrived && x.due !== Infinity).sort((a, b) => a.due - b.due);
    const x = list[0];
    if (!x || x.due > Date.now()) { await sleep(Math.max(5000, Math.min(60000, (x ? x.due : Date.now() + 60000) - Date.now()))); continue; }
    const T = x.T, query = makeQuery(browser, T);
    // güvenlik ağı 2: bir tren 2 dakikada 10'dan fazla kez işlenirse 5 dk bekletilir. İki durak arasında gidip gelen
    // (A,B,A,B…) döngüler 60 sn kuralına takılmıyordu; önbellekten anında dönen sorgularla 13 Ara 2026'da tek trende
    // milyonlarca tur atıldı ve diğer trenler sıra bulamayıp "Tahmini"ye düştü.
    { const t = Date.now(); x.turns = (x.turns || []).filter(v => t - v < 120000); x.turns.push(t);
      if (x.turns.length > 10) { x.due = t + 5 * 60000; x.turns = []; x.spins = (x.spins || 0) + 1;
        log(`  [olay] ${T.no} [${x.service}] döngüye girdi (${x.spins}. kez), 5 dk bekletiliyor · hedef ${x.target ?? x.next}, sıradaki ${x.next}`);
        health(false, { st: "(döngü)", tr: `${T.no} ${T.name}`, err: `2 dk'da 10+ tur; hedef ${T.stops[x.target ?? x.next]?.tcdd || "?"}, sıradaki ${T.stops[x.next]?.tcdd || "?"}` });
        continue; } }
    try {
      if (x.locate) {                           // konum bilinmiyor: bir kez ara (en çok 5 sorgu), sonra olay listesine dön
        const { lo, hi } = queryableRange(T, x.service, new Date());
        if (lo === null || blindDay(T, x.service, istanbulNow().ymd)) { x.due = Date.now() + 30 * 60000; continue; }
        const el = (Date.now() - absMs(x.service, T.DEP)) / 60000, start = Math.max(lo, Math.min(hi, estimateIndex(T, el, x.delay)));
        log(`[olay] ${T.no} ${T.name} [${x.service}] konum aranıyor: ${T.stops[start].tcdd}`);
        const r = await findBoundary(T, query, start, lo, hi, 5); x.q += r.queries;
        if (!r.ok) {
          // Bu aralıkta TCDD bilgi vermiyor ("-" ya da boş). Eskiden aynı 5 durak 10 dk'da bir yeniden soruluyordu
          // (7 Aralık, Güney Ekspresi: Çerikli–Kayaş arası 1 saatte ~30 boş sorgu). Önce son durağın tahminine bak:
          // TCDD varış tahminini çoğu zaman orada verir. Rötarla konumu tahmin edip olay listesine dön.
          x.err++;
          const rl = T.LAST > hi ? null : await query(T.LAST); if (rl) x.q++;
          if (rl && rl.kind === "expected" && rl.time) {
            x.delay = Math.max(0, delayFrom(rl.time, schedAt(T, T.LAST))); x.e[T.LAST] = rl.time;
            x.locate = false; x.next = Math.max(x.next ?? 0, Math.min(T.LAST, estimateIndex(T, el, x.delay)));
            log(`  aralıkta bilgi yok; son durak tahmini ${rl.time} (rötar ${x.delay}), konum tarifeden: ${T.stops[x.next].tcdd}`);
            if (!await pushExp(x, [{ idx: T.LAST, sched: schedAt(T, T.LAST), kind: "expected", time: rl.time }])) break;
            replan(x, Date.now()); continue;
          }
          x.due = Date.now() + 30 * 60000; continue;   // hiç bilgi yok: aynı yeri hemen yeniden sorma
        }
        x.locate = false; x.last = r.lastPassedIdx; x.next = r.nextIdx ?? (r.lastPassedIdx != null ? r.lastPassedIdx + 1 : start);
        if (Number.isFinite(r.delayMin)) x.delay = Math.max(0, r.delayMin);
        if (r.nextExpected && r.nextIdx != null) x.e[r.nextIdx] = r.nextExpected;
        // Beklenen saat görülen durak, ancak hemen önceki durak "geçti" ise sıradaki duraktır. Arada bilgi vermeyen
        // duraklar varsa tren onların gerisinde olabilir (8 Aralık, Doğu Ekspresi: Kars'ın tahmini görülünce konum
        // Kars'a atladı; Horasan–Sarıkamış hiç sorulmadı, oysa Topdağı'nda 20:00 bekleniyordu). Konum, bulunan
        // rötarla tarifeden tahmin edilir ve aradaki duraklar sırayla sorulur.
        if (r.nextIdx != null && (r.lastPassedIdx == null || r.nextIdx - r.lastPassedIdx > 1)) {
          const floor = r.lastPassedIdx != null ? r.lastPassedIdx + 1 : (lo ?? 0);
          x.next = Math.max(floor, Math.min(r.nextIdx, estimateIndex(T, el, x.delay)));
        }
        x.arrived = !!r.arrived || x.next > T.LAST;
        const obs = r.observations.filter(o => o.kind === "passed" || o.kind === "expected").map(o => ({ idx: o.idx, sched: o.sched, kind: o.kind, time: o.time, inferred: o.inferred }));
        if (!await pushExp(x, obs)) break; replan(x, Date.now()); continue;
      }
      const i = x.target ?? x.next;
      // güvenlik ağı: aynı durak 60 sn içinde yeniden sorulmaz (önbellek zaten aynı sonucu döner; döngüyü keser)
      if (x.lastI === i && Date.now() - x.lastAt < 60000) { x.due = x.lastAt + 60000; x.loops = (x.loops || 0) + 1;
        if (x.loops === 1 || x.loops % 50 === 0) log(`  [olay] ${T.no}: ${T.stops[i].tcdd} 60 sn içinde yeniden hedeflendi (${x.loops}), bekletiliyor`); continue; }
      x.lastI = i; x.lastAt = Date.now();
      log(`[olay] ${T.no} ${T.name} [${x.service}] ${T.stops[i].tcdd} (rötar ${x.delay})`);
      const okBefore = runOk, r = await query(i); x.q++;
      const sch = schedAt(T, i), obs = [], now2 = Date.now();
      // burada bilgi yok: sıradaki durağı TARİFEDEKİ saatinde sor (hemen sormak zinciri son durağa kadar atlatıyordu);
      // son durak varıştan önce sorulmaz, varıştan 3 saat sonra hâlâ bilgi yoksa bırakılır
      const skipAhead = () => {
        const n = i < T.LAST ? nextOpen(T, x.service, i + 1) : null;
        if (n != null) { toStation(x, i + 1, now2); return; }
        const arr = stationChecks(T, x.service, T.LAST, x.delay).at(-1) + (LEAD_MIN + 5) * 60000;
        if (now2 > arr + 3 * 3600e3) { x.arrived = true; x.due = Infinity; log("  son durakta bilgi yok, sefer bırakıldı"); return; }
        x.target = T.LAST; x.checks = []; x.due = Math.max(now2 + 10 * 60000, arr);
      };
      if (r.kind === "expected" && r.time) {
        x.empty = 0; x.err = 0; x.e[i] = r.time; x.delay = Math.max(0, delayFrom(r.time, sch));
        obs.push({ idx: i, sched: sch, kind: "expected", time: r.time });
        const eAt = clockNear(r.time, now2), left = (eAt - now2) / 60000;
        x.checks = [];                                    // TCDD saati verdi; kaydırılmış ek kontrol gereksiz
        // İleri bir durağın beklenen saati, aradaki durakların geçildiğini göstermez (her durak gelecek trenleri listeler).
        // Eskiden aradakiler "geçti" sayılıp konum o durağa atlatılıyordu: rötar son durağa yığılıyor, önceki duraklar
        // "zamanında" görünüyordu. Artık yalnızca rötar güncellenir; sıradaki durak bu rötarla yeniden sorulur.
        // x.next sorgulanamıyorsa (engelli durak / gece yarısı sonrası bilgi yok) hedef zaten ilk açık duraktır; onu sıradaki
        // say. Eskiden burada toStation(x.next) aynı durağı "hemen" yeniden hedefliyordu: önbellekten anında dönen sorgu +
        // siteye gönderim sonsuz döngüye giriyordu (11 Ara 2026: saniyede ~3 gönderim, günlük istek sınırının %75'i).
        // Geri dönüş her (i, sıradaki) çifti için bir kez yapılır: arada bilgi vermeyen ("-") durak varsa geri dönülen
        // durak boş çıkıp yine i'ye atlatıyordu; A→B→A→B döngüsü (13 Ara, 52019: günde milyonlarca tur).
        if (i > x.next && i !== nextOpen(T, x.service, x.next) && x.backKey !== `${i}:${x.next}`) { x.backKey = `${i}:${x.next}`; toStation(x, x.next, now2); }
        else if (left > LEAD_MIN + 10) { x.target = i; x.due = midOr(now2, eAt - LEAD_MIN * 60000); }   // uzak: yaklaşınca (çok uzaksa arada da) tekrar sor
        else if (i >= T.LAST) { x.target = i; x.due = Math.max(now2 + 60000, eAt + 5 * 60000); }  // son durak: vardı mı
        else toStation(x, i + 1, now2);                                                             // yakın: sıradaki durağa geç
      } else if (r.kind === "passed" || r.kind === "absent") {
        if (r.kind === "passed") { obs.push({ idx: i, sched: sch, kind: "passed", inferred: !!r.inferred }); x.last = i; x.empty = 0; }
        else x.empty++;
        if (x.empty > 2) { x.empty = 0; x.next = Math.max(x.next, estimateIndex(T, (now2 - absMs(x.service, T.DEP)) / 60000, x.delay)); replan(x, now2); log("  iki boş sonuç: tarife + rötarla ilerleniyor"); }
        else if (i >= T.LAST) { if (r.kind === "passed") { x.arrived = true; x.due = Infinity; } else { x.due = now2 + 5 * 60000; } }
        else if (x.checks && x.checks.length && r.kind !== "passed") { x.due = Math.max(now2, x.checks.shift()); }
        else { x.next = r.kind === "passed" ? i + 1 : x.next; x.checks = []; x.target = nextOpen(T, x.service, i + 1); x.due = x.target == null ? Infinity : now2; }   // olay kaçtı: bir adım ileri, hemen sor
      } else if (r.error) {
        // başka sorgular çalışırken bu durak hata verdiyse durağa özgü say; iki kez olunca bu tur boyunca atla
        const nm = T.stops[i].tcdd;
        if (okBefore > 0 && consecFail <= 1) stErr[nm] = (stErr[nm] || 0) + 1;
        if (stErr[nm] >= 2) { BAD_STATIONS.add(nm); log(`  ${nm}: sorgulanamıyor, bu tur atlanacak`); skipAhead(); }
        else { x.err++; x.due = now2 + (x.err > 3 ? 10 : 2) * 60000; }
      } else if (r.stale && ((x.stale ||= {})[i] || 0) < 3) {
        // saati geçmiş beklenen değer: tren gecikmeli olabilir, TCDD saati birazdan güncelleyebilir. Hemen geçmek yerine
        // aynı durak 12 dk arayla en fazla 3 kez daha sorulur (gerçek saat ya da GİTTİ yakalanır), sonra ilerlenir.
        x.stale[i] = (x.stale[i] || 0) + 1; x.target = i; x.checks = []; x.due = now2 + 12 * 60000;
        log(`  ${T.stops[i].tcdd}: bilgi eski, ${x.stale[i]}. tekrar 12 dk sonra`);
      } else {                                  // "-" ya da tutarsız satır: burada bilgi yok, sıradaki durağa geç
        skipAhead();
      }
      if (obs.length && !await pushExp(x, obs)) break;
    } catch (e) { log(`  [olay] ${T.no}: beklenmeyen hata ${e.message}`); health(false, { tr: `${T.no} ${T.name}`, err: "olay: " + e.message }); x.due = Date.now() + 5 * 60000; }
  }
  if (!ended) await chainNext();               // süre doldu (ya da değişim hakkı bitti): bir sonraki tur sıraya girsin
}

// ---- Yan bilgi toplama (MODE=side, side.yml): TCDD'nin rötarı nasıl ve ne zaman yansıttığını incelemek için ----
// Günde bir tren: her gün kalkan, rötarı 30 dk'yı geçmiş ve son üç durağa gelmemiş bir sefer seçilir. Trenin önündeki
// 4 durak, tarifeli geçiş saatinden başlayarak GİTTİ görülene (en çok 6 saat) kadar 15 dk'da bir sorgulanır. Her sorguda
// o durakta listelenen bütün trenlerin satırı ham haliyle kaydedilir (side_obs). Ana toplayıcıyı etkilemez.
const SIDE = { minDelay: 30, window: 4, every: 15 * 60000, span: 6 * 3600e3, tailSkip: 3 };
async function sideApi(body) {
  if (DRY || !SITE || !SECRET) return {};
  try { const r = await fetch(SITE + "/api/side", { method: body ? "POST" : "GET", headers: { "content-type": "application/json", "x-push-secret": SECRET }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return r.ok ? await r.json() : {}; } catch (e) { log("  yan bilgi gönderilemedi:", e.message); return {}; }
}
// Ana toplayıcının konumu geride kalabilir (gece yarısı sonrası bilgi yok vb.): tarife + rötar tahmini taban alınır.
const sidePos = (T, svc, v) => Math.max(Number.isInteger(v.nextIdx) ? v.nextIdx : 0,
  estimateIndex(T, (Date.now() - absMs(svc, T.DEP)) / 60000, Number.isFinite(v.delayMin) ? v.delayMin : 0));
async function runSide(browser) {
  const { TRAINS } = await import("./logic.mjs");
  let pick = (await sideApi()).pick || null;
  const lastQ = {}, gone = new Set(), absent = {};
  let sideOk = 0, sideFail = 0, sideMoved = false;   // bu makinede hiç başarı yokken art arda hata: makine TCDD'ye ulaşamıyor, başka makineye geç
  health(true, { st: "(tur başladı)", tr: `yan bilgi · ${MACHINE?.label || "?"}` }); await flushHealth();
  while (Date.now() < deadline) {
    const today = istanbulNow().ymd, st = await previousStatus();
    if (!pick || pick.day !== today) {
      // aday: her gün kalkan, rötarı ≥30, varmamış, sıradaki durağı son üç durak arasında olmayan
      const cand = Object.entries(st).map(([key, v]) => { const [tn, svc] = key.split("|"); return { key, v, svc, T: TRAINS.find(t => t.no === tn) }; })
        .filter(c => c.T && !c.T.wd && !c.v.arrived && !c.v.ended && Number.isFinite(c.v.delayMin) && c.v.delayMin >= SIDE.minDelay
          && Date.now() - Date.parse(c.v.updatedAt) < 90 * 60000                     // ana toplayıcı hâlâ izliyor (eski kayıt değil)
          && (c.pos = sidePos(c.T, c.svc, c.v)) <= c.T.LAST - SIDE.tailSkip)
        .sort((a, b) => (b.T.LAST - b.pos) - (a.T.LAST - a.pos));   // en uzun yolu kalan
      if (!cand.length) { await sleep(10 * 60000); continue; }
      pick = { day: today, key: cand[0].key, delay: cand[0].v.delayMin, from: cand[0].pos };
      log(`[yan] bugünün treni: ${cand[0].T.no} ${cand[0].T.name} [${cand[0].svc}] rötar ${pick.delay}, ${cand[0].T.stops[pick.from].tcdd}'dan itibaren`);
      await sideApi({ pick });
    }
    if (pick.done) { await sleep(Math.min(30 * 60000, Math.max(0, deadline - Date.now()))); continue; }   // bugünkü iş bitti
    const [tn, svc] = pick.key.split("|"), T = TRAINS.find(t => t.no === tn), v = st[pick.key];
    if (!T || !v || v.arrived || v.ended || Date.now() - Date.parse(v.updatedAt) > 3 * 3600e3 || (!pick.n && sidePos(T, svc, v) > T.LAST - SIDE.tailSkip)) {
      // hiç sorgu yapılmadan geçersiz kaldıysa (eski kayıt) yeniden seç; yapıldıysa bugünkü iş bitti
      if (!pick.n) { log("[yan] seçilen sefer geçersiz, yeniden seçiliyor"); pick = null; continue; }
      pick.done = true; await sideApi({ pick }); log("[yan] tren vardı, bugünlük bitti"); continue; }
    // pencere: henüz GİTTİ görmediğimiz ilk durak (ana toplayıcının konumu daha gerideyse oradan) ve sonraki 3 durak
    // pencere: başlangıç durağından itibaren henüz "bitmemiş" ilk 4 durak. Durak, tren o durağın listesinden düşünce
    // (art arda 2 sorguda listede yok), GİTTİ/GELDİ görülünce ya da tarifeden 6 saat sonra biter. Eskiden pencere
    // tahmini rötara göre ileri kayıyordu; rötar büyüyünce duraklar tren geçmeden bırakılıyordu (11 Ara, 92009).
    let base = Math.min(pick.from, T.LAST);
    while (gone.has(base) && base < T.LAST) base++;
    const win = []; for (let i = base; i <= T.LAST && win.length < SIDE.window; i++) if (!gone.has(i) && !BAD_STATIONS.has(T.stops[i].tcdd)) win.push(i);
    if (!win.length) { if (!pick.n) { pick = null; continue; } pick.done = true; await sideApi({ pick }); log("[yan] izlenecek durak kalmadı, bugünlük bitti"); continue; }
    const now = Date.now(); let nextDue = now + 5 * 60000, did = false, dropped = false;
    for (const i of win) {
      if (Date.now() > deadline) break;
      const sch = absMs(svc, T.DEP + T.st[i].dep);
      if (now < sch) { nextDue = Math.min(nextDue, sch); continue; }                 // tarifeli saat gelmedi
      if (now > sch + Math.max(0, pick.delay || 0) * 60000 + SIDE.span) { gone.add(i); dropped = true; continue; }                            // 6 saat doldu, bırak
      if (lastQ[i] && now - lastQ[i] < SIDE.every) { nextDue = Math.min(nextDue, lastQ[i] + SIDE.every); continue; }
      const mode = i === T.LAST ? "Gelen Seferler" : "Giden Seferler", q0 = Date.now();
      try {
        const rows = await stationRows(browser, T.stops[i].tcdd, mode); lastQ[i] = Date.now(); did = true; sideOk++; sideFail = 0;
        const ts = Date.now(), out = Object.values(rows).map(c => ({ ts, st: T.stops[i].tcdd, tn: c[0], t: (String(c[3]).match(/\d{1,2}:\d{2}/) || [""])[0], v: String(c[4]).trim().slice(0, 30), f: c[0] === T.no ? 1 : 0, svc: c[0] === T.no ? svc : null, idx: c[0] === T.no ? i : null }));
        const me = rows[T.no], rd = me ? `${(String(me[3]).match(/\d{1,2}:\d{2}/) || [""])[0]} ${String(me[4]).trim()}` : "listede yok";
        // tren listede yoksa bu da kaydedilir: "-" kaybolduğu an trenin geçtiği aralığı gösterebilir
        if (!me && out.length) out.push({ ts, st: T.stops[i].tcdd, tn: T.no, t: (m => `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`)(T.DEP + T.st[i].dep), v: "listede yok", f: 1, svc, idx: i });
        if (me) absent[i] = 0; else if (out.length && (absent[i] = (absent[i] || 0) + 1) >= 2) gone.add(i);
        if (!lastFromCache) health(true, { ms: Date.now() - q0, st: T.stops[i].tcdd, tr: `${T.no} ${T.name} (yan${lastReused ? ", hızlı" : ""})`, rd });
        if (me && /GİTTİ|GELDİ/i.test(me[4])) gone.add(i);
        log(`[yan] ${T.stops[i].tcdd}: ${rd} (${out.length} satır)`);
        if (out.length) await sideApi({ rows: out });
        if (!pick.n) { pick.n = 1; await sideApi({ pick }); }
      } catch (e) { lastQ[i] = Date.now(); sideFail++; health(false, { ms: Date.now() - q0, st: T.stops[i].tcdd, tr: `${T.no} ${T.name} (yan)`, err: e.message.slice(0, 120) }); }
      if (!sideOk && sideFail >= 3) break;
      await flushHealth();
      nextDue = Math.min(nextDue, (lastQ[i] || now) + SIDE.every);
    }
    if (!sideOk && sideFail >= 3) {
      // ana toplayıcıdaki gibi makine tipi değiştirilir (ubuntu → windows → arm); değişim hakkı sınırlı, sonsuz döngü olmaz
      sideMoved = await requestNewMachine();
      log(`[yan] bu makine TCDD'yi sorgulayamıyor (${sideFail} hata)${sideMoved ? `, ${sideMoved} makinesine geçiliyor` : ", değişim hakkı bitti"}`);
      health(false, { st: sideMoved ? "(makine engelli)" : "(tur durdu)", tr: `yan bilgi${sideMoved ? " → " + sideMoved : ""}`, err: `${sideFail} art arda hata` }); await flushHealth(); break; }
    if (!did && !dropped) await sleep(Math.max(30000, Math.min(nextDue - Date.now(), 10 * 60000, deadline - Date.now())));
  }
  log(`yan tur bitti: hızlı sorgu ${reuseHits}, tam yüklemeye düşen ${reuseFails}`);
  // makine sorgulayamadıysa hemen zincirleme: saatlik tetik en geç bir saat içinde yeni makinede başlatır (sonsuz döngü olmasın)
  if (sideOk || sideFail < 3) await chainNext();   // engelli makinede: yeni makine zaten istendi (ya da hak bitti, saatlik tetik bekler)
}

const browser = await chromium.launch({ args: ["--no-sandbox"], ...(CHROME ? { executablePath: CHROME } : {}) });
const t0 = Date.now(), deadline = t0 + LOOP_MIN * 60000;
let enabled = null, enabledAt = 0, queriesAtStart = 0, pausedUntil = 0;
MACHINE = await machineInfo().catch(() => null);
if (MACHINE) log(`makine: ${MACHINE.label} · ${MACHINE.os} · ${MACHINE.cpu || "?"} (${MACHINE.cores || "?"} çekirdek, ${MACHINE.mem || "?"} GB) · ${MACHINE.ip || "?"} · ${MACHINE.colo || "?"}${MACHINE.region ? " · " + MACHINE.region : ""} · değişim ${HOP}`);
try {
  if (MODE === "side") { await runSide(browser); } else if (MODE === "event") { await runEvents(browser); } else {
  for (const [k, v] of Object.entries(await previousStatus())) STATE.set(k, v);
  let firstRound = true;
  while (true) {
    if (Date.now() - enabledAt > 5 * 60000) { enabled = await enabledSlugs(); enabledAt = Date.now(); }
    const prevObj = Object.fromEntries(STATE);
    const services = activeServices(new Date(), prevObj).filter(x => !enabled || enabled.has(x.T.slug));
    const now = Date.now();
    const plan = services.map(x => { const st = STATE.get(`${x.T.no}|${x.service}`);
      const due = st && st.skipUntil > now ? st.skipUntil : dueAt(x.T, x.service, st);
      return { x, due: LOOP ? due : 0 }; }).sort((a, b) => a.due - b.due);
    if (firstRound) { log(`${services.length} aktif sefer`); firstRound = false; health(true, { st: "(tur başladı)", tr: `${services.length} aktif sefer · ${MACHINE?.label || "?"}${HOP ? " · değişim " + HOP : ""}` }); await flushHealth(); }
    const todo = plan.filter(p => p.due <= now);
    let hopped = false;
    for (const { x } of todo) {
      if (LOOP && Date.now() > deadline) break;
      if (Date.now() < pausedUntil) break;
      try { await check(browser, x); } catch (e) { log(`  ${x.T.no}: beklenmeyen hata ${e.message}`); health(false, { tr: `${x.T.no} ${x.T.name}`, err: "beklenmeyen: " + e.message }); }
      await flushHealth();
      // makine engelli mi? (tur başında hiç başarı yokken 3, sonradan 5 art arda zaman aşımı)
      if (LOOP && (consecFail >= BLOCK_MID || (runOk === 0 && consecFail >= BLOCK_START))) {
        const next = await requestNewMachine();
        if (next) { log(`bu makine TCDD'ye ulaşamıyor; ${next} makinesine geçiliyor`); health(false, { st: "(makine engelli)", tr: `yeni makine: ${next}`, err: `${consecFail} art arda zaman aşımı` }); await flushHealth(); hopped = true; break; }
        // değişim hakkı bitti: turu bitir; saat başındaki tetik yeni bir makineyle baştan dener
        log(`makine değiştirme hakkı bitti; tur bitiriliyor, saat başında yeni makine denenecek`);
        health(false, { st: "(tur durdu)", tr: "makine değişim hakkı bitti", err: `${consecFail} art arda zaman aşımı; saat başında yeniden denenecek` }); await flushHealth();
        hopped = true; break;
      }
    }
    if (hopped) break;
    if (!LOOP || Date.now() > deadline) break;
    const next = plan.find(p => p.due > now)?.due ?? now + 60000;
    const wait = Math.max(15000, Math.min(Math.max(next, pausedUntil), now + 60000, deadline) - Date.now());
    if (!todo.length) log(`sıradaki kontrol ${Math.max(0, Math.round((next - Date.now()) / 60000))} dk sonra`);
    await sleep(wait);
  }
  }
} finally { log(`hızlı sorgu ${reuseHits}, tam yüklemeye düşen ${reuseFails}`); health(true, { st: "(tur bitti)", rd: `hızlı ${reuseHits}, düşen ${reuseFails}` }); await flushHealth(); await browser.close(); log("bitti"); }
