import { useState, useEffect, useRef, useCallback, useMemo, lazy, Suspense } from "react";
import { loadK, loadKFresh, saveK, uid, onCacheRefresh, upsertItemK, upsertItemsK, deleteItemK } from "./utils.js";
import { uploadToStorage } from "./storageUtils.js";
import { classify } from "./aiClient.js";
import { CUSTOMS_DESCS_KEY, DEFAULT_CUSTOMS_DESCS } from "./DatasetsApp.jsx";
import CampaignComposer from "./CampaignComposer.jsx";
import StoreDescWriter from "./StoreDescWriter.jsx";
import PhotoEditor from "./PhotoEditor.jsx";
/* Split out: the video editor carries a whole media toolkit with it, and most
   visits to the listing manager never open one. It arrives when it is asked
   for. */
const VideoEditor = lazy(() => import("./VideoEditor.jsx"));
const EtsyInsights = lazy(() => import("./EtsyInsights.jsx"));
const CustomersApp = lazy(() => import("./CustomersApp.jsx"));
const AdsTracker = lazy(() => import("./AdsTracker.jsx"));
const EtsyAds = lazy(() => import("./EtsyAds.jsx"));
/* The listing server's reply. When it runs out of time or falls over, Vercel
   answers with a plain-text page ("An error occurred…"), which read as
   "Unexpected token 'A'… is not valid JSON". Say what happened instead. */
const lmJson = async r => {
  const text = await r.text();
  try { return JSON.parse(text); }
  catch { return { ok: false, error: r.status === 504 || /timed out|timeout/i.test(text) ? "The server ran out of time talking to the platform — it may have gone through; check the listing there, then try again." : `The server didn't answer properly (${r.status}). Try again in a minute.` }; }
};
/* A publish is one long request (photos, video). On an iPad or phone it can die
   with no answer at all — Safari's bare "Load failed": the signal drops, the
   screen locks, or the seller switches to the Etsy tab to look at the draft
   while it runs. The server finds a piece already on the platform by its id or
   SKU, so asking again updates that listing rather than making a second one.
   It is asked again once the page is back in view, up to three times. An
   answer from the server — even an error — is never retried. */
const isDropped = e => e instanceof TypeError || /load failed|failed to fetch|network ?error|network connection was lost/i.test(e?.message || "");
const whenVisible = () => typeof document === "undefined" || document.visibilityState !== "hidden" ? Promise.resolve()
  : new Promise(ok => { const on = () => { if (document.visibilityState !== "hidden") { document.removeEventListener("visibilitychange", on); ok(); } }; document.addEventListener("visibilitychange", on); });
const fetchRetry = async (url, init, tries = 3) => {
  for (let attempt = 1; ; attempt++) {
    try { return await fetch(url, init); }
    catch (e) {
      if (!isDropped(e)) throw e;
      if (attempt >= tries) throw new Error("The connection dropped while publishing (the screen locked, the signal went, or another tab was open). It may have gone through — check the listing there, then press it again: it updates the same listing, never makes another.");
      await whenVisible();
      await new Promise(ok => setTimeout(ok, 2000 * attempt));
    }
  }
};
import { recommendCarriers, costVerdict, normalizeCarrier } from "./shipping.js";
/* Etsy category / section / shape tables — shared with the Telegram listing bot,
   which files its drafts under exactly the same taxonomy. */
import { ETSY_CATEGORIES, ETSY_SHOP_SECTIONS, SHAPES, PRODUCT_TYPES } from "../lib/listingCategories.js";

/* Detect a video by URL extension (library entries may also carry mediaType/isVideo) */
const isVideoUrl = u => typeof u === "string" && /\.(mp4|mov|avi|webm|mkv)(\?|$)/i.test(u);

/* ─── theme ──────────────────────────────────────────────────────────────── */
import { C, mob, FI } from "./lmTheme.js";
import { TradeProductsPanel, publishListingToTrade, hideTradeProduct, refreshTradePhotos, findTradeLinks, loadTradeFacts } from "./TradeSiteApp.jsx";
import SharedEtsyFix from "./SharedEtsyFix.jsx";
import { StoreProductsPanel, publishListingToStore, hideStoreProduct, showStoreProduct, markStoreSold, unsellStoreProduct, markStoreRefreshed, loadStoreFacts, storeSettings, loadStoreProduct, storePriceFor, listStoreProducts, linkStoreProduct } from "./StoreApp.jsx";
import ListingGrid from "./ListingGrid.jsx";
import ListSteps, { etsyNow } from "./ListSteps.jsx";
import { AtyStockStep, linkOrderToCategory } from "./AtyStock.jsx";
import { requestAtyStockRebuild } from "./atyStockSync.js";
import { makeCategorizer } from "./atyStock.js";
import RenewalQueue, { RENEWALS_KEY } from "./RenewalQueue.jsx";
import { markStockFromListing } from "./stockMarks.js";
import EtsyQueuePanel, { enqueueEtsy, markQueueLive, chooseEtsyPublish, loadQueueSettings, queuesOnEtsy, whenLabel, QUEUE_KEY as ETSY_QUEUE_KEY } from "./etsyQueue.jsx";
import { eeBestSection } from "../lib/eeSections.js";
import { bareName } from "../lib/storeName.js";
import { createEeInvoiceFromOrder } from "./EarthEditionsInvoices.jsx";
import { supabase } from "./supabase.js";
import { isIndia, isMaharashtra, gstInsidePrice, INDIA_GST } from "./indiaGst.js";
import { sbThumb } from "./photoUrls.js";
import { optionsFromEtsy } from "./etsyOptions.js";
import { CHANNELS, OTHER_CHANNELS, isEtsyKey, channel, titleFor, descFor, titleSource, linkOf, parseRef, connectPatch, readiness, readyScore, badRetailTitle, locationOf, needsLocation, knownLocations, withLocationLog, tradeRowOf, tradeRefOnly, defaultPieces, defaultUnit, shapeFromTitle, tradeTitleFor, nextLocation, statusShort } from "./listingChannels.js";
const now   = () => new Date().toISOString();

/* ─── storage keys ───────────────────────────────────────────────────────── */
const LIST_KEY   = "ng-listings-v1";
const ORDERS_KEY = "ng-orders-v1";
const STK_KEY    = "ng-stock-v5";
const IMG_KEY    = "ng-image-library-v1";
const AT_INVOICES_KEY = "at-invoices-v1";
const AT_BUYERS_KEY   = "at-buyers-v1";
const NG_INVOICES_KEY = "ng-invoices-v2";
const NG_BUYERS_KEY   = "ng-buyers-v2";
// Deals tracker: products featured in a store's "Deals" collection, each with an
// expiry so the ERP can pop a reminder when a deal is due to come down.
const dealsKeyFor = store => store === "atyahara" ? "ng-deals-atyahara" : "ng-deals-earth";

/* Where a published listing actually lives. Shopify stores both: `url` is the
   admin page you edit on, `storefront_url` the public page you'd send a buyer.
   Etsy and eBay only have the one, and are reconstructible from the id when an
   older row predates the url being saved. */
const platformUrls = (pkey, ps = {}) => {
  const id = ps.listing_id || ps.product_id || "";
  if (!id) return {};
  if (pkey === "etsy" || pkey === "etsy_ee") return { live: ps.url || `https://www.etsy.com/listing/${id}` };
  if (pkey === "ebay") return { live: ps.url || `https://www.ebay.com/itm/${id}` };
  return { live: ps.storefront_url || "", admin: ps.url || "" };
};
const DEAL_STORES = ["earth", "atyahara"];
const isLocalMediaUrl = url => typeof url === "string" && (url.startsWith("data:") || url.startsWith("blob:"));
/* A Shopify order's variants as one entry, each with its count when more
   than one: { name: "Variants", value: "Clear Quartz, Lapis Lazuli, Pyrite × 2" }. */
function shopifyVariations(items) {
  const n = new Map();
  for (const i of items || []) { const v = String(i?.variant || "").trim(); if (v && v !== "Default Title") n.set(v, (n.get(v) || 0) + (+i.qty || 1)); }
  if (!n.size) return [];
  return [{ name: n.size > 1 ? "Variants" : "Variant", value: [...n].map(([v, q]) => q > 1 && n.size > 1 ? `${v} × ${q}` : v).join(", ") }];
}
const listingOrderId = () => `NG-LST-${new Date().getFullYear()}-${uid().slice(-6).toUpperCase()}`;
const ensureListingOrderId = listing => listing.listing_order_id ? listing : { ...listing, listing_order_id: listingOrderId() };
const listingMarketplaceSku = listing => String(listing?.sku || listing?.listing_order_id || listing?.id || "").trim();
/* An ERP listing made from an Etsy one the ERP never had (listed by hand on
   Etsy, or before the ERP), for renewing it through the listing steps. It
   keeps the Etsy id, so publishing updates and renews that listing; its stock
   card is found by the SKU Etsy holds when one matches, and asked for in the
   steps when not. */
const listingFromEtsy = (l, stock = []) => {
  const cat = ETSY_CATEGORIES.find(c => c.taxonomyId === l.taxonomy_id);
  const sku = String((l.skus || [])[0] || "").trim();
  const card = sku ? stock.find(s => String(s.sku || "").trim().toLowerCase() === sku.toLowerCase()) : null;
  const qty = Math.max(1, +l.quantity || 1);
  const price = l.price?.amount != null ? (+l.price.amount || 0) / (+l.price.divisor || 100) : 0;
  const first = l.original_creation_timestamp || l.creation_timestamp;
  return ensureListingOrderId({
    id: uid(), title: l.title || "", description: l.description || "",
    material: (l.materials || [])[0] || "", shape: cat?.shape || "Mineral", productType: cat?.productType || "Lapidary",
    origin: "", size: "", weight: +l.item_weight > 0 ? `${l.item_weight} ${l.item_weight_unit || "g"}` : "",
    sku, type: qty > 1 ? "repeatable" : "unique", qty, linked_stock_id: card?.id || "", officeLocation: card?.location || "",
    tags: [...(l.tags || [])],
    images: [...(l.images || [])].sort((a, b) => (a.rank || 0) - (b.rank || 0)).map(i => i.url_fullxfull || i.url_570xN).filter(Boolean),
    video: "", videoEdit: null,
    price_etsy: price ? String(price) : "", price_shopify_earth: "", price_shopify_aty: "", price_ebay: "",
    platforms: { etsy: { listing_id: l.listing_id, url: l.url || `https://www.etsy.com/listing/${l.listing_id}`, status: l.state === "active" ? "active" : l.state || "expired" }, shopify_earth: {}, shopify_aty: {}, ebay: {} },
    width: +l.item_width > 0 ? String(l.item_width) : "", height: +l.item_height > 0 ? String(l.item_height) : "", depth: +l.item_length > 0 ? String(l.item_length) : "",
    dim_unit: ["mm", "cm", "in"].includes(l.item_dimensions_unit) ? l.item_dimensions_unit : "mm",
    variations: [], etsy_section_id: l.shop_section_id || null, etsy_taxonomy_id: l.taxonomy_id || null,
    etsy_shipping_profile_id: l.shipping_profile_id || null, etsy_return_policy_id: l.return_policy_id || null,
    etsy_made_to_order: false, etsy_readiness_state_id: null,
    etsy_auto_renew: !!l.should_auto_renew, etsy_ads: false,
    created_at: first ? new Date(first * 1000).toISOString() : now(),
  });
};
const normalizeListingIds = async rows => {
  const arr = Array.isArray(rows) ? rows : [];
  let changed = false;
  const next = arr.map(l => {
    if (l?.listing_order_id) return l;
    changed = true;
    return ensureListingOrderId(l);
  });
  if (changed) await saveK(LIST_KEY, next).catch(() => {});
  return next;
};

const toIsoDate = value => {
  if (!value) return new Date().toISOString().slice(0, 10);
  if (typeof value === "number") return new Date(value * 1000).toISOString().slice(0, 10);
  const d = new Date(String(value).length <= 10 ? `${value}T12:00:00` : value);
  return Number.isNaN(d.getTime()) ? new Date().toISOString().slice(0, 10) : d.toISOString().slice(0, 10);
};

const fiscalYearLabel = dateStr => {
  const d = new Date(`${dateStr || toIsoDate()}T12:00:00`);
  const y = d.getFullYear();
  const start = d.getMonth() >= 3 ? y : y - 1;
  return `${String(start).slice(-2)}-${String(start + 1).slice(-2)}`;
};

// Full "2026/27" FY label to match the Atyahara invoice standard (ATY-###-YYYY/YY).
const fiscalYearFull = dateStr => {
  const d = new Date(`${dateStr || toIsoDate()}T12:00:00`);
  const y = d.getFullYear();
  const start = d.getMonth() >= 3 ? y : y - 1;
  return `${start}/${String(start + 1).slice(-2)}`;
};
// Highest sequential invoice number in the current FY. Only counts 1–4 digit numbers on
// ATY/AT invoices so a stray id-like value can never inflate the sequence.
const maxAtyaharaInvoiceNo = (existing = [], dateStr = toIsoDate()) => {
  const short = fiscalYearLabel(dateStr);                 // "26-27"
  const full = fiscalYearFull(dateStr);                   // "2026/27"
  const tokens = [full, full.replace("/", "-"), short];
  const inFY = no => tokens.some(t => no.includes(t));
  return (existing || []).reduce((mx, inv) => {
    const no = String(inv?.invNo || inv?.number || "");
    if (!inFY(no)) return mx;
    const m = no.match(/^AT[Y]?-0*(\d{1,4})[-/]/i);
    return m ? Math.max(mx, +m[1] || 0) : mx;
  }, 0);
};
const nextAtyaharaInvoiceNo = (existing = [], dateStr = toIsoDate()) =>
  `ATY-${maxAtyaharaInvoiceNo(existing, dateStr) + 1}-${fiscalYearFull(dateStr)}`;
const maxFiscalInvoiceNo = (existing = [], prefix = "NG", dateStr = toIsoDate()) => {
  const short = fiscalYearLabel(dateStr);
  const full = fiscalYearFull(dateStr);
  const fullDash = full.replace("/", "-");
  const tokens = [short, full, fullDash];
  const inFY = no => tokens.some(t => String(no || "").includes(t));
  const re = new RegExp(`^${prefix}-0*(\\d{1,4})[-/]`, "i");
  return (existing || []).reduce((mx, inv) => {
    const no = String(inv?.invNo || inv?.number || "");
    if (!inFY(no)) return mx;
    const m = no.match(re);
    return m ? Math.max(mx, +m[1] || 0) : mx;
  }, 0);
};
const nextFiscalInvoiceNo = (existing = [], prefix = "NG", dateStr = toIsoDate()) =>
  `${prefix}-${String(maxFiscalInvoiceNo(existing, prefix, dateStr) + 1).padStart(2, "0")}/${fiscalYearLabel(dateStr)}`;
const monthKey = value => toIsoDate(value).slice(0, 7);
const monthLabel = value => new Date(`${toIsoDate(value)}T12:00:00`).toLocaleString("en-GB", { month: "long", year: "numeric" });

const moneyAmount = m => (m?.amount || 0) / (m?.divisor || 100);
const cleanInvoiceText = v => String(v || "").replace(/\s+/g, " ").trim();
// Marketplace orders carry a "via <channel>" suffix so the invoice shows where the
// sale came from; Atyahara's own Shopify (or manual) orders pass channel "" and keep
// the plain buyer name. Channel is the display spelling, e.g. "Etsy" or "eBay".
const MARKETPLACE_CHANNELS = ["Etsy", "eBay"];
const buyerChannelOf = name => MARKETPLACE_CHANNELS.find(c => new RegExp(`\\bvia\\s+${c}\\b`, "i").test(String(name || ""))) || "";
const marketplaceBuyerName = (name, channel = "Etsy") => {
  const base = cleanInvoiceText(name) || (channel ? `${channel} Buyer` : "Buyer");
  if (!channel) return base;
  return buyerChannelOf(base) === channel ? base : `${base} via ${channel}`;
};
const buyerMatchKey = value => String(value || "").toLowerCase()
  .replace(/\bvia\s+(etsy|ebay)\b/g, "").replace(/[^a-z0-9]/g, "");
const compactAddress = address => [
  address?.line1,
  address?.line2,
  [address?.city, address?.state, address?.postcode].filter(Boolean).join(", "),
  address?.country,
].filter(Boolean).join("\n");
const suggestEtsyProductDesc = order => {
  const saved = cleanInvoiceText(order?._atProductDesc || order?.invoice_product_desc || order?.listing_product_desc || "");
  if (saved) return saved;
  const raw = cleanInvoiceText(order?.listing_title || order?.title || order?.name || "");
  const beforeMeta = raw.replace(/[:|].*$/g, " ").replace(/\bfrom\b.*$/i, " ");
  const words = (beforeMeta.match(/[A-Za-z][A-Za-z-]*/g) || [])
    .map(w => w.replace(/^[^A-Za-z]+|[^A-Za-z]+$/g, ""))
    .filter(w => w && !/^(gm|g|kg|ct|carat|pcs|piece|no|number|the|and|with|for|from)$/i.test(w));
  const stoneIdx = words.findIndex(w => /(agate|amethyst|quartz|jasper|opal|calcite|fluorite|tourmaline|garnet|beryl|crystal|stone|gem|emerald|ruby|sapphire)/i.test(w));
  const slice = stoneIdx > 0 ? words.slice(Math.max(0, stoneIdx - 1), stoneIdx + 2) : words.slice(0, 3);
  return cleanInvoiceText(slice.join(" ")) || cleanInvoiceText(raw.split(/\s+/).slice(0, 3).join(" "));
};

/* ── Etsy receipt money ────────────────────────────────────────────────────────
   Etsy line prices are PRE-discount; shop coupons live on the receipt as
   discount_amt. Recording the raw line price overstated every discounted sale
   (e.g. listed ₹9,385, buyer actually paid ₹7,039 after a 25% coupon). Allocate
   the receipt discount across lines by value so per-row sale_price is what the
   buyer really paid for that item (ex shipping/tax). */
function etsyReceiptLineMoney(receipt, txn, txns) {
  const receiptLevel = {
    order_subtotal: Number(moneyAmount(receipt?.subtotal).toFixed(2)),
    order_shipping: Number(moneyAmount(receipt?.total_shipping_cost).toFixed(2)),
    order_tax:      Number((moneyAmount(receipt?.total_tax_cost) + moneyAmount(receipt?.total_vat_cost)).toFixed(2)),
    order_total:    Number(moneyAmount(receipt?.grandtotal).toFixed(2)),
  };
  const discountTotal = moneyAmount(receipt?.discount_amt);
  if (!txn?.price) {
    // No transaction detail — receipt subtotal is already post-discount, so use it
    // directly rather than re-subtracting the coupon from it.
    const paid = moneyAmount(receipt?.subtotal) || moneyAmount(receipt?.grandtotal);
    return {
      qty: 1,
      list_price: Number((paid + discountTotal).toFixed(2)),
      discount: Number(discountTotal.toFixed(2)),
      sale_price: Number(paid.toFixed(2)),
      ...receiptLevel,
    };
  }
  const lineOf = t => t?.price ? moneyAmount(t.price) * (t.quantity || 1) : 0;
  const sumLines = (txns || []).filter(Boolean).reduce((s, t) => s + lineOf(t), 0);
  const lineTotal = lineOf(txn);
  const share = sumLines > 0 ? lineTotal / sumLines : 1;
  const discount = Number((discountTotal * share).toFixed(2));
  return {
    qty:        Math.max(1, +(txn?.quantity || 1)),
    list_price: Number(lineTotal.toFixed(2)),
    discount,
    sale_price: Number(Math.max(0, lineTotal - discount).toFixed(2)),
    ...receiptLevel,
  };
}

/* ── Customs descriptions by shape ─────────────────────────────────────────────
   The Datasets tab maps shapes → customs/bill descriptions + HSN. Invoice lines
   should carry that customs description (what actually goes on the export bill),
   not the marketing title. A row's `shape` cell may hold several comma-separated
   shapes sharing one description. */
async function loadCustomsShapeTokens() {
  const rows = await loadKFresh(CUSTOMS_DESCS_KEY).catch(() => null);
  const source = Array.isArray(rows) && rows.length ? rows : DEFAULT_CUSTOMS_DESCS;
  return source.flatMap(r =>
    String(r.shape || "").split(",").map(s => s.trim()).filter(Boolean)
      .map(shape => ({ shape, desc: cleanInvoiceText(r.desc), hsn: cleanInvoiceText(r.hsn) || "71031029" }))
  );
}
const findShapeToken = (tokens, shape) => {
  const want = String(shape || "").trim().toLowerCase();
  if (!want) return null;
  return tokens.find(t => t.shape.toLowerCase() === want)
    || tokens.find(t => t.shape.toLowerCase().replace(/s$/, "") === want.replace(/s$/, ""))
    || null;
};
// Local title match — longest shape name wins ("Palmstone" beats "Stone"); tolerate
// simple plural/singular drift (Geodes/Geode, Points/Point, Carvings/Carving).
const matchShapeInTitle = (tokens, title) => {
  const t = ` ${String(title || "").toLowerCase()} `;
  let best = null;
  for (const tok of tokens) {
    const name = tok.shape.toLowerCase();
    const variants = [name, name.replace(/s$/, ""), `${name}s`];
    if (variants.some(v => v.length >= 3 && new RegExp(`\\b${v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(t))) {
      if (!best || name.length > best.shape.length) best = tok;
    }
  }
  return best;
};

async function ensureAtyaharaEtsyBuyer({ buyer = {}, address = {}, viaEtsy = true, channel = viaEtsy ? "Etsy" : "" }) {
  const displayName = marketplaceBuyerName(buyer.name || address.name || "", channel);
  const addressText = compactAddress(address);
  const country = cleanInvoiceText(buyer.country || address.country || "");
  const email = cleanInvoiceText(buyer.email || "");
  const fresh = await loadKFresh(AT_BUYERS_KEY).catch(() => []);
  const buyers = Array.isArray(fresh) ? fresh : [];
  const displayKey = buyerMatchKey(displayName);
  const emailKey = email.toLowerCase();
  // Match within the right pool: each channel reuses only its own "via <channel>"
  // records and plain sales reuse plain records — never cross over, so a walk-in
  // never lands on an Etsy buyer and an eBay buyer never lands on an Etsy one.
  const poolOk = b => buyerChannelOf(b.name) === channel;
  const existing = buyers.find(b => buyerMatchKey(b.name) === displayKey && poolOk(b))
    || (emailKey ? buyers.find(b => String(b.email || "").trim().toLowerCase() === emailKey && poolOk(b)) : null);

  if (existing) {
    const patched = {
      ...existing,
      name: channel ? (buyerChannelOf(existing.name) === channel ? existing.name : displayName) : (existing.name || displayName),
      email: existing.email || email,
      country: existing.country || country,
      state: existing.state || cleanInvoiceText(address.state || ""),
      billingAddress: existing.billingAddress || existing.address || addressText,
      address: existing.address || existing.billingAddress || addressText,
      shippingAddress: existing.shippingAddress || addressText,
      shippingSameAsBilling: existing.shippingSameAsBilling ?? true,
      port: existing.port || country,
      updatedAt: new Date().toISOString(),
    };
    if (JSON.stringify(patched) !== JSON.stringify(existing)) {
      // Atomic per-item upsert (like the invoice write below) so a concurrent
      // Etsy import can't clobber this row via an overlapping whole-array PUT.
      await upsertItemK(AT_BUYERS_KEY, patched, { prepend: false });
    }
    return patched;
  }

  const created = {
    id: uid(),
    name: displayName,
    contactName: cleanInvoiceText(buyer.name || address.name || ""),
    billingAddress: addressText,
    address: addressText,
    shippingAddress: addressText,
    shippingSameAsBilling: true,
    country,
    state: cleanInvoiceText(address.state || ""),
    email,
    phone: cleanInvoiceText(address.phone || ""),
    port: country,
    notes: channel ? `Auto-created from ${channel} buyer${buyer.name ? ` ${buyer.name}` : ""}` : `Auto-created from Atyahara order${buyer.name ? ` — ${buyer.name}` : ""}`,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  await upsertItemK(AT_BUYERS_KEY, created, { prepend: true });
  return created;
}

async function aiEnhanceInvoiceItems(baseItems, context = {}, shapeTokens = []) {
  if (!baseItems.length) return baseItems;
  // Resolve each line's shape first: explicit shape on the order row, then a local
  // title match against the customs table. Only unresolved lines go to AI.
  const resolved = baseItems.map(item => {
    const token = findShapeToken(shapeTokens, item._shape) || matchShapeInTitle(shapeTokens, item._title || item.desc);
    return { item, token };
  });
  const needAi = resolved.filter(r => !r.token);
  let byId = {};
  if (needAi.length) {
    try {
      const shapeList = [...new Set(shapeTokens.map(t => t.shape))];
      const prompt = `Return only JSON. Clean these Etsy order lines for a commercial invoice for Atyahara.
For each input item return: shape, desc, hsn, unit.
"shape" MUST be exactly one value from this list (pick the best match for the product title) or "" if none fits: ${JSON.stringify(shapeList)}.
Use concise export-safe descriptions for crystals/gemstones.
Default HSN should be 71031029 unless the title clearly indicates a different gemstone/mineral code.
Default unit should be pcs unless quantity/description clearly indicates kg, g, ct, strand, pair, or set.
Context: ${JSON.stringify(context)}
Items: ${JSON.stringify(needAi.map(({ item: i }) => ({ id: i.id, title: i._title || i.desc, sku: i.sku, qty: i.qty })))}
Schema: {"items":[{"id":"same id","shape":"shape from list or empty","desc":"clean description","hsn":"HSN code","unit":"unit"}]}`;
      const raw = await classify(prompt, 900);
      const json = JSON.parse(String(raw || "").replace(/^```json\s*/i, "").replace(/```$/i, "").trim());
      byId = Object.fromEntries((json.items || []).map(i => [String(i.id), i]));
    } catch {}
  }
  return resolved.map(({ item, token }) => {
    const ai = byId[String(item.id)] || {};
    const aiToken = token ? null : findShapeToken(shapeTokens, ai.shape);
    const finalToken = token || aiToken;
    if (finalToken) {
      // Shape known → the customs table is authoritative for description + HSN.
      return {
        ...item,
        desc: finalToken.desc || item.desc,
        hsn: finalToken.hsn || item.hsn,
        unit: cleanInvoiceText(ai.unit) || item.unit,
        _shape: finalToken.shape,
        _aiAutofilled: !!aiToken,
      };
    }
    return {
      ...item,
      desc: cleanInvoiceText(ai.desc) || item.desc,
      hsn: cleanInvoiceText(ai.hsn) || item.hsn,
      unit: cleanInvoiceText(ai.unit) || item.unit,
      _aiAutofilled: !!byId[String(item.id)],
    };
  });
}

/* eBay shipping for a piece whose eBay shipping was never set: the buyer pays
   $10 standard from India, with expedited offered at $25. A piece set to free
   ("0") or given its own amounts keeps them. */
export const EBAY_SHIP_DEFAULT = { cost: "10", expedited: "25" };
export function withEbayShipDefaults(l) {
  if (!l || (l.shippingCost != null && String(l.shippingCost).trim() !== "")) return l;
  return { ...l, shippingCost: EBAY_SHIP_DEFAULT.cost, ebay_ship_service: l.ebay_ship_service || "standard",
    ebay_expedited_cost: l.ebay_expedited_cost != null && String(l.ebay_expedited_cost).trim() !== "" ? l.ebay_expedited_cost : EBAY_SHIP_DEFAULT.expedited };
}

async function upsertAtyaharaInvoiceFromEtsy({ receiptId, orderDate, buyer = {}, address = {}, currency = "USD", items = [], notes = "", shippingCost = null, invNoOverride = "", viaEtsy = true, channel = viaEtsy ? "Etsy" : "" }) {
  const sourceReceiptId = String(receiptId || "");
  if (!sourceReceiptId) throw new Error("Missing order receipt id");
  const fresh = await loadKFresh(AT_INVOICES_KEY).catch(() => []);
  const existing = Array.isArray(fresh) ? fresh : [];
  const existingInv = existing.find(inv =>
    String(inv._etsyReceiptId || inv.etsy_receipt_id || "") === sourceReceiptId ||
    (inv.sourceOrderIds || []).some(id => String(id) === sourceReceiptId)
  );
  // Chosen number wins for a new invoice, unless it's already taken by another invoice.
  const overrideNo = String(invNoOverride || "").trim();
  const overrideTaken = overrideNo && existing.some(inv => inv.id !== existingInv?.id && String(inv.invNo || "") === overrideNo);

  const date = toIsoDate(orderDate);
  const buyerRecord = await ensureAtyaharaEtsyBuyer({ buyer, address, channel });
  const displayBuyerName = buyerRecord?.name || marketplaceBuyerName(buyer.name || address.name || "", channel);
  const shapeTokens = await loadCustomsShapeTokens();
  let invoiceItems = await aiEnhanceInvoiceItems(items, { receiptId: sourceReceiptId, buyerCountry: buyer.country || address.country || "" }, shapeTokens);
  let totalAmt = Number(invoiceItems.reduce((s, item) => s + (+item.qty || 0) * (+item.rate || 0), 0).toFixed(2));
  // Sold inside India: 0.25% GST, already in the price the buyer paid.
  if (isIndia(address.country || buyer.country)) {
    const g = gstInsidePrice(invoiceItems);
    invoiceItems = g.items; totalAmt = g.total;
  }
  const nowIso = new Date().toISOString();
  const invoice = {
    ...(existingInv || {}),
    id: existingInv?.id || `at-etsy-${sourceReceiptId}`,
    invNo: existingInv?.invNo || (overrideNo && !overrideTaken ? overrideNo : nextAtyaharaInvoiceNo(existing, date)),
    type: existingInv?.type || "commercial",
    date,
    dueDate: existingInv?.dueDate || date,
    buyerId: buyerRecord?.id || existingInv?.buyerId || "",
    buyerName: displayBuyerName || existingInv?.buyerName || (channel ? `${channel} Buyer via ${channel}` : "Buyer"),
    buyerEmail: buyer.email || buyerRecord?.email || existingInv?.buyerEmail || "",
    buyerCountry: buyer.country || address.country || buyerRecord?.country || existingInv?.buyerCountry || "",
    buyerState: cleanInvoiceText(address.state || "") || buyerRecord?.state || existingInv?.buyerState || "",
    consigneeSameAsBuyer: true,
    consigneeName: displayBuyerName || address.name || buyer.name || existingInv?.consigneeName || "",
    consigneeAddress: [address.line1, address.line2, [address.city, address.state, address.postcode].filter(Boolean).join(", "), address.country].filter(Boolean).join("\n"),
    consigneeCountry: address.country || buyer.country || existingInv?.consigneeCountry || "",
    currency,
    portLading: existingInv?.portLading || "Mumbai, India",
    portDischarge: existingInv?.portDischarge || "",
    terms: existingInv?.terms || (channel ? `${channel} order` : "Sale"),
    items: invoiceItems,
    totalAmt,
    shippingCost: shippingCost != null ? shippingCost : (existingInv?.shippingCost || 0),
    notes: notes || `${channel || "Atyahara"} order #${sourceReceiptId}`,
    status: existingInv?.status || "draft",
    paidAmount: existingInv?.paidAmount || 0,
    payments: existingInv?.payments || [],
    source: channel ? `listing-manager-${channel.toLowerCase()}` : "listing-manager-atyahara",
    sourceOrderIds: [sourceReceiptId],
    _etsyReceiptId: sourceReceiptId,
    _aiAutofilled: invoiceItems.some(i => i._aiAutofilled),
    createdAt: existingInv?.createdAt || nowIso,
    updatedAt: nowIso,
  };
  await upsertItemK(AT_INVOICES_KEY, invoice, { prepend: !existingInv });
  return { invoice, updated: !!existingInv };
}

/* ── Inter-company: Atyahara buys the goods from Nikhil Gems ────────────────────
   The Etsy sale is invoiced to the buyer under Atyahara (above). The physical
   stock, though, belongs to Nikhil Gems — so the same goods flow through an NG
   sales invoice where the *buyer is Atyahara*, exactly like the Quick Sell widget
   (deduct NG stock, append a line to a rolling draft invoice for that buyer).
   Line rate defaults to the stock item's cost price; currency is INR (domestic
   NG → Atyahara transfer). Idempotent per order via the caller's _ngInvoiceNo flag. */
async function addOrderToNikhilGemsInvoice({ order, stockItem, qty, qty2, deductStock = true, targetInvNo = "", createNew = false, productDesc = "", shapeOverride = "", rateOverride = null, customsDescOverride = "" }) {
  const q = Math.max(0, +qty || 0);
  const q2 = Math.max(0, +qty2 || 0);
  if (!stockItem?.id) throw new Error("Link a physical stock item first");
  if (q <= 0) throw new Error("Enter an invoice quantity first");

  // 1. Optionally deduct physical stock — allocation normally owns this now.
  const stock = (await loadKFresh(STK_KEY).catch(() => [])) || [];
  const target = stock.find(s => s.id === stockItem.id);
  if (!target) throw new Error("Linked stock item no longer exists");
  const remaining = +parseFloat(Math.max(0, (+target.qty || 0) - (deductStock ? q : 0)).toFixed(4));
  const hasQty2 = String(target.qty2 || "").trim() !== "";
  const remaining2 = hasQty2 ? +parseFloat(Math.max(0, (+target.qty2 || 0) - (deductStock ? q2 : 0)).toFixed(4)) : null;
  if (deductStock) {
    const nextStock = stock.map(s => s.id === target.id ? {
      ...s,
      qty: String(remaining),
      ...(hasQty2 ? { qty2: String(remaining2) } : {}),
      updatedAt: new Date().toISOString(),
    } : s);
    await saveK(STK_KEY, nextStock);
    window.dispatchEvent(new CustomEvent("ng-stock-updated", { detail: nextStock }));
  }

  // 2. Ensure the fixed "Atyahara" buyer exists in NG books.
  const buyers = (await loadKFresh(NG_BUYERS_KEY).catch(() => [])) || [];
  let buyer = buyers.find(b => String(b.name || "").trim().toLowerCase() === "atyahara");
  if (!buyer) {
    buyer = { id: uid(), name: "Atyahara", contactName: "", billingAddress: "", shippingAddress: "", shippingSameAsBilling: true, country: "India", state: "", email: "", phone: "", port: "", notes: "Auto-created for Etsy inter-company sales" };
    await saveK(NG_BUYERS_KEY, [buyer, ...buyers]);
  }

  // 3. Build the line — customs/bill description keyed off the stock item's shape.
  const shapeTokens = await loadCustomsShapeTokens();
  const shape = shapeOverride || stockItem.shape || order.listing_shape || "";
  const token = findShapeToken(shapeTokens, shape) || matchShapeInTitle(shapeTokens, order.listing_title || "");
  const rate = rateOverride !== null && rateOverride !== "" && Number.isFinite(+rateOverride)
    ? +rateOverride
    : (stockItem.costPrice !== "" && stockItem.costPrice != null ? +stockItem.costPrice : 0);
  const receiptId = String(order.etsy_receipt_id || order.platform_order_id || "");
  const line = {
    id: uid(),
    acctDesc: cleanInvoiceText(customsDescOverride) || token?.desc || "",
    customDesc: cleanInvoiceText(productDesc) || [stockItem.material, stockItem.shape, stockItem.origin, stockItem.size].filter(Boolean).join(" · "),
    hsn: token?.hsn || "71031029",
    qty: String(q),
    unit: stockItem.unit || "pcs",
    rate: String(rate || ""),
    igst: 0,
    amt: Number((q * (rate || 0)).toFixed(2)),
    stockId: stockItem.id,
    acctStockId: "",
    ready: false,
    readyDate: "",
    _sourceOrderId: order.id,
    _etsyReceiptId: receiptId,
  };

  // 4. Append to the normal Atyahara draft invoice, matching Quick Sell's buyer
  // draft workflow. Older Etsy-only interco drafts are ignored unless manually used.
  const invoices = (await loadKFresh(NG_INVOICES_KEY).catch(() => [])) || [];
  const normalAtyaharaDrafts = invoices
    .filter(i => i.buyerId === buyer.id && i.status === "draft" && !i._etsyInterco)
    .sort((a, b) => String(b.date || b.createdAt || "").localeCompare(String(a.date || a.createdAt || "")) || String(b.invNo || "").localeCompare(String(a.invNo || "")));
  const rolling = createNew ? null : (targetInvNo
    ? normalAtyaharaDrafts.find(i => String(i.invNo || "") === String(targetInvNo))
    : normalAtyaharaDrafts[0]);
  let invoice, isNew = false;
  let lineNo = 1;
  if (rolling) {
    const items = [...(rolling.items || []), line];
    lineNo = items.length;
    invoice = { ...rolling, items, totalAmt: Number(items.reduce((s, it) => s + (+it.qty || 0) * (+it.rate || 0), 0).toFixed(2)), updatedAt: new Date().toISOString() };
  } else {
    isNew = true;
    invoice = {
      id: uid(), invNo: nextFiscalInvoiceNo(invoices, "NG", order.date || order.created_at || toIsoDate()), type: "commercial",
      date: toIsoDate(order.date || order.created_at),
      dueDate: new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10),
      buyerId: buyer.id, consigneeId: "", consigneeSameAsBuyer: true,
      consigneeName: "", consigneeAddress: "", consigneeCountry: "",
      currency: "INR", portLading: "Mumbai, India", portDischarge: "",
      terms: "Inter-company transfer",
      items: [line], shippingCost: 0, notes: "Atyahara Etsy sales — goods purchased from Nikhil Gems.",
      status: "draft", paidAmount: 0, payments: [],
      goodsShipped: false, attachments: [],
      totalAmt: Number((q * (rate || 0)).toFixed(2)),
      createdAt: new Date().toISOString(),
    };
    lineNo = 1;
  }
  await upsertItemK(NG_INVOICES_KEY, invoice, { prepend: isNew });
  return { invNo: invoice.invNo, lineNo, lineId: line.id, deductedQty: q, deductedQty2: q2, remaining, remaining2, rate };
}

/* ── eBay → shared Orders store ────────────────────────────────────────────────
   eBay orders are fetched by the eBay tab, but the Orders tab reads the shared
   store. Mirroring lives here so both screens can drive it: eBay masks a buyer's
   address ~14 days after the sale, so waiting for someone to open the eBay tab
   loses addresses permanently. Pass already-fetched data to avoid a second call. */
async function syncEbayOrdersIntoStore({ orders = null, listings = null } = {}) {
  let ebayOrders = orders, ebayListings = listings;
  try {
    if (!ebayOrders) {
      const r = await fetch("/api/ebay?action=get_orders");
      if (!r.ok) return { synced: 0, addresses: 0 };
      ebayOrders = (await r.json()).results || [];
    }
    if (!ebayListings) {
      const lr = await fetch("/api/ebay?action=get_listings").catch(() => null);
      ebayListings = lr?.ok ? ((await lr.json()).results || []) : [];
    }
  } catch { return { synced: 0, addresses: 0 }; }
  if (!Array.isArray(ebayOrders) || !ebayOrders.length) return { synced: 0, addresses: 0 };

  // eBay's GetOrders carries no picture, so borrow it from the live listing.
  const imageByItemId = new Map();
  for (const l of ebayListings || []) if (l?.itemId && l.imageUrls?.[0]) imageByItemId.set(String(l.itemId), l.imageUrls[0]);

  const current = (await loadK(ORDERS_KEY)) || [];
  const prevById = new Map(current.map(o => [o.id, o]));

  // One-of-a-kind pieces leave the active list the moment they sell, so most sold
  // items resolve to no image above. GetItem still has them — look those up, but
  // cap the batch: images persist once stored, so a backlog drains over a few syncs.
  const needImage = [...new Set(ebayOrders
    .filter(eo => eo?.orderId && !prevById.get(`ebay-${eo.orderId}`)?.listing_image)
    .map(eo => eo.items?.[0]?.itemId).filter(Boolean).map(String)
    .filter(id => !imageByItemId.has(id)))].slice(0, 10);
  if (needImage.length) {
    await Promise.all(needImage.map(async id => {
      try {
        const r = await fetch(`/api/ebay?action=get_item&item_id=${encodeURIComponent(id)}`);
        if (!r.ok) return;
        const full = await r.json();
        if (full?.imageUrls?.[0]) imageByItemId.set(id, full.imageUrls[0]);
      } catch {}
    }));
  }
  // Synced fields only overwrite when eBay actually returned a value, so a later
  // sync of an old (masked) order can't wipe an address captured while it was fresh.
  const preferFresh = ["buyer_email", "buyer_country", "listing_image", "listing_sku", "transaction_id",
    "ship_name", "ship_address1", "ship_address2", "ship_city", "ship_state", "ship_postcode", "ship_country", "ship_phone"];
  let synced = 0, addresses = 0;
  for (const eo of ebayOrders) {
    if (!eo?.orderId) continue;
    const line = eo.items?.[0] || {};
    const itemId = line.itemId ? String(line.itemId) : "";
    const norm = {
      id: `ebay-${eo.orderId}`, platform: "ebay",
      order_number: `EBAY-${eo.orderId}`, platform_order_id: String(eo.orderId),
      listing_title: line.title || `eBay order ${eo.orderId}`,
      listing_id: itemId, ebay_item_id: itemId,
      listing_sku: line.sku || "",
      listing_image: imageByItemId.get(itemId) || "",
      transaction_id: line.transactionId || "",
      buyer_name: eo.buyer || "", sale_price: +eo.total || 0, order_total: +eo.total || 0,
      buyer_email: eo.buyerEmail || "",
      buyer_country: eo.ship?.country || "",
      ship_name: eo.ship?.name || "",
      ship_address1: eo.ship?.address1 || "",
      ship_address2: eo.ship?.address2 || "",
      ship_city: eo.ship?.city || "",
      ship_state: eo.ship?.state || "",
      ship_postcode: eo.ship?.postcode || "",
      ship_country: eo.ship?.country || "",
      ship_phone: eo.ship?.phone || "",
      currency: eo.currency || "USD", status: eo.status || "",
      date: (eo.created || "").slice(0, 10) || undefined, created_at: eo.created || undefined,
      source: "ebay-sync",
    };
    const prev = prevById.get(norm.id);
    const merged = { ...norm, ...prev, status: norm.status || prev?.status, sale_price: norm.sale_price, order_total: norm.order_total };
    for (const k of preferFresh) if (norm[k]) merged[k] = norm[k];
    // Sorted-key compare: the stored row and the rebuilt one hold the same values
    // in a different key order, which a plain stringify reports as a change and
    // re-upserts every order on every page load.
    const stable = o => JSON.stringify(o, Object.keys(o || {}).sort());
    if (!prev || stable(prev) !== stable(merged)) {
      await upsertItemK(ORDERS_KEY, merged, { prepend: true });
      synced++;
      if (norm.ship_address1 && !prev?.ship_address1) addresses++;
    }
  }
  if (synced) {
    const next = (await loadK(ORDERS_KEY)) || [];
    window.dispatchEvent(new CustomEvent("ng-orders-updated", { detail: next }));
  }
  return { synced, addresses };
}

/* An order with several different lines (a Shopify order of five Mini
   Ganeshas in five stones, ATY-1081) comes from several stock cards, one per
   line. Such an order keeps them in order._allocLines, one entry per line:
   { i, title, variant, qty, stock_id, alloc_qty, alloc_qty2, allocated_at,
     ng_line_no, ng_line_id }. An order with one line is allocated as before. */
const orderLineList = o => (Array.isArray(o?.items) ? o.items : []).filter(i => i && (+i.qty || 1) > 0);
const isMultiLine = o => orderLineList(o).length > 1;
const lineLabel = l => `${l.variant && l.variant !== "Default Title" ? l.variant : l.title || "Item"}${(+l.qty || 1) > 1 ? ` × ${+l.qty}` : ""}`;
/* Stock cards likely to be this line: the variant's stone, then the title's
   shape word ("Ganesha"), then "1 inch" for a mini, in stock first. */
function suggestLineStock(stock, line, query = "") {
  const words = s => String(s || "").toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 1);
  const hay = x => `${x.material || ""} ${x.desc || ""} ${x.shape || ""} ${x.sku || ""}`.toLowerCase();
  const q = words(query);
  if (q.length) return stock.filter(x => q.every(w => hay(x).includes(w))).sort((a, b) => (+b.qty || 0) - (+a.qty || 0)).slice(0, 8);
  const stone = words(line.variant && line.variant !== "Default Title" ? line.variant : "");
  const title = words(line.title).filter(w => !/^(mini|gemstone|natural|crystal|the|and|of)$/.test(w));
  const mini = /\bmini\b/i.test(line.title || "");
  return stock.map(x => {
    const h = hay(x), m = String(x.material || "").toLowerCase();
    let n = 0;
    if (stone.length && stone.every(w => m.includes(w))) n += 4; else if (stone.some(w => h.includes(w))) n += 1;
    n += title.filter(w => h.includes(w.replace(/s$/, ""))).length * 2;
    if (mini && /1\s*inch|mini/.test(h)) n += 1;
    if ((+x.qty || 0) > 0) n += 1;
    return { x, n };
  }).filter(r => r.n >= 5).sort((a, b) => b.n - a.n || (+b.x.qty || 0) - (+a.x.qty || 0)).slice(0, 5).map(r => r.x);
}

async function applyOrderStockAllocation({ order, stockItem, qty, qty2 }) {
  const q = Math.max(0, +qty || 0);
  const q2 = Math.max(0, +qty2 || 0);
  if (!stockItem?.id) throw new Error("Pick a physical stock item first");
  if (q <= 0 && q2 <= 0) throw new Error("Enter how much you used.");

  const prevStockId = order._ngAllocatedStockId || order._ngStockId || "";
  const prevQty = Math.max(0, +(order._ngAllocatedQty ?? order._ngDeductedQty) || 0);
  const prevQty2 = Math.max(0, +(order._ngAllocatedQty2 ?? order._ngDeductedQty2) || 0);
  const stock = (await loadKFresh(STK_KEY).catch(() => [])) || [];
  const target = stock.find(s => s.id === stockItem.id);
  if (!target) throw new Error("Linked stock item no longer exists");

  const sameStock = prevStockId && prevStockId === target.id;
  const availableQty = (+target.qty || 0) + (sameStock ? prevQty : 0);
  const hasQty2 = String(target.qty2 || "").trim() !== "";
  const availableQty2 = (+target.qty2 || 0) + (sameStock ? prevQty2 : 0);
  if (q > availableQty) throw new Error(`Only ${availableQty} ${target.unit || "pcs"} available.`);
  if (hasQty2 && q2 > availableQty2) throw new Error(`Only ${availableQty2} ${target.unit2 || "secondary units"} available.`);

  const nextStock = stock.map(s => {
    let nextQty = +s.qty || 0;
    let nextQty2 = String(s.qty2 || "").trim() !== "" ? (+s.qty2 || 0) : null;
    if (prevStockId && s.id === prevStockId) {
      nextQty += prevQty;
      if (nextQty2 != null) nextQty2 += prevQty2;
    }
    if (s.id === target.id) {
      nextQty -= q;
      if (nextQty2 != null) nextQty2 -= q2;
    }
    return (s.id === prevStockId || s.id === target.id)
      ? {
          ...s,
          qty: String(+parseFloat(Math.max(0, nextQty).toFixed(4))),
          ...(nextQty2 != null ? { qty2: String(+parseFloat(Math.max(0, nextQty2).toFixed(4))) } : {}),
          updatedAt: new Date().toISOString(),
        }
      : s;
  });
  await saveK(STK_KEY, nextStock);
  window.dispatchEvent(new CustomEvent("ng-stock-updated", { detail: nextStock }));

  const updatedTarget = nextStock.find(s => s.id === target.id) || target;
  return {
    allocatedQty: q,
    allocatedQty2: q2,
    remaining: +updatedTarget.qty || 0,
    remaining2: String(updatedTarget.qty2 || "").trim() !== "" ? (+updatedTarget.qty2 || 0) : null,
  };
}

async function mediaUrlToFile(url, fallbackName) {
  const res = await fetch(url);
  const blob = await res.blob();
  const mime = blob.type || "application/octet-stream";
  const ext = (mime.split("/")[1] || "bin").replace(/[^a-z0-9]/gi, "").toLowerCase() || "bin";
  return new File([blob], `${fallbackName}.${ext}`, { type: mime });
}

/* A cut-out photo (PNG/WebP with a see-through background) is laid on plain
   white before upload. Left transparent it shows whatever sits behind it —
   the store's beige cards, black on Etsy and Instagram. Photos with no
   transparent pixels go up untouched. */
async function whiteBackground(file) {
  if (!/^image\/(png|webp|gif)$/i.test(file.type || "")) return file;
  try {
    const bmp = await createImageBitmap(file);
    const c = document.createElement("canvas"); c.width = bmp.width; c.height = bmp.height;
    const ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(bmp, 0, 0);
    const px = ctx.getImageData(0, 0, c.width, c.height).data;
    let clear = false;
    for (let i = 3; i < px.length; i += 4) if (px[i] < 250) { clear = true; break; }
    if (!clear) return file;
    ctx.globalCompositeOperation = "destination-over";
    ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, c.width, c.height);
    const blob = await new Promise(r => c.toBlob(r, "image/jpeg", 0.92));
    return blob ? new File([blob], file.name.replace(/\.\w+$/, "") + ".jpg", { type: "image/jpeg" }) : file;
  } catch { return file; }
}

async function persistListingMedia(listing) {
  const images = Array.isArray(listing.images) ? listing.images : [];
  const nextImages = await Promise.all(images.map(async (url, i) => {
    if (!isLocalMediaUrl(url)) return url;
    const file = await whiteBackground(await mediaUrlToFile(url, `listing-${listing.id || uid()}-${i}`));
    const ext = (file.name.split(".").pop() || "jpg").toLowerCase();
    return uploadToStorage(`listing-photos/${listing.id || uid()}-${i}-${Date.now()}.${ext}`, file);
  }));

  let video = listing.video || "";
  if (isLocalMediaUrl(video)) {
    const file = await mediaUrlToFile(video, `listing-${listing.id || uid()}-video`);
    const ext = (file.name.split(".").pop() || "mp4").toLowerCase();
    video = await uploadToStorage(`listing-videos/${listing.id || uid()}-${Date.now()}.${ext}`, file);
  }

  return { ...listing, images: nextImages, video };
}

/* "Link existing" on Etsy: the pasted id is checked with the shop it is
   being linked to before anything is recorded — that it is that shop's
   listing (an Atyahara id on EarthEditions would send every save to the
   wrong shop), and what state it is in, so a draft is linked as a draft
   rather than marked live. Resolves the platform patch; throws why not. */
async function checkEtsyLink(key, id) {
  const ee = key === "etsy_ee";
  const tok = ee ? null : await getEtsyToken();
  const r = await fetch(`/api/etsy?action=link_check&listing_id=${encodeURIComponent(id)}${ee ? "&shop=earth" : ""}&_=${Date.now()}`,
    { headers: tok ? { "X-Etsy-Token": tok } : {}, cache: "no-store" });
  const d = await r.json().catch(() => ({}));
  if (!d.ok) throw new Error(d.error || `Etsy didn't answer (${r.status})`);
  const state = String(d.state || "").toLowerCase();
  return { ...connectPatch(key, id), status: state === "active" ? "active" : state || "draft", etsy_state: state, title_on_etsy: d.title || "" };
}

/* ─── Etsy token (shared) ─────────────────────────────────────────────────────
   Etsy access tokens expire hourly. Always resolve a FRESH token before calling
   /api/etsy: use the local token only if still valid, else refresh it, else pull
   the shared session from Supabase. Uses no React state so any component can call it. */
const getEtsyToken = async () => {
  try {
    const sess = JSON.parse(localStorage.getItem("etsy-session") || "{}");
    if (sess.access_token && sess.expiry > Date.now() + 60000) return sess.access_token;

    const rt = sess.refresh_token || localStorage.getItem("etsy-refresh");
    if (rt) {
      const r = await fetch("/api/etsy-auth?action=refresh", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refresh_token: rt }),
      });
      if (r.ok) {
        const d = await r.json();
        if (d.access_token) {
          const newSess = { access_token: d.access_token, refresh_token: d.refresh_token || rt, expiry: Date.now() + (d.expires_in || 3600) * 1000 - 120000 };
          localStorage.setItem("etsy-session", JSON.stringify(newSess));
          if (d.refresh_token) localStorage.setItem("etsy-refresh", d.refresh_token);
          return d.access_token;
        }
      }
    }

    const sr = await fetch("/api/etsy-auth?action=get-session");
    if (sr.ok) {
      const sd = await sr.json();
      if (sd.access_token) {
        const newSess = { access_token: sd.access_token, refresh_token: sd.refresh_token, expiry: Date.now() + (sd.expires_in || 3600) * 1000 - 120000 };
        localStorage.setItem("etsy-session", JSON.stringify(newSess));
        if (sd.refresh_token) localStorage.setItem("etsy-refresh", sd.refresh_token);
        return sd.access_token;
      }
    }
    return null;
  } catch { return null; }
};

const clearLocalEtsySession = () => {
  try {
    localStorage.removeItem("etsy-session");
    localStorage.removeItem("etsy-refresh");
  } catch {}
};

const reconnectEtsy = async () => {
  clearLocalEtsySession();
  await fetch("/api/etsy-auth?action=invalidate").catch(() => {});
  window.open("/api/etsy-auth?action=start", "_blank");
};
// The EarthEditions shop signs in on its own Etsy account; Atyahara's login is left alone.
const connectEtsyEE = async () => {
  await fetch("/api/etsy-auth?action=invalidate&shop=earth").catch(() => {});
  window.open("/api/etsy-auth?action=start&shop=earth", "_blank");
};

const needsEtsyReconnect = msg => /reconnect|permission|transactions_w|scope|forbidden|re-?authori/i.test(String(msg || ""));

/* ─── platform config ────────────────────────────────────────────────────── */
const PLATFORMS = [
  { key:"etsy",          label:"Etsy",         icon:"🏷️", color:"#F56400", priceField:"price_etsy",         currency:"INR" },
  // The second Etsy shop, on its own account (lib/etsy-auth.js). Same Etsy price.
  { key:"etsy_ee",       label:"Etsy · EE",    icon:"🏷️", color:"#9C3D0A", priceField:"price_etsy",         currency:"INR" },
  { key:"shopify_earth", label:"Earth Ed.",    icon:"🌍", color:"#2A6845", priceField:"price_shopify_earth", currency:"USD", legacy:true },
  { key:"shopify_aty",   label:"Atyahara",     icon:"💫", color:"#6B3FA0", priceField:"price_shopify_aty",  currency:"INR" },
  { key:"ebay",          label:"eBay",         icon:"🔨", color:"#0064D2", priceField:"price_ebay",          currency:"USD" },
  { key:"trade",         label:"Trade site",   icon:"🤝", color:"#1F8F4E", priceField:"price_trade",         currency:"USD" },
  { key:"store",         label:"EE store",     icon:"🛒", color:"#141210", priceField:"price_store",         currency:"USD" },
];


/* The old Shopify Earth Editions shop, replaced by the store and the trade
   site. It stays out of the way rather than being torn out: a piece still
   listed there keeps its row, because hiding it would leave no way to take the
   piece down. Once nothing is on it, nobody sees it again. */
const shownPlatforms = l => PLATFORMS.filter(p =>
  !p.legacy || !!(l?.platforms?.[p.key]?.product_id || l?.platforms?.[p.key]?.listing_id));

const MATERIALS = [
  "Clear Quartz","Amethyst","Rose Quartz","Citrine","Labradorite","Lapis Lazuli",
  "Malachite","Obsidian","Moonstone","Tiger Eye","Fluorite","Selenite","Black Tourmaline",
  "Pyrite","Rhodonite","Amazonite","Aventurine","Carnelian","Garnet","Sodalite","Other",
];


const USD_RATE = 84; // INR per USD — used by price calculator

/* ─── helpers ────────────────────────────────────────────────────────────── */
function nextOrderNumber(orders) {
  const yr = new Date().getFullYear();
  const count = (orders||[]).filter(o => o.order_number?.startsWith(`NG-${yr}-`)).length;
  return `NG-${yr}-${String(count + 1).padStart(3, "0")}`;
}

function fmt(n) { return Number(n||0).toLocaleString("en-IN"); }

/* ══════════════════════════════════════════════════════════════════════════
   SHARED UI PRIMITIVES
══════════════════════════════════════════════════════════════════════════ */
function Label({ children, required, style }) {
  return (
    <div style={{ fontSize: 10, fontWeight: 700, textTransform: "uppercase",
      letterSpacing: .7, color: C.inkFaint, marginBottom: 5, ...style }}>
      {children}{required && <span style={{ color: C.red }}> *</span>}
    </div>
  );
}

function Section({ title, children, accent, action }) {
  return (
    <div style={{ background: C.surface, border: `1.5px solid ${accent || C.border}`, borderRadius: 10, padding: "16px 18px" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14 }}>
        <div style={{ fontSize: 10, fontWeight: 700, textTransform: "uppercase", letterSpacing: .8, color: accent || C.inkFaint }}>{title}</div>
        {action}
      </div>
      {children}
    </div>
  );
}

function Grid({ cols = 2, children }) {
  return (
    <div style={{ display: "grid", gridTemplateColumns: mob() ? "1fr" : `repeat(${cols},1fr)`, gap: 12 }}>
      {children}
    </div>
  );
}

function StatusPill({ status }) {
  const map = {
    active:   { label: "Live",     color: C.green,   bg: C.greenBg },
    draft:    { label: "Draft",    color: C.amber,   bg: C.amberBg },
    deleted:  { label: "Removed",  color: C.red,     bg: C.redBg   },
    inactive: { label: "Inactive", color: C.inkMid,  bg: C.card    },
    sold:     { label: "Sold",     color: C.blue,    bg: C.blueBg  },
    shipped:  { label: "Shipped",  color: C.green,   bg: C.greenBg },
    unshipped:{ label: "Unshipped",color: C.amber,   bg: C.amberBg },
    cancelled:{ label: "Cancelled",color: C.red,     bg: C.redBg   },
  };
  const s = map[status] || { label: status || "—", color: C.inkFaint, bg: C.card };
  return (
    <span style={{ fontSize: 10, fontWeight: 700, padding: "2px 8px", borderRadius: 20,
      background: s.bg, color: s.color, border: `1px solid ${s.color}30`,
      letterSpacing: .4, textTransform: "uppercase" }}>
      {s.label}
    </span>
  );
}

function PlatformChip({ pkey, status }) {
  const p = PLATFORMS.find(x => x.key === pkey);
  if (!p) return null;
  const live  = status === "active";
  const draft = status === "draft";
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 4, padding: "3px 8px", borderRadius: 6,
      border: `1px solid ${live ? p.color + "60" : draft ? "var(--c-amber)60" : C.border}`,
      background: live ? p.color + "15" : draft ? "var(--c-amberBg)" : C.card }}>
      <span style={{ fontSize: 11 }}>{p.icon}</span>
      <span style={{ fontSize: 10, fontWeight: 700,
        color: live ? p.color : draft ? "var(--c-amber)" : C.inkFaint, lineHeight: 1 }}>
        {p.label}{draft ? " draft" : ""}
      </span>
    </div>
  );
}

function ShopifyVideoBadge({ platformState, compact = false, onRefresh, onRetry }) {
  const st = String(platformState?.videoStatus || (platformState?.videoQueued ? "PROCESSING" : "")).toUpperCase();
  const url = platformState?.videoUrl || "";
  const hasLocalVideo = !!platformState?.hasLocalVideo;
  const hasProduct = !!platformState?.product_id;
  const processing = st === "UPLOADED" || st === "PROCESSING";
  const since = platformState?.videoStatusStartedAt || "";
  const [, setClock] = useState(0);
  useEffect(() => {
    if (!processing || !since) return undefined;
    const timer = setInterval(() => setClock(v => v + 1), 30000);
    return () => clearInterval(timer);
  }, [processing, since]);
  if (!st && !url && !hasLocalVideo) return null;
  /* Nothing is on this platform yet, so there is nothing true to say about a
     video there. "Video local only" only ever restated what the row already
     says — no price set, nothing published — and read as a problem. */
  if (!hasProduct && !st && !url) return null;
  const ready = st === "READY" && url;
  const failed = st === "FAILED";
  const none = st === "NONE" || (!st && hasLocalVideo && !hasProduct);
  const unknown = st === "UNKNOWN";
  const bg = ready ? C.greenBg : failed ? C.redBg : C.amberBg;
  const color = ready ? C.green : failed ? C.red : C.amber;
  const badgeText = ready ? "Video live" : failed ? "Video upload failed" : none ? (hasProduct ? "Video not on Shopify" : "Video local only") : unknown ? "Video check failed" : st ? "Video processing" : "Video not checked";
  const elapsed = processing && since ? formatVideoElapsed(since) : "";
  return (
    <span onClick={e => e.stopPropagation()} style={{ display: "inline-flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
      <span style={{ fontSize: compact ? 10 : 11, borderRadius: 20, padding: compact ? "1px 7px" : "2px 8px",
        fontWeight: 800, background: bg, color, border: `1px solid ${color}40`, textTransform: "uppercase", letterSpacing: .35 }}>
        {processing && <Spinner />}
        {badgeText}
        {elapsed && <span style={{ fontWeight: 600, textTransform: "none", letterSpacing: 0 }}> · {elapsed}</span>}
      </span>
      {ready && (
        <a href={url} target="_blank" rel="noreferrer"
          style={{ fontSize: compact ? 10 : 11, fontWeight: 800, color, textDecoration: "none" }}>
          View
        </a>
      )}
      {onRefresh && (
        <button type="button" onClick={onRefresh} title="Refresh Shopify video status"
          style={{ border: `1px solid ${color}40`, background: bg, color, borderRadius: 6,
            padding: compact ? "1px 6px" : "2px 7px", fontSize: compact ? 10 : 11,
            fontWeight: 800, cursor: "pointer", lineHeight: 1.2 }}>
          {st ? "Refresh" : "Check"}
        </button>
      )}
      {onRetry && (failed || none || unknown) && (
        <button type="button" onClick={onRetry} title="Retry uploading the video to Shopify"
          style={{ border: `1px solid ${C.red}40`, background: C.redBg, color: C.red, borderRadius: 6,
            padding: compact ? "1px 6px" : "2px 7px", fontSize: compact ? 10 : 11,
            fontWeight: 800, cursor: "pointer", lineHeight: 1.2 }}>
          Retry upload
        </button>
      )}
      {!compact && platformState?.videoErr && (
        <span title={platformState.videoErr} style={{ fontSize: 10, color: C.red }}>Error</span>
      )}
    </span>
  );
}

function formatVideoElapsed(value) {
  const started = new Date(value).getTime();
  if (!Number.isFinite(started)) return "";
  const seconds = Math.max(0, Math.floor((Date.now() - started) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function Toast({ msg }) {
  if (!msg) return null;
  return (
    <div style={{ position: "fixed", bottom: 28, left: "50%", transform: "translateX(-50%)",
      background: C.ink, color: "#fff", padding: "10px 22px", borderRadius: 10, fontSize: 12,
      zIndex: 9999, boxShadow: "0 8px 28px rgba(0,0,0,.2)", pointerEvents: "none",
      // Long messages (Etsy's reasons) wrap on a phone instead of running off both edges.
      width: "max-content", maxWidth: "calc(100vw - 32px)", boxSizing: "border-box", lineHeight: 1.45, textAlign: "center" }}>
      {msg}
    </div>
  );
}

function Spinner() {
  return (
    <span style={{ display: "inline-block", width: 13, height: 13,
      border: "2px solid currentColor", borderTopColor: "transparent",
      borderRadius: "50%", animation: "lm-spin .6s linear infinite", verticalAlign: "middle" }} />
  );
}

function AiField({ label, value, mono, rows }) {
  const [copied, setCopied] = useState(false);
  const copy = () => { navigator.clipboard.writeText(value || ""); setCopied(true); setTimeout(() => setCopied(false), 2000); };
  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
        <Label>{label}</Label>
        <button onClick={copy} style={{ background: "none", border: `1px solid ${C.border}`, borderRadius: 4,
          padding: "2px 8px", fontSize: 10, cursor: "pointer", color: C.inkMid }}>
          {copied ? "Copied!" : "Copy"}
        </button>
      </div>
      {rows
        ? <textarea readOnly value={value || ""} rows={rows}
            style={{ ...FI({ fontFamily: mono ? "monospace" : "inherit", fontSize: 12 }), resize: "vertical", color: C.inkMid }} />
        : <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 6,
            padding: "8px 10px", fontSize: 12, color: C.inkMid, fontFamily: mono ? "monospace" : "inherit", lineHeight: 1.5 }}>
            {value || "—"}
          </div>
      }
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════════════════
   IMAGE PICKER  — library matches + new uploads → auto-save to library
══════════════════════════════════════════════════════════════════════════ */
/* Etsy's rules for a tag, applied where the seller can see the result: 13 of
   them, 20 characters each, no duplicates. The publish path applies the same
   trim server-side — this is here so the chips on screen are the tags that go
   out, rather than a list that quietly loses members on the way. */
const cleanTags = list => {
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const clean = String(raw || "").replace(/[^\p{L}\p{N}\s'-]/gu, " ").replace(/\s+/g, " ").trim().toLowerCase();
    let t = clean.slice(0, 20).trim();
    if (clean.length > 20 && t.includes(" ")) t = t.slice(0, t.lastIndexOf(" "));
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    if (out.length === 13) break;
  }
  return out;
};

/* ── Taking the media back off the shelf ──────────────────────────────────────
   The photos and the clip a listing was published with are the seller's own
   work, and until now the only copy they could get at was whatever the
   marketplace re-compressed. This hands back what the ERP holds: the files
   themselves, named after the listing and numbered in the order they appear on
   it, saved one at a time because a browser will silently drop a burst.

   Anything the browser refuses to fetch cross-origin is opened in a tab
   instead, so the seller still ends up with the file. */
const safeName = t => String(t || "listing").replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").slice(0, 48).toLowerCase() || "listing";

async function downloadMedia(items, onStep) {
  let done = 0, failed = 0;
  for (const { url, name } of items) {
    try {
      const res = await fetch(url, { mode: "cors" });
      if (!res.ok) throw new Error(String(res.status));
      const href = URL.createObjectURL(await res.blob());
      const a = document.createElement("a");
      a.href = href; a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(href), 60000);
      done++;
    } catch {
      failed++;
      window.open(url, "_blank", "noopener");
    }
    onStep?.(done + failed, items.length);
    await new Promise(r => setTimeout(r, 350));
  }
  return { done, failed };
}

/* The list a listing hands over: every photo in order, the video, and — when the
   clip was cut here — the takes it was cut from, which are the only copies of
   what the camera actually saw. */
function listingMedia(listing) {
  const base = safeName(listing?.sku || listing?.listing_order_id || listing?.title);
  const ext = u => (String(u).split("?")[0].split(".").pop() || "").slice(0, 4).toLowerCase() || "jpg";
  const items = (listing?.images || [])
    .filter(u => typeof u === "string" && /^https?:/.test(u))
    .map((u, i) => ({ url: u, name: `${base}-${String(i + 1).padStart(2, "0")}.${ext(u)}` }));
  if (listing?.video && /^https?:/.test(listing.video)) items.push({ url: listing.video, name: `${base}-video.${ext(listing.video)}` });
  const takes = listing?.videoEdit?.sources || [];
  takes.forEach((u, i) => {
    if (typeof u === "string" && /^https?:/.test(u) && u !== listing.video) {
      items.push({ url: u, name: `${base}-take-${String(i + 1).padStart(2, "0")}.${ext(u)}` });
    }
  });
  return items;
}

function ImagePicker({ material, shape, selectedUrls, onChange, video, onVideoChange, videoEdit, onVideoEditChange, originals = {}, onOriginalsChange, who }) {
  const [allLibImages, setAllLibImages] = useState([]);
  const [uploading,    setUploading]    = useState(false);
  const [vidUploading, setVidUploading] = useState(false);
  const [libLoaded,    setLibLoaded]    = useState(false);
  // Library filter state — default to incoming material/shape props
  const [libStone,     setLibStone]     = useState(material || "");
  const [libShape,     setLibShape]     = useState(shape || "");
  const [libText,      setLibText]      = useState("");
  const [libAllStones, setLibAllStones] = useState(false);
  const [libMax,       setLibMax]       = useState(60);
  const fileRef = useRef(null);
  const videoRef = useRef(null);
  const takeRef = useRef(null);
  const dragSrc = useRef(null);

  // Click-to-view a selected photo + run the Canva white-background remover on it.
  // Same 3-step flow as the Background Remover module: send → edit in Canva → pull back.
  const [viewIdx, setViewIdx] = useState(null);
  const [bgBusy, setBgBusy]     = useState("");
  const [bgDesign, setBgDesign] = useState(null);
  const [bgResult, setBgResult] = useState("");
  const [bgErr, setBgErr]       = useState("");
  // The native editor — colour and tone, AI-directed, applied here rather than
  // in another tab. Background work stays with Canva alongside it.
  const [editIdx, setEditIdx] = useState(null);
  /* The video editor's sources: null while it's closed, otherwise the clips it
     opens on — the listing's own clip first, then any extra takes the seller
     just picked. More than one and they arrive as a joined timeline to trim. */
  const [editVideo, setEditVideo] = useState(null);
  const [vidStep, setVidStep] = useState("");
  const [vidErr, setVidErr] = useState("");
  /* What the photos and the video were before the editor last wrote over them.
     Editing replaces the listing's picture with a new file, and the seller only
     finds out whether they liked it by looking at it afterwards — so the way
     back is kept here until they leave the form. It matters most after
     "Apply to all", where one decision has just landed on every photo. */
  const [undoEdit, setUndoEdit] = useState(null);
  const [editedUrls, setEditedUrls] = useState(() => new Set());
  const [undoVideo, setUndoVideo] = useState(null);   // the clip as it was before the last edit
  const [seeOriginal, setSeeOriginal] = useState(""); // the untouched take, played beside the cut
  /* Every edited photo remembers the photo it was made from, as shot — an
     edit of an edit still points at the first one. The trade site sells by
     the kilo, so it takes these originals: no "Exact piece shown", no grade. */
  const noteOriginals = (urls, next) => {
    const map = { ...originals };
    next.forEach((u, i) => {
      if (u === urls[i] || !urls[i]) return;
      // Put back to its original: it's the original again, not an edit of one.
      if (originals[urls[i]] === u) { delete map[urls[i]]; return; }
      map[u] = originals[urls[i]] || urls[i];
    });
    onOriginalsChange?.(map);
  };
  const noteEdit = (urls, next) => {
    const changed = next.filter((u, i) => u !== urls[i]);
    setUndoEdit({ urls, next, count: changed.length || next.length });
    setEditedUrls(new Set(changed));
  };
  /* Offered only while the photos are still exactly as the editor left them.
     Once the seller has reordered or removed one, putting the old list back
     would quietly undo that too, so the offer withdraws instead. */
  const canUndoEdit = !!undoEdit && undoEdit.next.length === selectedUrls.length
    && undoEdit.next.every((u, i) => u === selectedUrls[i]);
  const openView = i => { setViewIdx(i); setBgDesign(null); setBgResult(""); setBgErr(""); };
  const dataURLToBlob = durl => { const [h, b] = durl.split(","); const mime = (h.match(/:(.*?);/) || [])[1] || "image/png"; const bin = atob(b); const arr = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i); return new Blob([arr], { type: mime }); };
  const urlToImageData = async url => {
    const img = await new Promise((res, rej) => { const im = new Image(); im.crossOrigin = "anonymous"; im.onload = () => res(im); im.onerror = () => rej(new Error("Could not load image")); im.src = url; });
    const c = document.createElement("canvas"); c.width = img.naturalWidth; c.height = img.naturalHeight; c.getContext("2d").drawImage(img, 0, 0);
    return { dataURL: c.toDataURL("image/jpeg", 0.9), width: img.naturalWidth, height: img.naturalHeight };
  };
  const bgSend = async () => {
    setBgBusy("send"); setBgErr(""); setBgResult("");
    try {
      const { dataURL, width, height } = await urlToImageData(selectedUrls[viewIdx]);
      const r = await fetch("/api/canva", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "create", image: dataURL, width, height, name: `Listing photo ${Date.now()}` }) });
      const d = await r.json();
      if (!r.ok) throw new Error(d.needsAuth ? "Connect Canva first — Home → Background Remover → Connect, then retry." : (d.error || "Canva error"));
      setBgDesign(d);
      if (d.edit_url) {
        // Popup window (not a new browser tab) so the app stays visible behind it.
        const w = 1180, h = 820;
        const left = Math.max(0, (window.screen.width - w) / 2), top = Math.max(0, (window.screen.height - h) / 2);
        window.open(d.edit_url, "canva-bg-remove", `width=${w},height=${h},left=${left},top=${top},resizable=yes,scrollbars=yes`);
      }
    } catch (e) { setBgErr(e.message); } finally { setBgBusy(""); }
  };
  const bgPull = async () => {
    if (!bgDesign?.design_id) return;
    setBgBusy("pull"); setBgErr("");
    try {
      const r = await fetch("/api/canva", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "export", design_id: bgDesign.design_id }) });
      const d = await r.json(); if (!r.ok) throw new Error(d.error || "Export failed");
      setBgResult(d.image);
    } catch (e) { setBgErr(e.message); } finally { setBgBusy(""); }
  };
  const bgUse = async () => {
    setBgBusy("save"); setBgErr("");
    try {
      const file = await whiteBackground(new File([dataURLToBlob(bgResult)], `cutout-${Date.now()}.png`, { type: "image/png" }));
      const newUrl = await uploadToStorage(`bg-canva/${uid()}.${file.name.split(".").pop()}`, file);
      onChange(selectedUrls.map((u, j) => j === viewIdx ? newUrl : u));
      setViewIdx(null);
    } catch (e) { setBgErr(e.message); } finally { setBgBusy(""); }
  };

  // Load ALL library images once
  useEffect(() => {
    loadK(IMG_KEY).then(imgs => {
      setAllLibImages(Array.isArray(imgs) ? imgs : []);
      setLibLoaded(true);
    });
  }, []);
  useEffect(() => onCacheRefresh(keys => {
    if (keys.includes(IMG_KEY)) loadK(IMG_KEY).then(imgs => { if (Array.isArray(imgs)) setAllLibImages(imgs); });
  }), []);

  // Sync incoming material/shape when they change (e.g. user picks stone in form)
  useEffect(() => { if (material) setLibStone(material); }, [material]);
  useEffect(() => { if (shape)    setLibShape(shape);     }, [shape]);

  // Filter library — requires at least one filter active
  const hasFilter = libStone || libShape || libText.trim();
  /* The library's own stones and shapes, most photos first — read off what's
     saved, so a stone missing from the material list still shows. */
  const libCounts = (key, within = allLibImages) => {
    const m = new Map();
    for (const img of within) {
      const v = String(img[key] || "").trim();
      if (!v) continue;
      const k = v.toLowerCase();
      const cur = m.get(k) || { label: v, n: 0 };
      cur.n++; m.set(k, cur);
    }
    return [...m.values()].sort((a, b) => b.n - a.n || a.label.localeCompare(b.label));
  };
  const libStones = libCounts("name");
  const libShapes = libCounts("category", libStone ? allLibImages.filter(i => i.name?.toLowerCase() === libStone.toLowerCase()) : allLibImages);
  const libImagesAll = !hasFilter ? [] : allLibImages.filter(img => {
    if (libStone && img.name?.toLowerCase() !== libStone.toLowerCase()) return false;
    if (libShape && img.category?.toLowerCase() !== libShape.toLowerCase()) return false;
    if (libText.trim() && !(img.name?.toLowerCase().includes(libText.toLowerCase()) ||
                             img.category?.toLowerCase().includes(libText.toLowerCase()))) return false;
    return true;
  });
  const libImages = libImagesAll.slice(0, libMax);

  const toggle = url => onChange(
    selectedUrls.includes(url) ? selectedUrls.filter(u => u !== url) : [...selectedUrls, url]
  );

  const handleFiles = async files => {
    if (!files?.length) return;
    setUploading(true);
    const results = await Promise.allSettled(
      Array.from(files).map(async picked => {
        const file = await whiteBackground(picked);
        const ext = file.name.split(".").pop().toLowerCase() || "jpg";
        return uploadToStorage(`listing-photos/${uid()}.${ext}`, file);
      })
    );
    const newUrls = results.filter(r => r.status === "fulfilled").map(r => r.value);
    setUploading(false);
    if (newUrls.length) onChange([...selectedUrls, ...newUrls]);
  };

  /* One listing video — Etsy/eBay each allow exactly one — but a listing is
     often shot in two or three takes. So several files can be handed in at
     once: the first is uploaded and becomes the listing's clip, and the rest
     are carried straight into the editor as extra takes, unuploaded, to be
     trimmed and joined into that single video. Only what the seller keeps is
     ever uploaded twice. */
  const handleVideoFiles = async files => {
    const [first, ...rest] = [...(files || [])];
    if (!first || !onVideoChange) return;
    setVidUploading(true); setVidErr(""); setVidStep("");
    try {
      // Over storage's 50 MB (4K off a DJI) → shrunk to 1080p here first.
      const { fitVideoForStorage } = await import("./videoLab.js");
      const big = first.size > 44 * 1024 * 1024;
      if (big) setVidStep("Making a 1080p copy… 0%");
      const file = await fitVideoForStorage(first, { onProgress: p => setVidStep(`Making a 1080p copy… ${Math.round(p * 100)}%`) });
      setVidStep(big ? "Uploading the 1080p copy…" : "");
      const ext = (file.name.split(".").pop() || "mp4").toLowerCase();
      const url = await uploadToStorage(`listing-videos/${uid()}.${ext}`, file);
      onVideoChange(url);
      if (rest.length) setEditVideo({ urls: [url, ...rest] });
    } catch (e) {
      // A deploy since this tab opened removes the old video-tool file; say so plainly (no auto-reload: it would lose unsaved edits).
      const stale = /Failed to fetch dynamically imported module|Importing a module script failed|dynamically imported/i.test(String(e?.message || e));
      setVidErr(stale ? "The ERP was updated while this was open. Save your changes, then press Update now (or reload) and add the video again." : (e.message || String(e)));
    }
    setVidUploading(false); setVidStep("");
  };

  // Drag-to-reorder selected thumbnails
  const onImgDragStart = (i, e) => {
    dragSrc.current = i;
    // Some browsers won't begin a drag unless dataTransfer carries something.
    try { e?.dataTransfer?.setData("text/plain", String(i)); if (e?.dataTransfer) e.dataTransfer.effectAllowed = "move"; } catch {}
  };
  const onImgDrop = i => {
    if (dragSrc.current === null || dragSrc.current === i) return;
    const next = [...selectedUrls];
    const [moved] = next.splice(dragSrc.current, 1);
    next.splice(i, 0, moved);
    onChange(next);
    dragSrc.current = null;
  };

  const selSx = { width: "100%", padding: "6px 10px", borderRadius: 7, border: `1.5px solid ${C.border}`,
    fontSize: 12, background: C.card, color: C.ink, outline: "none", cursor: "pointer" };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>

      {/* ── 1. Upload drop zone (top) ── */}
      <div onDrop={e => { e.preventDefault(); handleFiles(e.dataTransfer.files); }}
        onDragOver={e => e.preventDefault()}
        onClick={() => fileRef.current?.click()}
        style={{ border: `2px dashed ${C.border}`, borderRadius: 8, padding: "14px 12px",
          textAlign: "center", cursor: "pointer", background: C.card }}>
        <input ref={fileRef} type="file" accept="image/*,.heic,.heif" multiple style={{ display: "none" }}
          onChange={e => handleFiles(e.target.files)} />
        {uploading
          ? <div style={{ fontSize: 12, color: C.inkMid, display: "flex", alignItems: "center", justifyContent: "center", gap: 8 }}>
              <Spinner /> Uploading & saving to library…
            </div>
          : <>
              <div style={{ fontSize: 20, marginBottom: 3 }}>📷</div>
              <div style={{ fontSize: 12, fontWeight: 600, color: C.inkMid }}>Drop photos or click to upload</div>
              <div style={{ fontSize: 11, color: C.inkFaint, marginTop: 2 }}>Auto-saved to Image Library · JPEG, PNG, WEBP</div>
            </>
        }
      </div>

      {/* ── 2. Selected strip — drag to reorder ── */}
      {selectedUrls.length > 0 && (
        <div>
          <div style={{ fontSize: 10, fontWeight: 700, textTransform: "uppercase", letterSpacing: .6,
            color: C.inkFaint, marginBottom: 6 }}>
            Selected ({selectedUrls.length}) · drag to reorder · first = cover
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 7 }}>
            {selectedUrls.map((url, i) => (
              <div key={url + i} draggable
                onDragStart={e => onImgDragStart(i, e)}
                onDragOver={e => { e.preventDefault(); e.dataTransfer.dropEffect = "move"; }}
                onDrop={e => { e.preventDefault(); onImgDrop(i); }}
                onClick={() => openView(i)}
                title="Click to view · remove background"
                style={{ width: 72, height: 72, borderRadius: 8, overflow: "hidden", flexShrink: 0, position: "relative",
                  border: `2.5px solid ${i === 0 ? C.gold : C.border}`, cursor: "pointer" }}>
                <img src={url} alt="" draggable={false} style={{ width: "100%", height: "100%", objectFit: "cover", pointerEvents: "none" }} />
                {i === 0 && (
                  <div style={{ position: "absolute", top: 3, left: 3, background: C.gold, color: "#fff",
                    borderRadius: 4, fontSize: 8, fontWeight: 700, padding: "1px 5px", letterSpacing: .3 }}>COVER</div>
                )}
                <div style={{ position: "absolute", bottom: 3, left: 3, background: "rgba(0,0,0,.55)", color: "#fff", borderRadius: 4, fontSize: 9, padding: "0 4px", pointerEvents: "none" }}>✂️</div>
                {/* The stored file itself, untouched: no resize, no re-encode. */}
                <button type="button" title="Download this photo (full quality)"
                  onClick={e => {
                    e.stopPropagation();
                    const ext = (String(url).split("?")[0].split(".").pop() || "jpg").slice(0, 4).toLowerCase();
                    downloadMedia([{ url, name: `photo-${String(i + 1).padStart(2, "0")}.${ext}` }]);
                  }}
                  style={{ position: "absolute", bottom: 3, right: 3, background: "rgba(0,0,0,.65)", color: "#fff",
                    border: "none", borderRadius: 4, width: 20, height: 18, cursor: "pointer", padding: 0,
                    display: "flex", alignItems: "center", justifyContent: "center", fontSize: 11, lineHeight: 1 }}>⤓</button>
                {editedUrls.has(url) && (
                  <div style={{ position: "absolute", top: 24, right: 3, background: C.green, color: "#fff",
                    borderRadius: 4, fontSize: 8, fontWeight: 700, padding: "1px 5px", letterSpacing: .3, pointerEvents: "none" }}>EDITED</div>
                )}
                <button onClick={e => { e.stopPropagation(); onChange(selectedUrls.filter((_, j) => j !== i)); }}
                  style={{ position: "absolute", top: 3, right: 3, background: "rgba(0,0,0,.65)", color: "#fff",
                    border: "none", borderRadius: "50%", width: 18, height: 18, cursor: "pointer",
                    display: "flex", alignItems: "center", justifyContent: "center", fontSize: 12, lineHeight: 1 }}>×</button>
              </div>
            ))}
          </div>
          {canUndoEdit && (
            <div style={{ marginTop: 8, display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap",
              background: C.greenBg, border: `1px solid ${C.green}40`, borderRadius: 8, padding: "8px 10px" }}>
              <span style={{ fontSize: 11.5, fontWeight: 800, color: C.green }}>
                ✓ {undoEdit.count} photo{undoEdit.count === 1 ? "" : "s"} replaced with the edited version{undoEdit.count === 1 ? "" : "s"}
              </span>
              <span style={{ flex: 1 }} />
              <button onClick={() => { onChange(undoEdit.urls); setUndoEdit(null); setEditedUrls(new Set()); }}
                style={{ background: "transparent", color: C.ink, border: `1px solid ${C.border}`, borderRadius: 7,
                  padding: "5px 11px", fontSize: 11.5, fontWeight: 800, cursor: "pointer" }}>
                Put the originals back
              </button>
            </div>
          )}
        </div>
      )}

      {/* ── Photo viewer + Canva white-background remover ── */}
      {viewIdx != null && selectedUrls[viewIdx] && (
        <div onMouseDown={() => setViewIdx(null)} style={{ position: "fixed", inset: 0, zIndex: 2000, background: "rgba(20,15,8,.72)", display: "grid", placeItems: "center", padding: 20 }}>
          <div onMouseDown={e => e.stopPropagation()} style={{ width: "min(560px,100%)", background: C.surface, borderRadius: 14, overflow: "hidden", boxShadow: "0 24px 80px rgba(0,0,0,.4)" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "12px 16px", borderBottom: `1px solid ${C.border}` }}>
              <div style={{ fontSize: 14, fontWeight: 800, color: C.ink }}>Photo {viewIdx + 1} of {selectedUrls.length}</div>
              <div style={{ flex: 1 }} />
              {/* Fetched to a blob: a plain download link to another origin just opens the image. */}
              <button onClick={async () => {
                const url = bgResult || selectedUrls[viewIdx];
                const base = ([material, shape].filter(Boolean).join(" ") || "photo").replace(/[^\w-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "photo";
                try {
                  const blob = await (await fetch(url, { mode: "cors" })).blob();
                  const ext = (blob.type.split("/")[1] || "jpg").replace("jpeg", "jpg").split("+")[0];
                  const a = document.createElement("a");
                  a.href = URL.createObjectURL(blob);
                  a.download = `${base}-${viewIdx + 1}.${ext}`;
                  a.click();
                  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
                } catch { window.open(url, "_blank"); }
              }} title="Download this photo"
                style={{ background: C.card, color: C.ink, border: `1px solid ${C.border}`, borderRadius: 8, padding: "6px 12px", fontSize: 12.5, fontWeight: 700, cursor: "pointer", marginRight: 10 }}>⤓ Download</button>
              <button onClick={() => setViewIdx(null)} style={{ background: "none", border: "none", fontSize: 22, color: C.inkMid, cursor: "pointer", lineHeight: 1 }}>×</button>
            </div>
            <div style={{ padding: 16 }}>
              <div style={{ width: "100%", aspectRatio: "1", background: "repeating-conic-gradient(#eee 0% 25%, #fff 0% 50%) 50%/20px 20px", borderRadius: 10, overflow: "hidden", display: "grid", placeItems: "center", border: `1px solid ${C.border}` }}>
                <img src={bgResult || selectedUrls[viewIdx]} alt="" style={{ maxWidth: "100%", maxHeight: "100%", objectFit: "contain" }} />
              </div>
              {bgErr && <div style={{ marginTop: 10, fontSize: 12, color: C.red, background: C.redBg, border: `1px solid ${C.red}30`, borderRadius: 8, padding: "8px 10px" }}>{bgErr}</div>}
              <div style={{ marginTop: 12, display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                {!bgResult ? <>
                  <button onClick={() => { setEditIdx(viewIdx); setViewIdx(null); }}
                    style={{ background: C.ink, color: "#FAF0DC", border: "none", borderRadius: 8, padding: "9px 15px", fontSize: 13, fontWeight: 850, cursor: "pointer" }}>
                    🎛 Edit photo
                  </button>
                  {!bgDesign
                    ? <button onClick={bgSend} disabled={!!bgBusy} style={{ background: "#7B3FF2", color: "#fff", border: "none", borderRadius: 8, padding: "9px 15px", fontSize: 13, fontWeight: 850, cursor: bgBusy ? "wait" : "pointer" }}>{bgBusy === "send" ? "Opening Canva…" : "✂️ Remove background (Canva)"}</button>
                    : <>
                        <span style={{ fontSize: 12, color: C.inkMid }}>Removed the background in Canva? Pull it back:</span>
                        <button onClick={bgPull} disabled={!!bgBusy} style={{ background: C.green, color: "#fff", border: "none", borderRadius: 8, padding: "9px 15px", fontSize: 13, fontWeight: 850, cursor: bgBusy ? "wait" : "pointer" }}>{bgBusy === "pull" ? "Pulling…" : "⬇ Get result"}</button>
                        <button onClick={bgSend} disabled={!!bgBusy} style={{ background: C.card, color: C.ink, border: `1px solid ${C.border}`, borderRadius: 8, padding: "9px 12px", fontSize: 12, fontWeight: 700, cursor: "pointer" }}>Reopen Canva</button>
                      </>}
                </> : <>
                  <span style={{ fontSize: 12, fontWeight: 800, color: C.green }}>✓ Background removed</span>
                  <button onClick={bgUse} disabled={!!bgBusy} style={{ background: C.green, color: "#fff", border: "none", borderRadius: 8, padding: "9px 15px", fontSize: 13, fontWeight: 850, cursor: bgBusy ? "wait" : "pointer" }}>{bgBusy === "save" ? "Saving…" : "Use this photo"}</button>
                  <button onClick={() => setBgResult("")} style={{ background: C.card, color: C.ink, border: `1px solid ${C.border}`, borderRadius: 8, padding: "9px 12px", fontSize: 12, fontWeight: 700, cursor: "pointer" }}>Discard</button>
                </>}
              </div>
              <div style={{ marginTop: 10, fontSize: 11, color: C.inkFaint, lineHeight: 1.4 }}>Edit photo does colour and tone here — tell it what you want and the AI sets the sliders. Remove background opens the photo in Canva, then pulls the clean cutout back. Needs Canva connected (Home → Background Remover).</div>
            </div>
          </div>
        </div>
      )}

      {editVideo && video && (
        <Suspense fallback={
          <div style={{ position: "fixed", inset: 0, zIndex: 2100, background: "rgba(20,15,8,.78)",
            display: "grid", placeItems: "center", color: "#FAF0DC", fontSize: 13, fontWeight: 700 }}>
            Loading the video editor…
          </div>
        }>
          <VideoEditor
            key={editVideo.urls.length}
            urls={editVideo.urls}
            recipe={editVideo.recipe || null}
            onSave={(newUrl, made) => {
              setUndoVideo(video);
              onVideoChange(newUrl);
              /* The edit is kept beside the video, not folded into it: the takes
                 it came from, the cuts, the look, and who last touched it. That
                 is what lets whoever opens this listing next see the original,
                 move one thing, and re-render — rather than inheriting a file
                 nobody can undo. */
              onVideoEditChange?.(made ? { ...made, by: who || "" } : null);
            }}
            onClose={() => setEditVideo(null)}
          />
        </Suspense>
      )}

      {seeOriginal && (
        <div onMouseDown={e => e.target === e.currentTarget && setSeeOriginal("")}
          style={{ position: "fixed", inset: 0, zIndex: 2100, background: "rgba(20,15,8,.78)",
            display: "grid", placeItems: "center", padding: 20 }}>
          <div style={{ background: C.bg, borderRadius: 14, padding: 14, display: "grid", gap: 10,
            width: "min(760px,100%)", boxShadow: "0 24px 80px rgba(0,0,0,.45)" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <span style={{ fontSize: 13, fontWeight: 800, color: C.ink }}>The original take</span>
              <span style={{ fontSize: 11, color: C.inkFaint }}>as it was shot — the edit was made from this</span>
              <span style={{ flex: 1 }} />
              <button onClick={() => setSeeOriginal("")}
                style={{ background: "none", border: "none", fontSize: 22, color: C.inkMid, cursor: "pointer", lineHeight: 1 }}>×</button>
            </div>
            <video src={seeOriginal} controls autoPlay playsInline
              style={{ width: "100%", maxHeight: "70vh", background: "#000", borderRadius: 10 }} />
          </div>
        </div>
      )}

      {editIdx != null && selectedUrls[editIdx] && (
        <PhotoEditor
          url={selectedUrls[editIdx]}
          original={originals[selectedUrls[editIdx]] || ""}
          photos={selectedUrls}
          index={editIdx}
          onSave={newUrl => { const next = selectedUrls.map((u, j) => (j === editIdx ? newUrl : u)); noteOriginals(selectedUrls, next); noteEdit(selectedUrls, next); onChange(next); }}
          onSaveAll={next => { noteOriginals(selectedUrls, next); noteEdit(selectedUrls, next); onChange(next); }}
          onAdd={u => {
            // The studio shot goes in after its photo, remembered as made from that photo's original.
            const src = selectedUrls[editIdx];
            onOriginalsChange?.({ ...originals, [u]: originals[src] || src });
            onChange([...selectedUrls.slice(0, editIdx + 1), u, ...selectedUrls.slice(editIdx + 1)]);
            setEditIdx(editIdx + 1);
          }}
          onClose={() => setEditIdx(null)}
        />
      )}

      {/* ── 2b. Listing video (optional) — one per listing (Etsy/eBay) ── */}
      {onVideoChange && (
        <div>
          <div style={{ fontSize: 10, fontWeight: 700, textTransform: "uppercase", letterSpacing: .6,
            color: C.inkFaint, marginBottom: 6 }}>
            Video (optional) · MP4 · several takes, trimmed into one
          </div>
          {video ? (
            <div style={{ display: "flex", gap: 10, alignItems: "flex-start", flexWrap: "wrap" }}>
              <div style={{ position: "relative", width: 120, height: 120, borderRadius: 8, overflow: "hidden",
                border: `2px solid ${C.gold}`, background: "#000" }}>
                <video src={video} muted playsInline preload="metadata" controls
                  style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                <button onClick={() => onVideoChange("")}
                  style={{ position: "absolute", top: 3, right: 3, background: "rgba(0,0,0,.65)", color: "#fff",
                    border: "none", borderRadius: "50%", width: 18, height: 18, cursor: "pointer",
                    display: "flex", alignItems: "center", justifyContent: "center", fontSize: 12, lineHeight: 1 }}>×</button>
              </div>
              {/* The same door the photos have. Trimming to Etsy's 15 seconds is
                  the reason it exists, and it costs nothing: a cut that leaves
                  the colour alone copies the original frames across. */}
              <div style={{ display: "grid", gap: 6 }}>
                <button onClick={() => setEditVideo(videoEdit?.sources?.length
                  ? { urls: videoEdit.sources, recipe: videoEdit }
                  : { urls: [video] })}
                  style={{ background: C.ink, color: "#FAF0DC", border: "none", borderRadius: 8,
                    padding: "9px 15px", fontSize: 13, fontWeight: 850, cursor: "pointer" }}>
                  🎬 Edit video
                </button>
                {/* A second take, shot after the first was already attached:
                    it goes straight onto the timeline behind this clip, and the
                    listing keeps the one video it is allowed. */}
                <input ref={takeRef} type="file" accept="video/*" multiple style={{ display: "none" }}
                  onChange={e => {
                    const fs = [...(e.target.files || [])]; e.target.value = "";
                    if (!fs.length) return;
                    // New takes go behind whatever is already on the timeline —
                    // the edited cut if there is one, the raw clip otherwise.
                    const base = videoEdit?.sources?.length ? videoEdit.sources : [video];
                    setEditVideo({ urls: [...base, ...fs], recipe: videoEdit?.sources?.length ? videoEdit : null });
                  }} />
                <button onClick={() => takeRef.current?.click()}
                  style={{ background: "transparent", color: C.ink, border: `1px solid ${C.border}`, borderRadius: 8,
                    padding: "8px 13px", fontSize: 12, fontWeight: 800, cursor: "pointer" }}>
                  ＋ Add another video
                </button>
                <div style={{ fontSize: 10.5, color: C.inkFaint, lineHeight: 1.5, maxWidth: 230 }}>
                  Trim to Etsy's 15 seconds, join takes, crop and grade. A trim or a join on
                  its own is lossless — the original frames, re-cut.
                </div>
                {undoVideo && (
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap",
                    background: C.greenBg, border: `1px solid ${C.green}40`, borderRadius: 8, padding: "6px 9px", maxWidth: 230 }}>
                    <span style={{ fontSize: 11, fontWeight: 800, color: C.green }}>✓ Edited clip in place</span>
                    <button onClick={() => { onVideoChange(undoVideo); setUndoVideo(null); }}
                      style={{ background: "transparent", color: C.ink, border: `1px solid ${C.border}`, borderRadius: 7,
                        padding: "4px 9px", fontSize: 11, fontWeight: 800, cursor: "pointer" }}>
                      Undo that edit
                    </button>
                  </div>
                )}
                {/* Who cut this, from what, and the way back — kept with the
                    listing rather than in this browser tab, so the person who
                    opens it tomorrow gets the same offer. */}
                {videoEdit?.sources?.length > 0 && (
                  <div style={{ display: "grid", gap: 6, maxWidth: 230,
                    background: C.card, border: `1px solid ${C.border}`, borderRadius: 8, padding: "7px 9px" }}>
                    <div style={{ fontSize: 11, color: C.inkMid, lineHeight: 1.5 }}>
                      Cut from {videoEdit.sources.length} take{videoEdit.sources.length !== 1 ? "s" : ""}
                      {videoEdit.seconds ? ` · ${(+videoEdit.seconds).toFixed(1)}s` : ""}
                      {videoEdit.by ? ` · by ${videoEdit.by}` : ""}
                      {videoEdit.at ? ` · ${new Date(videoEdit.at).toLocaleDateString()}` : ""}
                    </div>
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      <button onClick={() => setSeeOriginal(videoEdit.sources[0])}
                        style={{ background: "transparent", color: C.ink, border: `1px solid ${C.border}`, borderRadius: 7,
                          padding: "4px 9px", fontSize: 11, fontWeight: 800, cursor: "pointer" }}>
                        See the original
                      </button>
                      <button onClick={() => {
                        if (!confirm("Put the original take back as the listing video? The edit is thrown away; the takes are kept.")) return;
                        setUndoVideo(null);
                        onVideoChange(videoEdit.sources[0]);
                        onVideoEditChange?.(null);
                      }}
                        style={{ background: "transparent", color: C.ink, border: `1px solid ${C.border}`, borderRadius: 7,
                          padding: "4px 9px", fontSize: 11, fontWeight: 800, cursor: "pointer" }}>
                        Reset to the original
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div onClick={() => !vidUploading && videoRef.current?.click()}
              style={{ border: `2px dashed ${C.border}`, borderRadius: 8, padding: "12px",
                textAlign: "center", cursor: vidUploading ? "default" : "pointer", background: C.card }}>
              <input ref={videoRef} type="file" accept="video/*" multiple style={{ display: "none" }}
                onChange={e => { const fs = [...(e.target.files || [])]; e.target.value = ""; handleVideoFiles(fs); }} />
              {vidUploading
                ? <div style={{ fontSize: 12, color: C.inkMid, display: "flex", alignItems: "center", justifyContent: "center", gap: 8 }}><Spinner /> {vidStep || "Uploading video…"}</div>
                : <>
                    <div style={{ fontSize: 12, fontWeight: 600, color: C.inkMid }}>🎬 Add a video</div>
                    <div style={{ fontSize: 10.5, color: C.inkFaint, marginTop: 3 }}>Pick several takes and they open in the editor, joined, to trim into one. 4K clips over 50 MB are saved as a 1080p copy.</div>
                  </>}
              {vidErr && !vidUploading && <div style={{ fontSize: 11.5, color: C.red, marginTop: 6, fontWeight: 600 }}>⚠️ {vidErr}</div>}
            </div>
          )}
        </div>
      )}

      {/* ── 3. From Image Library (bottom) — filter by stone + shape, same as save ── */}
      {libLoaded && (
        <div style={{ borderTop: `1px solid ${C.border}`, paddingTop: 12 }}>
          <div style={{ fontSize: 10, fontWeight: 700, textTransform: "uppercase", letterSpacing: .6,
            color: C.inkFaint, marginBottom: 8 }}>
            From Image Library
            <span style={{ fontWeight: 400, textTransform: "none", letterSpacing: 0, marginLeft: 6, color: C.inkFaint }}>
              ({allLibImages.length} saved)
            </span>
          </div>

          {/* Search, then tap a stone and a shape: the library's own names,
              most photos first. This piece's stone leads when it has photos. */}
          {(() => {
            const q = libText.trim().toLowerCase();
            const mine = String(material || "").toLowerCase();
            const stones = [...libStones.filter(x => x.label.toLowerCase() === mine), ...libStones.filter(x => x.label.toLowerCase() !== mine)]
              .filter(x => !q || x.label.toLowerCase().includes(q));
            const shown = q || libAllStones ? stones : stones.slice(0, 12);
            const chip = (on, label, n, onClick, key, mark) => (
              <button key={key} type="button" onClick={onClick}
                style={{ display: "inline-flex", alignItems: "center", gap: 5, padding: "6px 10px", borderRadius: 999, cursor: "pointer",
                  border: `1px solid ${on ? C.ink : C.border}`, background: on ? C.ink : C.card, color: on ? "#fff" : C.ink,
                  fontSize: 12.5, fontWeight: on ? 700 : 500, whiteSpace: "nowrap" }}>
                {mark && <span style={{ fontSize: 10, color: on ? "#fff" : C.gold }}>●</span>}
                {label}<span style={{ fontSize: 11, opacity: .6 }}>{n}</span>
              </button>
            );
            const libStoneKnown = !libStone || libStones.some(x => x.label.toLowerCase() === libStone.toLowerCase());
            return <>
              <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
                <input value={libText} onChange={e => setLibText(e.target.value)}
                  placeholder={`Search ${libStones.length} stones…`}
                  style={{ ...selSx, flex: 1, minWidth: 0, boxSizing: "border-box" }} />
                {hasFilter && <button type="button" onClick={() => { setLibStone(""); setLibShape(""); setLibText(""); setLibMax(60); }}
                  style={{ border: `1px solid ${C.border}`, background: C.card, color: C.inkMid, borderRadius: 8, padding: "0 12px", fontSize: 12, fontWeight: 700, cursor: "pointer" }}>Clear</button>}
              </div>
              <div style={{ fontSize: 10.5, fontWeight: 700, color: C.inkFaint, letterSpacing: .4, marginBottom: 5 }}>STONE</div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 8 }}>
                {!libStoneKnown && chip(true, libStone, 0, () => setLibStone(""), "_cur")}
                {shown.map(x => chip(libStone.toLowerCase() === x.label.toLowerCase(), x.label, x.n,
                  () => { setLibStone(libStone.toLowerCase() === x.label.toLowerCase() ? "" : x.label); setLibShape(""); setLibMax(60); },
                  x.label, x.label.toLowerCase() === mine))}
                {!q && stones.length > 12 && (
                  <button type="button" onClick={() => setLibAllStones(v => !v)}
                    style={{ border: "none", background: "transparent", color: C.blue, fontSize: 12.5, fontWeight: 700, cursor: "pointer", padding: "6px 4px" }}>
                    {libAllStones ? "Fewer" : `All ${stones.length} stones`}</button>
                )}
                {q && !stones.length && <span style={{ fontSize: 11.5, color: C.inkFaint, padding: "6px 0" }}>No stone called that in the library</span>}
              </div>
              {libShapes.length > 0 && <>
                <div style={{ fontSize: 10.5, fontWeight: 700, color: C.inkFaint, letterSpacing: .4, marginBottom: 5 }}>SHAPE</div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 10 }}>
                  {libShapes.map(x => chip(libShape.toLowerCase() === x.label.toLowerCase(), x.label, x.n,
                    () => { setLibShape(libShape.toLowerCase() === x.label.toLowerCase() ? "" : x.label); setLibMax(60); }, x.label))}
                </div>
              </>}
              {!libStoneKnown && <div style={{ fontSize: 11, color: C.amber, marginBottom: 8 }}>No photos saved for {libStone} yet — pick another stone above.</div>}
            </>;
          })()}

          {!hasFilter && (
            <div style={{ fontSize: 11, color: C.inkFaint }}>Tap a stone or a shape to see its photos</div>
          )}
          {hasFilter && libImages.length === 0 && (
            <div style={{ fontSize: 11, color: C.inkFaint }}>No photos for that — tap another stone or shape</div>
          )}
          {libImages.length > 0 && <div style={{ fontSize: 11, color: C.inkMid, marginBottom: 6 }}>{libImagesAll.length} photo{libImagesAll.length === 1 ? "" : "s"} · tap to add</div>}
          {libImages.length > 0 && (
            <>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                {libImages.map(img => {
                  const isVid = img.mediaType === "video" || img.isVideo || isVideoUrl(img.imageUrl);
                  const sel = isVid ? video === img.imageUrl : selectedUrls.includes(img.imageUrl);
                  const pickVideo = isVid && onVideoChange;
                  return (
                    <div key={img.id} onClick={() => pickVideo ? onVideoChange(sel ? "" : img.imageUrl) : (!isVid && toggle(img.imageUrl))}
                      title={[img.name, img.category].filter(Boolean).join(" · ")}
                      style={{ width: 84, height: 84, borderRadius: 7, overflow: "hidden", cursor: (pickVideo || !isVid) ? "pointer" : "default", flexShrink: 0,
                        border: `2.5px solid ${sel ? (isVid ? C.gold : C.green) : C.border}`, position: "relative", transition: "border-color .15s", background: isVid ? "#000" : undefined }}>
                      {isVid
                        ? <video src={img.imageUrl} muted playsInline preload="metadata" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                        : <img src={img.imageUrl} alt="" loading="lazy" style={{ width: "100%", height: "100%", objectFit: "cover" }} />}
                      {isVid && <div style={{ position: "absolute", top: 2, left: 2, fontSize: 10 }}>🎬</div>}
                      {sel && (
                        <div style={{ position: "absolute", bottom: 2, right: 2, background: isVid ? C.gold : C.green,
                          color: "#fff", borderRadius: "50%", width: 15, height: 15,
                          display: "flex", alignItems: "center", justifyContent: "center", fontSize: 9, fontWeight: 700 }}>✓</div>
                      )}
                    </div>
                  );
                })}
              </div>
              {libImagesAll.length > libImages.length && (
                <button type="button" onClick={() => setLibMax(n => n + 60)}
                  style={{ marginTop: 8, border: `1px solid ${C.border}`, background: C.card, color: C.ink, borderRadius: 8, padding: "7px 12px", fontSize: 12, fontWeight: 700, cursor: "pointer" }}>
                  Show more ({libImagesAll.length - libImages.length} left)</button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

/* Mark several sold from the grid's selection bar: Record Sale's own fields,
   asked once for the lot, with a sale price per piece. It is the confirm too —
   it names the count and lists every title before anything is written. */
function BulkMarkSoldModal({ rows, skipped, onSave, onClose }) {
  const priceOf = (l, key) => {
    const p = PLATFORMS.find(x => x.key === key) || PLATFORMS.find(x => !x.coming && l.platforms?.[x.key]?.status === "active");
    return p ? (l[p.priceField] || "") : "";
  };
  const [form, setForm] = useState({ platform: "manual", platform_order_id: "", buyer_name: "", buyer_country: "",
    date: new Date().toISOString().slice(0, 10), notes: "", remove_other_platforms: true });
  const [prices, setPrices] = useState(() => Object.fromEntries(rows.map(l => [l.id, priceOf(l, null)])));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));
  const uniques = rows.filter(l => l.type === "unique");
  const liveKeys = new Set(uniques.flatMap(l => PLATFORMS.filter(p => !p.coming && p.key !== form.platform && l.platforms?.[p.key]?.status === "active").map(p => p.key)));
  const otherLive = PLATFORMS.filter(p => liveKeys.has(p.key) && p.key !== "store").map(p => p.label);
  const onStore = liveKeys.has("store");
  const nRep = rows.length - uniques.length;
  const save = async () => {
    setBusy(true); setErr("");
    try { await onSave(rows, form, prices); }
    catch (e) { setErr(e.message || String(e)); setBusy(false); }
  };

  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,.55)", zIndex: 300,
      display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
      <div style={{ background: C.bg, borderRadius: 14, width: "100%", maxWidth: 620, maxHeight: "92vh", display: "flex", flexDirection: "column",
        boxShadow: "0 24px 80px rgba(0,0,0,.3)", overflow: "hidden" }}>
        <div style={{ background: C.surface, borderBottom: `1px solid ${C.border}`,
          padding: "14px 20px", display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <div>
            <div style={{ fontWeight: 700, fontSize: 15 }}>Mark {rows.length} as sold</div>
            <div style={{ fontSize: 11, color: C.inkFaint, marginTop: 2 }}>
              Records a sale for each, as Record Sale does{skipped ? ` · ${skipped} already sold, skipped` : ""}
            </div>
          </div>
          <button onClick={onClose} disabled={busy} style={{ background: "none", border: "none", cursor: "pointer", color: C.inkFaint, fontSize: 20 }}>×</button>
        </div>

        <div style={{ padding: "16px 20px", display: "flex", flexDirection: "column", gap: 12, overflowY: "auto" }}>
          <Grid cols={2}>
            <div>
              <Label>Platform sold on</Label>
              <select value={form.platform} onChange={e => {
                const key = e.target.value;
                set("platform", key);
                if (PLATFORMS.some(x => x.key === key)) setPrices(Object.fromEntries(rows.map(l => [l.id, priceOf(l, key)])));
              }} style={FI()}>
                {PLATFORMS.filter(p => !p.coming).map(p => <option key={p.key} value={p.key}>{p.icon} {p.label}</option>)}
                <option value="manual">✏️ Manual / Other</option>
              </select>
            </div>
            <div>
              <Label>Date</Label>
              <input type="date" value={form.date} onChange={e => set("date", e.target.value)} style={FI()} />
            </div>
            <div>
              <Label>Platform order ID (optional)</Label>
              <input value={form.platform_order_id} onChange={e => set("platform_order_id", e.target.value)} style={FI()} placeholder="e.g. 3456789012" />
            </div>
            <div>
              <Label>Buyer name (optional)</Label>
              <input value={form.buyer_name} onChange={e => set("buyer_name", e.target.value)} style={FI()} />
            </div>
            <div>
              <Label>Buyer country (optional)</Label>
              <input value={form.buyer_country} onChange={e => set("buyer_country", e.target.value)} style={FI()} placeholder="India, USA…" />
            </div>
            <div>
              <Label>Notes</Label>
              <input value={form.notes} onChange={e => set("notes", e.target.value)} style={FI()} />
            </div>
          </Grid>

          <div>
            <Label>Pieces · sale price (INR)</Label>
            <div style={{ border: `1px solid ${C.border}`, borderRadius: 8, maxHeight: 240, overflowY: "auto" }}>
              {rows.map((l, i) => (
                <div key={l.id} style={{ display: "flex", alignItems: "center", gap: 10, padding: "6px 10px", borderTop: i ? `1px solid ${C.border}` : "none", fontSize: 12.5 }}>
                  <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={l.title}>{l.title || l.id}</span>
                  {l.type === "repeatable" && <span style={{ fontSize: 10.5, color: C.blue }}>🔁</span>}
                  <input type="number" value={prices[l.id] ?? ""} onChange={e => setPrices(p => ({ ...p, [l.id]: e.target.value }))}
                    style={{ ...FI(), width: 110, padding: "5px 8px" }} placeholder="0" />
                </div>
              ))}
            </div>
          </div>

          {uniques.length > 0 && (otherLive.length > 0 || onStore) && (
            <div style={{ background: C.amberBg, border: `1px solid ${C.amber}50`, borderRadius: 8, padding: "10px 14px", fontSize: 12, color: C.ink, lineHeight: 1.5 }}>
              <label style={{ display: "flex", alignItems: "flex-start", gap: 9, cursor: "pointer" }}>
                <input type="checkbox" checked={!!form.remove_other_platforms} onChange={e => set("remove_other_platforms", e.target.checked)} style={{ marginTop: 2, accentColor: C.amber }} />
                <span><strong>Unique items</strong> — after recording these sales, {otherLive.length > 0 && <>remove the {uniques.length} unique piece{uniques.length === 1 ? "" : "s"} from <strong>{otherLive.join(", ")}</strong>{onStore ? " and " : "."}</>}{onStore && <>keep {otherLive.length ? "them" : "them"} on show as <strong>Sold</strong> on the EE store.</>}</span>
              </label>
            </div>
          )}
          {nRep > 0 && (
            <div style={{ background: C.blueBg, border: `1px solid ${C.blue}30`, borderRadius: 8, padding: "10px 14px", fontSize: 12, color: C.ink }}>
              🔁 {nRep} repeatable item{nRep === 1 ? "" : "s"} — remaining stock stays listed on all platforms.
            </div>
          )}
          {err && <div style={{ color: C.red, fontSize: 12.5 }}>⚠ {err}</div>}
        </div>

        <div style={{ background: C.surface, borderTop: `1px solid ${C.border}`, padding: "14px 20px", display: "flex", gap: 10 }}>
          <button onClick={save} disabled={busy}
            style={{ flex: 1, background: C.green, color: "#fff", border: "none", borderRadius: 8, padding: "11px 0", fontSize: 14, fontWeight: 700, cursor: busy ? "wait" : "pointer", opacity: busy ? .7 : 1 }}>
            {busy ? "Recording…" : `✓ Record ${rows.length} sale${rows.length === 1 ? "" : "s"}`}
          </button>
          <button onClick={onClose} disabled={busy}
            style={{ padding: "11px 20px", background: C.surface, border: `1.5px solid ${C.border}`, borderRadius: 8, fontSize: 13, cursor: "pointer", color: C.ink }}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════════════════
   MARK AS SOLD MODAL
══════════════════════════════════════════════════════════════════════════ */
function MarkSoldModal({ listing, orders, onSave, onClose }) {
  const livePlatforms = PLATFORMS.filter(p => !p.coming && listing.platforms?.[p.key]?.status === "active");

  const [form, setForm] = useState(() => {
    const first = livePlatforms[0];
    return {
      platform:          first?.key || "manual",
      platform_order_id: "",
      sale_price:        first ? (listing[first.priceField] || "") : "",
      buyer_name:        "",
      buyer_country:     "",
      date:              new Date().toISOString().slice(0, 10),
      notes:             "",
      remove_other_platforms: listing.type === "unique",
    };
  });

  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));

  const otherLive = livePlatforms.filter(p => p.key !== form.platform);

  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,.55)", zIndex: 300,
      display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
      <div style={{ background: C.bg, borderRadius: 14, width: "100%", maxWidth: 520,
        boxShadow: "0 24px 80px rgba(0,0,0,.3)", overflow: "hidden" }}>

        {/* header */}
        <div style={{ background: C.surface, borderBottom: `1px solid ${C.border}`,
          padding: "14px 20px", display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <div>
            <div style={{ fontWeight: 700, fontSize: 15 }}>Record Sale</div>
            <div style={{ fontSize: 11, color: C.inkFaint, marginTop: 2 }}>{listing.title}</div>
          </div>
          <button onClick={onClose} style={{ background: "none", border: "none", cursor: "pointer", color: C.inkFaint, fontSize: 20 }}>×</button>
        </div>

        <div style={{ padding: "16px 20px", display: "flex", flexDirection: "column", gap: 12 }}>
          <Grid cols={2}>
            <div>
              <Label>Platform sold on</Label>
              <select value={form.platform} onChange={e => {
                const key = e.target.value;
                set("platform", key);
                const p = PLATFORMS.find(x => x.key === key);
                if (p) set("sale_price", listing[p.priceField] || "");
              }} style={FI()}>
                {shownPlatforms(listing).filter(p => !p.coming).map(p => (
                  <option key={p.key} value={p.key}>{p.icon} {p.label}</option>
                ))}
                <option value="manual">✏️ Manual / Other</option>
              </select>
            </div>
            <div>
              <Label>Sale price (INR)</Label>
              <input type="number" value={form.sale_price} onChange={e => set("sale_price", e.target.value)}
                style={FI({ fontSize: 15, fontWeight: 700 })} placeholder="0" />
            </div>
            <div>
              <Label>Platform order ID (optional)</Label>
              <input value={form.platform_order_id} onChange={e => set("platform_order_id", e.target.value)}
                style={FI()} placeholder="e.g. 3456789012" />
            </div>
            <div>
              <Label>Date</Label>
              <input type="date" value={form.date} onChange={e => set("date", e.target.value)} style={FI()} />
            </div>
            <div>
              <Label>Buyer name (optional)</Label>
              <input value={form.buyer_name} onChange={e => set("buyer_name", e.target.value)} style={FI()} />
            </div>
            <div>
              <Label>Buyer country (optional)</Label>
              <input value={form.buyer_country} onChange={e => set("buyer_country", e.target.value)}
                style={FI()} placeholder="India, USA…" />
            </div>
          </Grid>
          <div>
            <Label>Notes</Label>
            <textarea value={form.notes} onChange={e => set("notes", e.target.value)}
              rows={2} style={{ ...FI(), resize: "vertical" }} />
          </div>

          {listing.type === "unique" && otherLive.length > 0 && (
            <div style={{ background: C.amberBg, border: `1px solid ${C.amber}50`, borderRadius: 8,
              padding: "10px 14px", fontSize: 12, color: C.ink, lineHeight: 1.5 }}>
              <label style={{ display: "flex", alignItems: "flex-start", gap: 9, cursor: "pointer" }}>
                <input type="checkbox" checked={!!form.remove_other_platforms}
                  onChange={e => set("remove_other_platforms", e.target.checked)}
                  style={{ marginTop: 2, accentColor: C.amber }} />
                <span>
                  <strong>Unique item</strong> — remove from{" "}
                  <strong>{otherLive.map(p => p.label).join(", ")}</strong> after recording this sale.
                </span>
              </label>
            </div>
          )}

          {listing.type === "repeatable" && (
            <div style={{ background: C.blueBg, border: `1px solid ${C.blue}30`, borderRadius: 8,
              padding: "10px 14px", fontSize: 12, color: C.ink }}>
              🔁 Repeatable item — remaining stock stays listed on all platforms.
            </div>
          )}
        </div>

        <div style={{ background: C.surface, borderTop: `1px solid ${C.border}`,
          padding: "14px 20px", display: "flex", gap: 10 }}>
          <button onClick={() => onSave(form)}
            style={{ flex: 1, background: C.green, color: "#fff", border: "none", borderRadius: 8,
              padding: "11px 0", fontSize: 14, fontWeight: 700, cursor: "pointer" }}>
            ✓ Record Sale
          </button>
          <button onClick={onClose}
            style={{ padding: "11px 20px", background: C.surface, border: `1.5px solid ${C.border}`,
              borderRadius: 8, fontSize: 13, cursor: "pointer", color: C.ink }}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════════════════
   LISTING FORM
══════════════════════════════════════════════════════════════════════════ */
/* EarthEditions Etsy shop section: pick one the shop already has, make a new
   one (created on Etsy at publish), or leave it to be filed by what it is. */
const EE_SHAPE_SECTION = { sphere: "Spheres", heart: "Hearts", palmstone: "Palm Stones", "palm stone": "Palm Stones",
  tumbled: "Tumbled Stones", wand: "Wands", flatstone: "Flat Stones", "mini heart": "Mini Hearts", "mini hearts": "Mini Hearts",
  tower: "Towers", point: "Towers", pendant: "Pendants", bracelet: "Bracelets", egg: "Eggs", pyramid: "Pyramids", chips: "Chips" };
function eeSuggestedSection(form) {
  const t = `${form.title || ""}`.toLowerCase();
  if (/mini\s*hearts?/.test(t)) return "Mini Hearts";
  if (/bowl/i.test(form.shape || "") || /\bbowls?\b/.test(t)) return "Gemstone Bowls";
  return EE_SHAPE_SECTION[String(form.shape || "").trim().toLowerCase()] || "";
}
let eeSectionsCache = null;
export function EeSectionPicker({ value, onChange, form }) {
  const [list, setList] = useState(eeSectionsCache);
  const [err, setErr] = useState("");
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState("");
  useEffect(() => {
    if (eeSectionsCache) return;
    fetch(`/api/etsy?action=sections&shop=earth&_=${Date.now()}`, { cache: "no-store" })
      .then(r => r.json()).then(d => {
        if (!Array.isArray(d?.results)) throw new Error(d?.error || "no sections");
        eeSectionsCache = d.results.map(x => ({ name: x.title, n: x.active_listing_count || 0 }));
        setList(eeSectionsCache);
      }).catch(e => setErr(String(e.message || e)));
  }, []);
  const names = (list || []).map(x => x.name);
  const cur = String(value || "").trim();
  const isNew = cur && list && !names.some(n => n.toLowerCase() === cur.toLowerCase());
  const sug = eeSuggestedSection(form);
  const sugMissing = sug && list && !names.some(n => n.toLowerCase() === sug.toLowerCase());
  /* Nothing picked yet: the best of the shop's own sections is picked for
     it, once the list is in, so the dropdown shows where it will go. */
  const auto = list ? eeBestSection(form, names) : "";
  const [autoSet, setAutoSet] = useState("");
  useEffect(() => {
    if (!cur && auto && !autoSet) { setAutoSet(auto); onChange(auto, true); }
  }, [cur, auto]);   // eslint-disable-line react-hooks/exhaustive-deps
  const commit = () => { const v = draft.trim(); if (v) onChange(v); setAdding(false); setDraft(""); };
  return <div>
    <Label>EarthEditions shop section</Label>
    {adding ? <div style={{ display: "flex", gap: 6 }}>
      <input autoFocus value={draft} onChange={e => setDraft(e.target.value)} placeholder="e.g. Palm Stones"
        onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); commit(); } if (e.key === "Escape") setAdding(false); }} style={FI()} />
      <button type="button" onClick={commit} style={{ fontSize: 12, padding: "0 10px", border: `1px solid ${C.border}`, borderRadius: 6, background: C.gold, color: "#fff", cursor: "pointer" }}>Add</button>
      <button type="button" onClick={() => setAdding(false)} style={{ fontSize: 12, padding: "0 8px", border: `1px solid ${C.border}`, borderRadius: 6, background: "none", cursor: "pointer" }}>Cancel</button>
    </div> : <select value={cur} onChange={e => e.target.value === "__new" ? (setAdding(true), setDraft(sug || "")) : onChange(e.target.value || null)} style={FI()}>
      <option value="">— Auto: filed by what it is —</option>
      {(list || []).map(x => <option key={x.name} value={x.name}>{x.name}{x.n ? ` (${x.n})` : ""}</option>)}
      {isNew && <option value={cur}>{cur} (new, made at publish)</option>}
      <option value="__new">+ New section…</option>
    </select>}
    <div style={{ fontSize: 11, color: C.inkFaint, marginTop: 4 }}>
      {err ? `Couldn't load the shop's sections (${err}); a name typed here is still used.` : !list ? "Loading sections…"
        : isNew ? "This section doesn't exist yet: it's created on the EarthEditions shop when you publish."
        : form._ee_ai && cur.toLowerCase() === String(form._ee_ai).toLowerCase() ? "✨ AI picked this — change it if it's wrong. Only used on the EarthEditions shop."
        : autoSet && cur.toLowerCase() === autoSet.toLowerCase() ? "Picked from what it is — change it if it's wrong. Only used on the EarthEditions shop."
        : sugMissing && !cur ? <>Suggested: <button type="button" onClick={() => onChange(sug)} style={{ fontSize: 11, color: C.gold, background: "none", border: "none", padding: 0, cursor: "pointer", textDecoration: "underline" }}>{sug}</button> (new section)</>
        : "Only used on the EarthEditions shop."}
    </div>
  </div>;
}

function ListingForm({ initial, stock = [], listings = [], orders = [], sold = false, onSave, onPublishOne, onUnpublish, onClose, who, admin = false, startTab = "overview", startSteps = null, startPick = null, startWork = false, quick = false, onWantNext = null, merge = null }) {
  const editing = !!initial?.id;
  const [dlProg, setDlProg] = useState("");   // "3/11" while media is being saved

  // Derive initial category from existing shape/productType
  const inferCategory = () => {
    if (!initial) return "metaphysical";
    // A saved taxonomy id is the exact answer; shape is the fallback for
    // listings created before the picker carried one.
    const byTax = initial.etsy_taxonomy_id
      && ETSY_CATEGORIES.find(c => c.taxonomyId === initial.etsy_taxonomy_id
        && (c.shape === initial.shape || c.productType === initial.productType));
    if (byTax) return byTax.value;
    const hit = ETSY_CATEGORIES.find(c => c.shape === initial.shape);
    return hit ? hit.value : "metaphysical";
  };

  const [form, setForm] = useState(() => {
    const base = initial || {
      id: uid(), title: "", description: "", material: "", shape: "Mineral",
      origin: "", size: "", weight: "", sku: "", listing_order_id: listingOrderId(), productType: "Lapidary",
      type: "unique", qty: 1, linked_stock_id: "", officeLocation: "",
      tags: [], images: [], video: "", videoEdit: null,
      price_etsy: "", price_shopify_earth: "", price_shopify_aty: "", price_ebay: "",
      platforms: { etsy: {}, shopify_earth: {}, shopify_aty: {}, ebay: {} },
      width: "", height: "", depth: "", dim_unit: "mm",
      variations: [], etsy_section_id: null, etsy_taxonomy_id: null, created_at: now(),
      etsy_shipping_profile_id: null, etsy_return_policy_id: null,
      // Stock is on the shelf: a piece only becomes made-to-order if it's ticked.
      etsy_made_to_order: false, etsy_readiness_state_id: null,
      etsy_auto_renew: false, etsy_ads: false,
    };
    return { ...ensureListingOrderId(withEbayShipDefaults(base)), variations: base.variations || [] };
  });

  const [category,    setCategory]    = useState(inferCategory);
  const [catTouched,  setCatTouched]  = useState(false);   // picked by hand this time: AI fill leaves it
  /* A stone comes from the same place every time, so its origin is filled
     from the other listings of that stone (the most common one), whenever the
     stone is set and the origin is empty. Typed over, it stays as typed. */
  const originByStone = useMemo(() => {
    const norm = t => String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const tally = new Map();
    for (const l of [...listings, ...stock]) {
      const m = norm(l.material || l.stone), o = String(l.origin || "").trim();
      if (!m || !o || l.id === initial?.id) continue;
      const t = tally.get(m) || new Map();
      t.set(o, (t.get(o) || 0) + 1); tally.set(m, t);
    }
    const out = new Map();
    for (const [m, t] of tally) out.set(m, [...t].sort((x, y) => y[1] - x[1])[0][0]);
    return { get: mat => out.get(norm(mat)) || "" };
  }, [listings, stock, initial?.id]);
  useEffect(() => {
    if (String(form.origin || "").trim() || !form.material) return;
    const o = originByStone.get(form.material);
    if (o) setForm(f => (String(f.origin || "").trim() ? f : { ...f, origin: o }));
  }, [form.material, originByStone]);   // eslint-disable-line react-hooks/exhaustive-deps
  const [tags,        setTags]        = useState(initial?.tags || []);
  const [tagDraft,    setTagDraft]    = useState("");
  const [generating,  setGenerating]  = useState(false);
  const [errors,      setErrors]      = useState({});
  const [publishTo,   setPublishTo]   = useState({});
  const [dealOpt,     setDealOpt]     = useState(() => initial?._dealOnPublish ? { enabled: true, days: initial._dealOnPublish.days || 7, customDate: initial._dealOnPublish.customDate || "" } : { enabled: false, days: 7, customDate: "" });
  const [etsyShippingProfiles, setEtsyShippingProfiles] = useState([]);
  const [etsyReturnPolicies,   setEtsyReturnPolicies]   = useState([]);
  const [etsyReadinessProfiles, setEtsyReadinessProfiles] = useState([]);
  const [etsyProfilesErr, setEtsyProfilesErr] = useState("");
  const [eeSettings, setEeSettings] = useState({ ship: [], ret: [], ready: [] });
  const [tab, setTab] = useState(startTab);
  const [connectDraft, setConnectDraft] = useState({});
  // An Etsy id being checked with its shop before it is linked: key → { busy, error }.
  const [etsyCheck, setEtsyCheck] = useState({});
  const etsyLinkThen = async (key, id, then) => {
    setEtsyCheck(x => ({ ...x, [key]: { busy: true } }));
    try { const pd = await checkEtsyLink(key, id); setEtsyCheck(x => ({ ...x, [key]: {} })); then(pd); }
    catch (e) { setEtsyCheck(x => ({ ...x, [key]: { error: e.message || "Couldn't check it with Etsy" } })); }
  };
  const sheetRef = useRef(null), bodyRef = useRef(null);
  const tradeFactsMap = useTradeFacts();
  // A new tab starts at its top, whichever element is doing the scrolling.
  const goTab = (key, focus) => {
    setTab(key);
    requestAnimationFrame(() => {
      if (focus?.current) { focus.current.scrollIntoView({ block: "center", behavior: "smooth" }); return; }
      if (bodyRef.current) bodyRef.current.scrollTop = 0;
      if (sheetRef.current) sheetRef.current.scrollTop = 0;
    });
  };

  /* Listings saved before the picker carried a taxonomy id publish under the
     API's fallback rather than the category shown here. Stamp the shown one on
     so the form and the listing agree, and a re-sync repairs the old ones. */
  useEffect(() => {
    if (form.etsy_taxonomy_id) return;
    const cat = ETSY_CATEGORIES.find(c => c.value === category);
    if (cat) setForm(f => (f.etsy_taxonomy_id ? f : { ...f, etsy_taxonomy_id: cat.taxonomyId }));
  }, [category, form.etsy_taxonomy_id]);

  useEffect(() => {
    fetch("/api/listing-manager?action=get_etsy_settings")
      .then(r => r.json())
      .then(d => {
        if (d.shippingProfiles) setEtsyShippingProfiles(d.shippingProfiles);
        if (d.returnPolicies)   setEtsyReturnPolicies(d.returnPolicies);
        if (d.readinessProfiles) setEtsyReadinessProfiles(d.readinessProfiles);
        setEtsyProfilesErr(d.loadError || d.error || "");
      })
      .catch(e => setEtsyProfilesErr(e.message || "couldn't reach the ERP"));
    // EarthEditions has its own shipping, processing and return profiles.
    fetch("/api/listing-manager?action=get_etsy_settings&shop=earth")
      .then(r => r.json())
      .then(d => { if (d && !d.error) setEeSettings({ ship: d.shippingProfiles || [], ret: d.returnPolicies || [], ready: d.readinessProfiles || [], err: d.loadError || "" }); else setEeSettings(x => ({ ...x, err: d?.error || "couldn't load" })); })
      .catch(() => {});
  }, []);

  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));

  // AI-fill the Shopify override for repeatable wholesale listings: a simple title
  // plus a "Pieces / Location / Size" block. Size & pieces-per-kg are inferred from
  // the title/description; Location is left blank for the user. Fully editable after.
  const [aiFillingShopify, setAiFillingShopify] = useState(false);
  const [aiFillError, setAiFillError] = useState("");
  const aiFillShopify = async () => {
    if (!form.title?.trim() && !form.description?.trim()) { setAiFillError("Add a title or description first"); return; }
    setAiFillingShopify(true); setAiFillError("");
    try {
      const prompt = `You prepare wholesale Shopify listings for a crystal & mineral business from its retail (Etsy) listing.

Retail title: "${form.title || ""}"
Retail description: "${String(form.description || "").slice(0, 1200)}"

Return ONLY JSON (no markdown), with:
- "simple_title": a short clean product name — drop size prefixes and marketing suffixes (e.g. "20-25mm Chiastolite Mini Heart - Natural Cross Matrix" -> "Chiastolite Mini Heart")
- "size": the physical size if stated or clearly inferable from the title/description (e.g. "20-25mm"), else ""
- "pieces_per_kg": an estimated pieces-per-kilogram range for a wholesale lot of this size/type (e.g. "80-100"), else ""
- "location": a DETAILED mine/source location. First use any origin stated in the description; otherwise infer the primary well-known source region for this specific stone. Be specific — mine or locality, province/state, and country (e.g. "Hunan Province, China" or "Sakha Republic, Siberia, Russia"). If genuinely unsure, use "".

JSON: {"simple_title":"...","size":"...","pieces_per_kg":"...","location":"..."}`;
      const res = await fetch("/api/claude", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "claude-sonnet-4-20250514", max_tokens: 300, temperature: 0, messages: [{ role: "user", content: prompt }] }),
      });
      if (!res.ok) throw new Error(`AI error ${res.status}`);
      const d = await res.json();
      const txt = (d.content || []).map(i => i.text || "").join("").replace(/```json|```/g, "").trim();
      const parsed = JSON.parse(txt);
      const desc = `Pieces : per kg ${parsed.pieces_per_kg || "___"}\nLocation : ${parsed.location || "___"}\nSize : ${parsed.size || "___"}`;
      setForm(f => ({ ...f, trade_title: parsed.simple_title || f.trade_title || "", trade_description: desc, origin: f.origin || countryOf(parsed.location) }));
    } catch (e) {
      setAiFillError(e.message || "Could not generate");
    } finally {
      setAiFillingShopify(false);
    }
  };

  // When category changes, update shape + productType so the API still works
  const applyCategory = val => {
    setCategory(val);
    const cat = ETSY_CATEGORIES.find(c => c.value === val);
    if (cat) setForm(f => ({ ...f, shape: cat.shape, productType: cat.productType, etsy_taxonomy_id: cat.taxonomyId }));
  };

  const validate = (f = form) => {
    const e = {};
    if (!String(f.title || "").trim()) e.title = "Title required";
    // Every one-of-a-kind piece that can still sell has to be findable on the shelf.
    // "Exception: no stock card or shelf" (ticked on The piece step) waives it.
    if (needsLocation(f, sold) && !locationOf(f, stock) && !f.stock_exception) e.location = "Where is it? A one-of-a-kind piece needs a location before it's saved.";
    /* A title a customer will read has to read like one: the note typed on the
       piece ("Madagascar blue sapphire aaa blue") was going out as the name. */
    const badT = !e.title && badRetailTitle(f, CHANNELS.map(c => c.key).filter(k => { const pl = plan(k); return pl.linked || pl.action === "add"; }));
    if (badT) e.titleCheck = `${channel(badT.key)?.label || badT.key} title “${badT.title.slice(0, 70)}”: ${badT.why}.`;
    setErrors(e);
    if (e.title) goTab("overview");
    else if (e.location) setSteps("where");
    else if (e.titleCheck) {
      goTab(badT.key);
      const hint = "Write it as a customer should read it, e.g. “38mm Madagascar Blue Sapphire Sphere”.";
      // A title that was already up, untouched, can still be saved over (a price or count fix shouldn't wait on it); a new or changed one cannot.
      const old = initial && plan(badT.key).linked && titleFor(initial, badT.key) === badT.title;
      if (old && window.confirm(`${e.titleCheck}\n\n${hint}\n\nIt is already up like this. OK saves your other changes anyway; Cancel goes back to fix the title.`)) { delete e.titleCheck; setErrors(e); }
      else if (!old) window.alert(`Not saved.\n\n${e.titleCheck}\n\n${hint}`);
    }
    return Object.keys(e).length === 0;
  };

  // AI: generate description + 13 Etsy tags in one call
  const generateAI = async target => {
    if (!form.title) return;
    setGenerating(true);
    /* Filled from an EarthEditions tab (its Etsy shop, eBay, eartheditions.co)
       for a piece not on the Atyahara shop: no "About Atyāhāra" in it. */
    const earth = ["etsy_ee", "ebay", "store"].includes(target) && !form.platforms?.etsy?.listing_id;
    try {
      /* On a phone the request can die with no answer at all ("Load failed"):
         signal drops, or the screen locks mid-fill. Filling only suggests text,
         so asking again is safe — once, after a short pause. An answer from the
         server (even an error) is never retried. */
      const body = JSON.stringify({ action: "ai_generate", listing: { ...form, tags, ...(earth ? { _brand: "earth" } : {}), _ee_sections: (eeSectionsCache || []).map(x => x.name) } });
      let r;
      for (let attempt = 1; ; attempt++) {
        try {
          r = await fetch("/api/listing-manager", { method: "POST", headers: { "Content-Type": "application/json" }, body });
          break;
        } catch (netErr) {
          if (attempt >= 2) throw new Error("the connection dropped twice. Check the signal and tap Fill again");
          await new Promise(ok => setTimeout(ok, 2000));
        }
      }
      const d = await lmJson(r).catch(() => ({}));
      if (!d.ai) throw new Error(d.error || `AI failed (${r.status})`);
      if (d.ai) {
        // Merged through the same rules a typed tag goes through, so the chips
        // are exactly what gets published — Etsy refuses a tag over 20
        // characters, and it used to refuse the whole batch along with it.
        if (d.ai.etsy_tags?.length) {
          let next = cleanTags([...tags, ...d.ai.etsy_tags]);
          /* Each option a buyer chooses (Pendant / Pendulum) needs a tag of its
             own. With all 13 used, the AI's tag for a missing option takes the
             place of the last tag that names no option. */
          /* What it is and how it's used, as the title and Sir's notes say it
             (a pendant, a pendulum, a sphere…), and each option a buyer picks.
             Each needs a tag of its own. */
          const said = `${form.title || ""} ${form.description || ""}`.toLowerCase();
          const USES = ["pendant", "pendulum", "necklace", "bracelet", "ring", "earrings", "anklet", "keychain", "sphere", "heart", "palm stone", "worry stone", "tower", "point", "wand", "egg", "pyramid", "obelisk", "skull", "bowl", "cluster", "geode", "tumble", "massage", "lingam", "mala", "rosary", "cabochon", "slab", "freeform"];
          const optWords = [...new Set([
            ...(form.variations || []).flatMap(v => (v.options || []).map(o => String(o.label || "").toLowerCase().trim())),
            ...USES.filter(u => new RegExp(`\\b${u}s?\\b`).test(said)),
          ].filter(w => w.length > 2))];
          for (const w of optWords) {
            if (next.some(t => t.includes(w))) continue;
            const own = [`${String(form.material || "").toLowerCase()} ${w}`.trim(), `crystal ${w}`, w].find(x => x.length <= 20);
            const add = cleanTags(d.ai.etsy_tags).find(t => t.includes(w)) || (own && cleanTags([own])[0]);
            if (!add || next.includes(add)) continue;
            if (next.length < 13) { next = [...next, add]; continue; }
            for (let k = next.length - 1; k >= 3; k--) if (!optWords.some(o => next[k].includes(o))) { next = next.map((t, n) => n === k ? add : t); break; }
          }
          setTags(next);
        }
        if (d.ai.etsy_description && !form.description) set("description", d.ai.etsy_description);
        // Everything else it can read off the piece, only where nothing is set yet.
        const blank = k => !String(form[k] ?? "").trim();
        if (d.ai.etsy_title && blank("etsy_title")) set("etsy_title", d.ai.etsy_title);
        if (d.ai.ebay_title && blank("ebay_title")) set("ebay_title", String(d.ai.ebay_title).slice(0, 80));
        if (d.ai.etsy_description && blank("etsy_description")) set("etsy_description", d.ai.etsy_description);
        for (const k of ["material", "origin", "size"]) if (d.ai[k] && blank(k)) set(k, d.ai[k]);
        /* A new form starts on "Mineral", which was never replaced, so a 2 inch
           bowl stayed a Mineral. That starting value counts as empty here, and
           the title's own shape word fills in when the AI names none. */
        const shapeNow = String(form.shape || "").trim();
        if (!shapeNow || shapeNow === "Mineral") {
          const sh = d.ai.shape && SHAPES.includes(d.ai.shape) ? d.ai.shape : shapeFromTitle(form.title) || d.ai.shape;
          if (sh && sh !== shapeNow) set("shape", sh);
        }
        /* The Etsy category and the EarthEditions section, as the AI reads the
           piece — unless picked by hand (a section the picker chose itself can
           be replaced). A category's shape fills only an empty shape. */
        const cat = ETSY_CATEGORIES.find(c => c.value === d.ai.etsy_category);
        if (cat && !catTouched) {
          setCategory(cat.value);
          setForm(f => ({ ...f, etsy_taxonomy_id: cat.taxonomyId, shape: f.shape || cat.shape, productType: f.productType || cat.productType }));
        }
        const eeName = (eeSectionsCache || []).find(x => x.name.toLowerCase() === String(d.ai.ee_section || "").trim().toLowerCase())?.name;
        if (eeName && (!form.etsy_ee_section || form.etsy_ee_section === form._ee_auto)) { set("etsy_ee_section", eeName); set("_ee_auto", null); set("_ee_ai", eeName); }
        if (d.ai.suggested_section && form.etsy_section_id == null) {
          const sec = ETSY_SHOP_SECTIONS.find(x => x.id && x.label.toLowerCase() === String(d.ai.suggested_section).toLowerCase());
          if (sec) set("etsy_section_id", sec.id);
        }
        set("_ai", d.ai);
      }
    } catch (e) { console.error(e); alert(`Couldn't fill with AI: ${e.message || e}`); }
    finally { setGenerating(false); }
  };

  const addTag = raw => {
    const t = raw.trim().toLowerCase();
    if (!t || t.length > 20 || tags.includes(t) || tags.length >= 13) return;
    setTags(prev => [...prev, t]);
    setTagDraft("");
  };

  // Variations helpers — each variation has a name + options array; options carry per-variant
  // price/qty when enabled. price_etsy is ₹ (Etsy), price_shopify is $ (Earth Ed. store) — each
  // marketplace bills in its own currency, so we keep them separate rather than converting.
  /* A photo for an option: tap the 📷 on the option, then a photo. Etsy shows
     that photo when a buyer picks the option. */
  const [optPick, setOptPick] = useState(null);   // "i:j" open
  const optPhoto = (i, j, opt) => {
    const open = optPick === `${i}:${j}`;
    const photos = (form.images || []).filter(u => typeof u === "string" && /^https?:/.test(u)).slice(0, 10);
    return <span style={{ position: "relative", flex: "none" }}>
      <button type="button" title={opt.image ? "Change or remove this option's photo" : "Link a photo to this option"} onClick={() => setOptPick(open ? null : `${i}:${j}`)}
        style={{ width: 24, height: 24, borderRadius: 6, border: `1px solid ${C.border}`, padding: 0, cursor: "pointer", overflow: "hidden", background: C.card, fontSize: 12, display: "flex", alignItems: "center", justifyContent: "center" }}>
        {opt.image ? <img src={sbThumb(opt.image, 80)} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} /> : "📷"}
      </button>
      {open && <div style={{ position: "absolute", top: 28, left: 0, zIndex: 30, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 10, padding: 8, boxShadow: "0 8px 24px rgba(0,0,0,.15)", width: 236 }}>
        <div style={{ fontSize: 11, fontWeight: 700, color: C.inkMid, marginBottom: 6 }}>Photo for “{opt.label || "this option"}”</div>
        {photos.length ? <div style={{ display: "grid", gridTemplateColumns: "repeat(5, 1fr)", gap: 5 }}>
          {photos.map((u, n) => <button key={u} type="button" onClick={() => { updOpt(i, j, { image: u }); setOptPick(null); }}
            style={{ padding: 0, border: `2px solid ${opt.image === u ? C.green : "transparent"}`, borderRadius: 6, overflow: "hidden", cursor: "pointer", aspectRatio: "1", background: "none" }}>
            <img src={sbThumb(u, 120)} alt={`Photo ${n + 1}`} style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} /></button>)}
        </div> : <div style={{ fontSize: 11.5, color: C.inkFaint }}>Add photos to the listing first.</div>}
        {opt.image && <button type="button" onClick={() => { updOpt(i, j, { image: "" }); setOptPick(null); }}
          style={{ marginTop: 7, fontSize: 11.5, color: C.red, background: "none", border: "none", padding: 0, cursor: "pointer" }}>Remove the photo</button>}
      </div>}
    </span>;
  };
  const blankVar = () => ({ id: uid(), name: "", perVariantPricing: false, options: [{ id: uid(), label: "", price_etsy: "", price_shopify: "", qty: "" }] });
  const blankOpt = () => ({ id: uid(), label: "", price_etsy: "", price_shopify: "", qty: "" });
  const addVariation  = () => setForm(f => ({ ...f, variations: [...f.variations, blankVar()] }));
  const removeVariation = i => setForm(f => ({ ...f, variations: f.variations.filter((_, j) => j !== i) }));
  const updVar = (i, patch) => setForm(f => { const a = [...f.variations]; a[i] = { ...a[i], ...patch }; return { ...f, variations: a }; });
  const addOpt = i => setForm(f => { const a = [...f.variations]; a[i] = { ...a[i], options: [...a[i].options, blankOpt()] }; return { ...f, variations: a }; });
  const removeOpt = (i, j) => setForm(f => { const a = [...f.variations]; a[i] = { ...a[i], options: a[i].options.filter((_, k) => k !== j) }; return { ...f, variations: a }; });
  const updOpt = (i, j, patch) => setForm(f => {
    const a = [...f.variations]; const opts = [...a[i].options];
    opts[j] = { ...opts[j], ...patch }; a[i] = { ...a[i], options: opts }; return { ...f, variations: a };
  });

  // Price calculator state
  // The listing steps: null | "where" | "price". A renewal opens straight into them.
  const [steps, setSteps] = useState(startSteps);
  const studioPrefs = useMemo(() => { try { return JSON.parse(localStorage.getItem("lm-price-prefs") || "{}") || {}; } catch { return {}; } }, []);
  const linkedCard = stock.find(s => s.id === form.linked_stock_id) || null;
  /* The stock card is where the piece's place and count live. Linked, the
     listing follows the card: nothing to type twice, nothing to drift. */
  const cardLoc = String(linkedCard?.location || "").trim();
  // Linking a card, or changing the card's place, moves the piece with it. A piece
  // moved on its own since (the grid's Move to) keeps its own place on opening.
  const seenCard = useRef({ id: linkedCard?.id, loc: cardLoc });
  useEffect(() => {
    const was = seenCard.current, changed = was.id !== linkedCard?.id || was.loc !== cardLoc;
    seenCard.current = { id: linkedCard?.id, loc: cardLoc };
    if (cardLoc && (changed || !String(form.officeLocation || "").trim()) && cardLoc !== String(form.officeLocation || "").trim()) set("officeLocation", cardLoc);
  }, [linkedCard?.id, cardLoc]); // eslint-disable-line react-hooks/exhaustive-deps
  /* A card carries its two measures in either order — 82 pcs / 1.148 kg and
     1.148 kg / 82 pcs are the same lot — so read each by its unit rather than
     by which slot it landed in. Reading by slot is what charged a single heart
     with the weight of all eighty-two of them. */
  const PCS_UNITS = ["pcs", "pc", "piece", "pieces"];
  const cardMeasure = (card, want) => {
    const pairs = [[String(card?.unit || "").toLowerCase(), +card?.qty || 0],
                   [String(card?.unit2 || "").toLowerCase(), +card?.qty2 || 0]];
    for (const [u, q] of pairs) {
      if (!q) continue;
      if (want === "kg"  && u === "kg") return q;
      if (want === "kg"  && (u === "gm" || u === "g")) return q / 1000;
      if (want === "pcs" && PCS_UNITS.includes(u)) return q;
    }
    return 0;
  };

  const cardPcs = linkedCard ? cardMeasure(linkedCard, "pcs") : 0;
  useEffect(() => {
    if (form.type === "repeatable" && cardPcs > 0 && String(form.qty) !== String(cardPcs)) set("qty", cardPcs);
  }, [linkedCard?.id, cardPcs, form.type]); // eslint-disable-line react-hooks/exhaustive-deps

  // The piece's weight in kilos: its own weight field, or its share of the card's.
  const pieceKg = (() => {
    const w = String(form.weight || "").match(/([\d.]+)\s*(kg|kgs|g|gm|gms|grams?)\b/i);
    if (w) return /^k/i.test(w[2]) ? +w[1] : +w[1] / 1000;
    const kg = cardMeasure(linkedCard, "kg");
    if (!kg) return 0;
    /* A card counted in pieces as well as weighed is a bulk card, and its
       kilos are every piece in it. One piece is that weight over that count. */
    const pcs = cardMeasure(linkedCard, "pcs");
    return pcs > 0 ? kg / pcs : kg;
  })();
  /* Pieces of the same stone already priced in the shop, for pricing this one
     by the kilo: same stone and shape first, then the same stone in any shape.
     Only pieces with a written weight (the field, or in the title), so the per-kilo figure is real. */
  const comparables = useMemo(() => {
    // Its weight field, else a weight in its title ("183g Ruby Fuchsite Skull", "1.557kg Apophyllite").
    const kgOf = l => { const w = String(l.weight || "").match(/([\d.]+)\s*(kg|kgs|g|gm|gms|grams?)\b/i) || String(l.title || "").match(/(\d+(?:\.\d+)?)\s*(kg|kgs|g|gm|gms|grams?)\b/i); return w && +w[1] > 0 ? (/^k/i.test(w[2]) ? +w[1] : +w[1] / 1000) : 0; };
    const norm = v => String(v || "").trim().toLowerCase();
    const mat = norm(form.material), shp = norm(form.shape);
    if (!mat && !form.linked_stock_id) return [];
    const priced = l => +l.price_etsy > 0 || +l.price_store > 0 || +l.price_trade > 0;
    // Never the piece itself: by id, Etsy id or exact title.
    const selfEtsy = String(form.platforms?.etsy?.listing_id || ""), selfTitle = norm(form.title);
    const notSelf = l => l.id !== form.id && l.id !== initial?.id && !(selfEtsy && String(l.platforms?.etsy?.listing_id || "") === selfEtsy) && norm(l.title) !== selfTitle;
    /* The same stone, however it was written down: the material field, or
       every word of the stone's name in the title ("Red Scolecite" finds
       "450g Red Scolecite Cluster" filed under Scolecite). Too few of those
       and the stone's own name alone will do ("scolecite"). */
    const words = mat.split(/[^a-z]+/).filter(w => w.length > 2 && !["and", "with", "the"].includes(w));
    const text = l => `${norm(l.material)} ${norm(l.title)}`;
    const lotId = form.linked_stock_id || "";
    const isLot = l => !!lotId && (l.linked_stock_id || l.stockId) === lotId;
    const isStone = l => isLot(l) || norm(l.material) === mat || (words.length > 0 && words.every(w => text(l).includes(w)));
    const weighed = (listings || []).filter(l => notSelf(l) && kgOf(l) > 0 && priced(l));
    const exact = weighed.filter(isStone);
    const core = words[words.length - 1] || "";
    const pool = exact.length >= 3 || core.length < 5 ? exact : [...exact, ...weighed.filter(l => !isStone(l) && text(l).includes(core))];
    const same = pool.filter(l => norm(l.shape) === shp);
    // The same stone and shape with no weight still compare by the piece.
    const byPiece = shp ? (listings || []).filter(l => notSelf(l) && norm(l.material) === mat && norm(l.shape) === shp && !kgOf(l) && priced(l)).slice(0, 6) : [];
    const rows = [...(same.length >= 3 ? same : [...same, ...pool.filter(l => norm(l.shape) !== shp)]), ...byPiece]
      .map(l => ({ id: l.id, linked_stock_id: l.linked_stock_id || l.stockId || "", title: l.title, image: (l.images || []).find(u => typeof u === "string") || "", kg: kgOf(l), shape: l.shape || "", sameShape: norm(l.shape) === shp,
        price_etsy: +l.price_etsy || 0, price_store: +l.price_store || 0, price_store_inr: +l.price_store_inr || 0, price_trade: +l.price_trade || 0,
        sold: l.status === "sold" || +l.qty === 0, live: Object.values(l.platforms || {}).some(p => p?.status === "active") }))
      .sort((a, b) => (!!b.kg - !!a.kg) || (b.sameShape - a.sameShape) || Math.abs(a.kg - pieceKg) - Math.abs(b.kg - pieceKg));
    // The same lot's pieces always come along, however many: they set the price.
    const top = rows.filter(r => r.kg).slice(0, 12);
    return [...top, ...rows.filter(r => r.kg && lotId && r.linked_stock_id === lotId && !top.includes(r)), ...rows.filter(r => !r.kg)];
  }, [listings, form.linked_stock_id, form.id, form.title, form.platforms?.etsy?.listing_id, form.material, form.shape, pieceKg]); // eslint-disable-line react-hooks/exhaustive-deps

  /* What this piece cost, from its stock card. The card's cost price is per
     its first unit (stock is valued qty × cost price), so: per piece, it's
     that; by weight, it's that × this piece's own weight — not the card's
     whole weight, which for a bulk card is every piece in it. */
  const stockCost = (() => {
    const cp = +linkedCard?.costPrice || 0;
    if (!cp) return 0;
    const u = String(linkedCard.unit || "pcs").toLowerCase();
    if (PCS_UNITS.includes(u) || u === "lot") return cp;
    if (u === "kg" && pieceKg) return Math.round(cp * pieceKg);
    if ((u === "gm" || u === "g") && pieceKg) return Math.round(cp * pieceKg * 1000);
    return Math.round(cp * (+linkedCard.qty || 1));
  })();
  /* Wholesale is not sold by the piece, so it cannot be costed by the piece.
     A card bought at Rs 23,000 per kilo, cut into 82 hearts, costs Rs 322 a
     heart and Rs 23,000 a kilo — and quoting a kilo at Rs 600 while charging
     the cost of one heart against it reported a profit on nearly the whole
     sale. The trade tab prices per piece, per lot or per kilo, so all three
     bases travel with the listing and the sheet picks the matching one. */
  const lotCost = (() => {
    const cp = +linkedCard?.costPrice || 0;
    if (!cp) return 0;
    const u = String(linkedCard?.unit || "pcs").toLowerCase();
    const kg = cardMeasure(linkedCard, "kg"), pcs = cardMeasure(linkedCard, "pcs");
    if (u === "lot") return cp;
    if (PCS_UNITS.includes(u)) return Math.round(cp * (pcs || 1));
    if (u === "kg") return Math.round(cp * kg);
    if (u === "gm" || u === "g") return Math.round(cp * kg * 1000);
    return Math.round(cp * (+linkedCard?.qty || 1));
  })();
  const costPerKg = (() => {
    const kg = cardMeasure(linkedCard, "kg");
    return kg ? Math.round(lotCost / kg) : 0;
  })();

  /* Etsy's own word on this listing, fetched as it opens: a draft put live
     (or a listing taken down) on Etsy itself shows as it is, not as the ERP
     last left it, and is saved back onto the listing. */
  useEffect(() => {
    const id = initial?.platforms?.etsy?.listing_id;
    if (!id) return;
    let off = false;
    fetch(`/api/listing-manager?action=etsy_listing_state&id=${id}`).then(r => r.json()).then(async d => {
      if (off || !d?.ok || !d.state) return;
      const st = d.state === "active" ? "active" : d.state === "sold_out" ? "sold" : d.state === "removed" || d.state === "expired" ? d.state : "draft";
      if (st === initial.platforms.etsy.status) return;
      setForm(f => ({ ...f, platforms: { ...f.platforms, etsy: { ...(f.platforms?.etsy || {}), status: st, url: d.url || f.platforms?.etsy?.url } } }));
      const saved = (await loadKFresh(LIST_KEY).catch(() => null) || []).find(x => x.id === initial.id);
      if (saved) await upsertItemK(LIST_KEY, { ...saved, platforms: { ...saved.platforms, etsy: { ...(saved.platforms?.etsy || {}), status: st } } }, { prepend: false }).catch(() => {});
    }).catch(() => {});
    return () => { off = true; };
  }, [initial?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // What eartheditions.co shows for this listing now: it keeps its own short name.
  // undefined until read; null when the site has no product for it.
  const [storeLive, setStoreLive] = useState(undefined);
  const reloadStoreLive = () => { if (initial?.id) loadStoreProduct(initial.id).then(r => setStoreLive(r || null)).catch(() => {}); };
  // The store's rate and discount, to show what the USA $ and India ₹ come to.
  const [storeCfg, setStoreCfg] = useState({});
  useEffect(() => { storeSettings().then(s => setStoreCfg(s || {})).catch(() => {}); }, []);
  const [focusPrice, setFocusPrice] = useState("");
  const sFx = +storeCfg.fx_inr_per_usd || 84, sDisc = storeCfg.etsy_discount_pct ?? 25;
  const autoUsd = +form.price_etsy > 0 ? storePriceFor({ price_etsy: form.price_etsy }, sFx, storeCfg.price_rounding || "whole", sDisc) : 0;
  const autoInr = +form.price_etsy > 0 ? Math.round(+form.price_etsy * (1 - (+sDisc || 0) / 100) / 10) * 10 : 0;
  useEffect(reloadStoreLive, [initial?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  /* The form as the platforms see it: Earth Editions' status is the site's own,
     once read, not the note saved when it was published. Display only, never saved. */
  const siteForm = storeLive === undefined ? form : { ...form, _storeRow: storeLive };
  // Finding the stock a piece came from, by stone, SKU, box or show.
  // Stock sent to a show isn't on the shelf its card still names.
  const stockAway = x => (x.showId || x.showTag) ? 1 : 0;
  const [stockQ, setStockQ] = useState("");
  const stockHits = useMemo(() => {
    const terms = stockQ.toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return [];
    return stock.filter(x => {
      if (x.soldDate && !(+x.qty > 0)) return false;   // sold through: nothing left to list
      const hay = [x.desc, x.material, x.shape, x.sku, x.location, x.showTag, x.grade, x.origin, x.notes].filter(Boolean).join(" ").toLowerCase();
      return terms.every(t => hay.includes(t));
    }).sort((a, b) => stockAway(a) - stockAway(b)).slice(0, 8);
  }, [stock, stockQ]);
  const [liveUsdRate, setLiveUsdRate] = useState(USD_RATE);

  useEffect(() => {
    fetch("https://open.er-api.com/v6/latest/USD")
      .then(r => r.json())
      .then(d => { if (d?.rates?.INR) setLiveUsdRate(d.rates.INR); })
      .catch(() => {});
  }, []);

  /* The listing steps save with their own prices and platforms, and can ask
     for the piece to go live rather than stay a draft. */
  /* Publish one platform from the listing steps without leaving them: the
     listing is saved, put up there, and the form takes back what the platform
     returned (its ids) so the next save updates rather than duplicates. */
  const publishOneFromSteps = async (patch, key, opts = {}) => {
    const f = { ...form, ...patch };
    if (!validate(f)) {
      // Say what's missing, not just that something is.
      const loc = needsLocation(f, sold) && !locationOf(f, stock) && !f.stock_exception;
      throw new Error(!String(f.title || "").trim() ? "It needs a title first — add one on Overview."
        : loc ? "Where is it? Set its location on the first step (Where) — a one-of-a-kind piece needs a shelf place before it goes up."
        : "Fix the listing first");
    }
    const r = await onPublishOne(ensureListingOrderId({ ...withLocationLog(f, initial?.officeLocation, who), tags, _ai: f._ai || null, updated_at: now() }), key, opts);
    setForm(x => ({ ...x, ...patch, id: r.listing.id, listing_order_id: r.listing.listing_order_id, images: r.listing.images, video: r.listing.video, platforms: r.listing.platforms }));
    if (key === "store") reloadStoreLive();
    return { url: r.url, warning: r.warning || "", queued: r.queued || "" };
  };
  const handleSave = (patch = null, to = null, opts = {}) => {
    const f = patch && !patch.nativeEvent ? { ...form, ...patch } : form;
    if (!validate(f)) return;
    onSave(ensureListingOrderId({ ...withLocationLog(f, initial?.officeLocation, who), tags, _ai: f._ai || null, _dealOnPublish: dealOpt.enabled ? { days: dealOpt.days, customDate: dealOpt.customDate } : null, updated_at: now() }), to || publishTo, opts);
  };


  /* One price box for a PLATFORMS entry. All of them at once, and what the
     customer pays on each, are on the listing steps' price page. */
  const calc = form.price_calc || null;
  const priceCard = p => {
    const v = +form[p.priceField] || 0;
    // What an Etsy buyer pays during the usual sale, and what's left of it.
    const salePct = p.key === "etsy" ? +(calc?.sale ?? studioPrefs.sale ?? 0) : 0;
    const salePrice = v && salePct ? Math.round(v * (1 - salePct / 100)) : 0;
    const fee = ((+(calc?.fees ?? studioPrefs.fees ?? 11)) + (calc?.ads ? 15 : 0)) / 100;
    const cost = (+calc?.cost || 0) + (+calc?.extra || 0) || stockCost;
    const profit = cost && v ? Math.round((salePrice || v) * (1 - fee) - cost) : null;
    return (
      <div style={{ background: C.surface, padding: "14px 16px", border: `1px solid ${C.border}`, borderTop: `2px solid ${p.color}` }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 8 }}>
          <span style={{ fontSize: 10.5, fontWeight: 700, letterSpacing: ".16em", textTransform: "uppercase", color: C.inkMid }}>{p.priceLabel || `${p.label} price`}</span>
          <div style={{ flex: 1 }} />
          <button type="button" onClick={() => setSteps("price")} title="Every platform's price on one page"
            style={{ background: "none", border: `1px solid ${C.border}`, cursor: "pointer", fontSize: 10.5, letterSpacing: ".12em", textTransform: "uppercase", color: C.ink, padding: "5px 9px" }}>
            All prices
          </button>
        </div>
        <div style={{ display: "flex", alignItems: "baseline", gap: 6, borderBottom: `1px solid ${C.ink}` }}>
          <span style={{ fontFamily: "'Cormorant Garamond',Georgia,serif", fontSize: 26, color: C.inkMid }}>{p.currency === "USD" ? "$" : "₹"}</span>
          <input type="number" inputMode="decimal" value={form[p.priceField] || (focusPrice !== p.priceField && p.auto ? p.auto : "")}
            onFocus={() => setFocusPrice(p.priceField)} onBlur={() => setFocusPrice("")}
            onChange={e => {
              set(p.priceField, e.target.value);
              // Auto-prefill eBay from Etsy
              if (p.key === "etsy" && e.target.value) set("price_ebay", (+e.target.value / liveUsdRate / 0.85).toFixed(2));
            }}
            placeholder={p.placeholder || "0"}
            style={{ flex: 1, minWidth: 0, border: 0, outline: "none", background: "transparent", fontFamily: "'Cormorant Garamond',Georgia,serif", fontSize: 32, fontWeight: 500, color: !form[p.priceField] && p.auto ? C.inkMid : C.ink, padding: "2px 0" }} />
          {!form[p.priceField] && p.auto > 0 && <span style={{ fontSize: 10, fontWeight: 800, letterSpacing: ".12em", color: C.inkFaint, textTransform: "uppercase" }}>auto</span>}
        </div>
        <div style={{ fontSize: 11.5, color: C.inkFaint, marginTop: 6 }}>
          {p.currency !== "USD" && v > 0 && <>≈ ${(v / liveUsdRate).toFixed(0)} · </>}
          {p.currency === "USD" && v > 0 && <>≈ ₹{Math.round(v * liveUsdRate).toLocaleString("en-IN")} · </>}
          {p.hint || (p.currency === "USD" ? "US dollars" : "Indian rupees")}
        </div>
        {p.key === "etsy" && v > 0 && (salePrice > 0 || profit != null) && (
          <div style={{ display: "flex", gap: 0, marginTop: 12, borderTop: `1px solid ${C.border}` }}>
            {salePrice > 0 && <div style={{ flex: 1, paddingTop: 10 }}>
              <div style={{ fontSize: 10, letterSpacing: ".16em", textTransform: "uppercase", color: C.inkFaint }}>In a {salePct}% sale</div>
              <div style={{ fontSize: 17, fontWeight: 600, marginTop: 2 }}>₹{salePrice.toLocaleString("en-IN")}</div>
            </div>}
            {profit != null && <div style={{ flex: 1, paddingTop: 10 }}>
              <div style={{ fontSize: 10, letterSpacing: ".16em", textTransform: "uppercase", color: C.inkFaint }}>Profit{salePrice ? " in the sale" : ""}</div>
              <div style={{ fontSize: 17, fontWeight: 600, marginTop: 2, color: profit > 0 ? C.green : C.red }}>₹{profit.toLocaleString("en-IN")}</div>
            </div>}
          </div>
        )}
      </div>
    );
  };
  const P = key => PLATFORMS.find(p => p.key === key);

  /* Where the piece is on each platform, and what saving will do there. */
  const plan = key => {
    const ln = linkOf(siteForm, key);
    if (ln.linked) return { ...ln, action: ln.ref ? "" : "update" };
    return { ...ln, action: publishTo[key] ? "add" : "" };
  };
  const statusChip = key => {
    const pl = plan(key);
    const st = pl.linked ? (pl.status === "active" ? ["Live", C.green, C.greenBg] : [pl.status ? statusShort(pl.status) : "Linked", pl.status === "missing" ? C.red : C.amber, pl.status === "missing" ? C.redBg || C.amberBg : C.amberBg])
      : pl.action === "add" ? ["Adding on save", C.blue, C.blueBg] : ["Not listed", C.inkFaint, C.card];
    return <span style={{ fontSize: 11, fontWeight: 800, color: st[1], background: st[2], borderRadius: 20, padding: "3px 10px", whiteSpace: "nowrap" }}>{st[0]}</span>;
  };

  const connectDraftFor = key => connectDraft[key] || "";
  const channelHeader = c => {
    const pl = plan(c.key);
    const p = P(c.key);
    const hasPrice = +form[c.priceField] > 0 || (c.key === "store" && (+form.price_store_inr > 0 || +form.price_etsy > 0));
    const refId = parseRef(c.key, connectDraftFor(c.key));
    const canConnect = isEtsyKey(c.key) || c.key === "ebay";
    // A trade product connected for reference shows as itself, not as this listing.
    const tr = c.key === "trade" && pl.ref ? tradeRowOf(tradeFactsMap, form) : null;
    const cover = tr?.image || (form.images || []).find(u => typeof u === "string");
    const liveStoreTitle = c.key === "store" && storeLive && !String(form.store_title || "").trim()
      ? [bareName(storeLive.title), storeLive.subtitle].filter(Boolean).join(" · ") : "";
    const shownTitle = tr?.title || liveStoreTitle || titleFor({ ...form, tags }, c.key);
    return (
      <div style={{ background: C.surface, border: `1.5px solid ${c.color}40`, borderRadius: 12, overflow: "hidden", flexShrink: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "12px 16px", background: `${c.color}0F`, borderBottom: `1px solid ${c.color}25`, flexWrap: "wrap" }}>
          <span style={{ width: 10, height: 10, borderRadius: 5, background: c.color }} />
          <span style={{ fontSize: 15, fontWeight: 800, color: C.ink }}>{c.label}</span>
          {statusChip(c.key)}
          <div style={{ flex: 1 }} />
          {pl.linked && pl.live && <a href={pl.live} target="_blank" rel="noreferrer" style={linkBtn(c.color, true)}>View listing ↗</a>}
          {pl.linked && pl.admin && <a href={pl.admin} target="_blank" rel="noreferrer" style={linkBtn(c.color)}>Edit on {c.short} ↗</a>}
        </div>
        {/* how it looks there */}
        <div style={{ display: "flex", gap: 12, padding: "12px 16px", alignItems: "center" }}>
          <div style={{ width: 64, height: 64, borderRadius: 8, overflow: "hidden", background: C.card, flex: "none", border: `1px solid ${C.border}` }}>
            {cover ? <img src={cover} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} /> : <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", opacity: .5 }}>💎</div>}
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 13.5, fontWeight: 650, color: shownTitle ? C.ink : C.inkFaint, lineHeight: 1.3, display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden" }}>{shownTitle || "No title yet"}</div>
            <div style={{ fontSize: 12, color: C.inkMid, marginTop: 3 }}>
              {tr ? (tr.price ? `$${tr.price} / ${tr.unit === "piece" ? "piece" : tr.unit === "lot" ? "lot" : tr.unit === "ct" ? "ct" : "kg"}` : "Price on request")
                : c.key === "store" && storeLive && !(+form.price_store > 0) && !(+form.price_store_inr > 0)
                ? [`$${storeLive.price}`, storeLive.price_inr && `₹${(+storeLive.price_inr).toLocaleString("en-IN")}`, "live on the site (from Etsy)"].filter(Boolean).join(" · ")
                : c.key === "store"
                ? [+form.price_store > 0 && `$${form.price_store}`, +form.price_store_inr > 0 && `₹${(+form.price_store_inr).toLocaleString("en-IN")}`].filter(Boolean).join(" · ") || (+form.price_etsy > 0 ? "Price from Etsy" : "No price")
                : +form[c.priceField] > 0 ? `${c.cur}${(+form[c.priceField]).toLocaleString(c.cur === "₹" ? "en-IN" : "en-US")}` : "No price"}
              {pl.linked && <span style={{ color: C.inkFaint }}> · ID {pl.id}</span>}
            </div>
          </div>
        </div>
        <div style={{ padding: "0 16px 14px", display: "flex", flexDirection: "column", gap: 10 }}>
          {c.blurb && <div style={{ fontSize: 11.5, color: C.inkFaint, lineHeight: 1.45 }}>{c.blurb}</div>}
          {pl.linked ? (
            <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", fontSize: 12, color: C.inkMid, background: C.card, borderRadius: 8, padding: "8px 12px" }}>
              <span style={{ flex: 1, minWidth: 180 }}>{pl.ref
                ? "Connected for reference. It's its own trade product, so saving here never changes it, and it stays up when this piece sells. Edit it on the trade site."
                : <>Saving updates this {c.label} listing with the details here{form.platforms?.[c.key]?.connected_at ? " (connected by hand)" : ""}.</>}</span>
              {(canConnect || pl.ref) && (
                <button type="button" onClick={() => {
                  if (!confirm(`Unlink this ${c.label} listing from the ERP?\n\nIt stays on ${c.label}. Saving here will no longer update it.`)) return;
                  setForm(f => ({ ...f, platforms: { ...(f.platforms || {}), [c.key]: {} } }));
                }} style={{ background: "none", border: `1px solid ${C.border}`, borderRadius: 7, padding: "4px 10px", fontSize: 11.5, cursor: "pointer", color: C.red }}>Unlink</button>
              )}
            </div>
          ) : (
            <>
              <label style={{ display: "flex", alignItems: "center", gap: 10, cursor: hasPrice ? "pointer" : "not-allowed", background: publishTo[c.key] ? `${c.color}12` : C.card,
                border: `1.5px solid ${publishTo[c.key] ? c.color : C.border}`, borderRadius: 9, padding: "10px 12px", opacity: hasPrice ? 1 : .6 }}>
                <input type="checkbox" checked={!!publishTo[c.key]} disabled={!hasPrice}
                  onChange={e => setPublishTo(pt => ({ ...pt, [c.key]: e.target.checked }))}
                  style={{ accentColor: c.color, width: 16, height: 16, margin: 0 }} />
                <span style={{ flex: 1 }}>
                  <span style={{ fontSize: 13, fontWeight: 700, color: C.ink }}>Add to {c.label} when I save</span>
                  <span style={{ display: "block", fontSize: 11, color: C.inkFaint }}>{!hasPrice ? `Set the ${c.label} price first.` : c.key === "ebay" ? "eBay has no drafts, so saving doesn't list it. Publish on eBay when you're ready." : "Goes up as a draft. Publish it from Manage when you're ready."}</span>
                </span>
              </label>
              {c.key === "trade" && tradePicker()}
              {canConnect && (
                <div>
                  <div style={{ fontSize: 11, color: C.inkFaint, marginBottom: 4 }}>Already on {c.label}? Paste its link to connect it instead of making a new one.</div>
                  <div style={{ display: "flex", gap: 6 }}>
                    <input value={connectDraftFor(c.key)} onChange={e => { setConnectDraft(d => ({ ...d, [c.key]: e.target.value })); setEtsyCheck(x => ({ ...x, [c.key]: {} })); }}
                      placeholder={isEtsyKey(c.key) ? "https://www.etsy.com/listing/1234567890/…" : "https://www.ebay.com/itm/1234567890"} style={{ ...FI(), fontSize: 12 }} />
                    <button type="button" disabled={!refId || etsyCheck[c.key]?.busy} onClick={() => {
                      const apply = pd => {
                        setForm(f => ({ ...f, platforms: { ...(f.platforms || {}), [c.key]: { ...(f.platforms?.[c.key] || {}), ...pd } } }));
                        setPublishTo(pt => ({ ...pt, [c.key]: false }));
                        setConnectDraft(d => ({ ...d, [c.key]: "" }));
                      };
                      if (isEtsyKey(c.key)) etsyLinkThen(c.key, refId, apply); else apply(connectPatch(c.key, refId));
                    }} style={{ background: refId ? c.color : C.card, color: refId ? "#fff" : C.inkFaint, border: "none", borderRadius: 7, padding: "0 14px", fontSize: 12, fontWeight: 800, cursor: refId ? "pointer" : "not-allowed", whiteSpace: "nowrap" }}>{etsyCheck[c.key]?.busy ? "Checking…" : "Connect"}</button>
                  </div>
                  {connectDraftFor(c.key) && !refId && <div style={{ fontSize: 11, color: C.red, marginTop: 3 }}>That doesn't look like a {c.label} listing link.</div>}
                  {refId && etsyCheck[c.key]?.error && <div style={{ fontSize: 11, color: C.red, marginTop: 3 }}>{etsyCheck[c.key].error}</div>}
                </div>
              )}
            </>
          )}
          {pl.error && <div style={{ fontSize: 12, color: C.red, background: C.redBg, borderRadius: 7, padding: "7px 10px" }}>Last sync: {pl.error}</div>}
        </div>
      </div>
    );
  };

  /* Wholesale sells lots (per kilo, per piece) that are often their own
     products on the trade site. Connecting one records where this stone is on
     Wholesale without letting the listing write to it. */
  const [tradeQ, setTradeQ] = useState("");
  /* ── Link existing (the Where step) ─────────────────────────────────────
     Ties this piece to a listing already on a platform, so the next save
     updates that one rather than making a second. Nothing on the platform
     changes until then. */
  const [linkQ, setLinkQ] = useState("");
  const [linkErr, setLinkErr] = useState("");
  const [storeList, setStoreList] = useState(null);
  const linkTo = (key, pd) => {
    setForm(f => ({ ...f, platforms: { ...(f.platforms || {}), [key]: { ...pd, connected_at: new Date().toISOString() } } }));
    setPublishTo(pt => ({ ...pt, [key]: false }));
    setLinkQ(""); setLinkErr("");
  };
  // Forget the link: the platform's listing is left as it is.
  const unlink = key => setForm(f => ({ ...f, platforms: Object.fromEntries(Object.entries(f.platforms || {}).filter(([k]) => k !== key)) }));
  const renderLink = (key, done) => {
    const c = channel(key);
    const wordsOf = s => String(s || "").toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 1);
    const pickList = (rows, onPick, label) => {
      const q = wordsOf(linkQ);
      const want = q.length ? q : wordsOf(`${form.material} ${form.shape}`);
      const hits = rows.map(r => ({ r, n: wordsOf(r.title).filter(w => want.some(x => w.startsWith(x))).length }))
        .filter(x => q.length ? q.every(x2 => wordsOf(x.r.title).some(w => w.startsWith(x2))) : x.n >= 1)
        .sort((a, b) => b.n - a.n).slice(0, 8);
      return <>
        <input autoFocus value={linkQ} onChange={e => setLinkQ(e.target.value)} placeholder={`Search ${c.label} by name…`} style={{ ...FI(), fontSize: 13, marginBottom: 6 }} />
        <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 280, overflowY: "auto" }}>
          {hits.map(({ r }) => <button key={r.id} type="button" onClick={() => { onPick(r); done(); }}
            style={{ display: "flex", alignItems: "center", gap: 10, background: C.card, border: `1px solid ${C.border}`, borderRadius: 8, padding: 6, cursor: "pointer", textAlign: "left" }}>
            <span style={{ width: 40, height: 40, borderRadius: 6, overflow: "hidden", background: C.bg, flex: "none" }}>{r.image && <img src={r.image} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} />}</span>
            <span style={{ flex: 1, minWidth: 0 }}>
              <span style={{ display: "block", fontSize: 12.5, fontWeight: 650, color: C.ink, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{r.title || r.id}</span>
              <span style={{ display: "block", fontSize: 11, color: C.inkFaint }}>{label(r)}</span>
            </span>
            <span style={{ fontSize: 12, fontWeight: 800, color: c.color }}>Link</span>
          </button>)}
          {!hits.length && <div style={{ fontSize: 11.5, color: C.inkFaint }}>{linkQ ? "Nothing by that name." : "Type part of its name."}</div>}
        </div>
      </>;
    };
    let body;
    if (isEtsyKey(key) || key === "ebay") {
      const id = parseRef(key, linkQ);
      body = <>
        <div style={{ display: "flex", gap: 6 }}>
          <input autoFocus value={linkQ} onChange={e => { setLinkQ(e.target.value); setEtsyCheck(x => ({ ...x, [key]: {} })); }}
            placeholder={isEtsyKey(key) ? "Etsy listing link, editor link or number" : "eBay item link or number"} style={{ ...FI(), fontSize: 13 }} />
          <button type="button" disabled={!id || etsyCheck[key]?.busy} onClick={() => {
            if (!isEtsyKey(key)) { linkTo(key, connectPatch(key, id)); done(); return; }
            etsyLinkThen(key, id, pd => { linkTo(key, pd); done(); });
          }}
            style={{ background: id ? c.color : C.card, color: id ? "#fff" : C.inkFaint, border: "none", borderRadius: 8, padding: "0 16px", fontSize: 13, fontWeight: 800, cursor: id ? "pointer" : "not-allowed" }}>{etsyCheck[key]?.busy ? "Checking…" : "Link"}</button>
        </div>
        {linkQ && !id && <div style={{ fontSize: 11.5, color: C.red, marginTop: 4 }}>That doesn't look like a {c.label} listing link.</div>}
        {id && etsyCheck[key]?.error && <div style={{ fontSize: 11.5, color: C.red, marginTop: 4 }}>{etsyCheck[key].error}</div>}
      </>;
    } else if (key === "trade") {
      const rows = Object.entries(tradeFactsMap || {}).filter(([k]) => k.startsWith("#")).map(([, r]) => r);
      body = pickList(rows, r => linkTo("trade", { product_id: r.id, status: r.live ? "active" : "draft", url: `https://trade.eartheditions.co/p/${r.id}` }),
        r => `${r.price ? `$${r.price} / ${r.unit === "piece" ? "piece" : r.unit === "lot" ? "lot" : r.unit === "ct" ? "ct" : "kg"}` : "Price on request"} · ${r.live ? "live" : "hidden"}`);
    } else if (key === "store") {
      if (!storeList) {
        if (!linkErr) listStoreProducts().then(rows => setStoreList(rows.map(r => ({ ...r, image: (r.images || [])[0] || "" })))).catch(e => setLinkErr(e.message));
        body = <div style={{ fontSize: 12, color: C.inkFaint }}>{linkErr || "Loading the store's products…"}</div>;
      } else body = pickList(storeList, r => {
        linkTo("store", { product_id: r.id, status: r.status === "active" ? "active" : "draft", storefront_url: r.handle ? `https://eartheditions.co/products/${r.handle}` : "" });
        if (form.id) linkStoreProduct(r.id, form.id).catch(() => {});
      }, r => `${r.price ? `$${r.price}` : ""}${r.price_inr ? ` · ₹${r.price_inr}` : ""} · ${r.status}${r.listing_id && r.listing_id !== form.id ? " · linked to another listing" : ""}`);
    }
    return <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 10, padding: 10 }}>
      <div style={{ fontSize: 11.5, color: C.inkMid, marginBottom: 6 }}>Already on {c.label}? Link it, and saving updates that listing instead of making a new one. Nothing changes there until you save.</div>
      {body}
    </div>;
  };
  const tradePicker = () => {
    const rows = Object.entries(tradeFactsMap || {}).filter(([k]) => k.startsWith("#")).map(([, r]) => r);
    if (!rows.length) return null;
    const words = s => String(s || "").toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 2);
    const want = new Set(tradeQ ? words(tradeQ) : words(`${form.material} ${form.shape} ${form.title}`).filter(w => !/^(mm|cm|and|the|with|from|crystal|natural)$/.test(w)));
    const hits = rows.map(r => ({ r, n: words(r.title).filter(w => want.has(w) || [...want].some(x => x.startsWith(w) || w.startsWith(x))).length }))
      .filter(x => tradeQ ? x.n >= Math.min(want.size, 1) && words(tradeQ).every(q => words(x.r.title).some(w => w.startsWith(q))) : x.n >= 2)
      .sort((a, b) => b.n - a.n || b.r.live - a.r.live).slice(0, 6);
    return (
      <div>
        <div style={{ fontSize: 11, color: C.inkFaint, marginBottom: 4 }}>Already on the trade site, e.g. as a per-kilo lot? Connect that product.</div>
        <input value={tradeQ} onChange={e => setTradeQ(e.target.value)} placeholder="Search trade products…" style={{ ...FI(), fontSize: 12, marginBottom: 6 }} />
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {hits.map(({ r }) => (
            <div key={r.id} style={{ display: "flex", alignItems: "center", gap: 10, background: C.card, border: `1px solid ${C.border}`, borderRadius: 8, padding: 6 }}>
              <div style={{ width: 40, height: 40, borderRadius: 6, overflow: "hidden", background: C.bg, flex: "none" }}>{r.image && <img src={r.image} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} />}</div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 12.5, fontWeight: 650, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{r.title || r.id}</div>
                <div style={{ fontSize: 11, color: C.inkFaint }}>{r.price ? `$${r.price} / ${r.unit === "piece" ? "piece" : r.unit === "lot" ? "lot" : r.unit === "ct" ? "ct" : "kg"}` : "Price on request"} · {r.live ? "live" : "hidden"}</div>
              </div>
              <button type="button" onClick={() => {
                setForm(f => ({ ...f, platforms: { ...(f.platforms || {}), trade: { product_id: r.id, status: r.live ? "active" : "draft", url: `https://trade.eartheditions.co/p/${r.id}`, linked_only: true, connected_at: new Date().toISOString() } } }));
                setPublishTo(pt => ({ ...pt, trade: false }));
              }} style={{ background: "#1F8F4E", color: "#fff", border: "none", borderRadius: 7, padding: "7px 12px", fontSize: 12, fontWeight: 800, cursor: "pointer" }}>Connect</button>
            </div>
          ))}
          {!hits.length && <div style={{ fontSize: 11.5, color: C.inkFaint }}>{tradeQ ? "No trade product matches." : "No close match. Search by name."}</div>}
        </div>
      </div>
    );
  };

  const checklist = c => {
    const checks = readiness({ ...form, tags }, c.key, tags);
    return (
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
        {checks.map(k => (
          <span key={k.text} style={{ fontSize: 11.5, borderRadius: 20, padding: "3px 10px", fontWeight: 600,
            color: k.ok ? C.green : k.blocking ? C.red : C.amber, background: k.ok ? C.greenBg : k.blocking ? C.redBg : C.amberBg }}>
            {k.ok ? "✓" : k.blocking ? "✕" : "!"} {k.text}
          </span>
        ))}
      </div>
    );
  };

  /* The title and description this platform gets, with its own limit. */
  const overrides = (c, { descPlaceholder, extra, rows = 4 } = {}) => {
    const own = String(form[c.titleField] || "");
    const tRow = c.key === "trade" ? tradeRowOf(tradeFactsMap, form) : null;
    const live = !own.trim() ? (c.key === "store" ? storeLive?.title || "" : c.key === "trade" ? tRow?.title || "" : "") : "";
    const suggest = c.key === "trade" && !own.trim() && !live ? tradeTitleFor(form, tRow?.unit) : "";
    const shown = live || suggest || titleFor(form, c.key);
    const src = live ? "live" : suggest ? "suggest" : titleSource(form, c.key);
    const site = c.key === "trade" ? "the trade site" : "eartheditions.co";
    const noDesc = c.key === "trade";   // the trade site shows name, photos and price only
    const over = c.titleMax && shown.length > c.titleMax;
    return (
      <Section title={`Title & description on ${c.label}`} action={extra}>
        <Label style={{ display: "flex" }}>Title</Label>
        <input value={own} onChange={e => set(c.titleField, e.target.value)}
          placeholder={shown || "Same as main title"} style={FI(over ? { borderColor: "#C0392B" } : {})} />
        <div style={{ display: "flex", gap: 8, fontSize: 11, marginTop: 4, color: C.inkFaint }}>
          <span style={{ flex: 1 }}>{src === "live" ? `On ${site} now: “${live}”${c.key === "store" && storeLive?.subtitle ? `, size line “${storeLive.subtitle}”` : ""}. Type here to change it.` : src === "suggest" ? `Goes up as “${suggest}”: the plain name and what the price buys. Type here to change it.` : src === "own" ? `Own ${c.label} title.` : src === "shopify" ? "Using the old Shopify title. Type here to set one for this platform." : "Using the main title. Type here to change it only on this platform."}</span>
          {c.titleMax && <span style={{ fontWeight: 700, color: over ? C.red : shown.length > c.titleMax * .9 ? C.amber : C.inkFaint }}>{shown.length}/{c.titleMax}</span>}
        </div>
        {over && <div style={{ fontSize: 11.5, color: C.red, marginTop: 3 }}>{c.label} allows {c.titleMax} characters.{c.key === "ebay" ? " eBay cuts the rest off." : ""}</div>}
        {noDesc ? <div style={{ fontSize: 11.5, color: C.inkFaint, marginTop: 10 }}>No description: the trade site shows the name, photos, price and pieces per kilo.</div> : <>
        <Label style={{ marginTop: 12 }}>Description</Label>
        <textarea value={form[c.descField] || ""} onChange={e => set(c.descField, e.target.value)}
          rows={rows} placeholder={descPlaceholder || (descFor(form, c.key) ? `Same as ${c.legacy && form.shopify_description ? "the old Shopify description" : "main description"}:\n${String(descFor(form, c.key)).replace(/<[^>]+>/g, "").slice(0, 220)}` : "Same as main description")}
          style={{ ...FI(), resize: "vertical" }} /></>}
      </Section>
    );
  };

  const knownLocs = useMemo(() => knownLocations(listings || [], stock || []), [listings, stock]);
  const loc = String(form.officeLocation || "").trim();
  const locRequired = needsLocation(form, sold);

  const TABS = [
    { key: "overview", label: "Overview" },
    { key: "texts", label: "All descriptions" },
    ...CHANNELS.map(c => ({ key: c.key, label: c.label, color: c.color })),
    { key: "more", label: "More" },
  ];
  const tabBadge = key => {
    if (key === "overview") return locRequired && !loc ? { color: C.red, n: "!" } : null;
    if (key === "more" || key === "texts") return null;
    const pl = plan(key);
    if (!pl.linked && pl.action !== "add") return null;
    if (pl.ref) return { color: pl.status === "active" ? C.green : C.blue, n: "" };
    const { bad } = readyScore(readiness({ ...form, tags }, key, tags));
    return bad ? { color: C.red, n: bad } : { color: pl.status === "active" || pl.action === "update" ? C.green : C.blue, n: "" };
  };

  /* ── The listing steps reuse the platform tabs' own fields ─────────────
     (without the tab's header, checklist and price boxes: the steps have a
     page of their own for prices). */
  const etsyBody = (steps = false, key = "etsy") => { const c = channel(key); const ee = key === "etsy_ee"; return <>
            {!steps && channelHeader(c)}
            {!steps && checklist(c)}
            {!steps && priceCard(P("etsy"))}
            {steps && stoneFields()}
            {overrides(c, { descPlaceholder: form.description ? "Same as main description" : "" })}
            <Section title="Category & Section">
              <div style={{ display: "grid", gridTemplateColumns: phone ? "1fr" : "1fr 1fr", gap: 12 }}>
                <div>
                  <Label>Etsy Category</Label>
                  <select value={category} onChange={e => { setCatTouched(true); applyCategory(e.target.value); }} style={FI()}>
                    {ETSY_CATEGORIES.map(c => <option key={c.value} value={c.value}>{c.label}</option>)}
                  </select>
                </div>
                {ee ? <EeSectionPicker value={form.etsy_ee_section} onChange={(v, auto) => { set("etsy_ee_section", v || null); set("_ee_auto", auto ? v : null); }} form={form} /> : <div>
                  <Label>Shop Section</Label>
                  <select value={form.etsy_section_id ?? ""} onChange={e => set("etsy_section_id", e.target.value ? +e.target.value : null)} style={FI()}>
                    {ETSY_SHOP_SECTIONS.map(s => <option key={s.id ?? ""} value={s.id ?? ""}>{s.label}</option>)}
                  </select>
                </div>}
              </div>
            </Section>
            <Section title="Tags"
              action={
                <span style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  <span style={{ fontSize: 11, color: tags.length === 13 ? C.green : C.inkFaint }}>{tags.length}/13{tags.length === 13 ? " ✓ full" : ""}</span>
                  <button type="button" onClick={generateAI} disabled={generating || !form.title}
                    style={{ fontSize: 11, color: C.gold, background: "none", border: `1px solid ${C.border}`,
                      borderRadius: 5, padding: "2px 8px", cursor: form.title ? "pointer" : "not-allowed", opacity: form.title ? 1 : .5 }}>
                    {generating ? "…" : "✨ Fill tags"}
                  </button>
                </span>
              }>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 8 }}>
                {tags.map((t, i) => (
                  <span key={t + i} style={{ display: "inline-flex", alignItems: "center", gap: 5,
                    background: C.card, border: `1.5px solid ${C.border}`, borderRadius: 20,
                    padding: "4px 10px", fontSize: 12, color: C.ink }}>
                    {t}
                    <button type="button" onClick={() => setTags(ts => ts.filter((_, j) => j !== i))}
                      style={{ background: "none", border: "none", cursor: "pointer", color: C.inkFaint,
                        fontSize: 14, lineHeight: 1, padding: 0, marginLeft: 2 }}>×</button>
                  </span>
                ))}
                {tags.length < 13 && (
                  <input value={tagDraft} onChange={e => setTagDraft(e.target.value)}
                    onKeyDown={e => { if (e.key === "Enter" || e.key === ",") { e.preventDefault(); addTag(tagDraft); } }}
                    onBlur={() => addTag(tagDraft)}
                    placeholder={tags.length === 0 ? "Type a tag and press Enter…" : "+ tag"}
                    style={{ ...FI(), width: tags.length === 0 ? "100%" : 120, fontSize: 12,
                      border: `1.5px dashed ${C.border}`, borderRadius: 20, padding: "4px 12px" }} />
                )}
              </div>
              <div style={{ fontSize: 11, color: C.inkFaint }}>Up to 20 characters each. Long phrases buyers type work best.</div>
            </Section>
            <Section title="Shipping & Processing" accent="#F56400">
              <div style={{ display: "grid", gridTemplateColumns: phone ? "1fr" : "1fr 1fr 1fr", gap: 12 }}>
                <div>
                  <Label>Shipping Profile</Label>
                  <select value={form[ee ? "etsy_ee_shipping_profile_id" : "etsy_shipping_profile_id"] || ""}
                    onChange={e => set(ee ? "etsy_ee_shipping_profile_id" : "etsy_shipping_profile_id", e.target.value ? +e.target.value : null)} style={FI()}>
                    <option value="">— Auto (by price)</option>
                    {(ee ? eeSettings.ship : etsyShippingProfiles).map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
                  </select>
                  {!(ee ? eeSettings.ship : etsyShippingProfiles).length && (ee ? eeSettings.err : etsyProfilesErr) &&
                    <div style={{ fontSize: 11, color: C.red, marginTop: 4 }}>Etsy didn't send {ee ? "EarthEditions'" : "Atyahara's"} profiles ({ee ? eeSettings.err : etsyProfilesErr}). Auto picks by price when it publishes.</div>}
                </div>
                {/* Processing profile — Etsy calls it a readiness state. Left to
                    the API this used to inherit whatever the last active listing
                    carried, which is how ready stock published as made to order. */}
                <div>
                  <Label>Processing Profile</Label>
                  <select value={form[ee ? "etsy_ee_readiness_state_id" : "etsy_readiness_state_id"] || ""}
                    onChange={e => set(ee ? "etsy_ee_readiness_state_id" : "etsy_readiness_state_id", e.target.value ? +e.target.value : null)} style={FI()}>
                    <option value="">{form.etsy_made_to_order ? "— Auto (fastest made-to-order)" : "— Auto (fastest ready to ship)"}</option>
                    {(ee ? eeSettings.ready : etsyReadinessProfiles).map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
                  </select>
                </div>
                <div>
                  <Label>Return Policy</Label>
                  <select value={form[ee ? "etsy_ee_return_policy_id" : "etsy_return_policy_id"] || ""}
                    onChange={e => set(ee ? "etsy_ee_return_policy_id" : "etsy_return_policy_id", e.target.value ? +e.target.value : null)} style={FI()}>
                    <option value="">{ee ? "— The shop's first policy" : "— Default (14-day returns)"}</option>
                    {(ee ? eeSettings.ret : etsyReturnPolicies).map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
                  </select>
                </div>
              </div>
              <div style={{ display: "flex", flexDirection: phone ? "column" : "row", gap: phone ? 12 : 24, marginTop: 12 }}>
                {[
                  { field: "etsy_made_to_order", label: "Made to order",   sub: "Off = ready to ship from stock" },
                  { field: "etsy_auto_renew", label: "Auto-renew listing", sub: "$0.20/renewal every 4 months" },
                  { field: "etsy_ads",        label: "Run Etsy Ads",       sub: "Promotes listing in search" },
                ].map(({ field, label, sub }) => (
                  <label key={field} style={{ display: "flex", alignItems: "flex-start", gap: 10, cursor: "pointer", flex: 1 }}>
                    <input type="checkbox" checked={!!form[field]} onChange={e => set(field, e.target.checked)}
                      style={{ marginTop: 2, accentColor: "#F56400", width: 14, height: 14, flexShrink: 0 }} />
                    <div>
                      <div style={{ fontSize: 12, fontWeight: 600, color: C.ink }}>{label}</div>
                      <div style={{ fontSize: 10, color: C.inkFaint }}>{sub}</div>
                    </div>
                  </label>
                ))}
              </div>
            </Section>
  </>; };
  const ebayBody = (steps = false) => { const c = channel("ebay"); return <>
            {!steps && channelHeader(c)}
            {!steps && checklist(c)}
            {!steps && priceCard({ ...P("ebay"), hint: "Filled from the Etsy price at today's rate ÷ 0.85; change it freely" })}
            {overrides(c, { descPlaceholder: form._ai?.etsy_description ? "Same as the Etsy description" : "Same as main description" })}
            <Section title="Condition & Shipping" accent="#0064D2">
              <div style={{ display: "grid", gridTemplateColumns: phone ? "1fr" : "1fr 1fr", gap: 12 }}>
                <div>
                  <Label>Condition</Label>
                  <select value={form.conditionId || "1000"} onChange={e => set("conditionId", e.target.value)} style={FI()}>
                    <option value="1000">New</option>
                    <option value="3000">Used</option>
                  </select>
                </div>
                <div>
                  <Label>Shipping</Label>
                  <select value={`${form.ebay_ship_service || "standard"}|${+form.shippingCost > 0 ? "paid" : "free"}`}
                    onChange={e => { const [svc, who] = e.target.value.split("|"); set("ebay_ship_service", svc); if (who === "free") set("shippingCost", "0"); else if (!(+form.shippingCost > 0)) set("shippingCost", svc === "expedited" ? "19.99" : "4.99"); }} style={FI()}>
                    <option value="standard|free">Free · standard from India, tracked (5–10 day estimate)</option>
                    <option value="standard|paid">Buyer pays · standard from India, tracked</option>
                    <option value="expedited|free">Free · expedited from India (1–4 day estimate)</option>
                    <option value="expedited|paid">Buyer pays · expedited from India</option>
                  </select>
                </div>
              </div>
              {+form.shippingCost > 0 && <div style={{ marginTop: 10, maxWidth: 260 }}>
                <Label>Buyer pays for shipping (US $)</Label>
                <input type="number" min="0" step="0.01" inputMode="decimal" value={form.shippingCost ?? ""} onChange={e => set("shippingCost", e.target.value)} style={FI()} />
                {+form.shippingCost > 60 && <div style={{ fontSize: 11.5, color: C.red, marginTop: 4 }}>${form.shippingCost} is dollars. If you meant ₹{form.shippingCost}, that's about ${Math.round(+form.shippingCost / liveUsdRate)}. eBay refuses anything over $60 here.</div>}
              </div>}
              {(form.ebay_ship_service || "standard") !== "expedited" && <div style={{ marginTop: 12 }}>
                <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer", fontSize: 13, color: C.ink }}>
                  <input type="checkbox" checked={+form.ebay_expedited_cost > 0}
                    onChange={e => set("ebay_expedited_cost", e.target.checked ? String((+form.shippingCost || 0) + 15) : "")} style={{ accentColor: "#0064D2" }} />
                  Also offer expedited (1–4 days), buyer pays the extra
                </label>
                {+form.ebay_expedited_cost > 0 && <div style={{ marginTop: 8, maxWidth: 260 }}>
                  <Label>Expedited shipping (US $)</Label>
                  <input type="number" min="0" step="0.01" inputMode="decimal" value={form.ebay_expedited_cost ?? ""} onChange={e => set("ebay_expedited_cost", e.target.value)} style={FI()} />
                  {+form.ebay_expedited_cost > 80 && <div style={{ fontSize: 11.5, color: C.red, marginTop: 4 }}>${form.ebay_expedited_cost} is dollars. If you meant ₹{form.ebay_expedited_cost}, that's about ${Math.round(+form.ebay_expedited_cost / liveUsdRate)}.</div>}
                  <div style={{ fontSize: 11.5, color: C.inkFaint, marginTop: 4 }}>What the buyer pays if they choose fast delivery at checkout. Cover the courier's express rate.</div>
                </div>}
              </div>}
              <div style={{ fontSize: 11.5, color: C.inkFaint, marginTop: 8, lineHeight: 1.5 }}>
                Free shipping wins most clicks on eBay: build the postage into the price. Expedited promises 1–4 days, so only pick it if the courier can really do that, because late parcels count against the account.
              </div>
            </Section>
  </>; };
  const storeBody = (steps = false) => { const c = channel("store"); return <>
            {!steps && channelHeader(c)}
            {!steps && checklist(c)}
            {!steps && <div style={{ display: "grid", gridTemplateColumns: phone ? "1fr" : "1fr 1fr", gap: 12 }}>
              {priceCard({ ...P("store"), priceLabel: "🇺🇸 USA price", placeholder: "Set an Etsy price first", auto: autoUsd,
                hint: +form.price_store > 0 ? `Your own price. Clear it to follow Etsy ($${autoUsd}).` : autoUsd ? `What US buyers see: Etsy ₹${(+form.price_etsy).toLocaleString("en-IN")} less ${sDisc}% ÷ ${sFx}. Type to set your own.${storeLive?.price && +storeLive.price !== autoUsd ? ` On the site now: $${storeLive.price}.` : ""}` : "Follows the Etsy price once it's set" })}
              {priceCard({ ...P("store"), key: "store_inr", priceField: "price_store_inr", currency: "INR", priceLabel: "🇮🇳 India price", placeholder: "Set an Etsy price first", auto: autoInr,
                hint: +form.price_store_inr > 0 ? `Your own price. Clear it to follow Etsy (₹${autoInr.toLocaleString("en-IN")}).` : autoInr ? `What buyers in India see: Etsy ₹${(+form.price_etsy).toLocaleString("en-IN")} less ${sDisc}%. Type to set your own.${storeLive?.price_inr && +storeLive.price_inr !== autoInr ? ` On the site now: ₹${(+storeLive.price_inr).toLocaleString("en-IN")}.` : ""}` : "Follows the Etsy price once it's set" })}
            </div>}
            {overrides(c, { rows: 5 })}
            <div style={{ fontSize: 11.5, color: C.inkFaint, marginTop: -6 }}>A title or description set here replaces one changed by hand in the store's own editor.</div>
  </>; };

  // Stone and shape: what Etsy, the sites and the trade site all describe the piece by.
  const stoneFields = () => (
    <Section title="Stone & shape">
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
        <div><Label>Stone</Label><input value={form.material || ""} onChange={e => set("material", e.target.value)} list="lm-mat-steps" placeholder="Ruby in Zoisite…" style={FI()} />
          <datalist id="lm-mat-steps">{MATERIALS.map(m => <option key={m} value={m} />)}</datalist></div>
        <div><Label>Shape</Label><select value={form.shape || ""} onChange={e => set("shape", e.target.value)} style={FI()}>
          <option value="">—</option>{SHAPES.map(x => <option key={x} value={x}>{x}</option>)}</select></div>
        <div><Label>Origin</Label><input value={form.origin || ""} onChange={e => set("origin", e.target.value)} placeholder="Country, e.g. India" style={FI()} /></div>
        <div><Label>Size</Label><input value={form.size || ""} onChange={e => set("size", e.target.value)} placeholder="165mm" style={FI()} /></div>
      </div>
    </Section>
  );

  /* Wholesale needs only four things: the stone, its shape, where it's from,
     and how it's sold — per kilo with the pieces a kilo holds, per piece, or
     per lot. Kept on the listing so going live doesn't stop to ask. */
  const tradeStep = () => {
    const d = defaultPieces(form);
    const ta = form.trade_ask || {};
    const unit = ta.unit || defaultUnit(form);
    const setTa = patch => set("trade_ask", { unit, pieces: ta.pieces ?? (d ? String(d.pieces) : ""), pieces_max: ta.pieces_max ?? (d ? String(d.pieces_max) : ""), ...ta, ...patch });
    return (
      <Section title="Wholesale" accent="#1F8F4E">
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <div><Label>Stone</Label><input value={form.material || ""} onChange={e => set("material", e.target.value)} list="lm-mat-steps" style={FI()} /></div>
          <div><Label>Shape</Label><select value={form.shape || ""} onChange={e => set("shape", e.target.value)} style={FI()}>
            <option value="">—</option>{SHAPES.map(x => <option key={x} value={x}>{x}</option>)}</select></div>
          <div><Label>Origin</Label><input value={form.origin || ""} onChange={e => set("origin", e.target.value)} placeholder="Country" style={FI()} /></div>
          <div><Label>Sold per</Label><select value={unit} onChange={e => setTa({ unit: e.target.value })} style={FI()}>
            <option value="kg">Kilo</option><option value="piece">Piece</option><option value="lot">Lot</option><option value="ct">Carat</option></select></div>
        </div>
        {unit !== "piece" && unit !== "ct" && <div style={{ marginTop: 12 }}>
          <Label>Pieces per {unit === "lot" ? "lot" : "kilo"}</Label>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <input type="number" inputMode="numeric" value={ta.pieces ?? (d ? d.pieces : "")} onChange={e => setTa({ pieces: e.target.value })} placeholder="from" style={FI({ width: 110 })} />
            <span style={{ color: C.inkFaint }}>to</span>
            <input type="number" inputMode="numeric" value={ta.pieces_max ?? (d ? d.pieces_max : "")} onChange={e => setTa({ pieces_max: e.target.value })} placeholder="to" style={FI({ width: 110 })} />
          </div>
          {d && <div style={{ fontSize: 11, color: C.inkFaint, marginTop: 5 }}>Usual for a {String(form.shape || "").toLowerCase() || "piece"}: {d.pieces}–{d.pieces_max}</div>}
        </div>}
      </Section>
    );
  };

  // One of a kind or repeatable, then where it's kept: the listing steps' second page.
  const pieceCard = () => (
    <>
      {whereCard()}
      <div style={{ display: "flex", gap: 10 }}>
        {[{ v: "unique", label: "One of a kind", sub: "Comes off every platform when it sells" }, { v: "repeatable", label: "Repeatable", sub: "Several units, quantity tracked" }].map(o => (
          <button key={o.v} type="button" onClick={() => set("type", o.v)} style={{ flex: 1, padding: "12px 14px", borderRadius: 12, textAlign: "left", cursor: "pointer", WebkitTapHighlightColor: "transparent",
            border: `1.5px solid ${form.type === o.v ? C.ink : C.border}`, background: C.surface }}>
            <div style={{ fontSize: 15, fontWeight: 700, color: C.ink }}>{form.type === o.v ? "● " : "○ "}{o.label}</div>
            <div style={{ fontSize: 11.5, color: C.inkMid, marginTop: 3 }}>{o.sub}</div>
          </button>
        ))}
      </div>
      {form.type === "repeatable" && (cardPcs > 0
        ? <div style={{ fontSize: 13, color: C.inkMid }}><b style={{ color: C.ink }}>{cardPcs} for sale</b> — the count on {linkedCard.sku || "its stock card"}. Change it on the card.</div>
        : <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <span style={{ fontSize: 13, fontWeight: 700, color: C.ink }}>How many?</span>
          <input type="number" min={0} title="0 = out of stock: saving takes it off sale everywhere" value={form.qty} onChange={e => set("qty", e.target.value)} style={FI({ width: 100 })} />
          {linkedCard && <span style={{ fontSize: 11.5, color: C.inkFaint }}>Its stock card counts {linkedCard.unit || "weight"}, not pieces</span>}
        </div>)}
    </>
  );
  const platformStep = key => isEtsyKey(key) ? etsyBody(true, key) : key === "ebay" ? ebayBody(true) : key === "store" ? storeBody(true) : tradeStep();

  /* A piece with no stock card yet gets one made here, from what the listing
     already says: stone, shape, vendor, what it cost and per what, and a short
     SKU in the stock screen's own pattern (RUB-SPH-001). */
  const [newStock, setNewStock] = useState(null);
  const [vendorNames, setVendorNames] = useState([]);
  const [stockBusy, setStockBusy] = useState(false);
  const skuFor = (mat, shp) => {
    const three = v => String(v || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 3).padEnd(3, "X");
    const prefix = `${three(mat)}-${three(shp)}`;
    const n = stock.filter(x => String(x.sku || "").startsWith(prefix)).length + 1;
    return `${prefix}-${String(n).padStart(3, "0")}`;
  };
  const startNewStock = () => {
    // The vendors we already buy from, by name, A–Z.
    loadK("ng-vendors-v5").then(v => setVendorNames((Array.isArray(v) ? v : []).filter(x => x?.name)
      .map(x => ({ id: x.id, name: String(x.name).trim() })).sort((a, b) => a.name.localeCompare(b.name)))).catch(() => {});
    setNewStock({ material: form.material || "", shape: form.shape || "", vendor: "", vendorId: "",
      qty: form.type === "repeatable" ? String(form.qty || 1) : "1", unit: "pcs",
      qty2: pieceKg ? String(pieceKg) : "", unit2: "kg",
      price: "", per: pieceKg ? "unit2" : "unit", sku: "", location: loc });
  };
  // Open the linked stock card in the same form, to change it in place.
  const startEditStock = card => {
    loadK("ng-vendors-v5").then(v => setVendorNames((Array.isArray(v) ? v : []).filter(x => x?.name)
      .map(x => ({ id: x.id, name: String(x.name).trim() })).sort((a, b) => a.name.localeCompare(b.name)))).catch(() => {});
    setNewStock({ editId: card.id, material: card.material || "", shape: card.shape || "", vendor: card.vendor || "", vendorId: card.vendorId || "",
      qty: String(card.qty ?? ""), unit: card.unit || "pcs", qty2: String(card.qty2 ?? ""), unit2: card.unit2 || "kg",
      price: card.costPrice ? String(card.costPrice) : "", per: "unit", sku: card.sku || "", location: card.location || "" });
  };
  const saveNewStock = async () => {
    const ns = newStock;
    if (!ns.material.trim()) return;
    setStockBusy(true);
    if (ns.editId) {
      try {
        const card = stock.find(x => x.id === ns.editId);
        if (!card) throw new Error("That stock card no longer exists");
        const next = await upsertItemK(STK_KEY, { ...card, material: ns.material.trim(), shape: ns.shape, vendor: ns.vendor.trim(), vendorId: ns.vendorId || card.vendorId || "",
          qty: ns.qty, unit: ns.unit, qty2: ns.qty2, unit2: ns.unit2, costPrice: nsCostPerUnit(ns) ? String(nsCostPerUnit(ns)) : "",
          sku: ns.sku.trim() || card.sku || "", location: ns.location ?? card.location ?? "", updatedAt: new Date().toISOString() }, { prepend: false });
        window.dispatchEvent(new CustomEvent("ng-stock-updated", { detail: next }));
        setNewStock(null);
      } catch (e) { alert(`Couldn't save the stock card: ${e.message}`); }
      finally { setStockBusy(false); }
      return;
    }
    try {
      const now = new Date().toISOString();
      const item = {
        id: uid(), material: ns.material.trim(), shape: ns.shape, origin: form.origin || "", size: form.size || "", grade: "", hsn: "7103",
        qty: ns.qty || "1", unit: ns.unit, qty2: ns.qty2 || "", unit2: ns.unit2 || "kg", weightGm: "", costPrice: nsCostPerUnit(ns) ? String(nsCostPerUnit(ns)) : "", listPrice: "",
        location: String(ns.location ?? loc ?? "").trim(), market: [], productType: "", photographed: !!(form.images || []).length, postedShopify: false, postedWix: false, postedEtsy: false,
        photo: typeof form.images?.[0] === "string" ? form.images[0] : "", photos: (form.images || []).filter(u => typeof u === "string"), video: "",
        notes: [`Made from listing ${form.listing_order_id || form.id || ""}`.trim(), +ns.price && ns.per === "unit2" && ns.qty2 ? `Bought at ₹${ns.price}/${ns.unit2}` : ""].filter(Boolean).join(" · "), addedDate: now.slice(0, 10), source: "listing",
        sku: ns.sku.trim() || skuFor(ns.material, ns.shape), vendor: ns.vendor.trim(), vendorId: ns.vendorId || "", region: "India", files: [], createdAt: now, updatedAt: now,
      };
      const next = await upsertItemK(STK_KEY, item, { prepend: true });
      window.dispatchEvent(new CustomEvent("ng-stock-updated", { detail: next }));
      set("linked_stock_id", item.id);
      if (!form.material) set("material", item.material);
      if (!form.shape && item.shape) set("shape", item.shape);
      setNewStock(null);
    } catch (e) { alert(`Couldn't make the stock card: ${e.message}`); }
    finally { setStockBusy(false); }
  };
  /* The cost lives on the stock card. A linked card with none asks for it
     here, and the answer is saved onto the card itself. */
  const [cardCost, setCardCost] = useState("");
  const saveCardCost = async () => {
    if (!linkedCard || !(+cardCost > 0)) return;
    setStockBusy(true);
    try {
      const next = await upsertItemK(STK_KEY, { ...linkedCard, costPrice: String(+cardCost), updatedAt: new Date().toISOString() }, { prepend: false });
      window.dispatchEvent(new CustomEvent("ng-stock-updated", { detail: next }));
      setCardCost("");
    } catch (e) { alert(`Couldn't save the cost: ${e.message}`); }
    finally { setStockBusy(false); }
  };
  const costPrompt = () => !linkedCard || +linkedCard.costPrice > 0 ? null : (
    <div style={{ marginTop: 10, border: `1.5px solid ${C.amber}`, background: C.amberBg, borderRadius: 10, padding: 12 }}>
      <div style={{ fontSize: 13, fontWeight: 800, color: C.ink }}>Its stock card has no cost price</div>
      <div style={{ fontSize: 11.5, color: C.inkMid, marginTop: 2 }}>Add it and it's saved to {linkedCard.sku || "the stock card"} — the price step then shows what we make.</div>
      <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 8 }}>
        <span style={{ color: C.inkMid }}>₹</span>
        <input type="number" inputMode="decimal" value={cardCost} onChange={e => setCardCost(e.target.value)} placeholder="Cost" style={FI({ flex: 1, fontSize: 15 })} />
        <span style={{ fontSize: 12.5, color: C.inkMid, whiteSpace: "nowrap" }}>per {linkedCard.unit === "pcs" || !linkedCard.unit ? "piece" : linkedCard.unit === "gm" ? "gram" : linkedCard.unit === "ct" ? "carat" : linkedCard.unit === "kg" ? "kilo" : linkedCard.unit}</span>
        <button type="button" disabled={!(+cardCost > 0) || stockBusy} onClick={saveCardCost}
          style={{ padding: "9px 14px", borderRadius: 8, border: "none", background: C.ink, color: "#FAF0DC", fontWeight: 800, cursor: "pointer", opacity: +cardCost > 0 ? 1 : .5 }}>{stockBusy ? "Saving…" : "Save to card"}</button>
      </div>
    </div>
  );
  /* Stock keeps its cost price per its first unit. Bought by the kilo, the
     price per kilo × the kilos, shared over the pieces, is that price. */
  const nsTotal = ns => !+ns.price ? 0 : ns.per === "unit2" ? +ns.price * (+ns.qty2 || 0) : +ns.price * (+ns.qty || 1);
  const nsCostPerUnit = ns => { const t = nsTotal(ns); return t ? Math.round(t / Math.max(1, +ns.qty || 1) * 100) / 100 : 0; };
  const [vendorOpen, setVendorOpen] = useState(false);
  const addVendor = async name => {
    const v = { id: uid(), name: name.trim(), companyName: "", gstin: "", pan: "", location: "", country: "India", contact: "", email: "", notes: "", files: [], addedFrom: "listing" };
    await upsertItemK("ng-vendors-v5", v, { prepend: true });
    setVendorNames(list => [...list, { id: v.id, name: v.name }].sort((a, b) => a.name.localeCompare(b.name)));
    setNewStock(x => ({ ...x, vendor: v.name, vendorId: v.id }));
    setVendorOpen(false);
  };
  const newStockForm = () => {
    const ns = newStock, upd = patch => setNewStock(x => ({ ...x, ...patch }));
    const autoSku = skuFor(ns.material, ns.shape);
    return (
      <div style={{ marginTop: 10, border: `1.5px solid ${C.ink}`, borderRadius: 10, padding: 12, background: C.bg }}>
        <div style={{ fontSize: 13, fontWeight: 800, color: C.ink, marginBottom: 8 }}>{ns.editId ? `Edit stock card ${ns.sku || ""}` : "New stock card"}</div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
          <div><Label>Stone</Label><input value={ns.material} onChange={e => upd({ material: e.target.value })} list="lm-mat-steps" placeholder="Ruby in Zoisite" style={FI()} /></div>
          <div><Label>Shape</Label><input list="lm-stock-shapes" value={ns.shape || ""} onChange={e => upd({ shape: e.target.value })} placeholder="Pick or type, e.g. Cabochon" style={FI()} /><datalist id="lm-stock-shapes">{SHAPES.map(x => <option key={x} value={x} />)}</datalist></div>
          <div style={{ gridColumn: "1 / -1", position: "relative" }}><Label>Vendor</Label>
            <input value={ns.vendor} onFocus={() => setVendorOpen(true)} onBlur={() => setTimeout(() => setVendorOpen(false), 150)}
              onChange={e => { upd({ vendor: e.target.value, vendorId: "" }); setVendorOpen(true); }} placeholder="Type to search our vendors" style={FI()} />
            {vendorOpen && (() => {
              const q = ns.vendor.trim().toLowerCase();
              const hits = vendorNames.filter(v => !q || v.name.toLowerCase().includes(q)).slice(0, 8);
              const exact = vendorNames.some(v => v.name.toLowerCase() === q);
              return (
                <div style={{ position: "absolute", left: 0, right: 0, top: "100%", zIndex: 5, marginTop: 4, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 10, boxShadow: "0 8px 24px rgba(0,0,0,.12)", overflow: "hidden" }}>
                  {hits.map(v => <button key={v.id} type="button" onMouseDown={e => e.preventDefault()} onClick={() => { upd({ vendor: v.name, vendorId: v.id }); setVendorOpen(false); }}
                    style={{ display: "block", width: "100%", textAlign: "left", padding: "9px 12px", border: "none", borderBottom: `1px solid ${C.border}`, background: v.id === ns.vendorId ? C.amberBg : "transparent", cursor: "pointer", fontSize: 14, color: C.ink }}>{v.name}</button>)}
                  {q && !exact && <button type="button" onMouseDown={e => e.preventDefault()} onClick={() => addVendor(ns.vendor)}
                    style={{ display: "block", width: "100%", textAlign: "left", padding: "10px 12px", border: "none", background: "transparent", cursor: "pointer", fontSize: 14, fontWeight: 800, color: C.ink }}>+ Add “{ns.vendor.trim()}” as a new vendor</button>}
                  {!hits.length && !q && <div style={{ padding: "9px 12px", fontSize: 13, color: C.inkFaint }}>No vendors yet — type a name to add one</div>}
                </div>
              );
            })()}
          </div>
          <div><Label>Quantity</Label><div style={{ display: "flex", gap: 6 }}>
            <input type="number" inputMode="decimal" value={ns.qty} onChange={e => upd({ qty: e.target.value })} style={FI({ flex: 1, minWidth: 0 })} />
            <select value={ns.unit} onChange={e => upd({ unit: e.target.value })} style={FI({ width: 76 })}>{["pcs", "kg", "gm", "ct", "lot"].map(u => <option key={u} value={u}>{u}</option>)}</select></div></div>
          <div><Label>Second unit</Label><div style={{ display: "flex", gap: 6 }}>
            <input type="number" inputMode="decimal" value={ns.qty2} onChange={e => upd({ qty2: e.target.value })} placeholder="e.g. 3.9" style={FI({ flex: 1, minWidth: 0 })} />
            <select value={ns.unit2} onChange={e => upd({ unit2: e.target.value })} style={FI({ width: 76 })}>{["kg", "gm", "ct", "pcs"].map(u => <option key={u} value={u}>{u}</option>)}</select></div></div>
          <div><Label>Cost price</Label><input type="number" inputMode="decimal" value={ns.price} onChange={e => upd({ price: e.target.value })} placeholder="₹" style={FI()} /></div>
          <div><Label>Per</Label><select value={ns.per} onChange={e => upd({ per: e.target.value })} style={FI()}>
            <option value="unit">{ns.unit}</option>{ns.qty2 && <option value="unit2">{ns.unit2}</option>}</select></div>
          {nsTotal(ns) > 0 && <div style={{ gridColumn: "1 / -1", fontSize: 13, color: C.ink }}>Total cost <b>₹{Math.round(nsTotal(ns)).toLocaleString("en-IN")}</b>{+ns.qty > 1 ? ` · ₹${nsCostPerUnit(ns).toLocaleString("en-IN")} per ${ns.unit}` : ""}</div>}
          <div style={{ gridColumn: "1 / -1" }}><Label>Stored at</Label>
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <input value={ns.location || ""} onChange={e => upd({ location: e.target.value })} list="lm-loc-list" placeholder="Shelf, box, drawer…" style={FI({ flex: 1, minWidth: 0 })} />
              {/* The next free box and STK shelf, counted over the stock cards and the places kept on listings; a tap puts it in. */}
              {[["box", "Next free box number"], ["stk", "Next free STK shelf"]].map(([series, title]) => {
                const next = nextLocation([...(stock || []), ...(listings || []).map(l => ({ location: l.officeLocation }))], series);
                return <button key={series} type="button" title={title} onClick={() => upd({ location: next })}
                  style={{ flex: "none", padding: "8px 10px", borderRadius: 8, border: `1px solid ${C.border}`, background: C.card, color: C.inkMid, cursor: "pointer", fontSize: 12, fontWeight: 700, whiteSpace: "nowrap" }}>
                  {series === "box" ? `Next box ${next}` : `+ ${next}`}</button>;
              })}
            </div></div>
          <div><Label>SKU</Label><input value={ns.sku} onChange={e => upd({ sku: e.target.value.toUpperCase() })} placeholder={autoSku} style={FI({ fontFamily: "monospace" })} /></div>
        </div>
        <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
          <button type="button" onClick={() => setNewStock(null)} style={{ padding: "9px 14px", borderRadius: 8, border: `1px solid ${C.border}`, background: C.surface, cursor: "pointer", fontWeight: 700 }}>Cancel</button>
          <button type="button" disabled={!ns.material.trim() || stockBusy} onClick={saveNewStock} style={{ flex: 1, padding: "9px 14px", borderRadius: 8, border: "none", background: C.ink, color: "#FAF0DC", cursor: "pointer", fontWeight: 800, opacity: ns.material.trim() ? 1 : .5 }}>{stockBusy ? "Saving…" : ns.editId ? "Save to stock card" : `Create ${ns.sku.trim() || autoSku} and link it`}</button>
        </div>
      </div>
    );
  };

  /* The stock card first: it says where the piece is kept and how many
     there are, so linking one answers both. Typing a place by hand is only
     for a piece with no card. */
  const [typeLoc, setTypeLoc] = useState(false);
  const saveCardLoc = async v => {
    const place = String(v || "").trim();
    if (!linkedCard || !place) return;
    setStockBusy(true);
    try {
      const next = await upsertItemK(STK_KEY, { ...linkedCard, location: place, updatedAt: new Date().toISOString() }, { prepend: false });
      window.dispatchEvent(new CustomEvent("ng-stock-updated", { detail: next }));
      set("officeLocation", place); setErrors(er => ({ ...er, location: "" }));
    } catch (e) { alert(`Couldn't save the location: ${e.message}`); }
    finally { setStockBusy(false); }
  };
  const locChips = (current, pick) => knownLocs.length > 0 && (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
      {knownLocs.slice(0, 10).map(l => {
        const on = l.label.toLowerCase() === String(current || "").toLowerCase();
        return <button key={l.label} type="button" onClick={() => pick(l.label)}
          style={{ fontSize: 12, borderRadius: 16, padding: "4px 11px", cursor: "pointer", border: `1px solid ${on ? C.ink : C.border}`, background: on ? C.ink : C.card, color: on ? "#FAF0DC" : C.inkMid, fontWeight: on ? 700 : 500 }}>{l.label}</button>;
      })}
    </div>
  );
  const [cardLocDraft, setCardLocDraft] = useState("");
  const whereCard = () => {
    const ls = linkedCard;
    const showTyped = !ls && (typeLoc || !!loc || !!errors.location);
    return (
            <div style={{ background: C.surface, border: `1.5px solid ${errors.location ? "#C0392B" : (ls ? cardLoc : loc) || !locRequired ? C.border : "#D4A017"}`, borderRadius: 12, padding: "14px 16px" }}>
              <datalist id="lm-loc-list">{knownLocs.map(l => <option key={l.label} value={l.label} />)}</datalist>
              <div style={{ display: "flex", alignItems: "baseline", gap: 8, marginBottom: 8, flexWrap: "wrap" }}>
                <div style={{ fontSize: 14, fontWeight: 800, color: C.ink }}>📦 Its stock card</div>
                <div style={{ fontSize: 11, color: C.inkFaint }}>{ls ? "Where it's kept and how many come from the card" : "Link one and its location and count come with it"}</div>
              </div>
              {errors.location && <div style={{ fontSize: 12, color: C.red, marginBottom: 6 }}>{errors.location}</div>}

              {ls && !stockQ && (newStock?.editId === ls.id ? newStockForm() : (() => {
                const q2 = String(ls.qty2 ?? "").trim();
                const away = stockAway(ls);
                return (<>
                  <div style={{ border: `1px solid ${C.border}`, borderRadius: 10, padding: 10, background: C.bg, display: "flex", gap: 10, alignItems: "flex-start" }}>
                    {ls.photo ? <img src={ls.photo} alt="" style={{ width: 52, height: 52, borderRadius: 8, objectFit: "cover", flex: "none" }} /> : <div style={{ width: 52, height: 52, borderRadius: 8, background: C.card, display: "grid", placeItems: "center", flex: "none" }}>💎</div>}
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 11, fontWeight: 800, color: C.inkFaint, textTransform: "uppercase", letterSpacing: .5 }}>Linked stock card{ls.sku ? ` · ${ls.sku}` : ""}</div>
                      <div style={{ fontSize: 14, fontWeight: 800, color: C.ink }}>{ls.desc || [ls.material, ls.shape].filter(Boolean).join(" ") || "Stock item"}</div>
                      <div style={{ fontSize: 13, fontWeight: 700, color: cardLoc ? C.ink : C.red, marginTop: 4 }}>{cardLoc ? `📍 ${cardLoc}` : "📍 No location on this card"}</div>
                      {loc && cardLoc && loc.toLowerCase() !== cardLoc.toLowerCase() && <div style={{ fontSize: 12, color: C.inkMid }}>This piece was moved to <b>📍 {loc}</b> <button type="button" onClick={() => set("officeLocation", cardLoc)} style={{ fontSize: 11.5, background: "none", border: "none", color: C.inkMid, textDecoration: "underline", cursor: "pointer", padding: 0 }}>back with the card</button></div>}
                      <div style={{ fontSize: 12, color: C.inkMid, marginTop: 2, lineHeight: 1.5 }}>
                        {ls.qty} {ls.unit || "pcs"}{q2 ? ` · ${q2} ${ls.unit2 || ""}` : ""}
                        {" · "}{ls.costPrice ? `Cost ₹${(+ls.costPrice).toLocaleString("en-IN")} per ${ls.unit || "pcs"}` : "No cost price"}{ls.vendor ? ` · ${ls.vendor}` : ""}
                      </div>
                    </div>
                    <div style={{ display: "flex", flexDirection: "column", gap: 6, flex: "none" }}>
                      <button type="button" onClick={() => startEditStock(ls)} style={{ padding: "7px 12px", borderRadius: 8, border: "none", background: C.ink, color: "#FAF0DC", fontSize: 12, fontWeight: 800, cursor: "pointer" }}>Edit</button>
                      <button type="button" onClick={() => set("linked_stock_id", "")} style={{ padding: "6px 12px", borderRadius: 8, border: `1px solid ${C.border}`, background: C.surface, color: C.red, fontSize: 12, fontWeight: 700, cursor: "pointer" }}>Unlink</button>
                    </div>
                  </div>
                  {away > 0 && <div style={{ marginTop: 8, border: `1.5px solid ${C.amber}`, background: C.amberBg, borderRadius: 10, padding: "9px 12px", fontSize: 12.5, color: C.ink }}>
                    <b>🎪 This stock is at {ls.showTag || "a show"}</b>{ls.sentAt ? `, sent ${ls.sentAt}` : ""} — it isn't on the shelf. List it only once it's back.</div>}
                  {!cardLoc && <div style={{ marginTop: 8 }}>
                    <div style={{ display: "flex", gap: 8 }}>
                      <input value={cardLocDraft} onChange={e => setCardLocDraft(e.target.value)} list="lm-loc-list" placeholder="Where is it? Saved on the card" style={FI({ flex: 1, fontSize: 15 })} />
                      <button type="button" disabled={!cardLocDraft.trim() || stockBusy} onClick={() => saveCardLoc(cardLocDraft).then(() => setCardLocDraft(""))}
                        style={{ padding: "9px 14px", borderRadius: 8, border: "none", background: C.ink, color: "#FAF0DC", fontWeight: 800, cursor: "pointer", opacity: cardLocDraft.trim() ? 1 : .5 }}>{stockBusy ? "Saving…" : "Save to card"}</button>
                    </div>
                    {locChips(cardLocDraft, saveCardLoc)}
                  </div>}
                </>);
              })())}

              {(!ls || stockQ) && <>
                <input value={stockQ} onChange={e => setStockQ(e.target.value)} placeholder="🔎 Find its stock card — stone, SKU, box…" style={FI({ fontSize: 14, borderRadius: 20, padding: "8px 12px" })} />
                {stockHits.length > 0 && (
                  <div style={{ marginTop: 6, border: `1px solid ${C.border}`, borderRadius: 10, overflow: "hidden", background: C.surface }}>
                    {stockHits.map(x => {
                      const on = x.id === form.linked_stock_id, away = stockAway(x);
                      return (
                        <button key={x.id} type="button" onClick={() => {
                            if (away && !window.confirm(`${x.sku || "This stock"} is at ${x.showTag || "a show"}, not on the shelf. Link it anyway?`)) return;
                            set("linked_stock_id", x.id); if (x.location) { set("officeLocation", String(x.location)); setErrors(er => ({ ...er, location: "" })); } setStockQ(""); setTypeLoc(false); }}
                          style={{ display: "flex", gap: 10, alignItems: "center", width: "100%", textAlign: "left", padding: "7px 10px", border: "none", borderBottom: `1px solid ${C.border}`, background: on ? C.amberBg : away ? C.bg : "transparent", cursor: "pointer", opacity: away ? .75 : 1 }}>
                          <div style={{ width: 36, height: 36, borderRadius: 6, overflow: "hidden", background: C.card, flex: "none" }}>{(x.photo || x.photos?.[0]) && <img src={x.photo || x.photos[0]} alt="" style={{ width: "100%", height: "100%", objectFit: "cover", filter: away ? "grayscale(.6)" : "none" }} />}</div>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ fontSize: 13, fontWeight: 650, color: C.ink, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{x.desc || [x.material, x.shape].filter(Boolean).join(" ") || "Stock item"}</div>
                            <div style={{ fontSize: 11, color: C.inkFaint }}>{[x.sku, `${x.qty ?? "?"} ${x.unit || "pcs"}`, x.weightGm && `${x.weightGm}g`].filter(Boolean).join(" · ")}</div>
                          </div>
                          {away
                            ? <span style={{ fontSize: 11.5, fontWeight: 800, color: C.amber, background: C.amberBg, border: `1px solid ${C.amber}60`, borderRadius: 8, padding: "3px 8px", whiteSpace: "nowrap", maxWidth: 170, overflow: "hidden", textOverflow: "ellipsis" }} title={x.showTag || ""}>🎪 At {x.showTag || "a show"}</span>
                            : <span style={{ fontSize: 12, fontWeight: 700, color: x.location ? C.ink : C.inkFaint, whiteSpace: "nowrap" }}>{x.location ? `📍 ${x.location}` : "no location"}</span>}
                        </button>
                      );
                    })}
                  </div>
                )}
                {stockQ && !stockHits.length && <div style={{ fontSize: 11.5, color: C.inkFaint, marginTop: 5 }}>No stock matches “{stockQ}”.</div>}
                {ls && stockQ && <button type="button" onClick={() => setStockQ("")} style={{ marginTop: 6, fontSize: 12, background: "none", border: "none", color: C.inkMid, cursor: "pointer", padding: 0 }}>Keep {ls.sku || "the linked card"}</button>}
              </>}

              {!ls && !newStock && <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", marginTop: 8 }}>
                <button type="button" onClick={startNewStock}
                  style={{ fontSize: 12.5, fontWeight: 800, color: C.ink, background: "none", border: `1px dashed ${C.borderHi}`, borderRadius: 20, padding: "6px 12px", cursor: "pointer" }}>+ Create a stock card</button>
                {!showTyped && <button type="button" onClick={() => setTypeLoc(true)} style={{ fontSize: 12, background: "none", border: "none", color: C.inkMid, cursor: "pointer", padding: 0, textDecoration: "underline" }}>No card — just say where it is</button>}
              </div>}
              {!ls && newStock && newStockForm()}

              {showTyped && !newStock && <div style={{ marginTop: 12, borderTop: `1px solid ${C.border}`, paddingTop: 10 }}>
                <div style={{ fontSize: 12.5, fontWeight: 700, color: C.ink, marginBottom: 6 }}>📍 Where is it? <span style={{ fontWeight: 500, color: C.inkFaint }}>{locRequired ? "Needed for a one-of-a-kind piece" : "Internal only"}</span></div>
                <input value={form.officeLocation || ""} onChange={e => { set("officeLocation", e.target.value); setErrors(er => ({ ...er, location: "" })); }}
                  placeholder="e.g. Shelf B2 · Blue box 3 · Safe" list="lm-loc-list"
                  style={FI({ fontSize: 15, padding: "10px 12px", ...(errors.location ? { borderColor: "#C0392B" } : {}) })} />
                {locChips(loc, v => { set("officeLocation", v); setErrors(er => ({ ...er, location: "" })); })}
              </div>}
              {costPrompt()}
            </div>
    );
  };

  /* On a phone the form is a full-screen sheet that scrolls as one page: the
     sync-to row travels with the form and only Save / Cancel stay pinned, so
     the fields get the screen instead of a sliver between header and footer. */
  const phone = mob();
  const updates = CHANNELS.concat(OTHER_CHANNELS).filter(c => plan(c.key).action === "update");
  const adds = CHANNELS.concat(OTHER_CHANNELS).filter(c => plan(c.key).action === "add");

  return (
    /* Opened from Photos (quick): only the steps box shows; this form does
       its saving and publishing underneath, out of sight. */
    <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,.5)", zIndex: 200, visibility: quick ? "hidden" : "visible",
      display: "flex", alignItems: phone ? "stretch" : "center", justifyContent: "center", padding: phone ? 0 : 16 }}
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={sheetRef} style={{ background: C.bg, borderRadius: phone ? 0 : 14, width: "100%", maxWidth: 880,
        display: "flex", flexDirection: "column", boxShadow: "0 24px 80px rgba(0,0,0,.3)",
        ...(phone ? { height: "100%", overflowY: "auto", WebkitOverflowScrolling: "touch" } : { height: "95vh" }) }}>

        {/* sticky header + tabs */}
        <div style={{ background: C.surface, borderBottom: `1px solid ${C.border}`, borderRadius: phone ? 0 : "14px 14px 0 0", flexShrink: 0,
          ...(phone ? { position: "sticky", top: 0, zIndex: 3 } : {}) }}>
          <div style={{ padding: phone ? "calc(10px + env(safe-area-inset-top)) 14px 8px" : "14px 22px 8px",
            display: "flex", alignItems: "center", gap: phone ? 8 : 12 }}>
            {(form.images || [])[0] && typeof form.images[0] === "string" && <img src={form.images[0]} alt="" style={{ width: 36, height: 36, borderRadius: 7, objectFit: "cover", flex: "none" }} />}
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ fontFamily: "'Cormorant Garamond',Georgia,serif", fontSize: 20, fontWeight: 700, lineHeight: 1.1 }}>
                {editing ? "Edit Listing" : "New Listing"}
              </div>
              <div style={{ fontSize: 11, color: loc ? C.inkMid : locRequired ? C.red : C.inkFaint, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {loc ? `📍 ${loc}` : locRequired ? "📍 No location yet" : "📍 —"}{form.sku || form.listing_order_id ? ` · ${form.sku || form.listing_order_id}` : ""}
              </div>
            </div>
            <button type="button" onClick={generateAI} disabled={generating || !form.title}
              style={{ background: C.gold, color: "#fff", border: "none", borderRadius: 7,
                padding: "7px 14px", fontSize: 12, fontWeight: 700, cursor: "pointer", whiteSpace: "nowrap",
                opacity: generating || !form.title ? .5 : 1 }}>
              {generating ? "✨ Working…" : "✨ AI Enhance"}
            </button>
            <button type="button" onClick={onClose} aria-label="Close"
              style={{ background: "none", border: "none", cursor: "pointer", color: C.inkFaint, fontSize: 24, lineHeight: 1 }}>×</button>
          </div>
          <div style={{ display: "flex", gap: 2, padding: phone ? "0 8px" : "0 16px", overflowX: "auto", scrollbarWidth: "none" }}>
            {TABS.map(t => {
              const on = tab === t.key, b = tabBadge(t.key);
              return (
                <button key={t.key} type="button" onClick={() => goTab(t.key)} style={{ display: "flex", alignItems: "center", gap: 6, padding: "9px 11px", border: "none", background: "none", cursor: "pointer",
                  fontSize: 13, whiteSpace: "nowrap", fontWeight: on ? 800 : 500, color: on ? C.ink : C.inkMid,
                  borderBottom: `3px solid ${on ? (t.color || "#B8860B") : "transparent"}`, marginBottom: -1 }}>
                  {t.color && <span style={{ width: 7, height: 7, borderRadius: 4, background: t.color, opacity: on ? 1 : .6 }} />}
                  {t.label}
                  {b && <span style={{ minWidth: 8, height: b.n === "" ? 8 : 16, borderRadius: 8, background: b.color, color: "#fff", fontSize: 10, fontWeight: 800, padding: b.n === "" ? 0 : "0 5px", lineHeight: "16px" }}>{b.n}</span>}
                </button>
              );
            })}
          </div>
        </div>

        {/* body */}
        <div ref={bodyRef} style={{ padding: phone ? "14px 12px" : "18px 22px", display: "flex", flexDirection: "column", gap: phone ? 12 : 16,
          ...(phone ? { flexShrink: 0 } : { overflowY: "auto", flex: 1 }) }}>

          {tab === "overview" && <>
            {/* ── Where it's listed ─────────────────────────────────────── */}
            <div style={{ display: "grid", gridTemplateColumns: phone ? "1fr 1fr" : "repeat(4, 1fr)", gap: 10 }}>
              {CHANNELS.map(c => {
                const pl = plan(c.key);
                const { bad } = readyScore(readiness({ ...form, tags }, c.key, tags));
                const price = c.key === "store" ? (+form.price_store > 0 ? `$${form.price_store}` : +form.price_etsy > 0 ? "from Etsy" : "") : +form[c.priceField] > 0 ? `${c.cur}${(+form[c.priceField]).toLocaleString(c.cur === "₹" ? "en-IN" : "en-US")}` : "";
                return (
                  <button key={c.key} type="button" onClick={() => goTab(c.key)} style={{ textAlign: "left", background: C.surface, border: `1.5px solid ${pl.linked || pl.action ? c.color + "60" : C.border}`, borderRadius: 10, padding: "10px 12px", cursor: "pointer", display: "flex", flexDirection: "column", gap: 6 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <span style={{ width: 8, height: 8, borderRadius: 4, background: c.color }} />
                      <span style={{ fontSize: 13, fontWeight: 800, color: C.ink, flex: 1 }}>{c.label}</span>
                      <span style={{ fontSize: 12, color: C.inkFaint }}>›</span>
                    </div>
                    {statusChip(c.key)}
                    <div style={{ fontSize: 12, color: C.inkMid }}>{price || "No price"}{(pl.linked || pl.action) && bad ? <span style={{ color: C.red }}> · {bad} to fix</span> : ""}</div>
                  </button>
                );
              })}
            </div>

            <button type="button" onClick={() => setSteps("where")} style={{ display: "flex", alignItems: "center", gap: 14, textAlign: "left", background: "#141210", color: "#fff", border: "none", borderRadius: 12, padding: "16px 18px", cursor: "pointer", flexShrink: 0 }}>
              <span style={{ flex: 1 }}>
                <span style={{ display: "block", fontSize: 10.5, letterSpacing: ".22em", textTransform: "uppercase", opacity: .7 }}>List this piece</span>
                <span style={{ display: "block", fontFamily: "'Cormorant Garamond',Georgia,serif", fontSize: 22, lineHeight: 1.15, marginTop: 4 }}>
                  Where it goes → prices → list
                </span>
              </span>
              <span style={{ fontSize: 12, letterSpacing: ".14em", textTransform: "uppercase", whiteSpace: "nowrap" }}>Start →</span>
            </button>

            {/* ── Title + Description ───────────────────────────────────────── */}
            <Section title="Listing Details" action={<span style={{ fontSize: 11, color: C.inkFaint }}>Used everywhere unless a platform tab sets its own</span>}>
              <div style={{ marginBottom: 12 }}>
                <Label required>Title</Label>
                <input value={form.title} onChange={e => set("title", e.target.value)}
                  placeholder="e.g. Alien Amethyst with Hematite — Elestial Specimen from Hyderabad" style={FI()} />
                {errors.title && <div style={{ fontSize: 11, color: C.red, marginTop: 3 }}>{errors.title}</div>}
              </div>
              <div>
                <Label>Description</Label>
                <textarea value={form.description} onChange={e => set("description", e.target.value)}
                  rows={5} placeholder="Describe the piece — origin, colour, energy, size… AI will polish this per platform."
                  style={{ ...FI(), resize: "vertical" }} />
              </div>
            </Section>

            {/* ── Photos & video ───────────────────────────────────────────── */}
            <Section title="Photos & Video" action={
              <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span style={{ fontSize: 11, color: C.inkFaint }}>
                  {form.images.length} photo{form.images.length !== 1 ? "s" : ""}{form.video ? " · 1 video" : ""}
                </span>
                {listingMedia(form).length > 0 && (
                  <button type="button" onClick={async () => {
                    const items = listingMedia(form);
                    setDlProg(`0/${items.length}`);
                    const { failed } = await downloadMedia(items, (n, t) => setDlProg(`${n}/${t}`));
                    setDlProg("");
                    if (failed) alert(`${failed} file${failed !== 1 ? "s" : ""} opened in a tab instead — save from there.`);
                  }} disabled={!!dlProg}
                    title="Save every photo, the video, and any takes it was cut from"
                    style={{ background: "transparent", color: C.ink, border: `1px solid ${C.border}`, borderRadius: 7,
                      padding: "4px 9px", fontSize: 11, fontWeight: 800, cursor: dlProg ? "wait" : "pointer" }}>
                    {dlProg ? `Downloading ${dlProg}…` : "⤓ Download media"}
                  </button>
                )}
              </span>
            }>
              <ImagePicker
                material={form.material} shape={form.shape}
                selectedUrls={form.images || []} onChange={urls => set("images", urls)}
                video={form.video || ""} onVideoChange={url => set("video", url)}
                videoEdit={form.videoEdit || null} onVideoEditChange={r => set("videoEdit", r)}
                originals={form.original_images || {}} onOriginalsChange={m => set("original_images", m)}
                who={who}
              />
            </Section>

            {/* ── Stone & stock ─────────────────────────────────────────────── */}
            <Section title="Stone & Stock">
              <div style={{ display: "grid", gridTemplateColumns: phone ? "1fr" : "1fr 1fr", gap: 12, marginBottom: 12 }}>
                <div>
                  <Label>Material / Stone</Label>
                  <input value={form.material} onChange={e => set("material", e.target.value)}
                    list="lm-mat-list2" placeholder="Amethyst, Clear Quartz…" style={FI()} />
                  <datalist id="lm-mat-list2">{MATERIALS.map(m => <option key={m} value={m} />)}</datalist>
                </div>
                <div>
                  <Label>SKU</Label>
                  <input value={form.sku} onChange={e => set("sku", e.target.value)} placeholder={form.listing_order_id || "CQ-SPH-001"} style={FI()} />
                </div>
              </div>
              <div style={{ display: "flex", gap: 10, marginBottom: form.type === "repeatable" ? 12 : 0 }}>
                {[
                  { v: "unique",     icon: "🔹", label: "One of a kind", sub: "Comes off every platform when it sells" },
                  { v: "repeatable", icon: "🔁", label: "Repeatable",    sub: "Several units, quantity tracked" },
                ].map(opt => (
                  <button key={opt.v} type="button" onClick={() => set("type", opt.v)} style={{
                    flex: 1, padding: "10px 12px", borderRadius: 8, textAlign: "left", cursor: "pointer",
                    border: `2px solid ${form.type === opt.v ? C.gold : C.border}`,
                    background: form.type === opt.v ? C.amberBg : C.surface,
                  }}>
                    <div style={{ fontSize: 13, fontWeight: 700, color: form.type === opt.v ? C.ink : C.inkMid }}>{opt.icon} {opt.label}</div>
                    <div style={{ fontSize: 10.5, color: C.inkFaint, marginTop: 3, lineHeight: 1.4 }}>{opt.sub}</div>
                  </button>
                ))}
              </div>
              {form.type === "repeatable" && (
                <div style={{ maxWidth: 180 }}>
                  <Label>Quantity</Label>
                  <input type="number" min={0} title="0 = out of stock: saving takes it off sale everywhere" value={form.qty} onChange={e => set("qty", e.target.value)} style={FI()} />
                </div>
              )}
            </Section>

            {/* ── Physical details ─────────────────────────────────────────── */}
            <Section title="Size & Origin" action={<span style={{ fontSize: 11, color: C.inkFaint }}>Etsy and the sites read these</span>}>
              <div style={{ display: "grid", gridTemplateColumns: phone ? "1fr 1fr" : "repeat(3, 1fr)", gap: 12 }}>
                <div><Label>Origin</Label><input value={form.origin} onChange={e => set("origin", e.target.value)} placeholder="Brazil, India…" style={FI()} /></div>
                <div><Label>Size</Label><input value={form.size} onChange={e => set("size", e.target.value)} placeholder="4 inch, 45mm…" style={FI()} /></div>
                <div><Label>Weight</Label><input value={form.weight} onChange={e => set("weight", e.target.value)} placeholder="500g, 1.2kg…" style={FI()} /></div>
              </div>
              <div style={{ marginTop: 12 }}>
                <Label>Dimensions <span style={{ fontWeight: 400, color: C.inkFaint }}>(left blank, Etsy guesses)</span></Label>
                <div style={{ display: "grid", gridTemplateColumns: phone ? "1fr 1fr" : "1fr 1fr 1fr 1fr", gap: 8 }}>
                  <input value={form.width  || ""} onChange={e => set("width",  e.target.value)} placeholder="Width"  inputMode="decimal" style={FI()} />
                  <input value={form.height || ""} onChange={e => set("height", e.target.value)} placeholder="Height" inputMode="decimal" style={FI()} />
                  <input value={form.depth  || ""} onChange={e => set("depth",  e.target.value)} placeholder="Depth"  inputMode="decimal" style={FI()} />
                  <select value={form.dim_unit || "mm"} onChange={e => set("dim_unit", e.target.value)} style={FI()}>
                    {["mm", "cm", "m", "in", "ft"].map(u => <option key={u} value={u}>{u}</option>)}
                  </select>
                </div>
              </div>
              <div style={{ marginTop: 12, maxWidth: phone ? "none" : 300 }}>
                <Label>Listing ID</Label>
                <input value={form.listing_order_id || ""} onChange={e => set("listing_order_id", e.target.value)} placeholder="NG-LST-2026-ABC123" style={FI()} />
              </div>
            </Section>

            {/* ── Variations ────────────────────────────────────────────────── */}
            <Section title="Variations"
              action={
                <button type="button" onClick={addVariation}
                  style={{ fontSize: 11, color: C.blue, background: C.blueBg, border: `1px solid ${C.blue}`,
                    borderRadius: 5, padding: "3px 10px", cursor: "pointer" }}>
                  + Add Variation
                </button>
              }>
              {form.variations.length === 0 ? (
                <div style={{ fontSize: 12, color: C.inkFaint, padding: "4px 0" }}>
                  No variations. Use them for different sizes or weights; each option can have its own price and quantity.
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                  {form.variations.map((v, i) => (
                    <div key={v.id} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 10, padding: "14px 16px" }}>
                      <div style={{ display: "flex", gap: 10, alignItems: "center", marginBottom: 12 }}>
                        <input value={v.name} onChange={e => updVar(i, { name: e.target.value })}
                          placeholder="Variation name (e.g. Size, Filling, Weight)"
                          style={{ ...FI(), flex: 1, fontWeight: 600 }} />
                        <label style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer",
                          fontSize: 11, color: v.perVariantPricing ? C.blue : C.inkFaint, flexShrink: 0, userSelect: "none" }}>
                          <div onClick={() => updVar(i, { perVariantPricing: !v.perVariantPricing })}
                            style={{ width: 32, height: 18, borderRadius: 9, background: v.perVariantPricing ? C.blue : C.border,
                              position: "relative", cursor: "pointer", transition: "background .2s" }}>
                            <div style={{ position: "absolute", top: 2, left: v.perVariantPricing ? 14 : 2,
                              width: 14, height: 14, borderRadius: "50%", background: "#fff", transition: "left .2s" }} />
                          </div>
                          Per-variant price & qty
                        </label>
                        <button type="button" onClick={() => removeVariation(i)}
                          style={{ background: "none", border: "none", cursor: "pointer", color: C.red, fontSize: 20, lineHeight: 1, padding: 0 }}>×</button>
                      </div>
                      {v.perVariantPricing ? (
                        <div>
                          <div style={{ display: "grid", gridTemplateColumns: "1fr 82px 82px 62px 24px", gap: 6, marginBottom: 4, padding: "0 2px" }}>
                            {["Option", "₹ Etsy", "$ Earth Ed.", "Qty", ""].map(h => (
                              <div key={h} style={{ fontSize: 9, fontWeight: 700, color: C.inkFaint, textTransform: "uppercase", letterSpacing: .5 }}>{h}</div>
                            ))}
                          </div>
                          {v.options.map((opt, j) => (
                            <div key={opt.id} style={{ display: "grid", gridTemplateColumns: "1fr 82px 82px 62px 24px", gap: 6, marginBottom: 6, alignItems: "center" }}>
                              <div style={{ display: "flex", gap: 6, alignItems: "center", minWidth: 0 }}>{optPhoto(i, j, opt)}<input value={opt.label} onChange={e => updOpt(i, j, { label: e.target.value })}
                                placeholder="e.g. Small 4 inch" style={{ ...FI(), fontSize: 12, flex: 1, minWidth: 0 }} /></div>
                              <input type="number" value={opt.price_etsy} onChange={e => updOpt(i, j, { price_etsy: e.target.value })}
                                placeholder="0.00" min="0" style={{ ...FI(), fontSize: 12 }} />
                              <input type="number" value={opt.price_shopify ?? ""} onChange={e => updOpt(i, j, { price_shopify: e.target.value })}
                                placeholder="0.00" min="0" style={{ ...FI(), fontSize: 12 }} />
                              <input type="number" value={opt.qty} onChange={e => updOpt(i, j, { qty: e.target.value })}
                                placeholder="0" min="0" style={{ ...FI(), fontSize: 12 }} />
                              <button type="button" onClick={() => removeOpt(i, j)} disabled={v.options.length <= 1}
                                style={{ background: "none", border: "none", cursor: "pointer", color: C.red, fontSize: 16, lineHeight: 1, padding: 0, opacity: v.options.length <= 1 ? .3 : 1 }}>×</button>
                            </div>
                          ))}
                          <button type="button" onClick={() => addOpt(i)}
                            style={{ fontSize: 11, color: C.blue, background: "none", border: `1px dashed ${C.blue}`,
                              borderRadius: 5, padding: "4px 12px", cursor: "pointer", marginTop: 2 }}>+ Add option</button>
                        </div>
                      ) : (
                        <div>
                          <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 8 }}>
                            {v.options.map((opt, j) => (
                              <div key={opt.id} style={{ display: "flex", alignItems: "center", gap: 4,
                                background: C.surface, border: `1px solid ${C.border}`, borderRadius: 20, padding: "4px 10px" }}>
                                {optPhoto(i, j, opt)}
                                <input value={opt.label} onChange={e => updOpt(i, j, { label: e.target.value })}
                                  placeholder="Option…"
                                  style={{ border: "none", background: "none", outline: "none", fontSize: 12, color: C.ink, width: Math.max(60, (opt.label.length || 6) * 8) }} />
                                <button type="button" onClick={() => removeOpt(i, j)} disabled={v.options.length <= 1}
                                  style={{ background: "none", border: "none", cursor: "pointer", color: C.inkFaint, fontSize: 13, lineHeight: 1, padding: 0, opacity: v.options.length <= 1 ? .3 : 1 }}>×</button>
                              </div>
                            ))}
                            <button type="button" onClick={() => addOpt(i)}
                              style={{ fontSize: 12, color: C.blue, background: "none", border: `1px dashed ${C.blue}`,
                                borderRadius: 20, padding: "4px 12px", cursor: "pointer" }}>+ option</button>
                          </div>
                          <div style={{ fontSize: 10, color: C.inkFaint }}>Toggle "Per-variant price & qty" to set individual prices per option. Tap 📷 on an option to link one of the photos to it.</div>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </Section>
          </>}

          {/* ── Etsy ─────────────────────────────────────────────────────────── */}
          {isEtsyKey(tab) && etsyBody(false, tab)}

          {/* ── eBay ─────────────────────────────────────────────────────────── */}
          {tab === "ebay" && ebayBody()}

          {/* ── Wholesale (trade site) ───────────────────────────────────────── */}
          {tab === "trade" && (() => { const c = channel("trade"); const t = tradeRowOf(tradeFactsMap, form); const ref = tradeRefOnly(form); return ref ? <>
            {channelHeader(c)}
            <Section title="How it's sold" accent="#1F8F4E">
              <div style={{ display: "grid", gridTemplateColumns: phone ? "1fr 1fr" : "1fr 1fr 1fr", gap: 12 }}>
                <div><Label>Priced per</Label><div style={factBox}>{t?.unit === "piece" ? "Piece" : t?.unit === "lot" ? "Lot" : t?.unit === "ct" ? "Carat" : t ? "Kilo" : "—"}</div></div>
                <div><Label>Price</Label><div style={factBox}>{t?.price ? `$${t.price}` : "On request"}</div></div>
                <div><Label>Pieces per kilo</Label><div style={factBox}>{pcsRange(t) || "—"}</div></div>
              </div>
            </Section>
          </> : <>
            {channelHeader(c)}
            {checklist(c)}
            {priceCard({ ...P("trade"), priceLabel: "Wholesale price", hint: t?.unit === "piece" ? "US dollars, per piece" : t?.unit === "lot" ? "US dollars, per lot" : t?.unit === "ct" ? "US dollars, per carat" : "US dollars, per kilo unless sold per piece" })}
            <Section title="How it's sold" accent="#1F8F4E">
              <div style={{ display: "grid", gridTemplateColumns: phone ? "1fr 1fr" : "1fr 1fr 1fr", gap: 12 }}>
                <div><Label>Priced per</Label><div style={factBox}>{t?.unit === "piece" ? "Piece" : t?.unit === "lot" ? "Lot" : t?.unit === "ct" ? "Carat" : t ? "Kilo" : "Asked when first posted"}</div></div>
                <div><Label>Pieces per kilo</Label><div style={factBox}>{pcsRange(t) || (defaultPieces(form) ? `${defaultPieces(form).pieces}–${defaultPieces(form).pieces_max} (usual)` : "—")}</div></div>
                <div><Label>Origin</Label><input value={form.origin} onChange={e => set("origin", e.target.value)} placeholder={t?.origin || "Country"} style={FI()} /></div>
              </div>
              <div style={{ fontSize: 11, color: C.inkFaint, marginTop: 8 }}>Priced per and pieces per kilo are set on the trade site's editor, and asked the first time this goes up there.</div>
            </Section>
            {overrides(c, { rows: 5, extra: (
              <button type="button" onClick={aiFillShopify} disabled={aiFillingShopify}
                title="Fill a simple title and a Pieces / Location / Size block from the main title and description"
                style={{ background: aiFillingShopify ? C.card : "#1F8F4E", color: aiFillingShopify ? C.inkMid : "#fff", border: "none", borderRadius: 7, padding: "4px 10px", fontSize: 11, fontWeight: 800, cursor: aiFillingShopify ? "wait" : "pointer" }}>
                {aiFillingShopify ? "Filling…" : "✨ AI fill"}
              </button>
            ) })}
            {aiFillError && <div style={{ fontSize: 11, color: C.red, marginTop: -8 }}>{aiFillError}</div>}
          </>; })()}

          {/* ── Earth Editions (eartheditions.co) ───────────────────────────── */}
          {/* ── Every title and description side by side ───────────────────── */}
          {tab === "texts" && <>
            <div style={{ fontSize: 12.5, color: C.inkMid }}>The main title and description, and what each platform gets. A platform left blank uses the main one; type in its box to give it its own.</div>
            <div style={{ display: "grid", gridTemplateColumns: phone ? "1fr" : "1fr 1fr", gap: 12, alignItems: "start" }}>
              <Section title="Main (used wherever a platform has none of its own)">
                <Label>Title</Label>
                <input value={form.title || ""} onChange={e => set("title", e.target.value)} style={FI()} />
                <Label style={{ marginTop: 12 }}>Description</Label>
                <textarea value={form.description || ""} onChange={e => set("description", e.target.value)} rows={9} style={{ ...FI(), resize: "vertical" }} />
              </Section>
              {CHANNELS.map(c => <div key={c.key}>{overrides(c, { rows: 9 })}</div>)}
            </div>
          </>}

          {tab === "store" && storeBody()}

          {/* ── More: the Shopify stores and deals ──────────────────────────── */}
          {tab === "more" && <>
            <div style={{ fontSize: 12.5, color: C.inkMid }}>The two Shopify stores. They share one title and description.</div>
            {OTHER_CHANNELS.map(c => {
              const pl = plan(c.key); const hasPrice = +form[c.priceField] > 0;
              return (
                <div key={c.key} style={{ background: C.surface, border: `1.5px solid ${c.color}40`, borderRadius: 12, padding: "12px 16px", display: "flex", flexDirection: "column", gap: 10 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                    <span style={{ width: 10, height: 10, borderRadius: 5, background: c.color }} />
                    <span style={{ fontSize: 14, fontWeight: 800 }}>{c.label}</span>
                    {statusChip(c.key)}
                    <div style={{ flex: 1 }} />
                    {pl.linked && pl.live && <a href={pl.live} target="_blank" rel="noreferrer" style={linkBtn(c.color, true)}>View ↗</a>}
                    {pl.linked && pl.admin && <a href={pl.admin} target="_blank" rel="noreferrer" style={linkBtn(c.color)}>Admin ↗</a>}
                  </div>
                  {priceCard(P(c.key))}
                  {!pl.linked && (
                    <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5, cursor: hasPrice ? "pointer" : "not-allowed", opacity: hasPrice ? 1 : .6 }}>
                      <input type="checkbox" checked={!!publishTo[c.key]} disabled={!hasPrice} onChange={e => setPublishTo(pt => ({ ...pt, [c.key]: e.target.checked }))} style={{ accentColor: c.color }} />
                      Add to {c.label} when I save{hasPrice ? "" : " (set a price first)"}
                    </label>
                  )}
                </div>
              );
            })}
            <Section title="Shopify title & description">
              <Label>Title</Label>
              <input value={form.shopify_title || ""} onChange={e => set("shopify_title", e.target.value)} placeholder={form.title || "Same as main title"} style={FI()} />
              <Label style={{ marginTop: 10 }}>Description</Label>
              <textarea value={form.shopify_description || ""} onChange={e => set("shopify_description", e.target.value)} rows={4} placeholder="Same as main description" style={{ ...FI(), resize: "vertical" }} />
              <div style={{ fontSize: 11, color: C.inkFaint, marginTop: 6 }}>Wholesale and Earth Editions still fall back to these when their own boxes are empty.</div>
            </Section>
            {/* ⭐ Deal: when this listing publishes to a Shopify store, also drop it into
                the store's Deals collection with a remind-to-delete timer. */}
            <Section title="Deals">
              <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                <label style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer", background: dealOpt.enabled ? "#C8902015" : C.card, border: `1.5px solid ${dealOpt.enabled ? "#C89020" : C.border}`, borderRadius: 8, padding: "4px 10px", userSelect: "none" }}>
                  <input type="checkbox" checked={dealOpt.enabled} onChange={e => setDealOpt(d => ({ ...d, enabled: e.target.checked }))} style={{ accentColor: "#C89020", width: 12, height: 12 }} />
                  <span style={{ fontSize: 11, fontWeight: 700, color: dealOpt.enabled ? "#9A6200" : C.inkMid }}>⭐ Add to the Shopify Deals collection</span>
                </label>
                {dealOpt.enabled && <>
                  <span style={{ fontSize: 10, color: C.inkFaint }}>remove after</span>
                  {[["3d", 3], ["1wk", 7], ["2wk", 14], ["1mo", 30]].map(([label, n]) => (
                    <button key={n} type="button" onClick={() => setDealOpt(d => ({ ...d, days: n, customDate: "" }))} style={{ background: !dealOpt.customDate && dealOpt.days === n ? "#C89020" : C.card, color: !dealOpt.customDate && dealOpt.days === n ? "#fff" : C.ink, border: `1px solid ${!dealOpt.customDate && dealOpt.days === n ? "#C89020" : C.border}`, borderRadius: 7, padding: "4px 10px", fontSize: 11, fontWeight: 800, cursor: "pointer" }}>{label}</button>
                  ))}
                  <input type="date" value={dealOpt.customDate} min={new Date(Date.now() + 86400000).toISOString().slice(0, 10)} onChange={e => setDealOpt(d => ({ ...d, customDate: e.target.value }))} style={{ ...FI(), width: 150, fontSize: 11, padding: "4px 8px" }} />
                </>}
              </div>
            </Section>
          </>}

        </div>{/* end body */}

        {/* footer: what saving will do, then Save / Cancel */}
        <div style={{ borderTop: `1px solid ${C.border}`, background: C.surface, flexShrink: 0, borderRadius: phone ? 0 : "0 0 14px 14px",
          padding: phone ? "10px 14px calc(10px + env(safe-area-inset-bottom))" : "10px 22px 14px",
          ...(phone ? { position: "sticky", bottom: 0, zIndex: 3, marginTop: "auto", boxShadow: "0 -4px 14px rgba(26,19,8,.06)" } : {}) }}>
          <div style={{ fontSize: 11.5, color: C.inkMid, marginBottom: 8, display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
            {updates.length || adds.length ? <>
              <span style={{ fontWeight: 700 }}>On save:</span>
              {updates.length > 0 && <span>updates {updates.map(c => c.label).join(", ")}</span>}
              {updates.length > 0 && adds.length > 0 && <span>·</span>}
              {adds.length > 0 && <span style={{ color: C.blue }}>adds to {adds.map(c => c.label).join(", ")} as a draft</span>}
            </> : <span>Saves in the ERP only. To list it, use <b>List this piece</b>.</span>}
          </div>
          <div style={{ display: "flex", gap: 10 }}>
            <button type="button" onClick={handleSave}
              style={{ flex: 1, background: C.ink, color: "#FAF0DC", border: "none",
                borderRadius: 8, padding: "12px 0", fontSize: 14, fontWeight: 700, cursor: "pointer" }}>
              {editing ? "Save Changes" : adds.length ? "Save & Add as Draft →" : "Save Listing"}
            </button>
            <button type="button" onClick={onClose}
              style={{ padding: "12px 20px", background: C.surface, border: `1.5px solid ${C.border}`,
                borderRadius: 8, fontSize: 13, cursor: "pointer", color: C.ink }}>
              Cancel
            </button>
          </div>
        </div>

      </div>
      {steps && (
        <ListSteps research={admin} form={{ ...siteForm, tags, _stockCost: stockCost, _lotCost: lotCost, _costPerKg: costPerKg, _tradeUnit: tradeRowOf(tradeFactsMap, form)?.unit || "", _loc: loc }} orders={orders} stock={stock} weightKg={pieceKg} comparables={comparables} rate={liveUsdRate} start={steps} pickFirst={startPick} renderWhere={pieceCard} renderPlatform={platformStep} renderLink={renderLink} onUnlink={unlink}
          onUnhide={async pkey => {
            if (pkey !== "store") return;
            await showStoreProduct(form.platforms?.store?.product_id);
            setStoreLive(r => r ? { ...r, status: "active" } : r);
            setForm(f => ({ ...f, platforms: { ...f.platforms, store: { ...f.platforms?.store, status: "active" } } }));
          }}
          onAI={generateAI} aiBusy={generating} onPublishOne={onPublishOne ? publishOneFromSteps : null}
          onRemove={onUnpublish ? async pkey => {
            await onUnpublish(form, pkey);
            // Our two sites hide it (a draft); the marketplaces end it.
            setForm(f => ({ ...f, platforms: { ...f.platforms, [pkey]: pkey === "store" || pkey === "trade" ? { ...f.platforms?.[pkey], status: "draft" } : { status: "deleted" } } }));
          } : null}
          quick={quick} onNext={onWantNext} merge={merge} openWork={startWork}
          onClose={() => { setSteps(null); if (quick) onClose(); }}
          onDone={() => { setSteps(null); onClose(); }}
          onApply={(patch, to, opts) => { setForm(f => ({ ...f, ...patch })); setPublishTo(p => ({ ...p, ...to })); if (!quick) setSteps(null); handleSave(patch, { ...publishTo, ...to }, opts); }} />
      )}
    </div>
  );
}
const linkBtn = (color, solid = false) => ({ fontSize: 12, fontWeight: 700, textDecoration: "none", borderRadius: 7, padding: "5px 10px", whiteSpace: "nowrap",
  background: solid ? color : "transparent", color: solid ? "#fff" : color, border: `1px solid ${color}` });
const factBox = { ...FI(), background: "transparent", color: "inherit", minHeight: 36 };

/* ══════════════════════════════════════════════════════════════════════════
   LISTING CARD
══════════════════════════════════════════════════════════════════════════ */
/* ── trade site details: sold per, pieces per kilo, origin ─────────────────
   They live on the trade product (trade_products), where the site's editors
   change them too; Listing Manager reads them from there so what's entered
   on the site shows here. One shared copy for every card. */
const tradeFacts = { map: null, subs: new Set(), busy: null, at: 0 };
function refreshTradeFacts() {
  if (tradeFacts.busy) return tradeFacts.busy;
  tradeFacts.busy = loadTradeFacts()
    .then(m => { tradeFacts.map = m; tradeFacts.at = Date.now(); tradeFacts.subs.forEach(f => f(m)); return m; })
    .catch(() => tradeFacts.map || {})
    .finally(() => { tradeFacts.busy = null; });
  return tradeFacts.busy;
}
// null until the first read lands, for callers that fall back to the listing's own note meanwhile.
function useTradeFactsMap() {
  const [m, setM] = useState(tradeFacts.map);
  useEffect(() => {
    tradeFacts.subs.add(setM);
    if (!tradeFacts.map) refreshTradeFacts();
    return () => { tradeFacts.subs.delete(setM); };
  }, []);
  return m;
}
function useTradeFacts() { return useTradeFactsMap() || {}; }
/* The store's live $ and ₹ per listing, one shared copy like the trade facts:
   with no store price typed, the site charges the Etsy price less its discount. */
const storeFacts = { map: null, subs: new Set(), busy: null };
function refreshStoreFacts() {
  if (storeFacts.busy) return storeFacts.busy;
  storeFacts.busy = loadStoreFacts()
    .then(m => { storeFacts.map = m; storeFacts.subs.forEach(f => f(m)); return m; })
    .catch(() => storeFacts.map || {})
    .finally(() => { storeFacts.busy = null; });
  return storeFacts.busy;
}
function useStoreFacts() {
  const [m, setM] = useState(storeFacts.map);
  useEffect(() => {
    storeFacts.subs.add(setM);
    if (!storeFacts.map) refreshStoreFacts();
    return () => { storeFacts.subs.delete(setM); };
  }, []);
  return m || {};
}
const pcsRange = t => t?.pieces ? (t.pieces_max ? `${t.pieces}–${t.pieces_max}` : `${t.pieces}`) : "";
const tradeFactsLine = t => !t ? "" : [
  t.unit === "piece" ? "sold per piece" : t.unit === "ct" ? "sold per carat" : `per ${t.unit === "lot" ? "lot" : "kg"}${pcsRange(t) ? ` ≈ ${pcsRange(t)} pcs` : ""}`,
  t.origin && `from ${t.origin}`,
].filter(Boolean).join(" · ");

// "Hunan Province, China" → "China"; the AI-filled "___" placeholder → "".
const countryOf = loc => String(loc || "").replace(/_{2,}/g, "").trim().split(",").pop().trim();
/* What the listing already knows: the AI-filled Shopify block ("Pieces : per
   kg 80-100", "Location : …") and the Origin field. */
function tradeGuess(l) {
  const d = String(l.trade_description || l.shopify_description || "");
  const pcs = d.match(/Pieces\s*:\s*(?:per\s*kg\s*)?(\d+)\s*(?:[-–]\s*(\d+))?/i) || [];
  return { pieces: pcs[1] || "", pieces_max: pcs[2] && pcs[2] !== pcs[1] ? pcs[2] : "", origin: countryOf((d.match(/Location\s*:\s*(.+)/i) || [])[1]) || countryOf(l.origin) };
}
async function detectOrigin(l) {
  const txt = await classify(`A natural stone or crystal is being listed for sale. Which country does it most likely come from?
Use an origin stated in the text if there is one; otherwise the main commercial source of this stone as it's sold by Indian wholesalers.

Title: ${l.title || ""}
Material: ${l.material || ""}
Noted origin: ${l.origin || ""}
Description: ${String(l.trade_description || l.shopify_description || l.description || "").slice(0, 1500)}

Reply with ONLY JSON: {"country":"<country name in English>","confidence":"high|medium|low"}`, 80);
  const j = JSON.parse(String(txt).replace(/```json|```/g, "").trim());
  return { country: String(j.country || "").trim(), confidence: j.confidence || "" };
}

/* Asked once, when a listing first goes onto the trade site from here: how
   it's priced, how many pieces a kilo (or lot) holds, and where it's from.
   Origin comes pre-filled by AI; anything typed wins. */
function TradeAskModal({ listing, initial, onDone }) {
  const [f, setF] = useState(() => ({ unit: "kg", pieces: "", pieces_max: "", origin: "", ...initial }));
  const [ai, setAi] = useState({ busy: false, note: "" });
  const touched = useRef(false);
  const set = (k, v) => { if (k === "origin") touched.current = true; setF(x => ({ ...x, [k]: v })); };
  const detect = useCallback(async () => {
    setAi({ busy: true, note: "" });
    try {
      const r = await detectOrigin(listing);
      if (r.country && !touched.current) setF(x => ({ ...x, origin: r.country }));
      setAi({ busy: false, note: r.country ? `AI suggests ${r.country}${r.confidence ? ` (${r.confidence} confidence)` : ""}` : "AI couldn't tell — type it in" });
    } catch (e) { setAi({ busy: false, note: `AI unavailable (${e.message}) — type it in` }); }
  }, [listing]);
  useEffect(() => { if (!initial.origin) detect(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const per = f.unit === "lot" ? "lot" : "kilo";
  const n = v => { const k = parseInt(v, 10); return k >= 1 ? k : null; };
  const lo = n(f.pieces), hi = n(f.pieces_max);
  const price = +listing.price_trade || 0;
  const noPcs = f.unit === "piece" || f.unit === "ct";
  const each = !noPcs && price && (lo || hi) ? `≈ $${(price / Math.max(lo || 0, hi || 0)).toFixed(2)}${lo && hi && lo !== hi ? `–$${(price / Math.min(lo, hi)).toFixed(2)}` : ""} per piece` : "";
  const submit = () => onDone({
    unit: f.unit, origin: f.origin.trim(),
    pieces: noPcs ? null : (lo && hi ? Math.min(lo, hi) : lo || hi),
    pieces_max: noPcs || !(lo && hi) || lo === hi ? null : Math.max(lo, hi),
  });
  const chip = on => ({ padding: "7px 14px", borderRadius: 20, fontSize: 13, cursor: "pointer", fontWeight: 600,
    border: `1px solid ${on ? C.gold : C.border}`, background: on ? C.amberBg : "#fff", color: on ? C.ink : C.inkMid });
  const lab = { fontSize: 12, fontWeight: 700, color: C.inkMid, display: "block", marginBottom: 6 };
  return (
    <div onMouseDown={e => e.target === e.currentTarget && onDone(null)}
      style={{ position: "fixed", inset: 0, zIndex: 3000, background: "rgba(20,15,8,.45)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
      <div style={{ background: "#fff", borderRadius: 14, width: "100%", maxWidth: 440, padding: 20, display: "flex", flexDirection: "column", gap: 16, boxShadow: "0 20px 60px rgba(0,0,0,.25)" }}>
        <div>
          <div style={{ fontSize: 17, fontWeight: 700, color: C.ink }}>Post to the trade site</div>
          <div style={{ fontSize: 13, color: C.inkMid, marginTop: 3 }}>{listing.title}</div>
        </div>
        <div>
          <span style={lab}>Priced per</span>
          <div style={{ display: "flex", gap: 8 }}>
            {[["kg", "Kilo"], ["piece", "Piece"], ["lot", "Lot"], ["ct", "Carat"]].map(([k, l]) => <button key={k} type="button" onClick={() => set("unit", k)} style={chip(f.unit === k)}>{l}</button>)}
          </div>
        </div>
        {!noPcs && (
          <div>
            <span style={lab}>Pieces per {per}</span>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <input inputMode="numeric" placeholder="from" value={f.pieces} onChange={e => set("pieces", e.target.value.replace(/\D/g, ""))} style={FI({ width: 90 })} />
              <span style={{ color: C.inkFaint }}>to</span>
              <input inputMode="numeric" placeholder="to" value={f.pieces_max} onChange={e => set("pieces_max", e.target.value.replace(/\D/g, ""))} style={FI({ width: 90 })} />
            </div>
            <div style={{ fontSize: 12, color: C.inkFaint, marginTop: 6 }}>{each || "Buyers see a price per piece when this is filled in."}</div>
          </div>
        )}
        <div>
          <span style={lab}>Country of origin</span>
          <div style={{ display: "flex", gap: 8 }}>
            <input value={f.origin} onChange={e => set("origin", e.target.value)} placeholder={ai.busy ? "Detecting…" : "e.g. India"} style={FI({ flex: 1 })} />
            <button type="button" onClick={() => { touched.current = false; detect(); }} disabled={ai.busy}
              style={{ ...chip(false), borderRadius: 8, whiteSpace: "nowrap", opacity: ai.busy ? .6 : 1 }}>{ai.busy ? "…" : "✨ Detect"}</button>
          </div>
          {ai.note && <div style={{ fontSize: 12, color: C.inkFaint, marginTop: 6 }}>{ai.note}</div>}
        </div>
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
          <button type="button" onClick={() => onDone(null)} style={{ ...chip(false), borderRadius: 8 }}>Cancel</button>
          <button type="button" onClick={submit} disabled={ai.busy && !f.origin}
            style={{ padding: "8px 18px", borderRadius: 8, border: "none", background: C.ink, color: "#fff", fontWeight: 700, fontSize: 13, cursor: "pointer" }}>Post to trade site</button>
        </div>
      </div>
    </div>
  );
}

function ListingCard({ listing, stock, orders, onEdit, onDelete, onPublish, onSaveAsDraft, onUnpublish, onMarkSold, onOutOfStock, onRefreshShopifyVideo, startExpanded = false }) {
  const [expanded,   setExpanded]   = useState(startExpanded);
  const [dl,         setDl]         = useState("");   // media download progress, "3/11"
  const [publishing, setPublishing] = useState({});
  const [toast,      setToast]      = useState("");

  const showToast = m => { setToast(m); setTimeout(() => setToast(""), 3000); };

  const linkedStock     = stock.find(s => s.id === listing.linked_stock_id);
  const img             = listing.images?.[0];
  const salesCount      = (orders || []).filter(o => o.listing_id === listing.id).length;
  const trade           = tradeRowOf(useTradeFacts(), listing);
  const liveOn          = PLATFORMS.filter(p => listing.platforms?.[p.key]?.status === "active");
  const storeRows = useStoreFacts();
  const shopifyVideoPlatformKey = ["shopify_aty", "shopify_earth"]
    .find(k => listing.platforms?.[k]?.product_id || listing.platforms?.[k]?.videoUrl || listing.platforms?.[k]?.videoStatus || listing.platforms?.[k]?.videoQueued);
  const shopifyVideoState = shopifyVideoPlatformKey ? listing.platforms?.[shopifyVideoPlatformKey] : null;
  // Storage location: explicit field first, fall back to linked stock's location
  const storageLocation = listing.officeLocation || linkedStock?.location || "";

  const handlePublish = async pkey => {
    // Going live on Etsy costs a $0.20 listing fee — ask first (not for one already live):
    // into the queue or live now, or for a renewal, just whether to.
    let pick = null;
    if (isEtsyKey(pkey) && listing.platforms?.[pkey]?.status !== "active" && !(pick = await chooseEtsyPublish(listing, pkey))) return;
    setPublishing(p => ({ ...p, [pkey]: "publishing" }));
    try {
      const r = await onPublish(listing, pkey, { goLiveNow: pick === "now" });
      showToast(r?.queued ? `✓ Uploaded to Etsy as a draft — live ${r.goes_live ? whenLabel(r.goes_live) : "from the queue"}` : `✓ Published to ${PLATFORMS.find(p => p.key === pkey)?.label}`);
    } catch (e) { showToast(`⚠ ${e.message}`); }
    finally { setPublishing(p => ({ ...p, [pkey]: false })); }
  };

  const handleSaveAsDraft = async pkey => {
    setPublishing(p => ({ ...p, [pkey]: "drafting" }));
    try {
      await onSaveAsDraft(listing, pkey);
      showToast(`✓ Saved as draft on ${PLATFORMS.find(p => p.key === pkey)?.label}`);
    } catch (e) { showToast(`⚠ ${e.message}`); }
    finally { setPublishing(p => ({ ...p, [pkey]: false })); }
  };

  const handleUnpublish = async pkey => {
    if (!confirm(`Remove from ${PLATFORMS.find(p => p.key === pkey)?.label}?`)) return;
    setPublishing(p => ({ ...p, [pkey]: "removing" }));
    try {
      await onUnpublish(listing, pkey);
      showToast(`Removed from ${PLATFORMS.find(p => p.key === pkey)?.label}`);
    } catch (e) { showToast(`⚠ ${e.message}`); }
    finally { setPublishing(p => ({ ...p, [pkey]: false })); }
  };

  /* Push the photos out again, to everywhere the piece already is.

     Every sync is careful NOT to re-upload photos it believes are unchanged —
     without that a listing fills with copies and Etsy's 10-photo cap starts
     refusing the rest. But "unchanged" is judged from the URLs, and a photo
     edited in place keeps its URL, so a caption burnt into a cover shot is
     invisible to that check. This is the manual override for exactly that: the
     photos are known to differ, so send them.

     Only platforms the piece is actually on, and never a publish — a resync
     must not put a draft on sale or spend a listing fee. */
  const photoTargets = shownPlatforms(listing).filter(p => {
    const ps = listing.platforms?.[p.key] || {};
    return ps.status && ps.status !== "deleted" && (ps.listing_id || ps.product_id || ps.item_id);
  });

  const handleResyncPhotos = async () => {
    if (!photoTargets.length) return;
    const names = photoTargets.map(p => p.label).join(", ");
    if (!window.confirm(`Send these ${listing.images?.length || 0} photos${listing.video ? " and the video" : ""} again to ${names}?\n\nThe photos already there are replaced${listing.video ? ", and on Etsy the video too" : ""}. Prices and text are left alone.`)) return;
    setPublishing(p => ({ ...p, _photos: true }));
    const failed = [];
    for (const p of photoTargets) {
      try {
        await onPublish(listing, p.key, { syncOnly: true, allowCreate: false, forcePhotos: true });
      } catch (e) { failed.push(`${p.label}: ${e.message}`); }
    }
    setPublishing(p => ({ ...p, _photos: false }));
    showToast(failed.length
      ? `⚠ Photos resent, except — ${failed.join(" · ")}`
      : `✓ Photos resent to ${names}`);
  };

  const refreshVideo = async (pkey, notify = true) => {
    setPublishing(p => ({ ...p, [`${pkey}_video`]: true }));
    try {
      const result = await onRefreshShopifyVideo(listing, pkey);
      const st = String(result?.videoStatus || "").toUpperCase();
      if (notify) showToast(st === "READY" && result?.videoUrl ? "✓ Video live on Shopify" : `Video ${st ? st.toLowerCase() : "checked"}`);
      return result;
    } catch (e) { if (notify) showToast(`⚠ ${e.message}`); }
    finally { setPublishing(p => ({ ...p, [`${pkey}_video`]: false })); }
  };

  const handleRefreshVideo = pkey => refreshVideo(pkey, true);

  // Shopify transcodes asynchronously. Keep the ERP status current while a
  // listing is processing so the user does not have to keep pressing Refresh.
  useEffect(() => {
    if (!onRefreshShopifyVideo) return undefined;
    const pkey = ["shopify_aty", "shopify_earth"].find(k =>
      ["UPLOADED", "PROCESSING"].includes(String(listing.platforms?.[k]?.videoStatus || "").toUpperCase())
    );
    if (!pkey) return undefined;
    const timer = setInterval(() => refreshVideo(pkey, false), 8000);
    return () => clearInterval(timer);
  }, [listing.id, listing.platforms?.shopify_aty?.videoStatus, listing.platforms?.shopify_earth?.videoStatus]);

  const displayQty = linkedStock
    ? `${linkedStock.qty} ${linkedStock.unit || "pcs"}`
    : listing.type === "unique" ? "1 (unique)" : `${listing.qty || 1} pcs`;

  /* On a phone the buttons get their own row under the card: squeezed in
     beside the title they left it a word wide and sat on top of it. */
  const phone = mob();

  return (
    <div style={{ background: C.surface, border: `1.5px solid ${C.border}`, borderRadius: 12, overflow: "hidden" }}>
      <Toast msg={toast} />

      {/* main row */}
      <div style={{ display: "flex", gap: phone ? 12 : 14, padding: phone ? "12px" : "14px 16px", alignItems: "flex-start",
        flexWrap: phone ? "wrap" : "nowrap" }}>

        {/* cover photo */}
        <div style={{ width: phone ? 68 : 82, height: phone ? 68 : 82, borderRadius: 9, flexShrink: 0, overflow: "hidden",
          background: C.card, border: `1px solid ${C.border}`, cursor: "pointer" }}
          onClick={() => setExpanded(e => !e)}>
          {img
            ? <img src={img} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
            : <div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 28 }}>💎</div>
          }
        </div>

        {/* centre */}
        <div style={{ flex: 1, minWidth: 0, cursor: "pointer" }} onClick={() => setExpanded(e => !e)}>
          {/* title row */}
          <div style={{ display: "flex", gap: 7, alignItems: "center", flexWrap: "wrap", marginBottom: 3 }}>
            <span style={{ fontSize: 14, fontWeight: 700, color: C.ink }}>{listing.title}</span>
            <span style={{ fontSize: 10, borderRadius: 20, padding: "1px 8px", fontWeight: 700,
              textTransform: "uppercase", letterSpacing: .4,
              background: listing.type === "unique" ? C.blueBg : C.greenBg,
              color: listing.type === "unique" ? C.blue : C.green,
              border: `1px solid ${listing.type === "unique" ? C.blue : C.green}30` }}>
              {listing.type === "unique" ? "Unique" : "Repeatable"}
            </span>
            {listing.video && <span style={{ fontSize: 10, borderRadius: 20, padding: "1px 8px", fontWeight: 700,
              textTransform: "uppercase", letterSpacing: .4, background: C.amberBg, color: C.gold,
              border: `1px solid ${C.gold}40` }}>Video</span>}
            {listing.video && shopifyVideoState && <ShopifyVideoBadge platformState={{ ...shopifyVideoState, hasLocalVideo: true }} compact />}
            {salesCount > 0 && <span style={{ fontSize: 11, color: C.inkFaint }}>· {salesCount} sold</span>}
          </div>

          {/* meta */}
          <div style={{ fontSize: 12, color: C.inkMid, marginBottom: storageLocation ? 4 : 6 }}>
            {[listing.material, listing.shape, listing.origin].filter(Boolean).join(" · ")}
            {trade && <span title="From the trade site — edit in the Trade site tab or on the site" style={{ marginLeft: 8, fontSize: 11, borderRadius: 20, padding: "1px 8px", background: C.card, border: `1px solid ${C.border}`, color: C.inkMid, whiteSpace: "nowrap" }}>Trade: {tradeFactsLine(trade)}</span>}
            {(listing.sku || listing.listing_order_id) && <span style={{ marginLeft: 8, fontFamily: "monospace", fontSize: 11, color: C.inkFaint }}>
              {listing.sku ? `SKU: ${listing.sku}` : `ID: ${listing.listing_order_id}`}
            </span>}
          </div>

          {/* storage location badge (internal ERP only) */}
          {storageLocation && (
            <div style={{ display: "inline-flex", alignItems: "center", gap: 4, marginBottom: 6,
              background: "#FFF7ED", border: "1px solid #FED7AA", borderRadius: 5,
              padding: "2px 8px", fontSize: 11, color: "#9A3412", fontWeight: 500 }}>
              📦 {storageLocation}
              {linkedStock && <span style={{ fontSize: 10, color: "#C2410C", marginLeft: 2 }}>· {linkedStock.qty} {linkedStock.unit || "pcs"} avail</span>}
            </div>
          )}

          {/* platform chips */}
          <div style={{ display: "flex", gap: 5, flexWrap: "wrap", marginBottom: 6 }}>
            {shownPlatforms(listing).filter(p => !p.coming).map(p => (
              <PlatformChip key={p.key} pkey={p.key} status={listing.platforms?.[p.key]?.status} />
            ))}
          </div>

          {/* prices */}
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
            {shownPlatforms(listing).filter(p => !p.coming && +listing[p.priceField] > 0).map(p => (
              <span key={p.key} style={{ fontSize: 11, color: p.color, fontWeight: 700 }}>
                {p.icon} {p.currency === "USD" ? "$" : "₹"}{fmt(listing[p.priceField])}
              </span>
            ))}
          </div>
        </div>

        {/* right controls */}
        <div style={phone
          ? { flexBasis: "100%", display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap",
              borderTop: `1px solid ${C.border}`, paddingTop: 10 }
          : { flexShrink: 0, display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 6 }}>
          <div style={{ fontSize: 11, color: C.inkFaint }}>{displayQty}</div>
          {liveOn.length > 0 && (
            <div style={{ fontSize: 11, color: C.green, fontWeight: 700 }}>{liveOn.length} live</div>
          )}
          <div style={{ display: "flex", gap: phone ? 6 : 5, flexWrap: "wrap", justifyContent: "flex-end", marginLeft: phone ? "auto" : 0 }}>
            {liveOn.length > 0 && (
              <button onClick={() => onMarkSold(listing)}
                style={{ padding: "5px 10px", background: C.greenBg, border: `1px solid ${C.green}40`,
                  borderRadius: 6, fontSize: 11, cursor: "pointer", color: C.green, fontWeight: 700 }}>
                Mark Sold
              </button>
            )}
            {liveOn.length > 0 && listing.type === "unique" && onOutOfStock && (
              <button onClick={() => onOutOfStock(listing)} title="Takes it off sale everywhere. No sale is recorded."
                style={{ padding: "5px 10px", background: C.surface, border: `1.5px solid ${C.border}`,
                  borderRadius: 6, fontSize: 11, cursor: "pointer", color: C.inkMid, fontWeight: 600 }}>
                Out of stock
              </button>
            )}
            <button onClick={() => onEdit(listing)}
              style={{ padding: "5px 10px", background: C.surface, border: `1.5px solid ${C.border}`,
                borderRadius: 6, fontSize: 11, cursor: "pointer", color: C.ink, fontWeight: 600 }}>
              Edit
            </button>
            {listingMedia(listing).length > 0 && (
              <button onClick={async () => {
                const items = listingMedia(listing);
                setDl(`0/${items.length}`);
                await downloadMedia(items, (n, t) => setDl(`${n}/${t}`));
                setDl("");
              }} disabled={!!dl}
                title="Download this listing's photos and video"
                style={{ padding: "5px 10px", background: C.surface, border: `1.5px solid ${C.border}`,
                  borderRadius: 6, fontSize: 11, cursor: dl ? "wait" : "pointer", color: C.inkMid, fontWeight: 600 }}>
                {dl ? `⤓ ${dl}` : "⤓"}
              </button>
            )}
            <button onClick={() => setExpanded(e => !e)}
              style={{ padding: "5px 8px", background: C.surface, border: `1.5px solid ${C.border}`,
                borderRadius: 6, fontSize: 11, cursor: "pointer", color: C.inkMid }}>
              {expanded ? "▲" : "▼"}
            </button>
          </div>
        </div>
      </div>

      {/* expanded platform controls */}
      {expanded && (
        <div style={{ borderTop: `1px solid ${C.border}`, background: C.bg }}>
          {listing.description && (
            <div style={{ padding: "10px 16px", fontSize: 12, color: C.inkMid, lineHeight: 1.6,
              borderBottom: `1px solid ${C.border}` }}>
              {listing.description.slice(0, 300)}{listing.description.length > 300 ? "…" : ""}
            </div>
          )}

          <div style={{ padding: "12px 16px", display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ fontSize: 10, fontWeight: 700, textTransform: "uppercase",
              letterSpacing: .7, color: C.inkFaint, marginBottom: 2 }}>Publish / Manage</div>

            {shownPlatforms(listing).map(p => {
              const ps       = listing.platforms?.[p.key] || {};
              // The store and trade site keep their own status; once loaded, it wins.
              const own = p.key === "store" && storeFacts.map ? (storeRows[listing.id]?.status === "active" ? "active" : storeRows[listing.id] ? "draft" : "")
                : p.key === "trade" && tradeFacts.map ? (trade ? (trade.live ? "active" : "draft") : "")
                : ps.status;
              const isLive   = own === "active";
              const isDraft  = own === "draft";
              const busy     = publishing[p.key];
              const price    = listing[p.priceField];
              // The store needs no price of its own: it works one out from Etsy.
              const hasPrice = +price > 0 || (p.key === "store" && (+listing.price_store_inr > 0 || +listing.price_etsy > 0));
              const sf = p.key === "store" ? storeRows[listing.id] : null;
              const priceText = p.key === "store"
                ? [+(sf?.price ?? listing.price_store) > 0 && `$${fmt(sf?.price ?? listing.price_store)}`,
                   +(sf?.price_inr ?? listing.price_store_inr) > 0 && `₹${fmt(sf?.price_inr ?? listing.price_store_inr)}`].filter(Boolean).join(" · ")
                  || (+listing.price_etsy > 0 ? `from the Etsy price, ₹${fmt(listing.price_etsy)}` : "")
                : price ? (p.currency === "USD" ? `$${fmt(price)}` : `₹${fmt(price)}`) : "";

              return (
                <div key={p.key} style={{ display: "flex", alignItems: "center", gap: 12,
                  background: isLive ? p.color + "10" : isDraft ? C.amberBg : C.card,
                  border: `1.5px solid ${isLive ? p.color + "40" : isDraft ? C.amber + "60" : C.border}`,
                  borderRadius: 9, padding: "10px 14px", opacity: p.coming ? .6 : 1 }}>
                  <span style={{ fontSize: 18 }}>{p.icon}</span>
                  <div style={{ flex: 1 }}>
                    <div style={{ fontSize: 13, fontWeight: 700, color: isLive ? p.color : isDraft ? C.amber : C.ink }}>
                      {p.label}{isDraft ? " — Draft" : ""}
                    </div>
                    <div style={{ fontSize: 11, color: C.inkFaint }}>
                      {p.key === "store" ? "" : `${p.currency} `}{priceText || "no price set"}
                      {(isLive || isDraft) && (ps.listing_id || ps.product_id) && (() => {
                        const links = platformUrls(p.key, ps);
                        const linkS = { fontSize: 10.5, fontWeight: 800, color: p.color, textDecoration: "none", marginLeft: 7 };
                        return (
                          <>
                            <span style={{ marginLeft: 6, fontFamily: "monospace", fontSize: 10 }}>
                              ID: {ps.listing_id || ps.product_id}
                            </span>
                            {links.live && (
                              <a href={links.live} target="_blank" rel="noreferrer"
                                onClick={e => e.stopPropagation()} style={linkS}>↗ Open listing</a>
                            )}
                            {links.admin && (
                              <a href={links.admin} target="_blank" rel="noreferrer"
                                onClick={e => e.stopPropagation()} style={{ ...linkS, color: C.inkFaint }}>Admin</a>
                            )}
                          </>
                        );
                      })()}
                    </div>
                    {listing.video && (p.key === "shopify_aty" || p.key === "shopify_earth") && (
                      <div style={{ marginTop: 5 }}>
                        <ShopifyVideoBadge
                          platformState={{ ...ps, hasLocalVideo: true }}
                          onRefresh={ps.product_id ? () => handleRefreshVideo(p.key) : undefined}
                          onRetry={ps.product_id ? () => handlePublish(p.key) : undefined}
                        />
                      </div>
                    )}
                  </div>
                  {p.coming ? (
                    <span style={{ fontSize: 11, color: C.inkFaint, fontStyle: "italic" }}>Coming soon</span>
                  ) : !hasPrice ? (
                    <span style={{ fontSize: 11, color: C.amber, fontWeight: 600 }}>⚠ Set price first</span>
                  ) : isEtsyKey(p.key) && !isLive ? (
                    /* Both Etsy shops: a draft can be viewed, deleted or published. */
                    <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 4 }}>
                      <span style={{ fontSize: 10, color: C.inkFaint }}>$0.20 listing fee</span>
                      {isDraft ? (
                        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                          {ps.listing_id && (
                            <a href={`https://www.etsy.com/your/shops/me/listing-editor/edit/${ps.listing_id}`}
                              target="_blank" rel="noreferrer"
                              style={{ padding: "6px 10px", background: C.amberBg,
                                border: `1px solid ${C.amber}60`, borderRadius: 6, fontSize: 11,
                                color: C.amber, textDecoration: "none", fontWeight: 600 }}>
                              View Draft ↗
                            </a>
                          )}
                          {ps.listing_id && (
                            <button onClick={() => handleUnpublish(p.key)} disabled={!!busy}
                              style={{ padding: "6px 10px", background: C.redBg, border: `1px solid ${C.red}40`,
                                borderRadius: 6, fontSize: 11, color: C.red, cursor: "pointer", fontWeight: 600, opacity: busy ? .7 : 1 }}>
                              {busy === "removing" ? <><Spinner /> Removing…</> : `Delete from ${p.label}`}
                            </button>
                          )}
                          <button onClick={() => handlePublish(p.key)} disabled={!!busy}
                            style={{ padding: "6px 14px", background: p.color, color: "#fff", border: "none",
                              borderRadius: 7, fontSize: 11, fontWeight: 700, cursor: "pointer", opacity: busy ? .7 : 1 }}>
                            {busy === "publishing" ? <><Spinner /> Publishing…</> : "Publish →"}
                          </button>
                        </div>
                      ) : (
                        // Not on Etsy yet — offer Save as Draft first, Publish is a separate step
                        <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 4 }}>
                          <button onClick={() => handleSaveAsDraft(p.key)} disabled={!!busy}
                            style={{ padding: "6px 14px", background: C.amberBg, color: C.amber,
                              border: `1.5px solid ${C.amber}60`, borderRadius: 7, fontSize: 11,
                              fontWeight: 700, cursor: "pointer", opacity: busy ? .7 : 1 }}>
                            {busy === "drafting" ? <><Spinner /> Saving…</> : "Save as Draft"}
                          </button>
                          <span style={{ fontSize: 9, color: C.inkFaint }}>then Publish ($0.20)</span>
                        </div>
                      )}
                    </div>
                  ) : isLive ? (
                    <div style={{ display: "flex", gap: 6 }}>
                      {(ps.url || ps.listing_id) && (
                        <a href={ps.url || `https://www.etsy.com/listing/${ps.listing_id}`}
                          target="_blank" rel="noreferrer"
                          style={{ padding: "6px 12px", background: p.color + "20",
                            border: `1px solid ${p.color}40`, borderRadius: 6, fontSize: 11,
                            color: p.color, textDecoration: "none", fontWeight: 600 }}>
                          View ↗
                        </a>
                      )}
                      <button onClick={() => handleUnpublish(p.key)} disabled={!!busy}
                        style={{ padding: "6px 12px", background: C.redBg, border: `1px solid ${C.red}40`,
                          borderRadius: 6, fontSize: 11, color: C.red, cursor: "pointer", fontWeight: 600 }}>
                        {busy === "removing" ? <><Spinner /> Removing…</> : `Delete from ${p.label}`}
                      </button>
                    </div>
                  ) : (
                    <button onClick={() => handlePublish(p.key)} disabled={!!busy}
                      style={{ padding: "7px 18px", background: p.color, color: "#fff", border: "none",
                        borderRadius: 7, fontSize: 12, fontWeight: 700, cursor: "pointer", opacity: busy ? .7 : 1 }}>
                      {busy === "publishing" ? <><Spinner /> Publishing…</> : "Publish →"}
                    </button>
                  )}
                </div>
              );
            })}
          </div>

          {/* image strip + delete */}
          <div style={{ padding: "0 16px 14px", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            {listing.images?.length > 1 ? (
              <div style={{ display: "flex", gap: 4 }}>
                {listing.images.slice(0, 6).map((url, i) => (
                  <img key={i} src={url} alt="" style={{ width: 30, height: 30, borderRadius: 4, objectFit: "cover", border: `1px solid ${C.border}` }} />
                ))}
                {listing.images.length > 6 && (
                  <span style={{ fontSize: 11, color: C.inkFaint, lineHeight: "30px", marginLeft: 2 }}>+{listing.images.length - 6}</span>
                )}
              </div>
            ) : <div />}
            <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
              {photoTargets.length > 0 && (
                <button onClick={handleResyncPhotos} disabled={!!publishing._photos}
                  title={`Send the photos again to ${photoTargets.map(p => p.label).join(", ")} — for a photo edited in place, which a normal save leaves alone`}
                  style={{ padding: "6px 14px", background: "none", border: `1px solid ${C.border}`,
                    borderRadius: 6, fontSize: 11, color: C.inkMid, fontWeight: 600,
                    cursor: publishing._photos ? "wait" : "pointer", opacity: publishing._photos ? .7 : 1 }}>
                  {publishing._photos ? <><Spinner /> Resending…</> : "⟳ Resync photos"}
                </button>
              )}
              <button onClick={() => onDelete(listing.id)}
                style={{ padding: "6px 14px", background: "none", border: `1px solid ${C.red}40`,
                  borderRadius: 6, fontSize: 11, color: C.red, cursor: "pointer" }}>
                Delete Listing
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════════════════
   ORDERS VIEW
══════════════════════════════════════════════════════════════════════════ */
// Etsy's ship-by date for an order line (the date the buyer was promised dispatch by).
const etsyShipBy = txn => txn?.expected_ship_date ? new Date(txn.expected_ship_date * 1000).toISOString().slice(0, 10) : "";
/* The same order once the sync's own clock is set aside. The Etsy refresh stamps
   every order it looks at (etsy_status_synced_at, etsy_fee_repaired_at), so a
   plain comparison found every one "changed" and saved it — one at a time, each
   save rewriting the whole orders record. That was about 1,400 rewrites of a
   2.6 MB record a day, and it ran the database out of disk throughput. Only an
   order whose real details changed is saved now, carrying the fresh stamp. */
const sameApartFrom = (a, b, ...stamps) => {
  const strip = o => { const r = { ...(o || {}) }; stamps.forEach(k => delete r[k]); return JSON.stringify(r); };
  return strip(a) === strip(b);
};
/* Days to an unshipped order's ship-by date: negative = overdue. null when
   there's no date, or the order has shipped or been cancelled. */
const shipByDays = o => {
  if (!o?.ship_by || o.cancelled || ["shipped", "completed", "fulfilled", "canceled"].includes(o.status) || o.shipped_at || o.etsy_live_is_shipped) return null;
  const today = new Date(); today.setHours(0, 0, 0, 0);
  return Math.round((new Date(o.ship_by + "T00:00:00") - today) / 86400000);
};
function ShipByBadge({ o }) {
  const d = shipByDays(o);
  if (d == null) return null;
  const [bg, fg, text] = d < 0 ? ["#fde8e6", "#b42318", `${-d}d overdue`] : d === 0 ? ["#fff3dc", "#9a5b00", "Ship today"] : d === 1 ? ["#fff3dc", "#9a5b00", "Ship tomorrow"]
    : ["transparent", "#6b6358", `Ship by ${new Date(o.ship_by + "T00:00:00").toLocaleDateString("en-GB", { day: "numeric", month: "short" })}`];
  return <span title={`Etsy ship-by date: ${o.ship_by}`} style={{ fontSize: 10.5, fontWeight: 700, padding: "2px 7px", borderRadius: 10, background: bg, color: fg, border: bg === "transparent" ? "1px solid #e4ddd2" : "none", whiteSpace: "nowrap" }}>{text}</span>;
}

function OrdersView({ hideMoney = false, orders, listings = [], stock = [], showToast, onOpenInvoice, onViewInvoicePdf, onDelist }) {
  const [pFilter,  setPFilter]  = useState("all");
  const [shipFilter, setShipFilter] = useState("all");
  const [dateFilter, setDateFilter] = useState("this_month");
  const [monthFilter, setMonthFilter] = useState(() => new Date().toISOString().slice(0, 7));
  const [search,   setSearch]   = useState("");
  const [expanded, setExpanded] = useState(null);
  const [copied, setCopied] = useState("");
  const [etsyTracking, setEtsyTracking] = useState({});
  const [invoiceState, setInvoiceState] = useState({});
  const [ngState, setNgState] = useState({}); // per-order: {qty, loading, error, success}
  const [stockSearch, setStockSearch] = useState({});
  const [trackingModalOrder, setTrackingModalOrder] = useState(null);
  const [detailsOpen, setDetailsOpen] = useState({});
  const [stepSel, setStepSel] = useState({}); // per-order: which fulfilment step panel is open (overrides the auto-active one)
  const [openGroups, setOpenGroups] = useState(() => new Set()); // expanded multi-item receipts
  const [allocEdit, setAllocEdit] = useState({}); // per-order: allow editing a saved physical stock allocation
  const [stockModalOrder, setStockModalOrder] = useState(null); // order whose stock-picker modal is open
  // Several-line orders: orderId → line index → { stock_id, qty, qty2, q (search) } being edited.
  const [lineDraft, setLineDraft] = useState({});
  const [lineBusy, setLineBusy] = useState({});
  const [groupBusy, setGroupBusy] = useState({}); // per receipt-group key: "alloc" | "ng" while a group-wide action runs
  const [atInvoices, setAtInvoices] = useState([]); // Atyahara invoices, for matching/linking existing invoices to orders
  const [ngInvoices, setNgInvoices] = useState([]);
  const [ngBuyers, setNgBuyers] = useState([]);
  const [invoiceModalOrder, setInvoiceModalOrder] = useState(null); // order whose "link existing invoice" picker is open
  const [invoiceModalSearch, setInvoiceModalSearch] = useState("");
  const [invNoDraft, setInvNoDraft] = useState({}); // per-order editable invoice number for step 3
  const [ngInvoiceMode, setNgInvoiceMode] = useState({});
  const [productDescDraft, setProductDescDraft] = useState({}); // per-order editable invoice detail/product desc
  const [customsDescDraft, setCustomsDescDraft] = useState({});
  const [invoiceEdit, setInvoiceEdit] = useState({});
  const [reconciling, setReconciling] = useState(false);
  const [etsyBackfilling, setEtsyBackfilling] = useState(false);
  const etsyBackfillRef = useRef(false);
  // Customs shape list (Datasets tab) — drives the editable Shape field per order and
  // the customs/bill description on invoices created from these orders.
  const [customsShapes, setCustomsShapes] = useState([]);
  const [customsRows, setCustomsRows] = useState([]);
  useEffect(() => {
    loadK(CUSTOMS_DESCS_KEY).then(rows => {
      const source = Array.isArray(rows) && rows.length ? rows : DEFAULT_CUSTOMS_DESCS;
      // Flatten to one token per shape, exactly like loadCustomsShapeTokens (used when
      // the invoice is actually created), so a row like "Egg, Ovoid" is matchable and
      // the previewed customs desc is the same one that gets written.
      const tokens = source.flatMap(r =>
        String(r.shape || "").split(",").map(s => s.trim()).filter(Boolean)
          .map(shape => ({ shape, desc: cleanInvoiceText(r.desc), hsn: cleanInvoiceText(r.hsn) || "71031029" }))
      );
      setCustomsRows(tokens);
      setCustomsShapes([...new Set(tokens.map(t => t.shape))]);
    });
  }, []);
  // Shopify order sync — Shopify has no webhook wired here, so poll each store's
  // recent orders on load and mirror them into the shared Orders store, exactly like
  // the eBay sync. Manual/ERP edits on a row are preserved; live fields are refreshed.
  const shopifyOrdersSyncedRef = useRef(false);
  useEffect(() => {
    if (shopifyOrdersSyncedRef.current) return;
    shopifyOrdersSyncedRef.current = true;
    const STORES = [
      { store_key: "atyahara", platform: "shopify_aty",   prefix: "ATY",   domain: "7b7b96-29.myshopify.com" },
      { store_key: "earth",    platform: "shopify_earth", prefix: "EARTH", domain: "" },
    ];
    (async () => {
      // Token captured by the in-app Shopify OAuth connect, saved workspace-wide in
      // Supabase (ng-shopify-creds-v1). Preferring it means the sync works off the
      // OAuth token without needing a per-store SHOPIFY_*_TOKEN env var; the endpoint
      // still falls back to the server env token when no saved cred matches.
      const shopCreds = await loadK("ng-shopify-creds-v1"); // { store, token } | null
      for (const s of STORES) {
        try {
          const body = { action: "get_orders", store_key: s.store_key, days: 90 };
          if (shopCreds?.token && shopCreds?.store && s.domain &&
              String(shopCreds.store).toLowerCase() === s.domain.toLowerCase()) {
            body.shopStore = shopCreds.store;
            body.shopToken = shopCreds.token;
          }
          const r = await fetch("/api/shopify", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          });
          if (!r.ok) continue; // creds/scope not set for this store — skip silently
          const d = await r.json();
          const rows = d.results || [];
          if (!rows.length) continue;
          const current = await loadK(ORDERS_KEY) || [];
          const prevById = new Map((current || []).map(o => [o.id, o]));
          for (const so of rows) {
            if (!so?.orderId) continue;
            const id = `${s.platform}-${so.orderId}`;
            const norm = {
              id, platform: s.platform,
              order_number:      `${s.prefix}-${so.order_number || so.orderId}`,
              platform_order_id: String(so.orderId),
              listing_title:     so.title || so.items?.[0]?.title || `Shopify order ${so.orderId}`,
              listing_sku:       so.sku || so.items?.[0]?.sku || "",
              listing_image:     so.image || "",
              qty:               +so.qty || so.items?.reduce((s, i) => s + (+i.qty || 0), 0) || 1,
              /* Every line's variant, not just the first: ATY-1080 (16 Nov 2026) was five
                 Mini Ganeshas in five stones and showed as "Clear Quartz" alone.
                 The same variant on several lines is counted once, "× 2". */
              variations:        shopifyVariations(so.items),
              items:             (so.items || []).map(i => ({ title: i.title || "", variant: i.variant || "", qty: +i.qty || 1, price: +i.price || 0, sku: i.sku || "" })),
              buyer_name:        so.buyer || "",
              buyer_email:       so.email || "",
              buyer_country:     so.ship?.country || "",
              ship_name:         so.ship?.name || "",
              ship_address1:     so.ship?.address1 || "",
              ship_address2:     so.ship?.address2 || "",
              ship_city:         so.ship?.city || "",
              ship_state:        so.ship?.province || "",
              ship_postcode:     so.ship?.zip || "",
              ship_country:      so.ship?.country || "",
              ship_phone:        so.ship?.phone || "",
              sale_price:        +so.total || 0,
              order_total:       +so.total || 0,
              currency:          so.currency || "USD",
              status:            so.cancelled_at ? "cancelled" : so.fulfilled ? "shipped" : "sold",
              cancelled_at:      so.cancelled_at || "",
              tracking_code:     so.tracking_number || "",
              tracking_number:   so.tracking_number || "",
              carrier_name:      so.carrier_name || "",
              date:              (so.created || "").slice(0, 10) || undefined,
              created_at:        so.created || undefined,
              notes:             so.note || "",
              source:            `shopify-${s.store_key}-sync`,
            };
            const prev = prevById.get(id);
            const merged = { ...norm, ...prev, status: norm.status || prev?.status, cancelled_at: norm.cancelled_at || prev?.cancelled_at, sale_price: norm.sale_price, order_total: norm.order_total, qty: norm.qty, listing_image: norm.listing_image || prev?.listing_image || "",
              // What was bought comes from Shopify every time, so orders saved with only the first variant are put right.
              variations: norm.variations, items: norm.items };
            if (!prev || JSON.stringify(prev) !== JSON.stringify(merged)) await upsertItemK(ORDERS_KEY, merged, { prepend: true });
          }
        } catch {}
      }
    })();
  }, []);
  const patchOrder = async (order, patch) => {
    const current = await loadK(ORDERS_KEY) || [];
    const next = current.map(x => x.id === order.id ? { ...x, ...patch } : x);
    const updated = next.find(x => x.id === order.id);
    if (updated) await upsertItemK(ORDERS_KEY, updated, { prepend: false });
    window.dispatchEvent(new CustomEvent("ng-orders-updated", { detail: next }));
    return updated;
  };
  const setOrderShape = (order, shape) => patchOrder(order, { listing_shape: shape });
  /* Who the parcel was booked and paid through — not the carrier that carries it
   the last mile. Etsy's own carrier field already holds that (USPS, Royal Mail,
   Intelcom), which is why the orders store has both "India Post" and "USPS" for
   the same parcel. This is the one we pay, and the one a shipping price has to
   be built from.

   Service is a suggestion list rather than a fixed menu: each of these sells a
   handful of products, they change them, and a menu missing the one actually
   used would get "Other" forever — which records nothing. Anything typed once
   is offered from then on, so the list grows into whatever is really used. */
const SHIP_COURIERS = ["India Post", "ShipGlobal", "Shiprocket", "ShipUniversal", "Other"];
const SHIP_SERVICE_HINTS = {
  "India Post": ["Speed Post", "International Speed Post (EMS)", "Registered Post", "Air Parcel", "Tracked Packet Service"],
  "ShipGlobal": ["ShipGlobal Direct", "DHL", "FedEx", "UPS"],
  "Shiprocket": ["Shiprocket X", "Shiprocket Air", "Shiprocket Surface"],
  "ShipUniversal": [],
  "Other": [],
};
/* Services this shop has typed before, per courier, so the list learns. */
const serviceOptions = (orders, courier) => {
  const seen = new Set(SHIP_SERVICE_HINTS[courier] || []);
  for (const o of orders || []) {
    if (String(o?.ship_courier || "") !== courier) continue;
    const v = String(o?.ship_service || "").trim();
    if (v) seen.add(v);
  }
  return [...seen];
};

const defaultNgDraft = o => ({ qty: String(o._ngAllocatedQty || o._ngDeductedQty || o._ngPlanQty || ""), qty2: String(o._ngAllocatedQty2 || o._ngDeductedQty2 || o._ngPlanQty2 || ""), shipWeight: o.ship_weight_kg == null ? "" : String(o.ship_weight_kg), shipCourier: o.ship_courier || "", shipService: o.ship_service || "", shipCost: o.ship_cost != null && o.ship_cost !== "" ? String(o.ship_cost) : "", costMode: "earned", multiplier: "2", rate: "", loading: false, error: "", success: "" });
  const ngDraft = o => ({ ...defaultNgDraft(o), ...(ngState[o.id] || {}) });
  // Merge from the latest updater state, not the render's older ngState closure.
  // This keeps number inputs stable while several keystrokes are being batched.
  const updNg = (o, patch) => setNgState(s => ({ ...s, [o.id]: { ...defaultNgDraft(o), ...(s[o.id] || {}), ...patch } }));
  const linkOrderStock = (order, stockId) => patchOrder(order, { linked_stock_id: stockId });
  const setOrderTrackingUrl = (order, url) => patchOrder(order, { tracking_url: url });
  /* The "Shipping you paid" box writes into ngState, not the tracking draft. The
     ship handlers were reading `draft.shipCost` off the tracking draft, where it
     is always undefined — so `+undefined || 0` stamped every order shipped from
     step 1 at ₹0, overwriting the figure the blur had just saved. */
  const shipCostPatch = o => {
    const d = ngDraft(o);
    const entered = d.shipCost;
    const w = d.shipWeight;
    return {
      ship_cost: entered == null || entered === "" ? (o.ship_cost || "") : Math.max(0, +entered || 0),
      ship_weight_kg: w == null || w === "" ? (o.ship_weight_kg ?? "") : Math.max(0, +w || 0),
      ship_courier: d.shipCourier || o.ship_courier || "",
      ship_service: String(d.shipService || o.ship_service || "").trim(),
    };
  };
  const saveOrderShipField = (order, key, value) => {
    updNg(order, { [key]: value });
    const col = key === "shipWeight" ? "ship_weight_kg" : key === "shipCourier" ? "ship_courier" : "ship_service";
    const v = key === "shipWeight" ? (value === "" ? "" : Math.max(0, +value || 0)) : String(value || "").trim();
    return patchOrder(order, { [col]: v });
  };
  /* The weight is the half of a shipping cost that makes it worth keeping: a
     figure on its own says what one parcel cost, a figure with a weight beside
     it says what the next one will. So a cost cannot be banked without it. */
  const shipEntryMissing = o => {
    const d = ngDraft(o);
    const cost = d.shipCost === "" || d.shipCost == null ? +(o.ship_cost || 0) : +d.shipCost;
    if (!(cost > 0)) return "";
    const w = d.shipWeight === "" || d.shipWeight == null ? +(o.ship_weight_kg || 0) : +d.shipWeight;
    if (!(w > 0)) return "Add the packed weight before marking it shipped — a cost without a weight can't price the next parcel.";
    return "";
  };
  const saveOrderShipCost = (order, value) => {
    const shipCost = value === "" ? "" : Math.max(0, +value || 0);
    updNg(order, { shipCost: value });
    return patchOrder(order, { ship_cost: shipCost });
  };
  // Atyahara invoices share the store the Orders flow writes to, so we can link existing
  // invoices (created in Invoicing) back onto orders and mark "Sales invoice" done.
  const invNoOf = inv => inv.invNo || inv.number || "";
  const invAmt = inv => +inv.totalAmt || (inv.items || []).reduce((s, i) => s + (+i.amt || (+i.qty || 0) * (+i.rate || 0) || 0), 0);
  const normName = s => String(s || "").toLowerCase().replace(/\bvia etsy\b/g, "").replace(/[^a-z0-9]/g, "");
  useEffect(() => { loadKFresh(AT_INVOICES_KEY).then(d => setAtInvoices(Array.isArray(d) ? d : [])).catch(() => {}); }, []);
  const refreshNgInvoices = () => Promise.all([
    loadKFresh(NG_INVOICES_KEY).catch(() => []),
    loadKFresh(NG_BUYERS_KEY).catch(() => []),
  ]).then(([i, b]) => {
    setNgInvoices(Array.isArray(i) ? i : []);
    setNgBuyers(Array.isArray(b) ? b : []);
  }).catch(() => {});
  useEffect(() => { refreshNgInvoices(); }, []);
  const atyaharaBuyerIds = () => new Set((ngBuyers || []).filter(b => String(b.name || "").trim().toLowerCase() === "atyahara").map(b => b.id));
  const atyaharaNgDrafts = () => {
    const ids = atyaharaBuyerIds();
    return [...(ngInvoices || [])]
      .filter(inv => !inv._etsyInterco && inv.status === "draft" && (ids.has(inv.buyerId) || String(inv.buyerName || inv.buyer || "").trim().toLowerCase() === "atyahara"))
      .sort((a, b) => String(b.date || b.createdAt || "").localeCompare(String(a.date || a.createdAt || "")) || String(b.invNo || "").localeCompare(String(a.invNo || "")));
  };
  const latestAtyaharaNgDraft = dateStr => atyaharaNgDrafts().find(inv => monthKey(inv.date || inv.createdAt) === monthKey(dateStr)) || null;
  const latestAnyAtyaharaNgDraft = () => atyaharaNgDrafts()[0] || null;
  const ngLineNoForOrder = order => {
    if (order?._ngLineNo) return order._ngLineNo;
    const inv = (ngInvoices || []).find(i => String(i.invNo || "") === String(order?._ngInvoiceNo || ""));
    if (!inv) return "";
    const receiptId = String(etsyReceiptId(order) || "");
    const idx = (inv.items || []).findIndex(it => String(it._sourceOrderId || "") === String(order.id) || (receiptId && String(it._etsyReceiptId || "") === receiptId));
    return idx >= 0 ? idx + 1 : "";
  };
  const ngInvoiceForOrder = order => (ngInvoices || []).find(i => String(i.invNo || "") === String(order?._ngInvoiceNo || "")) || null;
  const ngInvoiceLineForOrder = order => {
    const inv = ngInvoiceForOrder(order);
    if (!inv) return null;
    const receiptId = String(etsyReceiptId(order) || "");
    return (inv.items || []).find(it =>
      String(it._sourceOrderId || "") === String(order.id) ||
      (receiptId && String(it._etsyReceiptId || "") === receiptId) ||
      (order._ngLineId && String(it.id || "") === String(order._ngLineId))
    ) || null;
  };
  // A cancelled invoice is void, so the order is free to be invoiced again.
  const invoiceLocksOrder = inv => {
    const st = String(inv?.status || "draft").toLowerCase();
    return !!inv && st !== "draft" && st !== "cancelled";
  };
  const isNgInvoiceLocked = order => invoiceLocksOrder(ngInvoiceForOrder(order));
  const atInvoiceForOrder = order => (atInvoices || []).find(i => String(i.invNo || "") === String(order?._atInvoiceNo || "")) || null;
  const isAtInvoiceLocked = order => invoiceLocksOrder(atInvoiceForOrder(order));
  const plausibleEtsyFees = (fees, gross) => {
    const f = Math.abs(+fees || 0);
    const g = Math.max(0, +gross || 0);
    return f > 0 && (!g || (f < g && f < g * 0.6));
  };
  const deriveEtsyEarnings = (order = {}, payment = {}) => {
    const gross = +payment.gross || +order.order_total || +order.buyer_paid || 0;
    const rawFees = Math.abs(+payment.fees || +order.etsy_fees || +order.order_fees || 0);
    const fees = plausibleEtsyFees(rawFees, gross) ? rawFees : 0;
    const net = +payment.net || 0;
    if (net > 0) {
      const netFees = Math.max(0, gross - net);
      return { gross, fees: plausibleEtsyFees(fees || netFees, gross) ? (fees || netFees) : netFees, net: Number(net.toFixed(2)), source: payment.source || order.etsy_fee_source || "etsy" };
    }
    if (gross > 0 && fees > 0) return { gross, fees, net: Number(Math.max(0, gross - fees).toFixed(2)), source: "derived_from_fees" };
    const sale = +order.sale_price || 0;
    const shipping = +order.order_shipping || 0;
    const tax = +order.order_tax || 0;
    const fallbackGross = gross || Math.max(0, sale + shipping + tax);
    if ((order.platform === "etsy" || order.etsy_receipt_id) && fallbackGross > 0) {
      const taxableSubtotal = Math.max(0, sale + shipping);
      const estimatedTransactionFee = taxableSubtotal * 0.065;
      const estimatedProcessingFee = fallbackGross * 0.06;
      const estimatedFees = Number(Math.round(tax + estimatedTransactionFee + estimatedProcessingFee));
      if (estimatedFees > 0) {
        return {
          gross: fallbackGross,
          fees: estimatedFees,
          net: Number(Math.max(0, fallbackGross - estimatedFees).toFixed(2)),
          source: "etsy_inr_fee_estimate",
        };
      }
    }
    return { gross: fallbackGross, fees: 0, net: 0, source: "fees_missing" };
  };
  const hasReliableEtsyEarnings = order => {
    if (order?.platform !== "etsy") return true;
    const source = String(order.etsy_fee_source || "");
    if (source === "gross_fallback" || source === "fees_missing") return false;
    const gross = +order.order_total || +order.buyer_paid || 0;
    return plausibleEtsyFees(+order.etsy_fees || +order.order_fees || 0, gross) && +order.etsy_fee_version >= 7;
  };
  const orderEarnedValue = order => {
    // Direct (non-Etsy) sales have no marketplace fees, so "earned" is the order total.
    if (!isEtsyOrder(order)) return Math.max(0, +order.order_total || +order.sale_price || 0);
    const explicit = +order.etsy_net;
    const source = String(order?.etsy_fee_source || "");
    if (Number.isFinite(explicit) && explicit > 0 && source !== "gross_fallback" && source !== "fees_missing") return explicit;
    return deriveEtsyEarnings(order).net;
  };
  const ngInvoiceRate = (order, stockItem, qty, draft = ngDraft(order)) => {
    if (draft.rate !== "" && draft.rate != null && Number.isFinite(+draft.rate)) return +draft.rate;
    const q = Math.max(0, +qty || 0);
    if (q <= 0) return 0;
    const mode = draft.costMode || "earned";
    if (mode === "stock") {
      const base = stockItem?.costPrice !== "" && stockItem?.costPrice != null ? +stockItem.costPrice : 0;
      return Number((base * Math.max(0, +draft.multiplier || 2)).toFixed(2));
    }
    const earned = orderEarnedValue(order);
    const shippingPaid = Math.max(0, +draft.shipCost || +order.ship_cost || 0);
    return Number((Math.max(0, earned - shippingPaid) / 3 / q).toFixed(2));
  };
  const ngCustomsDesc = (order, stockItem) => {
    const shape = order.listing_shape || stockItem?.shape || "";
    const token = findShapeToken(customsRows, shape) || matchShapeInTitle(customsRows, order.listing_title || "");
    return token?.desc || "";
  };
  const ngHsn = (order, stockItem) => {
    const shape = order.listing_shape || stockItem?.shape || "";
    const token = findShapeToken(customsRows, shape) || matchShapeInTitle(customsRows, order.listing_title || "");
    return token?.hsn || "71031029";
  };
  const linkOrderInvoice = (order, inv) => { setInvoiceModalOrder(null); patchOrder(order, { _atInvoiceNo: invNoOf(inv), _atInvoicedAt: now() }); showToast?.(`Linked ${invNoOf(inv)} to this order`); };
  // Bulk-match unlinked Etsy orders to existing Atyahara invoices. Only links on a strong
  // signal: an exact Etsy receipt id, or a clean 1:1 buyer-name match (skips ambiguous ones
  // so duplicate buyers never get mislinked — those are handled manually per order).
  const reconcileInvoices = async () => {
    setReconciling(true);
    try {
      const invs = (await loadKFresh(AT_INVOICES_KEY).catch(() => atInvoices)) || atInvoices;
      setAtInvoices(Array.isArray(invs) ? invs : []);
      const current = await loadK(ORDERS_KEY) || [];
      const unlinked = current.filter(o => isEtsyOrder(o) && !o._atInvoiceNo);
      const byReceipt = new Map();
      for (const inv of invs) for (const id of [inv._etsyReceiptId, inv.etsy_receipt_id, ...(inv.sourceOrderIds || [])].filter(Boolean).map(String)) if (!byReceipt.has(id)) byReceipt.set(id, inv);
      const invByName = new Map();
      for (const inv of invs) { const k = normName(inv.buyerName || inv.buyer || inv.consigneeName); if (k) (invByName.get(k) || invByName.set(k, []).get(k)).push(inv); }
      const ordersByName = new Map();
      for (const o of unlinked) { const k = normName(o.buyer_name); if (k) (ordersByName.get(k) || ordersByName.set(k, []).get(k)).push(o); }
      const claimed = new Set(current.map(o => o._atInvoiceNo).filter(Boolean));
      const patches = {};
      let linked = 0, ambiguous = 0;
      for (const o of unlinked) {
        const rid = String(etsyReceiptId(o) || "");
        const hit = rid && byReceipt.get(rid);
        if (hit) { patches[o.id] = invNoOf(hit); claimed.add(invNoOf(hit)); linked++; continue; }
        const k = normName(o.buyer_name);
        const cand = (invByName.get(k) || []).filter(inv => !claimed.has(invNoOf(inv)));
        if (cand.length === 1 && (ordersByName.get(k) || []).length === 1) { patches[o.id] = invNoOf(cand[0]); claimed.add(invNoOf(cand[0])); linked++; }
        else if (cand.length) ambiguous++;
      }
      if (linked) {
        const next = current.map(o => patches[o.id] ? { ...o, _atInvoiceNo: patches[o.id], _atInvoicedAt: o._atInvoicedAt || now() } : o);
        for (const o of next) if (patches[o.id]) await upsertItemK(ORDERS_KEY, o, { prepend: false });
        window.dispatchEvent(new CustomEvent("ng-orders-updated", { detail: next }));
      }
      showToast?.(linked ? `Linked ${linked} order${linked !== 1 ? "s" : ""} to existing invoices${ambiguous ? ` · ${ambiguous} need manual linking` : ""}` : "No new matches found — link ambiguous ones from each order's step 3");
    } catch (e) {
      showToast?.(e.message || "Could not match invoices");
    } finally { setReconciling(false); }
  };
  // Save step-2 choices and apply the physical stock movement immediately. If the
  // allocation is edited later, previous quantities are reversed before new ones apply.
  const linesOf = order => {
    const saved = Array.isArray(order._allocLines) ? order._allocLines : [];
    return orderLineList(order).map((it, i) => {
      const s0 = saved.find(x => x.i === i) || {};
      const d = lineDraft[order.id]?.[i] || {};
      return { i, title: it.title || order.listing_title || "", variant: it.variant || "", qty: +it.qty || 1, price: +it.price || 0, saved: s0,
        stock_id: d.stock_id ?? s0.stock_id ?? "", use: d.qty ?? (s0.alloc_qty != null ? String(s0.alloc_qty) : String(+it.qty || 1)), use2: d.qty2 ?? (s0.alloc_qty2 ? String(s0.alloc_qty2) : ""), q: d.q || "" };
    });
  };
  const setLine = (order, i, patch) => setLineDraft(s => ({ ...s, [order.id]: { ...(s[order.id] || {}), [i]: { ...(s[order.id]?.[i] || {}), ...patch } } }));
  /* Every line from its own card, one after another (each reads the stock
     fresh). A line already saved is reversed first, as an edit is for a
     one-line order. */
  const saveLineAllocations = async order => {
    const lines = linesOf(order);
    const missing = lines.filter(l => !l.stock_id || !(+l.use > 0 || +l.use2 > 0));
    if (missing.length) { updNg(order, { error: `Pick a stock card and quantity for: ${missing.map(lineLabel).join(", ")}`, success: "" }); return; }
    setLineBusy(b => ({ ...b, [order.id]: true }));
    const out = [];
    try {
      for (const l of lines) {
        const prev = l.saved || {};
        const same = prev.stock_id === l.stock_id && +prev.alloc_qty === +l.use && +(prev.alloc_qty2 || 0) === +(l.use2 || 0);
        if (same && prev.allocated_at) { out.push(prev); continue; }
        const item = stock.find(x => x.id === l.stock_id);
        if (!item) throw new Error(`${lineLabel(l)}: that stock card no longer exists`);
        const pseudo = { _ngAllocatedStockId: prev.stock_id || "", _ngAllocatedQty: prev.alloc_qty || 0, _ngAllocatedQty2: prev.alloc_qty2 || 0 };
        try {
          const r = await applyOrderStockAllocation({ order: pseudo, stockItem: item, qty: l.use, qty2: l.use2 });
          out.push({ ...prev, i: l.i, title: l.title, variant: l.variant, qty: l.qty, stock_id: item.id, alloc_qty: r.allocatedQty, alloc_qty2: r.allocatedQty2 || "", allocated_at: now() });
        } catch (e) { throw new Error(`${lineLabel(l)}: ${e.message}`); }
      }
    } catch (e) {
      // What did go through is kept, so a retry doesn't deduct it twice.
      if (out.length) await patchOrder(order, { _allocLines: [...out, ...(order._allocLines || []).filter(x => !out.some(o => o.i === x.i))] }).catch(() => {});
      updNg(order, { error: e.message || "Could not save allocation", success: "" });
      setLineBusy(b => ({ ...b, [order.id]: false }));
      return;
    }
    const total = out.reduce((n, x) => n + (+x.alloc_qty || 0), 0);
    await patchOrder(order, { _allocLines: out, linked_stock_id: out[0]?.stock_id || "", _ngAllocatedQty: total, _ngPlanQty: String(total), _ngStockAllocatedAt: now() });
    setLineDraft(s => { const n = { ...s }; delete n[order.id]; return n; });
    setLineBusy(b => ({ ...b, [order.id]: false }));
    setAllocEdit(s => ({ ...s, [order.id]: false }));
    updNg(order, { error: "", success: `Allocation saved · ${out.length} lines, ${total} pcs deducted` });
    setStepSel(s => ({ ...s, [order.id]: 2 }));
  };
  /* The NG invoice for a several-line order: one invoice line per stock card,
     all on the same invoice. Each line's value is its share of the order by
     the prices Shopify charged. */
  const addLinesToNg = async (order, forcedTargetInvNo = "") => {
    const lines = (order._allocLines || []).filter(x => x.stock_id && +x.alloc_qty > 0);
    if (!lines.length || lines.length < orderLineList(order).length) { updNg(order, { error: "Allocate every line in step 2 first." }); return false; }
    const draft = ngDraft(order);
    const gross = lines.reduce((n, l) => n + (+orderLineList(order)[l.i]?.price || 0) * (+l.qty || 1), 0);
    const earned = orderEarnedValue(order), shipping = Math.max(0, +draft.shipCost || +order.ship_cost || 0);
    let target = String(forcedTargetInvNo || "").trim() || (ngInvoiceMode[order.id] !== "new" ? latestAtyaharaNgDraft(orderDate(order))?.invNo || "" : "");
    let createNew = !target;
    updNg(order, { loading: true, error: "", success: "" });
    const done = [];
    try {
      for (const l of lines) {
        // Already on the invoice — unless the invoice was unlinked to be made again.
        if (l.ng_line_id && order._ngInvoiceNo) { done.push(l); continue; }
        const item = stock.find(x => x.id === l.stock_id);
        if (!item) throw new Error(`${lineLabel(l)}: stock card missing`);
        const it = orderLineList(order)[l.i] || {};
        const share = gross > 0 ? (+it.price || 0) * (+l.qty || 1) / gross : 1 / lines.length;
        const rate = draft.costMode === "stock" ? ngInvoiceRate(order, item, l.alloc_qty, draft)
          : Number((Math.max(0, earned - shipping) * share / 3 / Math.max(1, +l.alloc_qty)).toFixed(2));
        const lineOrder = { ...order, listing_title: `${it.title || order.listing_title || ""}${it.variant ? ` — ${it.variant}` : ""}`, listing_shape: order.listing_shape || item.shape || "" };
        const r = await addOrderToNikhilGemsInvoice({ order: lineOrder, stockItem: item, qty: l.alloc_qty, qty2: l.alloc_qty2, deductStock: false,
          targetInvNo: target, createNew, productDesc: cleanInvoiceText(`${it.title || ""}${it.variant ? ` (${it.variant})` : ""}`),
          shapeOverride: lineOrder.listing_shape, rateOverride: rate, customsDescOverride: ngCustomsDesc(lineOrder, item) || "" });
        target = r.invNo; createNew = false;
        done.push({ ...l, ng_inv_no: r.invNo, ng_line_no: r.lineNo, ng_line_id: r.lineId, ng_rate: rate });
      }
    } catch (e) {
      if (done.length) await patchOrder(order, { _allocLines: (order._allocLines || []).map(x => done.find(d => d.i === x.i) || x) }).catch(() => {});
      updNg(order, { loading: false, error: e.message || "Could not add to NG invoice" });
      return false;
    }
    const total = done.reduce((n, x) => n + (+x.alloc_qty || 0), 0);
    await patchOrder(order, { _allocLines: (order._allocLines || []).map(x => done.find(d => d.i === x.i) || x), _ngInvoiceNo: target, _ngLineNo: done.map(d => d.ng_line_no).join(", "),
      _ngDeductedQty: total, _ngStockId: done[0]?.stock_id || "", _ngUnit: "pcs", _ngEarnedAtCreate: earned, _ngShippingAtCreate: shipping, _ngCostMode: draft.costMode || "earned", _ngInvoicedAt: now() });
    updNg(order, { loading: false, success: `Added ${done.length} lines to ${target}` });
    refreshNgInvoices();
    showToast?.(`✓ ${target} updated · ${done.length} lines`);
    return target;
  };

  const saveAllocation = async order => {
    if (isMultiLine(order)) return saveLineAllocations(order);
    const draft = ngDraft(order);
    const stockItem = stock.find(s => s.id === order.linked_stock_id);
    if (!stockItem) { updNg(order, { error: "Pick a stock item first.", success: "" }); return; }
    const qty = Math.max(0, +draft.qty || 0);
    const qty2 = Math.max(0, +draft.qty2 || 0);
    if (qty <= 0 && qty2 <= 0) { updNg(order, { error: "Enter how much you used.", success: "" }); return; }
    try {
      const { allocatedQty, allocatedQty2, remaining, remaining2 } = await applyOrderStockAllocation({ order, stockItem, qty, qty2 });
      await patchOrder(order, {
        _ngPlanQty: String(allocatedQty),
        _ngPlanQty2: allocatedQty2 ? String(allocatedQty2) : "",
        _ngAllocatedQty: allocatedQty,
        _ngAllocatedQty2: allocatedQty2 || "",
        _ngAllocatedStockId: stockItem.id,
        _ngStockAllocatedAt: now(),
      });
      const secondaryNote = remaining2 == null ? "" : ` · ${remaining2} ${stockItem.unit2 || "secondary units"} left`;
      updNg(order, { error: "", success: `Allocation saved · ${remaining} ${stockItem.unit || "pcs"} left${secondaryNote}` });
      setAllocEdit(s => ({ ...s, [order.id]: false }));
    } catch (e) {
      updNg(order, { error: e.message || "Could not save allocation", success: "" });
      return;
    }
    setStepSel(s => ({ ...s, [order.id]: 2 }));
  };
  // Deduct the linked NG stock and add a line to Atyahara's inter-company NG invoice.
  // forcedTargetInvNo pins the line onto a specific draft (used by the group flow so
  // every item of a multi-item receipt lands on the same invoice). Returns the invoice
  // number on success, false on failure.
  const addOrderToNg = async (order, forcedTargetInvNo = "") => {
    if (isMultiLine(order)) return addLinesToNg(order, forcedTargetInvNo);
    const draft = ngDraft(order);
    const stockItem = stock.find(s => s.id === order.linked_stock_id);
    if (!stockItem) { updNg(order, { error: "Link a physical stock item first." }); return false; }
    const qty = Math.max(0, +draft.qty || +order._ngAllocatedQty || +order._ngDeductedQty || 0);
    const qty2 = Math.max(0, +draft.qty2 || 0);
    if (qty <= 0) { updNg(order, { error: "Enter invoice quantity in step 2.", success: "" }); return false; }
    const forced = String(forcedTargetInvNo || "").trim();
    const target = latestAtyaharaNgDraft(orderDate(order));
    const mode = forced ? "latest" : (ngInvoiceMode[order.id] || (target ? "latest" : "new"));
    const productDesc = cleanInvoiceText(productDescDraft[order.id] || order._ngProductDesc || order._atProductDesc || suggestEtsyProductDesc(order));
    const rate = ngInvoiceRate(order, stockItem, qty, draft);
    // Customs desc comes from the shape → customs-description table, the same source
    // the Atyahara sales invoice uses, so the NG export bill and the sales invoice
    // read the same. Product desc is only a fallback when the shape has no mapping.
    const customsDesc = cleanInvoiceText(customsDescDraft[order.id] != null ? customsDescDraft[order.id] : (ngCustomsDesc(order, stockItem) || productDesc));
    const earnedAtCreate = orderEarnedValue(order);
    const shippingAtCreate = Math.max(0, +draft.shipCost || +order.ship_cost || 0);
    const amountAtCreate = Number((qty * (rate || 0)).toFixed(2));
    updNg(order, { loading: true, error: "", success: "" });
    try {
      if (!order._ngStockAllocatedAt && !order._ngInvoiceNo) {
        await applyOrderStockAllocation({ order, stockItem, qty, qty2 });
      }
      const { invNo, lineNo, lineId, deductedQty, deductedQty2, remaining, remaining2 } = await addOrderToNikhilGemsInvoice({
        order, stockItem, qty, qty2, deductStock: false,
        targetInvNo: forced || (mode === "latest" ? target?.invNo || "" : ""),
        createNew: forced ? false : mode === "new",
        productDesc,
        shapeOverride: order.listing_shape || stockItem.shape || "",
        rateOverride: rate,
        customsDescOverride: customsDesc,
      });
      await patchOrder(order, {
        _ngInvoiceNo: invNo,
        _ngProductDesc: productDesc,
        _ngCustomsDesc: customsDesc,
        _ngLineNo: lineNo,
        _ngLineId: lineId,
        _ngRate: rate,
        _ngAmount: amountAtCreate,
        _ngUnit: stockItem.unit || "pcs",
        _ngHsn: ngHsn(order, stockItem),
        _ngEarnedAtCreate: earnedAtCreate,
        _ngShippingAtCreate: shippingAtCreate,
        _ngCostMode: draft.costMode || "earned",
        _ngDeductedQty: deductedQty,
        _ngDeductedQty2: deductedQty2 || "",
        _ngStockId: stockItem.id,
        _ngAllocatedQty: order._ngAllocatedQty || deductedQty,
        _ngAllocatedQty2: order._ngAllocatedQty2 || deductedQty2 || "",
        _ngAllocatedStockId: order._ngAllocatedStockId || stockItem.id,
        _ngStockAllocatedAt: order._ngStockAllocatedAt || now(),
        _ngInvoicedAt: now(),
      });
      const secondaryNote = remaining2 == null ? "" : ` · −${deductedQty2} ${stockItem.unit2 || "secondary units"} (${remaining2} left)`;
      updNg(order, { loading: false, success: `Added to ${invNo} line ${lineNo} · −${deductedQty} ${stockItem.unit || "pcs"} (${remaining} left)${secondaryNote}` });
      refreshNgInvoices();
      showToast?.(`✓ ${invNo} updated · stock deducted`);
      return invNo;
    } catch (e) {
      updNg(order, { loading: false, error: e.message || "Could not add to NG invoice" });
      return false;
    }
  };
  // ── Group-level fulfilment: run steps 2 and 4 once for every item of a
  // multi-item receipt. Step 1 (ship) already covers the whole receipt via
  // completeEtsyOrder; step 3 (sales invoice) covers it via
  // createAtyaharaInvoiceForOrder. These loops reuse the per-order machinery so
  // per-item errors surface on their own rows.
  const groupAllocSaved = m => !!(m._ngStockAllocatedAt || m._ngAllocatedQty || m._ngDeductedQty);
  const groupSaveAllocations = async g => {
    const members = g.orders.filter(o => !isCancelled(o));
    setGroupBusy(s => ({ ...s, [g.key]: "alloc" }));
    try {
      let saved = 0, skipped = 0;
      for (const m of members) {
        if (!m.linked_stock_id) { skipped++; continue; }
        if (groupAllocSaved(m) && !allocEdit[m.id]) continue;
        const draft = ngDraft(m);
        if (!(+draft.qty > 0 || +draft.qty2 > 0)) { skipped++; continue; }
        await saveAllocation(m);
        saved++;
      }
      showToast?.(saved
        ? `Stock deducted for ${saved} item${saved !== 1 ? "s" : ""}${skipped ? ` · ${skipped} still need stock or a quantity` : ""}`
        : "Nothing to deduct — pick stock and enter quantities first");
    } finally { setGroupBusy(s => ({ ...s, [g.key]: "" })); }
  };
  const groupCreateNgInvoice = async g => {
    const members = g.orders.filter(o => !isCancelled(o));
    setGroupBusy(s => ({ ...s, [g.key]: "ng" }));
    try {
      let target = members.find(m => m._ngInvoiceNo)?._ngInvoiceNo || "";
      let added = 0, failed = 0;
      for (const m of members) {
        if (m._ngInvoiceNo) continue;
        const invNo = await addOrderToNg(m, target);
        if (invNo) { target = invNo; added++; } else failed++;
      }
      if (added || failed) showToast?.(`${added ? `Added ${added} item${added !== 1 ? "s" : ""} to ${target}` : "No items added"}${failed ? ` · ${failed} failed — see the item rows in step 2` : ""}`);
    } finally { setGroupBusy(s => ({ ...s, [g.key]: "" })); }
  };
  // Step 4 for a whole receipt: link every item to its suggested stock category.
  const groupLinkStock = async g => {
    const members = g.orders.filter(o => !isCancelled(o) && usesAtyStock(o) && !o._atStockCatId);
    setGroupBusy(s => ({ ...s, [g.key]: "stock" }));
    try {
      const customs = await loadK(CUSTOMS_DESCS_KEY).catch(() => null);
      const categorize = makeCategorizer(Array.isArray(customs) && customs.length ? customs : DEFAULT_CUSTOMS_DESCS);
      const invs = (await loadKFresh(AT_INVOICES_KEY).catch(() => atInvoices)) || atInvoices;
      let ok = 0; const errs = [];
      for (const m of members) {
        const inv = invs.find(i => String(i.invNo || "") === String(m._atInvoiceNo || ""));
        const line = (inv?.items || []).find(it => [m.id, m.etsy_transaction_id, m.platform_order_id].filter(Boolean).some(k => String(it.id || "").includes(String(k)))) || (inv?.items?.length === 1 ? inv.items[0] : null);
        const desc = categorize(line || {}, { shape: m.listing_shape, title: m.listing_title }).desc;
        try { await linkOrderToCategory({ order: m, invNo: m._atInvoiceNo, desc, patchOrder }); ok++; } catch (e) { errs.push(e.message); }
      }
      showToast?.(`${ok} item${ok !== 1 ? "s" : ""} taken out of stock${errs.length ? ` · ${errs.length} need linking one by one: ${errs[0]}` : ""}`);
    } finally { setGroupBusy(s => ({ ...s, [g.key]: "" })); }
  };
  const saveNgInvoiceEdits = async order => {
    const stockItem = stock.find(s => s.id === order.linked_stock_id || s.id === order._ngStockId || s.id === order._ngAllocatedStockId);
    if (!stockItem) { updNg(order, { error: "Link a physical stock item first.", success: "" }); return; }
    if (!order._ngInvoiceNo) { updNg(order, { error: "Create/link the NG invoice first.", success: "" }); return; }
    const draft = ngDraft(order);
    const q = Math.max(0, +draft.qty || +order._ngAllocatedQty || +order._ngDeductedQty || 0);
    const q2 = Math.max(0, +draft.qty2 || +order._ngAllocatedQty2 || +order._ngDeductedQty2 || 0);
    if (q <= 0) { updNg(order, { error: "Enter invoice quantity first.", success: "" }); return; }
    const productDesc = cleanInvoiceText(productDescDraft[order.id] || order._ngProductDesc || order._atProductDesc || suggestEtsyProductDesc(order));
    // Customs desc comes from the shape → customs-description table, the same source
    // the Atyahara sales invoice uses, so the NG export bill and the sales invoice
    // read the same. Product desc is only a fallback when the shape has no mapping.
    const customsDesc = cleanInvoiceText(customsDescDraft[order.id] != null ? customsDescDraft[order.id] : (ngCustomsDesc(order, stockItem) || productDesc));
    updNg(order, { loading: true, error: "", success: "" });
    try {
      const invoices = (await loadKFresh(NG_INVOICES_KEY).catch(() => ngInvoices)) || [];
      const inv = invoices.find(i => String(i.invNo || "") === String(order._ngInvoiceNo));
      if (!inv) throw new Error(`${order._ngInvoiceNo} was deleted. Unlink and remake it.`);
      if (String(inv.status || "draft").toLowerCase() !== "draft") throw new Error(`${order._ngInvoiceNo} is ${inv.status}; linked invoice lines are locked.`);
      const shapeTokens = await loadCustomsShapeTokens();
      const shape = order.listing_shape || stockItem.shape || "";
      const token = findShapeToken(shapeTokens, shape) || matchShapeInTitle(shapeTokens, order.listing_title || "");
      const rate = ngInvoiceRate(order, stockItem, q, draft);
      const earnedAtSave = orderEarnedValue(order);
      const shippingAtSave = Math.max(0, +draft.shipCost || +order.ship_cost || 0);
      const amountAtSave = Number((q * (rate || 0)).toFixed(2));
      const receiptId = String(etsyReceiptId(order) || "");
      const replacement = {
        id: "",
        acctDesc: customsDesc || token?.desc || "",
        customDesc: productDesc || [stockItem.material, stockItem.shape, stockItem.origin, stockItem.size].filter(Boolean).join(" · "),
        hsn: token?.hsn || "71031029",
        qty: String(q),
        unit: stockItem.unit || "pcs",
        rate: String(rate || ""),
        igst: 0,
        amt: Number((q * (rate || 0)).toFixed(2)),
        stockId: stockItem.id,
        acctStockId: "",
        ready: false,
        readyDate: "",
        _sourceOrderId: order.id,
        _etsyReceiptId: receiptId,
      };
      let matched = false, lineNo = "";
      const items = (inv.items || []).map((it, idx) => {
        const hit = String(it._sourceOrderId || "") === String(order.id) || (receiptId && String(it._etsyReceiptId || "") === receiptId);
        if (!hit) return it;
        matched = true;
        lineNo = idx + 1;
        return { ...it, ...replacement, id: it.id || uid() };
      });
      if (!matched) { items.push({ ...replacement, id: uid() }); lineNo = items.length; }
      const invoice = { ...inv, items, totalAmt: Number(items.reduce((s, it) => s + (+it.qty || 0) * (+it.rate || 0), 0).toFixed(2)), updatedAt: now() };
      await upsertItemK(NG_INVOICES_KEY, invoice, { prepend: false });
      await patchOrder(order, { _ngProductDesc: productDesc, _ngCustomsDesc: customsDesc, _ngLineNo: lineNo, _ngRate: rate, _ngAmount: amountAtSave, _ngUnit: stockItem.unit || "pcs", _ngHsn: token?.hsn || "71031029", _ngEarnedAtCreate: earnedAtSave, _ngShippingAtCreate: shippingAtSave, _ngCostMode: draft.costMode || "earned", _ngDeductedQty: q, _ngDeductedQty2: q2 || "", _ngStockId: stockItem.id });
      refreshNgInvoices();
      updNg(order, { loading: false, success: `Saved ${order._ngInvoiceNo} · ${q} ${stockItem.unit || "pcs"} at ${money(rate, "INR")}` });
      setInvoiceEdit(s => ({ ...s, [`ng:${order.id}`]: false }));
    } catch (e) {
      updNg(order, { loading: false, error: e.message || "Could not update NG invoice" });
    }
  };
  const money = (amount, currency = "INR") => {
    const sym = currency === "INR" ? "₹" : currency === "USD" ? "$" : currency === "EUR" ? "€" : currency === "GBP" ? "£" : currency === "JPY" ? "¥" : currency;
    return `${sym}${fmt(amount)}`;
  };
  const isShipped = o => !o._shipStepUndone && (["shipped", "completed", "fulfilled"].includes(String(o.status || "").toLowerCase()) || !!o.shipped_at);
  const isCancelled = o => !!o?.cancelled || ["canceled", "cancelled", "fully_refunded"].includes(String(o?.status || "").toLowerCase());
  const orderDate = o => o.date || o.created_at || new Date().toISOString().slice(0, 10);
  const orderTimeLabel = o => {
    const raw = String(o?.created_at || "").trim();
    if (!raw || /^\d{4}-\d{2}-\d{2}$/.test(raw)) return "";
    const d = new Date(raw);
    return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });
  };
  const orderDateTimeLabel = o => {
    const date = new Date(orderDate(o)).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
    const time = orderTimeLabel(o);
    return time ? `${date} · ${time}` : date;
  };
  // Cancelling keeps the order (for stats/accounting) but marks it fully refunded — not deleted.
  const cancelOrder = async order => {
    if (!window.confirm("Mark this order as cancelled and fully refunded? It stays in your records for stats and accounting, but counts as ₹0 revenue.")) return;
    const refund = +order.order_total || +order.sale_price || 0;
    await patchOrder(order, { cancelled: true, cancelled_at: now(), refunded: true, refund_amount: refund, status: "canceled" });
    showToast?.("Order marked cancelled · fully refunded");
  };
  const restoreOrder = async order => {
    await patchOrder(order, { cancelled: false, refunded: false, refund_amount: 0, cancelled_at: "", status: order.shipped_at ? "shipped" : "sold" });
    showToast?.("Order restored");
  };
  const addressLines = o => [
    o.ship_name || o.buyer_name,
    o.ship_address1,
    o.ship_address2,
    [o.ship_city, o.ship_state, o.ship_postcode].filter(Boolean).join(", "),
    o.ship_country || o.buyer_country,
    o.ship_phone ? `Phone: ${o.ship_phone}` : "",
    o.buyer_email ? `Email: ${o.buyer_email}` : "",
  ].filter(Boolean);
  const copyText = async (label, text) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(label);
      setTimeout(() => setCopied(""), 1800);
    } catch {
      setCopied("");
    }
  };
  const isEtsyOrder = o => o.platform === "etsy" || !!o.etsy_receipt_id || String(o.order_number || "").startsWith("ETSY-");
  // Atyahara Shopify orders get the same 4-step fulfilment as Etsy. etsyReceiptId falls
  // back to platform_order_id, so it doubles as the stable invoice key for these too.
  const isAtyahOrder  = o => o.platform === "shopify_aty";
  const isEbayOrder   = o => o.platform === "ebay" || String(o.order_number || "").startsWith("EBAY-");
  /* atyahara.com takes its orders through the store's checkout, so they arrive as
     "store" orders numbered ATY-2001 up. They are Atyahara's: its own invoice and
     stock, and its own name on the shipped email (ATY-2003, 25 Dec 2026). */
  const isAtySiteOrder = o => o.platform === "store" && /^ATY-/i.test(String(o.platform_order_id || o.order_number || ""));
  const isEeStoreOrder = o => o.platform === "store" && !isAtySiteOrder(o);
  /* Who bills an eartheditions.co sale: Earth Editions (USD) when it goes abroad,
     Atyahara when it is delivered in India (Sir, 26 Dec 2026: "EE india order is an
     atyahara order"). The buyer still hears from Earth Editions, where they bought. */
  const isEeIndiaOrder = o => isEeStoreOrder(o) && isIndia(o.ship_country || o.buyer_country) && !o._eeInvoiceNo;
  const isEeBilled = o => isEeStoreOrder(o) && !isEeIndiaOrder(o);
  const salesInvNo = o => isEeBilled(o) ? o._eeInvoiceNo : o._atInvoiceNo;
  /* Step 4. Atyahara now buys from Nikhil Gems in bulk (Sir, 26 Nov 2026), so an
     Atyahara sale no longer adds a line to an NG invoice: it is linked to a stock
     category and comes out of Atyahara's accounting stock. Orders already on an NG
     invoice keep it; orders Earth Editions bills keep the NG step. */
  const usesAtyStock = o => !isEeBilled(o) && !o._ngInvoiceNo;
  const stockStepDone = o => !!o._ngInvoiceNo || (usesAtyStock(o) && !!o._atStockCatId);
  const isFulfilOrder = o => isEtsyOrder(o) || isAtyahOrder(o) || isEbayOrder(o) || isEeStoreOrder(o) || isAtySiteOrder(o);
  // Marketplace label used on invoices and buyer records ("… via Etsy" / "… via eBay").
  const orderChannel  = o => isEtsyOrder(o) ? "Etsy" : isEbayOrder(o) ? "eBay" : isEeStoreOrder(o) ? "eartheditions.co" : "";
  // Per-platform step-1 wording and accent, so one set of panels serves all three.
  const shipMeta = o => isEeStoreOrder(o)
    ? { name: "eartheditions.co", color: "#2F5D50", verb: "Ship & email buyer", done: "Shipped from eartheditions.co" }
    : isAtySiteOrder(o)
    ? { name: "atyahara.com", color: PLATFORMS.find(x => x.key === "shopify_aty")?.color || "#6B3FA0", verb: "Ship & email buyer", done: "Shipped from atyahara.com" }
    : isAtyahOrder(o)
    ? { name: "Shopify", color: PLATFORMS.find(x => x.key === "shopify_aty")?.color || "#6B3FA0", verb: "Fulfil & notify buyer", done: "Fulfilled on Shopify" }
    : isEbayOrder(o)
      ? { name: "eBay", color: "#0064D2", verb: "Send to eBay & complete", done: "Shipped on eBay" }
      : { name: "Etsy", color: "#F56400", verb: "Send to Etsy & complete", done: "Shipped on Etsy" };
  const etsyReceiptId = o => o.etsy_receipt_id || o.platform_order_id || String(o.order_number || "").replace(/^ETSY-/, "").split("-")[0];
  const invoiceDraft = o => invoiceState[etsyReceiptId(o)] || { loading: false, error: "", success: "" };
  const trackingDraft = o => etsyTracking[o.id] || {
    tracking_code: o.tracking_code || o.tracking_number || "",
    carrier_name: o.carrier_name || o.shipping_carrier || "other",
    tracking_url: o.tracking_url || "",
    note_to_buyer: "",
    send_bcc: false,
    loading: false,
    error: "",
    success: "",
  };
  const updateTrackingDraft = (o, patch) => {
    setEtsyTracking(s => ({ ...s, [o.id]: { ...trackingDraft(o), ...patch } }));
  };
  // Step 1 for eBay: CompleteSale pushes tracking, marks the order shipped on eBay
  // and emails the buyer. Mirrors completeEtsyOrder; eBay orders are one row each,
  // so there are no sibling rows to update.
  const completeEbayOrder = async o => {
    const orderId = String(o.platform_order_id || "").trim() || String(o.order_number || "").replace(/^EBAY-/, "");
    const draft = trackingDraft(o);
    const trackingCode = String(draft.tracking_code || "").trim();
    const carrierName = String(draft.carrier_name || "other").trim() || "other";
    if (!orderId) { updateTrackingDraft(o, { error: "Missing eBay order id.", success: "" }); return false; }
    if (!trackingCode) { updateTrackingDraft(o, { error: "Add a tracking number first.", success: "" }); return false; }
    updateTrackingDraft(o, { loading: true, error: "", success: "" });
    try {
      const r = await fetch("/api/ebay?action=complete_sale", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ order_id: orderId, tracking_code: trackingCode, carrier_name: carrierName }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || d.ok === false) throw new Error(d.error || "Could not complete eBay order");
      await patchOrder(o, {
        status: "shipped",
        shipped_at: o.shipped_at || now(),
        tracking_code: trackingCode,
        tracking_number: trackingCode,
        carrier_name: normalizeCarrier(carrierName) || carrierName,
        ...shipCostPatch(o),
        ...(draft.tracking_url ? { tracking_url: draft.tracking_url } : {}),
        ebay_completed_at: now(),
        _shipStepUndone: false,
      });
      updateTrackingDraft(o, { loading: false, error: "", success: "Completed on eBay", tracking_code: trackingCode, carrier_name: carrierName });
      return true;
    } catch (e) {
      updateTrackingDraft(o, { loading: false, error: e.message || "Could not complete eBay order", success: "" });
      return false;
    }
  };
  const completeEtsyOrder = async o => {
    const receiptId = etsyReceiptId(o);
    const draft = trackingDraft(o);
    const trackingCode = String(draft.tracking_code || "").trim();
    const carrierName = String(draft.carrier_name || "other").trim() || "other";
    if (!receiptId) {
      updateTrackingDraft(o, { error: "Missing Etsy receipt id.", success: "" });
      return;
    }
    if (!trackingCode) {
      updateTrackingDraft(o, { error: "Add a tracking number first.", success: "" });
      return;
    }
    updateTrackingDraft(o, { loading: true, error: "", success: "" });
    try {
      const tok = await getEtsyToken(); // fresh token (refresh + Supabase fallback), not the stale localStorage one
      const ee = o.etsy_shop === "earth";
      let r = await fetch(`/api/etsy?action=add_tracking${ee ? "&shop=earth" : ""}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(tok && !ee ? { "X-Etsy-Token": tok } : {}) },
        body: JSON.stringify({ receipt_id: receiptId, tracking_code: trackingCode, carrier_name: carrierName, note_to_buyer: draft.note_to_buyer || undefined, send_bcc: !!draft.send_bcc }),
      });
      let d = await r.json().catch(() => ({}));
      if (!r.ok && tok && needsEtsyReconnect(d.fix || d.error)) {
        clearLocalEtsySession();
        r = await fetch(`/api/etsy?action=add_tracking${ee ? "&shop=earth" : ""}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ receipt_id: receiptId, tracking_code: trackingCode, carrier_name: carrierName, note_to_buyer: draft.note_to_buyer || undefined, send_bcc: !!draft.send_bcc }),
        });
        d = await r.json().catch(() => ({}));
      }
      if (!r.ok || d.ok === false) throw new Error(d.fix || d.error || "Could not complete Etsy order");
      const now = new Date().toISOString();
      const current = await loadK(ORDERS_KEY);
      const sameReceipt = x => isEtsyOrder(x) && String(etsyReceiptId(x)) === String(receiptId);
      const next = (current || orders || []).map(x => sameReceipt(x) ? {
        ...x,
        status: "shipped",
        shipped_at: x.shipped_at || now,
        tracking_code: trackingCode,
        tracking_number: trackingCode,
        carrier_name: normalizeCarrier(carrierName) || carrierName,
        ...shipCostPatch(x),
        ...(draft.tracking_url ? { tracking_url: draft.tracking_url } : {}),
        etsy_completed_at: now,
        _shipStepUndone: false,
      } : x);
      const changedOrders = next.filter(x => sameReceipt(x));
      for (const order of changedOrders) await upsertItemK(ORDERS_KEY, order, { prepend: false });
      window.dispatchEvent(new CustomEvent("ng-orders-updated", { detail: next }));
      updateTrackingDraft(o, { loading: false, error: "", success: "Completed on Etsy", tracking_code: trackingCode, carrier_name: carrierName });
      return true;
    } catch (e) {
      updateTrackingDraft(o, { loading: false, error: e.message || "Could not complete Etsy order", success: "" });
      return false;
    }
  };
  // Step 1 for Shopify stores: push a real fulfilment (with tracking) to Shopify,
  // which emails the customer, then mark the order shipped locally. Mirrors
  // completeEtsyOrder but hits the store's Admin API via our fulfill_order endpoint.
  const completeShopifyOrder = async o => {
    const draft = trackingDraft(o);
    const trackingCode = String(draft.tracking_code || "").trim();
    const carrierName  = String(draft.carrier_name || "other").trim();
    const storeKey = o.platform === "shopify_earth" ? "earth" : "atyahara";
    if (!o.platform_order_id) { updateTrackingDraft(o, { error: "Missing Shopify order id.", success: "" }); return; }
    updateTrackingDraft(o, { loading: true, error: "", success: "" });
    try {
      const creds = (await loadK(`ng-shopify-creds-${storeKey}`)) || (storeKey === "atyahara" ? await loadK("ng-shopify-creds-v1") : null);
      const body = {
        action: "fulfill_order",
        store_key: storeKey,
        order_id: o.platform_order_id,
        tracking_number: trackingCode,
        tracking_company: carrierName && carrierName !== "other" ? carrierName : "",
        tracking_url: draft.tracking_url || "",
        notify: true,
      };
      if (creds?.token && creds?.store) { body.shopStore = creds.store; body.shopToken = creds.token; }
      const r = await fetch("/api/shopify", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.success) throw new Error(d.error || "Could not fulfil on Shopify");
      const nowIso = new Date().toISOString();
      await patchOrder(o, {
        status: "shipped",
        shipped_at: o.shipped_at || nowIso,
        tracking_code: trackingCode || o.tracking_code || "",
        tracking_number: trackingCode || o.tracking_number || "",
        carrier_name: normalizeCarrier(carrierName) || carrierName,
        ...shipCostPatch(o),
        ...(draft.tracking_url ? { tracking_url: draft.tracking_url } : {}),
        _shipStepUndone: false,
      });
      updateTrackingDraft(o, { loading: false, error: "", success: d.already_fulfilled ? "Already fulfilled on Shopify" : "Fulfilled on Shopify", tracking_code: trackingCode, carrier_name: carrierName });
      return true;
    } catch (e) {
      updateTrackingDraft(o, { loading: false, error: e.message || "Could not fulfil on Shopify", success: "" });
      return false;
    }
  };
  // eartheditions.co orders: one store order, one ERP row per piece. Shipping marks the
  // store order shipped with its tracking and emails the buyer (api/mail.js order_shipped),
  // then marks every row of the order shipped here.
  const isStoreOrder = o => o.platform === "store";
  const completeStoreOrder = async o => {
    const draft = trackingDraft(o);
    const tracking = String(draft.tracking_code || "").trim();
    const carrier = String(draft.carrier_name || "").trim();
    const number = String(o.platform_order_id || "").trim();
    if (!number) { updateTrackingDraft(o, { error: "Missing store order number.", success: "" }); return false; }
    if (!tracking) { updateTrackingDraft(o, { error: "Add a tracking number first.", success: "" }); return false; }
    if (!carrier || carrier === "other") { updateTrackingDraft(o, { error: "Pick the carrier, so the buyer's tracking link works.", success: "" }); return false; }
    const trackingUrl = String(draft.tracking_url || "").trim();
    if (!/^https:\/\/\S+\.\S+/i.test(trackingUrl)) { updateTrackingDraft(o, { error: "Paste the tracking link (https://…) the buyer should open.", success: "" }); return false; }
    updateTrackingDraft(o, { loading: true, error: "", success: "" });
    try {
      const r = await fetch("/api/mail", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ template: "order_shipped", number, tracking, carrier, tracking_url: trackingUrl, note: draft.note_to_buyer || "" }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) throw new Error(d.error || `Could not ship (${r.status})`);
      const nowIso = new Date().toISOString();
      const current = await loadK(ORDERS_KEY) || [];
      const rows = current.filter(x => isStoreOrder(x) && String(x.platform_order_id) === number);
      for (const x of rows) await upsertItemK(ORDERS_KEY, {
        ...x, status: "shipped", shipped_at: x.shipped_at || nowIso,
        tracking_code: tracking, tracking_number: tracking, carrier_name: carrier,
        tracking_url: d.tracking_url || x.tracking_url || "",
        ...(d.emailed ? { buyer_notified_at: nowIso } : {}),
        ...(x.id === o.id ? shipCostPatch(o) : {}),
      }, { prepend: false });
      const fresh = await loadK(ORDERS_KEY);
      window.dispatchEvent(new CustomEvent("ng-orders-updated", { detail: fresh || current }));
      // Until Resend is set up, the same email opens as a draft in the mail app.
      if (d.notConfigured && (d.to || o.buyer_email)) {
        const first = String(o.buyer_name || "").split(" ")[0];
        const pieces = rows.map(x => x.listing_title).filter(Boolean).join(", ");
        const body = [`Hello${first ? ` ${first}` : ""},`, "", `Your order ${number} has been packed and shipped from our studio in India.`, pieces ? `In the parcel: ${pieces}.` : "",
          `Carrier: ${carrier}. Tracking number: ${tracking}. Tracking can take a day or two to show the first scan.`, d.tracking_url ? `Track your parcel: ${d.tracking_url}` : "",
          d.ddp ? "It ships DDP (Delivered Duty Paid): customs duties and import taxes are already paid, so there is nothing to pay when it reaches you." : "",
          draft.note_to_buyer || "", "", ...(isAtySiteOrder(o) ? ["For anything about your order, write to shop.atyahara@outlook.com.", "", "Atyahara", "atyahara.com"]
            : ["For any questions, please feel free to email us, or WhatsApp me personally on +91 96192 48797.", "", "Earth Editions", "eartheditions.co"])].filter((l, i, a) => l !== "" || a[i - 1] !== "").join("\n");
        window.location.href = `mailto:${d.to || o.buyer_email}?subject=${encodeURIComponent(`Your ${isAtySiteOrder(o) ? "Atyahara" : "Earth Editions"} order ${number} has shipped`)}&body=${encodeURIComponent(body)}`;
      }
      const msg = d.emailed ? `Shipped · email sent to ${d.to}`
        : d.already ? "Shipped · the buyer already has this tracking number"
        : d.notConfigured ? "Shipped · sending from the ERP isn't set up yet, so the email opened as a draft in your mail app. Press Send there."
        : `Shipped · but the email failed: ${d.error || "unknown error"}${isAtySiteOrder(o) && d.to ? ". It will be tried again by itself within 30 minutes." : ""}`;
      const good = d.emailed || d.already || d.notConfigured;
      updateTrackingDraft(o, { loading: false, error: good ? "" : msg, success: good ? msg : "", tracking_code: tracking, carrier_name: carrier });
      return true;
    } catch (e) {
      updateTrackingDraft(o, { loading: false, error: e.message || "Could not ship", success: "" });
      return false;
    }
  };
  const undoShipStep = async o => {
    if (!window.confirm("Undo step 1 locally?\n\nThis will move the fulfillment step back to Ship on Etsy. It will not undo shipment inside Etsy.")) return;
    const receiptId = etsyReceiptId(o);
    const current = await loadK(ORDERS_KEY);
    const sameReceipt = x => isEtsyOrder(x) && String(etsyReceiptId(x)) === String(receiptId);
    const next = (current || orders || []).map(x => sameReceipt(x) ? {
      ...x,
      status: x.status === "shipped" || x.status === "completed" || x.status === "fulfilled" ? "sold" : x.status,
      shipped_at: "",
      etsy_completed_at: "",
      etsy_live_is_shipped: false,
      _shipStepUndone: true,
    } : x);
    const changedOrders = next.filter(x => sameReceipt(x));
    for (const order of changedOrders) await upsertItemK(ORDERS_KEY, order, { prepend: false });
    window.dispatchEvent(new CustomEvent("ng-orders-updated", { detail: next }));
    updateTrackingDraft(o, { success: "Step 1 undone locally", error: "" });
  };
  const createAtyaharaInvoiceForOrder = async (order, invNoOverride = "", productDescOverride = "") => {
    const receiptId = String(etsyReceiptId(order) || "");
    if (!receiptId) {
      setInvoiceState(s => ({ ...s, [receiptId || order.id]: { loading: false, error: "Missing Etsy receipt id.", success: "" } }));
      return;
    }
    const lockedInv = order._atInvoiceNo ? atInvoiceForOrder(order) : null;
    if (lockedInv && String(lockedInv.status || "draft").toLowerCase() !== "draft") {
      setInvoiceState(s => ({ ...s, [receiptId]: { loading: false, error: `${lockedInv.invNo} is ${lockedInv.status}; final invoices are locked.`, success: "" } }));
      return;
    }
    setInvoiceState(s => ({ ...s, [receiptId]: { loading: true, error: "", success: "" } }));
    try {
      const samePlatform = o => isEtsyOrder(order) ? isEtsyOrder(o) : o.platform === order.platform;
      const rows = (orders || []).filter(o => samePlatform(o) && String(etsyReceiptId(o)) === receiptId);
      const sourceRows = rows.length ? rows : [order];
      const currency = sourceRows.find(o => o.currency)?.currency || order.currency || "USD";
      const productDesc = cleanInvoiceText(productDescOverride || productDescDraft[order.id] || order._atProductDesc || suggestEtsyProductDesc(order));
      const receiptSaleTotal = sourceRows.reduce((sum, row) => sum + Math.max(0, +row.sale_price || 0), 0);
      // A website order is invoiced at what the buyer paid: every piece in it, and
      // the delivery charge spread over them (order rows don't carry the charge).
      let receiptEarned = orderEarnedValue(order), delivery = 0;
      if (isStoreOrder(order)) {
        const { data: so, error: soErr } = await supabase.from("store_orders").select("shipping_cost").eq("number", receiptId).maybeSingle();
        if (soErr || !so) throw new Error(soErr?.message || `${receiptId} isn't in the store's orders`);
        delivery = +so.shipping_cost || 0;
        receiptEarned = receiptSaleTotal + delivery;
      }
      const items = sourceRows.map((row, i) => {
        // ATY invoices for Etsy orders use the net earned amount, allocated across
        // receipt lines by sale value, so the invoice matches Etsy earnings.
        const qty = Math.max(1, +row.qty || 1);
        const rowSale = Math.max(0, +row.sale_price || 0);
        const lineEarned = receiptEarned > 0
          ? Number((receiptSaleTotal > 0 ? receiptEarned * (rowSale / receiptSaleTotal) : receiptEarned / sourceRows.length).toFixed(2))
          : rowSale;
        const rate = Number((lineEarned / qty).toFixed(2));
        return {
          id: `etsy-${receiptId}-${row.etsy_transaction_id || row.listing_sku || i}`,
          desc: cleanInvoiceText(row.listing_title || `Etsy order #${receiptId}`),
          customDesc: productDesc,
          _title: row.listing_title || "",
          _shape: row.listing_shape || "",
          sku: row.listing_sku || row.etsy_transaction_id || "",
          hsn: "71031029",
          qty: String(qty),
          unit: "pcs",
          rate: String(rate),
          gst: "0",
          igst: 0,
          amt: lineEarned,
          _etsyReceiptId: receiptId,
          _etsyTransactionId: row.etsy_transaction_id || "",
          _listingId: row.listing_id || "",
          _listingImage: findOrderImage(row),
        };
      });
      const { invoice, updated } = await upsertAtyaharaInvoiceFromEtsy({
        receiptId,
        orderDate: orderDate(order),
        buyer: { name: order.buyer_name || order.ship_name || "", email: order.buyer_email || "", country: order.buyer_country || order.ship_country || "" },
        address: {
          name: order.ship_name || order.buyer_name || "",
          line1: order.ship_address1 || "",
          line2: order.ship_address2 || "",
          city: order.ship_city || "",
          state: order.ship_state || "",
          postcode: order.ship_postcode || "",
          country: order.ship_country || order.buyer_country || "",
          phone: order.ship_phone || "",
        },
        currency,
        items,
        notes: [`Created from Listing Manager ${orderChannel(order) ? `${orderChannel(order)} order` : "Atyahara order"} #${receiptId}`, delivery > 0 ? `Price includes delivery of ${money(delivery, currency)}` : ""].filter(Boolean).join("\n"),
        shippingCost: 0,
        invNoOverride,
        channel: isStoreOrder(order) ? "" : orderChannel(order),   // our own websites: plain buyer name
      });
      // The invoice covers every line of the receipt, so mark step 3 done on all
      // sibling rows — one click completes the sales invoice for the whole order.
      for (const row of sourceRows) await patchOrder(row, { _atInvoiceNo: invoice.invNo, _atInvoicedAt: now(), _atProductDesc: productDesc });
      requestAtyStockRebuild();
      // Refresh the local invoice list so the next order's suggested number increments.
      loadKFresh(AT_INVOICES_KEY).then(d => Array.isArray(d) && setAtInvoices(d)).catch(() => {});
      // Persist AI-inferred shapes back onto the order rows so the Shape field fills in
      // and the next invoice refresh reuses them without another AI call.
      try {
        const inferred = (invoice.items || []).filter(it => it._shape && it._etsyTransactionId);
        if (inferred.length) {
          const current = await loadK(ORDERS_KEY) || [];
          const byTxn = Object.fromEntries(inferred.map(it => [String(it._etsyTransactionId), it._shape]));
          const changed = current.filter(x => isEtsyOrder(x) && byTxn[String(x.etsy_transaction_id)] && !x.listing_shape)
            .map(x => ({ ...x, listing_shape: byTxn[String(x.etsy_transaction_id)] }));
          for (const rowPatch of changed) await upsertItemK(ORDERS_KEY, rowPatch, { prepend: false });
          if (changed.length) {
            const ids = new Set(changed.map(x => x.id));
            window.dispatchEvent(new CustomEvent("ng-orders-updated", { detail: current.map(x => ids.has(x.id) ? changed.find(c => c.id === x.id) : x) }));
          }
        }
      } catch {}
      setInvoiceState(s => ({ ...s, [receiptId]: { loading: false, error: "", success: `${updated ? "Updated" : "Created"} ${invoice.invNo}` } }));
    } catch (e) {
      setInvoiceState(s => ({ ...s, [receiptId]: { loading: false, error: e.message || "Could not create invoice", success: "" } }));
    }
  };
  /* ── Sold one-off: take it down elsewhere, with approval ────────────────
     A unique piece sold on one platform is still live on the others until it
     comes down. Nothing is removed automatically: this lists where it's live,
     and removes what's ticked when approved. */
  const [delistPick, setDelistPick] = useState({});
  const [eeInvBusy, setEeInvBusy] = useState({});
  const [delistBusy, setDelistBusy] = useState({});
  const soldOnKey = o => o.platform === "store" ? "store" : isEtsyOrder(o) ? (o.etsy_shop === "earth" ? "etsy_ee" : "etsy") : isEbayOrder(o) ? "ebay" : isAtyahOrder(o) ? "shopify_aty" : o.platform || "";
  const findOrderListing = o => {
    const norm = v => String(v || "").trim().toLowerCase();
    // eBay orders carry the eBay item id in listing_id and our NG-LST code in
    // listing_sku, so match those too — and ids kept after a platform was ended.
    const pid = (l, k) => [l.platforms?.[k]?.listing_id, l.platforms?.[k]?.item_id, l.platforms?.[k]?.ended_id, l.platforms?.[k]?.ended_item_id].filter(Boolean).map(String);
    const code = norm(o.listing_order_id || o.listing_sku);
    const ebayId = String(o.ebay_item_id || (isEbayOrder(o) ? o.listing_id : "") || "");
    return listings.find(l => o.listing_id && l.id === o.listing_id)
      || listings.find(l => o.etsy_listing_id && pid(l, o.etsy_shop === "earth" ? "etsy_ee" : "etsy").includes(String(o.etsy_listing_id)))
      || listings.find(l => ebayId && pid(l, "ebay").includes(ebayId))
      || listings.find(l => code && (norm(l.listing_order_id) === code || norm(l.order_id) === code || norm(l.sku) === code))
      || listings.find(l => o.listing_sku && norm(l.sku) === norm(o.listing_sku)) || null;
  };
  const liveElsewhere = (o, l) => PLATFORMS.filter(p => !p.coming && p.key !== soldOnKey(o) && l.platforms?.[p.key]?.status === "active"
    && (p.key !== "store" && p.key !== "trade" ? true : !!l.platforms?.[p.key]?.product_id));
  const renderDelist = o => {
    const l = findOrderListing(o);
    const box = { marginTop: 12, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 10, padding: 12 };
    const head = <div style={{ fontSize: 13.5, fontWeight: 850, color: C.ink }}>Take it down elsewhere</div>;
    if (!l) return <div style={box}>{head}<div style={{ fontSize: 12, color: C.inkFaint, marginTop: 4 }}>No listing linked to this order, so there's nothing to check.</div></div>;
    if (l.type === "repeatable") return <div style={box}>{head}<div style={{ fontSize: 12, color: C.inkFaint, marginTop: 4 }}>Repeatable listing — it stays up everywhere.</div></div>;
    const done = o._delisted || [];
    const live = liveElsewhere(o, l);
    const picked = delistPick[o.id] || Object.fromEntries(live.map(p => [p.key, true]));
    const chosen = live.filter(p => picked[p.key]);
    const approve = async () => {
      if (!chosen.length) return;
      if (!window.confirm(`Take "${l.title}" down from ${chosen.map(p => p.label).join(", ")}?${chosen.some(p => p.key === "store") ? "\n(The store keeps it on show, marked Sold.)" : ""}`)) return;
      setDelistBusy(s => ({ ...s, [o.id]: true }));
      const results = [];
      for (const p of chosen) {
        try { await onDelist?.(l, p.key); results.push({ key: p.key, label: p.label, ok: true }); }
        catch (e) { results.push({ key: p.key, label: p.label, ok: false, error: e.message || "failed" }); }
      }
      await patchOrder(o, { _delisted: [...done.filter(d => !results.some(r => r.key === d.key)), ...results], _delistedAt: new Date().toISOString() });
      setDelistBusy(s => ({ ...s, [o.id]: false }));
      const bad = results.filter(r => !r.ok);
      showToast?.(bad.length ? `⚠ ${bad.map(r => `${r.label}: ${r.error}`).join(" · ")}` : `✓ Taken down from ${results.map(r => r.label).join(", ")}`);
    };
    return (
      <div style={{ ...box, borderLeft: `4px solid ${live.length ? C.amber : C.green}` }}>
        {head}
        <div style={{ fontSize: 12, color: C.inkMid, marginTop: 3 }}>One of a kind, sold on {PLATFORMS.find(p => p.key === soldOnKey(o))?.label || "this platform"}.{live.length ? " It's still live on:" : ""}</div>
        {done.length > 0 && (
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 8 }}>
            {done.map(d => <span key={d.key} title={d.error || ""} style={{ fontSize: 11, fontWeight: 800, borderRadius: 6, padding: "3px 8px", background: d.ok ? C.greenBg : C.redBg, color: d.ok ? C.green : C.red }}>{d.ok ? "✓" : "⚠"} {d.label}{d.ok ? " removed" : " failed"}</span>)}
          </div>
        )}
        {live.length > 0 ? (
          <>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 8 }}>
              {live.map(p => (
                <label key={p.key} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 700, padding: "6px 10px", borderRadius: 8, border: `1px solid ${picked[p.key] ? p.color : C.border}`, background: picked[p.key] ? `${p.color}14` : C.surface, cursor: "pointer" }}>
                  <input type="checkbox" checked={!!picked[p.key]} onChange={e => setDelistPick(s => ({ ...s, [o.id]: { ...picked, [p.key]: e.target.checked } }))} />
                  {p.icon} {p.label}{p.key === "store" ? " (→ Sold)" : ""}
                </label>
              ))}
            </div>
            <button onClick={approve} disabled={!chosen.length || delistBusy[o.id]} style={{ marginTop: 10, background: C.ink, color: "#FAF0DC", border: "none", borderRadius: 8, padding: "9px 16px", fontSize: 12.5, fontWeight: 850, cursor: chosen.length ? "pointer" : "not-allowed", opacity: chosen.length ? 1 : .5 }}>
              {delistBusy[o.id] ? "Taking down…" : `Approve — take down from ${chosen.length}`}
            </button>
          </>
        ) : <div style={{ fontSize: 12, color: C.green, fontWeight: 800, marginTop: 6 }}>✓ Not live anywhere else</div>}
      </div>
    );
  };

  const findOrderImage = o => {
    if (o.listing_image || o.image || o.images?.[0]) return o.listing_image || o.image || o.images?.[0];
    const norm = v => String(v || "").trim().toLowerCase();
    const direct = listings.find(l => o.listing_id && l.id === o.listing_id);
    const byEtsy = listings.find(l => o.etsy_listing_id && String(l.platforms?.etsy?.listing_id || "") === String(o.etsy_listing_id));
    const bySku = listings.find(l => o.listing_sku && norm(l.sku) === norm(o.listing_sku));
    const byTitle = listings.find(l => o.listing_title && norm(l.title) === norm(o.listing_title));
    return (direct || byEtsy || bySku || byTitle)?.images?.[0] || "";
  };
  const etsyImageFromTxn = txn => {
    const img = txn?.image_data || {};
    return img.url_570xN || img.url_fullxfull || img.url_170x135 || img.url_75x75 || "";
  };
  const etsyEmailFromReceipt = receipt => receipt?.buyer_email || receipt?.email || receipt?.customer_email || receipt?.customer?.email || receipt?.buyer?.email || "";
  const receiptTrackingCode = receipt => receipt?.tracking_code || receipt?.tracking_number || receipt?.shipments?.[0]?.tracking_code || receipt?.shipments?.[0]?.tracking_number || "";
  const receiptCarrierName = receipt => receipt?.carrier_name || receipt?.shipping_carrier || receipt?.shipments?.[0]?.carrier_name || receipt?.shipments?.[0]?.carrier || "";
  const receiptShippedAt = receipt => {
    const shipment = receipt?.shipments?.[0] || {};
    const ts = receipt?.shipped_timestamp || receipt?.ship_date || receipt?.shipped_at ||
      shipment.shipped_timestamp || shipment.shipment_notification_timestamp || shipment.mail_date ||
      shipment.created_timestamp || shipment.created_at;
    if (!ts) return "";
    if (typeof ts === "number") return new Date(ts * 1000).toISOString();
    const d = new Date(ts);
    return Number.isNaN(d.getTime()) ? "" : d.toISOString();
  };
  const receiptIsShipped = receipt => {
    const status = String(receipt?.status || receipt?.shipping_status || "").toLowerCase();
    return !!(
      receipt?.is_shipped ||
      receipt?.was_shipped ||
      receiptTrackingCode(receipt) ||
      (receipt?.shipments || []).length ||
      ["shipped", "fulfilled", "pre_transit", "in_transit", "delivered"].includes(status)
    );
  };
  const etsyMoney = m => (m?.amount || 0) / (m?.divisor || 100);
  // Etsy reports cancellations via receipt.status = "Canceled" and/or a full refund.
  const receiptIsCancelled = receipt => {
    const status = String(receipt?.status || "").toLowerCase();
    if (["canceled", "cancelled"].includes(status)) return true;
    const grand = etsyMoney(receipt?.grandtotal);
    const refunded = (receipt?.refunds || []).reduce((s, r) => s + etsyMoney(r?.amount || r?.gross || r), 0);
    return grand > 0 && refunded >= grand - 0.01;
  };
  const etsyOrderDate = receipt => {
    const ts = receipt?.create_timestamp || receipt?.creation_tsz || receipt?.created_timestamp || receipt?.update_timestamp;
    return ts ? new Date(ts * 1000).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10);
  };
  const etsyCreatedAt = receipt => {
    const ts = receipt?.create_timestamp || receipt?.creation_tsz || receipt?.created_timestamp || receipt?.update_timestamp;
    return new Date((ts || Date.now() / 1000) * 1000).toISOString();
  };
  // Buyer-selected options (Filling, Size, …) come from the transaction's variations,
  // plus any personalization the buyer typed.
  const etsyVariations = txn => {
    const out = (txn?.variations || []).map(v => ({ name: String(v.formatted_name || v.name || "").trim(), value: String(v.formatted_value || v.value || "").trim() })).filter(v => v.name || v.value);
    const pers = String(txn?.buyer_personalization || txn?.personalization || "").trim();
    if (pers && !out.some(v => /personal/i.test(v.name))) out.push({ name: "Personalization", value: pers });
    return out;
  };
  const normalizeEtsyOrdersForERP = rawOrders => {
    const listingByEtsyId = {};
    (listings || []).forEach(l => {
      for (const k of ["etsy", "etsy_ee"]) { const id = l.platforms?.[k]?.listing_id; if (id) listingByEtsyId[String(id)] = l; }
    });
    const rows = [];
    (rawOrders || []).forEach(receipt => {
      const txns = receipt.transactions?.length ? receipt.transactions : [null];
      const shipped = receiptIsShipped(receipt);
      const cancelled = receiptIsCancelled(receipt);
      txns.forEach((txn, idx) => {
        const etsyListingId = txn?.listing_id || "";
        const linked = etsyListingId ? listingByEtsyId[String(etsyListingId)] : null;
        const currency = txn?.price?.currency_code || receipt.grandtotal?.currency_code || "USD";
        const lineMoney = etsyReceiptLineMoney(receipt, txn, txns);
        rows.push({
          id:                `etsy-${receipt.receipt_id}-${txn?.transaction_id || etsyListingId || idx}`,
          order_number:      `ETSY-${receipt.receipt_id}${txns.length > 1 ? `-${idx + 1}` : ""}`,
          listing_id:        linked?.id || "",
          listing_title:     txn?.title || linked?.title || `Etsy order #${receipt.receipt_id}`,
          listing_material:  linked?.material || "",
          listing_shape:     linked?.shape || "",
          listing_sku:       txn?.sku || linked?.sku || "",
          variations:        etsyVariations(txn),
          listing_image:     etsyImageFromTxn(txn) || linked?.images?.[0] || "",
          platform:          "etsy",
          // EarthEditions' orders are Etsy orders too; this says which shop to ship and settle them in.
          ...(receipt._shop === "earth" ? { etsy_shop: "earth" } : {}),
          platform_order_id: String(receipt.receipt_id),
          etsy_listing_id:   etsyListingId,
          etsy_receipt_id:   receipt.receipt_id,
          etsy_transaction_id: txn?.transaction_id || "",
          ship_by:           etsyShipBy(txn),
          ...lineMoney,
          currency,
          buyer_name:        receipt.name || etsyEmailFromReceipt(receipt) || "",
          buyer_country:     receipt.country_iso || "",
          buyer_email:       etsyEmailFromReceipt(receipt),
          ship_name:         receipt.name || "",
          ship_address1:     receipt.first_line || "",
          ship_address2:     receipt.second_line || "",
          ship_city:         receipt.city || "",
          ship_state:        receipt.state || "",
          ship_postcode:     receipt.zip || "",
          ship_country:      receipt.country_iso || "",
          ship_phone:        receipt.phone || receipt.formatted_phone || "",
          status:            cancelled ? "canceled" : shipped ? "shipped" : "sold",
          ...(cancelled ? { cancelled: true, refunded: true, refund_amount: lineMoney.order_total != null ? lineMoney.order_total : (lineMoney.sale_price || 0), cancelled_at: etsyCreatedAt(receipt) } : {}),
          tracking_code:     receiptTrackingCode(receipt),
          tracking_number:   receiptTrackingCode(receipt),
          carrier_name:      receiptCarrierName(receipt) || "other",
          shipped_at:        shipped ? receiptShippedAt(receipt) || new Date().toISOString() : "",
          date:              etsyOrderDate(receipt),
          notes:             receipt.message_from_buyer || "",
          created_at:        etsyCreatedAt(receipt),
          source:            "etsy-sync",
        });
      });
    });
    return rows;
  };
  const etsyOrderPatchMap = rawOrders => {
    const patches = {};
    const byReceipt = {};
    (rawOrders || []).forEach(receipt => {
      const txns = receipt.transactions?.length ? receipt.transactions : [null];
      const receiptId = String(receipt.receipt_id || "");
      const shipped = receiptIsShipped(receipt);
      const cancelled = receiptIsCancelled(receipt);
      byReceipt[receiptId] = {
        buyer_email: etsyEmailFromReceipt(receipt),
        buyer_name: receipt.name || etsyEmailFromReceipt(receipt),
        buyer_country: receipt.country_iso || "",
        ship_name: receipt.name || "",
        ship_address1: receipt.first_line || "",
        ship_address2: receipt.second_line || "",
        ship_city: receipt.city || "",
        ship_state: receipt.state || "",
        ship_postcode: receipt.zip || "",
        ship_country: receipt.country_iso || "",
        ship_phone: receipt.phone || receipt.formatted_phone || "",
        tracking_code: receiptTrackingCode(receipt),
        tracking_number: receiptTrackingCode(receipt),
        carrier_name: receiptCarrierName(receipt),
        status: cancelled ? "canceled" : shipped ? "shipped" : "sold",
        ...(cancelled ? { cancelled: true, refunded: true, cancelled_at: etsyCreatedAt(receipt) } : {}),
        shipped_at: shipped ? receiptShippedAt(receipt) || new Date().toISOString() : "",
        etsy_live_is_shipped: shipped,
        etsy_status_synced_at: new Date().toISOString(),
      };
      txns.forEach((txn, idx) => {
        const listingId = txn?.listing_id || "";
        const txnId = txn?.transaction_id || "";
        const id = `etsy-${receiptId}-${txnId || listingId || idx}`;
        patches[id] = {
          ...byReceipt[receiptId],
          ...etsyReceiptLineMoney(receipt, txn, txns),
          listing_image: etsyImageFromTxn(txn),
          variations: etsyVariations(txn),
          etsy_listing_id: listingId,
          ship_by: etsyShipBy(txn),
        };
      });
    });
    return { patches, byReceipt };
  };
  /* Fees and payouts for a set of receipts, each asked of the shop it was sold
     in. A receipt id only means something in its own shop. */
  const earningsFor = async (ids, rows, onChunk) => {
    const shopOf = new Map((rows || []).map(o => [String(o.etsy_receipt_id || o.platform_order_id || ""), o.etsy_shop === "earth" ? "earth" : "atyahara"]));
    const tok = await getEtsyToken();
    const pay = {};
    let done = 0;
    for (const shop of ["atyahara", "earth"]) {
      const mine = ids.filter(id => (shopOf.get(String(id)) || "atyahara") === shop);
      for (let i = 0; i < mine.length; i += 40) {
        const chunk = mine.slice(i, i + 40);
        const hdr = shop === "atyahara" && tok ? { "X-Etsy-Token": tok } : {};
        const r = await fetch(`/api/etsy?action=earnings&receipt_ids=${chunk.join(",")}${shop === "earth" ? "&shop=earth" : ""}&_=${Date.now()}`, { headers: hdr, cache: "no-store" });
        if (r.ok) Object.assign(pay, (await r.json())?.payments || {});
        done += chunk.length; onChunk?.(done);
      }
    }
    return pay;
  };

  const mergeEtsyBackfill = async rawOrders => {
    const { patches, byReceipt } = etsyOrderPatchMap(rawOrders);
    if (!Object.keys(patches).length && !Object.keys(byReceipt).length) return false;
    const current = await loadK(ORDERS_KEY);
    let changed = false;
    const baseOrders = current || orders || [];
    const changedRows = [];
    const nextExisting = baseOrders.map(order => {
      if (order.platform !== "etsy") return order;
      const receiptId = String(order.etsy_receipt_id || order.platform_order_id || String(order.order_number || "").replace(/^ETSY-/, "").split("-")[0]);
      const candidates = [
        order.id,
        order.etsy_transaction_id ? `etsy-${receiptId}-${order.etsy_transaction_id}` : "",
        order.etsy_listing_id ? `etsy-${receiptId}-${order.etsy_listing_id}` : "",
      ].filter(Boolean);
      const patch = candidates.map(k => patches[k]).find(Boolean) || byReceipt[receiptId];
      if (!patch) return order;
      const merged = { ...order };
      // Money fields always refresh from Etsy — older rows recorded the pre-discount
      // line price as sale_price, so filling-only-when-missing would never correct them.
      const MONEY_KEYS = ["sale_price", "list_price", "discount", "qty", "order_subtotal", "order_shipping", "order_tax", "order_total"];
      Object.entries(patch).forEach(([k, v]) => {
        if (["status", "shipped_at", "tracking_code", "tracking_number", "carrier_name", "etsy_live_is_shipped", "etsy_status_synced_at"].includes(k)) {
          if (v || k === "shipped_at") merged[k] = v;
        } else if (MONEY_KEYS.includes(k)) {
          if (v != null) merged[k] = v;
        } else if (v && !merged[k]) {
          merged[k] = v;
        }
      });
      if (!sameApartFrom(merged, order, "etsy_status_synced_at")) {
        changed = true;
        changedRows.push(merged);
      }
      return merged;
    });
    const existingIds = new Set(nextExisting.map(o => o.id));
    const additions = normalizeEtsyOrdersForERP(rawOrders).filter(o => !existingIds.has(o.id));
    if (additions.length) changed = true;
    const next = [...additions, ...nextExisting]
      .sort((a, b) => new Date(b.created_at || b.date || 0) - new Date(a.created_at || a.date || 0));
    if (changed) {
      for (const order of [...additions, ...changedRows]) await upsertItemK(ORDERS_KEY, order, { prepend: true });
      window.dispatchEvent(new CustomEvent("ng-orders-updated", { detail: next }));
    }
    return changed;
  };

  const [earnedRefreshing, setEarnedRefreshing] = useState({});
  // Force-pull the exact "you earned" for a single order from Etsy's payment ledger,
  // for when the automatic backfill ran before Etsy had posted this order's fees (they
  // settle a day or two after the sale, so fresh orders sit on the estimate until then).
  const refreshOrderEarned = async order => {
    const rid = String(order.etsy_receipt_id || order.platform_order_id || "").trim();
    if (!rid) { showToast?.("No Etsy receipt id on this order."); return; }
    setEarnedRefreshing(s => ({ ...s, [order.id]: true }));
    try {
      const p = (await earningsFor([rid], [order]))[rid];
      try { console.log(`[Etsy earnings] receipt ${rid}:`, p); } catch {}
      if (!p) { showToast?.("Etsy hasn't settled this order yet — try again in a day or two."); return; }
      const fresh = await loadK(ORDERS_KEY) || [];
      const siblings = fresh.filter(x => x.platform === "etsy" && String(x.etsy_receipt_id || x.platform_order_id) === rid);
      if (p.canceled) {
        let n = 0;
        for (const sib of siblings) if (!isCancelled(sib)) { await patchOrder(sib, { cancelled: true, refunded: true, refund_amount: +sib.order_total || +sib.sale_price || 0, cancelled_at: now(), status: "canceled" }); n++; }
        showToast?.(n ? "Order marked cancelled — refunded on Etsy." : "Already marked cancelled.");
        return;
      }
      if (!(p.net > 0)) { showToast?.(`Etsy: status "${p.status || "?"}", refunded ${money(p.refunded || 0, p.currency || order.currency)} of ${money(p.gross || 0, p.currency || order.currency)}, net ${money(p.net || 0, p.currency || order.currency)} — not settled/cancelled yet.`); return; }
      const saleSum = siblings.reduce((s, x) => s + (+x.sale_price || 0), 0);
      for (const sib of siblings) {
        const share = saleSum > 0 ? (+sib.sale_price || 0) / saleSum : 1 / Math.max(1, siblings.length);
        const derived = deriveEtsyEarnings(sib, p);
        await patchOrder(sib, {
          order_gross: derived.gross, order_fees: derived.fees, order_net: derived.net,
          fees_currency: p.currency || sib.currency,
          etsy_fees: Number(((derived.fees || 0) * share).toFixed(2)),
          etsy_net: Number(((derived.net || 0) * share).toFixed(2)),
          etsy_fee_source: derived.source || p.source || "ledger",
          etsy_processing_fee: null, etsy_transaction_fee: null,
          etsy_fee_version: 7, etsy_fee_repaired_at: new Date().toISOString(),
        });
      }
      showToast?.(`Earned updated from Etsy: ${money(p.net, p.currency || order.currency)}${p.source === "ledger" ? "" : " (payment net)"}`);
    } catch { showToast?.("Couldn't reach Etsy to refresh earnings."); }
    finally { setEarnedRefreshing(s => ({ ...s, [order.id]: false })); }
  };

  const [earnedRefreshAll, setEarnedRefreshAll] = useState(null); // null | {done,total}
  // Force-pull exact earnings for every Etsy order still on an estimate (or all of
  // them). Same ledger source and per-line split as the automatic backfill, but
  // user-triggered so orders that hadn't settled at sync time can be caught in one go.
  const refreshAllEarned = async () => {
    const all = await loadK(ORDERS_KEY) || [];
    // Every non-cancelled Etsy order — so this catches both stale earnings and a
    // cancellation that landed after the order first synced. Recent first, capped so
    // one click stays bounded.
    const targets = all.filter(o => o.platform === "etsy" && !isCancelled(o))
      .sort((a, b) => (Date.parse(b.created_at || b.date) || 0) - (Date.parse(a.created_at || a.date) || 0));
    const ids = [...new Set(targets.map(o => String(o.etsy_receipt_id || o.platform_order_id || "").trim()).filter(Boolean))].slice(0, 120);
    if (!ids.length) { showToast?.("No Etsy orders to refresh."); return; }
    setEarnedRefreshAll({ done: 0, total: ids.length });
    try {
      const pay = await earningsFor(ids, targets, done => setEarnedRefreshAll({ done, total: ids.length }));
      const fresh = await loadK(ORDERS_KEY) || [];
      let updated = 0, canceled = 0, settledRids = 0;
      for (const [rid, p] of Object.entries(pay)) {
        if (!p) continue;
        const siblings = fresh.filter(x => x.platform === "etsy" && String(x.etsy_receipt_id || x.platform_order_id) === rid);
        if (!siblings.length) continue;
        if (p.canceled) {
          for (const sib of siblings) if (!isCancelled(sib)) { await patchOrder(sib, { cancelled: true, refunded: true, refund_amount: +sib.order_total || +sib.sale_price || 0, cancelled_at: now(), status: "canceled" }); canceled++; }
          continue;
        }
        if (!(p.net > 0)) continue;
        // Only rewrite earnings on orders that don't already hold an exact figure.
        const needy = siblings.filter(sib => !hasReliableEtsyEarnings(sib));
        if (!needy.length) continue;
        settledRids++;
        const saleSum = siblings.reduce((s, x) => s + (+x.sale_price || 0), 0);
        for (const sib of needy) {
          const share = saleSum > 0 ? (+sib.sale_price || 0) / saleSum : 1 / Math.max(1, siblings.length);
          const derived = deriveEtsyEarnings(sib, p);
          await patchOrder(sib, {
            order_gross: derived.gross, order_fees: derived.fees, order_net: derived.net,
            fees_currency: p.currency || sib.currency,
            etsy_fees: Number(((derived.fees || 0) * share).toFixed(2)),
            etsy_net: Number(((derived.net || 0) * share).toFixed(2)),
            etsy_fee_source: derived.source || p.source || "ledger",
            etsy_processing_fee: null, etsy_transaction_fee: null,
            etsy_fee_version: 7, etsy_fee_repaired_at: new Date().toISOString(),
          });
          updated++;
        }
      }
      const pending = ids.filter(rid => { const p = pay[rid]; return !p || (!(p.net > 0) && !p.canceled); }).length;
      if (!updated && !canceled) { showToast?.(pending ? "Etsy hasn't settled these orders yet — try again in a day or two." : "Everything already up to date."); return; }
      showToast?.([updated ? `Earned refreshed on ${updated} order${updated === 1 ? "" : "s"}` : "", canceled ? `${canceled} marked cancelled` : "", pending > 0 ? `${pending} not settled yet` : ""].filter(Boolean).join(" · ") + ".");
    } catch { showToast?.("Couldn't reach Etsy to refresh earnings."); }
    finally { setEarnedRefreshAll(null); }
  };

  // Etsy fees & net earnings live on the payment record, not the receipt. Fetch them
  // once per receipt (they're stable after payment) and allocate to line rows by sale
  // value so per-row "earned" sums back to the receipt's net.
  const backfillEtsyFees = async receipts => {
    try {
      const current = await loadK(ORDERS_KEY) || [];
      const repairIds = current
        .filter(o => o.platform === "etsy" && !hasReliableEtsyEarnings(o))
        .map(o => String(o.etsy_receipt_id || o.platform_order_id || "").trim())
        .filter(Boolean);
      const receiptIds = (receipts || [])
        .map(r => String(r.receipt_id || "").trim())
        .filter(Boolean);
      const ids = [...new Set([...repairIds, ...receiptIds])].slice(0, 120);
      if (!ids.length) return;
      const pay = await earningsFor(ids, [...current, ...(receipts || []).map(x => ({ etsy_receipt_id: x.receipt_id, etsy_shop: x._shop }))]);
      if (!Object.keys(pay).length) return;
      const fresh = await loadK(ORDERS_KEY) || [];
      const changedRows = [];
      const next = fresh.map(o => {
        if (o.platform !== "etsy") return o;
        const rid = String(o.etsy_receipt_id || o.platform_order_id || "");
        const p = pay[rid];
        if (!p) return o;
        // Etsy reports this order refunded/cancelled — mark it (the order-list sync
        // often misses a cancellation that happened after the order first synced).
        if (p.canceled && !isCancelled(o)) {
          const merged = { ...o, cancelled: true, refunded: true, refund_amount: +o.order_total || +o.sale_price || 0, cancelled_at: now(), status: "canceled", etsy_status_synced_at: new Date().toISOString() };
          changedRows.push(merged);
          return merged;
        }
        const siblings = fresh.filter(x => x.platform === "etsy" && String(x.etsy_receipt_id || x.platform_order_id) === rid);
        const sum = siblings.reduce((s, x) => s + (+x.sale_price || 0), 0);
        const share = sum > 0 ? (+o.sale_price || 0) / sum : 1 / Math.max(1, siblings.length);
        const derived = deriveEtsyEarnings(o, p);
        const lineFees = Number(((derived.fees || 0) * share).toFixed(2));
        const lineNet = Number(((derived.net || 0) * share).toFixed(2));
        const merged = {
          ...o,
          order_gross: derived.gross,
          order_fees: derived.fees,
          order_net: derived.net,
          fees_currency: p.currency || o.currency,
          etsy_fees: lineFees,
          etsy_net: lineNet,
          etsy_fee_source: derived.source || p.source || "derived",
          etsy_processing_fee: null,
          etsy_transaction_fee: null,
          etsy_fee_version: 7,
          etsy_fee_repaired_at: new Date().toISOString(),
        };
        if (!sameApartFrom(merged, o, "etsy_fee_repaired_at")) changedRows.push(merged);
        return merged;
      });
      if (changedRows.length) {
        for (const order of changedRows) await upsertItemK(ORDERS_KEY, order, { prepend: false });
        window.dispatchEvent(new CustomEvent("ng-orders-updated", { detail: next }));
      }
    } catch {}
  };

  useEffect(() => {
    const hasEtsyOrders = (orders || []).some(o => o.platform === "etsy");
    const needsBackfill = hasEtsyOrders || (orders || []).some(o => o.platform === "etsy" && (!findOrderImage(o) || !o.buyer_email || !o.ship_address1));
    if (!needsBackfill || etsyBackfillRef.current) return;
    etsyBackfillRef.current = true;
    setEtsyBackfilling(true);
    // Incremental backfill: a full pull of all paid receipts (~37s and growing) was timing out
    // intermittently and silently dropping new orders. Default to only re-pulling receipts created
    // since our newest Etsy order (minus a buffer so recent shipping/status changes stay fresh) —
    // fast (~3s) and reliable. A full resync runs at most once a day to reconcile older orders.
    const FULL_MS = 24 * 60 * 60 * 1000, BUFFER_S = 3 * 24 * 60 * 60;
    let lastFull = 0;
    try { lastFull = +localStorage.getItem("ng-orders-etsy-fullbackfill-ts") || 0; } catch {}
    const hasBaseline = lastFull > 0;
    const newestMs = (orders || [])
      .filter(o => o.platform === "etsy")
      .reduce((m, o) => Math.max(m, Date.parse(o.created_at || o.date) || 0), 0);
    const doFull = newestMs <= 0 || (hasBaseline && (Date.now() - lastFull) >= FULL_MS);
    let url = `/api/etsy?action=orders&limit=100&enrich=true&_=${Date.now()}`;
    if (!doFull) url += `&min_created=${Math.max(0, Math.floor(newestMs / 1000) - BUFFER_S)}`;
    // Resolve a FRESH token (refresh + Supabase fallback). The old code sent the raw localStorage
    // token, which expires hourly — a stale token 401'd and silently dropped new orders until the
    // user manually reconnected Etsy.
    /* The EarthEditions shop is pulled the same way, from its own newest order;
       its server-side login needs no browser token. */
    const eeNewest = (orders || []).filter(o => o.platform === "etsy" && o.etsy_shop === "earth")
      .reduce((m, o) => Math.max(m, Date.parse(o.created_at || o.date) || 0), 0);
    let eeUrl = `/api/etsy?action=orders&shop=earth&limit=100&enrich=true&_=${Date.now()}`;
    if (!doFull && eeNewest > 0) eeUrl += `&min_created=${Math.max(0, Math.floor(eeNewest / 1000) - BUFFER_S)}`;
    getEtsyToken()
      .then(tok => fetch(url, { headers: tok ? { "X-Etsy-Token": tok } : {}, cache: "no-store" }))
      .then(r => r.ok ? r.json() : null)
      .then(d => {
        if (!d) return;
        // Record the full-resync clock on a real full pull, or to bootstrap it on first run.
        if (doFull || !hasBaseline) { try { localStorage.setItem("ng-orders-etsy-fullbackfill-ts", String(Date.now())); } catch {} }
        return mergeEtsyBackfill(d?.results || []).then(() => backfillEtsyFees(d?.results || []));
      })
      .catch(() => {})
      .then(() => fetch(eeUrl, { cache: "no-store" }))
      .then(r => r?.ok ? r.json() : null)
      .then(d => {
        const rows = (d?.results || []).map(x => ({ ...x, _shop: "earth" }));
        if (rows.length) return mergeEtsyBackfill(rows).then(() => backfillEtsyFees(rows));
      })
      .catch(() => {})
      .finally(() => setEtsyBackfilling(false));
  }, [orders, listings]);

  const orderTime = o => Date.parse(o.created_at || o.date || orderDate(o)) || 0;
  const monthKeyForOrder = o => new Date(orderTime(o) || Date.now()).toISOString().slice(0, 7);
  const monthLabelShort = key => {
    const [y, m] = String(key || "").split("-");
    if (!y || !m) return "Month";
    return new Date(+y, +m - 1, 1).toLocaleString("en-GB", { month: "short", year: "numeric" });
  };
  const dateMatches = o => {
    if (dateFilter === "all") return true;
    const d = new Date(orderTime(o));
    if (!Number.isFinite(d.getTime())) return false;
    const nowD = new Date();
    if (dateFilter === "this_year") return d.getFullYear() === nowD.getFullYear();
    if (dateFilter === "this_month") return d.getFullYear() === nowD.getFullYear() && d.getMonth() === nowD.getMonth();
    if (dateFilter === "last_month") {
      const last = new Date(nowD.getFullYear(), nowD.getMonth() - 1, 1);
      return d.getFullYear() === last.getFullYear() && d.getMonth() === last.getMonth();
    }
    if (dateFilter === "month") return monthKeyForOrder(o) === monthFilter;
    return true;
  };
  const dateFilteredOrders = (orders || []).filter(dateMatches);
  // "Due soon": overdue or due within 3 days, whatever month the order came in.
  const DUE_SOON_DAYS = 3;
  const dueSoon = o => !isCancelled(o) && !isShipped(o) && shipByDays(o) != null && shipByDays(o) <= DUE_SOON_DAYS;
  const filtered = (shipFilter === "due" ? (orders || []) : dateFilteredOrders)
    .filter(o => pFilter === "all" || (pFilter === "etsy_ee" ? o.platform === "etsy" && o.etsy_shop === "earth"
      : pFilter === "etsy" ? o.platform === "etsy" && o.etsy_shop !== "earth" : o.platform === pFilter))
    .filter(o => {
      if (shipFilter === "all") return true;
      if (shipFilter === "due") return dueSoon(o);
      if (shipFilter === "cancelled") return isCancelled(o);
      if (isCancelled(o)) return false; // cancelled orders only show under All / Cancelled
      return shipFilter === "shipped" ? isShipped(o) : !isShipped(o);
    })
    .filter(o => !search || [
      o.listing_title, o.buyer_name, o.buyer_email, o.order_number, o.platform_order_id,
      o.listing_sku, o.buyer_country, o.ship_address1, o.ship_city, o.ship_postcode,
    ]
      .join(" ").toLowerCase().includes(search.toLowerCase()))
    .sort((a, b) => shipFilter === "due" ? shipByDays(a) - shipByDays(b) : new Date(b.created_at || b.date) - new Date(a.created_at || a.date));

  /* One Etsy receipt = one parcel to one buyer, but it arrives as a row per line
     item. Group those under a single header (combined value, overall progress) so
     the list reads as orders, not fragments. Steps 1 & 3 (Shipped / Sales invoice)
     already apply receipt-wide; steps 2 & 4 (stock, NG invoice) are genuinely
     per-item, which is why members are still individually workable when expanded.
     Single-line orders render exactly as before. */
  const orderGroups = (() => {
    const byKey = new Map(); const out = [];
    for (const o of filtered) {
      const rid = isEtsyOrder(o) ? etsyReceiptId(o) : "";
      // A several-piece eartheditions.co order (EE-1003) is one parcel too.
      const key = rid ? `r:${rid}` : o.platform === "store" && o.platform_order_id ? `s:${o.platform_order_id}` : `o:${o.id}`;
      if (!byKey.has(key)) { const g = { key, orders: [] }; byKey.set(key, g); out.push(g); }
      byKey.get(key).orders.push(o);
    }
    return out;
  })();
  const groupSummary = g => {
    const first = g.orders[0] || {};
    const total = g.orders.reduce((s, o) => s + (isCancelled(o) ? 0 : +o.sale_price || 0), 0);
    const stepsDone = o => [isShipped(o), !!o.linked_stock_id, !!salesInvNo(o), stockStepDone(o)].filter(Boolean).length;
    return {
      buyer: first.buyer_name || "—",
      date: first.date || first.created_at || "",
      currency: first.currency,
      platform: first.platform,
      total,
      count: g.orders.length,
      complete: g.orders.filter(o => stepsDone(o) === 4).length,
      allShipped: g.orders.every(o => isShipped(o) || isCancelled(o)),
      cancelled: g.orders.every(isCancelled),
    };
  };
  // Flatten to render rows: a group header, plus its members only when expanded.
  const displayRows = orderGroups.flatMap(g =>
    g.orders.length === 1
      ? [{ type: "order", order: g.orders[0], key: g.orders[0].id }]
      : [
          { type: "group", g, key: g.key },
          ...(openGroups.has(g.key) ? g.orders.map(o => ({ type: "order", order: o, key: o.id, inGroup: true })) : []),
        ]
  );

  const revenueByCurrency = filtered.reduce((m, o) => {
    if (isCancelled(o)) return m; // cancelled/refunded orders don't count toward revenue
    const c = o.currency || "INR";
    m[c] = (m[c] || 0) + (+o.sale_price || 0);
    return m;
  }, {});
  const revenueLabel = Object.entries(revenueByCurrency).map(([c, v]) => money(v, c)).join(" · ") || money(0);
  const activeOrders = dateFilteredOrders.filter(o => !isCancelled(o));
  const shippedCount = activeOrders.filter(isShipped).length;
  const unshippedCount = activeOrders.length - shippedCount;
  const cancelledCount = dateFilteredOrders.filter(isCancelled).length;

  const FILTER_OPTS = [
    { key: "all",    label: "All",      icon: "📦" },
    // The old Earth Ed. Shopify shop has no orders; its chip only hid where
    // eartheditions.co orders live (EE store), so it shows only if it ever gets one.
    ...PLATFORMS.filter(p => !p.coming && (!p.legacy || (orders || []).some(o => o.platform === p.key)))
      .map(p => p.key === "store" ? { ...p, label: "EE store · eartheditions.co" } : p),
    { key: "manual", label: "Manual",   icon: "✏️", color: C.inkMid },
  ];
  const SHIP_OPTS = [
    { key:"all", label:"All", n:dateFilteredOrders.length, color:C.ink, bg:C.card },
    { key:"unshipped", label:"Unshipped", n:unshippedCount, color:C.amber, bg:C.amberBg },
    { key:"due", label:"Due soon", n:new Set((orders || []).filter(dueSoon).map(o => etsyReceiptId(o) || o.id)).size, color:C.red, bg:C.redBg },
    { key:"shipped", label:"Shipped", n:shippedCount, color:C.green, bg:C.greenBg },
    ...(cancelledCount ? [{ key:"cancelled", label:"Cancelled", n:cancelledCount, color:C.red, bg:C.redBg }] : []),
  ];
  const dateQuick = [
    ["this_month", "This month"],
    ["last_month", "Last month"],
    ["this_year", "This year"],
    ["all", "All dates"],
  ];

  return (
    <div>
      {trackingModalOrder && (() => {
        const order = trackingModalOrder;
        const draft = trackingDraft(order);
        return (
          <div onMouseDown={() => setTrackingModalOrder(null)} style={{ position: "fixed", inset: 0, zIndex: 900, display: "grid", placeItems: "center", padding: 18, background: "rgba(24,19,12,.46)" }}>
            <div onMouseDown={e => e.stopPropagation()} style={{ width: "min(100%, 520px)", background: C.surface, border: `1px solid ${C.border}`, borderRadius: 10, boxShadow: "0 24px 70px rgba(0,0,0,.24)", padding: 20 }}>
              <div style={{ display: "flex", justifyContent: "space-between", gap: 14, alignItems: "flex-start", marginBottom: 18 }}>
                <div><div style={{ fontSize: 18, fontWeight: 850, color: C.ink }}>{isAtyahOrder(order) ? "Ship & fulfil on Shopify" : `Ship on ${shipMeta(order).name}`}</div><div style={{ marginTop: 4, fontSize: 12, color: C.inkMid }}>{isAtyahOrder(order) ? "Shopify will mark this order fulfilled and email the buyer tracking." : `${shipMeta(order).name} will mark this order shipped and email the buyer.`}</div></div>
                <button onClick={() => setTrackingModalOrder(null)} aria-label="Close" style={{ border: "none", background: "transparent", color: C.inkMid, fontSize: 22, cursor: "pointer", lineHeight: 1 }}>×</button>
              </div>
              <div style={{ display: "grid", gap: 11 }}>
                <label style={{ fontSize: 11, fontWeight: 800, color: C.inkMid }}>Tracking number<input autoFocus value={draft.tracking_code} onChange={e => updateTrackingDraft(order, { tracking_code: e.target.value })} placeholder="e.g. 1234 5678 90" style={{ ...FI(), width: "100%", marginTop: 5, padding: "10px 11px" }} /></label>
                <label style={{ fontSize: 11, fontWeight: 800, color: C.inkMid }}>Carrier<select value={draft.carrier_name} onChange={e => updateTrackingDraft(order, { carrier_name: e.target.value })} style={{ ...FI(), width: "100%", marginTop: 5, padding: "10px 11px", cursor: "pointer" }}><option value="other">Other</option><option value="cirro">Cirro</option><option value="shipglobal">ShipGlobal</option><option value="dhl">DHL</option><option value="dhl-ecommerce">DHL eCommerce</option><option value="fedex">FedEx</option><option value="ups">UPS</option><option value="usps">USPS</option><option value="aramex">Aramex</option><option value="india-post">India Post</option><option value="bluedart">Blue Dart</option></select></label>
                {(() => {
                  /* What this lane has actually cost. Shown here because this is
                     the moment the courier is chosen — and because the cost box
                     below was being skipped on 97% of shipments, which is what
                     left the history too thin to learn from. */
                  const rec = recommendCarriers(orders, stock, order);
                  const cost = ngDraft(order).shipCost;
                  const verdict = costVerdict(rec, cost);
                  const toneCol = { high: C.red, low: C.amber, ok: C.green }[verdict?.tone] || C.inkFaint;
                  return (
                    <>
                      <label style={{ fontSize: 11, fontWeight: 800, color: C.inkMid }}>Shipping you paid
                        <div style={{ position: "relative" }}>
                          <input type="number" min={0} step="any" value={cost}
                            onChange={e => updNg(order, { shipCost: e.target.value })}
                            onBlur={e => saveOrderShipCost(order, e.target.value)}
                            placeholder="0"
                            style={{ ...FI(), width: "100%", marginTop: 5, padding: "10px 44px 10px 11px",
                              borderColor: cost === "" ? C.amber : (verdict?.tone === "high" ? C.red : C.border) }} />
                          <span style={{ position: "absolute", right: 11, top: "50%", transform: "translateY(-18%)", fontSize: 11, fontWeight: 800, color: C.inkFaint }}>₹</span>
                        </div>
                      </label>
                      {cost === "" && (
                        <div style={{ fontSize: 10.5, color: C.amber, fontWeight: 700, marginTop: -4 }}>
                          Worth filling in — every cost you enter sharpens the estimates below.
                        </div>
                      )}
                      {verdict && (
                        <div style={{ fontSize: 10.5, color: toneCol, fontWeight: 700, marginTop: -4 }}>
                          {verdict.tone === "high" ? "⚠ " : verdict.tone === "ok" ? "✓ " : ""}{verdict.text}
                        </div>
                      )}
                      {rec && rec.options.length > 0 && (
                        <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 8, padding: "9px 11px" }}>
                          <div style={{ fontSize: 9.5, fontWeight: 800, color: C.inkFaint, textTransform: "uppercase", letterSpacing: .6, marginBottom: 6 }}>
                            What this should cost · {rec.country}
                            {rec.kg ? ` · ${rec.kg < 1 ? Math.round(rec.kg * 1000) + "g" : rec.kg.toFixed(2) + "kg"}` : " · weight unknown"}
                          </div>
                          <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                            {rec.options.map((o, i) => (
                              <div key={o.key} style={{ display: "flex", alignItems: "baseline", gap: 8, fontSize: 11.5 }}>
                                <span style={{ fontWeight: i === 0 ? 850 : 600, color: i === 0 ? C.green : C.ink, whiteSpace: "nowrap" }}>
                                  {i === 0 ? "↓ " : ""}{o.label}
                                </span>
                                <span style={{ fontSize: 9.5, color: C.inkFaint, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                  {o.exact ? "" : "est · "}{o.basis}
                                </span>
                                <span style={{ fontWeight: 800, whiteSpace: "nowrap", color: o.exact ? C.ink : C.inkMid }}>
                                  {o.exact ? "" : "~"}₹{o.expected}
                                </span>
                              </div>
                            ))}
                          </div>
                          {rec.canRecommend && rec.saving > 0 && (
                            <div style={{ fontSize: 10.5, color: C.green, fontWeight: 750, marginTop: 7 }}>
                              {rec.best.label} looks cheapest for this parcel — about ₹{rec.saving} below the dearest option.
                            </div>
                          )}
                          {!rec.kg && (
                            <div style={{ fontSize: 10, color: C.inkFaint, marginTop: 6, lineHeight: 1.5 }}>
                              Allocate stock (step 2) and these become weight-based rather than flat averages.
                            </div>
                          )}
                        </div>
                      )}
                      {rec && rec.options.length === 0 && (
                        <div style={{ fontSize: 10.5, color: C.inkFaint, lineHeight: 1.5 }}>
                          No costed shipments yet — this one starts the history.
                        </div>
                      )}
                    </>
                  );
                })()}
                <label style={{ fontSize: 11, fontWeight: 800, color: C.inkMid }}>Tracking link <span style={{ fontWeight: 500 }}>(optional, internal reference)</span><input value={draft.tracking_url} onChange={e => updateTrackingDraft(order, { tracking_url: e.target.value })} onBlur={e => setOrderTrackingUrl(order, e.target.value)} placeholder="https://…" style={{ ...FI(), width: "100%", marginTop: 5, padding: "10px 11px" }} /></label>
                <label style={{ fontSize: 11, fontWeight: 800, color: C.inkMid }}>Note to buyer <span style={{ fontWeight: 500 }}>(optional)</span><input value={draft.note_to_buyer || ""} onChange={e => updateTrackingDraft(order, { note_to_buyer: e.target.value })} placeholder="A short shipping note" style={{ ...FI(), width: "100%", marginTop: 5, padding: "10px 11px" }} /></label>
                {isEtsyOrder(order) && <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: C.inkMid, cursor: "pointer" }}><input type="checkbox" checked={!!draft.send_bcc} onChange={e => updateTrackingDraft(order, { send_bcc: e.target.checked })} /> Send me Etsy's shipping email too</label>}
              </div>
              <div style={{ marginTop: 12, padding: "8px 10px", borderRadius: 7, background: C.card, color: C.inkMid, fontSize: 11, lineHeight: 1.45 }}>This does not buy a label or confirm a carrier scan. The tracking link above stays in this app; {shipMeta(order).name} receives the carrier and tracking number.</div>
              {draft.error && <div style={{ marginTop: 12, fontSize: 12, color: C.red, background: C.redBg, border: `1px solid ${C.red}30`, borderRadius: 7, padding: "8px 10px", display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                <span style={{ flex: 1, minWidth: 180 }}>{draft.error}</span>
                {!isAtyahOrder(order) && !isEbayOrder(order) && needsEtsyReconnect(draft.error) && <button onClick={reconnectEtsy} style={{ background: C.red, color: "#fff", border: "none", borderRadius: 6, padding: "6px 11px", fontSize: 11.5, fontWeight: 800, cursor: "pointer", whiteSpace: "nowrap" }}>🔑 Reconnect Etsy</button>}
              </div>}
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 9, marginTop: 18 }}>
                <button onClick={() => setTrackingModalOrder(null)} style={{ background: C.card, color: C.ink, border: `1px solid ${C.border}`, borderRadius: 7, padding: "9px 13px", fontSize: 12, fontWeight: 800, cursor: "pointer" }}>Cancel</button>
                <button onClick={async () => { if (await (isAtyahOrder(order) ? completeShopifyOrder(order) : isEbayOrder(order) ? completeEbayOrder(order) : completeEtsyOrder(order))) setTrackingModalOrder(null); }} disabled={!!draft.loading} style={{ background: shipMeta(order).color, color: "#fff", border: "none", borderRadius: 7, padding: "9px 14px", fontSize: 12, fontWeight: 850, cursor: draft.loading ? "wait" : "pointer", opacity: draft.loading ? .7 : 1 }}>{draft.loading ? "Sending…" : shipMeta(order).verb}</button>
              </div>
            </div>
          </div>
        );
      })()}
      {stockModalOrder && (() => {
        const order = stockModalOrder;
        const q = (stockSearch[order.id] || "").trim().toLowerCase();
        const tokens = q.split(/\s+/).filter(Boolean);
        const matches = tokens.length
          ? stock.filter(s => { const h = `${s.material || ""} ${s.desc || ""} ${s.shape || ""} ${s.sku || ""} ${s.location || ""} ${s.productType || ""}`.toLowerCase(); return tokens.every(t => h.includes(t)); })
          : stock;
        const thumb = (s, size) => s.photo
          ? <img src={s.photo} alt="" loading="lazy" style={{ width: size, height: size, objectFit: "cover", borderRadius: 8, flexShrink: 0, border: `1px solid ${C.border}` }} />
          : <div style={{ width: size, height: size, borderRadius: 8, flexShrink: 0, background: C.card, border: `1px solid ${C.border}`, display: "grid", placeItems: "center", fontSize: Math.round(size * 0.42) }}>💎</div>;
        const pick = s => { linkOrderStock(order, s.id); updNg(order, { qty: "1", qty2: "" }); setAllocEdit(m => ({ ...m, [order.id]: true })); setStockSearch(m => ({ ...m, [order.id]: "" })); setStockModalOrder(null); };
        return (
          <div onMouseDown={() => setStockModalOrder(null)} style={{ position: "fixed", inset: 0, zIndex: 950, display: "grid", placeItems: "center", padding: 18, background: "rgba(24,19,12,.46)" }}>
            <div onMouseDown={e => e.stopPropagation()} style={{ width: "min(100%, 620px)", maxHeight: "86vh", display: "flex", flexDirection: "column", background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12, boxShadow: "0 24px 70px rgba(0,0,0,.28)", overflow: "hidden" }}>
              <div style={{ padding: "18px 20px 12px", borderBottom: `1px solid ${C.border}` }}>
                <div style={{ display: "flex", justifyContent: "space-between", gap: 14, alignItems: "flex-start", marginBottom: 12 }}>
                  <div><div style={{ fontSize: 18, fontWeight: 850, color: C.ink }}>Choose stock</div><div style={{ marginTop: 3, fontSize: 12, color: C.inkMid }}>Pick the physical item that filled this order.</div></div>
                  <button onClick={() => setStockModalOrder(null)} aria-label="Close" style={{ border: "none", background: "transparent", color: C.inkMid, fontSize: 22, cursor: "pointer", lineHeight: 1 }}>×</button>
                </div>
                <input autoFocus value={stockSearch[order.id] || ""} onChange={e => setStockSearch(s => ({ ...s, [order.id]: e.target.value }))} placeholder="Search by stone, shape, SKU or location" style={{ ...FI(), width: "100%", fontSize: 14, padding: "11px 13px" }} />
              </div>
              <div style={{ overflowY: "auto", padding: 8 }}>
                {matches.length === 0
                  ? <div style={{ padding: "34px 12px", fontSize: 13, color: C.inkFaint, textAlign: "center" }}>No stock matches “{stockSearch[order.id]}”</div>
                  : matches.slice(0, 60).map(s => {
                    const out = (+s.qty || 0) <= 0;
                    return <button key={s.id} onClick={() => pick(s)} style={{ display: "flex", gap: 12, alignItems: "center", width: "100%", textAlign: "left", padding: "10px 12px", background: "transparent", border: "none", borderRadius: 9, cursor: "pointer" }}
                      onMouseEnter={e => e.currentTarget.style.background = C.card} onMouseLeave={e => e.currentTarget.style.background = "transparent"}>
                      {thumb(s, 52)}
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ fontSize: 13.5, fontWeight: 800, color: C.ink, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{s.material || s.desc || "Item"}{s.shape ? ` · ${s.shape}` : ""}</div>
                        <div style={{ fontSize: 11.5, color: C.inkMid, marginTop: 3, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{s.location ? `🗄 ${s.location} · ` : ""}{s.sku ? `${s.sku} · ` : ""}💰 {s.costPrice ? money(s.costPrice, "INR") : "cost —"}</div>
                      </div>
                      <div style={{ flexShrink: 0, textAlign: "right" }}>
                        <div style={{ fontSize: 13, fontWeight: 850, color: out ? C.red : C.green }}>{s.qty} {s.unit || "pcs"}</div>
                        {String(s.qty2 || "").trim() !== "" && <div style={{ fontSize: 10.5, color: C.inkFaint }}>{s.qty2} {s.unit2 || ""}</div>}
                      </div>
                    </button>;
                  })}
              </div>
            </div>
          </div>
        );
      })()}
      {invoiceModalOrder && (() => {
        const order = invoiceModalOrder;
        const q = invoiceModalSearch.trim().toLowerCase();
        const qTokens = q.split(/\s+/).filter(Boolean);
        const list = [...atInvoices]
          .filter(inv => { if (!qTokens.length) return true; const h = `${invNoOf(inv)} ${inv.buyerName || inv.buyer || ""} ${inv.consigneeName || ""}`.toLowerCase(); return qTokens.every(t => h.includes(t)); })
          .sort((a, b) => (b.date || "").localeCompare(a.date || ""));
        const suggested = !q ? normName(order.buyer_name) : "";
        const ranked = suggested ? [...list].sort((a, b) => (normName(b.buyerName || b.buyer) === suggested ? 1 : 0) - (normName(a.buyerName || a.buyer) === suggested ? 1 : 0)) : list;
        return (
          <div onMouseDown={() => setInvoiceModalOrder(null)} style={{ position: "fixed", inset: 0, zIndex: 950, display: "grid", placeItems: "center", padding: 18, background: "rgba(24,19,12,.46)" }}>
            <div onMouseDown={e => e.stopPropagation()} style={{ width: "min(100%, 620px)", maxHeight: "86vh", display: "flex", flexDirection: "column", background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12, boxShadow: "0 24px 70px rgba(0,0,0,.28)", overflow: "hidden" }}>
              <div style={{ padding: "18px 20px 12px", borderBottom: `1px solid ${C.border}` }}>
                <div style={{ display: "flex", justifyContent: "space-between", gap: 14, alignItems: "flex-start", marginBottom: 12 }}>
                  <div><div style={{ fontSize: 18, fontWeight: 850, color: C.ink }}>Link an existing invoice</div><div style={{ marginTop: 3, fontSize: 12, color: C.inkMid }}>Mark this order's sales invoice as already created for <b>{order.buyer_name || "this buyer"}</b>.</div></div>
                  <button onClick={() => setInvoiceModalOrder(null)} aria-label="Close" style={{ border: "none", background: "transparent", color: C.inkMid, fontSize: 22, cursor: "pointer", lineHeight: 1 }}>×</button>
                </div>
                <input autoFocus value={invoiceModalSearch} onChange={e => setInvoiceModalSearch(e.target.value)} placeholder="Search invoice no. or buyer" style={{ ...FI(), width: "100%", fontSize: 14, padding: "11px 13px" }} />
              </div>
              <div style={{ overflowY: "auto", padding: 8 }}>
                {ranked.length === 0
                  ? <div style={{ padding: "34px 12px", fontSize: 13, color: C.inkFaint, textAlign: "center" }}>No invoices found</div>
                  : ranked.slice(0, 60).map(inv => {
                    const isSuggested = suggested && normName(inv.buyerName || inv.buyer) === suggested;
                    return <button key={inv.id} onClick={() => linkOrderInvoice(order, inv)} style={{ display: "flex", gap: 12, alignItems: "center", width: "100%", textAlign: "left", padding: "10px 12px", background: "transparent", border: "none", borderRadius: 9, cursor: "pointer" }}
                      onMouseEnter={e => e.currentTarget.style.background = C.card} onMouseLeave={e => e.currentTarget.style.background = "transparent"}>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ fontSize: 13.5, fontWeight: 800, color: C.ink }}>{invNoOf(inv) || "(no number)"}{isSuggested && <span style={{ marginLeft: 8, fontSize: 10, fontWeight: 800, color: C.green, background: C.greenBg, borderRadius: 20, padding: "2px 8px" }}>likely match</span>}</div>
                        <div style={{ fontSize: 11.5, color: C.inkMid, marginTop: 3, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{inv.buyerName || inv.buyer || "Buyer"}{inv.date ? ` · ${new Date(inv.date).toLocaleDateString("en-GB")}` : ""}</div>
                      </div>
                      <div style={{ flexShrink: 0, fontSize: 12.5, fontWeight: 850, color: C.ink }}>{money(invAmt(inv), inv.currency || "INR")}</div>
                    </button>;
                  })}
              </div>
            </div>
          </div>
        );
      })()}
      {/* stats */}
      <div style={{ display: "grid", gridTemplateColumns: mob() ? "1fr 1fr" : `repeat(${hideMoney ? 3 : 4},1fr)`, gap: 10, marginBottom: 14 }}>
        {[
          { label: dateFilter === "all" ? "Total Orders" : "Orders",  val: dateFilteredOrders.length,     color: C.ink, bg: C.surface },
          { label: "Unshipped",     val: unshippedCount,    color: C.amber, bg: C.amberBg },
          { label: "Shipped",       val: shippedCount,      color: C.green, bg: C.greenBg },
          ...(hideMoney ? [] : [{ label: "Revenue",       val: revenueLabel,      color: C.blue, bg: C.blueBg }]),
        ].map(s => (
          <div key={s.label} style={{ background: s.bg, border: `1.5px solid ${C.border}`, borderRadius: 12, padding: "13px 15px", minHeight: 74 }}>
            <div style={{ fontSize: 9, color: s.color, textTransform: "uppercase", letterSpacing: .7, fontWeight: 800, marginBottom: 6 }}>{s.label}</div>
            <div style={{ fontFamily: "'Cormorant Garamond',Georgia,serif", fontSize: 24, fontWeight: 700, color: C.ink, lineHeight: 1.05 }}>{s.val}</div>
          </div>
        ))}
      </div>

      {/* filter bar */}
      <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center", marginBottom: 14 }}>
        <div style={{ display: "flex", gap: 4, alignItems: "center", flexWrap: "wrap", background: C.card, border: `1px solid ${C.border}`, borderRadius: 10, padding: 3 }}>
          {dateQuick.map(([key, label]) => {
            const on = dateFilter === key;
            return <button key={key} onClick={() => setDateFilter(key)} style={{ padding: "6px 11px", borderRadius: 8, fontSize: 12, cursor: "pointer", border: on ? `1.5px solid ${C.gold}` : "1.5px solid transparent", background: on ? C.gold + "20" : "transparent", color: on ? C.ink : C.inkMid, fontWeight: on ? 850 : 650 }}>{label}</button>;
          })}
          <label style={{ display: "flex", alignItems: "center", gap: 6, padding: "0 4px", fontSize: 11, color: dateFilter === "month" ? C.ink : C.inkMid, fontWeight: 800 }}>
            Month
            <input type="month" value={monthFilter} onChange={e => { setMonthFilter(e.target.value); setDateFilter("month"); }} style={{ ...FI(), width: 132, padding: "5px 7px", fontSize: 12, borderRadius: 7, background: dateFilter === "month" ? C.surface : C.card }} />
          </label>
          <span style={{ fontSize: 11, color: C.inkFaint, padding: "0 7px", fontWeight: 750 }}>{dateFilter === "month" ? monthLabelShort(monthFilter) : dateFilter === "all" ? "All time" : ""}</span>
        </div>
        <div style={{ display: "flex", gap: 4, background: C.card, border: `1px solid ${C.border}`, borderRadius: 10, padding: 3 }}>
          {SHIP_OPTS.map(opt => {
            const on = shipFilter === opt.key;
            return (
            <button key={opt.key} onClick={() => setShipFilter(opt.key)}
              style={{ display: "flex", alignItems: "center", gap: 6, padding: "6px 13px", borderRadius: 8, fontSize: 12, cursor: "pointer",
                border: on ? `1.5px solid ${opt.color}55` : "1.5px solid transparent",
                fontWeight: on ? 850 : 600,
                background: on ? opt.bg : "transparent",
                color: on ? opt.color : C.inkMid }}>
              {opt.label} <span style={{ fontWeight: 850, fontSize: 11, padding: "1px 7px", borderRadius: 20, background: on ? "#fff9" : C.card, color: on ? opt.color : C.inkFaint }}>{opt.n}</span>
            </button>
          ); })}
        </div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {FILTER_OPTS.map(p => (
            <button key={p.key} onClick={() => setPFilter(p.key)}
              style={{ padding: "6px 12px", borderRadius: 20, fontSize: 12, cursor: "pointer",
                fontWeight: pFilter === p.key ? 700 : 400,
                border: `1.5px solid ${pFilter === p.key ? (p.color || C.gold) : C.border}`,
                background: pFilter === p.key ? (p.color || C.gold) + "20" : C.surface,
                color: pFilter === p.key ? (p.color || C.ink) : C.inkMid }}>
              {p.icon} {p.label}
            </button>
          ))}
        </div>
        <button onClick={() => refreshAllEarned()} disabled={!!earnedRefreshAll} title="Pull Etsy's exact 'you earned' and cancellation status from Etsy for every order"
          style={{ marginLeft: "auto", background: earnedRefreshAll ? C.card : C.greenBg, color: C.green, border: `1.5px solid ${C.green}55`, borderRadius: 10, padding: "8px 13px", fontSize: 12, fontWeight: 800, cursor: earnedRefreshAll ? "wait" : "pointer", whiteSpace: "nowrap" }}>
          {earnedRefreshAll ? `Syncing… ${earnedRefreshAll.done}/${earnedRefreshAll.total}` : "↻ Sync earned & cancellations"}
        </button>
        <button onClick={reconcileInvoices} disabled={reconciling} title="Match unshipped/unlinked Etsy orders to invoices you already created in Invoicing"
          style={{ background: reconciling ? C.card : C.blueBg, color: C.blue, border: `1.5px solid ${C.blue}55`, borderRadius: 10, padding: "8px 13px", fontSize: 12, fontWeight: 800, cursor: reconciling ? "wait" : "pointer", whiteSpace: "nowrap" }}>
          {reconciling ? "Matching…" : "🔗 Link existing invoices"}
        </button>
        <input value={search} onChange={e => setSearch(e.target.value)}
          placeholder="Search buyer, email, SKU, order..."
          style={{ ...FI(), width: mob() ? "100%" : 260, fontSize: 12, padding: "8px 13px", borderRadius: 10 }} />
      </div>
      {etsyBackfilling && (
        <div style={{ marginBottom: 10, background: C.blueBg, border: `1px solid ${C.blue}25`, color: C.blue, borderRadius: 9, padding: "8px 11px", fontSize: 12, fontWeight: 700 }}>
          Refreshing Etsy order photos and contact details...
        </div>
      )}

      {/* Etsy ship-by deadlines, counted per order (receipt), not per item. */}
      {(() => {
        const due = new Map();
        for (const o of orders || []) { const d = shipByDays(o); if (d == null) continue; const k = etsyReceiptId(o) || o.id; if (!due.has(k) || d < due.get(k).d) due.set(k, { d, o }); }
        const list = [...due.values()];
        const overdue = list.filter(x => x.d < 0), today = list.filter(x => x.d === 0), tomorrow = list.filter(x => x.d === 1), soon = list.filter(x => x.d > 1 && x.d <= 3);
        if (!overdue.length && !today.length && !tomorrow.length && !soon.length) return null;
        const names = xs => xs.sort((a, b) => a.d - b.d).slice(0, 4).map(x => x.o.buyer_name || `#${etsyReceiptId(x.o)}`).join(", ") + (xs.length > 4 ? ` +${xs.length - 4}` : "");
        return (
          <div style={{ marginBottom: 10, background: overdue.length ? "#fde8e6" : "#fff3dc", border: `1px solid ${overdue.length ? "#b4231840" : "#9a5b0040"}`, borderRadius: 9, padding: "9px 12px", fontSize: 12.5, color: C.ink, display: "grid", gap: 3 }}>
            {overdue.length > 0 && <div><b style={{ color: "#b42318" }}>{overdue.length} overdue</b> — past Etsy's ship-by date: {names(overdue)}</div>}
            {today.length > 0 && <div><b style={{ color: "#9a5b00" }}>{today.length} to ship today</b> — {names(today)}</div>}
            {tomorrow.length > 0 && <div><b style={{ color: "#9a5b00" }}>{tomorrow.length} to ship tomorrow</b> — {names(tomorrow)}</div>}
            {soon.length > 0 && <div><b style={{ color: "#9a5b00" }}>{soon.length} become overdue in 2–3 days</b> — {names(soon)}</div>}
            {shipFilter !== "due" && <button onClick={() => setShipFilter("due")} style={{ justifySelf: "start", marginTop: 3, background: "none", border: "none", padding: 0, color: C.ink, fontSize: 12, fontWeight: 800, textDecoration: "underline", cursor: "pointer" }}>Show these orders, earliest deadline first</button>}
          </div>
        );
      })()}

      {/* order list */}
      {filtered.length === 0 ? (
        <div style={{ textAlign: "center", padding: "60px 0", color: C.inkFaint }}>
          <div style={{ fontSize: 36, marginBottom: 10 }}>📦</div>
          <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 6 }}>{shipFilter === "due" ? "Nothing due in the next 3 days" : "No orders yet"}</div>
          <div style={{ fontSize: 12 }}>{shipFilter === "due" ? "Unshipped Etsy orders show here before their ship-by date passes." : 'Use "Mark Sold" on any live listing to record a sale here.'}</div>
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {displayRows.map(row => {
            if (row.type === "group") {
              const g = row.g, s = groupSummary(g), open = openGroups.has(g.key);
              const gp = PLATFORMS.find(x => x.key === s.platform) || { label: "Manual", icon: "✏️", color: C.inkMid };
              const members = g.orders.filter(o => !isCancelled(o));
              const allEtsy = members.length > 0 && members.every(isEtsyOrder);
              const busy = groupBusy[g.key] || "";
              const receiptId = allEtsy ? etsyReceiptId(members[0]) : "";
              const g1 = members.length > 0 && members.every(isShipped);
              const g2 = members.length > 0 && members.every(m => m.linked_stock_id && groupAllocSaved(m));
              const g3 = members.length > 0 && members.every(m => m._atInvoiceNo);
              const g4 = members.length > 0 && members.every(stockStepDone);
              const invState = invoiceState[receiptId] || {};
              const GE = "#F56400";
              const stageIcon = done => <span style={{ width: 22, height: 22, flexShrink: 0, display: "grid", placeItems: "center", borderRadius: "50%", background: done ? C.green : C.card, color: done ? "#fff" : C.inkFaint, fontSize: 11, fontWeight: 900, border: done ? "none" : `1px solid ${C.border}` }}>{done ? "✓" : "•"}</span>;
              const stageTitle = { fontSize: 13, fontWeight: 850, color: C.ink };
              const stageNote = { fontSize: 11, color: C.inkMid, marginTop: 2, lineHeight: 1.4 };
              const gBtn = (bg, disabled) => ({ background: bg, color: "#fff", border: "none", borderRadius: 8, padding: "8px 13px", fontSize: 12, fontWeight: 850, cursor: disabled ? "wait" : "pointer", opacity: disabled ? .6 : 1, whiteSpace: "nowrap", flexShrink: 0 });
              const gGhost = { background: C.card, color: C.ink, border: `1px solid ${C.border}`, borderRadius: 8, padding: "7px 11px", fontSize: 11, fontWeight: 800, cursor: "pointer", whiteSpace: "nowrap", flexShrink: 0 };
              const gTiny = { background: C.surface, color: C.ink, border: `1px solid ${C.border}`, borderRadius: 7, padding: "5px 9px", fontSize: 10.5, fontWeight: 800, cursor: "pointer", whiteSpace: "nowrap", flexShrink: 0 };
              const gRow = { display: "flex", alignItems: "center", gap: 10, padding: "10px 0", borderTop: `1px solid ${C.border}` };
              return (
                <div key={row.key} style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <div onClick={() => setOpenGroups(prev => { const n = new Set(prev); n.has(g.key) ? n.delete(g.key) : n.add(g.key); return n; })}
                  style={{ background: C.surface, border: `1.5px solid ${open ? gp.color + "66" : C.border}`, borderRadius: 12, padding: mob() ? "11px 12px" : "12px 15px", cursor: "pointer", display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
                  <span style={{ fontSize: 13, color: C.inkFaint, transform: open ? "rotate(90deg)" : "none", transition: "transform .15s" }}>▸</span>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontSize: 13.5, fontWeight: 800, color: C.ink, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {s.buyer} <span style={{ fontWeight: 600, color: gp.color }}>· {s.count} items</span>
                    </div>
                    <div style={{ fontSize: 11, color: C.inkFaint, marginTop: 2 }}>
                      {gp.icon} {gp.label} · one order · {new Date(s.date).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}
                    </div>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                    <ShipByBadge o={[...members].filter(m => shipByDays(m) != null).sort((a, b) => shipByDays(a) - shipByDays(b))[0]} />
                    <span style={{ fontSize: 10.5, fontWeight: 800, borderRadius: 20, padding: "3px 9px", background: s.complete === s.count ? C.greenBg : C.card, color: s.complete === s.count ? C.green : C.inkMid, border: `1px solid ${s.complete === s.count ? C.green + "55" : C.border}` }}>
                      {s.complete}/{s.count} complete
                    </span>
                    {s.cancelled
                      ? <span style={{ fontSize: 10.5, fontWeight: 800, color: C.inkFaint }}>CANCELLED</span>
                      : s.allShipped && <span style={{ fontSize: 10.5, fontWeight: 800, color: C.green }}>SHIPPED</span>}
                    {!hideMoney && <div style={{ fontSize: 15, fontWeight: 850, color: s.cancelled ? C.inkFaint : C.green, textDecoration: s.cancelled ? "line-through" : "none" }}>
                      {money(s.total, s.currency)}
                    </div>}
                  </div>
                  <div style={{ width: "100%", fontSize: 11, color: C.inkFaint }}>
                    {open ? (allEtsy ? "Fulfil the whole order once below — or open an item to work it individually." : "Tap to collapse — items below are worked individually.") : "Tap to open the individual items."}
                  </div>
                </div>
                {open && allEtsy && !s.cancelled && (
                  <div style={{ marginLeft: mob() ? 10 : 26, background: C.surface, border: `1.5px solid ${GE}44`, borderLeft: `4px solid ${g1 && g2 && g3 && g4 ? C.green : GE}`, borderRadius: 12, padding: mob() ? "10px 12px" : "12px 15px" }}>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, marginBottom: 4 }}>
                      <span style={{ fontSize: 10, fontWeight: 800, textTransform: "uppercase", letterSpacing: .7, color: C.inkFaint }}>Fulfil whole order at once · receipt #{receiptId}</span>
                      <span style={{ fontSize: 11, fontWeight: 850, color: g1 && g2 && g3 && g4 ? C.green : C.inkMid }}>{[g1, g2, g3, g4].filter(Boolean).length} of 4 done</span>
                    </div>
                    {/* 1 · Ship once */}
                    <div style={{ ...gRow, borderTop: "none" }}>
                      {stageIcon(g1)}
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={stageTitle}>1 · Ship once on Etsy</div>
                        <div style={stageNote}>{g1 ? `Shipped · ${members[0].tracking_code || members[0].tracking_number || "tracking sent"} — all ${members.length} items marked.` : "One tracking number marks the entire receipt shipped and emails the buyer."}</div>
                      </div>
                      <button onClick={() => setTrackingModalOrder(members.find(m => !isShipped(m)) || members[0])} style={g1 ? gGhost : gBtn(GE)}>{g1 ? "Update tracking" : "Add tracking & ship all"}</button>
                    </div>
                    {/* 2 · Deduct stock for every item */}
                    <div style={{ ...gRow, alignItems: "flex-start" }}>
                      {stageIcon(g2)}
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={stageTitle}>2 · Deduct stock — all items in one place</div>
                        <div style={stageNote}>Pick the stock each item came from and how much it used, then save once.</div>
                        <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 8 }}>
                          {members.map(m => {
                            const linked = stock.find(x => x.id === m.linked_stock_id);
                            const saved = groupAllocSaved(m);
                            const editable = linked && (!saved || allocEdit[m.id]);
                            const img = findOrderImage(m);
                            const draft = ngDraft(m);
                            return (
                              <div key={m.id} style={{ display: "flex", alignItems: "center", gap: 8, background: C.bg, border: `1px solid ${saved ? C.green + "55" : C.border}`, borderRadius: 8, padding: "6px 8px", flexWrap: "wrap" }}>
                                {img ? <img src={img} alt="" loading="lazy" style={{ width: 30, height: 30, borderRadius: 6, objectFit: "cover", border: `1px solid ${C.border}`, flexShrink: 0 }} /> : <span style={{ width: 30, height: 30, borderRadius: 6, background: C.card, display: "grid", placeItems: "center", flexShrink: 0, fontSize: 13 }}>💎</span>}
                                <div style={{ minWidth: 0, flex: "1 1 160px" }}>
                                  <div style={{ fontSize: 11.5, fontWeight: 800, color: C.ink, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{m.listing_title || m.order_number}</div>
                                  <div style={{ fontSize: 10, color: linked ? C.inkMid : C.amber, fontWeight: linked ? 500 : 750, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                    {linked ? `${linked.material || linked.desc || "Stock"}${linked.shape ? ` · ${linked.shape}` : ""} · ${linked.qty} ${linked.unit || "pcs"} left` : "No stock linked yet"}
                                  </div>
                                </div>
                                {editable && (
                                  <div style={{ position: "relative", flexShrink: 0 }}>
                                    <input type="number" min={0} step="any" value={draft.qty} onChange={e => updNg(m, { qty: e.target.value })} placeholder="Qty" style={{ ...FI(), width: 96, fontSize: 12, padding: "6px 34px 6px 8px", borderRadius: 7 }} />
                                    <span style={{ position: "absolute", right: 8, top: "50%", transform: "translateY(-50%)", fontSize: 10, fontWeight: 800, color: C.inkFaint }}>{linked.unit || "pcs"}</span>
                                  </div>
                                )}
                                {saved && !allocEdit[m.id] && <span style={{ fontSize: 10.5, fontWeight: 800, color: C.green, whiteSpace: "nowrap" }}>✓ −{m._ngAllocatedQty || m._ngDeductedQty} {linked?.unit || "pcs"}</span>}
                                <button onClick={() => { setStockSearch(x => ({ ...x, [m.id]: "" })); setStockModalOrder(m); }} style={gTiny}>{linked ? "Change" : "Pick stock"}</button>
                                {saved && !allocEdit[m.id] && <button onClick={() => setAllocEdit(x => ({ ...x, [m.id]: true }))} style={gTiny}>Edit qty</button>}
                                {draft.error && <span style={{ fontSize: 10, color: C.red, fontWeight: 700, flexBasis: "100%" }}>{draft.error}</span>}
                              </div>
                            );
                          })}
                        </div>
                        {!g2 && <button disabled={busy === "alloc"} onClick={() => groupSaveAllocations(g)} style={{ ...gBtn(C.green, busy === "alloc"), marginTop: 8 }}>{busy === "alloc" ? "Saving…" : "Save all & deduct stock"}</button>}
                      </div>
                    </div>
                    {/* 3 · One sales invoice */}
                    <div style={gRow}>
                      {stageIcon(g3)}
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={stageTitle}>3 · One sales invoice for all {members.length} items</div>
                        <div style={{ ...stageNote, ...(invState.error ? { color: C.red, fontWeight: 700 } : {}) }}>
                          {invState.error || (g3 ? `Atyahara invoice ${members[0]._atInvoiceNo} bills the buyer for every item.` : "Creates a single Atyahara invoice with one line per item.")}
                        </div>
                      </div>
                      {g3
                        ? <button onClick={() => onViewInvoicePdf?.({ company: "at", invNo: members[0]._atInvoiceNo, receiptId })} style={gGhost}>View PDF</button>
                        : <button disabled={!!invState.loading} onClick={() => createAtyaharaInvoiceForOrder(members[0])} style={gBtn(C.green, !!invState.loading)}>{invState.loading ? "Creating…" : "Create sales invoice"}</button>}
                    </div>
                    {/* 4 · Stock category for each item (Atyahara buys in bulk now) */}
                    {members.some(usesAtyStock) ? (
                    <div style={gRow}>
                      {stageIcon(g4)}
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={stageTitle}>4 · Take the items out of Atyahara stock</div>
                        <div style={stageNote}>{g4 ? members.map(m => m._atStockCat || m._ngInvoiceNo).filter(Boolean).filter((x, i, a) => a.indexOf(x) === i).join(" · ") : g3 ? "Links each item to its stock category, suggested from the invoice. Change one from the item's own step 4." : "Create the sales invoice first."}</div>
                      </div>
                      {!g4 && <button disabled={busy === "stock" || !g3} onClick={() => groupLinkStock(g)} style={gBtn(C.green, busy === "stock" || !g3)}>{busy === "stock" ? "Linking…" : "Link all to stock"}</button>}
                    </div>
                    ) : (
                    <div style={gRow}>
                      {stageIcon(g4)}
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={stageTitle}>4 · One NG invoice — all items at cost</div>
                        <div style={stageNote}>{g4 ? `All items on ${members[0]._ngInvoiceNo}.` : g2 ? "Adds one line per item to the same NG inter-company invoice." : "Finish step 2 first — each item needs its stock allocation."}</div>
                      </div>
                      {!g4 && <button disabled={busy === "ng" || !g2} onClick={() => groupCreateNgInvoice(g)} style={gBtn(C.green, busy === "ng" || !g2)}>{busy === "ng" ? "Adding…" : "Add all to NG invoice"}</button>}
                    </div>
                    )}
                  </div>
                )}
                </div>
              );
            }
            const order = row.order;
            const p = isAtySiteOrder(order) ? { ...PLATFORMS.find(x => x.key === "shopify_aty"), label: /EXPRESS DELIVERY: ₹/.test(order.notes || "") ? "atyahara.com · ⚡ EXPRESS" : "atyahara.com" } : PLATFORMS.find(x => x.key === order.platform) || { label: "Manual", icon: "✏️", color: C.inkMid };
            const isExp = expanded === order.id;
            const shipped = isShipped(order);
            const cancelled = isCancelled(order);
            const status = cancelled ? "cancelled" : shipped ? "shipped" : "unshipped";
            // Fulfilment step the panels show. Auto-advances to the first incomplete step,
            // but the stepper lets the user click any step to open it (nothing is blocked).
            const etsyDone = [shipped, !!order.linked_stock_id, !!salesInvNo(order), stockStepDone(order)];
            const etsyFirstOpen = etsyDone.findIndex(d => !d);
            const selStep = stepSel[order.id] != null ? stepSel[order.id] : (etsyFirstOpen === -1 ? 3 : etsyFirstOpen);
            const addr = addressLines(order);
            const copyAddress = addr.join("\n");
            const image = findOrderImage(order);
            return (
              <div key={order.id}
                style={{ background: C.surface, border: `1.5px solid ${isExp ? p.color || C.gold : C.border}`, borderRadius: 12, overflow: "hidden", boxShadow: isExp ? "0 8px 28px rgba(0,0,0,.08)" : "0 1px 5px rgba(0,0,0,.04)",
                  // Members of a grouped receipt sit indented under their header.
                  ...(row.inGroup ? { marginLeft: mob() ? 10 : 26, borderLeft: `3px solid ${(p.color || C.gold) + "55"}` } : {}) }}>
                {/* row */}
                <div style={{
                  display: "grid",
                  gridTemplateColumns: mob() ? "54px minmax(0,1fr)" : "58px minmax(280px,2fr) minmax(120px,.6fr) 120px",
                  gap: mob() ? 10 : 14,
                  alignItems: "center",
                  padding: mob() ? 10 : "9px 12px",
                  cursor: "pointer",
                }}
                  onClick={() => setExpanded(isExp ? null : order.id)}>
                  <div style={{ width: 54, height: 54, borderRadius: 9, overflow: "hidden",
                    background: C.card, flexShrink: 0, border: `1px solid ${C.border}` }}>
                    {image
                      ? <img src={image} alt="" loading="eager" decoding="async" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                      : <div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 22 }}>💎</div>}
                  </div>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ display: "flex", gap: 8, alignItems: "baseline", flexWrap: "wrap", marginBottom: 4 }}>
                      <span style={{ fontSize: 11, fontWeight: 800, fontFamily: "monospace", color: p.color || C.gold }}>{order.order_number}</span>
                      <span style={{ fontSize: 14, fontWeight: 750, color: C.ink, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>
                        {order.listing_title}
                      </span>
                      {+order.qty > 1 && <span style={{ flexShrink: 0, fontSize: 11, fontWeight: 850, color: p.color || C.gold, background: (p.color || C.gold) + "1e", borderRadius: 6, padding: "1px 7px" }}>× {order.qty}</span>}
                    </div>
                    <div style={{ fontSize: 11, color: C.inkFaint, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {[order.buyer_name, order.buyer_email, order.listing_sku || order.etsy_transaction_id || order.platform_order_id]
                        .filter(Boolean).join(" · ")}
                    </div>
                    {(order.variations || []).filter(v => v && v.value).length > 0 && (
                      <div style={{ fontSize: 11, color: C.inkMid, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", marginTop: 2 }}>
                        {(order.variations || []).filter(v => v && v.value).map(v => `${v.name ? v.name + ": " : ""}${v.value}`).join(" · ")}
                      </div>
                    )}
                    {isFulfilOrder(order) && !cancelled && (() => {
                      const steps = [
                        ["🚚", `Shipped on ${shipMeta(order).name}`, shipped],
                        ["📦", "Stock allocated", !!order.linked_stock_id],
                        ["🧾", "Sales invoice", !!salesInvNo(order)],
                        [usesAtyStock(order) ? "📒" : "🏷️", usesAtyStock(order) ? "Stock category" : "NG invoice", stockStepDone(order)],
                      ];
                      const doneN = steps.filter(s => s[2]).length;
                      return (
                        <div style={{ display: "flex", alignItems: "center", gap: 5, marginTop: 6 }}>
                          {steps.map(([icon, label, done], i) => (
                            <span key={i} title={`${i + 1}. ${label} — ${done ? "done" : "pending"}`} style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: 21, height: 21, borderRadius: 6, fontSize: 11, lineHeight: 1, background: done ? C.greenBg : C.card, border: `1px solid ${done ? C.green : C.border}`, opacity: done ? 1 : .5, filter: done ? "none" : "grayscale(1)" }}>{icon}</span>
                          ))}
                          <span style={{ fontSize: 9, fontWeight: 850, color: doneN === 4 ? C.green : C.inkFaint, marginLeft: 3, letterSpacing: .3 }}>{doneN === 4 ? "DONE" : `${doneN}/4`}</span>
                        </div>
                      );
                    })()}
                  </div>
                  <div style={{ display: mob() ? "none" : "block" }}>
                    <div style={{ fontSize: 11, color: p.color, fontWeight: 750 }}>{p.icon} {p.label}</div>
                    <div style={{ fontSize: 11, color: C.inkFaint, marginTop: 2 }}>{orderDateTimeLabel(order)}</div>
                  </div>
                  <div style={{ textAlign: mob() ? "left" : "right", gridColumn: mob() ? "2 / 3" : "auto" }}>
                    {!hideMoney && <div style={{ fontSize: 16, fontWeight: 850, color: cancelled ? C.inkFaint : C.green, textDecoration: cancelled ? "line-through" : "none" }}>{money(order.sale_price, order.currency)}</div>}
                    <div style={{ marginTop: 3, display: "flex", gap: 6, justifyContent: mob() ? "flex-start" : "flex-end", alignItems: "center", flexWrap: "wrap" }}><ShipByBadge o={order} /><StatusPill status={status} /></div>
                  </div>
                </div>

                {/* expanded detail */}
                {isExp && (
                  <div style={{ borderTop: `1px solid ${C.border}`, padding: "13px 14px", background: C.bg }}>
                    {cancelled && (
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap", background: C.redBg, border: `1.5px solid ${C.red}`, borderRadius: 10, padding: "12px 14px", marginBottom: 12 }}>
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontSize: 14, fontWeight: 850, color: C.red }}>Cancelled · fully refunded</div>
                          <div style={{ fontSize: 12, color: C.inkMid, marginTop: 2 }}>Refunded {money(order.refund_amount != null ? order.refund_amount : (order.order_total || order.sale_price), order.currency)}{order.cancelled_at ? ` · ${new Date(order.cancelled_at).toLocaleDateString("en-GB")}` : ""}. Kept for records; counts as ₹0 revenue.</div>
                        </div>
                        <button onClick={() => restoreOrder(order)} style={{ flexShrink: 0, background: C.surface, color: C.ink, border: `1px solid ${C.border}`, borderRadius: 8, padding: "8px 13px", fontSize: 12, fontWeight: 800, cursor: "pointer" }}>Restore order</button>
                      </div>
                    )}
                    {!cancelled && isFulfilOrder(order) && (
                      (() => {
                        const ETSY = shipMeta(order).color;
                        const stages = [
                          [`Ship on ${shipMeta(order).name}`, "Send carrier + tracking", shipped],
                          ["Allocate stock", "Choose item & quantity", !!order.linked_stock_id],
                          ["Sales invoice", isEeBilled(order) ? "Earth Editions invoice (USD)" : isEeIndiaOrder(order) ? "Atyahara invoice (India sale)" : orderChannel(order) ? `Invoice the ${orderChannel(order)} buyer` : "Invoice the buyer", !!salesInvNo(order)],
                          usesAtyStock(order) ? ["Stock category", "Take it out of Atyahara stock", stockStepDone(order)] : ["NG invoice", "Record stock at cost", !!order._ngInvoiceNo],
                        ];
                        const firstOpen = stages.findIndex(stage => !stage[2]);
                        const activeIndex = firstOpen === -1 ? stages.length - 1 : firstOpen;
                        const doneCount = stages.filter(stage => stage[2]).length;
                        const allDone = doneCount === stages.length;
                        const sel = stepSel[order.id] != null ? stepSel[order.id] : activeIndex;
                        const pct = Math.round((doneCount / stages.length) * 100);
                        return <div style={{ marginBottom: 14 }}>
                          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
                            <span style={{ fontSize: 10, fontWeight: 800, textTransform: "uppercase", letterSpacing: .7, color: C.inkFaint }}>Fulfilment</span>
                            <span style={{ fontSize: 11, fontWeight: 850, color: allDone ? C.green : C.inkMid }}>{allDone ? "✓ Complete" : `${doneCount} of ${stages.length} done`}</span>
                          </div>
                          {/* segmented progress bar */}
                          <div style={{ display: "grid", gridTemplateColumns: `repeat(${stages.length}, 1fr)`, gap: 4, marginBottom: 12 }}>
                            {stages.map(([label], index) => (
                              <div key={label} style={{ height: 6, borderRadius: 4, background: stages[index][2] ? C.green : index === activeIndex && !allDone ? ETSY : C.border, opacity: stages[index][2] || (index === activeIndex && !allDone) ? 1 : .5, transition: "background .2s" }} />
                            ))}
                          </div>
                          <div style={{ display: "grid", gridTemplateColumns: mob() ? "1fr 1fr" : "repeat(4, minmax(0, 1fr))", gap: 8 }}>
                            {stages.map(([label, note, complete], index) => {
                              const selected = index === sel;
                              const accent = complete ? C.green : index === activeIndex ? ETSY : C.border;
                              return <button key={label} onClick={() => setStepSel(s => ({ ...s, [order.id]: index }))} style={{ textAlign: "left", cursor: "pointer", fontFamily: "inherit", minWidth: 0, padding: "10px 11px", borderRadius: 10, background: selected ? C.surface : complete ? C.greenBg : C.bg, border: `1.5px solid ${selected ? accent : complete ? C.green + "66" : C.border}`, boxShadow: selected ? `0 0 0 3px ${accent}22` : "none", opacity: complete || selected || index === activeIndex ? 1 : .62, transition: "box-shadow .15s, border-color .15s" }}>
                                <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                                  <span style={{ width: 22, height: 22, flexShrink: 0, display: "grid", placeItems: "center", borderRadius: "50%", background: complete ? C.green : index === activeIndex ? ETSY : C.card, color: complete || index === activeIndex ? "#fff" : C.inkFaint, fontSize: 11, fontWeight: 900 }}>{complete ? "✓" : index + 1}</span>
                                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 12.5, fontWeight: 850, color: C.ink }}>{label}</span>
                                </div>
                                <div style={{ marginTop: 6, fontSize: 10.5, color: C.inkMid, lineHeight: 1.3 }}>{note}</div>
                              </button>;
                            })}
                          </div>
                        </div>;
                      })()
                    )}
                    {!cancelled && isStoreOrder(order) && selStep === 0 && (() => {
                      const d = trackingDraft(order);
                      const inp = { ...FI(), width: "100%", fontSize: 13, padding: "8px 10px", marginTop: 4 };
                      const lbl = { fontSize: 11, fontWeight: 800, color: C.inkMid, minWidth: 150, flex: 1 };
                      const done = shipped && (order.tracking_code || order.tracking_number);
                      return (
                        <div style={{ background: C.surface, border: `1.5px solid ${done ? C.green : C.ink}`, borderLeft: `4px solid ${done ? C.green : C.ink}`, borderRadius: 10, padding: 14, marginBottom: 10 }}>
                          <div style={{ display: "flex", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
                            <div style={{ minWidth: 0 }}>
                              <div style={{ fontSize: 15, fontWeight: 850, color: C.ink }}>{done ? "Shipped" : `Ship this ${shipMeta(order).name} order`}</div>
                              <div style={{ fontSize: 12, color: C.inkMid, marginTop: 3, lineHeight: 1.4 }}>
                                {done ? `${order.carrier_name || ""} ${order.tracking_code || order.tracking_number}${order.buyer_notified_at ? ` · buyer emailed ${new Date(order.buyer_notified_at).toLocaleDateString("en-GB")}` : " · buyer not emailed yet"}`
                                  : `Add the carrier, tracking number and tracking link. Every piece of ${order.platform_order_id} is marked shipped and ${order.buyer_email || "the buyer"} gets a shipped email with that link.`}
                              </div>
                            </div>
                            <div style={{ fontSize: 11, color: C.inkFaint, fontWeight: 700, whiteSpace: "nowrap" }}>{order.platform_order_id}</div>
                          </div>
                          <div style={{ display: "flex", gap: 8, alignItems: "flex-end", flexWrap: "wrap", marginTop: 12 }}>
                            <label style={lbl}>Carrier
                              <select value={d.carrier_name === "other" ? "" : d.carrier_name} onChange={e => updateTrackingDraft(order, { carrier_name: e.target.value })} style={{ ...inp, cursor: "pointer" }}>
                                <option value="">Pick…</option>
                                {(isAtySiteOrder(order) || isEeIndiaOrder(order) ? ["Delhivery", "Blue Dart", "DTDC", "Xpressbees", "Ekart", "India Post", "Other"] : ["India Post", "USPS", "DHL", "FedEx", "UPS", "Aramex", "Other"]).map(c => <option key={c} value={c}>{c}</option>)}
                              </select>
                            </label>
                            <label style={lbl}>Tracking number
                              <input value={d.tracking_code} onChange={e => updateTrackingDraft(order, { tracking_code: e.target.value })} placeholder="e.g. LX123456789IN" style={inp} />
                            </label>
                            <label style={{ ...lbl, flex: 2 }}>Tracking link
                              <input value={d.tracking_url || ""} onChange={e => updateTrackingDraft(order, { tracking_url: e.target.value })} placeholder="https://… (the page the buyer opens)" style={inp} />
                            </label>
                            <label style={{ ...lbl, flex: 2 }}>Note to buyer <span style={{ fontWeight: 500 }}>(optional)</span>
                              <input value={d.note_to_buyer || ""} onChange={e => updateTrackingDraft(order, { note_to_buyer: e.target.value })} placeholder="A short line for the email" style={inp} />
                            </label>
                            <button onClick={() => completeStoreOrder(order)} disabled={!!d.loading}
                              style={{ background: C.ink, color: "#fff", border: "none", borderRadius: 8, padding: "10px 16px", fontSize: 12.5, fontWeight: 850, cursor: d.loading ? "wait" : "pointer", opacity: d.loading ? .7 : 1, whiteSpace: "nowrap" }}>
                              {d.loading ? "Sending…" : done ? "Update & re-email" : "Ship & email buyer"}
                            </button>
                          </div>
                          {d.error && <div style={{ marginTop: 10, fontSize: 12, color: C.red, background: C.redBg, border: `1px solid ${C.red}30`, borderRadius: 7, padding: "8px 10px" }}>{d.error}</div>}
                          {d.success && <div style={{ marginTop: 10, fontSize: 12, color: C.green, background: C.greenBg, border: `1px solid ${C.green}30`, borderRadius: 7, padding: "8px 10px" }}>✓ {d.success}</div>}
                          {/^https?:\/\//i.test(order.tracking_url || "") && <a href={order.tracking_url} target="_blank" rel="noopener noreferrer" style={{ display: "inline-block", marginTop: 8, color: C.blue, fontSize: 12, fontWeight: 750, textDecoration: "none" }}>Open tracking link ↗</a>}
                        </div>
                      );
                    })()}
                    {!cancelled && isEeStoreOrder(order) && <div style={{ marginBottom: 12 }}>{renderDelist(order)}</div>}
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
                      {!cancelled ? <button onClick={() => cancelOrder(order)} style={{ border: "none", background: "transparent", color: C.red, fontSize: 11, fontWeight: 800, cursor: "pointer", padding: 0 }}>Cancel order</button> : <span />}
                      <button onClick={() => setDetailsOpen(s => ({ ...s, [order.id]: !s[order.id] }))} style={{ border: "none", background: "transparent", color: C.inkMid, fontSize: 11, fontWeight: 750, cursor: "pointer", padding: 0 }}>{detailsOpen[order.id] ? "Hide order details" : "Order details"}</button>
                    </div>
                    {detailsOpen[order.id] && <div style={{ display: "grid", gridTemplateColumns: mob() ? "1fr" : "1fr 1fr", gap: 10, marginBottom: 10 }}>
                      <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 10, padding: 12 }}>
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, marginBottom: 8 }}>
                          <div style={{ fontSize: 9, fontWeight: 800, textTransform: "uppercase", letterSpacing: .6, color: C.inkFaint }}>Ship To</div>
                          <button onClick={() => copyText(`address-${order.id}`, copyAddress)}
                            disabled={!copyAddress}
                            style={{ background: copied === `address-${order.id}` ? C.green : C.card, border: `1px solid ${copied === `address-${order.id}` ? C.green : C.border}`, borderRadius: 7, padding: "5px 9px", fontSize: 11, fontWeight: 750, color: copied === `address-${order.id}` ? "#fff" : C.ink, cursor: copyAddress ? "pointer" : "not-allowed" }}>
                            {copied === `address-${order.id}` ? "Copied" : "Copy Address"}
                          </button>
                        </div>
                        <div style={{ whiteSpace: "pre-line", fontSize: 13, color: C.ink, lineHeight: 1.55, minHeight: 44 }}>
                          {copyAddress || "No shipping address stored yet"}
                        </div>
                      </div>
                      <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 10, padding: 12 }}>
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, marginBottom: 8 }}>
                          <div style={{ fontSize: 9, fontWeight: 800, textTransform: "uppercase", letterSpacing: .6, color: C.inkFaint }}>Buyer Contact</div>
                          {order.buyer_email && (
                            <button onClick={() => copyText(`email-${order.id}`, order.buyer_email || "")}
                              style={{ background: copied === `email-${order.id}` ? C.green : C.card, border: `1px solid ${copied === `email-${order.id}` ? C.green : C.border}`, borderRadius: 7, padding: "5px 9px", fontSize: 11, fontWeight: 750, color: copied === `email-${order.id}` ? "#fff" : C.ink, cursor: "pointer" }}>
                              {copied === `email-${order.id}` ? "Copied" : "Copy Email"}
                            </button>
                          )}
                        </div>
                        <div style={{ fontSize: 13, color: C.ink, lineHeight: 1.55 }}>
                          <div style={{ fontWeight: 750 }}>{order.buyer_name || "No buyer name"}</div>
                          {order.buyer_email && <div>{order.buyer_email}</div>}
                          {order.ship_phone && <div>{order.ship_phone}</div>}
                        </div>
                      </div>
                    </div>}
                    {!cancelled && isEtsyOrder(order) && selStep === 0 && (
                      <div style={{ background: C.surface, border: `1.5px solid ${shipped ? C.green : "#F56400"}`, borderLeft: `4px solid ${shipped ? C.green : "#F56400"}`, borderRadius: 10, padding: 14, marginBottom: 10 }}>
                        <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: 15, fontWeight: 850, color: C.ink }}>{shipped ? "Shipped on Etsy" : "Ship this order on Etsy"}</div>
                            <div style={{ fontSize: 12, color: C.inkMid, marginTop: 3, lineHeight: 1.4 }}>{shipped ? "Etsy has this order marked shipped and the buyer notified." : "Add a carrier & tracking number — Etsy marks it shipped and emails the buyer."}</div>
                          </div>
                          <div style={{ fontSize: 11, color: C.inkFaint, fontWeight: 700, whiteSpace: "nowrap" }}>Receipt #{etsyReceiptId(order)}</div>
                        </div>
                        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginTop: 12 }}>
                          <label style={{ fontSize: 11, fontWeight: 800, color: C.inkMid, minWidth: 170 }}>Shipping you paid<div style={{ position: "relative" }}><input type="number" min={0} step="any" value={ngDraft(order).shipCost} onChange={e => updNg(order, { shipCost: e.target.value })} onBlur={e => saveOrderShipCost(order, e.target.value)} placeholder="0" style={{ ...FI(), width: "100%", fontSize: 13, padding: "8px 36px 8px 10px", borderRadius: 8, marginTop: 4 }} /><span style={{ position: "absolute", right: 10, top: "50%", transform: "translateY(-25%)", fontSize: 11, fontWeight: 800, color: C.inkFaint }}>₹</span></div></label>{(() => {
                            const d = ngDraft(order);
                            const svcList = serviceOptions(orders, d.shipCourier);
                            const lbl = { fontSize: 11, fontWeight: 800, color: C.inkMid, minWidth: 120 };
                            const inp = { ...FI(), width: "100%", fontSize: 13, padding: "8px 10px", marginTop: 4 };
                            const need = !!shipEntryMissing(order);
                            return (
                              <>
                                <label style={lbl}>Packed weight
                                  <div style={{ position: "relative" }}>
                                    <input type="number" min={0} step="any" value={d.shipWeight}
                                      onChange={e => updNg(order, { shipWeight: e.target.value })}
                                      onBlur={e => saveOrderShipField(order, "shipWeight", e.target.value)}
                                      placeholder="0.00" aria-label="Packed parcel weight in kilos"
                                      style={{ ...inp, padding: "8px 32px 8px 10px", borderColor: need ? C.red : undefined }} />
                                    <span style={{ position: "absolute", right: 10, top: "50%", transform: "translateY(-25%)", fontSize: 11, fontWeight: 800, color: C.inkFaint }}>kg</span>
                                  </div>
                                </label>
                                <label style={lbl}>Courier
                                  <select value={d.shipCourier} onChange={e => saveOrderShipField(order, "shipCourier", e.target.value)}
                                    style={{ ...inp, cursor: "pointer" }}>
                                    <option value="">—</option>
                                    {SHIP_COURIERS.map(c => <option key={c} value={c}>{c}</option>)}
                                  </select>
                                </label>
                                <label style={lbl}>Service
                                  <input list={`svc-${order.id}`} value={d.shipService}
                                    onChange={e => updNg(order, { shipService: e.target.value })}
                                    onBlur={e => saveOrderShipField(order, "shipService", e.target.value)}
                                    placeholder={d.shipCourier ? "Pick or type" : "Courier first"}
                                    disabled={!d.shipCourier} style={{ ...inp, opacity: d.shipCourier ? 1 : .5 }} />
                                  <datalist id={`svc-${order.id}`}>{svcList.map(v => <option key={v} value={v} />)}</datalist>
                                </label>
                              </>
                            );
                          })()}
                          {shipped
                            ? <>
                                <span style={{ fontSize: 12, fontWeight: 800, color: C.green }}>✓ {order.tracking_code || order.tracking_number || "Tracking sent"}</span>
                                {/^https?:\/\//i.test(order.tracking_url || "") && <a href={order.tracking_url} target="_blank" rel="noopener noreferrer" style={{ color: C.blue, fontSize: 12, fontWeight: 750, textDecoration: "none" }}>Open tracking link</a>}
                                <button onClick={() => setTrackingModalOrder(order)} style={{ background: C.card, color: C.ink, border: `1px solid ${C.border}`, borderRadius: 8, padding: "8px 12px", fontSize: 11, fontWeight: 800, cursor: "pointer" }}>Update tracking</button>
                                <button onClick={() => undoShipStep(order)} title="Undo step 1 locally; does not change Etsy" style={{ background: "transparent", color: C.inkFaint, border: `1px solid ${C.border}`, borderRadius: 8, padding: "8px 10px", fontSize: 11, fontWeight: 750, cursor: "pointer" }}>Undo</button>
                              </>
                            : <button onClick={() => { const m = shipEntryMissing(order); if (m) { showToast(`⚠ ${m}`, 7000); return; } setTrackingModalOrder(order); }} style={{ background: "#F56400", color: "#fff", border: "none", borderRadius: 8, padding: "9px 16px", fontSize: 12.5, fontWeight: 850, cursor: "pointer" }}>Add tracking & ship</button>}
                          {trackingDraft(order).error && needsEtsyReconnect(trackingDraft(order).error) && <button onClick={reconnectEtsy} style={{ background: C.card, color: C.ink, border: `1px solid ${C.border}`, borderRadius: 8, padding: "8px 12px", fontSize: 11, fontWeight: 800, cursor: "pointer" }}>Reconnect Etsy</button>}
                        </div>
                      </div>
                    )}
                    {/* Shopify and eBay share this panel — both push tracking to the platform. */}
                    {!cancelled && (isAtyahOrder(order) || isEbayOrder(order)) && selStep === 0 && (() => { const sm = shipMeta(order); return (
                      <div style={{ background: C.surface, border: `1.5px solid ${shipped ? C.green : sm.color}`, borderLeft: `4px solid ${shipped ? C.green : sm.color}`, borderRadius: 10, padding: 14, marginBottom: 10 }}>
                        <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: 15, fontWeight: 850, color: C.ink }}>{shipped ? sm.done : `Ship this order on ${sm.name}`}</div>
                            <div style={{ fontSize: 12, color: C.inkMid, marginTop: 3, lineHeight: 1.4 }}>{shipped ? `${sm.name} has this order marked shipped and the buyer notified.` : `Add a carrier & tracking number — ${sm.name} marks it shipped and emails the buyer.`}</div>
                          </div>
                          <div style={{ fontSize: 11, color: C.inkFaint, fontWeight: 700, whiteSpace: "nowrap" }}>{order.order_number}</div>
                        </div>
                        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginTop: 12 }}>
                          <label style={{ fontSize: 11, fontWeight: 800, color: C.inkMid, minWidth: 170 }}>Shipping you paid<div style={{ position: "relative" }}><input type="number" min={0} step="any" value={ngDraft(order).shipCost} onChange={e => updNg(order, { shipCost: e.target.value })} onBlur={e => saveOrderShipCost(order, e.target.value)} placeholder="0" style={{ ...FI(), width: "100%", fontSize: 13, padding: "8px 36px 8px 10px", borderRadius: 8, marginTop: 4 }} /><span style={{ position: "absolute", right: 10, top: "50%", transform: "translateY(-25%)", fontSize: 11, fontWeight: 800, color: C.inkFaint }}>₹</span></div></label>{(() => {
                            const d = ngDraft(order);
                            const svcList = serviceOptions(orders, d.shipCourier);
                            const lbl = { fontSize: 11, fontWeight: 800, color: C.inkMid, minWidth: 120 };
                            const inp = { ...FI(), width: "100%", fontSize: 13, padding: "8px 10px", marginTop: 4 };
                            const need = !!shipEntryMissing(order);
                            return (
                              <>
                                <label style={lbl}>Packed weight
                                  <div style={{ position: "relative" }}>
                                    <input type="number" min={0} step="any" value={d.shipWeight}
                                      onChange={e => updNg(order, { shipWeight: e.target.value })}
                                      onBlur={e => saveOrderShipField(order, "shipWeight", e.target.value)}
                                      placeholder="0.00" aria-label="Packed parcel weight in kilos"
                                      style={{ ...inp, padding: "8px 32px 8px 10px", borderColor: need ? C.red : undefined }} />
                                    <span style={{ position: "absolute", right: 10, top: "50%", transform: "translateY(-25%)", fontSize: 11, fontWeight: 800, color: C.inkFaint }}>kg</span>
                                  </div>
                                </label>
                                <label style={lbl}>Courier
                                  <select value={d.shipCourier} onChange={e => saveOrderShipField(order, "shipCourier", e.target.value)}
                                    style={{ ...inp, cursor: "pointer" }}>
                                    <option value="">—</option>
                                    {SHIP_COURIERS.map(c => <option key={c} value={c}>{c}</option>)}
                                  </select>
                                </label>
                                <label style={lbl}>Service
                                  <input list={`svc-${order.id}`} value={d.shipService}
                                    onChange={e => updNg(order, { shipService: e.target.value })}
                                    onBlur={e => saveOrderShipField(order, "shipService", e.target.value)}
                                    placeholder={d.shipCourier ? "Pick or type" : "Courier first"}
                                    disabled={!d.shipCourier} style={{ ...inp, opacity: d.shipCourier ? 1 : .5 }} />
                                  <datalist id={`svc-${order.id}`}>{svcList.map(v => <option key={v} value={v} />)}</datalist>
                                </label>
                              </>
                            );
                          })()}
                          {shipped
                            ? <>
                                <span style={{ fontSize: 12, fontWeight: 800, color: C.green }}>✓ {order.tracking_code || order.tracking_number || "Fulfilled"}</span>
                                {/^https?:\/\//i.test(order.tracking_url || "") && <a href={order.tracking_url} target="_blank" rel="noopener noreferrer" style={{ color: C.blue, fontSize: 12, fontWeight: 750, textDecoration: "none" }}>Open tracking link</a>}
                                <button onClick={() => setTrackingModalOrder(order)} style={{ background: C.card, color: C.ink, border: `1px solid ${C.border}`, borderRadius: 8, padding: "8px 12px", fontSize: 11, fontWeight: 800, cursor: "pointer" }}>Update tracking</button>
                              </>
                            : <button onClick={() => setTrackingModalOrder(order)} style={{ background: sm.color, color: "#fff", border: "none", borderRadius: 8, padding: "9px 16px", fontSize: 12.5, fontWeight: 850, cursor: "pointer" }}>Add tracking & ship</button>}
                        </div>
                        {trackingDraft(order).error && <div style={{ marginTop: 10, fontSize: 12, color: C.red, background: C.redBg, border: `1px solid ${C.red}30`, borderRadius: 7, padding: "8px 10px" }}>{trackingDraft(order).error}</div>}
                      </div>
                    ); })()}
                    {/* Step 2 stays lightweight: allocation only. The invoice commits the stock movement later. */}
                    {!cancelled && isFulfilOrder(order) && selStep === 1 && (
                      <div style={{ background: C.surface, border: `1.5px solid ${order.linked_stock_id ? C.green : "#F56400"}`, borderLeft: `4px solid ${order.linked_stock_id ? C.green : "#F56400"}`, borderRadius: 10, padding: 14, marginBottom: 10 }}>
                        <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10, flexWrap: "wrap", marginBottom: 10 }}>
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: 15, fontWeight: 850, color: C.ink }}>Allocate physical stock</div>
                            <div style={{ fontSize: 12, color: C.inkMid, marginTop: 3, lineHeight: 1.4 }}>Search your stock and set the quantity that filled this order.</div>
                          </div>
                          {order._ngInvoiceNo && (
                            <span style={{ fontSize: 11, fontWeight: 800, color: C.green, background: C.greenBg, border: `1px solid ${C.green}40`, borderRadius: 20, padding: "3px 10px", whiteSpace: "nowrap" }}>
                              ✓ {order._ngInvoiceNo} · −{order._ngDeductedQty}
                            </span>
                          )}
                        </div>
                        {isMultiLine(order) ? (() => {
                          /* One stock card per line: a several-line order (five Mini
                             Ganeshas in five stones) comes from several cards. */
                          const lines = linesOf(order);
                          const saved = !!order._ngStockAllocatedAt && (order._allocLines || []).length >= lines.length;
                          const editing = !saved || allocEdit[order.id];
                          const invoiced = !!order._ngInvoiceNo;
                          const thumbS = x => x?.photo ? <img src={x.photo} alt="" loading="lazy" style={{ width: 36, height: 36, objectFit: "cover", borderRadius: 6, flexShrink: 0 }} /> : <div style={{ width: 36, height: 36, borderRadius: 6, background: C.card, display: "grid", placeItems: "center", flexShrink: 0 }}>💎</div>;
                          const cardLine = x => `${x.material || x.desc || "Item"}${x.shape ? ` · ${x.shape}` : ""}`;
                          return (
                            <>
                              <div style={{ fontSize: 12, color: C.inkMid, marginBottom: 8 }}>{lines.length} different pieces in this order. Pick the stock card each one came from.</div>
                              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                                {lines.map(l => {
                                  const card = stock.find(x => x.id === l.stock_id);
                                  const sug = !card && editing ? suggestLineStock(stock, l, l.q) : [];
                                  return (
                                    <div key={l.i} style={{ background: C.card, border: `1px solid ${card ? C.green + "66" : C.border}`, borderRadius: 10, padding: 10 }}>
                                      <div style={{ fontSize: 13, fontWeight: 850, color: C.ink, marginBottom: 6 }}>{lineLabel(l)}{l.saved?.allocated_at && !editing ? <span style={{ marginLeft: 8, fontSize: 11, color: C.green }}>✓ −{l.saved.alloc_qty} {card?.unit || "pcs"}</span> : null}</div>
                                      {card ? (
                                        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                                          {thumbS(card)}
                                          <div style={{ flex: 1, minWidth: 160 }}>
                                            <div style={{ fontSize: 12.5, fontWeight: 800, color: C.ink }}>{cardLine(card)}</div>
                                            <div style={{ fontSize: 11, color: C.inkMid }}>{[card.sku, `${card.qty} ${card.unit || "pcs"} available`, card.location && `🗄 ${card.location}`].filter(Boolean).join(" · ")}</div>
                                          </div>
                                          {editing && <>
                                            <input type="number" min={0} step="any" value={l.use} onChange={e => setLine(order, l.i, { qty: e.target.value })} title="Quantity used" style={{ ...FI(), width: 80, fontSize: 13, padding: "7px 9px" }} />
                                            <span style={{ fontSize: 11, color: C.inkFaint }}>{card.unit || "pcs"}</span>
                                            {!invoiced && <button onClick={() => setLine(order, l.i, { stock_id: "" })} style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 7, padding: "6px 10px", fontSize: 11, fontWeight: 800, cursor: "pointer" }}>Change</button>}
                                          </>}
                                        </div>
                                      ) : editing ? (
                                        <>
                                          <input value={l.q} onChange={e => setLine(order, l.i, { q: e.target.value })} placeholder="Search stock (stone, shape, SKU)…" style={{ ...FI(), width: "100%", fontSize: 12.5, padding: "8px 10px", marginBottom: 6 }} />
                                          <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                                            {sug.map(x => (
                                              <button key={x.id} onClick={() => setLine(order, l.i, { stock_id: x.id, qty: String(l.qty) })} style={{ display: "flex", alignItems: "center", gap: 10, textAlign: "left", background: C.surface, border: `1px solid ${C.border}`, borderRadius: 8, padding: 6, cursor: "pointer" }}>
                                                {thumbS(x)}
                                                <span style={{ flex: 1, minWidth: 0 }}>
                                                  <span style={{ display: "block", fontSize: 12, fontWeight: 800, color: C.ink }}>{cardLine(x)}</span>
                                                  <span style={{ display: "block", fontSize: 10.5, color: C.inkMid }}>{[x.sku, `${x.qty} ${x.unit || "pcs"}`, x.location && `🗄 ${x.location}`].filter(Boolean).join(" · ")}</span>
                                                </span>
                                                <span style={{ fontSize: 11, fontWeight: 800, color: C.green }}>Use</span>
                                              </button>
                                            ))}
                                            {!sug.length && <div style={{ fontSize: 11.5, color: C.inkFaint }}>{l.q ? "No stock matches." : "No close match — search above."}</div>}
                                          </div>
                                        </>
                                      ) : <div style={{ fontSize: 11.5, color: C.red }}>No stock card</div>}
                                    </div>
                                  );
                                })}
                              </div>
                              <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 12 }}>
                                {editing
                                  ? <>
                                      <button disabled={!!lineBusy[order.id]} onClick={() => saveAllocation(order)} style={{ background: C.green, color: "#fff", border: "none", borderRadius: 8, padding: "10px 18px", fontSize: 13, fontWeight: 850, cursor: lineBusy[order.id] ? "wait" : "pointer", opacity: lineBusy[order.id] ? .6 : 1 }}>{lineBusy[order.id] ? "Saving…" : saved ? "Save adjustment →" : `Save allocation for ${lines.length} pieces →`}</button>
                                      {saved && <button onClick={() => { setAllocEdit(s => ({ ...s, [order.id]: false })); setLineDraft(s => { const n = { ...s }; delete n[order.id]; return n; }); }} style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 8, padding: "9px 14px", fontSize: 12, fontWeight: 800, cursor: "pointer" }}>Cancel edit</button>}
                                    </>
                                  : !invoiced && <button onClick={() => setAllocEdit(s => ({ ...s, [order.id]: true }))} style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 8, padding: "9px 14px", fontSize: 12, fontWeight: 800, cursor: "pointer" }}>Edit allocation</button>}
                              </div>
                              {editing && <div style={{ marginTop: 7, fontSize: 11, color: C.inkFaint }}>Saving deducts each piece from its own stock card now.</div>}
                              {ngDraft(order).error && <div style={{ marginTop: 8, fontSize: 12, color: C.red, background: C.redBg, border: `1px solid ${C.red}30`, borderRadius: 8, padding: "7px 9px" }}>{ngDraft(order).error}</div>}
                              {ngDraft(order).success && <div style={{ marginTop: 8, fontSize: 12, color: C.green, background: C.greenBg, border: `1px solid ${C.green}30`, borderRadius: 8, padding: "7px 9px" }}>{ngDraft(order).success}</div>}
                            </>
                          );
                        })() : (() => {
                          const linked = stock.find(s => s.id === order.linked_stock_id);
                          const invoiceDone = !!order._ngInvoiceNo;
                          const allocationSaved = !!(order._ngStockAllocatedAt || order._ngAllocatedQty || order._ngDeductedQty);
                          const editingAllocation = !!linked && (allocEdit[order.id] || !allocationSaved);
                          const thumb = (s, size) => s.photo
                            ? <img src={s.photo} alt="" loading="lazy" style={{ width: size, height: size, objectFit: "cover", borderRadius: 8, flexShrink: 0, border: `1px solid ${C.border}` }} />
                            : <div style={{ width: size, height: size, borderRadius: 8, flexShrink: 0, background: C.card, border: `1px solid ${C.border}`, display: "grid", placeItems: "center", fontSize: Math.round(size * 0.42) }}>💎</div>;
                          const hasQty2 = linked && String(linked.qty2 || "").trim() !== "";
                          return (
                            <>
                              {linked ? (
                                <div style={{ display: "flex", gap: 12, alignItems: "center", padding: 10, background: C.card, border: `1.5px solid ${C.green}66`, borderRadius: 10, marginBottom: 10 }}>
                                  {thumb(linked, 56)}
                                  <div style={{ minWidth: 0, flex: 1 }}>
                                    <div style={{ fontSize: 13.5, fontWeight: 850, color: C.ink, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{linked.material || linked.desc || "Item"}{linked.shape ? ` · ${linked.shape}` : ""}</div>
                                    <div style={{ fontSize: 11, color: C.inkMid, marginTop: 4, display: "flex", gap: 12, flexWrap: "wrap" }}>
                                      <span>📦 <b style={{ color: (+linked.qty || 0) > 0 ? C.green : C.red }}>{linked.qty} {linked.unit || "pcs"}</b> available{hasQty2 ? ` · ${linked.qty2} ${linked.unit2 || ""}` : ""}</span>
                                      {linked.location && <span>🗄 {linked.location}</span>}
                                      {linked.sku && <span style={{ fontFamily: "monospace" }}>{linked.sku}</span>}
                                      <span>💰 {linked.costPrice ? money(linked.costPrice, "INR") : "cost not set"}</span>
                                    </div>
                                    {allocationSaved && (
                                      <div style={{ marginTop: 5, fontSize: 11, fontWeight: 800, color: C.green }}>
                                        Allocated: {order._ngAllocatedQty || order._ngDeductedQty || order._ngPlanQty || 0} {linked.unit || "pcs"}
                                        {(order._ngAllocatedQty2 || order._ngDeductedQty2 || order._ngPlanQty2) ? ` · ${order._ngAllocatedQty2 || order._ngDeductedQty2 || order._ngPlanQty2} ${linked.unit2 || ""}` : ""}
                                      </div>
                                    )}
                                  </div>
                                  {editingAllocation ? (
                                    allocationSaved && <button onClick={() => setAllocEdit(s => ({ ...s, [order.id]: false }))} style={{ flexShrink: 0, background: C.surface, color: C.ink, border: `1px solid ${C.border}`, borderRadius: 8, padding: "7px 12px", fontSize: 11, fontWeight: 800, cursor: "pointer" }}>Cancel edit</button>
                                  ) : (
                                    <button onClick={() => setAllocEdit(s => ({ ...s, [order.id]: true }))} style={{ flexShrink: 0, background: C.surface, color: C.ink, border: `1px solid ${C.border}`, borderRadius: 8, padding: "7px 12px", fontSize: 11, fontWeight: 800, cursor: "pointer" }}>Edit allocation</button>
                                  )}
                                  {!invoiceDone && editingAllocation && <button onClick={() => { linkOrderStock(order, ""); setStockSearch(s => ({ ...s, [order.id]: "" })); }} style={{ flexShrink: 0, background: C.surface, color: C.ink, border: `1px solid ${C.border}`, borderRadius: 8, padding: "7px 12px", fontSize: 11, fontWeight: 800, cursor: "pointer" }}>Change item</button>}
                                </div>
                              ) : (<>
                                {/* The listing's own stock card, offered first: picking it is
                                    the whole of this step for a piece listed through the steps. */}
                                {(() => {
                                  const lst = listings.find(l => l.id === order.listing_id)
                                    || (order.etsy_listing_id ? listings.find(l => String(l.platforms?.etsy?.listing_id || "") === String(order.etsy_listing_id)) : null);
                                  const card = lst?.linked_stock_id ? stock.find(x => x.id === lst.linked_stock_id) : null;
                                  if (!card) return null;
                                  // One of a kind from a card that is just this piece: all of it.
                                  // Otherwise the order's pieces, and the piece's own kilos if known.
                                  const pcs = Math.max(1, +order.qty || 1);
                                  const kgW = String(lst.weight || "").match(/([\d.]+)\s*(kg|kgs|g|gm|gms|grams?)\b/i);
                                  const pieceKg = kgW ? (/^k/i.test(kgW[2]) ? +kgW[1] : +kgW[1] / 1000) : 0;
                                  const wholeCard = (+card.qty || 0) <= pcs;
                                  const q2 = String(card.qty2 || "").trim() === "" ? "" : wholeCard ? String(card.qty2) : card.unit2 === "kg" && pieceKg ? String(pieceKg * pcs) : "";
                                  const use = () => { linkOrderStock(order, card.id); updNg(order, { qty: String(card.unit === "pcs" || !card.unit ? pcs : wholeCard ? card.qty : pcs), qty2: q2 }); };
                                  return (
                                    <div style={{ display: "flex", gap: 12, alignItems: "center", padding: 10, background: C.amberBg, border: `1.5px solid ${C.gold}66`, borderRadius: 10, marginBottom: 10 }}>
                                      {card.photo ? <img src={card.photo} alt="" style={{ width: 48, height: 48, objectFit: "cover", borderRadius: 8, flexShrink: 0 }} /> : <div style={{ width: 48, height: 48, borderRadius: 8, background: C.card, display: "grid", placeItems: "center", flexShrink: 0 }}>💎</div>}
                                      <div style={{ minWidth: 0, flex: 1 }}>
                                        <div style={{ fontSize: 11, fontWeight: 800, color: C.gold, textTransform: "uppercase", letterSpacing: .5 }}>The listing's stock card</div>
                                        <div style={{ fontSize: 13.5, fontWeight: 850, color: C.ink, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{card.material || card.desc || "Item"}{card.shape ? ` · ${card.shape}` : ""}</div>
                                        <div style={{ fontSize: 11, color: C.inkMid, marginTop: 2 }}>{[card.sku, `${card.qty} ${card.unit || "pcs"}${String(card.qty2 || "").trim() ? ` · ${card.qty2} ${card.unit2 || ""}` : ""}`, card.location && `🗄 ${card.location}`].filter(Boolean).join(" · ")}</div>
                                      </div>
                                      <button onClick={use} style={{ flexShrink: 0, background: C.ink, color: "#FAF0DC", border: "none", borderRadius: 8, padding: "9px 14px", fontSize: 12, fontWeight: 850, cursor: "pointer" }}>Use this</button>
                                    </div>
                                  );
                                })()}
                                <button onClick={() => { setStockSearch(s => ({ ...s, [order.id]: "" })); setStockModalOrder(order); }} style={{ display: "flex", alignItems: "center", gap: 10, width: "100%", textAlign: "left", background: C.card, color: C.inkMid, border: `1.5px dashed ${C.border}`, borderRadius: 9, padding: "12px 14px", fontSize: 13, fontWeight: 700, cursor: "pointer", marginBottom: 10 }}>
                                  <span style={{ fontSize: 16 }}>🔍</span>
                                  <span>Search stock to allocate…</span>
                                </button>
                              </>)}
                              {linked && editingAllocation && (
                                <>
                                  <div style={{ fontSize: 11, fontWeight: 800, color: C.inkMid, textTransform: "uppercase", letterSpacing: .5, margin: "6px 0 8px" }}>How much did this order use?</div>
                                  <div style={{ display: "grid", gridTemplateColumns: mob() ? "1fr 1fr" : `repeat(${hasQty2 ? 2 : 1}, minmax(220px, 1fr))`, gap: 10, alignItems: "end", maxWidth: hasQty2 ? 620 : 320 }}>
                                    <label style={{ fontSize: 11, fontWeight: 800, color: C.inkMid }}>Quantity used<div style={{ position: "relative" }}><input type="number" min={0} step="any" value={ngDraft(order).qty} onChange={e => updNg(order, { qty: e.target.value })} style={{ ...FI(), width: "100%", fontSize: 14, padding: "10px 44px 10px 11px", borderRadius: 8, marginTop: 5 }} /><span style={{ position: "absolute", right: 11, top: "50%", transform: "translateY(-30%)", fontSize: 11, fontWeight: 800, color: C.inkFaint }}>{linked.unit || "pcs"}</span></div></label>
                                    {hasQty2 && <label style={{ fontSize: 11, fontWeight: 800, color: C.inkMid }}>Also used<div style={{ position: "relative" }}><input type="number" min={0} step="any" value={ngDraft(order).qty2} onChange={e => updNg(order, { qty2: e.target.value })} style={{ ...FI(), width: "100%", fontSize: 14, padding: "10px 44px 10px 11px", borderRadius: 8, marginTop: 5 }} /><span style={{ position: "absolute", right: 11, top: "50%", transform: "translateY(-30%)", fontSize: 11, fontWeight: 800, color: C.inkFaint }}>{linked.unit2 || "pcs"}</span></div></label>}
                                  </div>
                                  <div style={{ marginTop: 7, fontSize: 11, color: C.inkFaint }}>Saving allocation deducts physical stock now. Shipping cost is recorded in step 1 and used by the NG invoice calculator.</div>
                                  <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 12 }}>
                                    <button onClick={() => saveAllocation(order)} style={{ background: C.green, color: "#fff", border: "none", borderRadius: 8, padding: "10px 18px", fontSize: 13, fontWeight: 850, cursor: "pointer" }}>{allocationSaved ? "Save adjustment →" : "Save allocation →"}</button>
                                  </div>
                                </>
                              )}
                              {ngDraft(order).error && (
                                <div style={{ marginTop: 8, fontSize: 12, color: C.red, background: C.redBg, border: `1px solid ${C.red}30`, borderRadius: 8, padding: "7px 9px" }}>{ngDraft(order).error}</div>
                              )}
                              {ngDraft(order).success && (
                                <div style={{ marginTop: 8, fontSize: 12, color: C.green, background: C.greenBg, border: `1px solid ${C.green}30`, borderRadius: 8, padding: "7px 9px" }}>{ngDraft(order).success}</div>
                              )}
                            </>
                          );
                        })()}
                        {renderDelist(order)}
                      </div>
                    )}
                    {!cancelled && isEeBilled(order) && selStep === 2 && (() => {
                      const no = String(order.platform_order_id || "").trim();
                      const st = eeInvBusy[order.id] || {};
                      const make = async () => {
                        setEeInvBusy(s => ({ ...s, [order.id]: { loading: true } }));
                        try {
                          const { invoice, existed } = await createEeInvoiceFromOrder(no);
                          for (const row of (orders || []).filter(o => isEeStoreOrder(o) && String(o.platform_order_id || "") === no)) await patchOrder(row, { _eeInvoiceNo: invoice.invNo, _eeInvoiceId: invoice.id, _eeInvoicedAt: now() });
                          setEeInvBusy(s => ({ ...s, [order.id]: { ok: `${existed ? "Linked" : "Created"} ${invoice.invNo}` } }));
                        } catch (e) { setEeInvBusy(s => ({ ...s, [order.id]: { error: e.message || "Couldn't make the invoice" } })); }
                      };
                      const done = !!order._eeInvoiceNo;
                      const b = (bg, fg, bd) => ({ background: bg, color: fg, border: bd ? `1px solid ${C.border}` : "none", borderRadius: 8, padding: "8px 13px", fontSize: 12, fontWeight: 850, cursor: "pointer", whiteSpace: "nowrap" });
                      return (
                        <div style={{ background: C.surface, border: `1.5px solid ${done ? C.green : shipMeta(order).color}`, borderLeft: `4px solid ${done ? C.green : shipMeta(order).color}`, borderRadius: 10, padding: 14, marginBottom: 10 }}>
                          <div style={{ display: "flex", justifyContent: "space-between", gap: 10, flexWrap: "wrap", alignItems: "flex-start" }}>
                            <div style={{ minWidth: 0 }}>
                              <div style={{ fontSize: 15, fontWeight: 850, color: C.ink }}>{done ? "Earth Editions invoice made" : "Create the Earth Editions invoice"}</div>
                              <div style={{ fontSize: 12, color: C.inkMid, marginTop: 3, lineHeight: 1.4 }}>{done ? `${order._eeInvoiceNo} bills ${order.buyer_name || "the buyer"} for ${no}, in ${order.currency || "USD"}.` : `eartheditions.co sales are billed by Earth Editions, in ${order.currency || "USD"}, straight from the store order ${no}: items, shipping and discount as the buyer paid.`}</div>
                            </div>
                            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                              {done && <button onClick={() => onOpenInvoice?.({ company: "ee", id: order._eeInvoiceId || `ee-${no}`, invNo: order._eeInvoiceNo })} style={b(C.surface, C.ink, true)}>Open invoice</button>}
                              {!done && <button onClick={make} disabled={!!st.loading} style={{ ...b(C.green, "#fff"), cursor: st.loading ? "wait" : "pointer", opacity: st.loading ? .7 : 1 }}>{st.loading ? "Creating…" : "📄 Create invoice (Earth Editions, USD)"}</button>}
                            </div>
                          </div>
                          {done && <div style={{ marginTop: 8, fontSize: 11, color: C.green, fontWeight: 700 }}>Linked to {order._eeInvoiceNo} · <button onClick={() => patchOrder(order, { _eeInvoiceNo: "", _eeInvoiceId: "", _eeInvoicedAt: "" })} style={{ border: "none", background: "transparent", color: C.inkMid, fontSize: 11, cursor: "pointer", textDecoration: "underline", padding: 0 }}>unlink</button></div>}
                          {st.error && <div style={{ marginTop: 10, fontSize: 12, color: C.red, background: C.redBg, borderRadius: 7, padding: "8px 10px" }}>{st.error}</div>}
                          {st.ok && <div style={{ marginTop: 10, fontSize: 12, color: C.green, background: C.greenBg, borderRadius: 7, padding: "8px 10px" }}>✓ {st.ok}</div>}
                        </div>
                      );
                    })()}
                    {!cancelled && isFulfilOrder(order) && !isEeBilled(order) && selStep === 2 && (() => {
                      const invFy = fiscalYearFull(orderDate(order));
                      const invNumVal = invNoDraft[order.id] != null ? invNoDraft[order.id] : String(maxAtyaharaInvoiceNo(atInvoices, orderDate(order)) + 1);
                      const composedInvNo = `ATY-${String(invNumVal).trim()}-${invFy}`;
                      const numTaken = !order._atInvoiceNo && atInvoices.some(inv => String(inv.invNo || "") === composedInvNo);
                      const productDescVal = productDescDraft[order.id] != null ? productDescDraft[order.id] : suggestEtsyProductDesc(order);
                      const salesQty = Math.max(1, +order.qty || 1);
                      const salesAmount = Number((orderEarnedValue(order) || +order.sale_price || 0).toFixed(2));
                      const salesRate = Number((salesAmount / salesQty).toFixed(2));
                      // Preview the shape-based customs description that will actually be
                      // written, so the card matches the saved invoice. Falls back to the
                      // title only when the selected shape has no customs mapping.
                      const salesCustomsDesc = cleanInvoiceText(ngCustomsDesc(order, null) || order.listing_title || `Etsy order #${etsyReceiptId(order)}`);
                      const atLocked = isAtInvoiceLocked(order);
                      return (
                      <div style={{ background: C.surface, border: `1.5px solid ${order._atInvoiceNo ? C.green : "#F56400"}`, borderLeft: `4px solid ${order._atInvoiceNo ? C.green : "#F56400"}`, borderRadius: 10, padding: 14, marginBottom: 10 }}>
                        <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: 15, fontWeight: 850, color: C.ink }}>{order._atInvoiceNo ? "Sales invoice created" : "Create sales invoice"}</div>
                            <div style={{ fontSize: 12, color: C.inkMid, marginTop: 3, lineHeight: 1.4 }}>{order._atInvoiceNo ? `Atyahara invoice ${order._atInvoiceNo} bills the ${orderChannel(order) || ""} buyer.`.replace("  ", " ") : `Bill the ${orderChannel(order) || ""} buyer from Atyahara. Pick the customs shape if auto-detect is off.`.replace("  ", " ")}</div>
                            {isIndia(order.ship_country || order.buyer_country) && <div style={{ fontSize: 12, color: C.inkMid, marginTop: 3, lineHeight: 1.4 }}>India sale: {INDIA_GST}% GST ({isMaharashtra(order.ship_state) ? "CGST + SGST" : "IGST"}) is taken out of the price.{isStoreOrder(order) ? " The invoice totals what the buyer paid, delivery and every piece included." : ""}</div>}
                            <div style={{ marginTop: 10, border: `1px solid ${C.border}`, borderRadius: 8, overflow: "hidden", background: C.card }}>
                              <div style={{ display: "grid", gridTemplateColumns: mob() ? "1fr" : "1.6fr 1.1fr .62fr .55fr .55fr .7fr .8fr", gap: 0, alignItems: "stretch" }}>
                                {[
                                  ["Customs desc", <input value={salesCustomsDesc} readOnly style={{ ...FI(), border: "none", borderRadius: 0, width: "100%", background: C.surface, color: C.inkMid }} />],
                                  ["Detail / product desc", <input value={productDescVal} readOnly={!!order._atInvoiceNo && atLocked} onChange={e => setProductDescDraft(s => ({ ...s, [order.id]: e.target.value }))} placeholder="Alien Amethyst Specimen" style={{ ...FI(), border: "none", borderRadius: 0, width: "100%", background: order._atInvoiceNo && atLocked ? C.card : C.surface }} />],
                                  ["HSN", <input value="71031029" readOnly style={{ ...FI(), border: "none", borderRadius: 0, width: "100%", background: C.surface, color: C.inkMid }} />],
                                  ["Qty", <input value={String(salesQty)} readOnly style={{ ...FI(), border: "none", borderRadius: 0, width: "100%", background: C.surface, color: C.inkMid }} />],
                                  ["Unit", <input value="pcs" readOnly style={{ ...FI(), border: "none", borderRadius: 0, width: "100%", background: C.surface, color: C.inkMid }} />],
                                  ["Rate", <input value={String(salesRate || "")} readOnly style={{ ...FI(), border: "none", borderRadius: 0, width: "100%", background: C.surface, color: C.inkMid }} />],
                                  ["Amount (earned)", <div style={{ padding: "10px 9px", fontSize: 12, fontWeight: 850, color: C.ink }}>{money(salesAmount, order.currency || "INR")}</div>],
                                ].map(([label, field]) => (
                                  <label key={label} style={{ display: "block", borderRight: mob() ? "none" : `1px solid ${C.border}`, borderBottom: mob() ? `1px solid ${C.border}` : "none" }}>
                                    <div style={{ padding: "7px 9px 0", fontSize: 9, color: C.inkFaint, fontWeight: 850, textTransform: "uppercase", letterSpacing: .35 }}>{label}</div>
                                    <div>{field}</div>
                                  </label>
                                ))}
                              </div>
                            </div>
                            <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "flex-end", marginTop: 8 }}>
                              {!order._atInvoiceNo && <>
                              <label style={{ fontSize: 10, fontWeight: 800, textTransform: "uppercase", letterSpacing: .5, color: C.inkFaint }}>Invoice no.<div style={{ display: "flex", alignItems: "center", gap: 0, marginTop: 4 }}>
                                <span style={{ padding: "7px 8px", fontSize: 13, fontWeight: 800, color: C.inkMid, background: C.card, border: `1px solid ${C.border}`, borderRight: "none", borderRadius: "8px 0 0 8px" }}>ATY-</span>
                                <input value={invNumVal} onChange={e => setInvNoDraft(s => ({ ...s, [order.id]: e.target.value.replace(/[^0-9]/g, "") }))} style={{ ...FI(), width: 66, fontSize: 13, fontWeight: 800, textAlign: "center", padding: "7px 4px", borderRadius: 0, borderLeft: "none", borderRight: "none" }} />
                                <span style={{ padding: "7px 8px", fontSize: 13, fontWeight: 800, color: C.inkMid, background: C.card, border: `1px solid ${C.border}`, borderLeft: "none", borderRadius: "0 8px 8px 0" }}>-{invFy}</span>
                              </div></label>
                              <select value={order.listing_shape || ""} onChange={e => setOrderShape(order, e.target.value)} style={{ ...FI(), minWidth: 200, padding: "7px 8px", fontSize: 11, cursor: "pointer" }}>
                                <option value="">Auto-detect customs shape</option>
                                {order.listing_shape && !customsShapes.includes(order.listing_shape) && <option value={order.listing_shape}>{order.listing_shape}</option>}
                                {customsShapes.map(s => <option key={s} value={s}>{s}</option>)}
                              </select>
                              </>}
                            </div>
                            {numTaken && <div style={{ marginTop: 6, fontSize: 11, color: C.amber, fontWeight: 700 }}>⚠ {composedInvNo} already exists — it'll be bumped to the next free number.</div>}
                          </div>
                          <div style={{ display: "flex", gap: 8, alignItems: "center", flexShrink: 0, flexWrap: "wrap", justifyContent: "flex-end" }}>
                            {!order._atInvoiceNo && <button onClick={() => { setInvoiceModalSearch(""); setInvoiceModalOrder(order); }} style={{ background: C.surface, color: C.ink, border: `1px solid ${C.border}`, borderRadius: 8, padding: "8px 12px", fontSize: 12, fontWeight: 800, cursor: "pointer", whiteSpace: "nowrap" }}>Already invoiced?</button>}
                            {order._atInvoiceNo && <>
                              <button onClick={() => onViewInvoicePdf?.({ company: "at", invNo: order._atInvoiceNo, receiptId: etsyReceiptId(order) })} style={{ background: C.card, color: C.ink, border: `1px solid ${C.border}`, borderRadius: 8, padding: "8px 12px", fontSize: 12, fontWeight: 800, cursor: "pointer", whiteSpace: "nowrap" }}>View PDF</button>
                              <button onClick={() => onOpenInvoice?.({ company: "at", invNo: order._atInvoiceNo, receiptId: etsyReceiptId(order) })} style={{ background: C.surface, color: C.ink, border: `1px solid ${C.border}`, borderRadius: 8, padding: "8px 12px", fontSize: 12, fontWeight: 800, cursor: "pointer", whiteSpace: "nowrap" }}>Go to invoice module</button>
                              {atLocked
                                ? <span style={{ background: C.card, color: C.inkFaint, border: `1px solid ${C.border}`, borderRadius: 8, padding: "8px 12px", fontSize: 12, fontWeight: 800, whiteSpace: "nowrap" }}>Locked</span>
                                : <button onClick={() => setInvoiceEdit(s => ({ ...s, [`at:${order.id}`]: !s[`at:${order.id}`] }))} style={{ background: C.surface, color: C.ink, border: `1px solid ${C.border}`, borderRadius: 8, padding: "8px 12px", fontSize: 12, fontWeight: 800, cursor: "pointer", whiteSpace: "nowrap" }}>Edit</button>}
                            </>}
                            <button
                              onClick={() => createAtyaharaInvoiceForOrder(order, order._atInvoiceNo ? "" : composedInvNo, productDescVal)}
                              disabled={!!invoiceDraft(order).loading || atLocked}
                              style={{ background: order._atInvoiceNo ? C.card : C.green, color: order._atInvoiceNo ? C.ink : "#fff", border: order._atInvoiceNo ? `1px solid ${C.border}` : "none", borderRadius: 8, padding: "8px 13px", fontSize: 12, fontWeight: 850, cursor: invoiceDraft(order).loading ? "wait" : atLocked ? "not-allowed" : "pointer", opacity: invoiceDraft(order).loading || atLocked ? .6 : 1, whiteSpace: "nowrap" }}>
                              {invoiceDraft(order).loading ? "Creating..." : order._atInvoiceNo ? "Refresh invoice" : "Create Invoice"}
                            </button>
                          </div>
                        </div>
                        {order._atInvoiceNo && invoiceEdit[`at:${order.id}`] && !atLocked && (
                          <div style={{ marginTop: 10, display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", background: C.card, border: `1px solid ${C.border}`, borderRadius: 8, padding: 10 }}>
                            <span style={{ fontSize: 12, color: C.inkMid, fontWeight: 750 }}>Edits here sync back to {order._atInvoiceNo}.</span>
                            <button onClick={() => createAtyaharaInvoiceForOrder(order, "", productDescVal)} disabled={!!invoiceDraft(order).loading} style={{ background: C.green, color: "#fff", border: "none", borderRadius: 8, padding: "8px 12px", fontSize: 12, fontWeight: 850, cursor: invoiceDraft(order).loading ? "wait" : "pointer", opacity: invoiceDraft(order).loading ? .7 : 1 }}>Save edits</button>
                          </div>
                        )}
                        {order._atInvoiceNo && <div style={{ marginTop: 8, fontSize: 11, color: C.green, fontWeight: 700 }}>Linked to <button onClick={() => onOpenInvoice?.({ company: "at", invNo: order._atInvoiceNo, receiptId: etsyReceiptId(order) })} title="Open this invoice in the invoice module" style={{ border: "none", background: "transparent", color: C.green, fontSize: 11, fontWeight: 800, cursor: "pointer", textDecoration: "underline", padding: 0 }}>{order._atInvoiceNo}</button> · <button onClick={() => patchOrder(order, { _atInvoiceNo: "", _atInvoicedAt: "" })} style={{ border: "none", background: "transparent", color: C.inkMid, fontSize: 11, cursor: "pointer", textDecoration: "underline", padding: 0 }}>unlink</button></div>}
                        {!order.linked_stock_id && !order._atInvoiceNo && <div style={{ marginTop: 8, fontSize: 11, color: C.inkFaint }}>Tip: allocate a stock item in step 2 so the invoice links to physical stock.</div>}
                        {invoiceDraft(order).error && (
                          <div style={{ marginTop: 8, fontSize: 12, color: C.red, background: C.redBg, border: `1px solid ${C.red}30`, borderRadius: 8, padding: "7px 9px" }}>
                            {invoiceDraft(order).error}
                          </div>
                        )}
                        {invoiceDraft(order).success && (
                          <div style={{ marginTop: 8, fontSize: 12, color: C.green, background: C.greenBg, border: `1px solid ${C.green}30`, borderRadius: 8, padding: "7px 9px" }}>
                            {invoiceDraft(order).success}
                          </div>
                        )}
                      </div>
                      );
                    })()}
                    {!cancelled && isFulfilOrder(order) && selStep === 3 && usesAtyStock(order) && (
                      <AtyStockStep order={order} invNo={order._atInvoiceNo} invoice={atInvoiceForOrder(order)} patchOrder={patchOrder} showToast={showToast} />
                    )}
                    {!cancelled && isFulfilOrder(order) && selStep === 3 && !usesAtyStock(order) && (() => {
                      const targetNg = latestAtyaharaNgDraft(orderDate(order));
                      const priorNg = latestAnyAtyaharaNgDraft();
                      const monthChanged = !targetNg && priorNg && monthKey(priorNg.date || priorNg.createdAt) !== monthKey(orderDate(order));
                      const mode = ngInvoiceMode[order.id] || (targetNg ? "latest" : "new");
                      const nextNgNo = nextFiscalInvoiceNo(ngInvoices, "NG", orderDate(order));
                      const productDescVal = productDescDraft[order.id] != null ? productDescDraft[order.id] : (order._ngProductDesc || order._atProductDesc || suggestEtsyProductDesc(order));
                      const stockItem = stock.find(s => s.id === order.linked_stock_id || s.id === order._ngStockId || s.id === order._ngAllocatedStockId);
                      const draft = ngDraft(order);
                      const linkedNgLine = order._ngInvoiceNo ? ngInvoiceLineForOrder(order) : null;
                      const ngLocked = isNgInvoiceLocked(order);
                      const editingNg = !!invoiceEdit[`ng:${order.id}`] && !ngLocked;
                      const plannedQty = Math.max(0, +(linkedNgLine?.qty ?? "") || +draft.qty || +order._ngAllocatedQty || +order._ngDeductedQty || 0);
                      const plannedQty2 = Math.max(0, +draft.qty2 || +order._ngAllocatedQty2 || +order._ngDeductedQty2 || 0);
                      const computedRate = stockItem ? ngInvoiceRate(order, stockItem, plannedQty, draft) : 0;
                      const costRate = order._ngInvoiceNo && !editingNg ? +(linkedNgLine?.rate ?? order._ngRate ?? computedRate) || 0 : computedRate;
                      const lineAmount = order._ngInvoiceNo && !editingNg
                        ? +(linkedNgLine?.amt ?? order._ngAmount ?? Number((plannedQty * (costRate || 0)).toFixed(2))) || 0
                        : Number((plannedQty * (costRate || 0)).toFixed(2));
                      const customsDescVal = customsDescDraft[order.id] != null ? customsDescDraft[order.id] : (linkedNgLine?.acctDesc || order._ngCustomsDesc || ngCustomsDesc(order, stockItem) || productDescVal);
                      const hsnVal = linkedNgLine?.hsn || order._ngHsn || ngHsn(order, stockItem);
                      const earnedBasis = order._ngInvoiceNo && !editingNg ? +(order._ngEarnedAtCreate ?? orderEarnedValue(order)) || 0 : orderEarnedValue(order);
                      const shippingPaid = order._ngInvoiceNo && !editingNg ? +(order._ngShippingAtCreate ?? order.ship_cost ?? 0) || 0 : Math.max(0, +draft.shipCost || +order.ship_cost || 0);
                      const ngLineNo = ngLineNoForOrder(order);
                      const fieldReadOnly = !!order._ngInvoiceNo && !editingNg;
                      return (
                      <div style={{ background: C.surface, border: `1.5px solid ${order._ngInvoiceNo ? C.green : "#F56400"}`, borderLeft: `4px solid ${order._ngInvoiceNo ? C.green : "#F56400"}`, borderRadius: 10, padding: 14, marginBottom: 10 }}>
                        <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: 15, fontWeight: 850, color: C.ink }}>{order._ngInvoiceNo ? "NG purchase invoice recorded" : "Create NG purchase invoice"}</div>
                            <div style={{ fontSize: 12, color: C.inkMid, marginTop: 3, lineHeight: 1.4 }}>{order._ngInvoiceNo ? `Added to ${order._ngInvoiceNo}${ngLineNo ? ` line ${ngLineNo}` : ""} — stock recorded into Nikhil Gems at cost.` : "Records the allocated stock into Nikhil Gems at cost — the last step."}</div>
                            <div style={{ marginTop: 10, border: `1px solid ${C.border}`, borderRadius: 8, overflow: "hidden", background: C.card }}>
                              <div style={{ display: "grid", gridTemplateColumns: mob() ? "1fr" : "1.6fr 1.1fr .62fr .55fr .55fr .7fr .8fr", gap: 0, alignItems: "stretch" }}>
                                {[
                                  ["Customs desc", <input value={customsDescVal} readOnly={fieldReadOnly} onChange={e => setCustomsDescDraft(s => ({ ...s, [order.id]: e.target.value }))} placeholder="Natural mineral stone..." style={{ ...FI(), border: "none", borderRadius: 0, width: "100%", background: fieldReadOnly ? C.card : C.surface, color: fieldReadOnly ? C.ink : undefined }} />],
                                  ["Detail / product desc", <input value={productDescVal} readOnly={fieldReadOnly} onChange={e => setProductDescDraft(s => ({ ...s, [order.id]: e.target.value }))} placeholder="Alien Amethyst Dark" style={{ ...FI(), border: "none", borderRadius: 0, width: "100%", background: fieldReadOnly ? C.card : C.surface, color: fieldReadOnly ? C.ink : undefined }} />],
                                  ["HSN", <input value={hsnVal} readOnly style={{ ...FI(), border: "none", borderRadius: 0, width: "100%", background: C.surface, color: C.inkMid }} />],
                                  ["Qty", <input value={fieldReadOnly ? String(plannedQty || "") : draft.qty} readOnly={fieldReadOnly} onChange={e => updNg(order, { qty: e.target.value.replace(/[^0-9.]/g, "") })} placeholder="0.146" style={{ ...FI(), border: "none", borderRadius: 0, width: "100%", background: fieldReadOnly ? C.card : C.surface, color: fieldReadOnly ? C.ink : undefined }} />],
                                  ["Unit", <input value={stockItem?.unit || ""} readOnly style={{ ...FI(), border: "none", borderRadius: 0, width: "100%", background: C.surface, color: C.inkMid }} />],
                                  ["Rate", <input value={fieldReadOnly ? String(costRate || "") : (draft.rate !== "" && draft.rate != null ? draft.rate : String(costRate || ""))} readOnly={fieldReadOnly} onChange={e => updNg(order, { rate: e.target.value.replace(/[^0-9.]/g, "") })} placeholder="0" style={{ ...FI(), border: "none", borderRadius: 0, width: "100%", background: fieldReadOnly ? C.card : C.surface, color: fieldReadOnly ? C.ink : undefined }} />],
                                  ["Amount", <div style={{ padding: "10px 9px", fontSize: 12, fontWeight: 850, color: C.ink }}>{money(lineAmount, "INR")}</div>],
                                ].map(([label, field]) => (
                                  <label key={label} style={{ display: "block", borderRight: mob() ? "none" : `1px solid ${C.border}`, borderBottom: mob() ? `1px solid ${C.border}` : "none" }}>
                                    <div style={{ padding: "7px 9px 0", fontSize: 9, color: C.inkFaint, fontWeight: 850, textTransform: "uppercase", letterSpacing: .35 }}>{label}</div>
                                    <div>{field}</div>
                                  </label>
                                ))}
                              </div>
                              <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", padding: 10, borderTop: `1px solid ${C.border}`, background: C.surface }}>
                                <label style={{ fontSize: 10, fontWeight: 850, color: C.inkFaint, textTransform: "uppercase" }}>Cost calculator
                                  <select value={order._ngInvoiceNo && !editingNg ? (order._ngCostMode || draft.costMode || "earned") : (draft.costMode || "earned")} disabled={fieldReadOnly} onChange={e => updNg(order, { costMode: e.target.value, rate: "" })} style={{ ...FI(), marginLeft: 8, padding: "7px 8px", fontSize: 11, opacity: fieldReadOnly ? .75 : 1 }}>
                                    <option value="earned">(Earned - shipping) / 3</option>
                                    <option value="stock">Stock cost x multiplier</option>
                                  </select>
                                </label>
                                {(draft.costMode || "earned") === "stock" && <label style={{ fontSize: 10, fontWeight: 850, color: C.inkFaint, textTransform: "uppercase" }}>Multiplier
                                  <input value={draft.multiplier ?? "2"} onChange={e => updNg(order, { multiplier: e.target.value.replace(/[^0-9.]/g, ""), rate: "" })} style={{ ...FI(), marginLeft: 8, width: 70, padding: "7px 8px", fontSize: 11 }} />
                                </label>}
                                <span style={{ fontSize: 11, color: C.inkMid }}>
                                  {(draft.costMode || "earned") === "stock"
                                    ? `Stock cost ${money(+(stockItem?.costPrice || 0), "INR")} / ${stockItem?.unit || "unit"} x ${draft.multiplier || 2}`
                                    : `Earned ${money(earnedBasis, "INR")} - shipping ${money(shippingPaid, "INR")} = ${money(Math.max(0, earnedBasis - shippingPaid), "INR")}; cost pool / 3`}
                                </span>
                                {plannedQty2 > 0 && <span style={{ fontSize: 11, color: C.green, fontWeight: 750 }}>Also deducted {plannedQty2} {stockItem?.unit2 || "pcs"} from stock</span>}
                              </div>
                            </div>
                            <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "flex-end", marginTop: 8 }}>
                              {!order._ngInvoiceNo && <>
                                <label style={{ fontSize: 10, fontWeight: 800, textTransform: "uppercase", letterSpacing: .5, color: C.inkFaint }}>NG invoice<div style={{ marginTop: 4 }}>
                                  <select value={mode} onChange={e => setNgInvoiceMode(s => ({ ...s, [order.id]: e.target.value }))} style={{ ...FI(), minWidth: 230, padding: "7px 8px", fontSize: 11, cursor: "pointer" }}>
                                    {targetNg && <option value="latest">Add to {monthLabel(orderDate(order))} Atyahara draft: {targetNg.invNo}</option>}
                                    <option value="new">Create new invoice: {nextNgNo}</option>
                                  </select>
                                </div></label>
                                <select value={order.listing_shape || ""} onChange={e => setOrderShape(order, e.target.value)} style={{ ...FI(), minWidth: 200, padding: "7px 8px", fontSize: 11, cursor: "pointer" }}>
                                  <option value="">Auto-detect customs shape</option>
                                  {order.listing_shape && !customsShapes.includes(order.listing_shape) && <option value={order.listing_shape}>{order.listing_shape}</option>}
                                  {customsShapes.map(s => <option key={s} value={s}>{s}</option>)}
                                </select>
                              </>}
                            </div>
                            {monthChanged && !order._ngInvoiceNo && (
                              <div style={{ marginTop: 8, fontSize: 11, color: C.amber, background: C.amberBg, border: `1px solid ${C.amber}30`, borderRadius: 8, padding: "7px 9px", fontWeight: 750 }}>
                                Last Atyahara NG draft is {priorNg.invNo} for {monthLabel(priorNg.date || priorNg.createdAt)}. This order is {monthLabel(orderDate(order))}, so start the new month invoice.
                              </div>
                            )}
                          </div>
                          <div style={{ display: "flex", gap: 8, alignItems: "center", flexShrink: 0, flexWrap: "wrap", justifyContent: "flex-end" }}>
                            {order._ngInvoiceNo && <>
                              <button onClick={() => onViewInvoicePdf?.({ company: "ng", invNo: order._ngInvoiceNo, receiptId: etsyReceiptId(order) })} style={{ background: C.card, color: C.ink, border: `1px solid ${C.border}`, borderRadius: 8, padding: "8px 12px", fontSize: 12, fontWeight: 800, cursor: "pointer", whiteSpace: "nowrap" }}>View PDF</button>
                              <button onClick={() => onOpenInvoice?.({ company: "ng", invNo: order._ngInvoiceNo, receiptId: etsyReceiptId(order) })} style={{ background: C.surface, color: C.ink, border: `1px solid ${C.border}`, borderRadius: 8, padding: "8px 12px", fontSize: 12, fontWeight: 800, cursor: "pointer", whiteSpace: "nowrap" }}>Go to invoice module</button>
                              {ngLocked
                                ? <span style={{ background: C.card, color: C.inkFaint, border: `1px solid ${C.border}`, borderRadius: 8, padding: "8px 12px", fontSize: 12, fontWeight: 800, whiteSpace: "nowrap" }}>Locked</span>
                                : <button onClick={() => setInvoiceEdit(s => ({ ...s, [`ng:${order.id}`]: !s[`ng:${order.id}`] }))} style={{ background: C.surface, color: C.ink, border: `1px solid ${C.border}`, borderRadius: 8, padding: "8px 12px", fontSize: 12, fontWeight: 800, cursor: "pointer", whiteSpace: "nowrap" }}>Edit</button>}
                            </>}
                            <button onClick={() => addOrderToNg(order)} disabled={!!order._ngInvoiceNo || !!ngDraft(order).loading || !order.linked_stock_id} style={{ background: order._ngInvoiceNo ? C.green : C.purple, color: "#fff", border: "none", borderRadius: 8, padding: "9px 16px", fontSize: 12.5, fontWeight: 850, cursor: order._ngInvoiceNo || ngDraft(order).loading || !order.linked_stock_id ? "default" : "pointer", opacity: order._ngInvoiceNo || ngDraft(order).loading || !order.linked_stock_id ? .6 : 1, whiteSpace: "nowrap" }}>{order._ngInvoiceNo ? "Added" : ngDraft(order).loading ? "Creating…" : "Create invoice"}</button>
                          </div>
                        </div>
                        {order._ngInvoiceNo && editingNg && (
                          <div style={{ marginTop: 10, display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", background: C.card, border: `1px solid ${C.border}`, borderRadius: 8, padding: 10 }}>
                            <span style={{ fontSize: 12, color: C.inkMid, fontWeight: 750 }}>Edits here update the matching line in {order._ngInvoiceNo}.</span>
                            <button onClick={() => saveNgInvoiceEdits(order)} disabled={!!ngDraft(order).loading} style={{ background: C.green, color: "#fff", border: "none", borderRadius: 8, padding: "8px 12px", fontSize: 12, fontWeight: 850, cursor: ngDraft(order).loading ? "wait" : "pointer", opacity: ngDraft(order).loading ? .7 : 1 }}>Save edits</button>
                          </div>
                        )}
                        {order._ngInvoiceNo && <div style={{ marginTop: 8, fontSize: 11, color: C.green, fontWeight: 700 }}>Linked to <button onClick={() => onOpenInvoice?.({ company: "ng", invNo: order._ngInvoiceNo, receiptId: etsyReceiptId(order) })} title="Open this invoice in the invoice module" style={{ border: "none", background: "transparent", color: C.green, fontSize: 11, fontWeight: 800, cursor: "pointer", textDecoration: "underline", padding: 0 }}>{order._ngInvoiceNo}</button>{ngLineNo ? ` · line ${ngLineNo}` : ""} · <button onClick={() => patchOrder(order, { _ngInvoiceNo: "", _ngCustomsDesc: "", _ngLineNo: "", _ngLineId: "", _ngRate: "", _ngAmount: "", _ngUnit: "", _ngHsn: "", _ngEarnedAtCreate: "", _ngShippingAtCreate: "", _ngCostMode: "", _ngDeductedQty: "", _ngDeductedQty2: "", _ngStockId: "", _ngInvoicedAt: "" })} style={{ border: "none", background: "transparent", color: C.inkMid, fontSize: 11, cursor: "pointer", textDecoration: "underline", padding: 0 }}>unlink / remake</button></div>}
                        {!order.linked_stock_id && !order._ngInvoiceNo && <div style={{ marginTop: 8, fontSize: 11, color: C.inkFaint }}>Choose a physical stock item in step 2 first.</div>}
                      </div>
                      );
                    })()}
                    {!cancelled && isFulfilOrder(order) && order._ngInvoiceNo && <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "13px 16px", borderRadius: 10, background: C.greenBg, border: `1.5px solid ${C.green}`, color: C.green, fontSize: 13, fontWeight: 800, marginBottom: 10 }}><span style={{ fontSize: 18, lineHeight: 1 }}>✓</span><span>Fulfilment complete · {shipMeta(order).done} · {salesInvNo(order) || "Sales invoice"} · {order._ngInvoiceNo}</span></div>}
                    {detailsOpen[order.id] && (() => {
                      const earnings = deriveEtsyEarnings(order);
                      return <div style={{ display: "grid", gridTemplateColumns: mob() ? "1fr 1fr" : "repeat(4,1fr)", gap: 10 }}>
                      {[
                        ["Platform ID",   order.platform_order_id || order.etsy_receipt_id || "—"],
                        ["Transaction",   order.etsy_transaction_id || order.transaction_id || "—"],
                        ["Date & time",   orderDateTimeLabel(order)],
                        ["Buyer",         order.buyer_name || "—"],
                        ["Email",         order.buyer_email || "—"],
                        ["Country",       order.buyer_country || "—"],
                        // Item money: list price → coupon discount → what the buyer actually paid.
                        ...(order.list_price != null && +order.discount > 0 ? [
                          ["List Price",  money(order.list_price, order.currency)],
                          ["Discount",    `-${money(order.discount, order.currency)}`],
                        ] : []),
                        ["Sale Price",    money(order.sale_price, order.currency)],
                        ...(order.order_shipping != null ? [["Shipping", money(order.order_shipping, order.currency)]] : []),
                        ...(order.order_tax > 0 ? [["Tax (Etsy)", money(order.order_tax, order.currency)]] : []),
                        ...(order.order_total != null && !hideMoney ? [["Buyer Paid", money(order.order_total, order.currency)]] : []),
                        ...(earnings.fees > 0 ? [["Etsy fees", `-${money(earnings.fees, order.fees_currency || order.currency)}`]] : []),
                        ...(earnings.net > 0 ? [["Earned", money(earnings.net, order.fees_currency || order.currency)]] : []),
                        ["SKU",           order.listing_sku || "—"],
                        ...(order.variations || []).filter(v => v && (v.name || v.value)).map(v => [v.name || "Option", v.value || "—"]),
                        ["Status",        shipped ? "Shipped" : "Unshipped"],
                        ["Reference",     order.order_number || "—"],
                        ["Material",      order.listing_material || "—"],
                        ["Shape",         "__shape_select__"],
                        ["Created",       order.created_at ? orderDateTimeLabel(order) : "—"],
                      ].map(([k, v]) => (
                        <div key={k} style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 8, padding: "8px 10px", minWidth: 0 }}>
                          <div style={{ fontSize: 9, fontWeight: 800, textTransform: "uppercase", letterSpacing: .5, color: C.inkFaint, marginBottom: 3 }}>
                            {k}{k === "Shape" ? <span title="Drives the customs/bill description on the invoice" style={{ marginLeft: 4, color: C.gold }}>· customs</span> : null}
                          </div>
                          {v === "__shape_select__" ? (
                            <select
                              value={order.listing_shape || ""}
                              onChange={e => setOrderShape(order, e.target.value)}
                              style={{ width: "100%", border: `1px solid ${C.border}`, borderRadius: 6, background: C.card, color: order.listing_shape ? C.ink : C.inkFaint, fontSize: 12, fontWeight: 600, padding: "3px 4px", cursor: "pointer" }}>
                              <option value="">Auto (AI on invoice)</option>
                              {order.listing_shape && !customsShapes.includes(order.listing_shape) && (
                                <option value={order.listing_shape}>{order.listing_shape}</option>
                              )}
                              {customsShapes.map(s => <option key={s} value={s}>{s}</option>)}
                            </select>
                          ) : (
                            <div style={{ fontSize: 12, color: C.ink, fontWeight: 600, overflowWrap: "anywhere" }}>{v}</div>
                          )}
                        </div>
                      ))}
                    </div>;
                    })()}
                    {detailsOpen[order.id] && isEtsyOrder(order) && (
                      <div style={{ marginTop: 8, display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                        <button onClick={() => refreshOrderEarned(order)} disabled={!!earnedRefreshing[order.id]} title="Pull the exact 'you earned' from Etsy's payment ledger for this order" style={{ background: C.surface, color: C.ink, border: `1px solid ${C.border}`, borderRadius: 8, padding: "7px 12px", fontSize: 12, fontWeight: 800, cursor: earnedRefreshing[order.id] ? "wait" : "pointer", opacity: earnedRefreshing[order.id] ? .6 : 1 }}>
                          {earnedRefreshing[order.id] ? "Refreshing…" : "↻ Refresh earned from Etsy"}
                        </button>
                        {String(order.etsy_fee_source || "").includes("estimate") && (
                          <span style={{ fontSize: 11, color: C.amber, fontWeight: 700 }}>Earned is estimated — Etsy's exact fees post a day or two after the sale.</span>
                        )}
                      </div>
                    )}
                    {detailsOpen[order.id] && order.notes && (
                      <div style={{ marginTop: 10, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 8, padding: "9px 11px" }}>
                        <div style={{ fontSize: 9, fontWeight: 800, textTransform: "uppercase", letterSpacing: .5, color: C.inkFaint, marginBottom: 3 }}>Notes</div>
                        <div style={{ fontSize: 12, color: C.inkMid, lineHeight: 1.45 }}>{order.notes}</div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════════════════
   PLATFORM VIEW  — one platform's listings + live stats
══════════════════════════════════════════════════════════════════════════ */
/* ══════════════════════════════════════════════════════════════════════════
   ETSY LIVE VIEW  — fetches real data directly from Etsy API
══════════════════════════════════════════════════════════════════════════ */
/* ══════════════════════════════════════════════════════════════════════════
   ETSY SHOP MANAGER — fast load, edit listings, full orders + customers
══════════════════════════════════════════════════════════════════════════ */
// Bump this to discard every stored cache — the shape changed, or what's in it
// can no longer be trusted. It is the only thing that should force a cold load.
const ETSY_CACHE_BASE = "ng-etsy-v4";

function EtsyLiveView({ onCrossPost, onPushEE, shop = "atyahara", erpListings = [], onEditLocal }) {
  /* One view, either Etsy shop. For EarthEditions every /api/etsy call here
     names the shop, and Atyahara's browser token is never sent (that shop's
     login lives on the server); its cache and its listings' platform entry
     (platforms.etsy_ee) are its own. */
  // Push to EarthEditions: which Atyahara pieces are on EE already, and the
  // ones sent from here this session.
  const [eePush, setEePush] = useState({});
  const [eeLinked, setEeLinked] = useState(() => new Set());
  useEffect(() => {
    if (!onPushEE) return;
    loadK(LIST_KEY).then(all => setEeLinked(new Set((all || []).filter(x => x?.platforms?.etsy_ee?.listing_id && x.platforms?.etsy?.listing_id).map(x => String(x.platforms.etsy.listing_id))))).catch(() => {});
  }, []);
  const ee = shop === "earth";
  const ETSY_CACHE = ee ? `${ETSY_CACHE_BASE}-earth` : ETSY_CACHE_BASE;
  const pkey = ee ? "etsy_ee" : "etsy";
  const fetch = !ee ? window.fetch.bind(window) : (url, opts = {}) => {
    const u = String(url);
    if (!u.startsWith("/api/etsy?")) return window.fetch(url, opts);
    const headers = { ...(opts.headers || {}) };
    delete headers["X-Etsy-Token"];
    return window.fetch(`${u}&shop=earth`, { ...opts, headers });
  };
  const loadCache = () => { try { return JSON.parse(localStorage.getItem(ETSY_CACHE)||"{}"); } catch { return {}; } };
  const c0 = loadCache();

  const [subTab,    setSubTab]    = useState("listings");
  const [listings,  setListings]  = useState(c0.listings || []);
  const [orders,    setOrders]    = useState(c0.orders   || []);
  const [hasOAuth,  setHasOAuth]  = useState(null); // null = unknown (loading), false = no token, true = connected
  const [loading,   setLoading]   = useState(!(c0.listings?.length));
  const [syncing,   setSyncing]   = useState(false);
  const [error,     setError]     = useState(null);
  const [search,    setSearch]    = useState("");
  const [expanded,  setExpanded]  = useState(null);
  const [etsyFulfill, setEtsyFulfill] = useState({});
  const [etsyInvoice, setEtsyInvoice] = useState({});

  const [listingErr,   setListingErr]   = useState(null);
  const [stFilter,     setStFilter]     = useState("active");
  const [filterTags,     setFilterTags]     = useState(new Set());
  const [sections,       setSections]       = useState([]);
  const [filterSection,  setFilterSection]  = useState(null);
  // The grid shows 100 at a time; a new filter or search starts again at page one.
  const LIVE_PAGE = 100;
  const [livePage, setLivePage] = useState(0);
  const [etsySort, setEtsySort] = useState("");
  useEffect(() => { setLivePage(0); }, [stFilter, filterSection, filterTags, search]);
  const [activeSales,    setActiveSales]    = useState([]);
  const [orderFilter,    setOrderFilter]    = useState("all");
  const [editL,        setEditL]        = useState(null);
  const [editForm,     setEditForm]     = useState({});
  const [editImages,   setEditImages]   = useState([]);
  /* Etsy doesn't return videos with the listing the way it returns images, so
     they are fetched per listing when the editor opens. Without this the shop's
     videos were invisible here and there was no way to get one into the
     library — the listing looked like it had none. */
  const [editVideos,   setEditVideos]   = useState([]);
  const [videosLoading,setVideosLoading]= useState(false);
  const [imgUploading, setImgUploading] = useState(false);
  const [showPicker,   setShowPicker]   = useState(false);
  const [pickerSearch, setPickerSearch] = useState("");
  const [libSave,      setLibSave]      = useState(null); // {urls, name, category, notes, saving} when saving into the library
  const [libEntries,   setLibEntries]   = useState([]);
  const [saving,       setSaving]       = useState(false);
  const [saveErr,      setSaveErr]      = useState(null);
  const [toast,        setToast]        = useState("");
  const [tagInput,     setTagInput]     = useState("");
  const [showCalc,     setShowCalc]     = useState(false);
  // Price calculator state
  const [calcWeight,   setCalcWeight]   = useState("");
  const [calcUnit,     setCalcUnit]     = useState("g");   // "g" or "kg"
  const [calcCostPer,  setCalcCostPer]  = useState("");    // cost per unit
  const [calcMarkup,   setCalcMarkup]   = useState("300"); // % markup
  const [calcFees,     setCalcFees]     = useState("9.5"); // etsy fee %

  const showToast = m => { setToast(m); setTimeout(() => setToast(""), 3500); };

  const fmtCur = (amt, div, code) => {
    const v = (amt||0) / (div||100);
    const s = code==="USD"?"$":code==="GBP"?"£":code==="EUR"?"€":code==="INR"?"₹":(code||"$");
    return `${s}${v.toLocaleString("en-IN",{minimumFractionDigits:2,maximumFractionDigits:2})}`;
  };
  const fmtDate = ts => ts ? new Date(ts*1000).toLocaleDateString("en-IN",{day:"numeric",month:"short",year:"numeric"}) : "—";

  // Incremental-sync tuning. A full sync re-pulls every paid receipt (slow, grows with the shop);
  // an incremental sync only asks Etsy for receipts created since the newest one we already have.
  const FULL_RESYNC_MS = 24 * 60 * 60 * 1000;        // force a full resync at most once a day (catches status flips on old orders)
  const INCREMENTAL_BUFFER_S = 3 * 24 * 60 * 60;     // re-pull the last few days so recent shipping/status changes stay fresh

  /* A thousand enriched receipts and a full catalog can exceed the ~5MB
     localStorage quota, and the write then throws. Swallowing that leaves no
     cache at all, so the next visit is a cold load — the slow path, forever,
     invisibly. Drop order history until it fits instead: the listings and the
     newest receipts are what the screen opens with, and the rest comes back on
     the next sync. Newest-first also keeps the incremental cursor correct. */
  const saveCache = (ls, os, fullSynced) => {
    const prev = loadCache();
    const write = rows => localStorage.setItem(ETSY_CACHE, JSON.stringify({
      listings: ls, orders: rows, syncedAt: Date.now(),
      lastFullSync: fullSynced ? Date.now() : (prev.lastFullSync || 0),
      ordersTrimmed: rows.length < (os?.length || 0) ? (os.length - rows.length) : 0,
    }));
    const newest = sortEtsyReceipts(os);
    for (const n of [newest.length, 400, 150, 50, 0]) {
      try { write(newest.slice(0, n)); return; } catch {}
    }
  };

  const etsyMoney = m => (m?.amount || 0) / (m?.divisor || 100);
  const etsyReceiptTs = o => o?.create_timestamp || o?.creation_tsz || o?.created_timestamp || o?.update_timestamp || 0;
  const sortEtsyReceipts = rows => [...(rows || [])].sort((a, b) => etsyReceiptTs(b) - etsyReceiptTs(a));
  const mergeEtsyReceipts = (existing = [], fresh = []) => {
    const byId = new Map();
    existing.forEach(o => byId.set(String(o.receipt_id), o));
    fresh.forEach(o => {
      const key = String(o.receipt_id);
      byId.set(key, { ...(byId.get(key) || {}), ...o });
    });
    return sortEtsyReceipts([...byId.values()]);
  };
  const etsyOrderDate = o => {
    const ts = o.create_timestamp || o.creation_tsz || o.created_timestamp || o.update_timestamp;
    return ts ? new Date(ts * 1000).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10);
  };
  const etsyBuyerEmail = o => o.buyer_email || o.email || o.customer_email || o.customer?.email || o.buyer?.email || "";
  const receiptTrackingCode = o => o.tracking_code || o.tracking_number || o.shipments?.[0]?.tracking_code || o.shipments?.[0]?.tracking_number || "";
  const receiptCarrierName = o => o.carrier_name || o.shipping_carrier || o.shipments?.[0]?.carrier_name || o.shipments?.[0]?.carrier || "other";
  const receiptShippedAt = o => {
    const shipment = o?.shipments?.[0] || {};
    const ts = o?.shipped_timestamp || o?.ship_date || o?.shipped_at ||
      shipment.shipped_timestamp || shipment.shipment_notification_timestamp || shipment.mail_date ||
      shipment.created_timestamp || shipment.created_at;
    if (!ts) return "";
    if (typeof ts === "number") return new Date(ts * 1000).toISOString();
    const d = new Date(ts);
    return Number.isNaN(d.getTime()) ? "" : d.toISOString();
  };
  const receiptIsShipped = o => {
    const status = String(o?.status || o?.shipping_status || "").toLowerCase();
    return !!(
      o?.is_shipped ||
      o?.was_shipped ||
      receiptTrackingCode(o) ||
      (o?.shipments || []).length ||
      ["shipped", "fulfilled", "pre_transit", "in_transit", "delivered"].includes(status)
    );
  };

  const etsyListingImage = listing => {
    const imgs = listing?.images || listing?.Images || [];
    const img = [...imgs].sort((a, b) => (a.rank || 0) - (b.rank || 0))[0] || listing?.main_image;
    return img?.url_570xN || img?.url_fullxfull || img?.url_170x135 || img?.url_75x75 || "";
  };

  const syncOrdersToERP = async (rawOrders, etsyListings = []) => {
    const [erpListings, erpOrders] = await Promise.all([loadK(LIST_KEY), loadK(ORDERS_KEY)]);
    const listingByEtsyId = {};
    (erpListings || []).forEach(l => {
      const id = l.platforms?.[pkey]?.listing_id;
      if (id) listingByEtsyId[String(id)] = l;
    });
    const liveListingByEtsyId = {};
    (etsyListings || []).forEach(l => {
      const id = l.listing_id || l.listingId || l.id;
      if (id) liveListingByEtsyId[String(id)] = l;
    });
    const normalized = [];
    (rawOrders || []).forEach(o => {
      const txns = o.transactions?.length ? o.transactions : [null];
      txns.forEach((txn, idx) => {
        const etsyListingId = txn?.listing_id;
        const linked = etsyListingId ? listingByEtsyId[String(etsyListingId)] : null;
        const liveListing = etsyListingId ? liveListingByEtsyId[String(etsyListingId)] : null;
        const currency = txn?.price?.currency_code || o.grandtotal?.currency_code || "USD";
        const lineMoney = etsyReceiptLineMoney(o, txn, txns);
        const id = `etsy-${o.receipt_id}-${txn?.transaction_id || etsyListingId || idx}`;
        const shipped = receiptIsShipped(o);
        normalized.push({
          id,
          order_number:      `ETSY-${o.receipt_id}${txns.length > 1 ? `-${idx + 1}` : ""}`,
          listing_id:        linked?.id || "",
          listing_title:     txn?.title || linked?.title || `Etsy order #${o.receipt_id}`,
          listing_material:  linked?.material || "",
          listing_shape:     linked?.shape || "",
          listing_sku:       txn?.sku || linked?.sku || "",
          listing_image:     txn?.image_data?.url_570xN || txn?.image_data?.url_fullxfull || txn?.image_data?.url_170x135 || txn?.image_data?.url_75x75 || etsyListingImage(liveListing) || linked?.images?.[0] || "",
          platform:          "etsy",
          ...(ee ? { etsy_shop: "earth" } : {}),
          platform_order_id: String(o.receipt_id),
          etsy_listing_id:   etsyListingId || "",
          etsy_receipt_id:   o.receipt_id,
          etsy_transaction_id: txn?.transaction_id || "",
          ship_by:           etsyShipBy(txn),
          ...lineMoney,
          currency,
          buyer_name:        o.name || etsyBuyerEmail(o) || "",
          buyer_country:     o.country_iso || "",
          buyer_email:       etsyBuyerEmail(o),
          ship_name:         o.name || "",
          ship_address1:     o.first_line || "",
          ship_address2:     o.second_line || "",
          ship_city:         o.city || "",
          ship_state:        o.state || "",
          ship_postcode:     o.zip || "",
          ship_country:      o.country_iso || "",
          ship_phone:        o.phone || o.formatted_phone || "",
          status:            shipped ? "shipped" : "sold",
          tracking_code:     receiptTrackingCode(o),
          tracking_number:   receiptTrackingCode(o),
          carrier_name:      receiptCarrierName(o),
          shipped_at:        shipped ? receiptShippedAt(o) || new Date().toISOString() : "",
          date:              etsyOrderDate(o),
          notes:             o.message_from_buyer || "",
          created_at:        new Date((o.create_timestamp || o.creation_tsz || Date.now() / 1000) * 1000).toISOString(),
          source:            "etsy-sync",
        });
      });
    });
    if (!normalized.length) return;
    // Preserve ERP-local fulfilment state that the Etsy receipt doesn't carry —
    // stock allocation, sales/NG invoice links, ship cost, shape, etc. Merge fresh
    // Etsy data OVER the existing order instead of replacing it, so completed steps
    // don't get wiped every time this re-syncs (was: steps reverting to 0/4).
    const existingById = new Map((erpOrders || []).map(o => [o.id, o]));
    const importedIds = new Set(normalized.map(o => o.id));
    const mergedRows = normalized.map(o => {
      const prev = existingById.get(o.id);
      return prev ? { ...prev, ...o } : o;
    });
    const next = [...mergedRows, ...(erpOrders || []).filter(o => !importedIds.has(o.id))];
    /* Every cached receipt comes through here on each Etsy load, and each save
       rewrites the whole orders record, so only new orders and ones Etsy
       actually changed are saved. A ship time Etsy didn't give is filled with
       "now", so a re-stamped one on an order already marked shipped is no change. */
    const changedRows = mergedRows.filter(o => {
      const prev = existingById.get(o.id);
      if (!prev) return true;
      return !(prev.shipped_at && o.shipped_at ? sameApartFrom(o, prev, "shipped_at") : sameApartFrom(o, prev));
    });
    for (const order of changedRows) await upsertItemK(ORDERS_KEY, order, { prepend: true });
    window.dispatchEvent(new CustomEvent("ng-orders-updated", { detail: next }));
  };

  // ── Token management — localStorage first, fall back to shared Supabase session
  const getToken = getEtsyToken; // shared module-level helper (refresh + Supabase fallback)

  const fetchAll = async (bg=false, forceFull=false) => {
    bg ? setSyncing(true) : setLoading(true);
    setError(null); setListingErr(null);
    try {
      const tok = await getToken();
      const authHdr = tok ? { "X-Etsy-Token": tok } : {};

      // Fast first paint (only when there's nothing cached to show): grab the first
      // active page and render it immediately, clearing the blocking spinner, while the
      // full throttled catalog + orders keep loading below and replace it.
      if (!bg) {
        try {
          const r0 = await fetch("/api/etsy?action=listings&limit=100", { headers: authHdr });
          if (r0.ok) { const d0 = await r0.json(); if (d0.results?.length) { setListings(d0.results); setLoading(false); setSyncing(true); } }
        } catch {}
      }

      // Decide incremental vs full sync for orders. Incremental only when we already have
      // cached orders, this isn't a forced full refresh, and we've done a full resync recently.
      const cache = loadCache();
      const haveOrders = (orders?.length || 0) > 0;
      const fullDue = (Date.now() - (cache.lastFullSync || 0)) >= FULL_RESYNC_MS;
      const doFullOrders = forceFull || !haveOrders || fullDue;
      let ordersUrl = `/api/etsy?action=orders&limit=100&enrich=true&_=${Date.now()}`;
      if (!doFullOrders) {
        const newestTs = orders.reduce((m, o) => Math.max(m, etsyReceiptTs(o)), 0);
        if (newestTs > 0) ordersUrl += `&min_created=${Math.max(0, Math.floor(newestTs - INCREMENTAL_BUFFER_S))}`;
      }

      /* Every listing, 100 at a time, one Etsy request per call. listings_all
         did all the pages in one server call, and with 1,100+ active listings
         that ran past its time limit — the tab then fell back to the first 100.
         Each page shows as it lands; a busy Etsy (429) is waited out. */
      const loadAllListings = async () => {
        const out = [], stateErrors = [], seen = new Set();
        const sleep = ms => new Promise(r => setTimeout(r, ms));
        // Every state the tab sorts by, drafts included: the header counted
        // drafts but they were never fetched, so it always said 0.
        for (const state of ["active", "draft", "expired", "sold_out"]) {
          for (let offset = 0; ; offset += 100) {
            let r;
            for (let a = 0; a < 4; a++) {
              r = await fetch(`/api/etsy?action=listings&state=${state}&limit=100&offset=${offset}`, { headers: authHdr });
              if (r.status !== 429) break;
              await sleep(800 * (a + 1));
            }
            if (!r.ok) { const e = await r.json().catch(() => ({})); stateErrors.push({ state, error: e.error || `HTTP ${r.status}` }); break; }
            const d = await r.json();
            for (const l of d.results || []) if (!seen.has(l.listing_id)) { seen.add(l.listing_id); out.push(l); }
            setListings([...out]);
            if ((d.results || []).length < 100 || offset + 100 >= (d.count || 0)) break;
            await sleep(250);
          }
        }
        return { ok: true, json: async () => ({ results: out, stateErrors: stateErrors.length ? stateErrors : undefined }) };
      };
      const [pr, lr, or_, sr, dr] = await Promise.all([
        fetch("/api/etsy?action=ping", { headers: authHdr }),
        loadAllListings(),
        fetch(ordersUrl, { headers: authHdr, cache: "no-store" }),
        fetch("/api/etsy?action=sections", { headers: authHdr }),
        fetch("/api/etsy?action=discounts", { headers: authHdr }),
      ]);
      const pd = await pr.json();
      if (!pr.ok) { setError(pd.error || "Etsy connection failed"); return; }
      const oauth = !!pd.has_oauth_token;
      setHasOAuth(oauth);

      // listings_all now paginates all states sequentially + throttled on the server
      // (avoids Etsy's per-second rate limit), so just use it. Single-page fallback
      // only if it returned nothing.
      let newListings = [];
      if (lr.ok) {
        const ld = await lr.json();
        newListings = ld.results || [];
        if (ld.stateErrors?.length) {
          const msgs = ld.stateErrors.map(e => `${e.state}: ${e.error}`).join(" · ");
          setListingErr(`Some listing states failed — ${msgs}`);
        }
      }
      if (newListings.length === 0) {
        const fb = await fetch("/api/etsy?action=listings&limit=100", { headers: authHdr });
        if (fb.ok) { const fbd = await fb.json(); newListings = fbd.results || []; }
        else { const fbe = await fb.json().catch(() => ({})); setListingErr(fbe.error || "Listings fetch failed"); }
      }
      setListings(newListings);

      let newOrders = orders;
      let ordersFullSynced = false;
      if (oauth && or_.ok) {
        const od = await or_.json();
        newOrders = mergeEtsyReceipts(orders, od.results || []);
        setOrders(newOrders);
        ordersFullSynced = doFullOrders; // only mark a full resync done when the orders fetch actually succeeded
        syncOrdersToERP(newOrders, newListings).catch(e => console.warn("Etsy order ERP sync failed:", e));
      }
      if (sr.ok) { const sd = await sr.json(); setSections(sd.results||[]); }
      if (dr.ok) {
        const dd = await dr.json();
        const now = Date.now() / 1000;
        const active = (dd.results||[]).filter(d =>
          d.seller_active &&
          (!d.start_date || d.start_date <= now) &&
          (!d.end_date   || d.end_date   >= now)
        );
        setActiveSales(active);
      }
      saveCache(newListings, newOrders, ordersFullSynced);
    } catch (e) { setError(e.message); }
    setLoading(false); setSyncing(false);
  };

  useEffect(() => {
    const STALE_MS = 10 * 60 * 1000; // 10 minutes
    const cacheAge = c0.syncedAt ? Date.now() - c0.syncedAt : Infinity;
    /* Freshness is the timestamp's job alone. This used to also call a cache of
       under 200 listings stale, as a way of discarding caches written before the
       catalog paginated — but a shop with 100 listings then failed that test on
       every visit, so the cache never counted as fresh and every open re-pulled
       the whole catalog and a thousand enriched receipts. The cache key carries a
       version for that job instead. */
    const cacheStale = cacheAge >= STALE_MS;
    if (c0.listings?.length > 0 && !cacheStale) {
      // Cache is fresh — show instantly, no API call
      getToken().then(tok => setHasOAuth(!!tok));
    } else {
      fetchAll(c0.listings?.length > 0); // full load or background if cache exists
    }
    // Listen for OAuth popup completing — auto-refresh when it does
    const onMsg = (e) => {
      if (e.data?.type === "etsy-auth-complete") {
        localStorage.removeItem(ETSY_CACHE);
        fetchAll(false);
      }
    };
    window.addEventListener("message", onMsg);
    return () => window.removeEventListener("message", onMsg);
  }, []);

  const openEdit = l => {
    /* Edit opens the piece's main listing editor, so every channel stays
       uniform; only an Etsy listing the ERP doesn't know gets the quick Etsy editor. */
    const own = onEditLocal && erpListings.find(x => String(x?.platforms?.[pkey]?.listing_id || "") === String(l.listing_id));
    if (own) { onEditLocal(own); return; }
    const price = l.price ? (l.price.amount / (l.price.divisor||100)) : 0;
    setEditL(l);
    setEditForm({ title: l.title||"", description: l.description||"", price: price.toFixed(2),
      quantity: l.quantity||1, tags: [...(l.tags||[])], state: l.state||"active" });
    setEditImages(l.images ? [...l.images].sort((a,b)=>(a.rank||0)-(b.rank||0)) : []);
    setSaveErr(null); setTagInput(""); setShowPicker(false);
    setEditVideos([]); setVideosLoading(true);
    (async () => {
      try {
        const tok = await getToken();
        const r = await fetch(`/api/etsy?action=listing_videos&listing_id=${l.listing_id}`, { headers: tok ? { "X-Etsy-Token": tok } : {} });
        const d = await r.json().catch(() => ({}));
        setEditVideos(r.ok ? (d.results || []) : []);
      } catch { setEditVideos([]); } finally { setVideosLoading(false); }
    })();
  };

  const addTag = () => {
    const t = tagInput.trim().toLowerCase();
    if (!t || editForm.tags.includes(t) || editForm.tags.length >= 13) return;
    setEditForm(f => ({...f, tags:[...f.tags, t]})); setTagInput("");
  };
  const removeTag = t => setEditForm(f => ({...f, tags:f.tags.filter(x=>x!==t)}));

  const saveEdit = async () => {
    if (!editL) return;
    setSaving(true); setSaveErr(null);
    try {
      const tok = await getToken();
      const ah = tok ? {"Content-Type":"application/json","X-Etsy-Token":tok} : {"Content-Type":"application/json"};
      const r1 = await fetch(`/api/etsy?action=update_listing&listing_id=${editL.listing_id}`, {
        method:"POST", headers:ah,
        body:JSON.stringify({ title:editForm.title, description:editForm.description,
          tags:editForm.tags, state:editForm.state }),
      });
      if (!r1.ok) {
        const e1 = await r1.json().catch(()=>({}));
        console.error("[saveEdit] update_listing failed:", r1.status, e1);
        const msg = e1.etsyError || e1.error || `Listing update failed (${r1.status})`;
        throw new Error(msg);
      }
      // price/qty via inventory — properly surfaced
      const r2 = await fetch(`/api/etsy?action=update_inventory&listing_id=${editL.listing_id}`, {
        method:"POST", headers:ah,
        body:JSON.stringify({
          price: parseFloat(editForm.price),
          quantity: parseInt(editForm.quantity),
          currency_code: editL.price?.currency_code || "INR",
        }),
      });
      // optimistic update for title/tags (already saved above)
      setListings(prev => prev.map(l => l.listing_id===editL.listing_id ? {
        ...l, title:editForm.title, description:editForm.description, tags:editForm.tags,
        state:editForm.state,
      } : l));

      if (!r2.ok) {
        const e2 = await r2.json().catch(()=>({}));
        const detail = e2.etsyError || e2.error || e2.message || `Price/qty update failed (${r2.status})`;
        const hint = e2.hint ? ` — ${e2.hint}` : "";
        // Title/tags saved — show partial success so user knows what happened
        setSaveErr(`Title & tags saved. Price/qty update failed: ${detail}${hint}`);
        setSaving(false);
        return;
      }
      // full success — also update price/qty optimistically
      setListings(prev => prev.map(l => l.listing_id===editL.listing_id ? {
        ...l, quantity:parseInt(editForm.quantity),
        price:{...l.price, amount:Math.round(parseFloat(editForm.price)*(l.price?.divisor||100))},
      } : l));
      showToast("✓ Listing updated");
      setEditL(null);
    } catch (e) { setSaveErr(e.message); }
    setSaving(false);
  };

  // ── image management helpers ──────────────────────────────────────────────
  const etsyPost = async (url, body) => {
    const tok = await getToken();
    const hdr = { "Content-Type": "application/json", ...(tok ? { "X-Etsy-Token": tok } : {}) };
    const first = await fetch(url, { method: "POST", headers: hdr, body: JSON.stringify(body) });
    if (first.ok || !tok) return first;
    const d = await first.clone().json().catch(() => ({}));
    if (!needsEtsyReconnect(d.fix || d.error)) return first;
    clearLocalEtsySession();
    return fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  };

  const fulfillDraft = o => etsyFulfill[o.receipt_id] || {
    tracking_code: receiptTrackingCode(o),
    carrier_name: receiptCarrierName(o),
    loading: false,
    error: "",
  };
  const updateFulfillDraft = (o, patch) => {
    setEtsyFulfill(s => ({ ...s, [o.receipt_id]: { ...fulfillDraft(o), ...patch } }));
  };
  const liveInvoiceDraft = o => etsyInvoice[o.receipt_id] || { loading: false, error: "", success: "" };
  const createAtyaharaInvoiceForReceipt = async o => {
    const receiptId = String(o.receipt_id || "");
    if (!receiptId) return;
    setEtsyInvoice(s => ({ ...s, [receiptId]: { loading: true, error: "", success: "" } }));
    try {
      const txns = o.transactions?.length ? o.transactions : [null];
      const currency = txns.find(t => t?.price?.currency_code)?.price?.currency_code || o.grandtotal?.currency_code || "USD";
      const items = txns.map((t, i) => {
        // Bill the discounted amount the buyer actually paid, not the list price.
        const lm = etsyReceiptLineMoney(o, t, txns);
        const rate = Number((lm.sale_price / lm.qty).toFixed(2));
        return {
          id: `etsy-${receiptId}-${t?.transaction_id || t?.listing_id || i}`,
          desc: cleanInvoiceText(t?.title || `Etsy order #${receiptId}`),
          _title: t?.title || "",
          _shape: "",
          sku: t?.sku || "",
          hsn: "71031029",
          qty: String(lm.qty),
          unit: "pcs",
          rate: String(rate),
          gst: "0",
          igst: 0,
          amt: Number((lm.qty * rate).toFixed(2)),
          _etsyReceiptId: receiptId,
          _etsyTransactionId: t?.transaction_id || "",
          _etsyListingId: t?.listing_id || "",
          _listingImage: t?.image_data?.url_570xN || t?.image_data?.url_fullxfull || t?.image_data?.url_170x135 || t?.image_data?.url_75x75 || "",
        };
      });
      const { invoice, updated } = await upsertAtyaharaInvoiceFromEtsy({
        receiptId,
        orderDate: etsyOrderDate(o),
        buyer: { name: o.name || etsyBuyerEmail(o) || "", email: etsyBuyerEmail(o), country: o.country_iso || "" },
        address: {
          name: o.name || "",
          line1: o.first_line || "",
          line2: o.second_line || "",
          city: o.city || "",
          state: o.state || "",
          postcode: o.zip || "",
          country: o.country_iso || "",
        },
        currency,
        items,
        notes: `Created from live Etsy receipt #${receiptId}${o.message_from_buyer ? `\nBuyer note: ${o.message_from_buyer}` : ""}`,
        shippingCost: Number(moneyAmount(o.total_shipping_cost).toFixed(2)),
      });
      setEtsyInvoice(s => ({ ...s, [receiptId]: { loading: false, error: "", success: `${updated ? "Updated" : "Created"} ${invoice.invNo}` } }));
      showToast(`✓ ${updated ? "Updated" : "Created"} invoice ${invoice.invNo}`);
    } catch (e) {
      setEtsyInvoice(s => ({ ...s, [receiptId]: { loading: false, error: e.message || "Could not create invoice", success: "" } }));
    }
  };
  const completeLiveEtsyOrder = async o => {
    const draft = fulfillDraft(o);
    const trackingCode = String(draft.tracking_code || "").trim();
    const carrierName = String(draft.carrier_name || "other").trim() || "other";
    if (!trackingCode) {
      updateFulfillDraft(o, { error: "Add a tracking number first." });
      return;
    }
    updateFulfillDraft(o, { loading: true, error: "" });
    try {
      const r = await etsyPost("/api/etsy?action=add_tracking", {
        receipt_id: o.receipt_id,
        tracking_code: trackingCode,
        carrier_name: carrierName,
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || d.ok === false) throw new Error(d.fix || d.error || "Could not complete Etsy order");
      const next = orders.map(x => String(x.receipt_id) === String(o.receipt_id) ? {
        ...x,
        is_shipped: true,
        status: "completed",
        tracking_code: trackingCode,
        tracking_number: trackingCode,
        carrier_name: normalizeCarrier(carrierName) || carrierName,
        shipped_at: new Date().toISOString(),
      } : x);
      setOrders(next);
      saveCache(listings, next);
      syncOrdersToERP(next, listings).catch(e => console.warn("Etsy order ERP sync failed:", e));
      updateFulfillDraft(o, { loading: false, error: "", tracking_code: trackingCode, carrier_name: carrierName });
      showToast("✓ Etsy order completed");
    } catch (e) {
      updateFulfillDraft(o, { loading: false, error: e.message || "Could not complete Etsy order" });
    }
  };

  const deleteListingImg = async (imgId) => {
    if (!confirm("Remove this image from the Etsy listing?")) return;
    const r = await etsyPost("/api/etsy?action=delete_listing_image", { listing_id: editL.listing_id, listing_image_id: imgId });
    if (r.ok) { setEditImages(prev => prev.filter(i => i.listing_image_id !== imgId)); showToast("Image removed"); }
    else { const e = await r.json().catch(()=>({})); showToast("⚠ " + (e.error||"Delete failed")); }
  };

  const uploadListingImg = async (imageUrl) => {
    if (editImages.length >= 10) { showToast("⚠ Max 10 images per listing"); return; }
    setImgUploading(true);
    const r = await etsyPost(`/api/etsy?action=upload_listing_image&listing_id=${editL.listing_id}`, { image_url: imageUrl, rank: editImages.length + 1 });
    if (r.ok) {
      const data = await r.json();
      setEditImages(prev => [...prev, data]);
      showToast("✓ Image added"); setShowPicker(false);
    } else { const e = await r.json().catch(()=>({})); showToast("⚠ " + (e.error||"Upload failed")); }
    setImgUploading(false);
  };

  const uploadFileToListing = async (picked) => {
    setImgUploading(true);
    try {
      const file = await whiteBackground(picked);
      const ext = file.name.split(".").pop() || "jpg";
      const url = await uploadToStorage(`etsy-uploads/${uid()}.${ext}`, file);
      await uploadListingImg(url);
    } catch (e) { showToast("⚠ " + e.message); setImgUploading(false); }
  };

  /* The library is a flat array of {name, category, imageUrl} written by
     ImageLibraryApp through saveK — not the {images:[…]} groups this used to read
     out of localStorage, which is why the picker below came up empty however many
     photos had been filed. Grouping into listings is this screen's own business. */
  useEffect(() => { loadK(IMG_KEY).then(d => { if (Array.isArray(d)) setLibEntries(d); }).catch(()=>{}); }, []);
  useEffect(() => onCacheRefresh(keys => {
    if (keys.includes(IMG_KEY)) loadK(IMG_KEY).then(d => { if (Array.isArray(d)) setLibEntries(d); }).catch(()=>{});
  }), []);
  const libImages = () => {
    const groups = new Map();
    for (const e of libEntries) {
      if (!e?.imageUrl || e.mediaType === "video") continue;
      const key = `${e.name || ""}|||${e.category || ""}`;
      if (!groups.has(key)) groups.set(key, { id: key, name: e.name || "", category: e.category || "", images: [] });
      groups.get(key).images.push({ url: e.imageUrl, isVideo: false });
    }
    return [...groups.values()];
  };
  /* Photos live on the listing but the library is where they get reused, so the
     trip has to work both ways. Entries are keyed by stone + category, so those
     are asked for rather than guessed — a mis-filed shot is worse than none. */
  const openLibSave = urls => {
    const fresh = urls.filter(u => u && !libEntries.some(e => e.imageUrl === u));
    if (!fresh.length) { showToast("Already in the library"); return; }
    const known = [...new Set(libEntries.map(e => e.name).filter(Boolean))];
    const title = String(editL?.title || "").toLowerCase();
    setLibSave({
      urls: fresh,
      // A stone already in the library and named in the title is a safe guess.
      name: known.find(n => title.includes(String(n).toLowerCase())) || "",
      category: "",
      notes: "",
      saving: false,
    });
  };
  const saveToLibrary = async () => {
    if (!libSave) return;
    const name = libSave.name.trim(), category = libSave.category.trim();
    if (!name) return;
    setLibSave(s => ({ ...s, saving: true }));
    try {
      const entries = libSave.urls.map(url => ({
        id: uid(), name, category, notes: libSave.notes.trim(),
        // The library plays a row whose URL looks like a video, so the type has to
        // follow the file rather than be assumed to be a photo.
        imageUrl: url, mediaType: /\.(mp4|mov|webm|m4v|avi|mkv)(\?|$)/i.test(url) ? "video" : "image", size: 0,
        createdAt: new Date().toISOString(),
        source: `etsy-listing-${editL?.listing_id || ""}`,
      }));
      /* upsertItemK, not saveK of the whole array: it appends the row server-side
         and — the part that was missing — announces the change, so the Image
         Library screen and the stock photo picker pick it up instead of sitting on
         a copy loaded before the save. Writing the array back did neither, which is
         why a saved photo seemed to vanish. */
      let next = null;
      for (const entry of entries) next = await upsertItemK(IMG_KEY, entry, { prepend: true });
      setLibEntries(Array.isArray(next) ? next : await loadKFresh(IMG_KEY));
      setLibSave(null);
      showToast(`✓ ${entries.length} photo${entries.length !== 1 ? "s" : ""} saved to the library`);
    } catch (e) {
      setLibSave(s => ({ ...s, saving: false }));
      showToast("⚠ " + (e.message || "Could not save to the library"));
    }
  };

  // ── derived ───────────────────────────────────────────────────────────────
  const firstOrder = orders.find(o => o.grandtotal?.currency_code);
  const shopCcy    = firstOrder?.grandtotal?.currency_code || "USD";
  const ccySym     = shopCcy==="USD"?"$":shopCcy==="GBP"?"£":shopCcy==="EUR"?"€":shopCcy==="INR"?"₹":shopCcy;
  const gmv        = orders.reduce((s,o) => s+(o.grandtotal?.amount||0)/(o.grandtotal?.divisor||100), 0);
  const listingMatchesStatus = (l, filter = stFilter) => {
    if (filter === "all") return true;
    if (filter === "inactive") return l.state === "inactive";
    return l.state === filter;
  };
  const listingCount = filter => listings.filter(l => listingMatchesStatus(l, filter)).length;

  // Top tags by frequency (sidebar filter)
  const topTags = Object.entries(
    listings.reduce((acc,l) => { (l.tags||[]).forEach(t => { acc[t]=(acc[t]||0)+1; }); return acc; }, {})
  ).sort((a,b)=>b[1]-a[1]).slice(0,22);

  const visListings = listings.filter(l => {
    if (!listingMatchesStatus(l)) return false;
    if (filterSection !== null && l.shop_section_id !== filterSection) return false;
    if (filterTags.size>0 && !l.tags?.some(t=>filterTags.has(t))) return false;
    if (search) {
      // Word-based search across title, tags, sku and description — not title only.
      const terms = search.toLowerCase().split(/\s+/).filter(Boolean);
      const hay = [l.title, l.sku, l.description, (Array.isArray(l.tags) ? l.tags.join(" ") : l.tags)].filter(Boolean).join(" ").toLowerCase();
      if (!terms.every(t => hay.includes(t))) return false;
    }
    return true;
  });

  // The sort chosen above the grid; Etsy's own order (newest edit first) by default.
  const etsyPrice = l => (+l.price?.amount || 0) / (+l.price?.divisor || 100);
  const ETSY_SORTS = {
    "": null,
    price_desc: (a, b) => etsyPrice(b) - etsyPrice(a),
    price_asc: (a, b) => etsyPrice(a) - etsyPrice(b),
    views: (a, b) => (+b.views || 0) - (+a.views || 0),
    qty_desc: (a, b) => (+b.quantity || 0) - (+a.quantity || 0),
    newest: (a, b) => (+b.original_creation_timestamp || +b.creation_timestamp || 0) - (+a.original_creation_timestamp || +a.creation_timestamp || 0),
    title: (a, b) => String(a.title || "").localeCompare(String(b.title || "")),
  };
  if (ETSY_SORTS[etsySort]) visListings.sort(ETSY_SORTS[etsySort]);

  // Pending = not shipped AND not already completed/canceled by Etsy
  const DONE_STATUSES = ["completed","canceled","fully_refunded","partially_refunded"];
  const pendingOrders   = orders.filter(o => !o.is_shipped && !DONE_STATUSES.includes(o.status));
  const completedOrders = orders.filter(o => !!o.is_shipped || DONE_STATUSES.includes(o.status));
  const ordersToShow    = orderFilter==="pending" ? pendingOrders : orderFilter==="completed" ? completedOrders : orders;
  const visOrders = ordersToShow.filter(o => {
    if (!search) return true;
    const q = search.toLowerCase();
    return String(o.receipt_id).includes(q) || o.buyer_email?.toLowerCase().includes(q) ||
      o.name?.toLowerCase().includes(q) || o.transactions?.some(t=>t.title?.toLowerCase().includes(q));
  });
  // Customers deduplicated by buyer_email
  const customers = Object.values(orders.reduce((acc,o) => {
    const key = o.buyer_email || String(o.receipt_id);
    if (!acc[key]) acc[key] = {email:o.buyer_email, name:o.name, count:0, total:0, lastOrder:0};
    acc[key].count++;
    acc[key].total += (o.grandtotal?.amount||0)/(o.grandtotal?.divisor||100);
    const ts = o.create_timestamp||o.creation_tsz||0;
    if (ts > acc[key].lastOrder) acc[key].lastOrder = ts;
    return acc;
  }, {})).sort((a,b)=>b.total-a.total);
  const visCust = customers.filter(c =>
    !search || c.name?.toLowerCase().includes(search.toLowerCase()) || c.email?.toLowerCase().includes(search.toLowerCase())
  );

  // ── loading / error states ────────────────────────────────────────────────
  if (loading) return (
    <div style={{textAlign:"center",padding:"80px 0",color:C.inkFaint}}>
      <Spinner /><div style={{marginTop:12,fontSize:13}}>Loading Etsy shop…</div>
    </div>
  );
  if (error && listings.length===0) return (
    <div style={{background:C.redBg,border:`1px solid ${C.red}`,borderRadius:10,padding:"20px 24px",color:C.red}}>
      <div style={{fontWeight:700,marginBottom:6}}>⚠ Etsy API Error</div>
      <div style={{fontSize:13,marginBottom:12}}>{error}</div>
      <button onClick={()=>fetchAll(false)} style={{background:C.red,color:"#fff",border:"none",borderRadius:7,padding:"7px 16px",fontSize:13,fontWeight:600,cursor:"pointer"}}>↺ Retry</button>
    </div>
  );

  return (
    <div style={{position:"relative"}}>
      {toast && <div style={{position:"fixed",bottom:28,left:"50%",transform:"translateX(-50%)",
        background:"#222",color:"#fff",borderRadius:9,padding:"10px 22px",fontSize:13,fontWeight:600,
        zIndex:9999,pointerEvents:"none",whiteSpace:"nowrap",boxShadow:"0 4px 20px rgba(0,0,0,.35)"}}>{toast}</div>}

      {/* ── Header stats ── */}
      <div style={{background:"#F5640012",border:"1.5px solid #F5640035",borderRadius:12,
        padding:"18px 22px",marginBottom:18,display:"flex",alignItems:"center",gap:18,flexWrap:"wrap"}}>
        <div style={{fontSize:36}}>🏷️</div>
        <div style={{flex:1,minWidth:120}}>
          <div style={{fontSize:20,fontWeight:700,color:"#F56400",fontFamily:"'Cormorant Garamond',Georgia,serif"}}>Etsy</div>
          <div style={{fontSize:11,color:C.inkMid,marginTop:2}}>
            {syncing ? "⟳ Syncing…" : `${ee ? "EarthEditions" : "Atyahara"} · last synced ${c0.syncedAt ? new Date(c0.syncedAt).toLocaleTimeString("en-IN",{hour:"2-digit",minute:"2-digit"}) : "—"}`}
          </div>
        </div>
        <div style={{display:"flex",gap:28,textAlign:"center",flexWrap:"wrap"}}>
          {[
            {label:"Active",  val:listings.filter(l=>l.state==="active").length, color:"#F56400"},
            {label:"Drafts",  val:listings.filter(l=>l.state==="draft").length, color:C.amber},
            {label:"Orders",  val:orders.length,   color:C.green},
          ].map(s=>(
            <div key={s.label}>
              <div style={{fontFamily:"'Cormorant Garamond',Georgia,serif",fontSize:24,fontWeight:700,color:s.color,lineHeight:1}}>{s.val}</div>
              <div style={{fontSize:10,color:C.inkFaint,textTransform:"uppercase",letterSpacing:.5,marginTop:2}}>{s.label}</div>
            </div>
          ))}
        </div>
        <div style={{display:"flex",gap:8,flexShrink:0,alignItems:"center"}}>
          <button onClick={reconnectEtsy} style={{background:"none",border:"1px solid #F5640060",color:"#F56400",
            borderRadius:7,padding:"7px 14px",fontSize:12,fontWeight:600,cursor:"pointer"}}
            title="Re-authenticate with Etsy (needed after scope changes)">
            🔑 Reconnect Etsy
          </button>
          <button onClick={connectEtsyEE} style={{background:"none",border:"1px solid #9C3D0A60",color:"#9C3D0A",
            borderRadius:7,padding:"7px 14px",fontSize:12,fontWeight:600,cursor:"pointer"}}
            title="Sign in to the EarthEditions Etsy shop (its own Etsy account)">
            🔑 Connect EarthEditions
          </button>
          <button onClick={()=>fetchAll(false, true)} style={{background:"none",border:"1px solid #F5640060",color:"#F56400",
            borderRadius:7,padding:"7px 14px",fontSize:12,fontWeight:600,cursor:"pointer"}}
            title="Full resync — re-pulls every order to catch status changes">
            ↺ Refresh
          </button>
          <button onClick={()=>{localStorage.removeItem(ETSY_CACHE);fetchAll(false);}}
            style={{background:"none",border:"1px solid #F5640030",color:C.inkFaint,
              borderRadius:7,padding:"7px 10px",fontSize:11,cursor:"pointer"}}
            title="Clear cache and reload">
            🗑
          </button>
        </div>
      </div>

      {/* ── Not connected banner — only after we know auth state ── */}
      {hasOAuth === false && (
        <div style={{background:C.amberBg,border:`1.5px solid ${C.amber}`,borderRadius:10,padding:"12px 18px",
          marginBottom:16,display:"flex",alignItems:"center",gap:12,flexWrap:"wrap"}}>
          <div style={{flex:1,fontSize:13,color:C.amber,fontWeight:600}}>🔑 Etsy OAuth not connected — orders unavailable</div>
          <button onClick={reconnectEtsy} style={{background:"#F56400",color:"#fff",borderRadius:7,padding:"7px 16px",fontSize:12,fontWeight:700,border:"none",cursor:"pointer"}}>
            Connect Etsy Shop →
          </button>
        </div>
      )}

      {/* ── Active sales banner ── */}
      {activeSales.length > 0 && (
        <div style={{background:"#fff7ed",border:"1.5px solid #f97316",borderRadius:10,padding:"10px 16px",
          marginBottom:14,display:"flex",alignItems:"center",gap:12,flexWrap:"wrap"}}>
          <div style={{fontSize:20}}>🏷️</div>
          <div style={{flex:1}}>
            <div style={{fontSize:13,fontWeight:700,color:"#c2410c"}}>
              {activeSales.length === 1 ? "Sale active now" : `${activeSales.length} sales active now`}
            </div>
            <div style={{display:"flex",flexWrap:"wrap",gap:10,marginTop:4}}>
              {activeSales.map(s=>(
                <div key={s.discount_id} style={{fontSize:12,color:"#9a3412",background:"#fed7aa",borderRadius:20,
                  padding:"2px 10px",fontWeight:600}}>
                  {s.name}
                  {s.percent_off && ` — ${s.percent_off}% off`}
                  {s.free_shipping && ` — Free shipping`}
                  {s.end_date && ` · ends ${new Date(s.end_date*1000).toLocaleDateString("en-IN",{day:"numeric",month:"short"})}`}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* ── Sub-tabs + search ── */}
      <div style={{display:"flex",alignItems:"center",gap:0,borderBottom:`1px solid ${C.border}`,marginBottom:18}}>
        {[
          {key:"listings",  label:`Listings (${listings.length})`},
          {key:"orders",    label:`Orders (${orders.length})`},
          {key:"customers", label:`Customers (${customers.length})`},
        ].map(t=>(
          <button key={t.key} onClick={()=>setSubTab(t.key)} style={{
            padding:"10px 18px",background:"none",border:"none",cursor:"pointer",
            borderBottom:`2.5px solid ${subTab===t.key?"#F56400":"transparent"}`,
            color:subTab===t.key?C.ink:C.inkMid,
            fontWeight:subTab===t.key?700:400,fontSize:13,marginBottom:-1,whiteSpace:"nowrap",
          }}>{t.label}</button>
        ))}
        <div style={{flex:1}}/>
        <input value={search} onChange={e=>setSearch(e.target.value)} placeholder="Search…"
          style={{...FI(),width:180,fontSize:12,padding:"6px 12px",borderRadius:20,marginBottom:8}}/>
      </div>

      {/* ══ LISTINGS TAB ══ */}
      {subTab==="listings" && (
        <div style={{display:"flex",gap:0,alignItems:"flex-start"}}>
          {/* ── Left sidebar ── */}
          {!mob() && (
            <div style={{width:176,flexShrink:0,paddingRight:18,position:"sticky",top:0}}>
              {/* Status */}
              <div style={{marginBottom:20}}>
                <div style={{fontSize:10,fontWeight:700,textTransform:"uppercase",letterSpacing:.7,color:C.inkFaint,marginBottom:8}}>Status</div>
                {[
                  {k:"active",   label:"Active",   n:listingCount("active")},
                  {k:"draft",    label:"Drafts",   n:listingCount("draft")},
                  {k:"expired",  label:"Expired",  n:listingCount("expired")},
                  {k:"sold_out", label:"Sold out", n:listingCount("sold_out")},
                ].map(f=>(
                  <div key={f.k} onClick={()=>setStFilter(f.k)} style={{
                    display:"flex",alignItems:"center",justifyContent:"space-between",
                    padding:"5px 9px",borderRadius:6,cursor:"pointer",marginBottom:1,
                    background:stFilter===f.k?"#F5640012":"transparent",
                  }}>
                    <span style={{fontSize:13,fontWeight:stFilter===f.k?700:400,color:stFilter===f.k?"#F56400":C.ink}}>{f.label}</span>
                    <span style={{fontSize:11,color:stFilter===f.k?"#F56400":C.inkFaint,background:stFilter===f.k?"#F5640020":C.card,borderRadius:10,padding:"1px 7px"}}>{f.n}</span>
                  </div>
                ))}
              </div>

              {/* Sections */}
              {sections.length>0 && (
                <div style={{marginBottom:20}}>
                  <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:8}}>
                    <div style={{fontSize:10,fontWeight:700,textTransform:"uppercase",letterSpacing:.7,color:C.inkFaint}}>Sections</div>
                    {filterSection !== null && (
                      <button onClick={()=>setFilterSection(null)} style={{fontSize:10,color:"#F56400",background:"none",border:"none",cursor:"pointer",padding:0,fontWeight:600}}>all</button>
                    )}
                  </div>
                  {/* "All" row */}
                  <div onClick={()=>setFilterSection(null)} style={{
                    display:"flex",alignItems:"center",justifyContent:"space-between",
                    padding:"5px 9px",borderRadius:6,cursor:"pointer",marginBottom:1,
                    background:filterSection===null?"#F5640012":"transparent",
                  }}>
                    <span style={{fontSize:13,fontWeight:filterSection===null?700:400,color:filterSection===null?"#F56400":C.ink}}>All</span>
                    <span style={{fontSize:11,color:filterSection===null?"#F56400":C.inkFaint,background:filterSection===null?"#F5640020":C.card,borderRadius:10,padding:"1px 7px"}}>
                      {listings.filter(l=>listingMatchesStatus(l)).length}
                    </span>
                  </div>
                  {sections.map(sec=>{
                    const cnt = listings.filter(l =>
                      l.shop_section_id===sec.shop_section_id &&
                      listingMatchesStatus(l)
                    ).length;
                    const sel = filterSection===sec.shop_section_id;
                    return (
                      <div key={sec.shop_section_id} onClick={()=>setFilterSection(sel?null:sec.shop_section_id)} style={{
                        display:"flex",alignItems:"center",justifyContent:"space-between",
                        padding:"5px 9px",borderRadius:6,cursor:"pointer",marginBottom:1,
                        background:sel?"#F5640012":"transparent",
                      }}>
                        <span style={{fontSize:12,fontWeight:sel?700:400,color:sel?"#F56400":C.ink,
                          overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",flex:1,paddingRight:6}}>{sec.title}</span>
                        <span style={{fontSize:11,color:sel?"#F56400":C.inkFaint,background:sel?"#F5640020":C.card,
                          borderRadius:10,padding:"1px 7px",flexShrink:0}}>{cnt}</span>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Tags */}
              {topTags.length>0 && (
                <div>
                  <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:8}}>
                    <div style={{fontSize:10,fontWeight:700,textTransform:"uppercase",letterSpacing:.7,color:C.inkFaint}}>Tags</div>
                    {filterTags.size>0 && (
                      <button onClick={()=>setFilterTags(new Set())} style={{fontSize:10,color:C.red,background:"none",border:"none",cursor:"pointer",padding:0,fontWeight:600}}>clear</button>
                    )}
                  </div>
                  {topTags.map(([tag,cnt])=>(
                    <div key={tag} onClick={()=>setFilterTags(prev=>{const n=new Set(prev);n.has(tag)?n.delete(tag):n.add(tag);return n;})}
                      style={{display:"flex",alignItems:"center",gap:7,padding:"3px 9px",borderRadius:6,cursor:"pointer",marginBottom:1,
                        background:filterTags.has(tag)?"#F5640010":"transparent"}}>
                      <div style={{width:13,height:13,borderRadius:3,flexShrink:0,
                        border:`1.5px solid ${filterTags.has(tag)?"#F56400":C.border}`,
                        background:filterTags.has(tag)?"#F56400":"transparent",
                        display:"flex",alignItems:"center",justifyContent:"center"}}>
                        {filterTags.has(tag) && <span style={{color:"#fff",fontSize:9,lineHeight:1}}>✓</span>}
                      </div>
                      <span style={{fontSize:11,flex:1,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",
                        color:filterTags.has(tag)?C.ink:C.inkMid}}>{tag}</span>
                      <span style={{fontSize:10,color:C.inkFaint,flexShrink:0}}>{cnt}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* ── Main grid ── */}
          <div style={{flex:1,minWidth:0}}>
            {listingErr && (
              <div style={{background:C.amberBg,border:`1px solid ${C.amber}`,borderRadius:8,
                padding:"10px 16px",marginBottom:14,display:"flex",alignItems:"center",gap:12,flexWrap:"wrap"}}>
                <div style={{flex:1,fontSize:12,color:C.amber,fontWeight:600}}>
                  {listingErr.includes("invalid_token") ? "⏱ Token expired" : `⚠ ${listingErr}`}
                </div>
                <button onClick={reconnectEtsy} style={{background:"#F56400",color:"#fff",borderRadius:7,padding:"6px 14px",
                  fontSize:11,fontWeight:700,border:"none",cursor:"pointer"}}>
                  Reconnect Etsy →
                </button>
              </div>
            )}

            {visListings.length===0
              ? <div style={{textAlign:"center",padding:"50px 0",color:C.inkFaint}}>
                  <div style={{fontSize:32,marginBottom:8}}>🏷️</div>
                  <div style={{fontSize:14,fontWeight:600}}>No listings found</div>
                </div>
              : <>
                  <div style={{fontSize:11,color:C.inkFaint,marginBottom:12}}>
                    {visListings.length} listing{visListings.length!==1?"s":""}
                    {visListings.length>LIVE_PAGE && ` · showing ${livePage*LIVE_PAGE+1}–${Math.min((livePage+1)*LIVE_PAGE,visListings.length)}`}
                    {filterSection!==null && ` · ${sections.find(s=>s.shop_section_id===filterSection)?.title||"section"}`}
                    {filterTags.size>0 && ` · ${filterTags.size} tag filter${filterTags.size!==1?"s":""}`}
                    <select value={etsySort} onChange={e=>{setEtsySort(e.target.value);setLivePage(0);}} aria-label="Sort listings"
                      style={{...FI(),width:"auto",fontSize:11.5,padding:"3px 8px",marginLeft:10,borderRadius:14,display:"inline-block"}}>
                      <option value="">Sort: Etsy's order</option>
                      <option value="price_desc">Price: high to low</option>
                      <option value="price_asc">Price: low to high</option>
                      <option value="views">Most views</option>
                      <option value="qty_desc">Most in stock</option>
                      <option value="newest">Newest listed</option>
                      <option value="title">Title A–Z</option>
                    </select>
                  </div>
                  {/* Best active discount percentage across all running sales */}
                  {(()=>{
                    const bestPct = activeSales.reduce((m,s)=>Math.max(m,parseFloat(s.percent_off||0)),0);
                    return (
                  <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(175px,1fr))",gap:12}}>
                    {visListings.slice(livePage*LIVE_PAGE,(livePage+1)*LIVE_PAGE).map(l=>{
                      const img    = l.images?.[0]||l.main_image;
                      const imgUrl = img?.url_570xN||img?.url_170x135||img?.url_fullxfull;
                      const rawAmt = l.price?.amount||0, rawDiv = l.price?.divisor||100, rawCode = l.price?.currency_code||"INR";
                      const listedPrice = rawAmt/rawDiv;
                      const price  = l.price ? fmtCur(rawAmt,rawDiv,rawCode) : "—";
                      const salePrice = bestPct>0 ? listedPrice*(1-bestPct/100) : null;
                      const active = l.state==="active";
                      const draft = l.state==="draft";
                      return (
                        <div key={l.listing_id} style={{background:C.surface,
                          border:`1.5px solid ${active ? C.border : draft ? C.amber : "#F5640025"}`,
                          borderRadius:10,overflow:"hidden",display:"flex",flexDirection:"column",
                          opacity:active || draft ? 1 : 0.75}}>
                          <div style={{height:148,background:C.card,overflow:"hidden",position:"relative"}}>
                            {imgUrl
                              ? <img src={imgUrl} alt={l.title} style={{width:"100%",height:"100%",objectFit:"cover"}}/>
                              : <div style={{width:"100%",height:"100%",display:"flex",alignItems:"center",justifyContent:"center",fontSize:32}}>🏷️</div>}
                            <div style={{position:"absolute",top:6,left:6,
                              background:active ? "rgba(34,197,94,.85)" : draft ? "rgba(180,83,9,.88)" : "rgba(0,0,0,.55)",
                              color:"#fff",borderRadius:4,fontSize:8,fontWeight:700,
                              padding:"2px 6px",textTransform:"uppercase",letterSpacing:.5}}>
                              {l.state}
                            </div>
                            <div style={{position:"absolute",top:6,right:6,background:"rgba(0,0,0,.5)",
                              color:"#fff",borderRadius:4,fontSize:9,padding:"2px 6px"}}>
                              👁 {(l.views||0).toLocaleString()}
                            </div>
                            {salePrice && active && (
                              <div style={{position:"absolute",bottom:6,left:6,background:"#dc2626dd",
                                color:"#fff",borderRadius:4,fontSize:8,fontWeight:700,
                                padding:"2px 6px",letterSpacing:.3}}>
                                -{bestPct}%
                              </div>
                            )}
                          </div>
                          <div style={{padding:"10px 12px",flex:1,display:"flex",flexDirection:"column",gap:2}}>
                            <div style={{fontSize:11,fontWeight:700,color:C.ink,lineHeight:1.35,
                              overflow:"hidden",display:"-webkit-box",WebkitLineClamp:2,WebkitBoxOrient:"vertical"}}>
                              {l.title}
                            </div>
                            <div style={{marginTop:"auto",paddingTop:6}}>
                              {salePrice && active ? (
                                <div style={{display:"flex",alignItems:"baseline",gap:6,flexWrap:"wrap"}}>
                                  <span style={{fontSize:15,fontWeight:700,color:"#dc2626"}}>
                                    {fmtCur(Math.round(salePrice*rawDiv),rawDiv,rawCode)}
                                  </span>
                                  <span style={{fontSize:11,color:C.inkFaint,textDecoration:"line-through"}}>
                                    {price}
                                  </span>
                                  <span style={{fontSize:10,color:C.inkFaint,marginLeft:"auto"}}>qty {l.quantity}</span>
                                </div>
                              ) : (
                                <div style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}>
                                  <span style={{fontSize:15,fontWeight:700,color:"#F56400"}}>{price}</span>
                                  <span style={{fontSize:10,color:C.inkFaint}}>qty {l.quantity}</span>
                                </div>
                              )}
                            </div>
                            <div style={{display:"flex",gap:5,marginTop:6}}>
                              <button onClick={()=>openEdit(l)} style={{flex:1,background:C.card,
                                border:`1px solid ${C.border}`,color:C.ink,borderRadius:5,
                                padding:"4px 0",fontSize:10,fontWeight:600,cursor:"pointer"}}>
                                ✏ Edit
                              </button>
                              <a href={l.url} target="_blank" rel="noreferrer"
                                style={{flex:1,background:"#F5640010",border:"1px solid #F5640030",
                                  color:"#F56400",borderRadius:5,padding:"4px 0",fontSize:10,fontWeight:600,
                                  textDecoration:"none",textAlign:"center"}}>
                                View ↗
                              </a>
                              {onPushEE && (() => {
                                const st = eePush[l.listing_id] || (eeLinked.has(String(l.listing_id)) ? "linked" : "");
                                return (
                                  <button disabled={!!st} title={st === "linked" ? "Already on EarthEditions" : "Publish this on the EarthEditions shop — it joins the Etsy queue"}
                                    onClick={async () => { setEePush(m => ({ ...m, [l.listing_id]: "busy" })); const r = await onPushEE(l); setEePush(m => ({ ...m, [l.listing_id]: r || "" })); }}
                                    style={{flex:1,background:st==="linked"?C.card:"#9C3D0A",border:`1px solid ${st==="linked"?C.border:"#9C3D0A"}`,
                                      color:st==="linked"?C.inkMid:"#fff",borderRadius:5,padding:"4px 0",fontSize:10,fontWeight:700,
                                      cursor:st?"default":"pointer",opacity:st==="busy"?.6:1}}>
                                    {st === "linked" ? "On EE ✓" : st === "busy" ? "Copying photos…" : "→ EE"}
                                  </button>
                                );
                              })()}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                    );
                  })()}
                  {visListings.length>LIVE_PAGE && (()=>{
                    const pages=Math.ceil(visListings.length/LIVE_PAGE);
                    const go=i=>{setLivePage(i);window.scrollTo({top:0,behavior:"smooth"});};
                    const btn=on=>({border:`1px solid ${on?C.ink:C.border}`,background:on?C.ink:C.surface,color:on?"#FAF0DC":C.ink,
                      borderRadius:7,padding:"6px 11px",fontSize:12,fontWeight:700,cursor:"pointer",minWidth:34});
                    return (
                      <div style={{display:"flex",gap:6,justifyContent:"center",flexWrap:"wrap",margin:"18px 0 6px"}}>
                        <button type="button" disabled={livePage===0} onClick={()=>go(livePage-1)} style={{...btn(false),opacity:livePage===0?.4:1}}>← Prev</button>
                        {Array.from({length:pages},(_,i)=><button key={i} type="button" onClick={()=>go(i)} style={btn(i===livePage)}>{i+1}</button>)}
                        <button type="button" disabled={livePage>=pages-1} onClick={()=>go(livePage+1)} style={{...btn(false),opacity:livePage>=pages-1?.4:1}}>Next →</button>
                      </div>
                    );
                  })()}
                </>
            }
          </div>
        </div>
      )}

      {/* ══ ORDERS TAB ══ */}
      {subTab==="orders" && (
        hasOAuth === false
          ? <div style={{textAlign:"center",padding:"60px 0",color:C.inkFaint}}>
              <div style={{fontSize:36,marginBottom:10}}>🔑</div>
              <div style={{fontSize:14,fontWeight:600,marginBottom:14}}>Connect Etsy to view orders</div>
              <button onClick={reconnectEtsy}
                style={{background:"#F56400",color:"#fff",borderRadius:8,padding:"10px 24px",
                  fontSize:13,fontWeight:700,border:"none",cursor:"pointer"}}>Connect Etsy Shop →</button>
            </div>
          : <div>
              {/* filter pills */}
              <div style={{display:"flex",gap:6,marginBottom:16,flexWrap:"wrap"}}>
                {[
                  {k:"all",       label:"All",       n:orders.length,          c:C.ink},
                  {k:"pending",   label:"Pending",   n:pendingOrders.length,   c:C.amber},
                  {k:"completed", label:"Completed", n:completedOrders.length, c:C.green},
                ].map(f=>(
                  <button key={f.k} onClick={()=>setOrderFilter(f.k)} style={{
                    padding:"5px 14px",borderRadius:20,cursor:"pointer",
                    border:`1.5px solid ${orderFilter===f.k?f.c:C.border}`,
                    background:orderFilter===f.k?f.c+"18":"transparent",
                    color:orderFilter===f.k?f.c:C.inkMid,
                    fontSize:12,fontWeight:orderFilter===f.k?700:400,
                  }}>{f.label} <span style={{opacity:.7}}>({f.n})</span></button>
                ))}
              </div>
              {visOrders.length===0
                ? <div style={{textAlign:"center",padding:"50px 0",color:C.inkFaint}}>
                    <div style={{fontSize:32,marginBottom:8}}>📦</div>
                    <div style={{fontSize:14,fontWeight:600}}>No {orderFilter!=="all"?orderFilter+" ":""}orders</div>
                  </div>
                : <div style={{display:"flex",flexDirection:"column",gap:8}}>
              {visOrders.map(o=>{
                const isOpen = expanded===o.receipt_id;
                const total  = fmtCur(o.grandtotal?.amount||0,o.grandtotal?.divisor||100,o.grandtotal?.currency_code||"USD");
                const txns   = o.transactions||[];
                const items  = txns.reduce((s,t)=>s+(t.quantity||1),0);
                const isDone = o.is_shipped || DONE_STATUSES.includes(o.status);
                const sc     = isDone ? C.green : C.amber;
                const liveTrack = receiptTrackingCode(o);
                const liveDraft = fulfillDraft(o);
                // Hero image + title — match the global Orders row format so photos
                // are visible on the collapsed row, not only after expanding.
                const firstTxn   = txns[0];
                const firstImg   = firstTxn?.image_data?.url_170x135 || firstTxn?.image_data?.url_75x75 || firstTxn?.image_data?.url_570xN || "";
                const firstTitle = firstTxn?.title || `Order #${o.receipt_id}`;
                const extraItems = items - (firstTxn?.quantity || 1);
                return (
                  <div key={o.receipt_id} style={{background:C.surface,border:`1.5px solid ${C.border}`,borderRadius:10,overflow:"hidden"}}>
                    <div onClick={()=>setExpanded(isOpen?null:o.receipt_id)}
                      style={{padding:"10px 14px",cursor:"pointer",display:"flex",alignItems:"center",gap:12}}>
                      <div style={{width:9,height:9,borderRadius:"50%",background:sc,flexShrink:0}}/>
                      <div style={{width:54,height:54,borderRadius:9,overflow:"hidden",background:C.card,flexShrink:0,border:`1px solid ${C.border}`}}>
                        {firstImg
                          ? <img src={firstImg} alt="" loading="eager" decoding="async" style={{width:"100%",height:"100%",objectFit:"cover"}}/>
                          : <div style={{width:"100%",height:"100%",display:"flex",alignItems:"center",justifyContent:"center",fontSize:22}}>💎</div>}
                      </div>
                      <div style={{flex:1,minWidth:0}}>
                        <div style={{display:"flex",gap:8,alignItems:"baseline",flexWrap:"wrap",marginBottom:3}}>
                          <span style={{fontSize:11,fontWeight:800,fontFamily:"monospace",color:C.amber}}>ETSY-{o.receipt_id}</span>
                          <span style={{fontSize:14,fontWeight:750,color:C.ink,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",minWidth:0}}>
                            {firstTitle}
                          </span>
                        </div>
                        <div style={{fontSize:11,color:C.inkFaint,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>
                          {o.name||o.buyer_email||"Buyer"} · {fmtDate(o.create_timestamp||o.creation_tsz)}{extraItems>0?` · +${extraItems} more item${extraItems>1?"s":""}`:""}
                        </div>
                      </div>
                      <span style={{fontSize:10,color:sc,background:sc+"20",border:`1px solid ${sc}50`,
                        borderRadius:5,padding:"2px 8px",textTransform:"uppercase",letterSpacing:.5,fontWeight:700,flexShrink:0}}>
                        {isDone ? "Shipped" : "New"}
                      </span>
                      <div style={{fontSize:15,fontWeight:700,color:C.green,flexShrink:0}}>{total}</div>
                      <span style={{color:C.inkFaint,fontSize:12,flexShrink:0}}>{isOpen?"▲":"▼"}</span>
                    </div>

                    {isOpen && (
                      <div style={{borderTop:`1px solid ${C.border}`,padding:"16px",display:"flex",flexDirection:"column",gap:14}}>
                        {/* line items */}
                        <div style={{display:"flex",flexDirection:"column",gap:8}}>
                          {(o.transactions||[]).map((t,i)=>{
                            const tImg = t.image_data?.url_75x75||t.image_data?.url_170x135;
                            return (
                              <div key={i} style={{display:"flex",alignItems:"center",gap:12,
                                padding:"10px 12px",background:C.card,borderRadius:8}}>
                                {tImg
                                  ? <img src={tImg} alt="" style={{width:52,height:52,borderRadius:7,objectFit:"cover",flexShrink:0}}/>
                                  : <div style={{width:52,height:52,borderRadius:7,background:C.border,
                                      display:"flex",alignItems:"center",justifyContent:"center",fontSize:22,flexShrink:0}}>💎</div>}
                                <div style={{flex:1}}>
                                  <div style={{fontSize:13,fontWeight:600,color:C.ink}}>{t.title}</div>
                                  <div style={{fontSize:11,color:C.inkFaint,marginTop:2}}>
                                    Qty {t.quantity}
                                    {t.selected_variations?.length>0 && ` · ${t.selected_variations.map(v=>v.formatted_value).join(", ")}`}
                                  </div>
                                  {t.listing_id && <div style={{fontSize:10,color:C.inkFaint,marginTop:1}}>Listing #{t.listing_id}</div>}
                                </div>
                                <div style={{fontSize:14,fontWeight:700,color:C.green,flexShrink:0}}>
                                  {t.price ? fmtCur(t.price.amount*(t.quantity||1),t.price.divisor,t.price.currency_code) : ""}
                                </div>
                              </div>
                            );
                          })}
                        </div>

                        {/* customer + shipping */}
                        <div style={{display:"grid",gridTemplateColumns:mob()?"1fr":"1fr 1fr",gap:12}}>
                          <div style={{background:C.card,borderRadius:8,padding:"12px 14px"}}>
                            <div style={{fontSize:10,fontWeight:700,textTransform:"uppercase",letterSpacing:.7,color:C.inkFaint,marginBottom:8}}>Customer</div>
                            {o.name && <div style={{fontSize:13,fontWeight:700,color:C.ink,marginBottom:4}}>{o.name}</div>}
                            {o.buyer_email && <div style={{fontSize:12,color:C.inkMid}}>📧 {o.buyer_email}</div>}
                            {o.buyer_user_id && <div style={{fontSize:11,color:C.inkFaint,marginTop:2}}>Etsy UID: {o.buyer_user_id}</div>}
                            {(()=>{
                              const prev = o.buyer_email ? orders.filter(x=>x.buyer_email===o.buyer_email&&x.receipt_id!==o.receipt_id) : [];
                              return prev.length>0 ? <div style={{fontSize:11,color:C.green,marginTop:4}}>★ Repeat buyer ({prev.length+1} orders)</div> : null;
                            })()}
                          </div>
                          <div style={{background:C.card,borderRadius:8,padding:"12px 14px"}}>
                            <div style={{fontSize:10,fontWeight:700,textTransform:"uppercase",letterSpacing:.7,color:C.inkFaint,marginBottom:8}}>Ship To</div>
                            {(o.first_line||o.city)
                              ? <div style={{fontSize:12,color:C.ink,lineHeight:1.7}}>
                                  {o.name && <div>{o.name}</div>}
                                  {o.first_line && <div>{o.first_line}</div>}
                                  {o.second_line && <div>{o.second_line}</div>}
                                  {(o.city||o.state||o.zip) && <div>{[o.city,o.state,o.zip].filter(Boolean).join(", ")}</div>}
                                  {o.country_iso && <div style={{fontWeight:600}}>{o.country_iso}</div>}
                                </div>
                              : <div style={{fontSize:12,color:C.inkFaint}}>No address available</div>}
                          </div>
                        </div>

                        <div style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:8,padding:"12px 14px"}}>
                          <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",gap:10,flexWrap:"wrap",marginBottom:isDone?0:10}}>
                            <div>
                              <div style={{fontSize:10,fontWeight:800,textTransform:"uppercase",letterSpacing:.7,color:"#F56400",marginBottom:3}}>Complete Etsy Order</div>
                              <div style={{fontSize:12,color:C.inkMid}}>
                                {isDone ? `Completed${liveTrack ? ` · ${liveTrack}` : ""}` : "Enter tracking and this will mark the Etsy order complete."}
                              </div>
                            </div>
                            <div style={{fontSize:11,color:C.inkFaint,fontWeight:700}}>Receipt #{o.receipt_id}</div>
                          </div>
                          {!isDone && (
                            <>
                              <div style={{display:"grid",gridTemplateColumns:mob()?"1fr":"minmax(220px,1fr) 160px auto",gap:8,alignItems:"center"}}>
                                <input value={liveDraft.tracking_code}
                                  onChange={e=>updateFulfillDraft(o,{tracking_code:e.target.value})}
                                  placeholder="Tracking number"
                                  style={{...FI(),fontSize:12,padding:"8px 10px",borderRadius:8}}/>
                                <input value={liveDraft.carrier_name}
                                  onChange={e=>updateFulfillDraft(o,{carrier_name:e.target.value})}
                                  placeholder="Carrier, e.g. DHL"
                                  style={{...FI(),fontSize:12,padding:"8px 10px",borderRadius:8}}/>
                                <button onClick={()=>completeLiveEtsyOrder(o)} disabled={!!liveDraft.loading}
                                  style={{background:"#F56400",color:"#fff",border:"none",borderRadius:8,padding:"8px 13px",fontSize:12,fontWeight:850,cursor:liveDraft.loading?"wait":"pointer",opacity:liveDraft.loading ? .7 : 1,whiteSpace:"nowrap"}}>
                                  {liveDraft.loading ? "Completing..." : "Add Tracking + Complete"}
                                </button>
                              </div>
                              {liveDraft.error && (
                                <div style={{marginTop:8,fontSize:12,color:C.red,background:C.redBg,border:`1px solid ${C.red}30`,borderRadius:8,padding:"7px 9px",display:"flex",alignItems:"center",gap:10,flexWrap:"wrap"}}>
                                  <span style={{flex:1,minWidth:180}}>{liveDraft.error}</span>
                                  {needsEtsyReconnect(liveDraft.error) && (
                                    <button onClick={reconnectEtsy}
                                      style={{background:"#F56400",color:"#fff",border:"none",borderRadius:7,padding:"6px 12px",fontSize:12,fontWeight:850,cursor:"pointer",whiteSpace:"nowrap",flexShrink:0}}>
                                      🔑 Reconnect Etsy
                                    </button>
                                  )}
                                </div>
                              )}
                            </>
                          )}
                        </div>

                        <div style={{background:C.card,border:`1px solid ${C.border}`,borderRadius:8,padding:"12px 14px"}}>
                          <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",gap:10,flexWrap:"wrap"}}>
                            <div>
                              <div style={{fontSize:10,fontWeight:800,textTransform:"uppercase",letterSpacing:.7,color:C.green,marginBottom:3}}>Atyahara Invoice</div>
                              <div style={{fontSize:12,color:C.inkMid}}>Create or refresh a draft Finance invoice from this Etsy receipt.</div>
                            </div>
                            <button onClick={()=>createAtyaharaInvoiceForReceipt(o)} disabled={!!liveInvoiceDraft(o).loading}
                              style={{background:C.green,color:"#fff",border:"none",borderRadius:8,padding:"8px 13px",fontSize:12,fontWeight:850,cursor:liveInvoiceDraft(o).loading?"wait":"pointer",opacity:liveInvoiceDraft(o).loading ? .7 : 1,whiteSpace:"nowrap"}}>
                              {liveInvoiceDraft(o).loading ? "Creating..." : "Create Invoice"}
                            </button>
                          </div>
                          {liveInvoiceDraft(o).error && (
                            <div style={{marginTop:8,fontSize:12,color:C.red,background:C.redBg,border:`1px solid ${C.red}30`,borderRadius:8,padding:"7px 9px"}}>
                              {liveInvoiceDraft(o).error}
                            </div>
                          )}
                          {liveInvoiceDraft(o).success && (
                            <div style={{marginTop:8,fontSize:12,color:C.green,background:C.greenBg,border:`1px solid ${C.green}30`,borderRadius:8,padding:"7px 9px"}}>
                              {liveInvoiceDraft(o).success}
                            </div>
                          )}
                        </div>

                        {/* totals row + buyer message */}
                        <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",flexWrap:"wrap",gap:10}}>
                          <div>
                            {o.message_from_buyer && (
                              <div style={{fontSize:12,color:C.inkMid,fontStyle:"italic",maxWidth:380,
                                background:C.card,padding:"8px 12px",borderRadius:7,border:`1px solid ${C.border}`}}>
                                💬 "{o.message_from_buyer}"
                              </div>
                            )}
                          </div>
                          <div style={{textAlign:"right",flexShrink:0}}>
                            {o.subtotal && <div style={{fontSize:11,color:C.inkFaint}}>Subtotal: {fmtCur(o.subtotal.amount,o.subtotal.divisor,o.subtotal.currency_code)}</div>}
                            {o.total_shipping_cost && <div style={{fontSize:11,color:C.inkFaint}}>Shipping: {fmtCur(o.total_shipping_cost.amount,o.total_shipping_cost.divisor,o.total_shipping_cost.currency_code)}</div>}
                            <div style={{fontSize:16,fontWeight:700,color:C.green,marginTop:2}}>{total}</div>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
                  </div>
              }
            </div>
      )}

      {/* ══ CUSTOMERS TAB ══ */}
      {subTab==="customers" && (
        hasOAuth === false
          ? <div style={{textAlign:"center",padding:"60px 0",color:C.inkFaint}}>
              <div style={{fontSize:36,marginBottom:10}}>🔑</div>
              <div style={{fontSize:14,fontWeight:600,marginBottom:14}}>Connect Etsy to view customers</div>
              <button onClick={reconnectEtsy}
                style={{background:"#F56400",color:"#fff",borderRadius:8,padding:"10px 24px",fontSize:13,fontWeight:700,border:"none",cursor:"pointer"}}>
                Connect Etsy Shop →
              </button>
            </div>
          : visCust.length===0
          ? <div style={{textAlign:"center",padding:"50px 0",color:C.inkFaint}}>
              <div style={{fontSize:32,marginBottom:8}}>👥</div>
              <div style={{fontSize:14,fontWeight:600}}>No customers yet</div>
            </div>
          : <div>
              <div style={{fontSize:12,color:C.inkFaint,marginBottom:14}}>
                {visCust.length} unique customer{visCust.length!==1?"s":""} · {orders.length} total orders
              </div>
              <div style={{display:"grid",gridTemplateColumns:mob()?"1fr":"repeat(auto-fill,minmax(280px,1fr))",gap:12}}>
                {visCust.map((c,i)=>(
                  <div key={i} style={{background:C.surface,border:`1.5px solid ${C.border}`,borderRadius:11,padding:"16px 18px"}}>
                    <div style={{display:"flex",alignItems:"flex-start",gap:12,marginBottom:12}}>
                      <div style={{width:40,height:40,borderRadius:"50%",background:"#F5640018",
                        border:"1.5px solid #F5640040",display:"flex",alignItems:"center",
                        justifyContent:"center",fontSize:16,flexShrink:0,fontWeight:700,color:"#F56400"}}>
                        {c.name ? c.name.charAt(0).toUpperCase() : "?"}
                      </div>
                      <div style={{flex:1,minWidth:0}}>
                        <div style={{fontSize:13,fontWeight:700,color:C.ink,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{c.name||"Unknown"}</div>
                        {c.email && <div style={{fontSize:11,color:C.inkFaint,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{c.email}</div>}
                      </div>
                      {c.count>1 && (
                        <div style={{background:"#F5640015",border:"1px solid #F5640040",borderRadius:20,
                          padding:"2px 9px",fontSize:11,fontWeight:700,color:"#F56400",flexShrink:0}}>
                          ★ Repeat
                        </div>
                      )}
                    </div>
                    <div style={{display:"flex",gap:20,fontSize:12}}>
                      <div>
                        <div style={{fontSize:20,fontWeight:700,color:"#F56400"}}>{c.count}</div>
                        <div style={{fontSize:10,color:C.inkFaint,textTransform:"uppercase",letterSpacing:.5}}>Orders</div>
                      </div>
                      <div>
                        <div style={{fontSize:20,fontWeight:700,color:C.green}}>{ccySym}{c.total.toLocaleString("en-IN",{maximumFractionDigits:0})}</div>
                        <div style={{fontSize:10,color:C.inkFaint,textTransform:"uppercase",letterSpacing:.5}}>Spent</div>
                      </div>
                      <div>
                        <div style={{fontSize:13,fontWeight:600,color:C.ink}}>{fmtDate(c.lastOrder)}</div>
                        <div style={{fontSize:10,color:C.inkFaint,textTransform:"uppercase",letterSpacing:.5}}>Last Order</div>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
      )}

      {/* ══ EDIT LISTING MODAL ══ */}
      {editL && (()=>{
        const IS = {padding:"9px 12px",borderRadius:8,border:`1.5px solid ${C.border}`,
          fontSize:13,background:C.surface,color:C.ink,outline:"none",width:"100%",boxSizing:"border-box"};
        const SL = {color:C.inkFaint,fontSize:11,fontWeight:600,marginBottom:5,display:"block",letterSpacing:.2};

        // calc values
        const wt  = parseFloat(calcWeight)||0, cp = parseFloat(calcCostPer)||0;
        const mu  = parseFloat(calcMarkup)||0,  fee= parseFloat(calcFees)||9.5;
        const cg  = calcUnit==="kg"?cp/1000:cp;
        const base= wt*cg, amu=base*(1+mu/100), afe=amu/(1-fee/100), lp=afe/0.75;

        const libAll = libImages();
        const libFiltered = libAll.filter(item=>
          !pickerSearch||item.name?.toLowerCase().includes(pickerSearch.toLowerCase())||
          item.category?.toLowerCase().includes(pickerSearch.toLowerCase())
        );

        return (
        <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,.6)",zIndex:1000,
          display:"flex",alignItems:"center",justifyContent:"center",padding:16}}>
          <div style={{background:C.bg,borderRadius:16,width:"100%",maxWidth:860,
            maxHeight:"92vh",display:"flex",flexDirection:"column",
            boxShadow:"0 20px 60px rgba(0,0,0,.45)"}}>

            {/* ── Header ── */}
            <div style={{display:"flex",alignItems:"center",gap:12,
              padding:"16px 20px",borderBottom:`1px solid ${C.border}`,flexShrink:0}}>
              <div style={{flex:1,minWidth:0}}>
                <div style={{fontSize:15,fontWeight:700,color:C.ink,overflow:"hidden",
                  textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{editL.title}</div>
                <div style={{fontSize:11,color:C.inkFaint,marginTop:1}}>
                  #{editL.listing_id}
                  {editL.state==="active"
                    ? <span style={{marginLeft:8,color:C.green,fontWeight:600}}>● Active</span>
                    : <span style={{marginLeft:8,color:C.amber,fontWeight:600}}>● Inactive</span>}
                </div>
              </div>
              {onCrossPost && (
                <select defaultValue="" title="Cross-post this listing to a Shopify store"
                  onChange={e=>{ const v=e.target.value; if(v){ onCrossPost(editL, v); setEditL(null); setShowCalc(false); } e.target.value=""; }}
                  style={{fontSize:11,fontWeight:700,color:"#6B3FA0",background:"#6B3FA010",border:"1px solid #6B3FA050",borderRadius:7,padding:"5px 8px",flexShrink:0,cursor:"pointer"}}>
                  <option value="" disabled>Cross-post →</option>
                  <option value="earth">→ Earth Ed.</option>
                  <option value="atyahara">→ Atyahara</option>
                </select>
              )}
              <a href={`https://www.etsy.com/listing/${editL.listing_id}`} target="_blank" rel="noreferrer"
                style={{fontSize:11,color:"#F56400",fontWeight:600,textDecoration:"none",
                  padding:"5px 10px",border:"1px solid #F5640050",borderRadius:7,flexShrink:0}}>
                View on Etsy ↗
              </a>
              <button onClick={()=>{setEditL(null);setShowCalc(false);}}
                style={{background:"none",border:"none",fontSize:22,cursor:"pointer",
                  color:C.inkMid,lineHeight:1,padding:"0 2px",flexShrink:0}}>×</button>
            </div>

            {/* ── Body (two columns) ── */}
            <div style={{flex:1,overflow:"hidden",display:"flex",minHeight:0}}>

              {/* LEFT — Photos */}
              <div style={{width:mob()?0:270,flexShrink:0,borderRight:`1px solid ${C.border}`,
                overflowY:"auto",padding:"16px 14px",display:mob()?"none":"flex",
                flexDirection:"column",gap:12,background:C.card}}>
                <div style={{display:"flex",alignItems:"center",justifyContent:"space-between"}}>
                  <span style={{fontSize:12,fontWeight:700,color:C.ink}}>
                    Photos <span style={{color:editImages.length>10?C.red:C.inkFaint,fontWeight:400}}>
                      ({editImages.length}/10)
                    </span>
                  </span>
                  {editImages.length>0&&(
                    <button onClick={()=>openLibSave(editImages.map(i=>i.url_fullxfull||i.url_570xN||i.url_170x135))}
                      title="Save every photo on this listing to the Image Library"
                      style={{background:"none",border:`1px solid ${C.border}`,borderRadius:6,padding:"3px 7px",
                        fontSize:10.5,fontWeight:700,color:C.inkMid,cursor:"pointer",fontFamily:"inherit"}}>
                      🖼 To Library
                    </button>
                  )}
                </div>

                {/* Photo grid */}
                <div style={{display:"grid",gridTemplateColumns:"repeat(3,1fr)",gap:6}}>
                  {editImages.map((img,idx)=>{
                    const url=img.url_570xN||img.url_fullxfull||img.url_170x135;
                    return (
                      <div key={img.listing_image_id||idx}
                        style={{position:"relative",aspectRatio:"1",borderRadius:8,overflow:"hidden",
                          border:`2px solid ${idx===0?"#F56400":C.border}`}}>
                        <img src={url} alt="" style={{width:"100%",height:"100%",objectFit:"cover",display:"block"}}/>
                        {idx===0 && (
                          <div style={{position:"absolute",top:4,left:4,background:"#F56400",color:"#fff",
                            borderRadius:4,fontSize:7,fontWeight:800,padding:"2px 5px",letterSpacing:.4}}>COVER</div>
                        )}
                        <div style={{position:"absolute",inset:0,background:"rgba(0,0,0,0)",
                          transition:"background .15s",display:"flex",alignItems:"flex-end",justifyContent:"flex-end",
                          padding:4,gap:3}}
                          onMouseOver={e=>{e.currentTarget.style.background="rgba(0,0,0,.3)";}}
                          onMouseOut={e=>{e.currentTarget.style.background="rgba(0,0,0,0)";}}>
                          <button onClick={()=>openLibSave([url])} title="Save this photo to the Image Library"
                            style={{width:22,height:22,background:"rgba(0,0,0,.7)",color:"#fff",
                              border:"none",borderRadius:4,fontSize:11,cursor:"pointer",
                              display:"flex",alignItems:"center",justifyContent:"center",lineHeight:1}}>🖼</button>
                          <a href={url} download target="_blank" rel="noreferrer"
                            style={{width:22,height:22,background:"rgba(0,0,0,.7)",color:"#fff",
                              borderRadius:4,fontSize:12,textDecoration:"none",display:"flex",
                              alignItems:"center",justifyContent:"center"}}>↓</a>
                          <button onClick={()=>deleteListingImg(img.listing_image_id)}
                            style={{width:22,height:22,background:"rgba(220,38,38,.85)",color:"#fff",
                              border:"none",borderRadius:4,fontSize:13,cursor:"pointer",
                              display:"flex",alignItems:"center",justifyContent:"center",lineHeight:1}}>×</button>
                        </div>
                      </div>
                    );
                  })}
                  {imgUploading && (
                    <div style={{aspectRatio:"1",borderRadius:8,border:`2px dashed ${C.border}`,
                      display:"flex",alignItems:"center",justifyContent:"center",
                      fontSize:20,color:C.inkFaint,animation:"spin 1s linear infinite"}}>⟳</div>
                  )}
                </div>

                {/* Video — Etsy keeps it apart from the images, so it is shown apart too. */}
                {(videosLoading||editVideos.length>0)&&(
                  <div>
                    <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:6}}>
                      <span style={{fontSize:12,fontWeight:700,color:C.ink}}>
                        Video <span style={{color:C.inkFaint,fontWeight:400}}>({videosLoading?"…":editVideos.length})</span>
                      </span>
                      {editVideos.length>0&&(
                        <button onClick={()=>openLibSave(editVideos.map(v=>v.video_url||v.url).filter(Boolean))}
                          title="Save this video to the Image Library"
                          style={{background:"none",border:`1px solid ${C.border}`,borderRadius:6,padding:"3px 7px",
                            fontSize:10.5,fontWeight:700,color:C.inkMid,cursor:"pointer",fontFamily:"inherit"}}>
                          🎬 To Library
                        </button>
                      )}
                    </div>
                    <div style={{display:"flex",flexDirection:"column",gap:6}}>
                      {editVideos.map((v,idx)=>{
                        const src=v.video_url||v.url||"";
                        return (
                          <div key={v.video_id||idx} style={{position:"relative",borderRadius:8,overflow:"hidden",border:`1px solid ${C.border}`,background:"#000"}}>
                            <video src={src} poster={v.thumbnail_url||undefined} controls preload="metadata"
                              style={{width:"100%",display:"block",maxHeight:150,objectFit:"cover",background:"#000"}}/>
                            <div style={{position:"absolute",top:4,right:4,display:"flex",gap:3}}>
                              <button onClick={()=>openLibSave([src])} title="Save this video to the Image Library"
                                style={{width:22,height:22,background:"rgba(0,0,0,.7)",color:"#fff",border:"none",borderRadius:4,
                                  fontSize:11,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",lineHeight:1}}>🎬</button>
                              <a href={src} download target="_blank" rel="noreferrer" title="Download"
                                style={{width:22,height:22,background:"rgba(0,0,0,.7)",color:"#fff",borderRadius:4,fontSize:12,
                                  textDecoration:"none",display:"flex",alignItems:"center",justifyContent:"center"}}>↓</a>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Upload + Library buttons */}
                <div style={{display:"flex",gap:6}}>
                  <label style={{flex:1,textAlign:"center",padding:"8px",borderRadius:8,cursor:"pointer",
                    border:`1.5px dashed ${C.border}`,fontSize:12,fontWeight:600,color:C.inkMid,
                    background:"transparent",opacity:imgUploading?.5:1}}>
                    {imgUploading?"Uploading…":"+ Upload"}
                    <input type="file" accept="image/*" multiple style={{display:"none"}} disabled={imgUploading}
                      onChange={e=>{[...e.target.files].forEach(f=>uploadFileToListing(f));e.target.value="";}}/>
                  </label>
                  <button onClick={()=>setShowPicker(v=>!v)}
                    style={{flex:1,padding:"8px",borderRadius:8,cursor:"pointer",fontSize:12,fontWeight:600,
                      border:`1.5px solid ${showPicker?"#F56400":"#F5640050"}`,
                      background:showPicker?"#F5640010":"transparent",color:"#F56400"}}>
                    From Library
                  </button>
                </div>

                {/* Library picker */}
                {showPicker && (
                  <div style={{background:C.bg,borderRadius:10,border:`1.5px solid ${C.border}`,padding:10}}>
                    <input value={pickerSearch} onChange={e=>setPickerSearch(e.target.value)}
                      autoFocus placeholder="Search stone, shape…"
                      style={{...IS,fontSize:12,padding:"6px 10px",marginBottom:8}}/>
                    {libFiltered.length===0
                      ? <div style={{fontSize:12,color:C.inkFaint,textAlign:"center",padding:"12px 0"}}>
                          {libAll.length===0?"Library empty — add photos first":"No matches"}
                        </div>
                      : <div style={{display:"grid",gridTemplateColumns:"repeat(3,1fr)",gap:5,maxHeight:200,overflowY:"auto"}}>
                          {libFiltered.flatMap(item=>(item.images||[]).filter(i=>!i.isVideo).slice(0,3).map((img,ii)=>(
                            <div key={`${item.id}-${ii}`} onClick={()=>{if(!imgUploading)uploadListingImg(img.url);}}
                              title={item.name}
                              style={{aspectRatio:"1",borderRadius:6,overflow:"hidden",cursor:"pointer",position:"relative"}}
                              onMouseOver={e=>e.currentTarget.firstChild.style.opacity=".7"}
                              onMouseOut={e=>e.currentTarget.firstChild.style.opacity="1"}>
                              <img src={img.url} alt="" style={{width:"100%",height:"100%",objectFit:"cover",display:"block",transition:"opacity .15s"}}/>
                            </div>
                          )))}
                        </div>
                    }
                  </div>
                )}
              </div>

              {/* Save-to-library dialog */}
              {libSave && (
                <div onMouseDown={()=>!libSave.saving&&setLibSave(null)}
                  style={{position:"fixed",inset:0,zIndex:1100,background:"rgba(0,0,0,.5)",display:"grid",placeItems:"center",padding:18}}>
                  <div onMouseDown={e=>e.stopPropagation()}
                    style={{width:"min(100%,420px)",background:C.bg,border:`1.5px solid ${C.border}`,borderRadius:12,padding:20,boxShadow:"0 24px 70px rgba(0,0,0,.28)"}}>
                    <div style={{fontSize:15,fontWeight:800,color:C.ink}}>🖼 Save to Image Library</div>
                    <div style={{fontSize:11.5,color:C.inkMid,marginTop:4,lineHeight:1.5}}>
                      {libSave.urls.length} photo{libSave.urls.length!==1?"s":""} from this listing. The library files by stone and shape, so both are worth getting right — that is how they are found again.
                    </div>
                    <div style={{display:"flex",gap:5,marginTop:12,overflowX:"auto",paddingBottom:2}}>
                      {libSave.urls.slice(0,8).map(u=>(
                        <img key={u} src={u} alt="" style={{width:46,height:46,objectFit:"cover",borderRadius:6,border:`1px solid ${C.border}`,flexShrink:0}}/>
                      ))}
                      {libSave.urls.length>8&&<div style={{width:46,height:46,borderRadius:6,border:`1px solid ${C.border}`,display:"grid",placeItems:"center",fontSize:11,fontWeight:700,color:C.inkMid,flexShrink:0}}>+{libSave.urls.length-8}</div>}
                    </div>
                    <div style={{marginTop:12}}>
                      <label style={{color:C.inkFaint,fontSize:11,fontWeight:600,marginBottom:5,display:"block"}}>Stone / name</label>
                      <input autoFocus list="lib-save-stones" value={libSave.name} onChange={e=>setLibSave(s=>({...s,name:e.target.value}))}
                        placeholder="e.g. Rhodonite" style={{...IS,fontSize:13}}/>
                      <datalist id="lib-save-stones">
                        {[...new Set(libEntries.map(e=>e.name).filter(Boolean))].map(n=><option key={n} value={n}/>)}
                      </datalist>
                    </div>
                    <div style={{marginTop:10}}>
                      <label style={{color:C.inkFaint,fontSize:11,fontWeight:600,marginBottom:5,display:"block"}}>Shape / category</label>
                      <input list="lib-save-cats" value={libSave.category} onChange={e=>setLibSave(s=>({...s,category:e.target.value}))}
                        placeholder="e.g. Mini Hearts" style={{...IS,fontSize:13}}/>
                      <datalist id="lib-save-cats">
                        {[...new Set(libEntries.map(e=>e.category).filter(Boolean))].map(n=><option key={n} value={n}/>)}
                      </datalist>
                    </div>
                    <div style={{marginTop:10}}>
                      <label style={{color:C.inkFaint,fontSize:11,fontWeight:600,marginBottom:5,display:"block"}}>Notes <span style={{fontWeight:400}}>(optional)</span></label>
                      <input value={libSave.notes} onChange={e=>setLibSave(s=>({...s,notes:e.target.value}))}
                        placeholder="Shoot, batch, anything worth remembering" style={{...IS,fontSize:13}}/>
                    </div>
                    <div style={{display:"flex",justifyContent:"flex-end",gap:8,marginTop:16}}>
                      <button onClick={()=>setLibSave(null)} disabled={libSave.saving}
                        style={{background:C.card,color:C.ink,border:`1px solid ${C.border}`,borderRadius:7,padding:"9px 14px",fontSize:12,fontWeight:800,cursor:"pointer",fontFamily:"inherit"}}>Cancel</button>
                      <button onClick={saveToLibrary} disabled={libSave.saving||!libSave.name.trim()}
                        style={{background:libSave.name.trim()?"#F56400":C.card,color:libSave.name.trim()?"#fff":C.inkFaint,border:"none",borderRadius:7,padding:"9px 16px",fontSize:12,fontWeight:850,cursor:libSave.name.trim()&&!libSave.saving?"pointer":"default",fontFamily:"inherit"}}>
                        {libSave.saving?"Saving…":`Save ${libSave.urls.length} to library`}
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {/* RIGHT — Form */}
              <div style={{flex:1,overflowY:"auto",padding:"20px 22px",display:"flex",flexDirection:"column",gap:18}}>

                {/* Title */}
                <div>
                  <label style={SL}>Title <span style={{float:"right",fontWeight:400}}>{editForm.title.length}/140</span></label>
                  <input value={editForm.title} maxLength={140}
                    onChange={e=>setEditForm(f=>({...f,title:e.target.value}))} style={IS}/>
                </div>

                {/* Price + Qty + Status row */}
                <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:12}}>
                  <div>
                    <label style={SL}>Price (₹)</label>
                    <div style={{position:"relative"}}>
                      <input type="number" min="0" step="1" value={editForm.price}
                        onChange={e=>setEditForm(f=>({...f,price:e.target.value}))}
                        style={{...IS,paddingRight:34}}/>
                      <button onClick={()=>setShowCalc(v=>!v)} title="Price calculator"
                        style={{position:"absolute",right:8,top:"50%",transform:"translateY(-50%)",
                          background:"none",border:"none",cursor:"pointer",fontSize:15,
                          color:showCalc?"#F56400":C.inkFaint,padding:0,lineHeight:1}}>🧮</button>
                    </div>
                    {/* Calculator popover */}
                    {showCalc && (
                      <div style={{position:"absolute",zIndex:10,marginTop:4,
                        background:C.bg,border:`1.5px solid ${C.border}`,borderRadius:12,
                        padding:"14px 16px",boxShadow:"0 8px 32px rgba(0,0,0,.2)",
                        width:260,display:"flex",flexDirection:"column",gap:8}}>
                        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:2}}>
                          <span style={{fontSize:12,fontWeight:700,color:C.ink}}>Price Calculator</span>
                          <button onClick={()=>setShowCalc(false)} style={{background:"none",border:"none",cursor:"pointer",fontSize:16,color:C.inkFaint,lineHeight:1}}>×</button>
                        </div>
                        {[
                          [calcWeight,setCalcWeight,calcUnit,setCalcUnit,true],
                        ].map((_,__)=>(
                          <div key="w" style={{display:"grid",gridTemplateColumns:"1fr auto",gap:6}}>
                            <input value={calcWeight} onChange={e=>setCalcWeight(e.target.value)}
                              placeholder="Weight" style={{...IS,fontSize:12,padding:"6px 8px"}}/>
                            <select value={calcUnit} onChange={e=>setCalcUnit(e.target.value)}
                              style={{...IS,width:"auto",padding:"6px 6px",fontSize:12}}>
                              <option value="g">g</option><option value="kg">kg</option>
                            </select>
                          </div>
                        ))}
                        <input value={calcCostPer} onChange={e=>setCalcCostPer(e.target.value)}
                          placeholder={`Cost per ${calcUnit} (₹)`} style={{...IS,fontSize:12,padding:"6px 8px"}}/>
                        <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:6}}>
                          <input value={calcMarkup} onChange={e=>setCalcMarkup(e.target.value)}
                            placeholder="Markup %" style={{...IS,fontSize:12,padding:"6px 8px"}}/>
                          <input value={calcFees} onChange={e=>setCalcFees(e.target.value)}
                            placeholder="Fees %" style={{...IS,fontSize:12,padding:"6px 8px"}}/>
                        </div>
                        {lp>0 ? (
                          <>
                            <div style={{borderTop:`1px solid ${C.border}`,paddingTop:8,display:"flex",flexDirection:"column",gap:3}}>
                              {[[`Base`,`₹${base.toLocaleString("en-IN",{maximumFractionDigits:0})}`],
                                [`+${mu}% markup`,`₹${amu.toLocaleString("en-IN",{maximumFractionDigits:0})}`],
                                [`After ${fee}% fees`,`₹${afe.toLocaleString("en-IN",{maximumFractionDigits:0})}`],
                                [`÷0.75 (sale)`,`₹${lp.toLocaleString("en-IN",{maximumFractionDigits:0})}`],
                              ].map(([k,v])=>(
                                <div key={k} style={{display:"flex",justifyContent:"space-between",fontSize:11}}>
                                  <span style={{color:C.inkMid}}>{k}</span>
                                  <span style={{fontWeight:600,color:C.ink}}>{v}</span>
                                </div>
                              ))}
                            </div>
                            <button onClick={()=>{setEditForm(f=>({...f,price:Math.round(lp).toString()}));setShowCalc(false);}}
                              style={{padding:"8px",borderRadius:8,background:"#F56400",color:"#fff",
                                border:"none",cursor:"pointer",fontSize:13,fontWeight:700}}>
                              Use ₹{Math.round(lp).toLocaleString("en-IN")} →
                            </button>
                          </>
                        ) : <div style={{fontSize:11,color:C.inkFaint}}>Enter weight + cost to calculate</div>}
                      </div>
                    )}
                  </div>
                  <div>
                    <label style={SL}>Quantity</label>
                    <input type="number" min="0" value={editForm.quantity}
                      onChange={e=>setEditForm(f=>({...f,quantity:e.target.value}))} style={IS}/>
                  </div>
                </div>

                {/* Status + Section */}
                <div style={{display:"grid",gridTemplateColumns:"auto 1fr",gap:16,alignItems:"start"}}>
                  <div>
                    <label style={SL}>Status</label>
                    <div style={{display:"inline-flex",borderRadius:8,border:`1.5px solid ${C.border}`,overflow:"hidden"}}>
                      {[["active","Active"],["inactive","Inactive"]].map(([s,l])=>(
                        <button key={s} onClick={()=>setEditForm(f=>({...f,state:s}))}
                          style={{padding:"7px 16px",border:"none",cursor:"pointer",fontSize:12,fontWeight:600,
                            background:editForm.state===s?(s==="active"?"#16a34a":"#d97706"):"transparent",
                            color:editForm.state===s?"#fff":C.inkMid,transition:"all .15s"}}>
                          {l}
                        </button>
                      ))}
                    </div>
                  </div>
                  {sections.length>0 && (
                    <div>
                      <label style={SL}>Section</label>
                      <select value={editForm.section_id||editL.shop_section_id||""}
                        onChange={e=>setEditForm(f=>({...f,section_id:e.target.value}))}
                        style={{...IS,fontSize:12}}>
                        <option value="">No section</option>
                        {sections.map(s=><option key={s.shop_section_id} value={s.shop_section_id}>{s.title}</option>)}
                      </select>
                    </div>
                  )}
                </div>

                {/* Tags */}
                <div>
                  <label style={SL}>Tags <span style={{fontWeight:400}}>{editForm.tags.length}/13</span></label>
                  <div style={{display:"flex",flexWrap:"wrap",gap:6,minHeight:42,
                    border:`1.5px solid ${C.border}`,borderRadius:8,padding:"7px 10px",
                    background:C.surface,cursor:"text"}}
                    onClick={()=>document.getElementById("etsy-tag-input")?.focus()}>
                    {editForm.tags.map(t=>(
                      <span key={t} style={{display:"inline-flex",alignItems:"center",gap:3,
                        background:"#F5640012",border:"1px solid #F5640030",borderRadius:20,
                        padding:"3px 10px",fontSize:12,color:"#c2410c",fontWeight:500}}>
                        {t}
                        <button onClick={e=>{e.stopPropagation();removeTag(t);}}
                          style={{background:"none",border:"none",cursor:"pointer",
                            color:"#F56400",fontSize:13,lineHeight:1,padding:"0 0 0 2px"}}>×</button>
                      </span>
                    ))}
                    {editForm.tags.length<13 && (
                      <input id="etsy-tag-input" value={tagInput} onChange={e=>setTagInput(e.target.value)}
                        onKeyDown={e=>{if(e.key==="Enter"||e.key===","){e.preventDefault();addTag();}}}
                        placeholder={editForm.tags.length===0?"Add tags…":"+ tag"}
                        style={{border:"none",background:"transparent",outline:"none",fontSize:13,
                          color:C.ink,minWidth:70,flexGrow:1}}/>
                    )}
                  </div>
                  <div style={{fontSize:11,color:C.inkFaint,marginTop:4}}>Enter or comma to add · max 13 · multi-word tags work great</div>
                </div>

                {/* Description */}
                <div>
                  <label style={SL}>Description</label>
                  <textarea value={editForm.description}
                    onChange={e=>setEditForm(f=>({...f,description:e.target.value}))}
                    rows={7} style={{...IS,resize:"vertical",lineHeight:1.6}}/>
                </div>

                {saveErr && (
                  <div style={{background:"#fef2f2",border:"1px solid #fca5a5",borderRadius:8,
                    padding:"10px 14px",fontSize:12,color:"#b91c1c"}}>⚠ {saveErr}</div>
                )}
              </div>
            </div>

            {/* ── Footer ── */}
            <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",
              padding:"14px 22px",borderTop:`1px solid ${C.border}`,flexShrink:0,
              background:C.bg}}>
              <div style={{fontSize:11,color:C.inkFaint}}>
                {editImages.length} photo{editImages.length!==1?"s":""} · {editForm.tags.length} tags
                {editForm.title.length>100&&<span style={{color:C.amber,marginLeft:8}}>Title: {editForm.title.length}/140</span>}
              </div>
              <div style={{display:"flex",gap:8}}>
                <button onClick={()=>{setEditL(null);setShowCalc(false);}}
                  style={{padding:"9px 20px",borderRadius:8,border:`1.5px solid ${C.border}`,
                    background:"transparent",color:C.ink,fontSize:13,cursor:"pointer",fontWeight:600}}>
                  Cancel
                </button>
                <button onClick={saveEdit} disabled={saving}
                  style={{padding:"9px 28px",borderRadius:8,border:"none",
                    background:saving?"#ccc":"#F56400",color:"#fff",
                    fontSize:13,cursor:saving?"not-allowed":"pointer",fontWeight:700,
                    boxShadow:saving?"none":"0 2px 8px #F5640040"}}>
                  {saving?"Saving…":"Save Changes"}
                </button>
              </div>
            </div>
          </div>
        </div>
        );
      })()}
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════════════════
   EBAY SHOP MANAGER
══════════════════════════════════════════════════════════════════════════ */
// v2: v1 caches predate address/image capture, and a warm cache skips the fetch
// that would populate them. Bumping forces one fresh sync per browser.
const EBAY_CACHE = "ng-ebay-v2";

function EbayLiveView() {
  const loadCache = () => { try { return JSON.parse(localStorage.getItem(EBAY_CACHE)||"{}"); } catch { return {}; } };
  const c0 = loadCache();

  const [connected,  setConnected]  = useState(null);
  const [username,   setUsername]   = useState("");
  const [noToken,    setNoToken]    = useState(false);
  const [listings,   setListings]   = useState(c0.listings || []);
  const [orders,     setOrders]     = useState(c0.orders   || []);
  const [loading,    setLoading]    = useState(!c0.listings?.length);
  const [syncing,    setSyncing]    = useState(false);
  const [error,      setError]      = useState(null);
  const [subTab,     setSubTab]     = useState("listings");
  const [search,     setSearch]     = useState("");
  const [editItem,       setEditItem]       = useState(null);
  const [editForm,       setEditForm]       = useState({});
  const [loadingItem,    setLoadingItem]    = useState(false);
  const [uploadingPhoto, setUploadingPhoto] = useState(false);
  const [showPhotoMenu,  setShowPhotoMenu]  = useState(false);
  const [showLibPicker,  setShowLibPicker]  = useState(false);
  const [libSearch,      setLibSearch]      = useState("");
  const [saving,         setSaving]         = useState(false);
  const [saveErr,        setSaveErr]        = useState(null);
  const [toast,          setToast]          = useState("");
  const photoInputRef = useRef();

  const getLibImages = () => { try { return JSON.parse(localStorage.getItem("ng-image-library-v1") || "[]"); } catch { return []; } };

  const showToast = m => { setToast(m); setTimeout(() => setToast(""), 3500); };
  const EBAY_BLUE = "#0064D2";

  const fetchAll = async (bg = false) => {
    bg ? setSyncing(true) : setLoading(true);
    setError(null);
    try {
      const pr = await fetch("/api/ebay?action=ping");
      const pd = await pr.json();
      if (!pd.connected && pd.reason?.includes("not set")) { setNoToken(true); setLoading(false); setSyncing(false); return; }
      setConnected(pd.connected);
      if (pd.username) setUsername(pd.username);
      if (!pd.connected) { setLoading(false); setSyncing(false); return; }

      const [lr, or_] = await Promise.all([
        fetch("/api/ebay?action=get_listings"),
        fetch("/api/ebay?action=get_orders"),
      ]);
      let newListings = listings, newOrders = orders;
      if (lr.ok) { const ld = await lr.json(); newListings = ld.results || []; setListings(newListings); }
      if (or_.ok) {
        const od = await or_.json(); newOrders = od.results || []; setOrders(newOrders);
        // Mirror into the shared Orders store so the Orders tab sees these rows.
        await syncEbayOrdersIntoStore({ orders: newOrders, listings: newListings });
      }
      try { localStorage.setItem(EBAY_CACHE, JSON.stringify({ listings: newListings, orders: newOrders, syncedAt: Date.now() })); } catch {}
    } catch (e) { setError(e.message); }
    bg ? setSyncing(false) : setLoading(false);
  };

  useEffect(() => {
    const age = c0.syncedAt ? Date.now() - c0.syncedAt : Infinity;
    if (c0.listings?.length && age < 10 * 60 * 1000) {
      setConnected(true);
    } else {
      fetchAll(c0.listings?.length > 0);
    }
  }, []);

  const openEdit = async item => {
    setEditItem(item);
    setEditForm({ title: item.title, price: item.price, quantity: item.quantity, description: item.description || "", conditionId: item.conditionId || "1000", shippingCost: item.shippingCost ?? "", imageUrls: item.imageUrls || [] });
    setSaveErr(null);
    setLoadingItem(true);
    try {
      const r = await fetch(`/api/ebay?action=get_item&item_id=${item.itemId}`);
      if (r.ok) {
        const full = await r.json();
        setEditForm(f => ({
          ...f,
          description:  full.description  || f.description,
          conditionId:  full.conditionId  || f.conditionId,
          shippingCost: full.shippingCost !== undefined ? full.shippingCost : f.shippingCost,
          imageUrls:    full.imageUrls?.length ? full.imageUrls : f.imageUrls,
        }));
      }
    } catch {}
    setLoadingItem(false);
  };

  const addPhoto = async picked => {
    if (!picked || !editItem) return;
    setUploadingPhoto(true);
    try {
      const file = await whiteBackground(picked);
      const ext = file.name.split(".").pop().toLowerCase();
      const path = `ng-stock/ebay/${editItem.itemId}-${Date.now()}.${ext}`;
      const url = await uploadToStorage(path, file);
      setEditForm(f => ({ ...f, imageUrls: [...f.imageUrls, url] }));
    } catch (e) { setSaveErr("Photo upload: " + e.message); }
    setUploadingPhoto(false);
  };

  const movePhoto = (i, dir) => setEditForm(f => {
    const imgs = [...f.imageUrls];
    const j = i + dir;
    if (j < 0 || j >= imgs.length) return f;
    [imgs[i], imgs[j]] = [imgs[j], imgs[i]];
    return { ...f, imageUrls: imgs };
  });

  const removePhoto = i => setEditForm(f => ({ ...f, imageUrls: f.imageUrls.filter((_, j) => j !== i) }));

  const saveEdit = async () => {
    if (!editItem) return;
    setSaving(true); setSaveErr(null);
    try {
      const payload = {
        title:        editForm.title,
        price:        editForm.price,
        quantity:     editForm.quantity,
        description:  editForm.description,
        conditionId:  editForm.conditionId,
        shippingCost: editForm.shippingCost !== "" ? editForm.shippingCost : undefined,
        imageUrls:    editForm.imageUrls,
      };
      const r = await fetch(`/api/ebay?action=update_item&item_id=${editItem.itemId}`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const d = await r.json();
      if (!r.ok) { setSaveErr(d.error || "Update failed"); setSaving(false); return; }
      setListings(prev => prev.map(l => l.itemId === editItem.itemId ? { ...l, ...editForm } : l));
      showToast("✓ eBay listing updated");
      setEditItem(null);
    } catch (e) { setSaveErr(e.message); }
    setSaving(false);
  };

  const fmtDate = ts => { if (!ts) return "—"; try { return new Date(ts).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }); } catch { return ts; } };
  const filtered = listings.filter(l => !search || l.title?.toLowerCase().includes(search.toLowerCase()) || l.itemId?.includes(search));

  // ── Not configured ────────────────────────────────────────────────────────
  if (noToken) return (
    <div style={{ background: "#EEF4FF", border: `1.5px solid ${EBAY_BLUE}30`, borderRadius: 10, padding: "28px 24px", maxWidth: 560 }}>
      <div style={{ fontSize: 28, marginBottom: 10 }}>🔨</div>
      <div style={{ fontWeight: 700, fontSize: 15, color: EBAY_BLUE, marginBottom: 6 }}>Set your eBay User Token to connect</div>
      <div style={{ fontSize: 13, color: C.inkMid, lineHeight: 1.6, marginBottom: 16 }}>
        Go to <strong>Vercel → Project Settings → Environment Variables</strong> and add:
      </div>
      {[
        ["EBAY_APP_ID",     "ManavJha-listingm-PRD-d09ada41f-983e42c2"],
        ["EBAY_DEV_ID",     "63192232-0f1f-4e8e-9a0f-46f848543704"],
        ["EBAY_CERT_ID",    "PRD-09ada41f0e9e-6268-4ebd-aee9-b83e"],
        ["EBAY_USER_TOKEN", "v^1.1#i^1#… (copy from eBay developer portal → User Tokens)"],
      ].map(([k, v]) => (
        <div key={k} style={{ display: "flex", gap: 10, alignItems: "flex-start", marginBottom: 8 }}>
          <code style={{ background: "#0064D215", color: EBAY_BLUE, borderRadius: 4, padding: "2px 7px", fontSize: 12, fontWeight: 700, flexShrink: 0 }}>{k}</code>
          <span style={{ fontSize: 11, color: C.inkFaint, wordBreak: "break-all" }}>{v}</span>
        </div>
      ))}
      <div style={{ fontSize: 11, color: C.inkFaint, marginTop: 10 }}>After saving the env vars, redeploy and refresh this page.</div>
    </div>
  );

  return (
    <div>
      {toast && <div style={{ position:"fixed", bottom:22, right:22, zIndex:9999, background:C.ink, color:"#fff", padding:"10px 18px", borderRadius:6, fontSize:12, boxShadow:"0 8px 28px rgba(0,0,0,.18)" }}>{toast}</div>}

      {/* header */}
      <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 18 }}>
        <div>
          <div style={{ fontFamily: "'Cormorant Garamond',Georgia,serif", fontSize: 20, fontWeight: 700 }}>
            🔨 eBay {username && <span style={{ fontSize: 13, fontWeight: 400, color: C.inkFaint }}>{username}</span>}
          </div>
          <div style={{ fontSize: 11, color: C.inkFaint }}>{listings.length} active listings · {orders.length} orders</div>
        </div>
        <div style={{ flex: 1 }} />
        <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search…"
          style={{ ...FI(), width: 160, fontSize: 12, padding: "6px 12px", borderRadius: 20 }} />
        <button onClick={() => fetchAll(true)} disabled={syncing}
          style={{ background: "none", border: `1.5px solid ${EBAY_BLUE}`, color: EBAY_BLUE, borderRadius: 7, padding: "7px 14px", fontSize: 12, fontWeight: 700, cursor: "pointer", opacity: syncing ? .5 : 1 }}>
          {syncing ? "Syncing…" : "↻ Sync"}
        </button>
      </div>

      {/* sub-tabs */}
      <div style={{ display: "flex", borderBottom: `1px solid ${C.border}`, marginBottom: 18 }}>
        {[["listings", `Listings (${listings.length})`], ["orders", `Orders (${orders.length})`]].map(([k, label]) => (
          <button key={k} onClick={() => setSubTab(k)} style={{
            padding: "10px 16px", background: "none", border: "none", cursor: "pointer",
            borderBottom: `2.5px solid ${subTab === k ? EBAY_BLUE : "transparent"}`,
            color: subTab === k ? EBAY_BLUE : C.inkMid, fontWeight: subTab === k ? 700 : 400,
            fontSize: 13, marginBottom: -1,
          }}>{label}</button>
        ))}
      </div>

      {loading ? (
        <div style={{ textAlign: "center", padding: "60px 0", color: C.inkFaint }}><Spinner /> Loading eBay data…</div>
      ) : error ? (
        <div style={{ background: C.redBg, border: `1px solid ${C.red}40`, borderRadius: 8, padding: "14px 18px", color: C.red, fontSize: 13 }}>⚠ {error}</div>
      ) : subTab === "listings" ? (
        filtered.length === 0 ? (
          <div style={{ textAlign: "center", padding: "60px 0" }}>
            <div style={{ fontSize: 40, marginBottom: 12 }}>🔨</div>
            <div style={{ fontSize: 15, fontWeight: 600, color: C.inkMid }}>{search ? "No listings match" : "No active eBay listings"}</div>
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {filtered.map(l => (
              <div key={l.itemId} style={{ background: C.surface, border: `1.5px solid ${C.border}`, borderRadius: 10, padding: "14px 18px", display: "flex", gap: 14, alignItems: "flex-start" }}>
                {l.imageUrls?.[0]
                  ? <img src={l.imageUrls[0]} alt="" style={{ width: 64, height: 64, objectFit: "cover", borderRadius: 6, flexShrink: 0, border: `1px solid ${C.border}` }} />
                  : <div style={{ width: 64, height: 64, borderRadius: 6, background: C.card, flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 22 }}>🔨</div>
                }
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 4, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{l.title}</div>
                  <div style={{ fontSize: 11, color: C.inkFaint, marginBottom: 6 }}>Item ID: {l.itemId}</div>
                  <div style={{ display: "flex", gap: 14, flexWrap: "wrap", alignItems: "center" }}>
                    <span style={{ fontSize: 15, fontWeight: 700, color: EBAY_BLUE }}>${Number(l.price).toFixed(2)}</span>
                    <span style={{ fontSize: 12, color: C.inkMid }}>Qty: {l.quantity}</span>
                    {l.quantitySold > 0 && <span style={{ fontSize: 11, color: C.green }}>✓ {l.quantitySold} sold</span>}
                    {l.listingUrl && <a href={l.listingUrl} target="_blank" rel="noreferrer" style={{ fontSize: 11, color: EBAY_BLUE, textDecoration: "none" }}>View ↗</a>}
                  </div>
                </div>
                <button onClick={() => openEdit(l)} style={{ background: "none", border: `1.5px solid ${C.border}`, borderRadius: 6, padding: "6px 12px", fontSize: 12, cursor: "pointer", color: C.inkMid, flexShrink: 0 }}>✏ Edit</button>
              </div>
            ))}
          </div>
        )
      ) : (
        orders.length === 0 ? (
          <div style={{ textAlign: "center", padding: "60px 0" }}>
            <div style={{ fontSize: 40, marginBottom: 12 }}>📦</div>
            <div style={{ fontSize: 15, fontWeight: 600, color: C.inkMid }}>No orders in the last 90 days</div>
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {orders.map(o => (
              <div key={o.orderId} style={{ background: C.surface, border: `1.5px solid ${C.border}`, borderRadius: 10, padding: "14px 18px" }}>
                <div style={{ display: "flex", justifyContent: "space-between", gap: 12 }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontWeight: 700, fontSize: 13 }}>{o.items?.[0]?.title || o.orderId}</div>
                    <div style={{ fontSize: 11, color: C.inkFaint, marginTop: 2 }}>
                      Buyer: {o.buyer || "—"} · {fmtDate(o.created)}
                    </div>
                    {o.items?.length > 1 && <div style={{ fontSize: 11, color: C.inkFaint }}>+{o.items.length - 1} more item{o.items.length > 2 ? "s" : ""}</div>}
                  </div>
                  <div style={{ textAlign: "right", flexShrink: 0 }}>
                    <div style={{ fontWeight: 700, fontSize: 14, color: EBAY_BLUE }}>${Number(o.total).toFixed(2)}</div>
                    <div style={{ fontSize: 10, color: C.inkFaint, marginTop: 2, textTransform: "uppercase", letterSpacing: .5 }}>{(o.status || "").replace(/_/g, " ")}</div>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )
      )}

      {/* Edit modal */}
      {editItem && (
        <div style={{ position: "fixed", inset: 0, zIndex: 600, background: "rgba(0,0,0,.5)", display: "flex", alignItems: "center", justifyContent: "center", padding: "16px" }}>
          <div style={{ background: C.surface, borderRadius: 12, padding: "24px 26px", width: "min(500px,94vw)", maxHeight: "90vh", overflowY: "auto", boxShadow: "0 20px 60px rgba(0,0,0,.25)" }}>
            <div style={{ fontFamily: "'Cormorant Garamond',Georgia,serif", fontSize: 20, fontWeight: 700, marginBottom: 4 }}>Edit eBay Listing</div>
            <div style={{ fontSize: 11, color: C.inkFaint, marginBottom: 18, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{editItem.title}</div>
            {loadingItem && <div style={{ fontSize: 11, color: EBAY_BLUE, marginBottom: 12 }}>Loading full details…</div>}

            {/* Photos */}
            <div style={{ marginBottom: 18 }}>
              <div style={{ fontSize: 10, fontWeight: 700, color: C.inkFaint, textTransform: "uppercase", letterSpacing: .5, marginBottom: 8 }}>
                Photos <span style={{ fontWeight: 400, textTransform: "none", letterSpacing: 0 }}>({editForm.imageUrls?.length || 0}/12 · first = gallery image)</span>
              </div>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-start" }}>
                {(editForm.imageUrls || []).map((url, i) => (
                  <div key={url + i} style={{ position: "relative", width: 80, flexShrink: 0 }}>
                    <img src={url} alt="" style={{ width: 80, height: 80, objectFit: "cover", borderRadius: 6, border: `2px solid ${i === 0 ? EBAY_BLUE : C.border}`, display: "block" }} />
                    {i === 0 && <div style={{ position: "absolute", top: 3, left: 3, background: EBAY_BLUE, color: "#fff", fontSize: 8, fontWeight: 700, borderRadius: 3, padding: "1px 4px" }}>MAIN</div>}
                    <button onClick={() => removePhoto(i)} title="Remove" style={{ position: "absolute", top: 2, right: 2, width: 18, height: 18, borderRadius: "50%", background: "rgba(0,0,0,.65)", color: "#fff", border: "none", cursor: "pointer", fontSize: 11, lineHeight: "18px", textAlign: "center", padding: 0 }}>×</button>
                    <div style={{ display: "flex", justifyContent: "center", gap: 2, marginTop: 4 }}>
                      <button onClick={() => movePhoto(i, -1)} disabled={i === 0} title="Move left" style={{ flex: 1, background: C.card, border: `1px solid ${C.border}`, borderRadius: 4, fontSize: 11, cursor: i === 0 ? "default" : "pointer", opacity: i === 0 ? .3 : 1, padding: "2px 0" }}>←</button>
                      <button onClick={() => movePhoto(i,  1)} disabled={i === (editForm.imageUrls?.length || 1) - 1} title="Move right" style={{ flex: 1, background: C.card, border: `1px solid ${C.border}`, borderRadius: 4, fontSize: 11, cursor: i === (editForm.imageUrls?.length || 1) - 1 ? "default" : "pointer", opacity: i === (editForm.imageUrls?.length || 1) - 1 ? .3 : 1, padding: "2px 0" }}>→</button>
                    </div>
                  </div>
                ))}
                {(editForm.imageUrls?.length || 0) < 12 && (
                  <div style={{ position: "relative" }}>
                    <input ref={photoInputRef} type="file" accept="image/*" style={{ display: "none" }} onChange={e => { addPhoto(e.target.files[0]); e.target.value = ""; setShowPhotoMenu(false); }} />
                    <button onClick={() => setShowPhotoMenu(m => !m)} disabled={uploadingPhoto} style={{ width: 80, height: 80, borderRadius: 6, border: `2px dashed ${C.border}`, background: C.card, cursor: uploadingPhoto ? "wait" : "pointer", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 4, color: C.inkFaint, fontSize: 11, opacity: uploadingPhoto ? .6 : 1 }}>
                      {uploadingPhoto ? <Spinner /> : <><span style={{ fontSize: 22 }}>+</span><span>Add photo</span></>}
                    </button>
                    {showPhotoMenu && (
                      <div style={{ position: "absolute", top: 88, left: 0, zIndex: 800, background: C.surface, border: `1.5px solid ${C.border}`, borderRadius: 8, boxShadow: "0 8px 24px rgba(0,0,0,.15)", minWidth: 180, overflow: "hidden" }}>
                        <button onClick={() => { photoInputRef.current?.click(); setShowPhotoMenu(false); }}
                          style={{ display: "flex", alignItems: "center", gap: 10, width: "100%", padding: "11px 14px", background: "none", border: "none", cursor: "pointer", fontSize: 13, color: C.ink, textAlign: "left" }}
                          onMouseEnter={e => e.currentTarget.style.background = C.card} onMouseLeave={e => e.currentTarget.style.background = "none"}>
                          <span style={{ fontSize: 16 }}>💻</span> Upload from computer
                        </button>
                        <div style={{ height: 1, background: C.border }} />
                        <button onClick={() => { setShowLibPicker(true); setShowPhotoMenu(false); setLibSearch(""); }}
                          style={{ display: "flex", alignItems: "center", gap: 10, width: "100%", padding: "11px 14px", background: "none", border: "none", cursor: "pointer", fontSize: 13, color: C.ink, textAlign: "left" }}
                          onMouseEnter={e => e.currentTarget.style.background = C.card} onMouseLeave={e => e.currentTarget.style.background = "none"}>
                          <span style={{ fontSize: 16 }}>🖼️</span> Pick from Image Library
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Title */}
            <div style={{ marginBottom: 14 }}>
              <div style={{ fontSize: 10, fontWeight: 700, color: C.inkFaint, textTransform: "uppercase", letterSpacing: .5, marginBottom: 4 }}>Title</div>
              <input type="text" value={editForm.title ?? ""} onChange={e => setEditForm(f => ({ ...f, title: e.target.value }))}
                style={{ ...FI(), width: "100%", boxSizing: "border-box" }} />
            </div>

            {/* Price + Qty row */}
            <div style={{ display: "flex", gap: 12, marginBottom: 14 }}>
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: 10, fontWeight: 700, color: C.inkFaint, textTransform: "uppercase", letterSpacing: .5, marginBottom: 4 }}>Price (USD)</div>
                <input type="number" min="0" step="0.01" value={editForm.price ?? ""} onChange={e => setEditForm(f => ({ ...f, price: e.target.value }))}
                  style={{ ...FI(), width: "100%", boxSizing: "border-box" }} />
              </div>
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: 10, fontWeight: 700, color: C.inkFaint, textTransform: "uppercase", letterSpacing: .5, marginBottom: 4 }}>Quantity</div>
                <input type="number" min="0" step="1" value={editForm.quantity ?? ""} onChange={e => setEditForm(f => ({ ...f, quantity: e.target.value }))}
                  style={{ ...FI(), width: "100%", boxSizing: "border-box" }} />
              </div>
            </div>

            {/* Condition + Shipping row */}
            <div style={{ display: "flex", gap: 12, marginBottom: 14 }}>
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: 10, fontWeight: 700, color: C.inkFaint, textTransform: "uppercase", letterSpacing: .5, marginBottom: 4 }}>Condition</div>
                <select value={editForm.conditionId ?? "1000"} onChange={e => setEditForm(f => ({ ...f, conditionId: e.target.value }))}
                  style={{ ...FI(), width: "100%", boxSizing: "border-box" }}>
                  <option value="1000">New</option>
                  <option value="1500">New (other)</option>
                  <option value="2500">Seller refurbished</option>
                  <option value="3000">Used</option>
                  <option value="4000">Very Good</option>
                  <option value="5000">Good</option>
                  <option value="6000">Acceptable</option>
                  <option value="7000">For parts / not working</option>
                </select>
              </div>
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: 10, fontWeight: 700, color: C.inkFaint, textTransform: "uppercase", letterSpacing: .5, marginBottom: 4 }}>Shipping Cost (USD)</div>
                <input type="number" min="0" step="0.01" placeholder="0.00 = free" value={editForm.shippingCost ?? ""} onChange={e => setEditForm(f => ({ ...f, shippingCost: e.target.value }))}
                  style={{ ...FI(), width: "100%", boxSizing: "border-box" }} />
              </div>
            </div>

            {/* Description */}
            <div style={{ marginBottom: 16 }}>
              <div style={{ fontSize: 10, fontWeight: 700, color: C.inkFaint, textTransform: "uppercase", letterSpacing: .5, marginBottom: 4 }}>Description</div>
              <textarea rows={5} value={editForm.description ?? ""} onChange={e => setEditForm(f => ({ ...f, description: e.target.value }))}
                style={{ ...FI(), width: "100%", boxSizing: "border-box", resize: "vertical", fontFamily: "inherit", fontSize: 13, lineHeight: 1.5 }} />
            </div>

            {saveErr && <div style={{ color: C.red, fontSize: 12, marginBottom: 10 }}>⚠ {saveErr}</div>}
            <div style={{ display: "flex", gap: 10 }}>
              <button onClick={saveEdit} disabled={saving || loadingItem}
                style={{ flex: 1, background: EBAY_BLUE, border: "none", color: "#fff", borderRadius: 7, padding: "11px", fontSize: 13, fontWeight: 700, cursor: (saving || loadingItem) ? "not-allowed" : "pointer", opacity: (saving || loadingItem) ? .6 : 1 }}>
                {saving ? "Saving…" : "✓ Save Changes"}
              </button>
              <button onClick={() => setEditItem(null)}
                style={{ background: "none", border: `1px solid ${C.border}`, borderRadius: 7, padding: "11px 16px", fontSize: 13, cursor: "pointer", color: C.inkFaint }}>
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Image Library Picker */}
      {showLibPicker && (() => {
        const allLib = getLibImages();
        const q = libSearch.toLowerCase();
        const visible = allLib.filter(img => !q || (img.name + " " + img.category).toLowerCase().includes(q));
        const alreadyAdded = new Set(editForm.imageUrls || []);
        return (
          <div style={{ position: "fixed", inset: 0, zIndex: 700, background: "rgba(0,0,0,.6)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
            <div style={{ background: C.surface, borderRadius: 12, width: "min(680px,96vw)", maxHeight: "88vh", display: "flex", flexDirection: "column", boxShadow: "0 24px 64px rgba(0,0,0,.3)" }}>
              {/* header */}
              <div style={{ padding: "18px 20px 14px", borderBottom: `1px solid ${C.border}`, display: "flex", alignItems: "center", gap: 12 }}>
                <div style={{ flex: 1 }}>
                  <div style={{ fontFamily: "'Cormorant Garamond',Georgia,serif", fontSize: 18, fontWeight: 700 }}>Image Library</div>
                  <div style={{ fontSize: 11, color: C.inkFaint, marginTop: 2 }}>{allLib.length} images · click to add to listing</div>
                </div>
                <input value={libSearch} onChange={e => setLibSearch(e.target.value)} placeholder="Search…"
                  style={{ ...FI(), width: 160, fontSize: 12, padding: "6px 12px", borderRadius: 20 }} autoFocus />
                <button onClick={() => setShowLibPicker(false)} style={{ background: "none", border: "none", cursor: "pointer", fontSize: 20, color: C.inkFaint, padding: "0 4px" }}>×</button>
              </div>
              {/* grid */}
              <div style={{ overflowY: "auto", padding: 16, flex: 1 }}>
                {visible.length === 0 ? (
                  <div style={{ textAlign: "center", padding: "40px 0", color: C.inkFaint, fontSize: 13 }}>
                    {allLib.length === 0 ? "No images in library yet — upload some via the Image Library tab." : "No images match."}
                  </div>
                ) : (
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(110px,1fr))", gap: 10 }}>
                    {visible.map(img => {
                      const added = alreadyAdded.has(img.imageUrl);
                      const canAdd = !added && (editForm.imageUrls?.length || 0) < 12;
                      return (
                        <div key={img.id} onClick={() => {
                          if (!canAdd) return;
                          setEditForm(f => ({ ...f, imageUrls: [...(f.imageUrls || []), img.imageUrl] }));
                          setShowLibPicker(false);
                        }} style={{ cursor: canAdd ? "pointer" : "default", borderRadius: 8, overflow: "hidden", border: `2px solid ${added ? EBAY_BLUE : C.border}`, position: "relative", opacity: added ? .6 : 1, transition: "border-color .15s" }}
                          onMouseEnter={e => { if (canAdd) e.currentTarget.style.borderColor = EBAY_BLUE; }}
                          onMouseLeave={e => { if (!added) e.currentTarget.style.borderColor = C.border; }}>
                          <img src={img.imageUrl} alt={img.name} style={{ width: "100%", aspectRatio: "1", objectFit: "cover", display: "block" }} loading="lazy" />
                          {added && <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", background: "rgba(0,100,210,.25)", fontSize: 22 }}>✓</div>}
                          {img.name && <div style={{ padding: "4px 6px", fontSize: 10, color: C.inkMid, background: C.surface, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{img.name}</div>}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
              {/* footer */}
              <div style={{ padding: "12px 20px", borderTop: `1px solid ${C.border}`, display: "flex", justifyContent: "flex-end" }}>
                <button onClick={() => setShowLibPicker(false)} style={{ background: "none", border: `1px solid ${C.border}`, borderRadius: 7, padding: "8px 18px", fontSize: 13, cursor: "pointer", color: C.inkFaint }}>Close</button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}

function PlatformView({ platform, listings, orders, stock, onEdit, onPublish, onUnpublish, onMarkSold }) {
  const pkey         = platform.key;
  const liveListings = listings.filter(l => l.platforms?.[pkey]?.status === "active");
  const pOrders      = orders.filter(o => o.platform === pkey);
  const revenue      = pOrders.reduce((s, o) => s + (+o.sale_price || 0), 0);

  const [search,     setSearch]     = useState("");
  const [publishing, setPublishing] = useState({});
  const [toast,      setToast]      = useState("");

  const showToast = (m, ms = 3000) => { setToast(m); setTimeout(() => setToast(""), ms); };

  const visible = liveListings.filter(l =>
    !search || [l.title, l.material, l.shape, l.sku].join(" ").toLowerCase().includes(search.toLowerCase())
  );

  const handleUnpublish = async listing => {
    if (!confirm(`Remove "${listing.title}" from ${platform.label}?`)) return;
    setPublishing(p => ({ ...p, [listing.id]: "removing" }));
    try { await onUnpublish(listing, pkey); showToast("Removed"); }
    catch (e) { showToast("⚠ " + e.message); }
    finally { setPublishing(p => ({ ...p, [listing.id]: false })); }
  };

  return (
    <div>
      <Toast msg={toast} />

      {/* platform header card */}
      <div style={{ background: platform.color + "12", border: `1.5px solid ${platform.color}40`,
        borderRadius: 12, padding: "18px 22px", marginBottom: 22,
        display: "flex", alignItems: "center", gap: 18, flexWrap: "wrap" }}>
        <div style={{ fontSize: 40 }}>{platform.icon}</div>
        <div style={{ flex: 1, minWidth: 160 }}>
          <div style={{ fontSize: 20, fontWeight: 700, color: platform.color,
            fontFamily: "'Cormorant Garamond',Georgia,serif" }}>{platform.label}</div>
          <div style={{ fontSize: 12, color: C.inkMid, marginTop: 3 }}>
            {liveListings.length} active · {pOrders.length} sales · ₹{fmt(revenue)} revenue
          </div>
        </div>
        <div style={{ display: "flex", gap: 24, textAlign: "center" }}>
          {[
            { label: "Active",  val: liveListings.length,           color: platform.color },
            { label: "Sales",   val: pOrders.length,                color: C.green       },
            { label: "Revenue", val: `₹${revenue > 999 ? `${(revenue/1000).toFixed(1)}k` : revenue}`, color: C.green },
          ].map(s => (
            <div key={s.label}>
              <div style={{ fontFamily: "'Cormorant Garamond',Georgia,serif", fontSize: 22, fontWeight: 700, color: s.color, lineHeight: 1 }}>{s.val}</div>
              <div style={{ fontSize: 10, color: C.inkFaint, textTransform: "uppercase", letterSpacing: .5, marginTop: 1 }}>{s.label}</div>
            </div>
          ))}
        </div>
      </div>

      {/* search */}
      <input value={search} onChange={e => setSearch(e.target.value)}
        placeholder={`Search ${platform.label} listings…`}
        style={{ ...FI(), maxWidth: 320, fontSize: 12, padding: "7px 12px", borderRadius: 20, marginBottom: 16 }} />

      {visible.length === 0 ? (
        <div style={{ textAlign: "center", padding: "50px 0", color: C.inkFaint }}>
          <div style={{ fontSize: 32, marginBottom: 8 }}>{platform.icon}</div>
          <div style={{ fontSize: 14, fontWeight: 600 }}>No active listings on {platform.label}</div>
          <div style={{ fontSize: 12, marginTop: 4 }}>Publish listings from the All Listings tab.</div>
        </div>
      ) : (
        <div style={{ display: "grid", gridTemplateColumns: mob() ? "1fr" : "repeat(auto-fill,minmax(270px,1fr))", gap: 12 }}>
          {visible.map(listing => {
            const ps           = listing.platforms?.[pkey] || {};
            const linkedStk    = stock.find(s => s.id === listing.linked_stock_id);
            const salesForThis = pOrders.filter(o => o.listing_id === listing.id).length;

            return (
              <div key={listing.id} style={{ background: C.surface,
                border: `1.5px solid ${platform.color}35`, borderRadius: 10, overflow: "hidden" }}>
                {/* photo */}
                <div style={{ height: 150, overflow: "hidden", background: C.card, position: "relative" }}>
                  {listing.images?.[0]
                    ? <img src={listing.images[0]} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                    : <div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 36 }}>💎</div>}
                  {salesForThis > 0 && (
                    <div style={{ position: "absolute", top: 8, right: 8, background: "rgba(0,0,0,.7)",
                      color: "#fff", borderRadius: 6, fontSize: 11, fontWeight: 700, padding: "3px 8px" }}>
                      {salesForThis} sold
                    </div>
                  )}
                </div>

                {/* info */}
                <div style={{ padding: "12px 14px" }}>
                  <div style={{ fontSize: 13, fontWeight: 700, color: C.ink, marginBottom: 2 }}>{listing.title}</div>
                  <div style={{ fontSize: 11, color: C.inkMid, marginBottom: 8 }}>
                    {[listing.material, listing.shape].filter(Boolean).join(" · ")}
                    {listing.sku && <span style={{ marginLeft: 6, fontFamily: "monospace", fontSize: 10, color: C.inkFaint }}>SKU: {listing.sku}</span>}
                  </div>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
                    <span style={{ fontSize: 17, fontWeight: 700, color: platform.color }}>₹{fmt(listing[platform.priceField])}</span>
                    <span style={{ fontSize: 11, color: C.inkFaint }}>
                      {linkedStk ? `${linkedStk.qty} ${linkedStk.unit || "pcs"} in stock` : listing.type === "unique" ? "Unique" : `${listing.qty || 1} pcs`}
                    </span>
                  </div>

                  <div style={{ display: "flex", gap: 6 }}>
                    {(ps.url || ps.listing_id || ps.product_id) && (
                      <a href={ps.url || `https://www.etsy.com/listing/${ps.listing_id}`}
                        target="_blank" rel="noreferrer"
                        style={{ flex: 1, padding: "7px 0", textAlign: "center", background: platform.color + "20",
                          border: `1px solid ${platform.color}40`, borderRadius: 6,
                          fontSize: 11, color: platform.color, fontWeight: 600, textDecoration: "none" }}>
                        View ↗
                      </a>
                    )}
                    <button onClick={() => onMarkSold(listing)}
                      style={{ flex: 1, padding: "7px 0", background: C.greenBg, border: `1px solid ${C.green}40`,
                        borderRadius: 6, fontSize: 11, color: C.green, cursor: "pointer", fontWeight: 700 }}>
                      Mark Sold
                    </button>
                    <button onClick={() => onEdit(listing)}
                      style={{ padding: "7px 10px", background: C.surface, border: `1.5px solid ${C.border}`,
                        borderRadius: 6, fontSize: 11, color: C.ink, cursor: "pointer" }}>
                      Edit
                    </button>
                    <button onClick={() => handleUnpublish(listing)}
                      disabled={!!publishing[listing.id]}
                      style={{ padding: "7px 10px", background: C.redBg, border: `1px solid ${C.red}40`,
                        borderRadius: 6, fontSize: 11, color: C.red, cursor: "pointer" }}>
                      {publishing[listing.id] === "removing" ? <Spinner /> : "✕"}
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function ShopifyStoreView({ listings, onEditLocal, onPublish, onRefreshShopifyVideo, storeKey = "earth" }) {
  // storeKey: "earth" | "atyahara" — one component, either Shopify store.
  const STORE     = storeKey;
  const platKey   = STORE === "atyahara" ? "shopify_aty" : "shopify_earth";
  const CREDS_KEY = STORE === "atyahara" ? "ng-shopify-creds-atyahara" : "ng-shopify-creds-earth";
  const CACHE_KEY = `ng-shopify-${STORE}-products-cache-v1`;
  const storeName = STORE === "atyahara" ? "Atyahara" : "Earth Editions";
  const ccySym = STORE === "atyahara" ? "₹" : "$"; // Atyahara = INR, Earth Ed. = USD
  const platform = PLATFORMS.find(p => p.key === platKey);
  const [products, setProducts] = useState([]);
  const [collections, setCollections] = useState([]);
  const [creds, setCreds] = useState(null);
  const [storeInput, setStoreInput] = useState("");
  const [tokenInput, setTokenInput] = useState("");
  const [statusFilter, setStatusFilter] = useState("active");
  const [sortBy, setSortBy] = useState("created"); // created (recently added) | updated | title
  const [selectedIds, setSelectedIds] = useState(() => new Set());
  const [misplacedOnly, setMisplacedOnly] = useState(false);
  const [bulkTagInput, setBulkTagInput] = useState("");
  const [bulkBusy, setBulkBusy] = useState(false);
  const [tagFilter, setTagFilter] = useState("");
  const [typeFilter, setTypeFilter] = useState("");
  const [collectionFilter, setCollectionFilter] = useState("");
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [videoBusy, setVideoBusy] = useState({});
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const [editP, setEditP] = useState(null);
  const [dealModal, setDealModal] = useState(null); // { items:[{id,title,url}], days:7, customDate:"" }

  const showToast = m => { setToast(m); setTimeout(() => setToast(""), 3200); };
  const firstImage = p => p.image?.src || p.images?.[0]?.src || "";
  // Shopify CDN thumbnails: insert _WxH before the extension so cards download a ~400px
  // image (~30KB) instead of the full 1-2MB original — the grid's biggest speed win.
  const shopifyThumb = (url, size = 400) => {
    if (!url || !/cdn\.shopify\.com/.test(url)) return url;
    try {
      const [base, query] = url.split("?");
      const dot = base.lastIndexOf(".");
      if (dot < 0) return url;
      return `${base.slice(0, dot)}_${size}x${size}${base.slice(dot)}${query ? "?" + query : ""}`;
    } catch { return url; }
  };
  const firstVariant = p => p.variants?.[0] || {};
  const adminUrl = p => p.admin_graphql_api_id
    ? `https://${creds?.store || ""}/admin/products/${p.id}`
    : `https://${creds?.store || ""}/admin/products/${p.id}`;
  const storefrontUrl = p => {
    const base = String(creds?.publicUrl || (creds?.store ? `https://${creds.store}` : "")).replace(/\/$/, "");
    return p.handle && base ? `${base}/products/${p.handle}` : "";
  };
  const productTags = p => Array.isArray(p.tags) ? p.tags : String(p.tags || "").split(",").map(t => t.trim()).filter(Boolean);
  const readProductCache = () => {
    try {
      const cached = JSON.parse(localStorage.getItem(CACHE_KEY) || "null");
      if (cached && Array.isArray(cached.products)) return cached;
    } catch {}
    return null;
  };
  const saveProductCache = data => {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify({
        products: data.products || [],
        collections: data.collections || [],
        shop: data.shop || "",
        publicUrl: data.publicUrl || "",
        savedAt: Date.now(),
      }));
    } catch {}
  };

  const loadCreds = async () => {
    // Per-store creds. Atyahara falls back to the legacy single slot (which holds the
    // token captured by the in-app OAuth connect); Earth does NOT — that slot may now
    // hold another store's token, so Earth relies on its SHOPIFY_EARTH_* env instead.
    const saved = (await loadK(CREDS_KEY)) || (STORE === "atyahara" ? await loadK("ng-shopify-creds-v1") : null);
    if (saved?.store && saved?.token) {
      const normalized = { store: saved.store, token: saved.token };
      setCreds(normalized);
      setStoreInput(saved.store);
      return normalized;
    }
    setCreds({});
    return {};
  };

  /* The collection list rides along with list_products, but that call pulls the
     whole catalogue — when it is slow or fails, the dropdown silently keeps
     whatever the cache held and a collection added since then never appears.
     Titles are cheap on their own, so they are also fetched by themselves. */
  const fetchCollections = async (nextCreds = creds) => {
    try {
      const r = await fetch("/api/shopify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "collections",
          store_key: STORE,
          ...(nextCreds?.token ? { shopStore: nextCreds.store, shopToken: nextCreds.token } : {}),
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.success || !Array.isArray(d.collections)) return;
      setCollections(d.collections);
      const cached = readProductCache();
      if (cached) saveProductCache({ ...cached, collections: d.collections });
    } catch {}
  };

  const fetchProducts = async (nextCreds = creds, bg = false, nextCollection = collectionFilter) => {
    if (!bg) setLoading(true);
    setError("");
    try {
      const r = await fetch("/api/shopify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "list_products",
          status: "any",
          limit: 250,
          store_key: STORE,
          ...(nextCollection ? { collection_id: nextCollection } : {}),
          // Manual creds (if the user saved an override) win; otherwise the
          // server uses the SHOPIFY_EARTH_* env creds — same as Image Library.
          ...(nextCreds?.token ? { shopStore: nextCreds.store, shopToken: nextCreds.token } : {}),
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.success) throw new Error(d.error || "Could not fetch Shopify products");
      setProducts(d.products || []);
      setCollections(d.collections || []);
      if (d.shop) setCreds(c => ({ ...(c || {}), store: d.shop, publicUrl: d.publicUrl }));
      if (!nextCollection) saveProductCache(d);
    } catch (e) {
      setError(e.message || "Could not fetch Shopify products");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    const cached = readProductCache();
    if (cached) {
      setProducts(cached.products || []);
      setCollections(cached.collections || []);
      if (cached.shop) setCreds(c => ({ ...(c || {}), store: cached.shop, publicUrl: cached.publicUrl }));
      setLoading(false);
    }
    loadCreds().then(c => { fetchProducts(c, !!cached, ""); fetchCollections(c); });
  }, []);

  // One-click OAuth connect: ask the server for this store's authorize URL (it holds
  // the client id) and redirect. On return, the callback saves the token to this
  // store's own slot (ng-shopify-creds-<store>).
  const connectOAuth = async () => {
    const def = STORE === "atyahara" ? "7b7b96-29.myshopify.com" : "eartheditions.myshopify.com";
    const shop = String(storeInput.trim() || creds?.store || window.prompt(`${storeName}: enter the .myshopify.com domain to connect`, def) || "")
      .trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
    if (!shop) return;
    try {
      const r = await fetch("/api/shopify", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "oauth_url", store_key: STORE, shop }),
      });
      const d = await r.json().catch(() => ({}));
      if (d.url) window.location.href = d.url;
      else setError(d.error || "Could not start Shopify connect");
    } catch (e) { setError(e.message || "Could not start Shopify connect"); }
  };
  const saveCreds = async () => {
    const store = storeInput.trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
    const token = tokenInput.trim();
    if (!store || !token) { setError("Enter store domain and Admin API token"); return; }
    const next = { store, token };
    await saveK(CREDS_KEY, next);
    setCreds(next);
    setTokenInput("");
    fetchProducts(next);
  };

  const openEdit = p => {
    const v = firstVariant(p);
    setEditP({
      id: p.id,
      title: p.title || "",
      body_html: p.body_html || "",
      tags: Array.isArray(p.tags) ? p.tags.join(", ") : p.tags || "",
      status: p.status || "active",
      product_type: p.product_type || "",
      variant_id: v.id || "",
      sku: v.sku || "",
      price: v.price || "",
      inventory_quantity: v.inventory_quantity ?? "",
      image: firstImage(p),
    });
  };

  const saveEdit = async () => {
    if (!editP) return;
    setSaving(true);
    setError("");
    try {
      const r = await fetch("/api/shopify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_product",
          store_key: STORE,
          ...(creds?.token ? { shopStore: creds.store, shopToken: creds.token } : {}),
          product: editP,
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.success) throw new Error(d.error || "Shopify update failed");
      setProducts(prev => prev.map(p => String(p.id) === String(d.product.id) ? d.product : p));
      setEditP(null);
      showToast(`✓ ${platform?.label || "Store"} product updated`);
    } catch (e) {
      setError(e.message || "Shopify update failed");
    } finally {
      setSaving(false);
    }
  };

  const toggleSelect = id => setSelectedIds(s => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const clearSelection = () => setSelectedIds(new Set());
  const runBulkTag = async op => {
    const tag = bulkTagInput.trim();
    if (!tag) { showToast("Enter a tag first"); return; }
    const ids = [...selectedIds];
    if (!ids.length) { showToast("Select products first"); return; }
    setBulkBusy(true);
    try {
      const r = await fetch("/api/shopify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "bulk_tag",
          store_key: STORE,
          product_ids: ids,
          ...(op === "remove" ? { remove_tags: tag } : { add_tags: tag }),
          ...(creds?.token ? { shopStore: creds.store, shopToken: creds.token } : {}),
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.success) throw new Error(d.error || "Bulk tag failed");
      showToast(`${op === "remove" ? "Removed" : "Added"} “${tag}” ${op === "remove" ? "from" : "to"} ${d.updated}/${d.total} products`);
      clearSelection();
      fetchProducts(creds, true, collectionFilter); // background refresh so tags reflect
    } catch (e) {
      showToast(e.message || "Bulk tag failed");
    } finally {
      setBulkBusy(false);
    }
  };
  const runBulkDelete = async () => {
    const ids = [...selectedIds];
    if (!ids.length) { showToast("Select products first"); return; }
    if (!window.confirm(`Permanently delete ${ids.length} product${ids.length === 1 ? "" : "s"} from the ${storeName} Shopify store?\n\nThis removes them from the live store and cannot be undone.`)) return;
    setBulkBusy(true);
    try {
      const r = await fetch("/api/shopify", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "bulk_delete", store_key: STORE, product_ids: ids,
          ...(creds?.token ? { shopStore: creds.store, shopToken: creds.token } : {}),
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.success) throw new Error(d.error || "Bulk delete failed");
      showToast(`Deleted ${d.deleted}/${d.total} from ${storeName}`);
      clearSelection();
      fetchProducts(creds, true, collectionFilter);
    } catch (e) {
      showToast(e.message || "Bulk delete failed");
    } finally {
      setBulkBusy(false);
    }
  };
  const openDealModal = () => {
    const ids = [...selectedIds];
    if (!ids.length) { showToast("Select products first"); return; }
    const byId = new Map(products.map(p => [String(p.id), p]));
    const items = ids.map(id => {
      const p = byId.get(String(id));
      return { id: String(id), title: p?.title || `Product ${id}`, url: p ? storefrontUrl(p) : "", handle: p?.handle || "" };
    });
    setDealModal({ items, days: 7, customDate: "" });
  };
  const confirmAddToDeals = async () => {
    if (!dealModal) return;
    const { items, days, customDate } = dealModal;
    const expiry = customDate
      ? new Date(customDate + "T23:59:59").toISOString()
      : new Date(Date.now() + (+days || 7) * 86400000).toISOString();
    setBulkBusy(true);
    try {
      const ids = items.map(i => i.id);
      const r = await fetch("/api/shopify", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "add_to_deals", store_key: STORE, product_ids: ids,
          ...(creds?.token ? { shopStore: creds.store, shopToken: creds.token } : {}),
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.success) throw new Error(d.error || "Add to Deals failed");
      // Record/refresh the timers in the per-store deals registry.
      const key = dealsKeyFor(STORE);
      const existing = (await loadKFresh(key).catch(() => [])) || [];
      const base = Array.isArray(existing) ? existing : [];
      const now = new Date().toISOString();
      const kept = base.filter(e => !ids.includes(String(e.productId)));
      const rows = items.map(i => ({
        id: `deal-${STORE}-${i.id}`, store: STORE, productId: i.id,
        title: i.title, url: i.url, handle: i.handle,
        addedAt: now, expiryDate: expiry, status: "active",
      }));
      await saveK(key, [...rows, ...kept]);
      showToast(`⭐ ${d.done}/${d.total} added to Deals`);
      setDealModal(null);
      clearSelection();
      fetchProducts(creds, true, collectionFilter);
    } catch (e) {
      showToast(e.message || "Add to Deals failed");
    } finally {
      setBulkBusy(false);
    }
  };
  const linkLocal = p => {
    const v = firstVariant(p);
    const norm = s => String(s || "").trim().toLowerCase();
    const match = listings.find(l =>
      (v.sku && norm(l.sku) === norm(v.sku)) ||
      (l.platforms?.[platKey]?.product_id && String(l.platforms[platKey].product_id) === String(p.id)) ||
      norm(l.title) === norm(p.title)
    );
    if (match) onEditLocal(match);
    else showToast("No matching local Listing Manager row found");
  };

  const checkLocalVideo = async localMatch => {
    if (!localMatch || !onRefreshShopifyVideo) return;
    const key = String(localMatch.id);
    setVideoBusy(s => ({ ...s, [key]: "checking" }));
    try {
      const result = await onRefreshShopifyVideo(localMatch, platKey);
      const status = String(result?.videoStatus || "").toUpperCase();
      showToast(status === "READY" && result?.videoUrl ? "✓ Video live on Shopify" : `Video ${status ? status.toLowerCase() : "checked"}`);
    } catch (e) { showToast(`⚠ ${e.message}`); }
    finally { setVideoBusy(s => ({ ...s, [key]: false })); }
  };

  const retryLocalVideo = async localMatch => {
    if (!localMatch || !onPublish) return;
    const key = String(localMatch.id);
    setVideoBusy(s => ({ ...s, [key]: "uploading" }));
    try {
      await onPublish(localMatch, platKey);
      showToast("✓ Video upload retried");
      await fetchProducts(creds, true, collectionFilter);
    } catch (e) { showToast(`⚠ ${e.message}`); }
    finally { setVideoBusy(s => ({ ...s, [key]: false })); }
  };

  const tagOptions = [...new Set(products.flatMap(productTags))].filter(Boolean).sort((a,b)=>a.localeCompare(b));
  const typeOptions = [...new Set(products.map(p => p.product_type).filter(Boolean))].sort((a,b)=>a.localeCompare(b));
  const selectedCollection = collections.find(c => String(c.id) === String(collectionFilter));
  const collectionMatchesProduct = p => {
    if (!collectionFilter) return true;
    if ((p.collection_ids || []).map(String).includes(String(collectionFilter))) return true;
    const raw = [selectedCollection?.handle, selectedCollection?.title].filter(Boolean).join(" ");
    const terms = raw.toLowerCase().replace(/[^a-z0-9\s-]/g, " ").split(/[\s-]+/).filter(x => x.length > 2);
    const expanded = [...new Set(terms.flatMap(t => [t, t.endsWith("s") ? t.slice(0, -1) : `${t}s`]))];
    const haystack = [p.title, p.handle, p.product_type, productTags(p).join(" ")].join(" ").toLowerCase();
    return expanded.some(t => haystack.includes(t));
  };
  // Misrouted-product detector: while the shared-credential bug was live, Earth Ed.
  // publishes were created in the Atyahara store but recorded under each listing's
  // shopify_earth link. So an Atyahara-store product whose id matches a listing's
  // shopify_earth product_id was almost certainly published here by mistake.
  const earthLinkedIds = STORE === "atyahara"
    ? new Set((listings || []).map(l => String(l.platforms?.shopify_earth?.product_id || "")).filter(Boolean))
    : new Set();
  const isMisplaced = p => STORE === "atyahara" && earthLinkedIds.has(String(p.id));
  const misplacedCount = STORE === "atyahara" ? products.filter(isMisplaced).length : 0;
  const visible = products
    .filter(p => !misplacedOnly || isMisplaced(p))
    .filter(p => statusFilter === "all" || p.status === statusFilter)
    .filter(p => !tagFilter || productTags(p).includes(tagFilter))
    .filter(p => !typeFilter || p.product_type === typeFilter)
    .filter(collectionMatchesProduct)
    .filter(p => {
      // Word-based (AND) match, like Shopify's own search: every typed word must appear
      // somewhere — so "mini heart" also matches "Mini Thulite Heart", not just the
      // literal "mini heart" substring.
      const terms = search.toLowerCase().split(/\s+/).filter(Boolean);
      if (!terms.length) return true;
      const hay = [p.title, p.handle, productTags(p).join(" "), p.product_type, firstVariant(p).sku].join(" ").toLowerCase();
      return terms.every(t => hay.includes(t));
    })
    .sort((a, b) =>
      sortBy === "title"   ? String(a.title || "").localeCompare(String(b.title || ""))
    : sortBy === "updated" ? new Date(b.updated_at || b.created_at) - new Date(a.updated_at || a.created_at)
    :                        new Date(b.created_at || b.updated_at) - new Date(a.created_at || a.updated_at)); // "created" = recently added

  const localDrafts = (listings || [])
    .filter(l => l.platforms?.[platKey]?.status === "draft" && !l.platforms?.[platKey]?.product_id)
    .filter(l => {
      const terms = search.toLowerCase().split(/\s+/).filter(Boolean);
      if (!terms.length) return true;
      const hay = [l.title, l.material, l.shape, l.sku, l.listing_order_id, l.description, l.video ? "video" : ""].join(" ").toLowerCase();
      return terms.every(t => hay.includes(t));
    })
    .sort((a, b) => new Date(b.updated_at || b.created_at || 0) - new Date(a.updated_at || a.created_at || 0));

  const publishLocalDraft = async listing => {
    const key = String(listing.id);
    setVideoBusy(s => ({ ...s, [key]: "publishing" }));
    try {
      await onPublish(listing, platKey);
      showToast(`✓ Published to ${storeName}`);
      await fetchProducts(creds, true, collectionFilter);
    } catch (e) {
      showToast(`⚠ ${e.message}`);
    } finally {
      setVideoBusy(s => ({ ...s, [key]: false }));
    }
  };

  const counts = {
    all: products.length,
    active: products.filter(p => p.status === "active").length,
    draft: products.filter(p => p.status === "draft").length,
    archived: products.filter(p => p.status === "archived").length,
  };

  return (
    <div>
      <Toast msg={toast} />
      <div style={{ background: platform.color + "12", border: `1.5px solid ${platform.color}35`, borderRadius: 12, padding: "16px 18px", marginBottom: 14, display: "flex", gap: 14, alignItems: "center", flexWrap: "wrap" }}>
        <div style={{ fontSize: 34 }}>{platform.icon}</div>
        <div style={{ flex: 1, minWidth: 220 }}>
          <div style={{ fontFamily: "'Cormorant Garamond',Georgia,serif", fontSize: 21, fontWeight: 750, color: platform.color }}>{storeName} Shopify</div>
          <div style={{ fontSize: 12, color: C.inkMid, marginTop: 3 }}>
            {loading ? "Loading Shopify..." : `${products.length} Shopify products · ${counts.active} active · ${counts.draft} Shopify drafts · ${localDrafts.length} ERP drafts`}
            {creds?.store ? ` · ${creds.store}` : ""}
          </div>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <button onClick={connectOAuth}
            title={`Reconnect ${storeName} to Shopify (fixes "credentials not set")`}
            style={{ background: platform.color, border: "none", color: "#fff", borderRadius: 8, padding: "8px 12px", fontSize: 12, fontWeight: 800, cursor: "pointer" }}>
            🔗 Connect
          </button>
          <button onClick={() => fetchProducts(creds, false, collectionFilter)}
            style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 8, padding: "8px 12px", fontSize: 12, fontWeight: 800, cursor: "pointer", color: C.ink }}>
            Refresh
          </button>
        </div>
      </div>

      {(!creds?.token || (!!error && /credential|token|store|domain|unauthor|401|403|not set/i.test(String(error)))) && (
        <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12, padding: 14, marginBottom: 14 }}>
          <div style={{ fontSize: 10, fontWeight: 800, textTransform: "uppercase", letterSpacing: .7, color: platform.color, marginBottom: 10 }}>Connect {storeName} <span style={{ fontWeight: 400, textTransform: "none", letterSpacing: 0, color: C.inkFaint }}>· override (defaults to server credentials)</span></div>
          <div style={{ display: "grid", gridTemplateColumns: mob() ? "1fr" : "1fr 1fr auto", gap: 10, alignItems: "end" }}>
            <div>
              <Label>Store Domain</Label>
              <input value={storeInput} onChange={e => setStoreInput(e.target.value)} placeholder={STORE === "atyahara" ? "7b7b96-29.myshopify.com" : "eartheditions.myshopify.com"} style={FI()} />
            </div>
            <div>
              <Label>Admin API Token</Label>
              <input value={tokenInput} onChange={e => setTokenInput(e.target.value)} placeholder="shpat_..." type="password" style={FI()} />
            </div>
            <button onClick={saveCreds} style={{ background: platform.color, border: "none", color: "#fff", borderRadius: 8, padding: "10px 16px", fontSize: 13, fontWeight: 800, cursor: "pointer" }}>Save</button>
          </div>
        </div>
      )}

      {error && !products.length && (
        <div style={{ background: C.redBg, border: `1px solid ${C.red}35`, color: C.red, borderRadius: 9, padding: "9px 12px", fontSize: 12, marginBottom: 12 }}>{String(error)}</div>
      )}

      <div style={{ display: "grid", gridTemplateColumns: mob() ? "1fr" : "190px 1fr", gap: 12, alignItems: "start" }}>
        <aside style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12, padding: 10, position: mob() ? "static" : "sticky", top: 10 }}>
          <div style={{ fontSize: 10, fontWeight: 850, textTransform: "uppercase", letterSpacing: .8, color: platform.color, marginBottom: 10 }}>Filters</div>
          <div style={{ display: "grid", gap: 10 }}>
            <div>
              <Label>Status</Label>
              <select value={statusFilter} onChange={e => setStatusFilter(e.target.value)} style={FI()}>
                <option value="all">All ({counts.all})</option>
                <option value="active">Active ({counts.active})</option>
                <option value="draft">Draft ({counts.draft})</option>
                <option value="archived">Archived ({counts.archived})</option>
              </select>
            </div>
            <div>
              <Label>Sort</Label>
              <select value={sortBy} onChange={e => setSortBy(e.target.value)} style={FI()}>
                <option value="created">Recently added</option>
                <option value="updated">Recently updated</option>
                <option value="title">Title (A–Z)</option>
              </select>
            </div>
            <div>
              <Label>Collection</Label>
              <select value={collectionFilter} onChange={e => { const val = e.target.value; setCollectionFilter(val); setTagFilter(""); setTypeFilter(""); fetchProducts(creds, false, val); }} style={FI()}>
                <option value="">All collections</option>
                {collections.map(c => <option key={c.id} value={c.id}>{c.title}</option>)}
              </select>
            </div>
            <div>
              <Label>Tags</Label>
              <select value={tagFilter} onChange={e => setTagFilter(e.target.value)} style={FI()}>
                <option value="">All tags</option>
                {tagOptions.map(t => <option key={t} value={t}>{t}</option>)}
              </select>
            </div>
            <div>
              <Label>Product Type</Label>
              <select value={typeFilter} onChange={e => setTypeFilter(e.target.value)} style={FI()}>
                <option value="">All types</option>
                {typeOptions.map(t => <option key={t} value={t}>{t}</option>)}
              </select>
            </div>
            {(statusFilter !== "active" || tagFilter || typeFilter || collectionFilter || search) && (
              <button onClick={() => { setStatusFilter("active"); setTagFilter(""); setTypeFilter(""); setCollectionFilter(""); setSearch(""); fetchProducts(creds, false, ""); }}
                style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 8, padding: "8px 10px", fontSize: 12, fontWeight: 800, color: C.inkMid, cursor: "pointer" }}>
                Clear filters
              </button>
            )}
          </div>
        </aside>

        <div>
          <div style={{ display: "flex", gap: 10, alignItems: "center", marginBottom: 14 }}>
            <div style={{ fontSize: 12, color: C.inkFaint, fontWeight: 700 }}>{visible.length} shown</div>
            <input value={search} onChange={e => setSearch(e.target.value)}
              placeholder="Search Shopify title, SKU, tags..."
              style={{ ...FI(), width: mob() ? "100%" : 360, marginLeft: "auto", borderRadius: 10 }} />
          </div>

      {localDrafts.length > 0 && (
        <div style={{ background: platform.color + "10", border: `1.5px solid ${platform.color}35`, borderRadius: 12, padding: 12, marginBottom: 12 }}>
          <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 10, marginBottom: 10 }}>
            <div>
              <div style={{ fontSize: 13, fontWeight: 850, color: platform.color }}>ERP drafts waiting for {storeName}</div>
              <div style={{ fontSize: 11, color: C.inkFaint, marginTop: 2 }}>Telegram flat videos and saved drafts appear here before they exist on Shopify.</div>
            </div>
            <span style={{ fontSize: 11, color: C.inkFaint, fontWeight: 800 }}>{localDrafts.length} draft{localDrafts.length === 1 ? "" : "s"}</span>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: mob() ? "1fr" : "repeat(3,minmax(0,1fr))", gap: 10 }}>
            {localDrafts.map(l => {
              const price = l[platform.priceField];
              const hasPrice = +price > 0;
              const busy = videoBusy[String(l.id)];
              const media = l.images?.[0] || l.video || "";
              return (
                <div key={l.id} style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 10, overflow: "hidden" }}>
                  <div style={{ height: 128, background: C.card, position: "relative", overflow: "hidden" }}>
                    {l.images?.[0]
                      ? <img src={l.images[0]} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                      : l.video
                        ? <video src={l.video} muted playsInline preload="metadata" style={{ width: "100%", height: "100%", objectFit: "cover", display: "block", background: "#000" }} />
                        : <div style={{ height: "100%", display: "grid", placeItems: "center", fontSize: 32 }}>🌍</div>}
                    <span style={{ position: "absolute", top: 8, left: 8, borderRadius: 20, padding: "3px 8px", fontSize: 10, fontWeight: 850, textTransform: "uppercase", background: C.amberBg, color: C.amber, border: `1px solid ${C.amber}55` }}>ERP draft</span>
                    {l.video && <span style={{ position: "absolute", bottom: 8, left: 8, borderRadius: 20, padding: "3px 8px", fontSize: 10, fontWeight: 850, background: "rgba(0,0,0,.68)", color: "#fff" }}>Video</span>}
                  </div>
                  <div style={{ padding: 10 }}>
                    <div style={{ fontSize: 12, fontWeight: 850, color: C.ink, lineHeight: 1.25, minHeight: 32 }}>{l.title || "Untitled draft"}</div>
                    <div style={{ fontSize: 11, color: C.inkFaint, marginTop: 4, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {[l.material, l.shape, l.boxNumber && `Box ${l.boxNumber}`].filter(Boolean).join(" · ") || l.listing_order_id}
                    </div>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, marginTop: 8 }}>
                      <div style={{ fontSize: 14, fontWeight: 850, color: hasPrice ? platform.color : C.amber }}>{hasPrice ? `${ccySym}${fmt(price)}` : "Price pending"}</div>
                      <button onClick={() => onEditLocal(l)} style={{ background: C.surface, color: C.ink, border: `1px solid ${C.border}`, borderRadius: 7, padding: "6px 9px", fontSize: 11, fontWeight: 800, cursor: "pointer" }}>Edit</button>
                    </div>
                    <button onClick={() => publishLocalDraft(l)} disabled={!hasPrice || !!busy}
                      style={{ width: "100%", marginTop: 8, background: hasPrice ? platform.color : C.card, color: hasPrice ? "#fff" : C.inkFaint, border: `1px solid ${hasPrice ? platform.color : C.border}`, borderRadius: 7, padding: "7px 0", fontSize: 11, fontWeight: 850, cursor: hasPrice && !busy ? "pointer" : "not-allowed", opacity: busy ? .65 : 1 }}>
                      {busy === "publishing" ? "Publishing..." : hasPrice ? `Publish to ${storeName}` : "Set price first"}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {misplacedCount > 0 && (
        <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", background: C.redBg, border: `1.5px solid ${C.red}55`, borderRadius: 10, padding: "10px 13px", marginBottom: 10 }}>
          <span style={{ fontSize: 13, fontWeight: 850, color: C.red }}>⚠ {misplacedCount} product{misplacedCount === 1 ? "" : "s"} here look misrouted from Earth Ed.</span>
          <span style={{ fontSize: 11.5, color: C.inkMid }}>These are linked to Earth Ed. listings in the ERP but sit in the Atyahara store (the old publish bug). Review and delete them from Atyahara.</span>
          <button onClick={() => setMisplacedOnly(v => !v)} style={{ marginLeft: "auto", background: misplacedOnly ? C.red : C.surface, color: misplacedOnly ? "#fff" : C.red, border: `1px solid ${C.red}55`, borderRadius: 8, padding: "7px 12px", fontSize: 12, fontWeight: 800, cursor: "pointer", whiteSpace: "nowrap" }}>{misplacedOnly ? "Show all" : "Show only these"}</button>
        </div>
      )}
      {selectedIds.size > 0 && (
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", background: platform.color + "14", border: `1.5px solid ${platform.color}45`, borderRadius: 10, padding: "10px 12px", marginBottom: 10, position: "sticky", top: 6, zIndex: 5 }}>
          <span style={{ fontSize: 12, fontWeight: 850, color: platform.color }}>{selectedIds.size} selected</span>
          <input value={bulkTagInput} onChange={e => setBulkTagInput(e.target.value)} placeholder="tag e.g. mini-hearts" style={{ ...FI(), width: 200 }} />
          <button disabled={bulkBusy} onClick={() => runBulkTag("add")} style={{ background: platform.color, color: "#fff", border: "none", borderRadius: 8, padding: "8px 14px", fontSize: 12, fontWeight: 850, cursor: bulkBusy ? "wait" : "pointer", opacity: bulkBusy ? .6 : 1 }}>{bulkBusy ? "Working…" : "Add tag"}</button>
          <button disabled={bulkBusy} onClick={() => runBulkTag("remove")} style={{ background: C.surface, color: C.ink, border: `1px solid ${C.border}`, borderRadius: 8, padding: "8px 14px", fontSize: 12, fontWeight: 800, cursor: bulkBusy ? "wait" : "pointer", opacity: bulkBusy ? .6 : 1 }}>Remove tag</button>
          <button disabled={bulkBusy} onClick={openDealModal} title="Add the selected products to the Deals collection with a remind-me-to-delete timer" style={{ background: "#C89020", color: "#fff", border: "none", borderRadius: 8, padding: "8px 14px", fontSize: 12, fontWeight: 850, cursor: bulkBusy ? "wait" : "pointer", opacity: bulkBusy ? .6 : 1 }}>⭐ Add to Deals…</button>
          <button disabled={bulkBusy} onClick={runBulkDelete} title="Permanently delete the selected products from the Shopify store" style={{ background: C.redBg, color: C.red, border: `1px solid ${C.red}55`, borderRadius: 8, padding: "8px 14px", fontSize: 12, fontWeight: 850, cursor: bulkBusy ? "wait" : "pointer", opacity: bulkBusy ? .6 : 1 }}>🗑 Delete</button>
          <button onClick={() => setSelectedIds(new Set(visible.map(x => String(x.id))))} style={{ background: "transparent", color: C.inkMid, border: "none", fontSize: 11, fontWeight: 800, cursor: "pointer" }}>Select all {visible.length}</button>
          <button onClick={clearSelection} style={{ background: "transparent", color: C.inkMid, border: "none", fontSize: 11, fontWeight: 800, cursor: "pointer" }}>Clear</button>
        </div>
      )}
      {dealModal && (
        <div onClick={() => !bulkBusy && setDealModal(null)} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,.45)", display: "grid", placeItems: "center", zIndex: 60, padding: 16 }}>
          <div onClick={e => e.stopPropagation()} style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 14, padding: 20, width: "min(440px, 96vw)", boxShadow: "0 12px 40px rgba(0,0,0,.25)" }}>
            <div style={{ fontSize: 16, fontWeight: 850, color: C.ink, marginBottom: 4 }}>⭐ Add to Deals</div>
            <div style={{ fontSize: 12, color: C.inkMid, marginBottom: 14 }}>{dealModal.items.length} product{dealModal.items.length === 1 ? "" : "s"} → {storeName} Deals. Remind me to take {dealModal.items.length === 1 ? "it" : "them"} down after:</div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 12 }}>
              {[["3 days", 3], ["1 week", 7], ["2 weeks", 14], ["1 month", 30]].map(([label, n]) => (
                <button key={n} onClick={() => setDealModal(m => ({ ...m, days: n, customDate: "" }))} style={{ background: !dealModal.customDate && dealModal.days === n ? "#C89020" : C.card, color: !dealModal.customDate && dealModal.days === n ? "#fff" : C.ink, border: `1px solid ${!dealModal.customDate && dealModal.days === n ? "#C89020" : C.border}`, borderRadius: 8, padding: "7px 12px", fontSize: 12, fontWeight: 800, cursor: "pointer" }}>{label}</button>
              ))}
            </div>
            <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: C.inkMid, marginBottom: 18 }}>
              Or exact date:
              <input type="date" value={dealModal.customDate} min={new Date(Date.now() + 86400000).toISOString().slice(0, 10)} onChange={e => setDealModal(m => ({ ...m, customDate: e.target.value }))} style={{ ...FI(), width: 170 }} />
            </label>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button disabled={bulkBusy} onClick={() => setDealModal(null)} style={{ background: "transparent", color: C.inkMid, border: `1px solid ${C.border}`, borderRadius: 8, padding: "8px 16px", fontSize: 12, fontWeight: 800, cursor: "pointer" }}>Cancel</button>
              <button disabled={bulkBusy} onClick={confirmAddToDeals} style={{ background: "#C89020", color: "#fff", border: "none", borderRadius: 8, padding: "8px 18px", fontSize: 12, fontWeight: 850, cursor: bulkBusy ? "wait" : "pointer", opacity: bulkBusy ? .6 : 1 }}>{bulkBusy ? "Adding…" : "Add to Deals"}</button>
            </div>
          </div>
        </div>
      )}
      {loading ? (
        <div style={{ padding: "50px 0", textAlign: "center", color: C.inkFaint }}><Spinner /> Loading {storeName}...</div>
      ) : visible.length === 0 ? (
        <div style={{ padding: "55px 0", textAlign: "center", color: C.inkFaint }}>
          <div style={{ fontSize: 34, marginBottom: 8 }}>🌍</div>
          <div style={{ fontWeight: 750, color: C.inkMid }}>No Shopify products found</div>
          <div style={{ fontSize: 12, marginTop: 4 }}>Check the {storeName} credentials or change the status filter.</div>
        </div>
      ) : (
        <div style={{ display: "grid", gridTemplateColumns: mob() ? "1fr" : "repeat(4,minmax(0,1fr))", gap: 10 }}>
          {visible.map(p => {
            const v = firstVariant(p);
            const img = firstImage(p);
            const localMatch = listings.find(l => String(l.platforms?.[platKey]?.product_id || "") === String(p.id) || (v.sku && l.sku === v.sku));
            const localVideoState = localMatch?.platforms?.[platKey] || {};
            const localVideoBusy = videoBusy[String(localMatch?.id || "")];
            return (
              <div key={p.id} style={{ background: C.surface, border: `1.5px solid ${platform.color}25`, borderRadius: 11, overflow: "hidden", contentVisibility: "auto", containIntrinsicSize: "260px" }}>
                <div style={{ height: 138, background: C.card, position: "relative", overflow: "hidden" }}>
                  {img ? <img src={shopifyThumb(img)} alt="" loading="lazy" decoding="async" style={{ width: "100%", height: "100%", objectFit: "cover" }} /> :
                    <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 34 }}>🌍</div>}
                  <span style={{ position: "absolute", top: 8, left: 8, borderRadius: 20, padding: "3px 8px", fontSize: 10, fontWeight: 850, textTransform: "uppercase", background: p.status === "active" ? C.greenBg : C.card, color: p.status === "active" ? C.green : C.inkMid, border: `1px solid ${C.border}` }}>{p.status}</span>
                  {isMisplaced(p) && <span title="Linked to an Earth Ed. listing — likely misrouted here" style={{ position: "absolute", bottom: 8, left: 8, borderRadius: 20, padding: "3px 8px", fontSize: 10, fontWeight: 850, background: C.red, color: "#fff" }}>⚠ from Earth Ed.</span>}
                  <label onClick={e => e.stopPropagation()} title="Select for bulk tagging" style={{ position: "absolute", top: 6, right: 6, display: "grid", placeItems: "center", width: 26, height: 26, borderRadius: 7, background: selectedIds.has(String(p.id)) ? platform.color : "rgba(255,255,255,.9)", border: `1.5px solid ${selectedIds.has(String(p.id)) ? platform.color : C.border}`, cursor: "pointer", boxShadow: "0 1px 4px rgba(0,0,0,.15)" }}>
                    <input type="checkbox" checked={selectedIds.has(String(p.id))} onChange={() => toggleSelect(String(p.id))} style={{ width: 15, height: 15, cursor: "pointer", accentColor: platform.color }} />
                  </label>
                </div>
                <div style={{ padding: 10 }}>
                  <div style={{ fontSize: 12, fontWeight: 800, color: C.ink, lineHeight: 1.25, minHeight: 32 }}>{p.title}</div>
                  {localMatch?.video && (
                    <div style={{ marginTop: 6 }}>
                      <ShopifyVideoBadge
                        platformState={{ ...localVideoState, product_id: p.id, hasLocalVideo: true }}
                        onRefresh={localVideoBusy ? undefined : () => checkLocalVideo(localMatch)}
                        onRetry={localVideoBusy ? undefined : () => retryLocalVideo(localMatch)}
                      />
                      {localVideoBusy && <span style={{ fontSize: 10, color: C.inkFaint, marginLeft: 4 }}>{localVideoBusy === "uploading" ? "Uploading…" : "Checking…"}</span>}
                    </div>
                  )}
                  <div style={{ fontSize: 11, color: C.inkFaint, marginTop: 5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {[p.product_type, v.sku && `SKU ${v.sku}`].filter(Boolean).join(" · ") || p.handle}
                  </div>
                  {productTags(p).length > 0 && (
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 4, marginTop: 6, maxHeight: 44, overflow: "hidden" }} title={productTags(p).join(", ")}>
                      {productTags(p).slice(0, 6).map((t, i) => (
                        <span key={i} onClick={() => setTagFilter(t)} style={{ fontSize: 9.5, fontWeight: 700, color: platform.color, background: platform.color + "14", border: `1px solid ${platform.color}30`, borderRadius: 5, padding: "1px 6px", whiteSpace: "nowrap", cursor: "pointer" }}>{t}</span>
                      ))}
                      {productTags(p).length > 6 && <span style={{ fontSize: 9.5, color: C.inkFaint, fontWeight: 700 }}>+{productTags(p).length - 6}</span>}
                    </div>
                  )}
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 8 }}>
                    <div style={{ fontSize: 15, fontWeight: 850, color: platform.color }}>{v.price ? `${ccySym}${fmt(v.price)}` : "No price"}</div>
                    <div style={{ fontSize: 11, color: C.inkFaint }}>{v.inventory_quantity ?? 0} in stock</div>
                  </div>
                  <div style={{ display: "flex", gap: 5, marginTop: 9 }}>
                    <button onClick={() => openEdit(p)} style={{ flex: 1, background: platform.color, color: "#fff", border: "none", borderRadius: 7, padding: "7px 0", fontSize: 11, fontWeight: 800, cursor: "pointer" }}>Edit</button>
                    <a href={storefrontUrl(p) || adminUrl(p)} target="_blank" rel="noreferrer"
                      style={{ flex: 1, textAlign: "center", textDecoration: "none", background: C.card, border: `1px solid ${C.border}`, borderRadius: 7, padding: "7px 0", fontSize: 11, fontWeight: 800, color: C.ink }}>View</a>
                    <button onClick={() => linkLocal(p)} title={localMatch ? "Linked to a local ERP listing" : "Link this Shopify product to a local ERP listing"} style={{ background: localMatch ? C.greenBg : C.surface, color: localMatch ? C.green : C.inkMid, border: `1px solid ${localMatch ? C.green + "45" : C.border}`, borderRadius: 7, padding: "7px 8px", fontSize: 11, fontWeight: 800, cursor: "pointer" }}>
                      {localMatch ? "ERP linked" : "Link ERP"}
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
        </div>
      </div>

      {editP && (
        <div onClick={e => { if (e.target === e.currentTarget) setEditP(null); }}
          style={{ position: "fixed", inset: 0, background: "rgba(26,19,8,.58)", zIndex: 1300, display: "flex", alignItems: "center", justifyContent: "center", padding: 18 }}>
          <div style={{ width: "min(760px,100%)", maxHeight: "88vh", overflow: "auto", background: C.surface, borderRadius: 14, boxShadow: "0 24px 80px rgba(0,0,0,.32)" }}>
            <div style={{ padding: "15px 18px", borderBottom: `1px solid ${C.border}`, display: "flex", alignItems: "center", justifyContent: "space-between" }}>
              <div>
                <div style={{ fontSize: 10, textTransform: "uppercase", letterSpacing: .8, color: platform.color, fontWeight: 850 }}>{storeName}</div>
                <div style={{ fontSize: 18, fontWeight: 800, color: C.ink }}>Edit Shopify Product</div>
              </div>
              <button onClick={() => setEditP(null)} style={{ background: "none", border: "none", fontSize: 24, color: C.inkFaint, cursor: "pointer" }}>×</button>
            </div>
            <div style={{ padding: 18, display: "grid", gridTemplateColumns: mob() ? "1fr" : "160px 1fr", gap: 16 }}>
              <div>
                <div style={{ width: "100%", aspectRatio: "1", background: C.card, border: `1px solid ${C.border}`, borderRadius: 10, overflow: "hidden" }}>
                  {editP.image ? <img src={editP.image} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} /> : null}
                </div>
              </div>
              <div style={{ display: "grid", gap: 11 }}>
                <div>
                  <Label>Title</Label>
                  <input value={editP.title} onChange={e => setEditP(p => ({ ...p, title: e.target.value }))} style={FI()} />
                </div>
                <Grid cols={3}>
                  <div>
                    <Label>Status</Label>
                    <select value={editP.status} onChange={e => setEditP(p => ({ ...p, status: e.target.value }))} style={FI()}>
                      <option value="active">Active</option>
                      <option value="draft">Draft</option>
                      <option value="archived">Archived</option>
                    </select>
                  </div>
                  <div>
                    <Label>Price</Label>
                    <input value={editP.price} onChange={e => setEditP(p => ({ ...p, price: e.target.value }))} type="number" style={FI()} />
                  </div>
                  <div>
                    <Label>Inventory</Label>
                    <input value={editP.inventory_quantity} onChange={e => setEditP(p => ({ ...p, inventory_quantity: e.target.value }))} type="number" style={FI()} />
                  </div>
                </Grid>
                <Grid cols={2}>
                  <div>
                    <Label>SKU</Label>
                    <input value={editP.sku} onChange={e => setEditP(p => ({ ...p, sku: e.target.value }))} style={FI()} />
                  </div>
                  <div>
                    <Label>Product Type</Label>
                    <input value={editP.product_type} onChange={e => setEditP(p => ({ ...p, product_type: e.target.value }))} style={FI()} />
                  </div>
                </Grid>
                <div>
                  <Label>Tags</Label>
                  <input value={editP.tags} onChange={e => setEditP(p => ({ ...p, tags: e.target.value }))} style={FI()} />
                </div>
                <div>
                  <Label>Description</Label>
                  <textarea value={editP.body_html} onChange={e => setEditP(p => ({ ...p, body_html: e.target.value }))}
                    rows={8} style={{ ...FI(), resize: "vertical", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 12 }} />
                </div>
              </div>
            </div>
            <div style={{ padding: "13px 18px", borderTop: `1px solid ${C.border}`, display: "flex", justifyContent: "flex-end", gap: 9 }}>
              <button onClick={() => setEditP(null)} style={{ background: "none", border: `1px solid ${C.border}`, borderRadius: 8, padding: "9px 14px", fontSize: 13, color: C.inkMid, cursor: "pointer" }}>Cancel</button>
              <button onClick={saveEdit} disabled={saving} style={{ background: platform.color, border: "none", borderRadius: 8, padding: "9px 18px", fontSize: 13, fontWeight: 850, color: "#fff", cursor: saving ? "wait" : "pointer", opacity: saving ? .7 : 1 }}>
                {saving ? "Saving..." : "Save Shopify"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/* Deals reminder: when a product added to a store's Deals collection passes its
   expiry, pop a modal so the user can delete it, push the timer a week, or ignore. */
function DealsDuePopup() {
  const [due, setDue] = useState([]);      // [{...deal, store}]
  const [busy, setBusy] = useState("");    // deal id currently acting on
  const load = useCallback(async () => {
    const rows = [];
    for (const store of DEAL_STORES) {
      const list = (await loadK(dealsKeyFor(store)).catch(() => [])) || [];
      if (Array.isArray(list)) rows.push(...list.filter(e => e && e.status === "active"));
    }
    const now = Date.now();
    setDue(rows.filter(e => e.expiryDate && new Date(e.expiryDate).getTime() <= now));
  }, []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => onCacheRefresh(keys => { if (DEAL_STORES.some(s => keys.includes(dealsKeyFor(s)))) load(); }), [load]);
  if (!due.length) return null;
  const patch = async (deal, mutate) => {
    const key = dealsKeyFor(deal.store);
    const list = (await loadKFresh(key).catch(() => [])) || [];
    const next = mutate(Array.isArray(list) ? list : []);
    await saveK(key, next);
    load();
  };
  const snooze = deal => patch(deal, list => list.map(e => e.productId === deal.productId ? { ...e, expiryDate: new Date(Date.now() + 7 * 86400000).toISOString(), status: "active" } : e));
  const ignore = deal => patch(deal, list => list.map(e => e.productId === deal.productId ? { ...e, status: "ignored" } : e));
  const del = async deal => {
    if (!window.confirm(`Permanently delete “${deal.title}” from the ${deal.store === "atyahara" ? "Atyahara" : "Earth Editions"} Shopify store?\n\nThis removes it from the live store and cannot be undone.`)) return;
    setBusy(deal.id);
    try {
      const creds = (await loadK(deal.store === "atyahara" ? "ng-shopify-creds-atyahara" : "ng-shopify-creds-earth").catch(() => null)) || null;
      const r = await fetch("/api/shopify", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "bulk_delete", store_key: deal.store, product_ids: [deal.productId],
          ...(creds?.store && creds?.token ? { shopStore: creds.store, shopToken: creds.token } : {}),
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.success) throw new Error(d.error || "Delete failed");
      await patch(deal, list => list.filter(e => e.productId !== deal.productId));
    } catch (e) {
      alert(e.message || "Delete failed");
    } finally {
      setBusy("");
    }
  };
  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,.5)", display: "grid", placeItems: "center", zIndex: 90, padding: 16 }}>
      <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 14, padding: 20, width: "min(520px, 96vw)", maxHeight: "86vh", overflowY: "auto", boxShadow: "0 12px 40px rgba(0,0,0,.3)" }}>
        <div style={{ fontSize: 17, fontWeight: 850, color: C.ink, marginBottom: 3 }}>⏰ Deals due to come down</div>
        <div style={{ fontSize: 12, color: C.inkMid, marginBottom: 14 }}>{due.length} deal{due.length === 1 ? "" : "s"} reached the timer you set. Delete, push a week, or ignore.</div>
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {due.map(deal => {
            const overdue = Math.max(0, Math.floor((Date.now() - new Date(deal.expiryDate).getTime()) / 86400000));
            return (
              <div key={deal.id} style={{ border: `1px solid ${C.border}`, borderRadius: 10, padding: "11px 13px", background: C.card }}>
                <div style={{ display: "flex", justifyContent: "space-between", gap: 8, alignItems: "baseline" }}>
                  <div style={{ fontSize: 13, fontWeight: 800, color: C.ink }}>{deal.url ? <a href={deal.url} target="_blank" rel="noreferrer" style={{ color: C.ink }}>{deal.title}</a> : deal.title}</div>
                  <div style={{ fontSize: 10, fontWeight: 800, color: C.inkFaint, whiteSpace: "nowrap" }}>{deal.store === "atyahara" ? "Atyahara" : "Earth Ed."}{overdue > 0 ? ` · ${overdue}d ago` : " · today"}</div>
                </div>
                <div style={{ display: "flex", gap: 6, marginTop: 9 }}>
                  <button disabled={busy === deal.id} onClick={() => del(deal)} style={{ background: C.redBg, color: C.red, border: `1px solid ${C.red}55`, borderRadius: 7, padding: "6px 12px", fontSize: 12, fontWeight: 850, cursor: busy === deal.id ? "wait" : "pointer" }}>{busy === deal.id ? "Deleting…" : "🗑 Delete"}</button>
                  <button disabled={busy === deal.id} onClick={() => snooze(deal)} style={{ background: "#C89020", color: "#fff", border: "none", borderRadius: 7, padding: "6px 12px", fontSize: 12, fontWeight: 850, cursor: "pointer" }}>↦ Push 1 week</button>
                  <button disabled={busy === deal.id} onClick={() => ignore(deal)} style={{ background: "transparent", color: C.inkMid, border: `1px solid ${C.border}`, borderRadius: 7, padding: "6px 12px", fontSize: 12, fontWeight: 800, cursor: "pointer" }}>Ignore</button>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════════════════
   MAIN
══════════════════════════════════════════════════════════════════════════ */
export default function ListingManagerApp({ onHome, startTab = "listings", onOpenInvoice, onViewInvoicePdf, currentUser, embed = null }) {
  // Whose name goes on an edit. Several people work the same catalogue, and a
  // clip that was recut yesterday is worth attributing.
  const who = currentUser?.name || currentUser?.email || "";
  const publishingNow = useRef(new Set());   // "listingId:platform" publishes in flight
  const [listings,   setListings]   = useState([]);
  const [orders,     setOrders]     = useState([]);
  const [stock,      setStock]      = useState([]);
  const [loaded,     setLoaded]     = useState(false);

  const [tab,        setTab]        = useState(startTab);
  const [showForm,   setShowForm]   = useState(false);
  const [editing,    setEditing]    = useState(null);
  const [formSteps,  setFormSteps]  = useState(null);   // open the form on its listing steps (a renewal)
  const [formPick,   setFormPick]   = useState(null);   // the places to start ticked there (Manav's choice in the Renew tab)
  /* Opened from Photos as a popup ("Start listing", src/PhotoShoots.jsx):
     embed = { id, pick, n, onClose }. Only the listing's own steps are drawn,
     over the Photos screen, with the same save and publish as here. Photos
     keeps this mounted between pieces (n counts the openings), so a publish
     that is still running, its message and its result sheet outlive the box.
     Closing hands back to Photos, with "next" when the next piece was asked for. */
  const embedN = useRef(0), embedOpen = useRef(false), wantNext = useRef(false), embedWork = useRef(false);
  useEffect(() => {
    if (!embed?.id || !loaded || embedN.current === embed.n) return;
    embedN.current = embed.n;
    (async () => {
      // The copy Photos has just written, not the one read when this was first opened.
      const all = await loadK(LIST_KEY).catch(() => null);
      const l = (Array.isArray(all) ? all : []).find(x => x.id === embed.id) || listings.find(x => x.id === embed.id);
      if (!l) { embed.onClose?.("missing"); return; }
      setListings(prev => prev.some(x => x.id === l.id) ? prev.map(x => x.id === l.id ? l : x) : [l, ...prev]);
      wantNext.current = false; embedOpen.current = true;
      embedWork.current = !!embed.work; setEditing(l); setFormSteps(embed.merge ? "photos" : embed.start || "where"); setFormPick(Array.isArray(embed.pick) && embed.pick.length ? embed.pick : null); setShowForm(true);
    })();
  }, [loaded, embed?.n, embed?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  /* Photos put a piece onto a listing we already had, and the listing made
     for that piece alone is now a second copy (embed.removeDup = { id }): it
     is taken off every place it is on and deleted, so there aren't two. */
  /* Photos changed the order of a listed piece's photos (a new cover, Sir
     20 Dec 2026: "allow me to drag and change cover"): embed.photoOrder =
     { id, images, n }. The listing takes the new order and every place it is
     on gets its photos again in that order — the same resend as "Resend
     photos", never a publish. */
  const orderDone = useRef("");
  useEffect(() => {
    const po = embed?.photoOrder;
    const tok = po?.id ? `${po.id}:${po.n}` : "";
    if (!tok || !loaded || orderDone.current === tok) return;
    orderDone.current = tok;
    (async () => {
      const failed = [];
      try {
        // A listing that can't be read back is never written: a bare { id, images } row would replace it.
        const updated = await patchListingItem({ id: po.id }, cur => {
          if (!cur?.title || !Array.isArray(cur.images)) throw new Error("its listing couldn't be read");
          return { ...cur, images: po.images, updated_at: new Date().toISOString() };
        });
        setListings(prev => prev.map(x => x.id === updated.id ? updated : x));
        const targets = liveTargets(updated).filter(p => !p.legacy && !(p.key === "trade" && tradeRefOnly(updated)));
        if (targets.length) showToast(`Sending the new photo order to ${targets.map(p => p.label).join(", ")}…`, 6000);
        for (const p of targets) {
          try { await handlePublish(updated, p.key, { syncOnly: true, allowCreate: false, forcePhotos: true }); }
          catch (e) { failed.push(`${p.label}: ${e.message || "didn't update"}`); }
        }
        showToast(failed.length ? `⚠ New photo order saved, but not on ${failed.join(" · ")}` : `✓ New photo order${targets.length ? ` on ${targets.map(p => p.label).join(", ")}` : " saved"}`, failed.length ? 12000 : 5000);
      } catch (e) { failed.push(e.message || "the listing didn't save"); showToast(`⚠ The new photo order didn't save: ${e.message || e}`, 12000); }
      embed.onPhotosSent?.(po.id, { ok: !failed.length, failed });
    })();
  }, [loaded, embed?.photoOrder?.n]); // eslint-disable-line react-hooks/exhaustive-deps
  const dupDone = useRef("");
  useEffect(() => {
    const id = embed?.removeDup?.id;
    if (!id || !loaded || dupDone.current === id) return;
    dupDone.current = id;
    (async () => {
      const all = await loadKFresh(LIST_KEY).catch(() => null);
      const dup = (Array.isArray(all) ? all : listings).find(x => x.id === id);
      if (!dup) { embed.onDupRemoved?.(id, { ok: true, failed: [] }); return; }
      const where = liveTargets(dup).map(p => p.label);
      if (where.length) showToast(`Taking the second copy down from ${where.join(", ")}…`);
      const r = await removeEverywhere(dup).catch(e => ({ ok: false, failed: [e.message || "it didn't come down"] }));
      showToast(r.ok ? `✓ The second copy is gone${where.length ? ` from ${where.join(", ")}` : ""}` : `⚠ The second copy is still listed — ${r.failed.join("; ")}`, r.ok ? 5000 : 12000);
      embed.onDupRemoved?.(id, r);
    })();
  }, [loaded, embed?.removeDup?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!embed || !embedOpen.current || showForm) return;
    embedOpen.current = false;
    embed.onClose?.(wantNext.current ? "next" : "");
  }, [showForm]); // eslint-disable-line react-hooks/exhaustive-deps
  // The usual Etsy sale, for the Renew sheet's "buyer pays": the store's setting, 25% until it is read.
  const [etsySalePct, setEtsySalePct] = useState(25);
  const [storeCfgQ, setStoreCfgQ] = useState({});
  useEffect(() => { storeSettings().then(s => { setStoreCfgQ(s || {}); if (s?.etsy_discount_pct != null && +s.etsy_discount_pct >= 0) setEtsySalePct(+s.etsy_discount_pct); }).catch(() => {}); }, []);
  // The store's dollar price for an Etsy rupee price, as a publish works it out.
  const storeFromEtsy = inr => storePriceFor({ price_etsy: inr }, +storeCfgQ.fx_inr_per_usd || 84, storeCfgQ.price_rounding, storeCfgQ.etsy_discount_pct);
  // The sale Etsy's latest orders actually carried wins over the setting, as in the listing steps.
  const saleNow = useMemo(() => etsyNow(orders).sale, [orders]);
  const [renewCount, setRenewCount] = useState(0);      // what the Renew tab has left to decide
  const [queueCount, setQueueCount] = useState(0);      // Etsy drafts waiting to go live
  useEffect(() => { loadK(ETSY_QUEUE_KEY).then(q => setQueueCount((q || []).filter(i => i.status === "queued" || i.status === "stuck").length)).catch(() => {}); }, []);
  const [etsyView, setEtsyView] = useState(() => { try { return localStorage.getItem("lm-etsy-view") || "listings"; } catch { return "listings"; } });
  // Which Etsy shop the Etsy tab shows: Atyahara or EarthEditions.
  const [etsyTabShop, setEtsyTabShop] = useState(() => { try { return localStorage.getItem("lm-etsy-shop") === "earth" ? "earth" : "atyahara"; } catch { return "atyahara"; } });
  const pickEtsyTabShop = k => { setEtsyTabShop(k); try { localStorage.setItem("lm-etsy-shop", k); } catch { /* fine */ } };
  useEffect(() => { try { localStorage.setItem("lm-etsy-view", etsyView); } catch { /* fine */ } }, [etsyView]);
  const [soldModal,  setSoldModal]  = useState(null);
  const [bulkSold,   setBulkSold]   = useState(null);   // { rows, skipped, done }
  const [view,       setView]       = useState(() => { try { return localStorage.getItem("lm-view") || "grid"; } catch { return "grid"; } });
  useEffect(() => { try { localStorage.setItem("lm-view", view); } catch {} }, [view]);
  const [tradeAsk,   setTradeAsk]   = useState(null);   // { listing, initial, res } while the trade form is open
  const [liveSheet,  setLiveSheet]  = useState(null);   // after "Publish live": { title, rows: [{ key, ok, url, error }] }
  const askTrade = (listing, initial) => new Promise(res => setTradeAsk({ listing, initial, res }));
  // The grid's Trade pills read the same shared copy, so a post (or delete) shows on the card at once.
  const tradeMap = useTradeFactsMap();
  // Trade details change on the site too: re-read them when coming back to the tab.
  useEffect(() => {
    const on = () => { if (document.visibilityState === "visible" && Date.now() - tradeFacts.at > 60000) refreshTradeFacts(); };
    document.addEventListener("visibilitychange", on);
    return () => document.removeEventListener("visibilitychange", on);
  }, []);
  const [campaignOpen, setCampaignOpen] = useState(false);
  const [descWriterOpen, setDescWriterOpen] = useState(false);
  const [toast,      setToast]      = useState("");

  const [search,     setSearch]     = useState("");
  const [filter,     setFilter]     = useState("all");

  useEffect(() => { setTab(startTab); }, [startTab]);

  // One timer: a message that comes while another is up gets its own full time (the older message's timer used to clear it early).
  const toastTimer = useRef(null);
  const showToast = (m, ms = 3500) => { setToast(m); clearTimeout(toastTimer.current); toastTimer.current = setTimeout(() => setToast(""), ms); };

  // Reconcile local Etsy badges with Etsy's live state. The ERP only flips a
  // listing to "active" when published through its own button; if a draft is
  // activated (or sold/expired) on Etsy directly, the badge would stay stale.
  // Patches only platforms.etsy.status — never touches other ERP fields.
  // Throttled so navigating between tabs doesn't hammer the Etsy API.
  /* The Telegram bot used to write a USA warehouse note into every
     description. It's no longer true: take it out of every listing once, and
     the next save or re-sync takes it off the platform too. */
  const dropWarehouseNote = async current => {
    const re = /\n*\s*Please note: this piece is held in our USA warehouse[^\n]*\n?/gi;
    const clean = t => String(t).replace(re, "\n").replace(/\n{3,}/g, "\n\n").trim();
    const has = t => typeof t === "string" && /held in our USA warehouse/i.test(t);
    const hit = l => has(l.description) || has(l.etsy_description) || has(l.ebay_description) || has(l.store_description) || has(l._ai?.etsy_description);
    if (!current.some(hit)) return;
    try {
      const fresh = await loadKFresh(LIST_KEY).catch(() => null);
      const base = Array.isArray(fresh) ? fresh : current;
      const next = base.map(l => !hit(l) ? l : {
        ...l,
        ...Object.fromEntries(["description", "etsy_description", "ebay_description", "store_description"].filter(k => has(l[k])).map(k => [k, clean(l[k])])),
        ...(has(l._ai?.etsy_description) ? { _ai: { ...l._ai, etsy_description: clean(l._ai.etsy_description) } } : {}),
      });
      setListings(next);
      await saveK(LIST_KEY, next);
    } catch (e) { console.warn("warehouse note:", e); }
  };
  const ETSY_STATE_SYNC_TS = "ng-etsy-state-sync-ts";
  const ETSY_REDATE_KEY = "ng-etsy-redated-v2"; // v2: once more after expired listings joined the sync
  /* Either Etsy shop: pk is the listing's entry for it (etsy, or etsy_ee for
     EarthEditions), and the shop's states are asked of that shop. */
  const reconcileEtsyStates = async (current, pk = "etsy") => {
    const ee = pk === "etsy_ee", shopQS = ee ? "&shop=earth" : "";
    // Runs when anything is on Etsy, or when something here isn't linked yet —
    // it may have been put on Etsy by hand.
    if (!current.some(l => l.platforms?.[pk]?.listing_id || !l.platforms?.[pk]?.listing_id)) return;
    // The first run after the renewal-date fix goes straight away, whatever the
    // throttle says, so renewed listings drop out of Newest on the next open.
    let redate = false;
    try {
      redate = !ee && !localStorage.getItem(ETSY_REDATE_KEY);
      const tsKey = ETSY_STATE_SYNC_TS + (ee ? "-earth" : "");
      const last = +localStorage.getItem(tsKey) || 0;
      if (!redate && Date.now() - last < 10 * 60 * 1000) return; // at most once every 10 min (server CPU)
      localStorage.setItem(tsKey, String(Date.now()));
    } catch {}
    try {
      const r = await fetch(`/api/listing-manager?action=sync_etsy_states${shopQS}`);
      const d = await r.json();
      if (!d.ok || !d.states) return;
      /* Shown live here but neither active nor a draft on Etsy: ask Etsy what
         became of them (sold out, paused, expired, gone) — without this they
         stayed "live" here for good, View link and all. */
      // Drafts here that aren't Etsy drafts either are asked about too: that's how an expired listing is told apart.
      const missing = current.filter(l => l.platforms?.[pk]?.listing_id && ["active", "draft"].includes(l.platforms[pk].status) && !d.states[l.platforms[pk].listing_id]).map(l => l.platforms[pk].listing_id).slice(0, 300);
      if (missing.length) {
        const c = await fetch(`/api/listing-manager?action=sync_etsy_states&only_check=1&check=${missing.join(",")}${shopQS}`).then(x => x.json()).catch(() => null);
        if (c?.ok && c.states) Object.assign(d.states, c.states);
      }
      const states = d.states, firstListed = d.firstListed || {}, info = d.info || {}, dates = d.dates || {};
      const fresh = await loadKFresh(LIST_KEY).catch(() => null);
      const base0 = Array.isArray(fresh) ? fresh : current;
      /* A piece put on Etsy by hand (a draft made there, or listed there first)
         is linked here by its SKU, else by its title — only when exactly one
         Etsy listing fits and no other listing here already holds it. */
      const taken = new Set(base0.map(l => String(l.platforms?.[pk]?.listing_id || "")).filter(Boolean));
      const tkey = t => String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      const sameTitle = (a, b) => { const x = tkey(a), y = tkey(b); if (!x || !y) return false; if (x === y) return true; const [sh, lo] = x.length < y.length ? [x, y] : [y, x]; return sh.length >= 30 && lo.startsWith(sh); };
      const free = Object.entries(info).filter(([id]) => !taken.has(String(id)));
      const linkedNow = [];
      const base = base0.map(l => {
        // Only listings that were never on Etsy — one taken off Etsy stays off.
        if (l.platforms?.[pk]?.listing_id || l.platforms?.[pk]?.status === "deleted") return l;
        const skus = [l.sku, l.listing_order_id].map(v => String(v || "").trim().toLowerCase()).filter(Boolean);
        let hits = free.filter(([, v]) => v.sku && skus.includes(v.sku.trim().toLowerCase()));
        if (!hits.length) hits = free.filter(([, v]) => sameTitle(v.title, l.title) || sameTitle(v.title, l.etsy_title));
        if (hits.length !== 1) return l;
        const [id] = hits[0];
        taken.add(String(id));
        free.splice(free.indexOf(hits[0]), 1);
        const updated = { ...l, platforms: { ...(l.platforms || {}), [pk]: { ...(l.platforms?.[pk] || {}), listing_id: Number(id) || id, url: `https://www.etsy.com/listing/${id}`, status: states[id] === "active" ? "active" : "draft", linked_at: new Date().toISOString() } } };
        linkedNow.push(updated);
        return updated;
      });
      const changedRows = [...linkedNow];
      const next = base.map(l => {
        const lid = l.platforms?.[pk]?.listing_id;
        const live = lid && states[lid];
        if (!live) return l;
        // Sold out on Etsy is a sale; a listing Etsy no longer has is gone; paused, expired or a draft isn't live.
        const mapped = live === "active" ? "active" : live === "sold_out" ? "sold" : live === "removed" ? "deleted" : "draft";
        /* A renewal moves Etsy's creation date, and a listing imported after
           one came in dated the day it renewed, so it sorted and counted as
           new. Etsy's original date puts it back where it belongs. */
        const first = firstListed[lid];
        const early = !ee && first && Date.parse(first) < (Date.parse(l.created_at || "") || Infinity);
        /* Etsy's own dates, kept on the listing so the ERP holds them itself:
           first listed, its latest renewal (only once it has renewed: Etsy's
           created_timestamp is the first listing until then) and when its term
           ends. The ERP's created_at is the import day for anything brought
           in from Etsy, so these are the ones to read. */
        const et = l.platforms[pk], dt = dates[lid] || {};
        const renewedAt = dt.renewed && first && Date.parse(dt.renewed) > Date.parse(first) + 864e5 ? dt.renewed : "";
        const want = { ...(first ? { first_listed_at: first } : {}), ...(renewedAt ? { renewed_at: renewedAt } : {}), ...(dt.ends ? { ends_at: dt.ends } : {}) };
        // Expired is kept as "draft" (not live) but marked, so the card can say expired: it needs renewing, not publishing.
        want.expired = live === "expired";
        const datesMoved = Object.entries(want).some(([k, v]) => (et[k] ?? false) !== v);
        if (et.status === mapped && !early && !datesMoved) return l;
        if (linkedNow.includes(l)) return l;
        const updated = { ...l, ...(early ? { created_at: first } : {}),
          platforms: { ...l.platforms, [pk]: { ...et, status: mapped, ...want } } };
        changedRows.push(updated);
        return updated;
      });
      if (linkedNow.length) showToast(`✓ Linked ${linkedNow.length} listing${linkedNow.length === 1 ? "" : "s"} to ${linkedNow.length === 1 ? "its" : "their"} Etsy ${linkedNow.length === 1 ? "listing" : "listings"} — ${linkedNow.slice(0, 2).map(l => `“${String(l.title).slice(0, 40)}”`).join(", ")}`, 6000);
      const redated = changedRows.filter(l => l.platforms?.[pk]?.first_listed_at && l.created_at === l.platforms[pk].first_listed_at).length;
      if (changedRows.length) {
        setListings(next);
        /* One save whatever the number: each upsert rewrites the whole listings
           record (4 MB), and a renewal or a sale moves several at once. saveK
           takes the server's copy of every listing not changed here. */
        if (changedRows.length > 1) await saveK(LIST_KEY, next);
        else await upsertItemK(LIST_KEY, changedRows[0], { prepend: false });
      }
      if (linkedNow.length) showToast(`✓ Linked ${linkedNow.length} piece${linkedNow.length === 1 ? "" : "s"} to ${linkedNow.length === 1 ? "its" : "their"} Etsy listing${linkedNow.length === 1 ? "" : "s"}`, 6000);
      if (redate) {
        try { localStorage.setItem(ETSY_REDATE_KEY, new Date().toISOString()); } catch {}
        if (!linkedNow.length) showToast(redated ? `✓ Put ${redated} renewed Etsy listing${redated === 1 ? "" : "s"} back at their first-listed date` : `Etsy dates checked · ${d.renewed ?? 0} renewed on Etsy, none needed moving`, 6000);
      }
    } catch {}
  };

  /* Tick "Trade site" on every listing whose piece is already on the trade
     site (imported from Earth Editions Shopify, or added from Stock), so each
     later save syncs to it like any other linked platform. Records the link
     only; nothing on the trade site changes here. */
  const linkTradeProducts = async (current) => {
    try {
      const links = await findTradeLinks(current);
      const ids = Object.keys(links);
      if (!ids.length) return;
      const fresh = await loadKFresh(LIST_KEY).catch(() => null);
      const base = Array.isArray(fresh) ? fresh : current;
      const changedRows = [];
      const next = base.map(l => {
        const link = links[l.id];
        if (!link || (l.platforms?.trade?.product_id && l.platforms.trade.status !== "deleted")) return l;
        const updated = { ...l, platforms: { ...(l.platforms || {}), trade: { ...(l.platforms?.trade || {}), ...link } } };
        changedRows.push(updated);
        return updated;
      });
      if (!changedRows.length) return;
      setListings(next);
      for (const listing of changedRows) await upsertItemK(LIST_KEY, listing, { prepend: false });
      showToast(`✓ Linked ${changedRows.length} listing${changedRows.length === 1 ? "" : "s"} to the trade site`);
    } catch (e) { console.warn("trade link:", e); }
  };

  useEffect(() => {
    Promise.all([loadK(LIST_KEY), loadK(ORDERS_KEY), loadK(STK_KEY)]).then(async ([l, o, s]) => {
      const normalized = await normalizeListingIds(l);
      setListings(normalized); setOrders(o || []); setStock(s || []); setLoaded(true);
      reconcileEtsyStates(normalized).then(() => reconcileEtsyStates(normalized, "etsy_ee"));
      dropWarehouseNote(normalized);
      linkTradeProducts(normalized);
      // Pull eBay in the background. eBay strips buyer addresses ~14 days after the
      // sale, so this must not wait for someone to open the eBay tab.
      syncEbayOrdersIntoStore().catch(() => {});
    });
    const onOrdersUpdated = e => {
      if (Array.isArray(e.detail)) setOrders(e.detail);
      else loadK(ORDERS_KEY).then(o => setOrders(o || []));
    };
    const onStockUpdated = e => {
      if (Array.isArray(e.detail)) setStock(e.detail);
      else loadK(STK_KEY).then(s => { if (Array.isArray(s)) setStock(s); });
    };
    window.addEventListener("ng-orders-updated", onOrdersUpdated);
    window.addEventListener("ng-stock-updated", onStockUpdated);
    // Live cross-user sync: when another session saves listings/orders/stock, the
    // shared cache is invalidated and we re-read so this screen reflects their changes
    // (without this, each user only ever saw their own copy and saves clobbered each other).
    const offRefresh = onCacheRefresh(keys => {
      if (keys.includes(LIST_KEY))   loadK(LIST_KEY).then(async l => { if (Array.isArray(l)) setListings(await normalizeListingIds(l)); });
      if (keys.includes(ORDERS_KEY)) loadK(ORDERS_KEY).then(o => { if (Array.isArray(o)) setOrders(o); });
      if (keys.includes(STK_KEY))    loadK(STK_KEY).then(s => { if (Array.isArray(s)) setStock(s); });
    });
    // Reliable backstop: realtime/version invalidation handles active tabs. On
    // focus/online, do one fresh read in case this tab slept through an update.
    // Avoid interval polling here: listings/orders are large JSON blobs and a
    // few open tabs can burn Supabase CPU/network on small compute instances.
    const refreshFromServer = async () => {
      try {
        const [l, o] = await Promise.all([loadKFresh(LIST_KEY), loadKFresh(ORDERS_KEY)]);
        if (Array.isArray(l)) setListings(await normalizeListingIds(l));
        if (Array.isArray(o)) setOrders(o);
      } catch {}
    };
    const onVisible = () => { if (document.visibilityState === "visible") refreshFromServer(); };
    const onOnline = () => refreshFromServer();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onOnline);
    return () => {
      window.removeEventListener("ng-orders-updated", onOrdersUpdated);
      window.removeEventListener("ng-stock-updated", onStockUpdated);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onOnline);
      offRefresh();
    };
  }, []);

  const BACKUP_KEY = "ng-listings-backup-v1";

  const saveListingItem = async (listing, opts = {}) => {
    const next = await upsertItemK(LIST_KEY, listing, opts);
    if (Array.isArray(next)) setListings(next);
    return next;
  };

  // Cross-post an Etsy listing to a Shopify store: build a repeatable ERP listing from
  // the Etsy data, AI-fill the Shopify title + wholesale description, save it, then open
  // the editor so the user sets the Shopify price (left blank) and publishes.
  const aiShopifyFields = async (title, description) => {
    try {
      const prompt = `You prepare wholesale Shopify listings for a crystal & mineral business from its retail (Etsy) listing.

Retail title: "${title || ""}"
Retail description: "${String(description || "").slice(0, 1200)}"

Return ONLY JSON (no markdown), with:
- "simple_title": a short clean product name (drop size prefixes and marketing suffixes)
- "size": the physical size if stated or inferable (e.g. "20-25mm"), else ""
- "pieces_per_kg": an estimated pieces-per-kilogram range for a wholesale lot (e.g. "80-100"), else ""
- "location": a DETAILED mine/source location (locality, province, country); prefer any origin in the description, otherwise the stone's known primary source, else ""

JSON: {"simple_title":"...","size":"...","pieces_per_kg":"...","location":"..."}`;
      const res = await fetch("/api/claude", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: "claude-sonnet-4-20250514", max_tokens: 300, temperature: 0, messages: [{ role: "user", content: prompt }] }) });
      if (!res.ok) return null;
      const d = await res.json();
      const txt = (d.content || []).map(i => i.text || "").join("").replace(/```json|```/g, "").trim();
      return JSON.parse(txt);
    } catch { return null; }
  };
  /* Push to EarthEditions, from an Atyahara card on the Etsy tab: the piece's
     ERP listing (made from what Etsy holds when there isn't one yet, carrying
     the Atyahara id so the two stay one piece) goes up on the EarthEditions
     shop as a draft and joins its Etsy queue, like any new listing does. */
  const pushEtsyToEE = async l => {
    const all = await loadKFresh(LIST_KEY).catch(() => null) || listings;
    let listing = all.find(x => x && String(x.platforms?.etsy?.listing_id || "") === String(l.listing_id));
    if (listing?.platforms?.etsy_ee?.listing_id) { showToast?.("Already on EarthEditions"); return "linked"; }
    const price = l.price ? (l.price.amount / (l.price.divisor || 100)) : 0;
    const dims = {
      ...(+l.item_width ? { width: String(l.item_width) } : {}),
      ...(+l.item_height ? { height: String(l.item_height) } : {}),
      ...(+l.item_length ? { depth: String(l.item_length) } : {}),
    };
    if (!listing) {
      const images = (l.images ? [...l.images].sort((a, b) => (a.rank || 0) - (b.rank || 0)) : [])
        .map(img => img.url_fullxfull || img.url_570xN || img.url_170x135 || img.url_75x75 || "").filter(Boolean);
      listing = ensureListingOrderId({
        id: uid(),
        title: l.title || "", description: l.description || "",
        material: (l.materials || []).join(", "), shape: "Mineral", origin: "", size: "",
        weight: +l.item_weight ? `${l.item_weight}${l.item_weight_unit === "g" ? "g" : ` ${l.item_weight_unit || ""}`.trimEnd()}` : "",
        ...dims,
        sku: l.sku || (Array.isArray(l.skus) ? l.skus[0] : "") || "", productType: "Lapidary",
        type: (l.quantity || 1) > 1 ? "repeatable" : "unique", qty: l.quantity || 1, linked_stock_id: "", officeLocation: "",
        tags: [...(l.tags || [])], images, video: "",
        price_etsy: price ? String(price.toFixed(2)) : "",
        price_shopify_earth: "", price_shopify_aty: "", price_ebay: "",
        ...(l.taxonomy_id ? { etsy_taxonomy_id: l.taxonomy_id } : {}),
        platforms: { etsy: { listing_id: l.listing_id, status: l.state || "active" }, shopify_earth: {}, shopify_aty: {}, ebay: {} },
        variations: [], created_at: now(),
      });
      await saveListingItem(listing, { prepend: true });
    } else if (!(+listing.price_etsy > 0) && price) {
      listing = { ...listing, price_etsy: String(price.toFixed(2)) };
    }
    if (!listing.etsy_taxonomy_id && l.taxonomy_id) listing = { ...listing, etsy_taxonomy_id: l.taxonomy_id };
    showToast?.(`Sending to EarthEditions — copying ${(listing.images || []).length || "the"} photos${listing.video ? " and the video" : ""} takes about 20 seconds. Carry on, you can push others meanwhile.`);
    try {
      const r = await handlePublish(listing, "etsy_ee");
      showToast?.(r?.queued ? `In the EarthEditions queue${r.goes_live ? ` — goes live ${whenLabel(r.goes_live)}` : ""}` : "Published on EarthEditions");
      return "linked";
    } catch (e) {
      showToast?.(`EarthEditions: ${e.message}`);
      return null;
    }
  };

  const crossPostEtsyToShopify = async (l, storeKey, pk = "etsy") => {
    showToast?.("Cross-posting… AI-filling the Shopify listing");
    const images = (l.images ? [...l.images].sort((a, b) => (a.rank || 0) - (b.rank || 0)) : [])
      .map(img => img.url_fullxfull || img.url_570xN || img.url_170x135 || img.url_75x75 || "").filter(Boolean);
    const price = l.price ? (l.price.amount / (l.price.divisor || 100)) : 0;
    const sku = l.sku || (Array.isArray(l.skus) ? l.skus[0] : "") || "";
    const ai = await aiShopifyFields(l.title, l.description);
    const shopifyDesc = ai ? `Pieces : per kg ${ai.pieces_per_kg || "___"}\nLocation : ${ai.location || "___"}\nSize : ${ai.size || "___"}` : "";
    const listing = ensureListingOrderId({
      id: uid(),
      title: l.title || "", description: l.description || "",
      material: "", shape: "Mineral", origin: ai?.location || "", size: ai?.size || "", weight: "",
      sku, productType: "Lapidary", type: "repeatable", qty: 1, linked_stock_id: "", officeLocation: "",
      tags: [...(l.tags || [])], images, video: "",
      price_etsy: price ? String(price.toFixed(2)) : "",
      price_shopify_earth: "", price_shopify_aty: "", price_ebay: "",
      shopify_title: ai?.simple_title || l.title || "", shopify_description: shopifyDesc,
      platforms: { [pk]: { listing_id: l.listing_id, status: l.state || "active" }, shopify_earth: {}, shopify_aty: {}, ebay: {} },
      variations: [], created_at: now(), _crossPostStore: storeKey,
    });
    await saveListingItem(listing, { prepend: true });
    setEditing(listing); setShowForm(true); setTab("all");
    showToast?.(`Ready — set the ${storeKey === "atyahara" ? "Atyahara" : "Earth Ed."} price, then publish`);
  };

  /* Renew, from the Renew tab: the expired (or ending) Etsy listing opens on
     the listing steps, as a piece being listed — where it goes, its stock card,
     prices, publish — so it goes back up checked and tied to its stock rather
     than re-listed blind. The ERP's own listing for it when there is one;
     otherwise one made from what Etsy holds, carrying the Etsy id, so
     publishing renews that listing instead of making a second. Nothing is
     saved until the steps save it. */
  // mode "edit" opens the piece itself; otherwise the listing steps, where it can
  // also go to EarthEditions, eBay, the store or trade.
  /* Etsy is asked first even when the ERP has the piece: the queue can be half
     an hour old, and a listing deleted on Etsy since (Sir's own clean-up, or
     Etsy's) can't be renewed. That one opens as a new listing instead — from
     the ERP's copy, else from what the queue holds — and the answer says
     { gone: true } so the queue drops the row. */
  // plan: Sir's plan from the Review (a new price, reshoot, link to stock, a note).
  const renewFromQueue = async (row, mode = "where", plan = null) => {
    const planPrice = plan?.verdict === "renew" && +plan.price > 0 ? { price_etsy: String(Math.round(+plan.price)) } : {};
    const planSays = plan?.verdict === "renew" ? [plan.price ? `price ₹${Math.round(+plan.price).toLocaleString("en-IN")} from the plan` : plan.reprice ? "reprice it" : "",
      plan.reshoot ? `reshoot ${plan.shootPhoto === false ? "the video" : plan.shootVideo === false ? "the photos" : "photos and video"} in sunlight first` : "", plan.link ? "link or make its stock card" : "", plan.dims ? "add its dimensions" : "", plan.note ? `“${plan.note}”` : ""].filter(Boolean).join(" · ") : "";
    const status = row.state === "expired" ? "expired" : "active";
    let base = listings.find(l => String(l.platforms?.etsy?.listing_id || "") === row.id);
    let d = {}, r = null;
    setFormPick(plan?.verdict === "renew" && Array.isArray(plan.channels) && mode !== "edit" ? plan.channels : null);
    try {
      const tok = await getEtsyToken();
      r = await fetch(`/api/etsy?action=renewal_listing&listing_id=${row.id}&_=${Date.now()}`, { headers: tok ? { "X-Etsy-Token": tok } : {}, cache: "no-store" });
      d = await r.json().catch(() => ({}));
    } catch (e) { if (!base) throw e; }
    if (d.gone) {
      const fromRow = () => listingFromEtsy({
        title: row.title, quantity: row.qty, skus: row.sku ? [row.sku] : [],
        price: +row.price > 0 ? { amount: Math.round(+row.price * 100), divisor: 100, currency_code: row.cur } : null,
        images: row.img ? [{ url_fullxfull: row.img.replace(/\/il_\d+x\d+\./, "/il_fullxfull."), rank: 1 }] : [],
      }, stock);
      const fresh = base ? { ...base } : fromRow();
      const listing = {
        ...fresh,
        // No Etsy id: publishing makes a new Etsy listing rather than renewing a dead one.
        platforms: { ...(fresh.platforms || {}), etsy: {} },
        ...(+row.price > 0 && !(+fresh.price_etsy > 0) ? { price_etsy: String(Math.round(+row.price)) } : {}),
        ...planPrice,
      };
      setEditing(listing); setFormSteps(base ? (mode === "edit" ? null : "where") : null); setShowForm(true);
      showToast(base
        ? "Etsy deleted this listing, so it can't be renewed — opened the ERP's copy to list it as new on Etsy"
        : "Etsy deleted this listing, so it can't be renewed — opened it as a new listing from its title, price and photo; add the description before publishing", 9000);
      return { gone: true };
    }
    if (!base) {
      if (!r?.ok || !d.ok) throw new Error(d.error || `Etsy didn't answer (${r?.status ?? "no reply"})`);
      base = listingFromEtsy(d.listing, stock);
    }
    base = {
      ...base,
      platforms: { ...(base.platforms || {}), etsy: { ...(base.platforms?.etsy || {}), listing_id: base.platforms?.etsy?.listing_id || +row.id, url: base.platforms?.etsy?.url || row.url, status } },
      // Still on sale: there is nothing to renew yet, so it renews itself when it ends.
      ...(status === "active" && mode !== "edit" ? { etsy_auto_renew: true } : {}),
      /* A renewal starts from the price it has on Etsy now. The ERP's copy can
         be stale or wrong (one egg came in at ₹673 against Etsy's ₹6,730), and
         renewing at it would relist the piece for a tenth. */
      ...(+row.price > 0 && Math.round(+row.price) !== Math.round(+base.price_etsy || 0) ? { price_etsy: String(Math.round(+row.price)) } : {}),
      ...planPrice,
    };
    setEditing(base); setFormSteps(mode === "edit" ? null : "where"); setShowForm(true);
    if (planSays) showToast(`📋 Plan: ${planSays}`, 9000);
  };

  /* The Renew tab's own steps, which don't open the listing form. A stock card
     picked there is tied to the ERP's listing for that Etsy one; when the ERP
     has none yet, one is made from what Etsy holds, carrying the Etsy id.
     updated_at is left alone: the queue reads a fresh one on a listing marked
     active as "renewed since", and many expired pieces still say active here. */
  const linkStockFromQueue = async (row, card) => {
    const tie = l => withLocationLog({ ...l, linked_stock_id: card.id, officeLocation: card.location ? String(card.location) : l.officeLocation || "" }, l.officeLocation, who);
    const base = listings.find(l => String(l.platforms?.etsy?.listing_id || "") === row.id);
    if (base) return patchListingItem(base, tie);
    const tok = await getEtsyToken();
    const r = await fetch(`/api/etsy?action=renewal_listing&listing_id=${row.id}&_=${Date.now()}`, { headers: tok ? { "X-Etsy-Token": tok } : {}, cache: "no-store" });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.ok) throw new Error(d.error || `Etsy didn't answer (${r.status})`);
    return saveListingItem(tie(listingFromEtsy(d.listing, stock)), { prepend: true });
  };
  /* A reshoot put on Etsy from the Renew tab: the new photos (and video) go
     on the ERP's own copy too, in front, so every other place the piece sells
     shows them the next time it is put up or updated. One the ERP doesn't
     have is left: its copy is read from Etsy when it is first needed.
     updated_at is left alone, as with linking a stock card. */
  const mediaFromQueue = async (row, { images = [], video = "", replace = false } = {}) => {
    const mine = l => String(l.platforms?.etsy?.listing_id || "") === String(row.id);
    const base = listings.find(mine) || ((await loadKFresh(LIST_KEY).catch(() => null)) || []).find(mine);
    if (!base || (!images.length && !video)) return;
    await patchListingItem(base, cur => ({ ...cur,
      ...(images.length ? { images: replace ? images : [...images, ...(cur.images || []).filter(u => !images.includes(u))] } : {}),
      ...(video ? { video } : {}) }));
  };
  // Renewed in one click from the queue: the ERP's copy, if it has one, says so too.
  const renewedFromQueue = async (row, { price = 0, qty = 0, auto = false } = {}) => {
    const mine = l => String(l.platforms?.etsy?.listing_id || "") === row.id;
    const base = listings.find(mine) || ((await loadKFresh(LIST_KEY).catch(() => null)) || []).find(mine);
    if (!base) return;
    patchListingItem(base, l => ({
      ...l,
      platforms: { ...(l.platforms || {}), etsy: { ...(l.platforms?.etsy || {}), status: "active" } },
      ...(price ? { price_etsy: String(price) } : {}),
      ...(qty ? { qty: String(qty) } : {}),
      ...(auto ? { etsy_auto_renew: true } : {}),
      updated_at: now(),
    })).catch(() => {});
  };
  /* The ERP's own copy of a listing in the Renew queue; with none, one is made
     from what Etsy holds and saved, carrying the Etsy id. */
  const erpFromQueue = async row => {
    const mine = l => String(l.platforms?.etsy?.listing_id || "") === row.id;
    const base = listings.find(mine) || ((await loadKFresh(LIST_KEY).catch(() => null)) || []).find(mine);
    if (base) return base;
    const tok = await getEtsyToken();
    const r = await fetch(`/api/etsy?action=renewal_listing&listing_id=${row.id}&_=${Date.now()}`, { headers: tok ? { "X-Etsy-Token": tok } : {}, cache: "no-store" });
    const d = await r.json().catch(() => ({}));
    if (d.gone) throw new Error("Etsy has deleted this listing and the ERP has no copy of it");
    if (!r.ok || !d.ok) throw new Error(d.error || `Etsy didn't answer (${r.status})`);
    const made = listingFromEtsy(d.listing, stock);
    const fresh = ensureListingOrderId({ ...made, platforms: { ...(made.platforms || {}), etsy: { ...(made.platforms?.etsy || {}), listing_id: made.platforms?.etsy?.listing_id || +row.id, url: made.platforms?.etsy?.url || row.url || "", status: row.state === "expired" ? "expired" : "active" } } });
    await saveListingItem(fresh, { prepend: true });
    return fresh;
  };
  /* The Renew sheet's other places (the EE Etsy shop, eBay, wholesale, the
     store): a price typed there is saved on the listing, then the piece is put
     up or updated, as the listing steps' own button does. It has to pass the
     same checks first (a price, a photo, a title that fits, a shelf place for
     a one-off), and says which it fails. An ERP copy that still calls an
     expired Etsy listing "active" is put right first: the queue reads a fresh
     save on an "active" one as renewed. updated_at is left alone here. */
  const publishFromQueue = async (row, pkey, { price = 0, etsyPrice = 0, qty = 0 } = {}) => {
    const c = channel(pkey), base = await erpFromQueue(row);
    /* Going onto the EE Etsy shop with options (Size, Weight…): the choices,
       their prices and stock are read from the Atyahara listing first. The
       ERP often doesn't have them, and the piece would go up at one flat
       price. Options that can't be carried stop it here, before anything is
       made on Etsy. One that sells by the piece in numbers is a repeatable,
       whatever its copy says: a "unique" one is sent with a count of 1. */
    const toEE = pkey === "etsy_ee" && !["active", "draft"].includes(base.platforms?.etsy_ee?.status);
    let opts = null;
    if (toEE && row.variations) {
      const tok = await getEtsyToken();
      const r = await fetch(`/api/etsy?action=get_inventory&listing_id=${row.id}&_=${Date.now()}`, { headers: tok ? { "X-Etsy-Token": tok } : {}, cache: "no-store" });
      const inv = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(`Etsy didn't give its options (${inv.error || r.status})`);
      try { opts = optionsFromEtsy(inv, base.variations, uid); }
      catch (e) { throw new Error(`${e.message}. Set its options up in the full listing first`); }
      etsyPrice = opts.price; qty = opts.qty;
    }
    const setOpts = opts ? { variations: opts.variations } : {};
    if (toEE && base.type !== "repeatable" && (opts || +qty > 1)) setOpts.type = "repeatable";
    const stale = row.state === "expired" && base.platforms?.etsy?.status === "active";
    const setPrice = +price > 0 && !!c?.priceField && c.priceField !== "price_etsy" && String(base[c.priceField] ?? "") !== String(price);
    // A new Etsy price from the sheet is put on the listing first: the EE Etsy shop takes it, and a store price with none of its own is worked out from it.
    const setEtsy = +etsyPrice > 0 && String(base.price_etsy ?? "") !== String(etsyPrice);
    // The count on the sheet is the count everywhere: it goes on the listing, so each place is given the same one.
    const setQty = +qty > 0 && String(base.qty ?? "") !== String(qty);
    const l = setPrice || setEtsy || setQty || stale || Object.keys(setOpts).length ? await patchListingItem(base, cur => ({ ...cur, ...setOpts, ...(setPrice ? { [c.priceField]: String(price) } : {}), ...(setEtsy ? { price_etsy: String(etsyPrice) } : {}), ...(setQty ? { qty: String(qty) } : {}),
      ...(stale ? { platforms: { ...(cur.platforms || {}), etsy: { ...(cur.platforms?.etsy || {}), status: "expired" } } } : {}) })) : await latestListing(base);
    const miss = readiness(l, pkey, l.tags || []).filter(x => !x.ok && x.blocking).map(x => x.text === "Price set" ? "it has no price there" : x.text.charAt(0).toLowerCase() + x.text.slice(1));
    if (needsLocation(l) && !locationOf(l, stock) && !l.stock_exception) miss.push("it has no shelf place (link its stock card first)");
    if (miss.length) throw new Error(miss.join(", "));
    const flight = `${l.id}:${pkey}`;
    if (publishingNow.current.has(flight)) throw new Error("already publishing");
    publishingNow.current.add(flight);
    try {
      const res = await handlePublish(ensureListingOrderId(l), pkey, { syncOnly: false, allowCreate: true, ...(pkey === "store" && (setPrice || +qty > 0) ? { storeOverride: [setPrice && "price", +qty > 0 && "qty"].filter(Boolean) } : {}) });
      return { queued: !!res?.queued, warning: res?.variationsWarning || res?.fieldsWarning || res?.warning || "" };
    } finally { publishingNow.current.delete(flight); }
  };
  /* "Don't renew, it's sold", from the Renew tab: the piece is shown as Sold on
     eartheditions.co. One the site already has is marked there. One it doesn't
     is put up hidden from the ERP's copy (or, with none, from what Etsy holds)
     and marked Sold straight after, so it is never on sale there. updated_at
     is left alone, for the same reason as linking a stock card. */
  const soldFromQueue = async row => {
    const base = await erpFromQueue(row);
    let { product_id: pid, url = "" } = base.platforms?.store || {};
    // What the site showed before, so bringing it back from Done can put it back: on sale, hidden, or not there at all.
    let was = "new";
    if (pid) was = (await loadStoreProduct(base.id).catch(() => null))?.status || base.platforms?.store?.status || "hidden";
    else ({ product_id: pid, url } = await publishListingToStore(base, { syncOnly: true }));
    await markStoreSold(pid);
    await patchListingItem(base, cur => ({ ...cur, platforms: { ...(cur.platforms || {}), store: { ...(cur.platforms?.store || {}), product_id: pid, url: url || cur.platforms?.store?.url || "", status: "sold", sold_by: "Renew tab", sold_by_at: new Date().toISOString() } } }));
    return { url, was };
  };
  /* A Sold taken back from the Renew tab's Done list: the piece on the site
     returns to what it was before (on sale; otherwise hidden, which is also
     where a piece put there only to be shown as Sold goes). One that was
     already Sold before the Renew tab touched it is left alone. */
  const unsoldFromQueue = async (row, was = "") => {
    const mine = l => String(l.platforms?.etsy?.listing_id || "") === String(row.id);
    // The saved copy, when this screen's has no store product on it yet (it was put there a moment ago).
    let base = listings.find(mine);
    if (!base?.platforms?.store?.product_id) base = ((await loadKFresh(LIST_KEY).catch(() => null)) || []).find(mine) || base;
    const pid = base?.platforms?.store?.product_id;
    if (!pid) throw new Error("the ERP has no store product for it");
    if (was === "sold") return "sold";
    const to = was === "active" ? "active" : "hidden";
    await unsellStoreProduct(pid, to);
    await patchListingItem(base, cur => ({ ...cur, platforms: { ...(cur.platforms || {}), store: { ...(cur.platforms?.store || {}), status: to, sold_by: "", sold_by_at: "" } } }));
    return to;
  };
  /* The stock card made or changed in the Renew tab's stock step. A new one
     takes what the team typed (stone, shape, how many, the box) and the
     listing's photo, in the stock screen's own SKU pattern, and is tied to
     the listing at once. An edit keeps everything else on the card. */
  const saveStockFromQueue = async (row, f, editId = "") => {
    const at = new Date().toISOString(), clean = v => String(v ?? "").trim();
    let card;
    if (editId) {
      const was = stock.find(x => x.id === editId);
      if (!was) throw new Error("that stock card no longer exists");
      card = { ...was, material: clean(f.material) || was.material, shape: clean(f.shape), qty: clean(f.qty), unit: f.unit || was.unit || "pcs",
        qty2: clean(f.qty2), unit2: f.unit2 || was.unit2 || "kg", location: clean(f.location), updatedAt: at };
    } else {
      if (!clean(f.material)) throw new Error("type the stone's name");
      const three = v => String(v || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 3).padEnd(3, "X");
      const prefix = `${three(f.material)}-${three(f.shape)}`;
      const sku = `${prefix}-${String(stock.filter(x => String(x.sku || "").startsWith(prefix)).length + 1).padStart(3, "0")}`;
      const photo = row.img ? String(row.img).replace(/\/il_\d+x\d+\./, "/il_570xN.") : "";
      card = {
        id: uid(), material: clean(f.material), shape: clean(f.shape), origin: "", size: "", grade: "", hsn: "7103",
        qty: clean(f.qty) || "1", unit: f.unit || "pcs", qty2: clean(f.qty2), unit2: f.unit2 || "kg", weightGm: "", costPrice: "", listPrice: "",
        location: clean(f.location), market: [], productType: "", photographed: !!photo, postedShopify: false, postedWix: false, postedEtsy: false,
        photo, photos: photo ? [photo] : [], video: "", notes: `Made from Etsy listing ${row.id}`, addedDate: at.slice(0, 10), source: "listing",
        sku, vendor: "", vendorId: "", region: "India", files: [], createdAt: at, updatedAt: at,
      };
    }
    const next = await upsertItemK(STK_KEY, card, { prepend: !editId });
    if (Array.isArray(next) && next.length) { setStock(next); window.dispatchEvent(new CustomEvent("ng-stock-updated", { detail: next })); }
    // A new card, or one that moved box: the listing follows it.
    if (!editId || clean(stock.find(x => x.id === editId)?.location) !== card.location) await linkStockFromQueue(row, card);
    return card;
  };

  const removeListingItem = async id => {
    const next = await deleteItemK(LIST_KEY, id);
    if (Array.isArray(next)) setListings(next);
    return next;
  };

  const latestListing = async listing => {
    const fresh = await loadKFresh(LIST_KEY).catch(() => null);
    return (Array.isArray(fresh) ? fresh.find(l => l.id === listing.id) : null) || listing;
  };

  /* One read-change-write per piece at a time. A save syncs every platform
     at once, and each wrote the whole piece back from the copy it had read:
     the last to finish wiped what the others had just recorded. On 16 Nov the
     Atyahara sync of Rhodochrosite spheres finished after the EarthEditions
     publish and erased the new EE draft's id, so the ERP never knew it. */
  const listingLocks = useRef(new Map());
  const patchListingItem = (listing, patch) => {
    const key = listing.id;
    const prev = listingLocks.current.get(key) || Promise.resolve();
    const run = prev.catch(() => {}).then(async () => {
      const base = await latestListing(listing);
      const updated = patch(base);
      await saveListingItem(updated, { prepend: false });
      // Its stock card says so too: on Etsy / eBay, photographed (src/stockMarks.js). Never holds the save up.
      markStockFromListing(updated).catch(() => {});
      return updated;
    });
    listingLocks.current.set(key, run);
    run.finally(() => { if (listingLocks.current.get(key) === run) listingLocks.current.delete(key); }).catch(() => {});
    return run;
  };

  const saveOrderItem = async (order, opts = {}) => {
    const next = await upsertItemK(ORDERS_KEY, order, opts);
    if (Array.isArray(next)) setOrders(next);
    return next;
  };

  /* save */
  /* liveKeys: the platforms Sir ticked, one by one, to go on sale now in the
     listing steps' Publish sheet. Nothing else ever goes live from a save —
     "live" without them publishes nowhere. On 16 Nov "Publish all live" with
     the Etsy queue picked put Rosetta Jasper on sale on eartheditions.co at
     once: the queue question only ever governed Etsy. */
  // skipKeys: platforms the piece is linked to but unticked in the listing steps — not touched by this save.
  /* An expired Etsy listing put back on sale, the way the Renew tab does it
     (state → active): Etsy charges its $0.20 fee. Only ever called for a tick
     the person set on the merge's Update page. Etsy can answer with an error
     and still renew it, so what the listing is afterwards settles it. */
  const renewOnEtsy = async listing => {
    const id = listing.platforms?.etsy?.listing_id;
    if (!id) throw new Error("it has no Etsy listing");
    const tok = await getEtsyToken();
    const headers = { "Content-Type": "application/json", ...(tok ? { "X-Etsy-Token": tok } : {}) };
    let err = "";
    try {
      const r = await fetch(`/api/etsy?action=update_listing&listing_id=${id}`, { method: "POST", cache: "no-store", headers, body: JSON.stringify({ state: "active" }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || d.error) err = d.error || `Etsy didn't answer (${r.status})`;
    } catch (e) { err = e.message || "no answer from Etsy"; }
    if (err) {
      const r = await fetch(`/api/etsy?action=renewal_listing&listing_id=${id}&_=${Date.now()}`, { headers: tok ? { "X-Etsy-Token": tok } : {}, cache: "no-store" }).catch(() => null);
      const now = r ? await r.json().catch(() => ({})) : {};
      if (String(now.listing?.state || "").toLowerCase() !== "active") throw new Error(err);
    }
    await patchListingItem(listing, current => ({ ...current, platforms: { ...current.platforms, etsy: { ...current.platforms?.etsy, status: "active", renewed_at: new Date().toISOString() } }, updated_at: new Date().toISOString() }));
    /* The Renew tab's own record of a renewal (RenewalQueue's `record`), so the
       piece shows there under Renewed with today's date and who did it. */
    await upsertItemK(RENEWALS_KEY, { id: String(id), decision: "renewed", at: new Date().toISOString(), by: who, title: listing.title || "", from: "photos-merge",
      ...(+listing.price_etsy > 0 ? { price: Math.round(+listing.price_etsy) } : {}) }, { prepend: true })
      .catch(e => showToast(`⚠ It is renewed on Etsy, but the Renew tab couldn't note it: ${e.message}`, 9000));
  };
  /* forcePhotos: the photos changed on purpose (a reshoot merged onto this
     listing), so every place it is on takes the new set even when its own
     record says nothing changed (Sir, 20 Dec 2026: reshoot photos said sent
     but Etsy still had the old ones). */
  const handleSave = async (listing, publishTo = {}, { live = false, etsyNow = false, liveKeys = [], skipKeys = [], renewEtsy = false, forcePhotos = false } = {}) => {
    let savedListing = ensureListingOrderId(listing);
    if ((listing.images || []).some(isLocalMediaUrl) || isLocalMediaUrl(listing.video)) {
      showToast("Uploading listing media...");
      try {
        savedListing = await persistListingMedia(savedListing);
      } catch (e) {
        showToast(`⚠ Media upload failed: ${e.message}`, 8000);
        return;
      }
    }
    const exists = listings.find(l => l.id === listing.id);
    /* A reshoot brings a piece that's already on sale back to the top of New
       (refreshed_at). Only new photos or a new video count — a price, a
       renewal or a sync never does, nor reordering or removing photos. Its
       go-live date (live_at) stays as it was, so no "Just listed" story. */
    if (exists && Object.values(exists.platforms || {}).some(p => p?.status === "active")) {
      const had = new Set((exists.images || []).filter(u => typeof u === "string"));
      const newPhoto = (savedListing.images || []).some(u => typeof u === "string" && !had.has(u));
      const newVideo = !!savedListing.video && savedListing.video !== exists.video;
      if (newPhoto || newVideo) savedListing = { ...savedListing, refreshed_at: new Date().toISOString() };
    }
    try {
      await saveListingItem(savedListing, { prepend: !exists });
    } catch (e) {
      showToast(`⚠️ ${e.message}`, 8000);
      return;
    }
    // Photos put a piece onto this listing (embed.merge): it is told the listing took it.
    if (embed?.merge) embed.onSaved?.(savedListing);
    setShowForm(false); setEditing(null); setFormSteps(null); setFormPick(null);
    showToast(exists ? "✓ Listing updated" : "✓ Listing created");

    /* Quantity 0 means out of stock: it comes off sale everywhere, no sale
       recorded (Sir, 23 Dec 2026). It used to sync on, and every place took it
       as 1 and kept selling it. */
    if (exists && savedListing.type !== "unique" && String(savedListing.qty ?? "").trim() !== "" && +savedListing.qty === 0 && await handleOutOfStock(savedListing)) return;

    // Auto-sync any platform already linked (draft or active) + any newly checked ones
    const liveTargets = exists
      ? PLATFORMS.filter(p => {
          const pd = listing.platforms?.[p.key];
          if (!pd || pd.status === "deleted") return false;
          if (skipKeys.includes(p.key)) return false;
          // A retired shop (the old Earth Ed. Shopify) is never written to on a
          // save: its login is gone, and every save failed on it.
          if (p.legacy) return false;
          // Has a real listing ID on the platform
          if (isEtsyKey(p.key) && pd.listing_id) return true;
          if (p.key === "ebay" && pd.item_id) return true;
          if ((p.key === "shopify_aty" || p.key === "shopify_earth") && pd.product_id) return true;
          if (p.key === "trade" && pd.linked_only) return false;   // someone else's product: never written to
          if ((p.key === "trade" || p.key === "store") && pd.product_id) return true;
          return false;
        }).map(p => p.key)
      : [];
    // A trade product connected for reference is never written to, so it isn't a target.
    const goLive = k => live && liveKeys.includes(k);
    /* eBay has no drafts: making the item there IS listing it. So a save
       never makes one — only Publish on eBay does. */
    const ebayHeld = Object.entries(publishTo).some(([k, v]) => v && k === "ebay" && !goLive("ebay") && !listing.platforms?.ebay?.item_id);
    const newTargets  = Object.entries(publishTo).filter(([k, v]) => v && !(k === "trade" && tradeRefOnly(listing)) && !PLATFORMS.find(p => p.key === k)?.legacy
      && !(k === "ebay" && ebayHeld)).map(([k]) => k);
    const targets = [...new Set([...liveTargets, ...newTargets])];
    if (ebayHeld) showToast("eBay has no drafts, so saving doesn't list it there. Publish on eBay from the listing's last step when you're ready.", 9000);
    // Trade products that are this piece but weren't published from here.
    if (exists && !targets.includes("trade") && !skipKeys.includes("trade")) {
      refreshTradePhotos(savedListing)
        .then(n => { if (n) showToast(`✓ Photos updated on the trade site`); })
        .catch(e => console.warn("trade photo refresh:", e));
    }
    if (targets.length === 0) return;
    const liveNow = targets.filter(k => goLive(k) && newTargets.includes(k));
    showToast(liveNow.length ? `Listing on ${liveNow.map(k => PLATFORMS.find(p => p.key === k)?.label).join(", ")}…` : `Syncing to ${targets.map(k => PLATFORMS.find(p => p.key === k)?.label).join(", ")}…`);
    // A save only syncs, never activates — except the platforms ticked one by
    // one in the listing steps' Publish sheet.
    const results = await Promise.allSettled(targets.map(pkey =>
      goLive(pkey) && newTargets.includes(pkey)
        ? handlePublish(savedListing, pkey, { syncOnly: false, allowCreate: true, goLiveNow: etsyNow })
        : handlePublish(savedListing, pkey, { syncOnly: true, allowCreate: newTargets.includes(pkey), forcePhotos })
    ));
    const failed = results.filter(r => r.status === "rejected");
    if (renewEtsy) {
      const i = targets.indexOf("etsy");
      if (i >= 0 && results[i].status === "rejected") showToast(`⚠ Not renewed on Etsy, and no fee spent: the new photos didn't reach it (${results[i].reason?.message || "unknown error"}).`, 12000);
      else {
        try { await renewOnEtsy(savedListing); showToast("✓ Renewed on Etsy: back on sale for four months ($0.20)", 7000); }
        catch (e) { showToast(`⚠ Etsy didn't renew it: ${e.message}. Renew it from the Renew tab.`, 12000); }
      }
      embed?.onRenewed?.(savedListing);
    }
    // Published from the listing steps: show where it went, with a link to each.
    if (liveNow.length) {
      const fresh = (await loadKFresh(LIST_KEY).catch(() => null) || []).find(x => x.id === savedListing.id) || savedListing;
      setLiveSheet({ title: savedListing.title, image: (savedListing.images || [])[0],
        rows: targets.map((k, i) => {
          const q = results[i].status === "fulfilled" && results[i].value?.queued;
          return { key: k, ok: results[i].status === "fulfilled", error: results[i].reason?.message || "", url: q ? "" : linkOf(fresh, k).live || "",
            queued: q ? (results[i].value.goes_live ? whenLabel(results[i].value.goes_live) : "from the queue") : "" };
        }).filter(r => liveNow.includes(r.key)) });
    }
    if (failed.length === 0) {
      showToast(liveNow.length ? `✓ Published on ${liveNow.map(k => PLATFORMS.find(p => p.key === k)?.label).join(", ")}${targets.length > liveNow.length ? ` · drafts/updates on the rest` : ""}`
        : `✓ Synced to ${targets.map(k => PLATFORMS.find(p => p.key === k)?.label).join(", ")}`);
    } else {
      const errMsg = failed.map(r => r.reason?.message || "unknown error").join("; ");
      showToast(`⚠ ${errMsg}`, 8000);
    }
  };

  /* Grid edits: one price at a time, saved on the listing and pushed only to
     the platform it belongs to. A store price typed here beats an earlier hand
     edit in the store's own editor. */
  const linkedTo = (l, pkey) => {
    const pd = l.platforms?.[pkey];
    if (!pd || pd.status === "deleted" || pd.linked_only) return false;
    if (pkey === "etsy" || pkey === "etsy_ee") return !!pd.listing_id;
    if (pkey === "ebay") return !!pd.item_id;
    return !!pd.product_id;
  };
  const PRICE_SYNC = { price_store: ["store"], price_store_inr: ["store"], price_etsy: ["etsy", "etsy_ee", "store"], price_ebay: ["ebay"],
    price_shopify_earth: ["shopify_earth"], price_shopify_aty: ["shopify_aty"], price_trade: ["trade"] };
  const quickPrice = async (listing, field, value) => {
    const current = listings.find(x => x.id === listing.id) || listing;
    const next = { ...current, [field]: value, updated_at: new Date().toISOString() };
    await saveListingItem(next);
    const targets = (PRICE_SYNC[field] || []).filter(k => linkedTo(next, k))
      // The store follows the Etsy price only while it has no price of its own.
      .filter(k => !(field === "price_etsy" && k === "store" && (+next.price_store || +next.price_store_inr)));
    const storeOverride = field === "price_store" ? ["price"] : field === "price_store_inr" ? ["price_inr"] : [];
    for (const k of targets) await handlePublish(next, k, { syncOnly: true, allowCreate: false, storeOverride });
    showToast(targets.length ? `✓ Price saved and updated on ${targets.map(k => PLATFORMS.find(p => p.key === k)?.label).join(" & ")}` : "✓ Price saved");
  };
  // Selected cards: every price they have, up or down by a percentage.
  const bulkPrice = async sel => {
    const pct = parseFloat(prompt(`Change the prices of ${sel.length} listings by what percent? (e.g. 10 or -15)`) || "");
    if (!isFinite(pct) || !pct) return;
    const f = v => +v > 0 ? Math.round(+v * (1 + pct / 100)) : v;
    if (!confirm(`${pct > 0 ? "Raise" : "Lower"} Etsy and store prices on ${sel.length} listings by ${Math.abs(pct)}% and update the live platforms?`)) return;
    let n = 0;
    for (const l of sel) {
      const next = { ...l, price_etsy: f(l.price_etsy), price_store: f(l.price_store), price_store_inr: f(l.price_store_inr), updated_at: new Date().toISOString() };
      await saveListingItem(next);
      for (const k of ["etsy", "etsy_ee", "store"].filter(k => linkedTo(next, k))) {
        try { await handlePublish(next, k, { syncOnly: true, allowCreate: false, storeOverride: ["price", "price_inr"] }); } catch (e) { console.warn(k, e); }
      }
      showToast(`Updating prices… ${++n}/${sel.length}`);
    }
    showToast(`✓ ${sel.length} listings repriced`);
  };

  /* Price & post (the grid's bulk window): each selected piece gets the prices
     typed for it, then goes live on the platforms ticked. Platforms it's already
     live on (ticked or not) just take the new prices — the quick path, no
     re-post. A failure on one piece says which and the rest carry on.

     Three pieces go at once: each save is its own row on the server, so they
     don't trip over each other. A piece's own platforms still go one after
     another (each writes back onto that listing), and a first post to the
     trade site — which stops to ask how it's sold — waits its turn behind any
     other, so two of those questions never open at once. */
  const bulkPricePost = async (rows, post, onStep) => {
    const newOnEtsy = ["etsy", "etsy_ee"].filter(k => post.includes(k)).reduce((n, k) => n + rows.filter(r => r.l.platforms?.[k]?.status !== "active").length, 0);
    const queueOn = newOnEtsy > 0 && (await loadQueueSettings()).on;
    if (newOnEtsy && !confirm(queueOn
      ? `Put ${newOnEtsy} listing${newOnEtsy === 1 ? "" : "s"} on Etsy?\n\nNew ones upload as drafts now and go live a few a day from the Etsy queue. Etsy charges $0.20 each when they go live.`
      : `Put ${newOnEtsy} listing${newOnEtsy === 1 ? "" : "s"} live on Etsy?\n\nEtsy charges $0.20 each.`)) return null;
    const isLive = (l, k) => linkedTo(l, k) && (k === "trade" ? !!tradeMap?.[l.id]?.live : l.platforms?.[k]?.status === "active");
    const plan = rows.map(({ l, prices }) => {
      const current = listings.find(x => x.id === l.id) || l;
      const ks = [...new Set([...post, ...["etsy", "etsy_ee", "store", "trade"].filter(k => linkedTo(current, k))])];
      return { l, prices, current, steps: ks.map(k => ({ k, quick: isLive(current, k) || !post.includes(k) })) };
    });
    const total = plan.reduce((n, p) => n + 1 + p.steps.length, 0);
    let done = 0, pieces = 0, asking = Promise.resolve();
    const tick = () => onStep?.(pieces, `${++done} of ${total} updates`);
    const failed = [];
    const one = async ({ l, prices, current, steps }) => {
      const next = { ...current, ...prices, updated_at: new Date().toISOString() };
      try { await saveListingItem(next); } catch (e) { failed.push(`${l.title}: ${e.message}`); done += steps.length; tick(); return; }
      tick();
      for (const { k, quick } of steps) {
        const label = PLATFORMS.find(p => p.key === k)?.label || k;
        try {
          if (quick) await handlePublish(next, k, { syncOnly: true, allowCreate: false, storeOverride: ["price", "price_inr"] });
          else if (k !== "trade") await handlePublish(next, k, { storeOverride: ["price", "price_inr"] });
          else { const go = asking.then(() => handlePublish(next, k)); asking = go.catch(() => {}); await go; }
        } catch (e) { (post.includes(k) ? failed.push(`${l.title} — ${label}: ${e.message}`) : console.warn(k, e)); }
        tick();
      }
      pieces++;
    };
    const queue = [...plan];
    await Promise.all(Array.from({ length: Math.min(3, queue.length) }, async () => { while (queue.length) await one(queue.shift()); }));
    onStep?.(pieces, "");
    showToast(failed.length ? `⚠ ${rows.length - failed.length} done — ${failed.length} problem${failed.length === 1 ? "" : "s"}` : `✓ ${rows.length} priced${post.length ? " and posted" : ""}`);
    return { failed };
  };

  /* Post to trade site (the grid's bulk window): each row carries its trade
     price, how it's sold (kilo / piece / lot, pieces per kilo) and origin, so
     no question pops up per piece. Saved onto the listing first (the steps
     read trade_ask and origin next time), then written to the trade site.
     Three at a time, like Price & post. */
  const bulkTradePost = async (rows, onStep) => {
    const failed = []; let done = 0, ok = 0;
    const one = async ({ l, price, ask, link }) => {
      const current = listings.find(x => x.id === l.id) || l;
      /* Already on the trade site as another product (a per-kilo lot made on
         the site): connect it the way "Connect" on the listing does. The
         listing never writes to it. */
      if (link) {
        try {
          await saveListingItem({ ...current, platforms: { ...(current.platforms || {}), trade: { product_id: link.id, status: link.live ? "active" : "draft", url: `https://trade.eartheditions.co/p/${link.id}`, linked_only: true, connected_at: new Date().toISOString() } }, updated_at: new Date().toISOString() });
          ok++;
        } catch (e) { failed.push(`${l.title}: ${e.message}`); }
        onStep?.(++done); return;
      }
      const next = { ...current, ...(price > 0 ? { price_trade: price } : {}), origin: ask.origin || current.origin || "",
        trade_ask: { unit: ask.unit, pieces: ask.pieces ? String(ask.pieces) : "", pieces_max: ask.pieces_max ? String(ask.pieces_max) : "" },
        updated_at: new Date().toISOString() };
      try { await saveListingItem(next); await handlePublish(next, "trade", { tradeAsk: ask }); ok++; }
      catch (e) { failed.push(`${l.title}: ${e.message}`); }
      onStep?.(++done);
    };
    const queue = rows.filter(r => !tradeRefOnly(r.l));
    const skipped = rows.length - queue.length;
    if (skipped) failed.push(`${skipped} piece${skipped === 1 ? " is" : "s are"} connected to a separate trade product — change ${skipped === 1 ? "it" : "them"} on the trade site`);
    await Promise.all(Array.from({ length: Math.min(3, queue.length) }, async () => { while (queue.length) await one(queue.shift()); }));
    refreshTradeFacts();
    showToast(failed.length ? `⚠ ${ok} done — ${rows.length - ok} not` : `✓ ${ok} on the trade site`);
    return { failed };
  };

  /* Where a piece sits. Each move is logged on the listing. */
  const setListingLocation = async (listing, place) => {
    const current = listings.find(x => x.id === listing.id) || listing;
    await saveListingItem(withLocationLog({ ...current, officeLocation: place, updated_at: now() }, current.officeLocation, who));
    showToast(place ? `📍 ${place}` : "Location cleared");
  };
  /* "Top of New": the same as a reshoot, by hand. refreshed_at on the
     listing, and on its store product without a full sync. */
  const bulkTopOfNew = async sel => {
    const at = new Date().toISOString();
    // One batched write for every piece, each merged onto its latest row.
    const fresh = await loadKFresh(LIST_KEY).catch(() => null);
    const byId = new Map((Array.isArray(fresh) ? fresh : listings).map(x => [x.id, x]));
    const patched = sel.map(l => ({ ...(byId.get(l.id) || l), refreshed_at: at }));
    try {
      const next = await upsertItemsK(LIST_KEY, patched, { prepend: false });
      if (Array.isArray(next)) setListings(next);
    } catch (e) { showToast(`⚠ ${e.message}`, 8000); return false; }
    const onStore = patched.filter(l => l.platforms?.store?.product_id && l.platforms.store.status === "active");
    const res = await Promise.allSettled(onStore.map(l => markStoreRefreshed(l.platforms.store.product_id, at)));
    const fails = res.filter(r => r.status === "rejected").length;
    showToast(fails ? `⚠ ${patched.length} moved to the top of Newest; ${fails} didn't update on eartheditions.co` : `✓ ${patched.length} brought to the top of New${onStore.length ? ` (${onStore.length} on eartheditions.co)` : ""}`, 6000);
    return true;
  };

  const bulkMove = async sel => {
    const place = (prompt(`Move ${sel.length} piece${sel.length === 1 ? "" : "s"} to which location?`) || "").trim();
    if (!place) return;
    for (const l of sel) {
      const current = listings.find(x => x.id === l.id) || l;
      await saveListingItem(withLocationLog({ ...current, officeLocation: place, updated_at: now() }, current.officeLocation, who));
    }
    showToast(`📍 ${sel.length} moved to ${place}`);
  };

  /* delete */
  /* Where a piece still stands on each platform, for anything that has to take
     it down. A platform it was never on, or was already removed from, is not
     something to go asking the platform about. */
  const liveTargets = l => PLATFORMS.filter(p => {
    const ps = l?.platforms?.[p.key];
    return ps && ps.status && ps.status !== "deleted"
      && (ps.listing_id || ps.product_id || ps.item_id);
  });

  /* Take a piece down everywhere, then forget it here.

     The order is the whole point. Removing the ERP row first — or regardless —
     leaves anything that refused to come down still on sale with nothing
     tracking it and no route back to it: the listing is gone from the only
     place that knew its platform ids. So the ERP row goes last, and only if
     every platform has actually let go. A piece that half-deletes stays whole
     here, and says what refused.

     On Etsy, eBay and Shopify this really is a delete. On our own two sites it
     takes the piece off sale rather than dropping the row, because a sold piece
     keeps its row for the order that bought it — hideStoreProduct refuses a
     sold product for exactly that reason. Off the shop either way. */
  const removeEverywhere = async listing => {
    const failed = [];
    for (const p of liveTargets(listing)) {
      try { await handleUnpublish(listing, p.key); }
      catch (e) { failed.push(`${p.label}: ${e.message}`); }
    }
    if (failed.length) return { ok: false, failed };
    await removeListingItem(listing.id);
    return { ok: true, failed: [] };
  };

  /* Deleting several at once, each one taken off every platform first. */
  const handleBulkDelete = async rows => {
    const picked = rows.filter(r => r?.id);
    if (!picked.length) return;
    const onSale = picked.filter(r => liveTargets(r).length);
    const where = [...new Set(picked.flatMap(r => liveTargets(r).map(p => p.label)))];
    const warn = onSale.length
      ? `\n\n${onSale.length} of them ${onSale.length === 1 ? "is" : "are"} still listed on ${where.join(", ")}. Those will be taken down there as well — on Etsy and eBay that is a real delete, and relisting later costs the listing fee again and starts over with no views or favourites.`
      : "";
    if (!confirm(`Delete ${picked.length} listing${picked.length === 1 ? "" : "s"} everywhere?${warn}\n\nThis cannot be undone.`)) return;

    let gone = 0;
    const stuck = [];
    for (const [i, l] of picked.entries()) {
      if (picked.length > 3) showToast(`Deleting ${i + 1} of ${picked.length}…`, 60000);
      try {
        const r = await removeEverywhere(l);
        if (r.ok) gone++;
        else stuck.push(`${l.title || l.id} — ${r.failed.join("; ")}`);
      } catch (e) { stuck.push(`${l.title || l.id} — ${e.message}`); }
    }
    showToast(stuck.length
      ? `Deleted ${gone}. ${stuck.length} still ${stuck.length === 1 ? "stands" : "stand"}: ${stuck.slice(0, 2).join(" · ")}${stuck.length > 2 ? ` and ${stuck.length - 2} more` : ""}`
      : `Deleted ${gone} listing${gone === 1 ? "" : "s"} everywhere`, stuck.length ? 12000 : 4000);
  };

  const handleDelete = async id => {
    const l = listings.find(x => x.id === id);
    if (!l) return;
    const where = liveTargets(l).map(p => p.label);
    const warn = where.length
      ? `\n\nIt will be taken down from ${where.join(", ")} too. On Etsy and eBay that is a real delete — relisting later costs the listing fee again.`
      : "";
    if (!confirm(`Delete this listing everywhere?${warn}\n\nThis cannot be undone.`)) return;
    const r = await removeEverywhere(l);
    showToast(r.ok ? "Deleted everywhere" : `⚠ Still listed — ${r.failed.join("; ")}`, r.ok ? 4000 : 12000);
  };

  // Earth Editions Shopify creds are stored in the shared app data (set up via
  // Image Library / the Earth tab), NOT in Vercel env vars. Attach them to the
  // listing so the API uses them instead of the (unset) SHOPIFY_EARTH_* env vars.
  const withShopifyCreds = async (listing, storeKey) => {
    if (storeKey !== "earth" && storeKey !== "atyahara") return listing;
    // Per-store creds ONLY. Earth must never fall back to the shared legacy slot
    // (ng-shopify-creds-v1) — it now holds Atyahara's OAuth token, and embedding it
    // made Earth publishes land in the Atyahara store. Atyahara may use that slot (its
    // own OAuth token lives there); otherwise both fall through to the store's env creds.
    const c = (await loadK(`ng-shopify-creds-${storeKey}`)) || (storeKey === "atyahara" ? await loadK("ng-shopify-creds-v1") : null);
    if (c?.store && c?.token) return { ...listing, shopify_store: c.store, shopify_token: c.token };
    return listing;
  };

  /* What Etsy will show as blank if this goes out as it stands. Etsy doesn't
     reject an under-filled listing — it accepts it and then offers the seller
     AI guesses for the empty boxes, which is how geodes reached the shop with
     no tags, no materials and no size. */
  const etsyGaps = listing => {
    const gaps = [];
    if (!(listing.tags || []).length)          gaps.push("Tags — Etsy allows 13 and drives search off them");
    if (!String(listing.material || "").trim()) gaps.push("Material / stone");
    const hasDims = ["width", "height", "depth"].some(k => parseFloat(listing[k]) > 0)
      || /\d/.test(String(listing.size || ""));
    if (!hasDims)                               gaps.push("Dimensions (width / height / depth)");
    if (!String(listing.weight || "").trim())   gaps.push("Weight");
    return gaps;
  };

  /* publish — syncOnly=true means update fields only, never activate */
  /* One publish per listing and platform at a time, whichever button or save
     started it. A second that starts while the first is still out — a save
     right after a Publish in the listing steps, a tap on another device's
     open copy here — waits for it, then reads the id it got and updates that
     listing; before, both went out with no id and each made its own. */
  const publishChain = useRef(new Map());
  const handlePublish = (listing, pkey, opts = {}) => {
    const k = `${listing.id}:${pkey}`;
    const prev = publishChain.current.get(k) || Promise.resolve();
    const run = prev.catch(() => {}).then(() => handlePublishNow(listing, pkey, opts));
    publishChain.current.set(k, run);
    run.finally(() => { if (publishChain.current.get(k) === run) publishChain.current.delete(k); }).catch(() => {});
    return run;
  };
  const handlePublishNow = async (listing, pkey, { syncOnly = false, allowCreate = !syncOnly, storeOverride = [], forcePhotos = false, goLiveNow = false, tradeAsk = null } = {}) => {
    // A first post never goes out under a note for a title. Price and photo syncs of what is already up are left alone.
    if (!syncOnly && listing.platforms?.[pkey]?.status !== "active") { const badT = badRetailTitle(listing, [pkey]); if (badT) throw new Error(`its title “${badT.title.slice(0, 60)}” isn't ready: ${badT.why}`); }
    /* What says "this already exists over there" is the platform's own id, and
       it is written onto the stored listing at the END of this function. Anything
       holding an older copy of the listing — a form opened before the last
       publish, or a run where something threw after the marketplace had already
       made the thing — sends no id, and the platform is then correctly told to
       create. That is how one piece ends up as three Etsy drafts.

       So the ids are read back from the stored listing first, and they win over
       whatever the caller is carrying: an id is a fact about the platform, not
       an edit someone made in the form. */
    try {
      const stored = (await loadKFresh(LIST_KEY).catch(() => null) || []).find(x => x && x.id === listing.id);
      if (stored?.platforms) {
        const ID_KEYS = ["listing_id", "item_id", "product_id"];
        const merged = { ...(listing.platforms || {}) };
        for (const [k, sp] of Object.entries(stored.platforms)) {
          if (!sp) continue;
          const ids = Object.fromEntries(ID_KEYS.filter(f => sp[f]).map(f => [f, sp[f]]));
          if (Object.keys(ids).length) merged[k] = { ...(merged[k] || {}), ...ids };
        }
        listing = { ...listing, platforms: merged };
      }
    } catch (e) { console.warn("publish: could not re-read platform ids", e); }
    // Empty Etsy fields (tags, material, size, weight) no longer stop a publish
    // to ask: Etsy leaves them blank, and they can be filled in later.
    if ((pkey === "etsy" || pkey === "etsy_ee") && allowCreate && !listing.platforms?.[pkey]?.listing_id) {
      const gaps = etsyGaps(listing);
      if (gaps.length) console.info("Etsy publish with empty fields:", gaps.join(", "));
    }
    // Apply per-platform title/description overrides into _ai so the API picks them up
    const ai = { ...(listing._ai || {}) };
    if (pkey === "etsy" || pkey === "etsy_ee") {
      if (listing.etsy_title)       ai.etsy_title       = listing.etsy_title;
      if (listing.etsy_description) ai.etsy_description = listing.etsy_description;
    } else if (pkey === "shopify_aty" || pkey === "shopify_earth") {
      if (listing.shopify_title)       ai.shopify_title       = listing.shopify_title;
      if (listing.shopify_description) {
        // Shopify body_html is HTML, so a plain-text override (e.g. the AI-filled
        // "Pieces / Location / Size" block) loses its line breaks. Convert newlines
        // to <br> when the text isn't already HTML.
        const d = listing.shopify_description;
        ai.shopify_description = /<[a-z][\s\S]*>/i.test(d) ? d : d.replace(/\r?\n/g, "<br>\n");
      }
    }
    listing = ensureListingOrderId({ ...listing, _ai: ai });

    /* A new piece for Etsy goes up as a draft and waits in the Etsy queue
       (src/etsyQueue.jsx), which puts it live at the next free slot — unless
       it's asked for now, or the queue is switched off. A renewal, or one
       that's live already, never waits. */
    const queueIt = isEtsyKey(pkey) && !syncOnly && !goLiveNow && queuesOnEtsy(listing, pkey) && (await loadQueueSettings()).on;

    let result;

    if (pkey === "trade" && tradeRefOnly(listing)) throw new Error("This listing is connected to a separate trade product. Change it on the trade site, or unlink it first.");
    if (pkey === "trade") {
      // Straight into the trade site's table — no marketplace API in between.
      // Going onto the site for the first time: ask how it's sold and where it's from.
      // The bulk trade window answers the question for every piece up front.
      let ask = tradeAsk;
      if (!ask && !syncOnly) {
        const t = (await refreshTradeFacts())[listing.id];
        // Answered already in the listing steps: no need to ask again.
        const given = listing.trade_ask?.unit ? {
          unit: listing.trade_ask.unit, origin: String(listing.origin || "").trim(),
          pieces: ["piece", "ct"].includes(listing.trade_ask.unit) ? null : (+listing.trade_ask.pieces || null),
          pieces_max: ["piece", "ct"].includes(listing.trade_ask.unit) ? null : (+listing.trade_ask.pieces_max && +listing.trade_ask.pieces_max !== +listing.trade_ask.pieces ? +listing.trade_ask.pieces_max : null),
        } : null;
        if (!t?.live && given) ask = given;
        else if (!t?.live) {
          const g = tradeGuess(listing);
          // No count yet: start from the shape's usual pieces per kilo.
          const d = !t?.pieces && !g.pieces ? defaultPieces(listing) : null;
          ask = await askTrade(listing, {
            // A stone counted in carats on its stock card is sold by the carat (Sir, 11 Dec: Golden Sapphire went up "/ kg").
            unit: t?.unit || (String(stock.find(c => c.id === listing.linked_stock_id)?.unit || "").toLowerCase() === "ct" ? "ct" : defaultUnit(listing)),
            pieces: t?.pieces ? String(t.pieces) : g.pieces || (d ? String(d.pieces) : ""),
            pieces_max: t?.pieces_max ? String(t.pieces_max) : g.pieces ? g.pieces_max : d ? String(d.pieces_max) : "",
            origin: t?.origin || g.origin,
          });
          if (!ask) throw new Error("Not posted — cancelled");
        }
      }
      result = await publishListingToTrade(listing, { syncOnly, ask });
      refreshTradeFacts();
    } else if (pkey === "store") {
      // eartheditions.co: price in USD, converted from Etsy's rupees unless set.
      // A title or description set for Earth Editions here beats a hand edit in the store's editor.
      const own = [listing.store_title?.trim() && "title", listing.store_description?.trim() && "description"].filter(Boolean);
      result = await publishListingToStore(listing, { syncOnly, override: [...storeOverride, ...own] });
      refreshStoreFacts();
    } else if (pkey === "ebay") {
      // eBay — call ebay.js directly
      const existingItemId = listing.platforms?.ebay?.item_id;
      // eBay has no drafts — creating the item puts it on sale — so only a publish makes one.
      if (syncOnly && !existingItemId) throw new Error(allowCreate ? "eBay has no drafts, so it isn't listed there from a save. Use Publish on eBay when you're ready." : "Skipped eBay sync: no existing eBay item ID");
      const r = await fetchRetry("/api/ebay?action=publish_listing", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          // eBay cuts titles at 80 characters; its own title comes first.
          title:        titleFor(listing, "ebay"),
          description:  listing.ebay_description || listing._ai?.etsy_description || listing.description || listing.title,
          price:        listing.price_ebay,
          quantity:     listing.qty || 1,
          images:       listing.images || [],
          video:        listing.video || "",
          // The video eBay already has for this clip, if a publish uploaded it.
          videoId:      listing.video && listing.platforms?.ebay?.video_src === listing.video ? listing.platforms.ebay.video_id || null : null,
          sku:          listingMarketplaceSku(listing),
          syncOnly,
          allowCreate,
          conditionId:  listing.conditionId || "1000",
          shippingCost: +withEbayShipDefaults(listing).shippingCost || 0,
          shippingService: withEbayShipDefaults(listing).ebay_ship_service || "standard",
          expeditedCost: (withEbayShipDefaults(listing).ebay_ship_service || "standard") !== "expedited" && +withEbayShipDefaults(listing).ebay_expedited_cost > 0 ? +withEbayShipDefaults(listing).ebay_expedited_cost : null,
          // ebay.js turns these into item specifics (mineral, origin, weight, size).
          specifics:    { material: listing.material, origin: listing.origin, shape: listing.shape, weight: listing.weight,
                          width: listing.width, height: listing.height, depth: listing.depth, dim_unit: listing.dim_unit, size: listing.size },
          /* The options a buyer picks (Pendant / Pendulum) go up as eBay
             variations. An option priced apart on Etsy keeps the same ratio
             to the eBay price; its own stock, if set, is its quantity. */
          variations: (listing.variations || []).filter(v => v?.name && (v.options || []).some(o => String(o.label || "").trim())).map(v => ({
            name: v.name,
            options: (v.options || []).filter(o => String(o.label || "").trim()).map(o => ({
              label: o.label,
              price: v.perVariantPricing && +o.price_etsy > 0 && +listing.price_etsy > 0 && +listing.price_ebay > 0
                ? Math.round(+listing.price_ebay * (+o.price_etsy / +listing.price_etsy) * 100) / 100 : "",
              qty: v.perVariantPricing ? o.qty : "",
            })),
          })),
          ...(existingItemId ? { itemId: existingItemId } : {}),
        }),
      });
      // Vercel answers a function that died or ran out of time with a page, not JSON.
      let d = await lmJson(r);
      /* eBay refused a second listing of the same piece and named the live one
         (an earlier publish made it, but its answer never reached the ERP):
         that listing is this piece's, so it's linked rather than failing. */
      if (!d.ok && d.duplicateOf) {
        showToast(`eBay already had this piece live as item ${d.duplicateOf} — linked it to this listing`, 9000);
        d = { ok: true, itemId: d.duplicateOf, url: `https://www.ebay.com/itm/${d.duplicateOf}`, linkedExisting: true };
      }
      if (!d.ok) throw new Error(d.error || "eBay publish failed");
      if (d.videoWarning) showToast(`⚠ eBay video: ${d.videoWarning}`);
      if (d.variationsWarning && !syncOnly) showToast(`⚠ eBay options: ${d.variationsWarning}`);
      result = { item_id: d.itemId, url: d.url || `https://www.ebay.com/itm/${d.itemId}`,
        ...(d.video_id ? { video_id: d.video_id, video_src: d.video_src, video_live: !!d.video_live } : {}) };
    } else {
      let action, storeKey, etsyShop;
      if (pkey === "etsy")             { action = "publish_etsy"; }
      else if (pkey === "etsy_ee")     { action = "publish_etsy"; etsyShop = "earth"; }
      else if (pkey === "shopify_aty") { action = "publish_shopify"; storeKey = "atyahara"; }
      else if (pkey === "shopify_earth"){ action = "publish_shopify"; storeKey = "earth"; }
      else throw new Error(`Platform ${pkey} not supported`);

      const r = await fetchRetry("/api/listing-manager", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, listing: await withShopifyCreds({ ...listing, sku: listingMarketplaceSku(listing) }, storeKey), store_key: storeKey, etsy_shop: etsyShop, sync_only: syncOnly || queueIt, allow_create: allowCreate || queueIt, force_photos: forcePhotos }),
      });
      const d = await lmJson(r);
      /* A failure can come after the listing was made (Etsy kept it a draft):
         its id is kept even so, so pressing Publish again finishes that one
         instead of making another. */
      if (!d.ok) {
        const made = d.result?.listing_id || d.result?.product_id;
        if (made) await patchListingItem(listing, current => ({ ...current, platforms: { ...current.platforms, [pkey]: { ...current.platforms?.[pkey], ...d.result, status: d.result.status || "draft" } }, updated_at: now() }));
        throw new Error(d.error || "Publishing failed");
      }
      result = queueIt ? { ...d.result, status: "draft", queued_at: now() } : d.result;
      if (listing.video && result?.videoErr) showToast(`⚠ ${storeKey === "atyahara" ? "Atyahara" : "Earth Ed."} video: ${result.videoErr}`);
      // Etsy takes the listing and then keeps whichever tags it liked. The API
      // reads them back, so say so rather than showing a plain ✓.
      if (result?.tagsWarning)   showToast(`⚠ ${result.tagsWarning}`);
      if (result?.photosWarning) showToast(`⚠ ${result.photosWarning}`, 9000);
      if (result?.fieldsWarning) showToast(`⚠ ${result.fieldsWarning}`, 9000);
      // ⭐ Deal-on-publish: drop the just-published product into the store's Deals
      // collection and start its remind-to-delete timer.
      if (listing._dealOnPublish && result?.product_id && (storeKey === "earth" || storeKey === "atyahara")) {
        try {
          const creds = (await loadK(storeKey === "atyahara" ? "ng-shopify-creds-atyahara" : "ng-shopify-creds-earth").catch(() => null)) || null;
          const dr = await fetch("/api/shopify", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "add_to_deals", store_key: storeKey, product_ids: [String(result.product_id)], ...(creds?.store && creds?.token ? { shopStore: creds.store, shopToken: creds.token } : {}) }),
          });
          const dd = await dr.json().catch(() => ({}));
          if (dr.ok && dd.success) {
            const key = dealsKeyFor(storeKey);
            const list = (await loadKFresh(key).catch(() => [])) || [];
            const arr = Array.isArray(list) ? list : [];
            const existing = arr.find(e => String(e.productId) === String(result.product_id));
            // Don't reset an already-running timer on re-sync; only start one if there isn't one.
            if (!existing || existing.status !== "active") {
              const expiry = listing._dealOnPublish.customDate
                ? new Date(listing._dealOnPublish.customDate + "T23:59:59").toISOString()
                : new Date(Date.now() + (+listing._dealOnPublish.days || 7) * 86400000).toISOString();
              const others = arr.filter(e => String(e.productId) !== String(result.product_id));
              await saveK(key, [{ id: `deal-${storeKey}-${result.product_id}`, store: storeKey, productId: String(result.product_id), title: listing.title || "", url: result.storefront_url || "", addedAt: new Date().toISOString(), expiryDate: expiry, status: "active" }, ...others]);
              showToast(`⭐ Added to ${storeKey === "atyahara" ? "Atyahara" : "Earth Ed."} Deals`);
            }
          } else {
            showToast(`⚠ Deal add failed: ${dd.error || "unknown"}`);
          }
        } catch (e) { showToast("⚠ Deal add failed: " + (e.message || "")); }
      }
    }

    let firstLive = false;
    await patchListingItem(listing, current => {
      const was = current.platforms?.[pkey] || {};
      firstLive = (result.status || "active") === "active" && !was.live_at
        // On our own site a piece saved as a draft first already has its product id; going from draft to live is still its first time live.
        && (!(was.listing_id || was.item_id || was.product_id) || (pkey === "store" && was.status !== "active"));
      return {
      ...current,
      listing_order_id: current.listing_order_id || listing.listing_order_id,
      platforms: { ...current.platforms, [pkey]: {
        ...current.platforms?.[pkey],
        status: result.status || "active",
        ...result,
        // When it went live here, for the Just listed stories.
        // Only the first time: putting an existing listing back up (an Etsy
        // renewal, a relist) isn't a new piece.
        ...(firstLive ? { live_at: now() } : {}),
        ...(result.videoStatus ? {
          videoStatusStartedAt: current.platforms?.[pkey]?.videoStatus === result.videoStatus
            ? (current.platforms?.[pkey]?.videoStatusStartedAt || now())
            : now(),
        } : {}),
      } },
      updated_at: now(),
    };
    });
    // A new one-of-a-kind piece on our own site goes straight up as an Instagram story (Social → Autopilot).
    if (pkey === "store" && firstLive && listing.type === "unique") {
      // The "Just listed" story image is drawn here (fonts and canvas live in the browser), then posted by the server.
      (async () => {
        let image = "";
        try {
          const [{ renderListedStory }, { uploadToStorage }] = await Promise.all([import("./StoryStudio.jsx"), import("./storageUtils.js")]);
          const blob = await renderListedStory(listing);
          image = await uploadToStorage(`social-stories/${Date.now().toString(36)}-${listing.id}.jpg`, new File([blob], "just-listed.jpg", { type: "image/jpeg" }));
        } catch (e) { console.warn("story image:", e?.message || e); }
        const d = await fetch("/api/social", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "story_now", id: listing.id, image }) }).then(r => r.json());
        if (d.posting) showToast("📸 Just listed story going up on Instagram");
      })().catch(() => {});
    }
    if (isEtsyKey(pkey) && !syncOnly) {
      if (queueIt) {
        const id = result.listing_id || listing.platforms?.[pkey]?.listing_id;
        try { result = { ...result, queued: true, goes_live: await enqueueEtsy(listing, id, pkey) }; }
        catch (e) { throw new Error(`It's on Etsy as a draft, but didn't join the queue: ${e.message}`); }
      } else if ((result.status || "active") === "active") markQueueLive(listing.id, pkey).catch(e => console.warn("etsy queue:", e));
    }
    return result;
  };

  const handleRefreshShopifyVideo = async (listing, pkey) => {
    let storeKey;
    if (pkey === "shopify_aty") storeKey = "atyahara";
    else if (pkey === "shopify_earth") storeKey = "earth";
    else throw new Error("Video status is only available for Shopify listings");

    const r = await fetch("/api/listing-manager", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "check_shopify_video",
        listing: await withShopifyCreds(listing, storeKey),
        store_key: storeKey,
      }),
    });
    const d = await lmJson(r);
    if (!d.ok) throw new Error(d.error || "Could not check Shopify video");
    const result = d.result || {};
    await patchListingItem(listing, current => ({
      ...current,
      ...(result.videoStorageDeleted && result.videoUrl ? {
        originalVideoUrl: current.originalVideoUrl || current.video,
        sourceVideoUrl: current.sourceVideoUrl || current.video,
        video: result.videoUrl,
        retainVideo: false,
        videoStoragePolicy: "deleted_after_shopify_ready",
      } : {}),
      platforms: {
        ...current.platforms,
        [pkey]: {
          ...current.platforms?.[pkey],
          product_id: result.product_id || current.platforms?.[pkey]?.product_id,
          ...result,
          ...(result.videoStatus ? {
            videoStatusStartedAt: current.platforms?.[pkey]?.videoStatus === result.videoStatus
              ? (current.platforms?.[pkey]?.videoStatusStartedAt || now())
              : now(),
          } : {}),
        },
      },
      updated_at: now(),
    }));
    return result;
  };

  /* A sold one-off coming off another platform, approved from the order's
     checklist. The store keeps the piece on show as Sold; everywhere else it's
     taken down as Unpublish would. */
  const delistFromPlatform = async (listing, pkey) => {
    if (pkey === "store") {
      await markStoreSold(listing.platforms?.store?.product_id);
      await patchListingItem(listing, current => ({ ...current, platforms: { ...current.platforms, store: { ...current.platforms?.store, status: "sold" } }, updated_at: now() }));
      return;
    }
    await handleUnpublish(listing, pkey);
  };

  /* An order for a one-off, from Etsy, eBay or anywhere, marks its piece Sold
     on eartheditions.co as soon as the order is here — no waiting, no nightly
     guess. The store keeps it on show as Sold; the other platforms still come
     down from the order's checklist. Only orders from the last two weeks, so an
     old sale can't touch a piece that was put back up since. */
  const storeSoldDone = useRef(new Set());
  useEffect(() => {
    if (!loaded || !orders?.length || !listings?.length) return;
    const since = Date.now() - 14 * 864e5;
    const byId = new Map(listings.map(l => [l.id, l]));
    /* An Etsy or eBay id shared by more than one ERP listing (a #2 made from
       #1, a lot split up) can't say which piece sold — those are left for the
       order's checklist rather than guessed at. */
    const only = pairs => { const m = new Map(), n = new Map(); for (const [k, l] of pairs) { n.set(k, (n.get(k) || 0) + 1); m.set(k, l); } for (const [k, c] of n) if (c > 1) m.delete(k); return m; };
    const byEtsy = only(listings.filter(l => l.platforms?.etsy?.listing_id).map(l => [String(l.platforms.etsy.listing_id), l]));
    const byEbay = only(listings.filter(l => l.platforms?.ebay?.item_id).map(l => [String(l.platforms.ebay.item_id), l]));
    const todo = new Map();
    for (const o of orders) {
      if (!o || o.platform === "store" || /cancel|refund/i.test(o.status || "") || o.cancelled_at || o.refunded) continue;
      if (new Date(o.created_at || o.date || 0).getTime() < since) continue;
      const l = byId.get(o.listing_id) || byEtsy.get(String(o.etsy_listing_id || "")) || byEbay.get(String(o.ebay_item_id || ""));
      // Strictly one-offs: marked unique and only one of it.
      if (!l || l.type !== "unique" || +l.qty > 1 || l.platforms?.store?.status !== "active" || !l.platforms?.store?.product_id) continue;
      if (storeSoldDone.current.has(l.id)) continue;
      todo.set(l.id, { l, o });
    }
    if (!todo.size) return;
    (async () => {
      const done = [];
      for (const { l, o } of todo.values()) {
        storeSoldDone.current.add(l.id);
        const via = `${o.platform === "ebay" || String(o.order_number || "").startsWith("EBAY-") ? "eBay" : "Etsy"} order ${o.order_number || o.platform_order_id || ""}`.trim();
        try {
          await delistFromPlatform(l, "store");
          await patchListingItem(l, cur => ({ ...cur, platforms: { ...cur.platforms, store: { ...cur.platforms?.store, sold_by: via, sold_by_at: new Date().toISOString() } } }));
          done.push(`${String(l.title || "").split(/ [—–-] /)[0].slice(0, 50)} (${via})`);
        }
        catch (e) { storeSoldDone.current.delete(l.id); console.warn("store sold", l.id, e); }
      }
      if (done.length) showToast?.(`✓ Marked sold on eartheditions.co: ${done.slice(0, 3).join(", ")}${done.length > 3 ? ` +${done.length - 3}` : ""}`, 9000);
    })();
  }, [loaded, orders, listings]);

  /* unpublish */
  const handleUnpublish = async (listing, pkey) => {
    let action, storeKey, etsyShop;
    if (pkey === "etsy")             { action = "unpublish_etsy"; }
    else if (pkey === "etsy_ee")     { action = "unpublish_etsy"; etsyShop = "earth"; }
    else if (pkey === "shopify_aty") { action = "unpublish_shopify"; storeKey = "atyahara"; }
    else if (pkey === "shopify_earth") { action = "unpublish_shopify"; storeKey = "earth"; }
    else if (pkey === "store") {
      await hideStoreProduct(listing.platforms?.store?.product_id);
      await patchListingItem(listing, current => ({ ...current, platforms: { ...current.platforms, store: { ...current.platforms?.store, status: "draft" } }, updated_at: now() }));
      return;
    }
    else if (pkey === "trade") {
      if (tradeRefOnly(listing)) throw new Error("Connected for reference only. Hide it on the trade site, or unlink it here.");
      await hideTradeProduct(listing.platforms?.trade?.product_id);
      await patchListingItem(listing, current => ({ ...current, platforms: { ...current.platforms, trade: { ...current.platforms?.trade, status: "draft" } }, updated_at: now() }));
      return;
    }
    else if (pkey === "ebay") {
      const itemId = listing.platforms?.ebay?.item_id;
      if (!itemId) throw new Error("No eBay item ID found");
      const r = await fetch(`/api/ebay?action=end_item&item_id=${itemId}`, { method: "POST" });
      const d = await r.json();
      if (!d.ok) throw new Error(d.error || "eBay delete failed");
      await patchListingItem(listing, current => ({ ...current, platforms: { ...current.platforms, ebay: { status: "deleted", ended_at: now(), ended_item_id: String(itemId) } }, updated_at: now() }));
      return;
    }
    else throw new Error("Not supported");

    const r = await fetch("/api/listing-manager", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, listing: await withShopifyCreds(listing, storeKey), store_key: storeKey, etsy_shop: etsyShop }),
    });
    const d = await lmJson(r);
    if (!d.ok) throw new Error(d.error || "Failed");

    await patchListingItem(listing, current => { const was = current.platforms?.[pkey] || {}; const oldId = was.listing_id || was.product_id; return { ...current, platforms: { ...current.platforms, [pkey]: { status: "deleted", ended_at: now(), ...(oldId ? { ended_id: String(oldId) } : {}) } }, updated_at: now() }; });
  };

  /* Take a sold unique piece down from one other platform it was live on —
     the single Record Sale and the bulk Mark sold both go through here. */
  const takeDownForSale = async (listing, p) => {
    let action, storeKey, etsyShop;
    if (p.key === "etsy") { action = "unpublish_etsy"; }
    else if (p.key === "etsy_ee") { action = "unpublish_etsy"; etsyShop = "earth"; }
    else if (p.key === "shopify_aty") { action = "unpublish_shopify"; storeKey = "atyahara"; }
    else if (p.key === "shopify_earth") { action = "unpublish_shopify"; storeKey = "earth"; }
    else if (p.key === "trade") { if (tradeRefOnly(listing)) return; await hideTradeProduct(listing.platforms?.trade?.product_id).catch(e => console.warn("Trade hide failed:", e.message)); return; }
    // The store keeps a sold piece on show as Sold, as the order checklist does.
    else if (p.key === "store") { await markStoreSold(listing.platforms?.store?.product_id).catch(e => console.warn("Store sold failed:", e.message)); return; }
    else if (p.key === "ebay") {
      const itemId = listing.platforms?.ebay?.item_id;
      if (!itemId) return;
      const r = await fetch(`/api/ebay?action=end_item&item_id=${itemId}`, { method: "POST" });
      const d = await r.json();
      if (!d.ok) console.warn("Auto-unpublish failed for ebay:", d.error);
      return;
    } else return;
    const r = await fetch("/api/listing-manager", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, listing: await withShopifyCreds(listing, storeKey), store_key: storeKey, etsy_shop: etsyShop }),
    });
    const d = await lmJson(r);
    if (!d.ok) console.warn(`Auto-unpublish failed for ${p.key}:`, d.error);
  };

  /* Out of stock with no sale (Madiha, 23 Dec 2026: Etsy won't take a quantity
     of 0 and the ERP could only record a sale). Nothing is deleted: Etsy is
     deactivated, the store and trade site hidden, eBay ended. The listing stays
     here; putting it back is the usual Publish. */
  const handleOutOfStock = async listing => {
    const live = PLATFORMS.filter(p => {
      const pd = listing.platforms?.[p.key];
      if (!pd || pd.status === "deleted") return false;
      if (p.key === "trade") return !tradeRefOnly(listing) && !!pd.product_id && (tradeMap ? !!tradeMap[listing.id]?.live : pd.status === "active");
      if (p.key === "store") return !!pd.product_id && (storeFacts.map ? storeFacts.map[listing.id]?.status === "active" : pd.status === "active");
      return pd.status === "active" && !!(pd.listing_id || pd.item_id);   // the Shopify shops can only delete, so they are left out
    });
    if (!live.length) { showToast("It isn't on sale anywhere now"); return false; }
    const names = live.map(p => p.label).join(", ");
    if (!confirm(`Mark "${listing.title}" out of stock?\n\nTakes it off sale on ${names}. No sale is recorded and the listing stays here. To sell it again, set the quantity and publish it.${live.some(p => p.key === "ebay") ? "\n\neBay has no pause: its listing ends, and publishing makes a new one." : ""}`)) return false;
    showToast("Taking it off sale…", 60000);
    const done = {}, failed = [];
    await Promise.all(live.map(async p => {
      try {
        const pd = listing.platforms[p.key];
        if (p.key === "store") { await hideStoreProduct(pd.product_id); done.store = { ...pd, status: "draft" }; }
        else if (p.key === "trade") { await hideTradeProduct(pd.product_id); done.trade = { ...pd, status: "draft" }; }
        else if (p.key === "ebay") {
          const d = await (await fetch(`/api/ebay?action=end_item&item_id=${pd.item_id}`, { method: "POST" })).json();
          if (!d.ok) throw new Error(d.error || "eBay didn't end it");
          done.ebay = { status: "deleted", ended_at: now(), ended_item_id: String(pd.item_id) };
        } else {
          const d = await lmJson(await fetch("/api/listing-manager", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "pause_etsy", listing, etsy_shop: p.key === "etsy_ee" ? "earth" : undefined }),
          }));
          if (!d.ok) throw new Error(d.error || "Failed");
          done[p.key] = { ...pd, status: "draft" };
        }
      } catch (e) { failed.push(`${p.label}: ${e.message}`); }
    }));
    try {
      await patchListingItem(listing, current => ({ ...current, out_of_stock_at: now(), updated_at: now(),
        ...(current.type === "unique" ? {} : { qty: 0 }), platforms: { ...current.platforms, ...done } }));
    } catch (e) { failed.push(`saving it here: ${e.message}`); }
    refreshStoreFacts(); refreshTradeFacts();
    showToast(failed.length ? `⚠ Not everything went through — ${failed.join(" · ")}` : `✓ Out of stock: off sale on ${names}. No sale recorded`, failed.length ? 14000 : 6000);
    return true;
  };

  /* mark sold */
  const handleMarkSold = async saleForm => {
    const listing = soldModal;
    if (!listing) return;

    const order = {
      id:                uid(),
      order_number:      nextOrderNumber(orders),
      listing_id:        listing.id,
      listing_title:     listing.title,
      listing_material:  listing.material,
      listing_shape:     listing.shape,
      listing_sku:       listing.sku || "",
      listing_order_id:  listing.listing_order_id || "",
      listing_image:     listing.images?.[0] || "",
      platform:          saleForm.platform,
      platform_order_id: saleForm.platform_order_id,
      sale_price:        saleForm.sale_price,
      currency:          "INR",
      buyer_name:        saleForm.buyer_name,
      buyer_country:     saleForm.buyer_country,
      status:            "sold",
      date:              saleForm.date || new Date().toISOString().slice(0, 10),
      notes:             saleForm.notes,
      created_at:        now(),
    };
    // This sale marks the store copy Sold itself; the order-watching sync needn't too.
    if (listing.type === "unique" && saleForm.remove_other_platforms) storeSoldDone.current.add(listing.id);
    await saveOrderItem(order, { prepend: true });

    // For unique items: remove from ALL live platforms in one state update
    if (listing.type === "unique" && saleForm.remove_other_platforms) {
      const livePlatforms = PLATFORMS.filter(p => !p.coming && p.key !== saleForm.platform && listing.platforms?.[p.key]?.status === "active");
      // Fire API calls in parallel for all live platforms
      await Promise.allSettled(livePlatforms.map(p => takeDownForSale(listing, p)));

      // Mark all live platforms as deleted in one shot, merged onto the latest row.
      await patchListingItem(listing, current => {
        const updatedPlatforms = { ...current.platforms };
        for (const p of livePlatforms) {
          updatedPlatforms[p.key] = { ...updatedPlatforms[p.key], status: p.key === "store" ? "sold" : "deleted" };
        }
        return { ...current, platforms: updatedPlatforms, updated_at: now() };
      });
    }

    setSoldModal(null);
    showToast(`✓ Sale recorded — ${order.order_number}`);
    setTab("orders");
  };

  /* Mark several sold at once: exactly what Record Sale does for each piece —
     an order each, and a unique piece taken off its other live platforms —
     but the orders go in one write and the listings in one batched write,
     never a save per piece. */
  const handleBulkMarkSold = async (rows, saleForm, prices) => {
    const yr = new Date().getFullYear();
    let n = (orders || []).filter(o => o.order_number?.startsWith(`NG-${yr}-`)).length;
    const date = saleForm.date || new Date().toISOString().slice(0, 10);
    const made = rows.map(listing => ({
      id:                uid(),
      order_number:      `NG-${yr}-${String(++n).padStart(3, "0")}`,
      listing_id:        listing.id,
      listing_title:     listing.title,
      listing_material:  listing.material,
      listing_shape:     listing.shape,
      listing_sku:       listing.sku || "",
      listing_order_id:  listing.listing_order_id || "",
      listing_image:     listing.images?.[0] || "",
      platform:          saleForm.platform,
      platform_order_id: saleForm.platform_order_id,
      sale_price:        prices[listing.id] ?? "",
      currency:          "INR",
      buyer_name:        saleForm.buyer_name,
      buyer_country:     saleForm.buyer_country,
      status:            "sold",
      date,
      notes:             saleForm.notes,
      created_at:        now(),
    }));
    showToast(`Recording ${made.length} sale${made.length === 1 ? "" : "s"}…`, 60000);
    // Marked Sold on the store below, in the one batched write; the order-watching
    // sync would otherwise save each piece on its own as the orders land.
    if (saleForm.remove_other_platforms) rows.forEach(l => { if (l.type === "unique") storeSoldDone.current.add(l.id); });
    // Newest first, as Record Sale prepends each new order.
    await upsertItemsK(ORDERS_KEY, [...made].reverse(), { prepend: true }).then(next => { if (Array.isArray(next)) setOrders(next); });

    const takeDown = saleForm.remove_other_platforms
      ? rows.filter(l => l.type === "unique").map(l => ({ l, plats: PLATFORMS.filter(p => !p.coming && p.key !== saleForm.platform && l.platforms?.[p.key]?.status === "active") })).filter(x => x.plats.length)
      : [];
    for (const [i, { l, plats }] of takeDown.entries()) {
      if (takeDown.length > 1) showToast(`Taking down ${i + 1} of ${takeDown.length}…`, 60000);
      await Promise.allSettled(plats.map(p => takeDownForSale(l, p)));
    }
    if (takeDown.length) {
      // One batched write for every piece, each merged onto its latest row.
      const fresh = await loadKFresh(LIST_KEY).catch(() => null);
      const byId = new Map((Array.isArray(fresh) ? fresh : listings).map(x => [x.id, x]));
      const patched = takeDown.map(({ l, plats }) => {
        const current = byId.get(l.id) || l;
        const platforms = { ...current.platforms };
        for (const p of plats) platforms[p.key] = { ...platforms[p.key], status: p.key === "store" ? "sold" : "deleted" };
        return { ...current, platforms, updated_at: now() };
      });
      const next = await upsertItemsK(LIST_KEY, patched, { prepend: false });
      if (Array.isArray(next)) setListings(next);
    }
    const first = made[0]?.order_number, last = made[made.length - 1]?.order_number;
    return `✓ ${made.length} sale${made.length === 1 ? "" : "s"} recorded${first ? ` — ${first}${last !== first ? `…${last}` : ""}` : ""}${takeDown.length ? ` · ${takeDown.length} taken off their other platforms` : ""}`;
  };

  /* filtered listings */
  const visibleListings = listings
    .filter(l => {
      if (filter === "live")       return PLATFORMS.some(p => l.platforms?.[p.key]?.status === "active");
      if (filter === "draft")      return !PLATFORMS.some(p => l.platforms?.[p.key]?.status === "active");
      if (filter === "unique")     return l.type === "unique";
      if (filter === "repeatable") return l.type === "repeatable";
      return true;
    })
    .filter(l => {
      // Word-based (AND) search across all the text on a listing, not just the title.
      const terms = search.toLowerCase().split(/\s+/).filter(Boolean);
      if (!terms.length) return true;
      const hay = [l.title, l.material, l.shape, l.sku, l.origin, l.description, l.productType,
        l.category, l.etsy_title, l.shopify_title, (Array.isArray(l.tags) ? l.tags.join(" ") : l.tags)]
        .filter(Boolean).join(" ").toLowerCase();
      return terms.every(t => hay.includes(t));
    });

  /* summary counts */
  const liveTotal  = listings.filter(l => PLATFORMS.some(p => l.platforms?.[p.key]?.status === "active")).length;
  const totalSales = orders.length;

  /* tab definitions */
  const TABS = [
    { key: "listings", label: "All Listings", count: listings.length },
    { key: "orders",   label: "Orders",       count: orders.length,  color: C.green },
    { key: "renew",    label: "Renew",        count: renewCount,     color: "#F56400" },
    { key: "queue",    label: "Etsy queue",   count: queueCount,     color: "#F56400" },
    ...PLATFORMS.filter(p => !p.coming).map(p => ({
      key: p.key, label: p.label, icon: p.icon, color: p.color,
      count: listings.filter(l => ["active", "draft"].includes(l.platforms?.[p.key]?.status)).length,
    })),
  ];

  const activePlatform = PLATFORMS.find(p => p.key === tab);

  return (
    <div style={{ fontFamily: "'Figtree',system-ui,sans-serif", background: embed ? "transparent" : C.bg, minHeight: embed ? 0 : "100vh", color: C.ink }}>
      <style>{`@keyframes lm-spin { to { transform: rotate(360deg); } }`}</style>
      {embed?.id && !showForm && (
        <div style={{ position: "fixed", inset: 0, zIndex: 200, background: "rgba(0,0,0,.5)", display: "grid", placeItems: "center" }}>
          <div style={{ background: C.surface, borderRadius: 14, padding: "18px 24px", fontSize: 14, fontWeight: 700, color: C.ink }}>Opening the listing steps…</div>
        </div>
      )}
      <Toast msg={toast} />
      <DealsDuePopup />
      {campaignOpen && <CampaignComposer listings={listings} showToast={showToast} onClose={() => setCampaignOpen(false)} />}
      {descWriterOpen && <StoreDescWriter listings={listings} saveListingItem={saveListingItem} showToast={showToast} onClose={() => setDescWriterOpen(false)} />}

      {!embed && <>
      {/* ── sticky header ── */}
      <div style={{ position: "sticky", top: 0, zIndex: 100, background: C.surface, borderBottom: `1px solid ${C.border}` }}>
        {/* top bar */}
        <div style={{ display: "flex", alignItems: "center", gap: 12, padding: mob() ? "10px 14px" : "11px 28px" }}>
          <button onClick={onHome}
            style={{ background: "none", border: "none", cursor: "pointer", color: C.inkMid,
              fontSize: 13, padding: "0 12px 0 0", borderRight: `1px solid ${C.border}` }}>← Home</button>
          <div>
            <div style={{ fontFamily: "'Cormorant Garamond',Georgia,serif", fontSize: 20, fontWeight: 700, lineHeight: 1 }}>
              Listing Manager
            </div>
            <div style={{ fontSize: 11, color: C.inkFaint, marginTop: 1 }}>
              {listings.length} listings · {liveTotal} live · {totalSales} sales
            </div>
          </div>
          <div style={{ flex: 1 }} />
          <button onClick={() => setDescWriterOpen(true)}
            title="Give every piece on eartheditions.co its own description (not the Etsy copy)"
            style={{ background: C.surface, color: C.ink, border: `1px solid ${C.border}`, borderRadius: 7,
              padding: "8px 14px", fontSize: 13, fontWeight: 700, cursor: "pointer", marginRight: 8 }}>
            ✍ {mob() ? "" : "Store descriptions"}
          </button>
          <button onClick={() => setCampaignOpen(true)}
            title="Email a new-products campaign from our Gmail"
            style={{ background: C.tealBg, color: C.teal, border: `1px solid ${C.teal}`, borderRadius: 7,
              padding: "8px 14px", fontSize: 13, fontWeight: 700, cursor: "pointer", marginRight: 8 }}>
            📣 {mob() ? "" : "Campaign"}
          </button>
          <button onClick={() => { setEditing(null); setShowForm(true); }}
            style={{ background: C.ink, color: "#FAF0DC", border: "none", borderRadius: 7,
              padding: "8px 18px", fontSize: 13, fontWeight: 700, cursor: "pointer" }}>
            + New Listing
          </button>
        </div>

        {/* tab bar */}
        <div style={{ display: "flex", alignItems: "center", overflowX: "auto", padding: mob() ? "0 10px" : "0 28px" }}>
          {TABS.map(t => (
            <button key={t.key} onClick={() => setTab(t.key)} style={{
              display: "flex", alignItems: "center", gap: 6,
              padding: "11px 14px", background: "none", border: "none", cursor: "pointer",
              borderBottom: `2.5px solid ${tab === t.key ? (t.color || C.gold) : "transparent"}`,
              color: tab === t.key ? C.ink : C.inkMid,
              fontWeight: tab === t.key ? 700 : 400,
              fontSize: 13, marginBottom: -1, whiteSpace: "nowrap",
            }}>
              {t.icon && <span style={{ fontSize: 14 }}>{t.icon}</span>}
              {t.label}
              {t.count > 0 && (
                <span style={{ background: tab === t.key ? (t.color || C.gold) + "25" : C.card,
                  color: tab === t.key ? (t.color || C.ink) : C.inkFaint,
                  border: `1px solid ${tab === t.key ? (t.color || C.gold) + "50" : C.border}`,
                  borderRadius: 20, fontSize: 10, fontWeight: 700, padding: "1px 7px", lineHeight: 1.7 }}>
                  {t.count}
                </span>
              )}
            </button>
          ))}
        </div>
      </div>

      {/* ── body ── */}
      <div style={{ maxWidth: tab === "listings" && view === "grid" ? 1720 : 1060, margin: "0 auto", padding: mob() ? "14px" : "24px 28px" }}>

        {/* ══ ALL LISTINGS ══ */}
        {tab === "listings" && (
          <>
            {/* Pieces that ended up sharing one Etsy listing: shown to the admin, with the way to part them. */}
            {currentUser?.role === "admin" && !embed && <SharedEtsyFix listings={listings} saveListing={saveListingItem} publish={handlePublish} showToast={showToast} />}
            {/* stats bar */}
            <div style={{ display: "flex", gap: 20, paddingBottom: 16, borderBottom: `1px solid ${C.border}`,
              marginBottom: 16, overflowX: "auto" }}>
              {[
                { label: "Total",       val: listings.length,                        color: C.ink   },
                { label: "Live",        val: liveTotal,                              color: C.green },
                { label: "Unique",      val: listings.filter(l => l.type === "unique").length,     color: C.blue  },
                { label: "Repeatable",  val: listings.filter(l => l.type === "repeatable").length, color: C.amber },
                ...PLATFORMS.filter(p => !p.coming).map(p => ({
                  label: p.label,
                  val:   listings.filter(l => l.platforms?.[p.key]?.status === "active").length,
                  color: p.color,
                })),
              ].map(s => (
                <div key={s.label} style={{ textAlign: "center", flexShrink: 0 }}>
                  <div style={{ fontFamily: "'Cormorant Garamond',Georgia,serif", fontSize: 22, fontWeight: 700, color: s.color, lineHeight: 1 }}>{s.val}</div>
                  <div style={{ fontSize: 10, color: C.inkFaint, textTransform: "uppercase", letterSpacing: .5, marginTop: 1 }}>{s.label}</div>
                </div>
              ))}
            </div>

            <div style={{ display: "flex", justifyContent: "flex-end", marginTop: -8, marginBottom: 4 }}>
              <div style={{ display: "flex", border: `1px solid ${C.border}`, borderRadius: 18, overflow: "hidden" }}>
                {[["grid", "▦ Cards"], ["list", "☰ List"]].map(([k, t]) => (
                  <button key={k} onClick={() => setView(k)} style={{ padding: "6px 14px", border: "none", fontSize: 12.5, fontWeight: 600, cursor: "pointer",
                    background: view === k ? C.ink : C.surface, color: view === k ? "#FAF0DC" : C.inkMid }}>{t}</button>
                ))}
              </div>
            </div>

            {view === "grid" && loaded && listings.length > 0 ? (
              <ListingGrid listings={listings} orders={orders} stock={stock} loadStoreFacts={loadStoreFacts} tradeFacts={tradeMap}
                onLocation={setListingLocation}
                onBulkMove={bulkMove} onBulkTopOfNew={bulkTopOfNew}
                onEdit={l => { setEditing(l); setShowForm(true); }}
                onPrice={quickPrice}
                onSavePhotos={(l, images) => handleSave({ ...l, images })}
                onOutOfStock={handleOutOfStock} onMarkSold={setSoldModal}
                onDelete={handleDelete}
                onBulkDelete={handleBulkDelete}
                onBulkMarkSold={(rows, skipped) => new Promise(done => setBulkSold({ rows, skipped, done }))}
                onBulkPrice={bulkPrice}
                onBulkPricePost={bulkPricePost}
                onBulkTradePost={bulkTradePost} onDetectOrigin={detectOrigin}
                renderManage={l => (
                  <ListingCard listing={l} stock={stock} orders={orders} startExpanded
                    onEdit={x => { setEditing(x); setShowForm(true); }}
                    onDelete={handleDelete}
                    onPublish={handlePublish}
                    onSaveAsDraft={(listing, pkey) => handlePublish(listing, pkey, { syncOnly: true, allowCreate: true })}
                    onUnpublish={handleUnpublish}
                    onOutOfStock={handleOutOfStock} onMarkSold={setSoldModal}
                    onRefreshShopifyVideo={handleRefreshShopifyVideo} />
                )} />
            ) : (<>
            {/* filter + search */}
            <div style={{ display: "flex", alignItems: "center", marginBottom: 16,
              borderBottom: `1px solid ${C.border}`, overflowX: "auto" }}>
              {[["all","All"],["live","Live"],["draft","Not Live"],["unique","Unique"],["repeatable","Repeatable"]].map(([v, l]) => (
                <button key={v} onClick={() => setFilter(v)} style={{
                  padding: "10px 14px", background: "none", border: "none", cursor: "pointer",
                  borderBottom: `2.5px solid ${filter === v ? C.gold : "transparent"}`,
                  color: filter === v ? C.ink : C.inkMid,
                  fontWeight: filter === v ? 700 : 400, fontSize: 13, marginBottom: -1, whiteSpace: "nowrap",
                }}>{l}</button>
              ))}
              <div style={{ flex: 1 }} />
              <input value={search} onChange={e => setSearch(e.target.value)}
                placeholder="Search listings…"
                style={{ ...FI(), width: 200, fontSize: 12, padding: "6px 12px", borderRadius: 20,
                  border: `1.5px solid ${C.border}`, marginBottom: 8 }} />
            </div>

            {!loaded ? (
              <div style={{ textAlign: "center", padding: "60px 0", color: C.inkFaint }}>
                <Spinner /> Loading…
              </div>
            ) : visibleListings.length === 0 ? (
              <div style={{ textAlign: "center", padding: "60px 0" }}>
                <div style={{ fontSize: 40, marginBottom: 12 }}>🏷️</div>
                <div style={{ fontSize: 15, fontWeight: 600, marginBottom: 8 }}>
                  {search || filter !== "all" ? "No listings match" : "No listings yet"}
                </div>
                {!search && filter === "all" && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 10, alignItems: "center" }}>
                    <button onClick={() => setShowForm(true)}
                      style={{ background: C.ink, color: "#FAF0DC", border: "none", borderRadius: 8,
                        padding: "10px 24px", fontSize: 14, fontWeight: 600, cursor: "pointer" }}>
                      + Create First Listing
                    </button>
                    <button onClick={async () => {
                      // Restore from backup if available
                      const backup = await loadK(BACKUP_KEY);
                      if (backup?.length) {
                        if (confirm(`Restore ${backup.length} listings from backup?`)) {
                          await saveK(LIST_KEY, backup);
                          setListings(backup);
                          showToast(`✓ Restored ${backup.length} listings from backup`);
                        }
                      } else {
                        showToast("No backup found. Use Import from Etsy below.", 5000);
                      }
                    }} style={{ background: C.surface, color: C.amber, border: `1.5px solid ${C.amber}60`,
                      borderRadius: 8, padding: "8px 20px", fontSize: 13, fontWeight: 600, cursor: "pointer" }}>
                      ↩ Restore from Backup
                    </button>
                    <button onClick={async () => {
                      showToast("Importing from Etsy…");
                      try {
                        const r = await fetch("/api/listing-manager?action=import_etsy_listings");
                        const d = await r.json();
                        if (!d.ok) throw new Error(d.error || "Import failed");
                        const imported = d.listings || [];
                        if (!imported.length) { showToast("No Etsy listings found", 4000); return; }
                        const merged = [...imported, ...listings.filter(l => !imported.find(i => i.platforms?.etsy?.listing_id === l.platforms?.etsy?.listing_id))];
                        await saveK(LIST_KEY, merged);
                        setListings(merged);
                        showToast(`✓ Imported ${imported.length} listings from Etsy`);
                      } catch(e) { showToast(`⚠ ${e.message}`, 6000); }
                    }} style={{ background: "#F5640018", color: "#F56400", border: "1.5px solid #F5640040",
                      borderRadius: 8, padding: "8px 20px", fontSize: 13, fontWeight: 600, cursor: "pointer" }}>
                      🏷️ Import from Etsy
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                {visibleListings.map(l => (
                  <ListingCard key={l.id} listing={l} stock={stock} orders={orders}
                    onEdit={l => { setEditing(l); setShowForm(true); }}
                    onDelete={handleDelete}
                    onPublish={handlePublish}
                    onSaveAsDraft={(listing, pkey) => handlePublish(listing, pkey, { syncOnly: true, allowCreate: true })}
                    onUnpublish={handleUnpublish}
                    onOutOfStock={handleOutOfStock} onMarkSold={setSoldModal}
                    onRefreshShopifyVideo={handleRefreshShopifyVideo}
                  />
                ))}
              </div>
            )}
            </>)}
          </>
        )}

        {/* ══ ORDERS ══ */}
        {tab === "queue" && <EtsyQueuePanel listings={listings} onPublishNow={(l, pkey = "etsy") => handlePublish(l, pkey, { goLiveNow: true })} showToast={showToast} onCount={setQueueCount} />}
        {tab === "renew" && <RenewalQueue listings={listings} stock={stock} getToken={getEtsyToken} onRenew={renewFromQueue} showToast={showToast} who={who} onCount={setRenewCount}
          admin={currentUser?.role === "admin"} onLinkStock={linkStockFromQueue} onSaveStock={saveStockFromQueue} onRenewed={renewedFromQueue} onSold={soldFromQueue} onUnsold={unsoldFromQueue} onPublish={publishFromQueue} onMedia={mediaFromQueue} salePct={saleNow ?? etsySalePct} storeFrom={storeFromEtsy} />}
        {tab === "orders" && <OrdersView hideMoney={currentUser?.role !== "admin" && Array.isArray(currentUser?.hide) && currentUser.hide.includes("orderMoney")} orders={orders} listings={listings} stock={stock} showToast={showToast} onOpenInvoice={onOpenInvoice} onViewInvoicePdf={onViewInvoicePdf} onDelist={delistFromPlatform} />}

        {/* ══ PLATFORM TABS ══ */}
        {/* Etsy: the shop's listings, and (for admin) how it's selling and where the ad money goes. */}
        {tab === "etsy" && (
          <div style={{ display: "inline-flex", gap: 2, padding: 3, background: C.card, borderRadius: 10, marginBottom: 14, marginRight: 10 }}>
            {[["atyahara", "Atyahara", "#F56400"], ["earth", "EarthEditions", "#9C3D0A"]].map(([k, l, col]) => (
              <button key={k} onClick={() => pickEtsyTabShop(k)} style={{ border: "none", cursor: "pointer", fontSize: 12.5, fontWeight: 800, padding: "7px 14px", borderRadius: 8,
                background: etsyTabShop === k ? col : "transparent", color: etsyTabShop === k ? "#fff" : C.inkMid }}>{l}</button>
            ))}
          </div>
        )}
        {tab === "etsy" && currentUser?.role === "admin" && (
          <div style={{ display: "inline-flex", gap: 2, padding: 3, background: C.card, borderRadius: 10, marginBottom: 14 }}>
            {[["listings", "Etsy listings"], ["ads", "📣 Etsy Ads"], ["insights", "📈 Insights"], ["tracker", "🎯 Old ads plan"], ["customers", "👥 Customers"]].map(([k, l]) => (
              <button key={k} onClick={() => setEtsyView(k)} style={{ border: "none", cursor: "pointer", fontSize: 12.5, fontWeight: 800, padding: "7px 14px", borderRadius: 8,
                background: etsyView === k ? C.surface : "transparent", color: etsyView === k ? C.ink : C.inkMid, boxShadow: etsyView === k ? "0 1px 2px rgba(0,0,0,.08)" : "none" }}>{l}</button>
            ))}
          </div>
        )}
        {tab === "etsy" && currentUser?.role === "admin" && etsyView === "ads"
          ? <Suspense fallback={<div style={{ padding: 40, color: C.inkFaint }}>Loading…</div>}><EtsyAds key={etsyTabShop} shop={etsyTabShop} erpListings={listings} /></Suspense>
          : tab === "etsy" && currentUser?.role === "admin" && etsyView === "insights"
          ? <Suspense fallback={<div style={{ padding: 40, color: C.inkFaint }}>Loading…</div>}><EtsyInsights key={etsyTabShop} shop={etsyTabShop} listings={listings} onOpenRenew={() => setTab("renew")} onPrice={(l, v) => quickPrice(l, "price_etsy", v)} /></Suspense>
          : tab === "etsy" && currentUser?.role === "admin" && etsyView === "customers"
          ? <Suspense fallback={<div style={{ padding: 40, color: C.inkFaint }}>Loading…</div>}><CustomersApp orders={orders} listings={listings} /></Suspense>
          : tab === "etsy" && currentUser?.role === "admin" && etsyView === "tracker"
          ? <Suspense fallback={<div style={{ padding: 40, color: C.inkFaint }}>Loading…</div>}><AdsTracker listings={listings} onEdit={l => { setEditing(l); setShowForm(true); }} /></Suspense>
          : tab === "etsy" && <EtsyLiveView key={etsyTabShop} shop={etsyTabShop} erpListings={listings} onEditLocal={l => { setEditing(l); setShowForm(true); }} onCrossPost={(l, k) => crossPostEtsyToShopify(l, k, etsyTabShop === "earth" ? "etsy_ee" : "etsy")} onPushEE={etsyTabShop === "earth" ? null : pushEtsyToEE} />}
        {tab === "ebay" && <EbayLiveView />}
        {tab === "shopify_earth" && (
          <ShopifyStoreView
            storeKey="earth"
            listings={listings}
            onEditLocal={l => { setEditing(l); setShowForm(true); }}
            onPublish={handlePublish}
            onRefreshShopifyVideo={handleRefreshShopifyVideo}
          />
        )}
        {tab === "shopify_aty" && (
          <ShopifyStoreView
            storeKey="atyahara"
            listings={listings}
            onEditLocal={l => { setEditing(l); setShowForm(true); }}
            onPublish={handlePublish}
            onRefreshShopifyVideo={handleRefreshShopifyVideo}
          />
        )}
        {tab === "trade" && <TradeProductsPanel showToast={showToast} />}
        {tab === "store" && <StoreProductsPanel showToast={showToast} />}
        {/* The EarthEditions Etsy shop's own tab: what's on that shop now, as the Etsy tab shows it. */}
        {tab === "etsy_ee" && <EtsyLiveView key="earth" shop="earth" erpListings={listings} onEditLocal={l => { setEditing(l); setShowForm(true); }} onCrossPost={(l, k) => crossPostEtsyToShopify(l, k, "etsy_ee")} />}
        {activePlatform && tab !== "etsy" && tab !== "etsy_ee" && tab !== "ebay" && tab !== "shopify_earth" && tab !== "shopify_aty" && tab !== "trade" && tab !== "store" && (
          <PlatformView
            platform={activePlatform}
            listings={listings}
            orders={orders}
            stock={stock}
            onEdit={l => { setEditing(l); setShowForm(true); }}
            onPublish={handlePublish}
            onUnpublish={handleUnpublish}
            onMarkSold={setSoldModal}
          />
        )}
      </div>

      </>}

      {/* ── modals ── */}
      {showForm && (
        <ListingForm
          initial={editing}
          stock={stock}
          listings={listings}
          orders={orders}
          sold={!!editing && editing.type !== "repeatable" && orders.some(o => o.listing_id === editing.id) && !PLATFORMS.some(p => editing.platforms?.[p.key]?.status === "active")}
          who={who}
          admin={currentUser?.role === "admin"}
          startSteps={formSteps} startWork={!!embed && embedWork.current}
          startPick={formPick}
          quick={!!embed} onWantNext={null /* Sir, 18 Dec 2026: no jump to the next piece, he can't see which one it is. Close, then pick it. */} merge={embed?.merge || null}
          onSave={handleSave}
          onUnpublish={handleUnpublish}
          onPublishOne={async (listing, pkey, opts = {}) => {
            /* Runs here, not in the steps box, so closing the box leaves it
               going; the toast says how it ended either way. One publish per
               listing and platform at a time — a second, started after
               reopening the listing mid-publish, would make a duplicate. */
            const flight = `${listing.id}:${pkey}`;
            if (publishingNow.current.has(flight)) throw new Error("Already publishing — it's carrying on in the background");
            publishingNow.current.add(flight);
            const label = channel(pkey)?.label || pkey;
            try {
              let saved = ensureListingOrderId(listing);
              if ((saved.images || []).some(isLocalMediaUrl) || isLocalMediaUrl(saved.video)) saved = await persistListingMedia(saved);
              /* A piece's photos put onto a live listing (embed.merge) bring it
                 back to the top of New, as Save does. */
              const was = listings.find(l => l.id === saved.id);
              if (embed?.merge && was && Object.values(was.platforms || {}).some(p => p?.status === "active")) {
                const had = new Set((was.images || []).filter(u => typeof u === "string"));
                if ((saved.images || []).some(u => typeof u === "string" && !had.has(u)) || (!!saved.video && saved.video !== was.video)) saved = { ...saved, refreshed_at: new Date().toISOString() };
              }
              await saveListingItem(saved, { prepend: !was });
              /* Publishing from the steps saves too: the Photos piece is told the
                 listing took it, or its card stayed "To approve" (Sir 21 Dec 2026). */
              if (embed?.merge) embed.onSaved?.(saved);
              const res = await handlePublish(saved, pkey, { syncOnly: false, allowCreate: true, goLiveNow: !!opts.goLiveNow });
              const fresh = ((await loadKFresh(LIST_KEY).catch(() => null)) || []).find(x => x.id === saved.id) || saved;
              // A problem the platform reported stays on screen — not swapped out by the ✓.
              const warning = res?.variationsWarning || res?.fieldsWarning || res?.warning || "";
              const queued = res?.queued ? (res.goes_live ? whenLabel(res.goes_live) : "from the queue") : "";
              showToast(warning ? `⚠ ${label}: ${warning}` : queued ? `✓ On Etsy as a draft — live ${queued} — ${String(fresh.title || "").slice(0, 40)}` : `✓ Live on ${label} — ${String(fresh.title || "").slice(0, 40)}`, warning ? 12000 : 5000);
              return { listing: fresh, url: queued ? "" : linkOf(fresh, pkey).live || "", warning, queued };
            } catch (e) {
              showToast(`⚠ ${label} didn't publish: ${e.message}`, 8000);
              throw e;
            } finally { publishingNow.current.delete(flight); }
          }}
          onClose={() => { setShowForm(false); setEditing(null); setFormSteps(null); setFormPick(null); }}
        />
      )}
      {liveSheet && (
        <div onMouseDown={e => e.target === e.currentTarget && setLiveSheet(null)} style={{ position: "fixed", inset: 0, zIndex: 450, background: "rgba(20,15,8,.5)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
          <div style={{ background: C.bg, borderRadius: 16, width: "100%", maxWidth: 440, padding: 20, boxShadow: "0 24px 80px rgba(0,0,0,.3)" }}>
            <div style={{ display: "flex", gap: 12, alignItems: "center", marginBottom: 14 }}>
              {typeof liveSheet.image === "string" && <img src={liveSheet.image} alt="" style={{ width: 52, height: 52, borderRadius: 9, objectFit: "cover" }} />}
              <div style={{ minWidth: 0 }}>
                <div style={{ fontFamily: "'Cormorant Garamond',Georgia,serif", fontSize: 26, color: C.ink, lineHeight: 1.1 }}>{!liveSheet.rows.every(r => r.ok) ? "Published, with a problem" : liveSheet.rows.every(r => r.queued) ? "It's queued" : "It's live"}</div>
                <div style={{ fontSize: 12.5, color: C.inkMid, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{liveSheet.title}</div>
              </div>
            </div>
            <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12 }}>
              {liveSheet.rows.map((r, i) => {
                const pl = channel(r.key) || PLATFORMS.find(p => p.key === r.key);
                return (
                  <div key={r.key} style={{ display: "flex", alignItems: "center", gap: 10, padding: "12px 14px", borderTop: i ? `1px solid ${C.border}` : "none" }}>
                    <span style={{ fontSize: 15 }}>{r.ok ? "✓" : "⚠"}</span>
                    <span style={{ flex: 1, minWidth: 0 }}>
                      <span style={{ display: "block", fontSize: 14, fontWeight: 700, color: C.ink }}>{pl?.label || r.key}</span>
                      {!r.ok && <span style={{ display: "block", fontSize: 11.5, color: C.red }}>{r.error}</span>}
                      {r.queued && <span style={{ display: "block", fontSize: 11.5, color: C.inkMid }}>Uploaded as a draft · goes live {r.queued} from the Etsy queue</span>}
                    </span>
                    {r.ok && r.url && <a href={r.url} target="_blank" rel="noreferrer" style={{ fontSize: 13, fontWeight: 800, color: C.ink, border: `1px solid ${C.border}`, borderRadius: 8, padding: "6px 12px", textDecoration: "none", whiteSpace: "nowrap" }}>View live ↗</a>}
                  </div>
                );
              })}
            </div>
            <button type="button" onClick={() => setLiveSheet(null)} style={{ marginTop: 14, width: "100%", padding: "12px 0", borderRadius: 10, border: "none", background: C.ink, color: "#FAF0DC", fontWeight: 800, fontSize: 14, cursor: "pointer" }}>Done</button>
          </div>
        </div>
      )}
      {tradeAsk && (
        <TradeAskModal listing={tradeAsk.listing} initial={tradeAsk.initial}
          onDone={a => { tradeAsk.res(a); setTradeAsk(null); }} />
      )}
      {bulkSold && (
        <BulkMarkSoldModal rows={bulkSold.rows} skipped={bulkSold.skipped}
          onSave={async (rows, form, prices) => {
            const msg = await handleBulkMarkSold(rows, form, prices);
            showToast(bulkSold.skipped ? `${msg} · ${bulkSold.skipped} already sold, skipped` : msg, 8000);
            bulkSold.done(true); setBulkSold(null);
          }}
          onClose={() => { bulkSold.done(false); setBulkSold(null); }} />
      )}
      {soldModal && (
        <MarkSoldModal
          listing={soldModal}
          orders={orders}
          onSave={handleMarkSold}
          onClose={() => setSoldModal(null)}
        />
      )}
    </div>
  );
}
