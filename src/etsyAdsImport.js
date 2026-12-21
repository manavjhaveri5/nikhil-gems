/* Etsy Ads numbers coming in from the Atyahara Ads page (Sir, 21 Dec 2026:
   "in etsy ad module add everything ... you anyways check all stats daily").

   Etsy's Ads numbers have no public API. The daily 14:00 ads task reads them
   on the Etsy Ads page (~/Desktop/etsy-ads/erp-ads-collect.js) and opens the
   ERP with them packed into the address's #fragment (gzip, base64url): the
   fragment never goes to a server, and the save is made by the person signed
   in here, so no key is ever handed over. They are kept as ng-etsy-ads-v2 and
   shown in Listing Manager → Etsy → 📣 Etsy Ads (src/EtsyAds.jsx).

   The fragment is read and cleared the moment this file loads, before anything
   else can see or bookmark it; it is saved once the session is known. */
import { loadKFresh, saveK } from "./utils.js";

export const ADS_KEY = "ng-etsy-ads-v2";
export const ADS_LOG_KEY = "ng-etsy-ads-log-v1";   // written from the Mac: changes, focus set, rules (scripts/ads/push-ads-log.mjs)

let pending = "";
try {
  if (location.hash.startsWith("#etsyads=")) {
    pending = location.hash.slice(9);
    history.replaceState(null, "", location.pathname + location.search);
  }
} catch { /* no hash */ }

async function unpack(b64) {
  const s = atob(b64.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
  const text = await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
  return JSON.parse(text);
}

const isTable = o => o && typeof o === "object" && !Array.isArray(o) && Object.values(o).every(v => Array.isArray(v) && v.length === 5 && v.every(n => typeof n === "number"));

function banner(text, ok) {
  try {
    const d = document.createElement("div");
    d.textContent = text;
    Object.assign(d.style, { position: "fixed", left: "50%", top: "14px", transform: "translateX(-50%)", zIndex: 99999, padding: "10px 16px", borderRadius: "10px",
      font: "600 13px system-ui, sans-serif", color: "#fff", background: ok ? "#2E7D4F" : "#B3261E", boxShadow: "0 4px 16px rgba(0,0,0,.2)", maxWidth: "90vw" });
    document.body.appendChild(d);
    setTimeout(() => d.remove(), ok ? 6000 : 15000);
  } catch { /* no page */ }
}

/* Called once the session is known (src/main.jsx). Days are merged with what
   is kept, so the history grows past Etsy's 90-day read; everything else is
   replaced by the newer read. */
export async function importEtsyAdsFromHash() {
  if (!pending) return;
  const b64 = pending; pending = "";
  try {
    const p = await unpack(b64);
    if (p?.v !== 2 || String(p.shop) !== "21113006" || !Array.isArray(p.days) || !isTable(p.L30) || !p.meta || !Array.isArray(p.orders)) throw new Error("it isn't an Etsy Ads read from the Atyahara shop");
    const prev = await loadKFresh(ADS_KEY).catch(() => null);
    const byDay = new Map((Array.isArray(prev?.days) ? prev.days : []).map(d => [d[0], d]));
    for (const d of p.days) if (Array.isArray(d) && /^\d{4}-\d\d-\d\d$/.test(d[0])) byDay.set(d[0], d);
    const days = [...byDay.values()].sort((a, b) => a[0].localeCompare(b[0])).slice(-730);
    await saveK(ADS_KEY, { shop: "atyahara", updated_at: p.at, budget: p.budget ?? prev?.budget ?? null, days, L7: p.L7, L30: p.L30, L90: p.L90, meta: p.meta, orders: p.orders }, { merge: false });
    try { localStorage.setItem("lm-etsy-view", "ads"); localStorage.setItem("lm-etsy-shop", "atyahara"); } catch { /* fine */ }
    window.dispatchEvent(new CustomEvent("ng-etsy-ads-updated"));
    banner(`✓ Etsy Ads numbers saved: ${Object.keys(p.L30).length} listings, ${p.orders.length} ad orders`, true);
  } catch (e) {
    banner(`Etsy Ads numbers not saved: ${e.message || e}`, false);
  }
}
