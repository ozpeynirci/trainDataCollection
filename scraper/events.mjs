// Olay listesi (gölge): bir trenin sıradaki istasyon varışlarını "ne zaman sorgulardım" planına çevirir.
// Şimdilik TCDD'ye sorgu atılmaz; planlar kaydedilip eski yöntemin gerçek ölçümleriyle karşılaştırılır.
import { blindDay, passDate } from "./logic.mjs";

export const LEAD_MIN = 5;          // varıştan bu kadar önce sor
export const ORIGIN_LEAD = 10;      // kalkış istasyonunda kalkıştan önce ("PERONA GİDİNİZ")
export const CATCHUP = 0.10;        // tren bir aralıkta tarifeli sürenin en çok %10'u kadar rötar kapatabilir (kalibre edilecek)
export const NEXT_K = 3;            // her kontrolde sıradaki kaç olay planlanır

// Sefer günü + kalkıştan itibaren dakika -> epoch ms (İstanbul UTC+3, yaz saati yok)
const epochOf = (service, T, minFromDep) => {
  const [y, m, d] = service.split("-").map(Number);
  return Date.UTC(y, m - 1, d) + (T.DEP + minFromDep) * 60000 - 3 * 3600000;
};

export function planEvents(T, service, s, nowMs = Date.now(), k = NEXT_K) {
  const delay = Math.max(0, Number.isFinite(s?.delayMin) ? s.delayMin : Number.isFinite(s?.lastDelay) ? s.lastDelay : 0);
  let start = Number.isInteger(s?.nextIdx) ? s.nextIdx : Number.isInteger(s?.lastPassedIdx) ? s.lastPassedIdx + 1 : 0;
  const out = [];
  for (let i = Math.max(0, start); i <= T.LAST && out.length < k; i++) {
    if (blindDay(T, service, passDate(T, service, i))) continue;          // kör bölüm: TCDD bilgi vermiyor, olay yok
    const st = T.st[i], arr = i === 0 ? st.dep : st.arr;
    const run = i === 0 ? 0 : Math.max(0, st.arr - T.st[i - 1].dep);
    const lead = i === 0 ? ORIGIN_LEAD : LEAD_MIN + Math.min(delay, CATCHUP * run);
    const tau = epochOf(service, T, arr) + delay * 60000;
    const due = tau - Math.round(lead * 60000);
    if (due <= nowMs) continue;                                            // zamanı geçmiş olay planlanmaz
    out.push({ idx: i, tau, due, d: delay, lead: Math.round(lead * 10) / 10 });
  }
  return out;
}
