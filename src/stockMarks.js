/* A stock card marked from its listing (Sir, 18 Dec 2026: "for future listings
   stock cards mark as listed n photographed"). When a listing that belongs to
   a card is on Etsy (live, or uploaded and waiting in the queue) or live on
   eBay, the card's own Etsy / eBay ticks are set; a listing with photos ticks
   Photographed, and gives the card its photos when it has none. Ticks are only
   ever added here, never taken off: a listing taken down is for a person to
   untick. Called wherever a listing's state is saved (Listing Manager) or read
   back (Photos), so it is asked often and writes only when something changes. */
import { loadK, upsertItemK, DEMO_MODE } from "./utils.js";
import { KEYS } from "./constants.js";

const done = new Map();   // stock id → what it was last marked with, so the same answer isn't written twice

export function marksFrom(listing) {
  const pl = listing?.platforms || {};
  const etsy = ["etsy", "etsy_ee"].some(k => pl[k]?.listing_id && (pl[k].status === "active" || !!pl[k].queued_at));
  const photos = (listing?.images || []).map(i => (typeof i === "string" ? i : i?.url_fullxfull || i?.url_570xN || i?.url || "")).filter(u => /^https?:/.test(u));
  return { etsy, ebay: pl.ebay?.status === "active", photos };
}

// What to change on the card: {} when it already says all of it.
export function stockPatch(card, listing) {
  const m = marksFrom(listing), patch = {};
  if (m.etsy && !card.postedEtsy) patch.postedEtsy = true;
  if (m.ebay && !card.postedEbay) patch.postedEbay = true;
  if (m.photos.length && !card.photographed) patch.photographed = true;
  if (m.photos.length && !(card.photos || []).length && !card.photo) { patch.photo = m.photos[0]; patch.photos = m.photos.slice(0, 6); }
  if ((m.etsy || m.ebay) && !card.linked_listing_id && listing?.id) patch.linked_listing_id = listing.id;
  return patch;
}

export async function markStockFromListing(listing, stockId = listing?.linked_stock_id) {
  const id = String(stockId || "");
  if (!id || !listing || DEMO_MODE && !window.__allowStockMarkInDemo) return null;
  const m = marksFrom(listing), sig = `${listing.id}:${m.etsy}:${m.ebay}:${m.photos.length > 0}`;
  if (!m.etsy && !m.ebay && !m.photos.length || done.get(id) === sig) return null;
  const stock = await loadK(KEYS.stock).catch(() => null);
  const card = Array.isArray(stock) ? stock.find(x => x && String(x.id) === id) : null;
  if (!card) return null;
  const patch = stockPatch(card, listing);
  done.set(id, sig);
  if (!Object.keys(patch).length) return null;
  const next = await upsertItemK(KEYS.stock, { ...card, ...patch, updatedAt: new Date().toISOString() }, { prepend: false });
  if (Array.isArray(next) && next.length) window.dispatchEvent(new CustomEvent("ng-stock-updated", { detail: next }));
  return patch;
}
