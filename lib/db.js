// D1 veritabanı: tablolar ilk istekte kendiliğinden oluşturulur.
let ready = null;
export function db(env) {
  if (!env.DB) throw new Error("DB bağlantısı tanımlı değil (Pages → Settings → Bindings → D1, adı DB)");
  if (!ready) ready = env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS trains (key TEXT PRIMARY KEY, v TEXT NOT NULL, updated INTEGER NOT NULL)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS ev (day TEXT NOT NULL, ts INTEGER NOT NULL, t TEXT, h INTEGER, v TEXT, d TEXT, c TEXT, s TEXT, q TEXT, r TEXT)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS ev_day ON ev(day)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS rollup (day TEXT PRIMARY KEY, v TEXT NOT NULL)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS config (k TEXT PRIMARY KEY, v TEXT NOT NULL)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS login_fail (who TEXT NOT NULL, ts INTEGER NOT NULL)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS health (ts INTEGER NOT NULL, ok INTEGER NOT NULL, ms INTEGER, tr TEXT, st TEXT, err TEXT, run TEXT)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS health_ts ON health(ts)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS exp_trains (key TEXT PRIMARY KEY, v TEXT NOT NULL, updated INTEGER NOT NULL)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS exp_delays (tn TEXT NOT NULL, svc TEXT NOT NULL, idx INTEGER NOT NULL, sch TEXT, act TEXT, dly INTEGER, approx INTEGER DEFAULT 0, upd INTEGER, PRIMARY KEY (tn, svc, idx))"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS hyb_trains (key TEXT PRIMARY KEY, v TEXT NOT NULL, updated INTEGER NOT NULL)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS hyb_delays (tn TEXT NOT NULL, svc TEXT NOT NULL, idx INTEGER NOT NULL, sch TEXT, act TEXT, dly INTEGER, approx INTEGER DEFAULT 0, upd INTEGER, PRIMARY KEY (tn, svc, idx))"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS h3_trains (key TEXT PRIMARY KEY, v TEXT NOT NULL, updated INTEGER NOT NULL)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS h3_delays (tn TEXT NOT NULL, svc TEXT NOT NULL, idx INTEGER NOT NULL, sch TEXT, act TEXT, dly INTEGER, approx INTEGER DEFAULT 0, upd INTEGER, PRIMARY KEY (tn, svc, idx))"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS obs_log (m TEXT NOT NULL, tn TEXT NOT NULL, svc TEXT NOT NULL, idx INTEGER NOT NULL, kind INTEGER, t TEXT, sch TEXT, inf INTEGER, ts INTEGER NOT NULL)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS obs_log_ts ON obs_log(ts)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS shadow (tn TEXT NOT NULL, svc TEXT NOT NULL, idx INTEGER NOT NULL, due INTEGER, tau INTEGER, d INTEGER, lead REAL, made INTEGER, PRIMARY KEY (tn, svc, idx))"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS shadow_due ON shadow(due)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS delays (tn TEXT NOT NULL, svc TEXT NOT NULL, idx INTEGER NOT NULL, sch TEXT, act TEXT, dly INTEGER, approx INTEGER DEFAULT 0, upd INTEGER, PRIMARY KEY (tn, svc, idx))"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS delays_svc ON delays(svc)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS machines (run TEXT PRIMARY KEY, ts INTEGER NOT NULL, last INTEGER, label TEXT, hop INTEGER, os TEXT, image TEXT, cpu TEXT, cores INTEGER, mem INTEGER, ip TEXT, net TEXT, colo TEXT, cc TEXT, region TEXT, vm TEXT, ok INTEGER DEFAULT 0, fail INTEGER DEFAULT 0, ms INTEGER DEFAULT 0, blocked INTEGER DEFAULT 0)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS machines_ts ON machines(ts)"),
    // trains tablosu küçük (~100 satır); updated her yazışta değiştiği için bu indeks yazışı üçe katlıyordu (10 Ara 2026)
    env.DB.prepare("DROP INDEX IF EXISTS trains_upd"),
    // yan bilgi toplama: TCDD durak satırlarının ham zaman serisi (functions/api/side.js)
    env.DB.prepare("CREATE TABLE IF NOT EXISTS side_obs (ts INTEGER NOT NULL, st TEXT, tn TEXT, t TEXT, v TEXT, f INTEGER, svc TEXT, idx INTEGER)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS side_obs_ts ON side_obs(ts)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS side_obs_tn ON side_obs(tn, svc)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS side_picks (day TEXT PRIMARY KEY, v TEXT NOT NULL)"),
    // tarife düzeltmeleri: TCDD'nin istasyon listesindeki saat trains.json'dan farklıysa (13 Aralık 2026)
    env.DB.prepare("CREATE TABLE IF NOT EXISTS tt (tn TEXT NOT NULL, idx INTEGER NOT NULL, dm INTEGER NOT NULL, st TEXT, seen TEXT, was TEXT, upd INTEGER, PRIMARY KEY (tn, idx))"),
    // olay kaydı (yönetim → Kayıt): kod güncellemeleri, tarife değişiklikleri, yeni tren vb.
    env.DB.prepare("CREATE TABLE IF NOT EXISTS events (ts INTEGER NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, detail TEXT)"),
    // canlı gösterim oranı örnekleri (yönetim → Sağlık grafiği): yolda görünen seferlerden kaçı Canlı, kaçı Tahmini
    env.DB.prepare("CREATE TABLE IF NOT EXISTS liveshare (ts INTEGER PRIMARY KEY, live INTEGER NOT NULL, est INTEGER NOT NULL)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS healthh (h INTEGER PRIMARY KEY, ok INTEGER NOT NULL DEFAULT 0, fail INTEGER NOT NULL DEFAULT 0)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS events_ts ON events(ts)"),
  ]).catch(e => { ready = null; throw e; });
  return ready.then(() => env.DB);
}
// sabit zamanlı karşılaştırma
export function same(a, b) {
  a = String(a); b = String(b); if (a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0;
}
export const trDay = (t = Date.now()) => new Date(t + 180 * 60000).toISOString().slice(0, 10);
