// Deneyler kapandı (Aralık 2026). Eski rapor kodu git geçmişinde; veriler D1'de duruyor.
// Açık kalmış eski yönetim sekmeleri bu adresi sorgulamaya devam ediyordu ve her çağrı binlerce satır okuyordu.
export const onRequest = () => new Response("Deney arşivlendi", { status: 410, headers: { "cache-control": "public, max-age=86400" } });
