import { requireUser, hasStoreSecret, adminClient, cronKeyOk } from "../lib/auth.js";
import { aiFetch } from "../lib/ai-meter.js";
import { houseDescription, BODY_VOICE, withoutAtyAbout } from "../lib/houseDescription.js";
/**
 * Listing Manager API — cross-platform publishing hub
 * Supports: Etsy, Shopify (Earth Editions), Shopify (Atyahara), eBay (future)
 *
 * Actions: ai_generate, publish_etsy, unpublish_etsy,
 *          publish_shopify, unpublish_shopify
 */

import { getEtsyAccessToken, etsyShop, etsyApiKey, withEtsyShop, shopKeyOf, ETSY_SHOPS } from "../lib/etsy-auth.js";
import { createClient } from "@supabase/supabase-js";
import { isRowKey, readRows, upsertRow } from "../lib/app-rows.js";
import { endEbayItem } from "./ebay.js";
import { storeOrderRows } from "../lib/storeOrderRows.js";
import { withStandLine } from "../lib/standLine.js";
import { etsySafe, etsySafeTags } from "../lib/etsyWords.js";
import { rajSnapshot, rajFallback } from "../lib/raj.js";
import { runAgent } from "../lib/agents.js";
import { rajAudit } from "../lib/raj-audit.js";
import { draftFixes } from "../lib/raj-fixes.js";
import { EE_SECTIONS, eeSectionFor } from "../lib/eeSections.js";
import { ETSY_CATEGORIES, SHAPES } from "../lib/listingCategories.js";
import { girtonTick, sirTelegram } from "../lib/girton.js";
import { parseListingCaption, aiListingDraft, buildListingDraft, usdInrRate } from "../lib/listingDraft.js";
import { decide as girtonDecide } from "../lib/girton-proposals.js";

const MEDIA_BUCKET = "ng-media";

function mediaStoragePath(url) {
  if (typeof url !== "string" || !url) return "";
  const marker = `/storage/v1/object/public/${MEDIA_BUCKET}/`;
  const index = url.indexOf(marker);
  if (index < 0) return "";
  return decodeURIComponent(url.slice(index + marker.length).split("?")[0]);
}

async function deleteSourceVideo(url) {
  const path = mediaStoragePath(url);
  const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!path) return { deleted: false, skipped: true, reason: "not_erp_media_url" };
  if (!supabaseUrl || !serviceKey) {
    return { deleted: false, skipped: true, reason: "SUPABASE_SERVICE_ROLE_KEY_missing" };
  }
  const client = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const { error } = await client.storage.from(MEDIA_BUCKET).remove([path]);
  if (error) return { deleted: false, error: error.message };
  return { deleted: true, path };
}

// Days the ERP keeps its own copy after Shopify first reports READY. Deleting makes
// Shopify the ONLY copy, so the grace window covers a rejected transcode or the
// product being unpublished/deleted (e.g. a Deals item coming down) soon after.
const VIDEO_GRACE_DAYS = 7;

async function cleanupReadyVideo(listing, result, platformKey) {
  if (
    String(result?.videoStatus || "").toUpperCase() !== "READY" ||
    !result?.videoUrl ||
    listing?.videoStoragePolicy !== "delete_after_shopify_ready" ||
    !listing?.video ||
    listing.video === result.videoUrl
  ) return result;
  const prevReadyAt = listing?.platforms?.[platformKey]?.videoReadyAt || listing?.videoReadyAt || "";
  const readyMs = prevReadyAt ? Date.parse(prevReadyAt) : NaN;
  if (!Number.isFinite(readyMs)) {
    // First confirmed READY — start the clock, delete nothing yet.
    return { ...result, videoReadyAt: new Date().toISOString(), videoStorageCleanup: { deleted: false, skipped: true, reason: "grace_started", graceDays: VIDEO_GRACE_DAYS } };
  }
  const ageDays = (Date.now() - readyMs) / 86400000;
  if (ageDays < VIDEO_GRACE_DAYS) {
    return { ...result, videoReadyAt: prevReadyAt, videoStorageCleanup: { deleted: false, skipped: true, reason: "within_grace", daysLeft: Math.max(0, +(VIDEO_GRACE_DAYS - ageDays).toFixed(1)) } };
  }
  const cleanup = await deleteSourceVideo(listing.video);
  return { ...result, videoReadyAt: prevReadyAt, videoStorageDeleted: cleanup.deleted, videoStorageCleanup: cleanup };
}

/* ── Etsy constants ────────────────────────────────────────────────────────── */
/* The shop and its key come from the request's shop (lib/etsy-auth.js):
   Atyahara unless the request says EarthEditions. */

/* Etsy allows a few calls a second; a publish (fields, photos, video, then
   going live) can burst past that and get "Exceeded per second rate limit",
   which used to fail the publish outright. Wait and try again instead. */
async function etsyFetch(url, opts) {
  for (let i = 0; ; i++) {
    const r = await fetch(url, opts);
    if (r.status !== 429 && !(r.status === 404 && i < 3 && /rate limit/i.test(await r.clone().text().catch(() => "")))) return r;
    if (i >= 4) return r;
    await new Promise(s => setTimeout(s, 600 * (i + 1)));
  }
}
async function etsyHeaders(json = true) {
  const token = await getEtsyAccessToken();
  return {
    "x-api-key": etsyApiKey(),
    "Authorization": `Bearer ${token}`,
    ...(json ? { "Content-Type": "application/json" } : {}),
  };
}

const listingSku = listing => String(listing?.sku || listing?.listing_order_id || listing?.id || "").trim();

// Shipping profile IDs (from Atyahara shop)
const ETSY_SHIPPING = {
  under35:  226959740451,  // listings under $35
  above35:  127830730749,  // listings above $35
  above350: 260361925431,  // listings above $350
};

/* A profile id that the shop has since deleted is rejected by Etsy at publish,
   and the listing goes nowhere. The shop's live profiles are read once and the
   chosen id checked against them, falling back to one that does exist rather
   than to a number that used to. */
const etsyShippingCache = new Map();   // per shop
async function etsyShippingProfiles(hdrs) {
  if (etsyShippingCache.has(etsyShop().key)) return etsyShippingCache.get(etsyShop().key);
  try {
    const { "Content-Type": _drop, ...bare } = hdrs;
    const r = await etsyFetch(`https://openapi.etsy.com/v3/application/shops/${etsyShop().id}/shipping-profiles`, { headers: bare });
    if (!r.ok) return [];
    const live = ((await r.json())?.results || []).map(p => ({ id: p.shipping_profile_id, label: p.title || "" }));
    etsyShippingCache.set(etsyShop().key, live);
    return live;
  } catch { return []; }
}
const USA_PROFILE_RE = /\b(usa|u\.s\.a|domestic|united states)\b/i;
async function resolveShippingProfile(wanted, hdrs, { preferUsa = false } = {}) {
  const live = await etsyShippingProfiles(hdrs);
  if (!live.length) return wanted;                       // nothing to check against
  const usa = live.find(p => USA_PROFILE_RE.test(p.label));
  // Stock already in the States ships from there, whatever the price band says.
  if (preferUsa && usa) return usa.id;
  if (live.some(p => String(p.id) === String(wanted))) return wanted;
  console.warn(`Etsy shipping profile ${wanted} is not on the shop any more — using ${(usa || live[0]).label}`);
  return (usa || live[0]).id;
}

/* Sections are named on Etsy and numbered underneath, and the number is what
   goes out — but the number is also what quietly becomes somebody else's
   section. Where a listing names the section it wants, the name is looked up
   against the shop and wins over any id carried along with it. */
const etsySectionCache = new Map();   // per shop
async function resolveSectionId(listing, hdrs) {
  const wantName = String(listing.etsy_section_name || "").trim();
  if (!wantName) return null;
  try {
    // Re-read every 10 minutes: a section made by hand on Etsy shows up without a cold start.
    if (!etsySectionCache.has(etsyShop().key) || Date.now() - (etsySectionCache.get(etsyShop().key).at || 0) > 600e3) {
      const { "Content-Type": _drop, ...bare } = hdrs;
      const r = await etsyFetch(`https://openapi.etsy.com/v3/application/shops/${etsyShop().id}/sections`, { headers: bare });
      if (!r.ok) return null;
      const list = ((await r.json())?.results || []).map(x => ({ id: x.shop_section_id, title: decodeHtmlish(x.title || "") }));
      list.at = Date.now();
      etsySectionCache.set(etsyShop().key, list);
    }
    const norm = t => t.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const sections = etsySectionCache.get(etsyShop().key);
    const hit = sections.find(x => norm(x.title) === norm(wantName))
      || sections.find(x => norm(x.title).startsWith(norm(wantName)));
    return hit ? hit.id : null;
  } catch { return null; }
}
/* EarthEditions files a piece by what it is: lib/eeSections.js. */
// The section by that name on the current shop, made there if it isn't yet.
/* Sections Sir makes on the shop by hand for one kind of piece. A piece of
   that kind goes there when the section exists; none is ever made from here. */
const EE_OWN_SECTIONS = [
  [/\bmini\s*hearts?\b/i, ["Mini Hearts", "Mini Heart"]],
  [/\bpalm\s*stones?\b/i, ["Palmstones", "Palm Stones", "Palmstone", "Palm Stone"]],
];
async function eeOwnSectionId(listing, hdrs) {
  const t = `${listing.title || ""} ${listing.etsy_title || ""} ${listing.shape || ""}`;
  for (const [re, names] of EE_OWN_SECTIONS) {
    if (!re.test(t)) continue;
    for (const name of names) { const id = await resolveSectionId({ etsy_section_name: name }, hdrs); if (id) return id; }
  }
  return null;
}
async function eeSectionId(listing, hdrs) {
  return (await eeOwnSectionId(listing, hdrs)) || ensureSection(eeSectionFor(listing), hdrs);
}
let lastSectionError = "";
async function ensureSection(name, hdrs) {
  const found = await resolveSectionId({ etsy_section_name: name }, hdrs);
  if (found) return found;
  try {
    const r = await etsyFetch(`https://openapi.etsy.com/v3/application/shops/${etsyShop().id}/sections`, {
      method: "POST", headers: { ...hdrs, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ title: name }).toString(),
    });
    if (!r.ok) { lastSectionError = `${r.status} ${await r.text().catch(() => "")}`.slice(0, 300); console.error(`Etsy section "${name}" couldn't be made:`, lastSectionError); return null; }
    const made = await r.json();
    etsySectionCache.get(etsyShop().key)?.push({ id: made.shop_section_id, title: name });
    return made.shop_section_id || null;
  } catch (e) { console.error(`Etsy section "${name}":`, e.message); return null; }
}
// Etsy hands section titles back HTML-escaped — "Collector&#39;s Corner".
const decodeHtmlish = t => String(t).replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/&amp;/g, "&");
const ETSY_RETURN_POLICY = 1290534528477; // 14 days, no exchanges — Atyahara's
// Any other shop: the first return policy it has set up on Etsy.
async function firstReturnPolicy() {
  try {
    const { "Content-Type": _drop, ...bare } = await etsyHeaders();
    const r = await etsyFetch(`https://openapi.etsy.com/v3/application/shops/${etsyShop().id}/policies/return`, { headers: bare });
    return r.ok ? ((await r.json())?.results || [])[0]?.return_policy_id || null : null;
  } catch { return null; }
}

// Section ID map: shape/type → Etsy section
const ETSY_SECTIONS = {
  "Sphere": 28345880, "Spheres": 28345880,
  "Heart": 58185469, "Hearts": 58185469, "Mini Hearts": 58185469,
  "Palmstone": 30952509, "Palmstones": 30952509, "Mini Palmstones": 30952509,
  "Bracelet": 28345876, "Bracelets": 28345876, "Chips Bracelets": 28345876,
  "Bowl - 2 inch": 30949825, "Bowl - 3 inch": 30949825, "Bowl - 4 inch": 30949825,
  "Bowl - 5 inch": 30949825, "Bowl - 6 inch": 30949825, "Bowl - 7 inch": 30949825,
  "Bowl - 8 inch": 30949825, "Bowl-10\"": 30949825,
  "Tower": 30692617, "Freeform": 30692617, "Double Point": 30692617,
  "Pendant": 30843294, "Pendants": 30843294, "Pendulum": 30843294,
  "Chips": 50040802,
  "Tumbled": 28345870,
  "Mineral": 28361899, "Rough": 30789512, "Specimen": 28361899,
  "Egg": 58326407, "Shivalingam": 58326407,
  "Skull": 28345884, "Animal": 28345884, "Ganesha - 1 inch": 58218908,
  "Pyramid": 50040802,
  "Mala": 30468353, "Wellness": 30146745,
  "Collector": 58168978,
};

/* Etsy taxonomy IDs, verified against /v3/application/seller-taxonomy/nodes.
   The old numbers here were guesses and every one of them was wrong — 1003 is
   "Decorative Bowls", not "Crystals & Healing Stones", which is why geodes were
   publishing as bowls. The listing form now sends an explicit
   `etsy_taxonomy_id` per category preset; this map is only the fallback for a
   listing saved before that existed. */
const ETSY_TAXONOMY = {
  "Jewellery":      1195,  // Jewelry > Bracelets > Beaded Bracelets
  "Healing/Reiki":  1158,  // Spirituality & Religion > Prayer Beads & Charms > Metaphysical Crystals
  "Lapidary":       1158,
  "Carvings":       2869,  // Home Decor > Home Accents > Statues
  "Decor":         12490,  // Home Decor > Home Accents
  "Mineral":        1893,  // Home Decor > Home Accents > Rocks & Geodes
  "Rough":          1959,  // Spirituality & Religion > Natural Curios > Mineral
  "default":        1158,
};

/* ── Dimensions & weight ──────────────────────────────────────────────────────
   Etsy carries physical size twice: as listing-level item_* fields, and again as
   per-taxonomy attributes (the Width/Height/Depth boxes on the listing page,
   whose property ids differ between categories). Both were being left empty, so
   Etsy fell back to suggesting numbers it had read off the photos. */
const DIM_UNITS = {
  mm: { api: "mm", scale: "Millimeters", toMm: 1 },
  cm: { api: "cm", scale: "Centimeters", toMm: 10 },
  m:  { api: "m",  scale: "Meters",      toMm: 1000 },
  in: { api: "in", scale: "Inches",      toMm: 25.4 },
  ft: { api: "ft", scale: "Feet",        toMm: 304.8 },
  yd: { api: "yd", scale: "Yards",       toMm: 914.4 },
};
const WEIGHT_UNITS = { g: "g", kg: "kg", oz: "oz", lb: "lb" };

function normDimUnit(u) {
  const k = String(u || "").trim().toLowerCase();
  if (DIM_UNITS[k]) return k;
  if (/^milli|^mm/.test(k)) return "mm";
  if (/^centi|^cm/.test(k)) return "cm";
  if (/^inch|^in\b|^"/.test(k)) return "in";
  if (/^feet|^foot|^ft/.test(k)) return "ft";
  if (/^met|^m$/.test(k)) return "m";
  if (/^yard|^yd/.test(k)) return "yd";
  return "";
}

/* "969g", "1.2 kg", "12.5" (bare number = grams, the unit the shop weighs in). */
/* Etsy takes materials as a list, each only letters, numbers and spaces (a
   comma, hyphen or apostrophe is "contains invalid characters"), at most 13,
   each up to 45 characters. The ERP's material can name several stones
   ("Scolecite, Stilbite", "Ruby in Zoisite / Kyanite"), so it is split on
   those, and what else Etsy refuses is taken out ("Tiger's Eye" → "Tigers Eye"). */
function etsyMaterials(material) {
  const out = [], seen = new Set();
  for (const part of String(etsySafe(material) || "").split(/\s*(?:[,;/&+|]|\band\b)\s*/i)) {
    const m = part.replace(/['’`]/g, "").replace(/[^\p{L}\p{Nd}\s]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, 45).trim();
    if (!m || seen.has(m.toLowerCase())) continue;
    seen.add(m.toLowerCase());
    out.push(m);
    if (out.length === 13) break;
  }
  return out;
}

function parseWeight(raw) {
  const m = String(raw ?? "").match(/([\d.]+)\s*(kgs?|kilograms?|g|gm|grams?|oz|ounces?|lbs?|pounds?)?/i);
  if (!m || !m[1] || !isFinite(+m[1]) || +m[1] <= 0) return null;
  const u = String(m[2] || "g").toLowerCase();
  let unit = /^k/.test(u) ? "kg" : /^o/.test(u) ? "oz" : /^(lb|pound)/.test(u) ? "lb" : "g";
  let v = +m[1];
  /* Etsy's editor shows weight as two boxes — kg + g, or lb + oz — and refuses
     to save a listing whose small box is 1000 g or 16 oz and over, or has
     decimals ("Item weight" error). So 3406 g goes as 3.406 kg (3 kg 406 g),
     grams are whole, and ounces past a pound become pounds. */
  if (unit === "g" && v >= 1000) { unit = "kg"; v = v / 1000; }
  if (unit === "oz" && v >= 16) { unit = "lb"; v = v / 16; }
  v = unit === "g" ? Math.max(1, Math.round(v)) : unit === "kg" ? Math.round(v * 1000) / 1000 : unit === "lb" ? Math.round(v * 16) / 16 : Math.round(v * 10) / 10;
  return { value: v, unit: WEIGHT_UNITS[unit] };
}

/* The form's own width/height/depth win; a plain "92 x 133 x 50 mm" or "45mm"
   typed in the free-text Size box is read as a fallback rather than dropped. */
function listingDimensions(listing) {
  const unit = normDimUnit(listing.dim_unit) || "mm";
  const num = v => { const n = parseFloat(v); return isFinite(n) && n > 0 ? +n.toFixed(2) : null; };
  let width = num(listing.width), height = num(listing.height), depth = num(listing.depth);

  if (!width && !height && !depth && !String(listing.size || "").trim()) {
    /* No dimensions and no size: read them off the title, then the Etsy
       title, then the description — "55mm", "3 inch", "40 x 30 mm",
       "25-35mm" (the top of a range). A weight (79g) is never taken. */
    const re = /(\d+(?:\.\d+)?)(?:\s*[-–]\s*(\d+(?:\.\d+)?))?\s*(?:[x×]\s*(\d+(?:\.\d+)?)\s*)?(?:[x×]\s*(\d+(?:\.\d+)?)\s*)?(mm|cm|inch(?:es)?|in\b)/i;
    for (const t of [listing.title, listing.etsy_title, listing.etsy_ee_title, listing.description]) {
      const m = String(t || "").match(re);
      if (!m) continue;
      const w = num(m[2] || m[1]);
      if (!w) continue;
      const u = normDimUnit(m[5]) || "mm";
      const h = m[3] ? num(m[3]) : null, d = m[4] ? num(m[4]) : null;
      const round = /sphere|ball|orb/i.test(`${listing.shape || ""} ${listing.title || ""}`);
      return { width: w, height: h || (round ? w : null), depth: d || (round ? w : null), unit: u };
    }
  }
  if (!width && !height && !depth) {
    const size = String(listing.size || "");
    const parts = size.match(/([\d.]+)\s*(?:[x×*]\s*([\d.]+))?\s*(?:[x×*]\s*([\d.]+))?/);
    const su = normDimUnit((size.match(/(mm|cm|m|in|inch(?:es)?|ft|feet|yd)\b/i) || [])[1]) || unit;
    if (parts && parts[1]) {
      const scaled = [parts[1], parts[2], parts[3]].map(v => (v ? num(v) : null));
      [width, height, depth] = scaled;
      // A sphere's one size is its diameter: the same every way.
      if (width && !height && !depth && /sphere|ball|orb/i.test(`${listing.shape || ""} ${listing.title || ""}`)) height = depth = width;
      return { width, height, depth, unit: su };
    }
  }
  return { width, height, depth, unit };
}

/* Etsy names each taxonomy's Width/Height/Depth with its own property id and its
   own set of scales (Rocks & Geodes offers Millimeters, Metaphysical Crystals
   only Inches/Centimeters), so the ids and the unit are resolved per listing and
   the value converted into a scale the category actually offers. */
async function etsyTaxonomyProperties(taxonomyId, hdrs) {
  try {
    const r = await fetch(
      `https://openapi.etsy.com/v3/application/seller-taxonomy/nodes/${taxonomyId}/properties`,
      { headers: { "x-api-key": etsyApiKey(), Accept: "application/json" } }
    );
    if (!r.ok) return [];
    return (await r.json())?.results || [];
  } catch { return []; }
}


/* ── Claude AI helper ──────────────────────────────────────────────────────── */
/* The same list the form's Shape picker offers, so the answer always fits it.
   A bowl answers with its size ("Bowl - 2 inch"); "Mineral" is for a raw
   specimen or cluster, not a catch-all. */
const SHAPE_WORDS = SHAPES.join(", ");
/* A prompt in, the model's JSON out: the same providers aiGenerate uses. */
async function aiJson(prompt, maxTokens = 3000) {
  let text = "";
  if (process.env.OPENAI_KEY || process.env.OPENAI_API_KEY) {
    const r = await aiFetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.OPENAI_KEY || process.env.OPENAI_API_KEY}` },
      body: JSON.stringify({ model: process.env.LISTING_AI_MODEL || "gpt-4.1-mini", max_tokens: maxTokens, response_format: { type: "json_object" }, messages: [{ role: "user", content: prompt }] }),
    }, "raj-fixes");
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`AI error: ${data?.error?.message || r.status}`);
    text = data.choices?.[0]?.message?.content || "";
  } else if (process.env.ANTHROPIC_KEY) {
    const r = await aiFetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": process.env.ANTHROPIC_KEY, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "claude-haiku-4-5", max_tokens: maxTokens, messages: [{ role: "user", content: prompt }] }),
    }, "raj-fixes");
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`AI error: ${data?.error?.message || r.status}`);
    text = data.content?.[0]?.text || "";
  } else throw new Error("No AI key is set in Vercel (OPENAI_KEY).");
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error("The AI's reply couldn't be read — try again.");
  return JSON.parse(m[0]);
}

// The Atyahara shop keeps its "About Atyāhāra"; the EarthEditions shop never shows it.
const ownShopText = d => etsyShop().key === "atyahara" ? d : withoutAtyAbout(d);

async function aiGenerate(listing) {
  const { title, description, material, shape, origin, size, weight, tags = [], productType } = listing;
  /* A repeatable line (many alike, one picked from stock) sells on the
     EarthEditions shop, so its buyer is told what they'll actually receive,
     not sold a one-off piece. */
  const repeatable = listing.type === "repeatable" || (+listing.qty || 0) > 1;
  /* A bulk lot (a kilo of 8-11 stones, the Wholesale Deals section): the
     buyer gets several pieces, and Sir's terms for it are part of the listing. */
  const lot = /\bwholesale\b|\bbulk\b|\blots?\b|\b\d+\s*(?:-|–|to)\s*\d+\s*(?:stones|pieces|pcs)\b|\bper\s*kg\b|\bin\s*1\s*kg\b/i
    .test(`${title} ${description || ""} ${listing.etsy_ee_section || ""}`);
  /* Repeatables use the shop's house format (lib/houseDescription.js, the same
     one the Telegram lister writes): the model writes the one paragraph, and
     the receive line, spec block and photo note are put round it word for word.
     EarthEditions carries no "About Atyāhāra". */
  const etsyDescSpec = repeatable
    ? `the one descriptive paragraph only, about this stone. ${BODY_VOICE.replace(/^Write the paragraph only — one of them, /, "One paragraph, ")} Describe the stone in general, not one specific piece: the buyer gets one like the photos.`
    : `the one descriptive paragraph only, about this exact piece. ${BODY_VOICE.replace(/^Write the paragraph only — one of them, /, "One paragraph, ")} No spec list, no brand paragraph, no shipping note: those are added round it.`;

  /* A repeatable's title: what buyers type first, singular (they get one), then
     size, look and use. "Lapidary" and the like are trade words nobody searches. */
  const etsyTitleSpec = repeatable
    ? `60-100 chars, no ALL CAPS. Start with the phrase buyers search, singular: "<Stone> <Shape>" (e.g. "Sunstone Heart"). Then, comma-separated: the size in mm with "Mini" if under 35mm, "Polished Crystal <Shape>"; a short colour/look phrase only if the description or stone makes it certain (e.g. "Green Feather Pattern"); the use buyers search ("Pocket Stone", "Worry Stone", "Palm Stone", "Desk Sphere"); and "from <origin>" if given. Singular even though there are several in stock, unless the title says a set or lot.${lot ? ` This is a BULK LOT: say so up front after the stone and shape, with the weight and count from Sir's notes, e.g. "Blue Kyanite Palm Stone 1 kg Lot, 8-11 Stones 45-80mm, Wholesale Polished Crystal from India".` : ""} Never use: Lapidary, Specimen-grade, Heart Shaped (say Heart), Natural as the first word, healing claims.`
    /* An exact piece: the house rules the photo-shoot writer follows
       (lib/listingDraft.js), so Fill with AI doesn't give a lowercase run of
       keywords ("okenite mineral specimen 240mm large natural white crystal
       cluster display piece", Sir 21 Dec 2026). */
    : `55-95 chars, Title Case, no ALL CAPS, no emoji. Shape it as: [size in mm, if worth leading with] <Stone> <Form>, then only when there is something real to say a separator (" — " or ":") and a short phrase that earns the search: the locality, the colour, a feature. Keep the form word Sir's title uses (a geode stays a Geode, never "Mineral Specimen" or "Cluster"). One form word only: never "Geode Specimen" or "Cluster Specimen". No filler: "Large Natural White Crystal Cluster Display Piece", "Natural Mineral Specimen", "Beautiful Crystal" say nothing, so end at the stone and form if there's nothing real. A locality only if the origin or Sir's notes give it. E.g. "240mm Okenite Geode — Soft White Cotton-Ball Crystals" or "Cavansite on Stilbite: Wagholi, India".`;
  const prompt = `You are an expert e-commerce copywriter for ${repeatable ? "EarthEditions, a crystal shop selling well-priced natural stones made in India" : "a premium crystal/gemstone shop called Atyahara"}.
Generate platform-optimised listing content for this product. Return ONLY valid JSON.

Product:
- Title: ${title}
- Material: ${material || ""}
- Shape/Form: ${shape || ""}
- Origin: ${origin || ""}
- Size: ${size || ""}
- Weight: ${weight || ""}
- Type: ${productType || ""}
${(listing.variations || []).filter(v => v?.name && (v.options || []).some(o => o.label)).map(v => `- Options buyers choose — ${v.name}: ${(v.options || []).map(o => o.label).filter(Boolean).join(" / ")} (the tags must cover each option, e.g. a pendulum tag when Pendulum is one)
`).join("")}- Stock: ${repeatable ? `repeatable line, ${+listing.qty || "several"} alike in stock — the buyer gets one like the photos` : "one of a kind — the buyer gets this exact piece"}
- Dimensions: ${[listing.width, listing.height, listing.depth].filter(Boolean).join(" × ")}${listing.dim_unit ? " " + listing.dim_unit : ""}
- Sir's notes (the description he wrote — follow them: every fact, material and use named here is true and must show in the title, description and tags, e.g. "can be used as a pendant or a pendulum" means tags for both): ${description || ""}
- Tags: ${tags.join(", ")}

Return JSON with these fields:
{
  "etsy_title": ${JSON.stringify(etsyTitleSpec)},
  "ebay_title": "eBay search title, 60-80 chars, never over 80. eBay matches the words typed, so pack the words a buyer searches, most important first, no filler or commas: stone, shape${repeatable ? " (singular)" : ""}, size in mm, weight if given, Polished/Raw, Crystal, the use (Pocket Worry Stone, Display Sphere), origin. No ALL CAPS, no L@@K/WOW, no healing claims, no 'Lapidary'. E.g. 'Sunstone Heart 25mm Mini Polished Crystal Pocket Worry Stone India'",
  "etsy_description": ${JSON.stringify(etsyDescSpec)},
  "terms": ${JSON.stringify(`What Sir's notes tell the buyer beyond the stone itself — what they receive (count, size, weight), made to order and how long it takes, bulk savings and free-shipping offers, ordering more, price notes. Keep his wording and every number, as short paragraphs separated by a blank line; fix only spelling (British). If the notes cover several shapes, keep only the line for this piece's shape${(listing.variations || []).length ? " and its options" : ""}. Never a phone number, WhatsApp, iMessage or email — say "message us" instead. Empty string if the notes say nothing of the sort.`)},
  "etsy_tags": ${repeatable ? JSON.stringify(["exactly 13 strings, each under 20 chars, all phrases a shopper types into Etsy search", "stone + shape (e.g. sunstone heart)", "the shape's other names (mini heart, crystal heart, pocket stone, worry stone, palm stone)", "colour or look words only if certain", "gift phrases (crystal gift, gift for her)", "origin + stone (e.g. indian sunstone)", lot ? "for this bulk lot: wholesale crystals, bulk crystals, crystal lot and the like" : "never trade words nobody searches: lapidary, specimen grade, cabochon rough, wholesale"]) : '["exactly 13 strings", "each under 20 chars", "mix of material", "shape", "healing use", "chakra", "origin", "gift keywords"]'},
  "shopify_title": "clean concise title, max 70 chars",
  "shopify_description": "HTML body with <p> and <ul> tags, professional, SEO-friendly, 200-300 words",
  "shopify_tags": "20+ comma-separated tags for Shopify SEO",
  "seo_title": "max 70 chars for meta title",
  "seo_description": "max 155 chars for meta description",
  "etsy_category": ${JSON.stringify(`the Etsy category that fits this piece best, as its key — one of: ${ETSY_CATEGORIES.map(c => `${c.value} (${c.label})`).join(", ")}`)},${Array.isArray(listing._ee_sections) && listing._ee_sections.length ? `
  "ee_section": ${JSON.stringify(`the EarthEditions shop section this piece belongs in, exactly as written — one of: ${listing._ee_sections.slice(0, 40).join(" | ")}. A section named for this kind of piece (e.g. Mini Hearts for a small heart) beats a broad one`)},` : ""}
  "suggested_section": "one of: Spheres, Hearts, Palmstones, Bracelets, Towers & Freeforms, Pendants & Pendulums, Tumbled Stones, Mineral Specimens, Rough Stones, Gemstone Bowls and More, Collector's Corner, Wellness",
  "material": "the stone's name, e.g. Ruby in Zoisite — only if the title or description says it, else empty",
  "shape": "exactly one of: ${SHAPE_WORDS} — the one this piece is (a bowl: the Bowl size nearest its width in inches; Mineral only for a raw specimen or cluster), else empty",
  "origin": "the country it's from — only if the title or description says it, else empty",
  "size": "e.g. 165mm or 3 inch — only if stated, else empty",
  "finish": "e.g. Polished, Natural, Raw, Tumbled — what the surface is, from the title, shape or description (a cluster, geode or specimen is Natural unless it says polished), else empty"
}`;

  /* OpenAI first — it's the key the rest of the ERP runs on; Anthropic only
     when that isn't set. The reply is long (two descriptions and 30-odd tags),
     so the token cap has room for all of it: a cut-off reply is unparseable. */
  let text = "";
  if (process.env.OPENAI_KEY || process.env.OPENAI_API_KEY) {
    const r = await aiFetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.OPENAI_KEY || process.env.OPENAI_API_KEY}` },
      body: JSON.stringify({
        model: process.env.LISTING_AI_MODEL || "gpt-4.1-mini",
        max_tokens: 4000,
        response_format: { type: "json_object" },
        messages: [{ role: "user", content: prompt }],
      }),
    }, "listing-ai");
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`AI error: ${data?.error?.message || r.status}`);
    text = data.choices?.[0]?.message?.content || "";
  } else if (process.env.ANTHROPIC_KEY) {
    const r = await aiFetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": process.env.ANTHROPIC_KEY, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "claude-haiku-4-5", max_tokens: 4000, messages: [{ role: "user", content: prompt }] }),
    }, "listing-ai");
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`AI error: ${data?.error?.message || r.status}`);
    text = data.content?.[0]?.text || "";
  } else throw new Error("No AI key is set in Vercel (OPENAI_KEY).");
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) throw new Error("The AI's reply couldn't be read — try again.");
  const ai = JSON.parse(match[0]);
  // Trade words buyers never type: kept out of the tags whatever the model says.
  if (Array.isArray(ai.etsy_tags)) ai.etsy_tags = ai.etsy_tags.filter(t => !/\blapidary\b/i.test(String(t)));
  /* Every piece goes out in the house format (lib/houseDescription.js, the
     Telegram lister's): the receive line, the paragraph, the spec block, the
     photo note, and for Atyahara's one-of-a-kind pieces "About Atyāhāra". */
  {
    const dims = [listing.width, listing.height, listing.depth].filter(Boolean).join(" x ");
    ai.etsy_description = houseDescription({
      similar: repeatable, lot, terms: ai.terms || "", brand: repeatable || listing._brand === "earth" ? "earth" : "atyahara", title, body: ai.etsy_description,
      photos: (listing.images || []).length > 0,
      specs: { material: material || ai.material, finish: ai.finish, origin: origin || ai.origin, weight,
        dimensions: dims ? `${dims}${listing.dim_unit ? " " + listing.dim_unit : ""}` : (size || ai.size), pantone: listing.pantone || "" },
    });
  }
  return ai;
}

/* ── Price research ─────────────────────────────────────────────────────────
   The admin is whoever signs in without a staff profile (same rule as the
   app shell: staff are the people listed in ng-users-v1). */
async function isAdminUser(user) {
  const email = String(user?.email || "").toLowerCase();
  if (!email) return false;
  const sb = createClient(process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
  const { data } = await sb.from("app_data").select("value").eq("key", "ng-users-v1").maybeSingle();
  const v = typeof data?.value === "string" ? JSON.parse(data.value) : data?.value;
  return !(Array.isArray(v) ? v : []).some(u => String(u?.email || "").toLowerCase() === email);
}

const RESEARCH_STOP = new Set("the a an and or of for with from in on to by natural genuine real crystal crystals stone stones gemstone gem mineral minerals polished handmade raw piece large small big mini gift home decor rare quality high grade".split(" "));
const researchWords = t => [...new Set(String(t || "").toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter(w => w.length > 2 && !RESEARCH_STOP.has(w)))];
const sizeMm = t => { const m = String(t || "").match(/(\d+(?:\.\d+)?)\s*(mm|cm|inch|in|")\b/i); if (!m) return 0; const n = +m[1]; return /cm/i.test(m[2]) ? n * 10 : /mm/i.test(m[2]) ? n : n * 25.4; };

/* Etsy's own search — no AI, so it costs nothing. Ranked by how many of the
   piece's words each listing shares, with a plain note on why it's close. */
async function researchEtsy(listing) {
  const stone = String(listing.material || "").trim(), shape = String(listing.shape || "").trim();
  const q = [stone, shape].filter(Boolean).join(" ") || String(listing.title || "").split(/[—|,-]/)[0];
  const url = `https://openapi.etsy.com/v3/application/listings/active?keywords=${encodeURIComponent(q.trim())}&limit=50&sort_on=score`;
  const r = await fetch(url, { headers: await etsyHeaders(false) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Etsy search: ${d.error || r.status}`);
  const mine = researchWords(`${listing.title} ${stone} ${shape}`);
  const ourMm = sizeMm(listing.size) || sizeMm(listing.title);
  const scored = (d.results || []).filter(x => String(x.shop_id) !== String(etsyShop().id)).map(x => {
    const theirs = researchWords(x.title);
    const shared = mine.filter(w => theirs.includes(w));
    const mm = sizeMm(x.title);
    let score = shared.length;
    if (stone && x.title.toLowerCase().includes(stone.toLowerCase())) score += 3;
    if (shape && x.title.toLowerCase().includes(shape.toLowerCase().replace(/s$/, ""))) score += 2;
    if (ourMm && mm) score += Math.max(0, 2 - Math.abs(mm - ourMm) / ourMm * 4);
    const note = [
      stone && x.title.toLowerCase().includes(stone.toLowerCase()) ? `same stone` : "",
      shape && x.title.toLowerCase().includes(shape.toLowerCase().replace(/s$/, "")) ? `same shape` : "",
      ourMm && mm ? `${Math.round(mm)}mm vs ours ${Math.round(ourMm)}mm` : "",
      shared.length ? `shares “${shared.slice(0, 4).join(", ")}”` : "",
      x.num_favorers ? `${x.num_favorers} favourites` : "",
      x.quantity > 1 ? `${x.quantity} in stock (repeatable)` : "one of a kind",
    ].filter(Boolean).join(" · ");
    return { id: String(x.listing_id), title: x.title, url: x.url, where: "Etsy",
      price: x.price ? x.price.amount / x.price.divisor : 0, currency: x.price?.currency_code || "", note, score };
  }).sort((a, b) => b.score - a.score).slice(0, 12);
  // One batch call for their photos.
  if (scored.length) {
    try {
      const b = await etsyFetch(`https://openapi.etsy.com/v3/application/listings/batch?listing_ids=${scored.map(x => x.id).join(",")}&includes=Images`, { headers: await etsyHeaders(false) });
      const bd = await b.json();
      const img = Object.fromEntries((bd.results || []).map(x => [String(x.listing_id), x.images?.[0]?.url_170x135 || x.images?.[0]?.url_570xN || ""]));
      scored.forEach(x => { x.image = img[x.id] || ""; });
    } catch {}
  }
  return scored.map(({ score, ...x }) => x);
}

/* Anywhere online — one AI call with web search, only when asked for. */
async function researchWeb(listing) {
  const key = process.env.OPENAI_KEY || process.env.OPENAI_API_KEY;
  if (!key) throw new Error("No OpenAI key is set in Vercel (OPENAI_KEY).");
  const desc = [listing.title, listing.material && `stone: ${listing.material}`, listing.shape && `shape: ${listing.shape}`,
    listing.size && `size: ${listing.size}`, listing.weight && `weight: ${listing.weight}`, listing.origin && `origin: ${listing.origin}`].filter(Boolean).join("; ");
  const prompt = `Find up to 8 items for sale online that are most similar to this piece: ${desc}.
Look across Etsy, eBay, crystal shops' own sites and marketplaces. Prefer the same stone, shape and a similar size. Skip anything sold by "Atyahara" or "Earth Editions" (that's us).
Return ONLY JSON: {"items":[{"title":"","url":"the item's own page","where":"site or shop name","price":number,"currency":"USD|INR|GBP|EUR…","note":"one short line: how close it is to ours and why (stone, shape, size, quality)"}]}`;
  const content = [{ type: "input_text", text: prompt }];
  const img = (listing.images || [])[0];
  if (img) content.push({ type: "input_image", image_url: img });
  const r = await aiFetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: process.env.RESEARCH_AI_MODEL || "gpt-4.1-mini", tools: [{ type: "web_search_preview" }], input: [{ role: "user", content }], max_output_tokens: 2500 }),
  }, "price-research");
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`AI error: ${d?.error?.message || r.status}`);
  const text = d.output_text || (d.output || []).flatMap(o => o.content || []).map(c => c.text || "").join("");
  const m = text.match(/\{[\s\S]*\}/);
  let items = [];
  try { items = JSON.parse(m?.[0] || "{}").items || []; } catch {}
  return items.filter(x => /^https?:\/\//.test(x?.url || "")).slice(0, 8).map((x, i) => ({
    id: `w${i}`, title: String(x.title || ""), url: x.url, where: String(x.where || ""), price: +x.price || 0, currency: String(x.currency || "").toUpperCase(), note: String(x.note || ""), image: "",
  }));
}

/* ── Etsy: processing profile ("readiness state") ─────────────────────────────
   Publishing used to borrow whichever readiness_state_id the shop's most recent
   active listing happened to carry, so a ready-to-ship geode went out as "Made
   to order". The shop's own profiles are read instead: ready-to-ship, shortest
   turnaround, unless the listing is ticked made-to-order.

   The shop's rows come back as {readiness_state, min/max_processing_days};
   with none of them readable the feature degrades to sending nothing rather
   than sending the wrong profile. */
function readinessInfo(row = {}) {
  const min = +row.min_processing_days || 0;
  const max = +row.max_processing_days || min;
  const madeToOrder = String(row.readiness_state || "") === "made_to_order";
  const days = row.processing_days_display_label || (max && max !== min ? `${min}-${max} days` : `${min} day${min === 1 ? "" : "s"}`);
  return {
    id: row.readiness_state_id ?? null,
    min, max, madeToOrder,
    label: `${madeToOrder ? "Made to order" : "Ready to ship"} · ${days}`,
  };
}

/* Per shop, for as long as this function instance lives: the profiles change
   rarely, and pushing several pieces at once otherwise asks Etsy for them once
   per piece. Only a good answer is kept. */
const readinessCache = new Map();
async function etsyReadinessStates(hdrs) {
  const shopId = etsyShop().id;
  const hit = readinessCache.get(shopId);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.list;
  try {
    const { "Content-Type": _drop, ...bare } = hdrs;
    // etsyFetch waits out Etsy's rate limit; a plain fetch came back empty when
    // several pieces went up together, and the create then had no profile.
    const r = await etsyFetch(
      `https://openapi.etsy.com/v3/application/shops/${shopId}/readiness-state-definitions`,
      { headers: bare }
    );
    if (!r.ok) { console.error(`Etsy readiness profiles (${shopId}):`, r.status, await r.text().catch(() => "")); return []; }
    // The raw row rides along: Etsy has changed these field names before, and
    // seeing them beats guessing at why every profile reads "1 days".
    const list = ((await r.json())?.results || []).map(readinessInfo).filter(x => x.id);
    if (list.length) readinessCache.set(shopId, { at: Date.now(), list });
    return list;
  } catch (e) { console.error("Etsy readiness profiles:", e.message); return []; }
}

/* The listing's own pick wins; otherwise the fastest profile of the right kind. */
async function pickReadinessState(listing, hdrs) {
  if (listing.etsy_readiness_state_id) return +listing.etsy_readiness_state_id;
  const wantMadeToOrder = !!listing.etsy_made_to_order;
  const all = await etsyReadinessStates(hdrs);
  const pool = all.filter(x => x.madeToOrder === wantMadeToOrder);
  /* Stock sitting in the USA warehouse only moves when the shop is over for
     Denver or Tucson, so it takes the longest window the shop has rather than
     the shortest. It is still shorter than the truth — a processing profile of
     a few weeks has to be made on Etsy itself — but it does not promise
     tomorrow. */
  if (listing.etsy_slow_dispatch) {
    const slowest = (pool.length ? pool : all).sort((a, b) => (b.max - a.max) || (b.min - a.min))[0];
    if (slowest) return slowest.id;
  }
  const best = (pool.length ? pool : all).sort((a, b) => (a.min - b.min) || (a.max - b.max))[0];
  if (best) return best.id;

  // No definitions to go on: copy a live listing, but only one that isn't
  // made-to-order when this listing isn't — better nothing than the wrong one.
  try {
    const { "Content-Type": _drop, ...bare } = hdrs;
    const sample = await etsyFetch(
      `https://openapi.etsy.com/v3/application/shops/${etsyShop().id}/listings?state=active&limit=1`,
      { headers: bare }
    );
    const rid = (await sample.json())?.results?.[0]?.readiness_state_id;
    return wantMadeToOrder ? null : (rid || null);
  } catch { return null; }
}

/* ── Etsy: pick shipping profile based on price ────────────────────────────── */
function etsyShippingProfile(priceUSD) {
  const p = +priceUSD || 0;
  if (p >= 350) return ETSY_SHIPPING.above350;
  if (p >= 35)  return ETSY_SHIPPING.above35;
  return ETSY_SHIPPING.under35;
}

/* ── Etsy: upload one image (download from URL → multipart to Etsy) ──────── */
/* Says whether the photo went, and why not when it didn't.

   This used to return nothing on every path: a refused upload logged a line to
   a console nobody reads and the sync carried on as though the photo were
   there, then recorded the whole set as sent — so the next sync saw "no change"
   and never retried. A photo could go missing permanently and silently. */
async function uploadEtsyImage(listingId, imgUrl, rank, altText, authHdrs) {
  let imgResp;
  try {
    imgResp = await fetch(imgUrl);
    if (!imgResp.ok) return { ok: false, error: `couldn't fetch the photo (${imgResp.status})` };
  } catch (e) { return { ok: false, error: `couldn't fetch the photo: ${e.message}` }; }

  let buf;
  try { buf = await imgResp.arrayBuffer(); }
  catch (e) { return { ok: false, error: `couldn't read the photo: ${e.message}` }; }

  /* Etsy goes by the filename's extension, and a storage URL often carries none
     — "…/listing-photos/edited-1738" would have been sent as "photo-1.edited-1738".
     The response's own content-type is the reliable answer; the URL is the
     fallback for a host that doesn't send one. */
  const ctype = String(imgResp.headers.get("content-type") || "").toLowerCase();
  const urlExt = (imgUrl.split("?")[0].split("/").pop() || "").includes(".")
    ? imgUrl.split("?")[0].split(".").pop().toLowerCase().replace("jpeg", "jpg") : "";
  const ext  = ctype.includes("png") ? "png" : ctype.includes("webp") ? "webp"
    : ctype.includes("jpeg") || ctype.includes("jpg") ? "jpg"
    : ["png", "webp", "jpg", "gif"].includes(urlExt) ? urlExt : "jpg";
  const mime = ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg";

  const { "Content-Type": _ct, ...bare } = authHdrs;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const form = new FormData();
      form.append("image", new Blob([buf], { type: mime }), `photo-${rank}.${ext}`);
      form.append("rank", String(rank));
      form.append("overwrite", "false");
      form.append("alt_text", String(etsySafe(altText || "")).slice(0, 250));
      const r = await fetch(
        `https://openapi.etsy.com/v3/application/shops/${etsyShop().id}/listings/${listingId}/images`,
        { method: "POST", headers: bare, body: form }
      );
      if (r.ok) return { ok: true };
      const d = await r.json().catch(() => ({}));
      const why = d.error || d.error_description || d.message || `HTTP ${r.status}`;
      // A throttle clears in a moment; a refusal will not.
      if (r.status !== 429 && r.status < 500) {
        console.error("Etsy image upload error:", r.status, JSON.stringify(d));
        return { ok: false, error: why };
      }
    } catch (e) { console.error("Etsy image upload threw:", e.message); }
    await new Promise(r => setTimeout(r, 1100));
  }
  return { ok: false, error: "Etsy kept refusing the upload (rate limited)" };
}

/* ── Etsy: upload listing video (download from URL → multipart to Etsy) ────────
   Etsy allows ONE video per listing: MP4, ≤100MB, ~5–15s. Returns true on success. */
async function uploadEtsyVideo(listingId, videoUrl, authHdrs, name = "video") {
  try {
    const vResp = await fetch(videoUrl);
    if (!vResp.ok) { console.error("Etsy video fetch failed:", vResp.status); return false; }
    const buf  = await vResp.arrayBuffer();
    const mime = vResp.headers.get("content-type") || "video/mp4";
    const form = new FormData();
    form.append("video", new Blob([buf], { type: mime }), "video.mp4");
    form.append("name", String(name || "video").slice(0, 70));
    const { "Content-Type": _ct, ...bare } = authHdrs;
    const r = await fetch(
      `https://openapi.etsy.com/v3/application/shops/${etsyShop().id}/listings/${listingId}/videos`,
      { method: "POST", headers: bare, body: form }
    );
    if (!r.ok) {
      const d = await r.json().catch(() => ({}));
      console.error("Etsy video upload error:", r.status, JSON.stringify(d));
      return false;
    }
    return true;
  } catch (e) { console.error("Etsy video upload failed:", e.message); return false; }
}

/* ── Etsy: what video the listing is holding, and taking it off ───────────────
   Etsy allows one video per listing and does not swap it in place: an edited
   clip only arrives if the old one is deleted first. */
/* null when Etsy could not be asked, which is not the same as a listing with no
   photos — and telling the two apart is the whole point. Answering [] to a
   throttled request made the sync believe the listing was empty, so it uploaded
   a full set on top of the photos already there. That is where the doubles came
   from. One retry, because the usual reason is the per-second limit and a
   moment's wait clears it. */
async function etsyListingImages(listingId, authHdrs) {
  const { "Content-Type": _ct, ...bare } = authHdrs;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await etsyFetch(`https://openapi.etsy.com/v3/application/listings/${listingId}/images`, { headers: bare });
      if (r.ok) {
        const d = await r.json().catch(() => ({}));
        return Array.isArray(d?.results) ? d.results : [];
      }
      if (r.status !== 429 && r.status < 500) {
        console.error("Etsy images list failed:", r.status);
        return null;
      }
    } catch (e) { console.error("Etsy images list threw:", e.message); }
    await new Promise(r => setTimeout(r, 1100));
  }
  return null;
}

/* Says whether the photo actually went. A rejected DELETE answers with a
   response rather than throwing, so awaiting it and moving on counted a refusal
   as a deletion — and the upload that followed sat on top of a photo that was
   still there. */
async function deleteEtsyImage(listingId, imageId, authHdrs) {
  if (!imageId) return { ok: false, error: "no image id" };
  const { "Content-Type": _ct, ...bare } = authHdrs;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await etsyFetch(`https://openapi.etsy.com/v3/application/shops/${etsyShop().id}/listings/${listingId}/images/${imageId}`, { method: "DELETE", headers: bare });
      if (r.ok || r.status === 404) return { ok: true };   // gone is gone
      if (r.status !== 429 && r.status < 500) {
        const d = await r.json().catch(() => ({}));
        const why = d.error || d.error_description || d.message || `HTTP ${r.status}`;
        console.error("Etsy image delete failed:", r.status, imageId, why);
        return { ok: false, error: why };
      }
    } catch (e) { console.error("Etsy image delete threw:", e.message); }
    await new Promise(r => setTimeout(r, 1100));
  }
  return { ok: false, error: "Etsy kept refusing the delete (rate limited)" };
}

async function etsyListingVideos(listingId, authHdrs) {
  try {
    const { "Content-Type": _ct, ...bare } = authHdrs;
    const r = await etsyFetch(`https://openapi.etsy.com/v3/application/listings/${listingId}/videos`, { headers: bare });
    if (!r.ok) return [];
    const d = await r.json().catch(() => ({}));
    return Array.isArray(d?.results) ? d.results : [];
  } catch { return []; }
}

async function deleteEtsyVideo(listingId, videoId, authHdrs) {
  try {
    const { "Content-Type": _ct, ...bare } = authHdrs;
    const r = await fetch(
      `https://openapi.etsy.com/v3/application/shops/${etsyShop().id}/listings/${listingId}/videos/${videoId}`,
      { method: "DELETE", headers: bare }
    );
    return r.ok || r.status === 404;
  } catch { return false; }
}

/* ── Tags: the form is the record, the AI is a suggestion ──────────────────── */
/* Generate merges its tags into the listing's own chips, and those chips are
   what the seller then edits by hand — so the list on the form is the only one
   they can see and the only one they can change. Preferring the AI's snapshot
   over it meant a tag typed after Generate never reached Etsy, and a thin AI
   reply carrying "etsy_tags": [] published the listing with no tags at all,
   because an empty array is truthy and won the `||`.

   Title and description are the other way round on purpose: those have their
   own per-platform override boxes, folded into `_ai` on the way out, so there
   the `_ai` value *is* what the seller asked for. */
function curatedTags(own, suggested, maxLen = 20) {
  const list = Array.isArray(own) && own.length ? own
    : Array.isArray(suggested) ? suggested
    : typeof suggested === "string" ? suggested.split(",")
    : [];
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    // Etsy caps a tag at 20 characters and rejects the whole array if one is
    // over, which is how a single long AI tag could take all thirteen down
    // with it. Trimmed here rather than trusted; Shopify is far more generous,
    // so it passes its own limit in.
    const clean = String(raw || "").replace(/[^\p{L}\p{N}\s'-]/gu, " ").replace(/\s+/g, " ").trim();
    // Cut back to a whole word rather than leaving "a really very long t".
    let tag = clean.slice(0, maxLen).trim();
    if (clean.length > maxLen && tag.includes(" ")) tag = tag.slice(0, tag.lastIndexOf(" "));
    const key = tag.toLowerCase();
    if (!tag || seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  return out;
}

/* Etsy accepts the create, then keeps whatever tags it liked and says nothing
   about the rest. Reading the listing back is the only way to know the
   seller's tags actually landed — and telling them beats a green tick over an
   untagged listing, which is how this went unnoticed in the first place. */
async function verifyEtsyTags(listingId, expected, hdrs) {
  if (!expected.length) return null;
  try {
    const r = await etsyFetch(`https://openapi.etsy.com/v3/application/listings/${listingId}`, { headers: hdrs });
    if (!r.ok) return null;
    const live = ((await r.json())?.tags || []).map(t => String(t).toLowerCase());
    const missing = expected.filter(t => !live.includes(t.toLowerCase()));
    if (!missing.length) return null;
    console.warn(`[etsy] listing ${listingId}: kept ${live.length}/${expected.length} tags, missing ${JSON.stringify(missing)}`);
    return `Etsy kept ${live.length} of ${expected.length} tags — missing: ${missing.join(", ")}`;
  } catch { return null; }
}

/* The USA warehouse note the Telegram bot used to add to every description:
   no longer true, so it's taken out of anything sent to a platform. */
export const stripWarehouseNote = t => String(t || "").replace(/\n*\s*Please note: this piece is held in our USA warehouse[^\n]*\n?/gi, "\n").replace(/\n{3,}/g, "\n\n").trim();

/* ── Etsy: publish listing ─────────────────────────────────────────────────── */
/* Taking a listing off draft and putting it on sale. Etsy wants this as its own
   PATCH; the shop-scoped route is the more permissive one for drafts, and the
   global one is the fallback. Kept apart from creating a listing because a
   draft that already exists has to be able to go live on its own — which it
   could not, and is why pressing Publish on a draft said it had worked while
   Etsy went on showing a draft. */
async function activateEtsyListing(listingId, readinessStateId = null) {
  const hdrs = await etsyHeaders();
  const body = { state: "active", ...(readinessStateId ? { readiness_state_id: readinessStateId } : {}) };
  let r = await etsyFetch(`https://openapi.etsy.com/v3/application/shops/${etsyShop().id}/listings/${listingId}`,
    { method: "PATCH", headers: hdrs, body: JSON.stringify(body) });
  const first = r.ok ? null : await r.clone().json().catch(() => ({}));
  if (!r.ok) {
    r = await etsyFetch(`https://openapi.etsy.com/v3/application/listings/${listingId}`,
      { method: "PATCH", headers: hdrs, body: JSON.stringify(body) });
  }
  if (r.ok) return { ok: true };
  /* What Etsy says the listing is now settles it: renewing an expired listing
     can come back as an error and still go through, and the fallback route's
     "Resource not found" said nothing about why the first one failed. */
  try {
    const now = await etsyFetch(`https://openapi.etsy.com/v3/application/listings/${listingId}`, { headers: hdrs });
    if (now.ok && (await now.json())?.state === "active") return { ok: true };
  } catch { /* fall through to the error */ }
  const d = r.status === 404 && first ? first : await r.json().catch(() => ({}));
  const why = String(d.error || d.error_description || d.message || `HTTP ${r.status}`).slice(0, 180);
  console.error("Etsy activate failed:", r.status, JSON.stringify(d));
  return { ok: false, error: why };
}

/* ── Etsy queue: new pieces go live a few a day ─────────────────────────────
   Publishing to Etsy from the ERP uploads the piece as a draft (free) and
   queues it; this puts the drafts live at fixed times through the US day,
   when most buyers shop (orders since 2024 peak 11:00–19:00 Eastern; the
   weekday makes no difference). Etsy gives a new listing a short search
   boost, so a few every day keeps the shop in that window. Run hourly by
   Postgres (supabase/migrations/…_etsy_queue_cron.sql), which presents the
   key it holds in cron_keys. The ERP's Queue tab (src/etsyQueue.jsx) shares
   the timetable. */
const QUEUE_KEY = "ng-etsy-queue-v1";
const QUEUE_SETTINGS_KEY = "ng-etsy-queue-settings-v1";
// When the clock last knocked and what it did, so the Queue tab can tell a quiet hour from a stopped clock.
const QUEUE_TICK_KEY = "ng-etsy-queue-tick-v1";
const QUEUE_SLOTS_ET = [9, 11, 13, 15, 17];
// A short queue is stretched to last: four a day once fewer than this are waiting.
const QUEUE_TAPER_BELOW = 8;
const etNow = (d = new Date()) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "numeric", hourCycle: "h23" })
    .formatToParts(d).map(x => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hour: +p.hour };
};
const shapeOf = it => String(it.shape || "").trim().toLowerCase();

/* Both Etsy shops share the queue; each puts its own few live a day, in its own
   shop's context, writing to its own entry on the listing (platforms.etsy or
   platforms.etsy_ee). An entry with no shop is Atyahara's, as they all were. */
export async function etsyQueueTick(opts = {}) {
  const atyahara = await withEtsyShop("atyahara", () => etsyQueueTickShop(opts));
  const earth = await withEtsyShop("earth", () => etsyQueueTickShop(opts));
  return { ...atyahara, earth };
}

// The clock, database and Etsy call can be handed in, so the timetable can be tried without touching either.
async function etsyQueueTickShop({ dry = false, sb = adminClient(), at = new Date(), activate = activateEtsyListing } = {}) {
  const shop = etsyShop(), PK = shop.platform;
  const tickKey = shop.key === "atyahara" ? QUEUE_TICK_KEY : `${QUEUE_TICK_KEY}-${shop.key}`;
  const lidOf = it => String(it.listing_id || String(it.id || "").replace(/^ee:/, ""));
  const read = async k => { if (isRowKey(k)) return readRows(sb, k); const { data } = await sb.from("app_data").select("value").eq("key", k).maybeSingle(); return typeof data?.value === "string" ? JSON.parse(data.value) : data?.value; };
  const upsert = async (k, item) => { if (isRowKey(k)) return upsertRow(sb, k, item, false); const { error } = await sb.rpc("app_data_upsert_item", { p_key: k, p_item: item, p_prepend: false }); if (error) throw new Error(error.message); };
  const settings = { perDay: 5, paused: false, ...((await read(QUEUE_SETTINGS_KEY)) || {}) };
  const items = ((await read(QUEUE_KEY)) || []).filter(i => (i.shop || "atyahara") === shop.key);
  const { day, hour } = etNow(at);
  const waiting = items.filter(i => i.status === "queued").sort((a, b) => (a.order || 0) - (b.order || 0));
  // Each shop has its own count a day (perDayByShop); the old shared perDay is the fallback.
  const setting = +settings.perDayByShop?.[shop.key] || +settings.perDay || 5;
  const perDay = Math.max(1, Math.min(QUEUE_SLOTS_ET.length, waiting.length < QUEUE_TAPER_BELOW ? Math.min(4, setting) : setting));
  const due = QUEUE_SLOTS_ET.slice(0, perDay).filter(h => h <= hour).length;
  const liveToday = items.filter(i => i.status === "live" && i.live_day === day && i.by === "queue");
  // A missed hour is made up, but never more than two at once.
  const want = Math.min(2, due - liveToday.length);
  const out = { shop: shop.key, day, hour, perDay, due, liveToday: liveToday.length, waiting: waiting.length, wanted: Math.max(0, want), done: [], skipped: [], failed: [] };
  const beat = async r => {
    if (!dry) await sb.from("app_data").upsert({ key: tickKey, value: { at: at.toISOString(), day, hour, paused: !!r.paused, done: r.done.length, skipped: r.skipped.length, failed: r.failed.length } });
    return r;
  };
  if (settings.paused) return beat({ ...out, paused: true });
  if (want <= 0 || !waiting.length) return beat(out);

  const listings = (await read("ng-listings-v1")) || [];
  const byId = new Map(listings.map(l => [String(l.id), l]));
  // Five spheres in one day reads as a clearance: a shape already up today waits while something else can go.
  const shapesToday = new Set(liveToday.map(shapeOf).filter(Boolean));
  const pool = [...waiting];
  const next = () => { const i = Math.max(0, pool.findIndex(x => !shapesToday.has(shapeOf(x)))); return pool.splice(i, 1)[0]; };
  // A refusal moves on to the next piece, but one bad hour doesn't burn through the whole queue.
  let left = want, tries = want + 1;
  while (left > 0 && tries > 0 && pool.length) {
    const it = next();
    const L = byId.get(lidOf(it));
    const etsyId = L?.platforms?.[PK]?.listing_id || it.etsy_id;
    const now = new Date().toISOString();
    // Gone, sold, or already put live by hand: it leaves the queue without using a slot.
    const why = !L ? "the listing was deleted" : L.status === "sold" || (L.qty !== "" && L.qty != null && +L.qty === 0) ? "it sold"
      : L.platforms?.[PK]?.status === "active" ? "it's already live" : !etsyId ? "it has no Etsy draft" : "";
    if (why) {
      out.skipped.push({ id: it.id, title: it.title, why });
      if (!dry) await upsert(QUEUE_KEY, { ...it, status: why === "it's already live" ? "live" : "dropped", by: "elsewhere", note: why, live_day: day, updated_at: now });
      continue;
    }
    tries--;
    if (dry) { out.done.push({ id: it.id, title: it.title, etsy_id: etsyId, dry: true }); left--; shapesToday.add(shapeOf(it)); continue; }
    const act = await activate(etsyId);
    if (act.ok) {
      await upsert(QUEUE_KEY, { ...it, etsy_id: etsyId, status: "live", by: "queue", live_at: now, live_day: day, error: "", updated_at: now });
      const ep = L.platforms?.[PK] || {};
      await upsert("ng-listings-v1", { ...L, platforms: { ...L.platforms, [PK]: { ...ep, listing_id: etsyId, status: "active", url: ep.url || `https://www.etsy.com/listing/${etsyId}`, ...(ep.live_at ? {} : { live_at: now }), queued_at: undefined } }, updated_at: now });
      out.done.push({ id: it.id, title: it.title, etsy_id: etsyId });
      shapesToday.add(shapeOf(it)); left--;
    } else if (/HTTP (429|5\d\d)|rate limit|timed? ?out|fetch failed|ECONN/i.test(act.error || "")) {
      // Etsy itself is down or busy: nobody's piece is at fault, so the next hour simply tries again.
      out.failed.push({ id: it.id, title: it.title, error: act.error, tries: it.tries || 0, etsy_down: true });
      break;
    } else {
      // Tried again at the next slot; after three refusals it waits for a person.
      const n = (it.tries || 0) + 1;
      await upsert(QUEUE_KEY, { ...it, tries: n, error: act.error, status: n >= 3 ? "stuck" : "queued", updated_at: now });
      out.failed.push({ id: it.id, title: it.title, error: act.error, tries: n });
    }
  }
  return beat(out);
}

export async function publishEtsy(listing, ai, { activate = true } = {}) {
  const {
    title, material, shape, productType, qty = 1, type = "repeatable",
    price_etsy, price_etsy_usd, images = [],
  } = listing;

  // etsySafe: names Etsy must not see (lib/etsyWords.js) are swapped in everything sent.
  const etsyTitle = etsySafe(ai?.etsy_title || title);
  const etsyDesc  = etsySafe(withStandLine(ownShopText(stripWarehouseNote(ai?.etsy_description || listing.description || title)), "etsy", title));
  const etsyTags  = etsySafeTags(curatedTags(listing.tags, ai?.etsy_tags)).slice(0, 13);

  // The numbered sections and the return policy below are Atyahara's; another shop goes by section name and its own policy.
  const own = etsyShop().key === "atyahara";
  const sectionId      = listing.etsy_section_id   || (own ? ETSY_SECTIONS[shape] || ETSY_SECTIONS[productType] : null) || null;
  const taxonomyId     = listing.etsy_taxonomy_id  || ETSY_TAXONOMY[productType] || ETSY_TAXONOMY.default;
  const wantedShipping = listing.etsy_shipping_profile_id || etsyShippingProfile(price_etsy_usd || (price_etsy / 84));
  const returnPolicyId = listing.etsy_return_policy_id    || (own ? ETSY_RETURN_POLICY : await firstReturnPolicy());
  const quantity       = type === "unique" ? 1 : Math.max(1, +qty || 1);

  const dims   = listingDimensions(listing);
  const weight = parseWeight(listing.weight);

  const hdrs = await etsyHeaders();
  const shippingId = await resolveShippingProfile(wantedShipping, hdrs, { preferUsa: !!listing.etsy_slow_dispatch });
  /* EarthEditions: the section picked for it in the listing steps (made on
     the shop if it's new), else filed by what it is. */
  const eeName = !own ? String(listing.etsy_ee_section || "").trim() : "";
  const namedSection = (eeName && await ensureSection(eeName, hdrs))
    || await resolveSectionId(listing, hdrs) || (!own ? await eeSectionId(listing, hdrs) : null);

  const payload = {
    quantity,
    title:       etsyTitle.slice(0, 140),
    description: etsyDesc,
    price:       +(price_etsy || 0),
    who_made:    "i_did",
    when_made:   "2020_2026",
    taxonomy_id: taxonomyId,
    shipping_profile_id: shippingId,
    return_policy_id:    returnPolicyId,
    tags:      etsyTags,
    materials: etsyMaterials(material),
    is_supply: false,
    is_digital: false,
    // Shipping-side dimensions; the Width/Height/Depth boxes buyers see are
    // taxonomy attributes and are set separately once the listing exists.
    /* The only place a size goes. Etsy's Width / Height / Depth attributes were
       written to as well until they were deprecated — "Property id 512 is
       deprecated and cannot be used in this request" — and the attempts spent
       the per-second rate limit on requests that could never succeed. These
       fields are the supported ones, and the ones the shipping calculator reads. */
    ...(dims.width  ? { item_width:  dims.width  } : {}),
    ...(dims.height ? { item_height: dims.height } : {}),
    ...(dims.depth  ? { item_length: dims.depth  } : {}),
    ...(dims.width || dims.height || dims.depth
      ? { item_dimensions_unit: (DIM_UNITS[dims.unit] || DIM_UNITS.mm).api } : {}),
    ...(weight ? { item_weight: weight.value, item_weight_unit: weight.unit } : {}),
    should_auto_renew: listing.etsy_auto_renew ?? false,
    ...(listing.etsy_ads ? { is_on_etsy_ads: true } : {}),
    ...((namedSection || sectionId) ? { shop_section_id: namedSection || sectionId } : {}),
    ...(listingSku(listing) ? { skus: [listingSku(listing)] } : {}),
  };

  const readinessId = await pickReadinessState(listing, hdrs);
  if (readinessId) payload.readiness_state_id = readinessId;

  const r = await etsyFetch(`https://openapi.etsy.com/v3/application/shops/${etsyShop().id}/listings`, {
    method: "POST", headers: hdrs, body: JSON.stringify(payload),
  });

  const data = await r.json();
  if (!r.ok) throw new Error(`Etsy create failed: ${data.error || JSON.stringify(data)}`);

  const listingId = data.listing_id;

  /* The piece's SKU goes on straight away, before the slow photo and video
     uploads. Etsy ignores the skus field on create: a SKU only lives in a
     listing's inventory, and that was written only for listings with options.
     Without it, a listing whose reply never reached the ERP couldn't be found
     again, and the next Publish made another. (Listings with options get theirs
     from applyEtsyVariations below.) */
  if (listingSku(listing) && !etsyVariationAxes(listing).length) {
    try {
      const inv = await etsyFetch(`https://openapi.etsy.com/v3/application/listings/${listingId}/inventory`, {
        method: "PUT", headers: hdrs, body: JSON.stringify({
          products: [{ sku: listingSku(listing).slice(0, 32), property_values: [],
            offerings: [{ price: payload.price, quantity, is_enabled: true, ...(readinessId ? { readiness_state_id: readinessId } : {}) }] }],
          price_on_property: [], quantity_on_property: [], sku_on_property: [],
          ...(readinessId ? { readiness_state_on_property: [] } : {}),
        }),
      });
      if (!inv.ok) console.error("Etsy SKU didn't go on:", await inv.text().catch(() => inv.status));
    } catch (e) { console.error("Etsy SKU didn't go on:", e.message); }
  }

  // Upload images FIRST — Etsy requires images before activation
  const imgUrls = images.filter(u => typeof u === "string" && u.startsWith("http")).slice(0, 10);
  for (let i = 0; i < imgUrls.length; i++) {
    const up = await uploadEtsyImage(listingId, imgUrls[i], i + 1, etsyTitle, hdrs);
    if (!up.ok) console.error(`Etsy photo ${i + 1} didn't go up:`, up.error);
    if (i < imgUrls.length - 1) await new Promise(r => setTimeout(r, 400));
  }

  // Optional listing video (one per listing)
  let videoSrc = "";
  if (listing.video && typeof listing.video === "string" && listing.video.startsWith("http")) {
    if (await uploadEtsyVideo(listingId, listing.video, hdrs, etsyTitle)) videoSrc = listing.video;
  }

  // Variations before it goes live, so it never shows without them.
  const varWarn = await applyEtsyVariations(listingId, listing, hdrs, payload.readiness_state_id);

  let finalStatus = "draft";

  if (activate) {
    // Brief pause — Etsy sometimes needs a moment after image upload before state change
    await new Promise(r => setTimeout(r, 800));

    const activateBody = {
      state: "active",
      ...(payload.readiness_state_id ? { readiness_state_id: payload.readiness_state_id } : {}),
    };

    // Try shop-scoped PATCH first (more permissive for drafts), then global
    let activateR = await fetch(
      `https://openapi.etsy.com/v3/application/shops/${etsyShop().id}/listings/${listingId}`,
      { method: "PATCH", headers: hdrs, body: JSON.stringify(activateBody) }
    );
    if (!activateR.ok) {
      activateR = await etsyFetch(`https://openapi.etsy.com/v3/application/listings/${listingId}`, {
        method: "PATCH", headers: hdrs, body: JSON.stringify(activateBody),
      });
    }
    if (activateR.ok) {
      finalStatus = "active";
    } else {
      const ad = await activateR.json().catch(() => ({}));
      console.error("Etsy activate failed:", activateR.status, JSON.stringify(ad));
    }
  }

  const tagsWarning = await verifyEtsyTags(listingId, etsyTags, hdrs);

  const gaps = [];
  if (!etsyTags.length) gaps.push("no tags");
  if (!payload.materials.length) gaps.push("no materials");
  if (!dims.width && !dims.height && !dims.depth) gaps.push("no dimensions");
  if (!weight) gaps.push("no weight");
  /* Two different things used to be reported as one. A missing material or
     weight is the seller's to fill in. A category's own Width/Height boxes
     refusing a value is not: the measurement already went up in the listing's
     own item_width / item_height, so the size is on Etsy either way, and there
     is nothing on the form to correct. Telling someone to fill in a field that
     is already filled sends them looking for a fault that isn't there. */
  if (varWarn) gaps.push(varWarn);

  return {
    listing_id: listingId, url: `https://www.etsy.com/listing/${listingId}`, status: finalStatus,
    tags_applied: etsyTags.length, videoSrc, imagesSrc: imgUrls, ...(varWarn ? { variationsWarning: varWarn } : {}), ...(tagsWarning ? { tagsWarning } : {}),
    ...(gaps.length ? { fieldsWarning: `Published with ${gaps.join(", ")} — fill these in on the listing form and re-sync.` } : {}),
  };
}

/* ── Etsy: update listing ──────────────────────────────────────────────────── */
/* ── Etsy: variations ──────────────────────────────────────────────────────
   The listing's variations (Size: 3×3 / 4×4 / 5×5 …) go on as Etsy's inventory:
   one product per option (or per combination, for two axes), on Etsy's two
   custom properties (513, 514). An axis priced per option carries its prices
   (listing currency, the same as price_etsy); per-option stock carries through
   too. Returns a warning string, or "" when it went through. */
const ETSY_CUSTOM_PROPS = [513, 514];
function etsyVariationAxes(listing) {
  return (Array.isArray(listing.variations) ? listing.variations : [])
    .map(v => ({ name: String(v.name || "").trim().slice(0, 45), per: !!v.perVariantPricing, shared: !!v.shared_stock,
      options: (v.options || []).filter(o => String(o.label || "").trim()) }))
    .filter(v => v.name && v.options.length)
    .slice(0, 2);
}
/* A photo picked for each option (Style: Pendant → photo 2) goes on as
   Etsy's variation images, so choosing the option shows its photo. Etsy
   allows photos on one variation only: the first that has any. The photo is
   found by its place among the listing's photos, the order they went up in. */
async function applyEtsyVariationImages(listingId, listing, axes, hdrs) {
  const k = axes.findIndex(a => a.options.some(o => o.image));
  if (k < 0) return "";
  const photos = (listing.images || []).filter(u => typeof u === "string" && u.startsWith("http")).slice(0, 10);
  try {
    const [inv, imgs] = await Promise.all([
      etsyFetch(`https://openapi.etsy.com/v3/application/listings/${listingId}/inventory`, { headers: hdrs }).then(r => r.json()),
      etsyFetch(`https://openapi.etsy.com/v3/application/listings/${listingId}/images`, { headers: hdrs }).then(r => r.json()),
    ]);
    const byRank = new Map((imgs?.results || []).map(im => [+im.rank, im.listing_image_id]));
    const valueId = new Map();
    for (const p of inv?.products || []) for (const pv of p.property_values || [])
      if (+pv.property_id === ETSY_CUSTOM_PROPS[k]) (pv.values || []).forEach((v, n) => valueId.set(String(v).toLowerCase(), pv.value_ids?.[n]));
    const variation_images = axes[k].options.filter(o => o.image).map(o => {
      const rank = photos.indexOf(o.image) + 1;
      return { property_id: ETSY_CUSTOM_PROPS[k], value_id: valueId.get(String(o.label).trim().slice(0, 45).toLowerCase()), image_id: byRank.get(rank) };
    }).filter(x => x.value_id && x.image_id);
    if (!variation_images.length) return "The option photos couldn't be matched on Etsy — check each option's photo is one of the listing's first 10.";
    const r = await etsyFetch(`https://openapi.etsy.com/v3/application/shops/${etsyShop().id}/listings/${listingId}/variation-images`, {
      method: "POST", headers: { ...hdrs, "Content-Type": "application/json" }, body: JSON.stringify({ variation_images }) });
    if (r.ok) return "";
    const d = await r.json().catch(() => ({}));
    return `Etsy didn't take the option photos: ${d.error || r.status}`;
  } catch (e) { return `Etsy didn't take the option photos: ${e.message}`; }
}
async function applyEtsyVariations(listingId, listing, hdrs, readinessId) {
  const axes = etsyVariationAxes(listing);
  if (!axes.length) return "";
  const basePrice = +listing.price_etsy || 0;
  const baseQty = listing.type === "unique" ? 1 : Math.max(1, +listing.qty || 1);
  const sku = listingSku(listing);
  const combos = axes.length === 1 ? axes[0].options.map(o => [o]) : axes[0].options.flatMap(a => axes[1].options.map(b => [a, b]));
  const products = combos.map((opts, i) => {
    const priced = opts.find((o, k) => axes[k].per && +o.price_etsy > 0);
    const price = +(priced?.price_etsy || basePrice);
    const q = axes.length === 1 && String(opts[0].qty ?? "").trim() !== "" ? Math.max(0, Math.floor(+opts[0].qty || 0)) : baseQty;
    return {
      ...(sku ? { sku: `${sku}-${i + 1}`.slice(0, 32) } : {}),
      property_values: opts.map((o, k) => ({ property_id: ETSY_CUSTOM_PROPS[k], property_name: etsySafe(axes[k].name), value_ids: [], values: [String(etsySafe(o.label)).trim().slice(0, 45)] })),
      offerings: [{ price: parseFloat(price.toFixed(2)), quantity: q, is_enabled: q > 0 || combos.length === 1, ...(readinessId ? { readiness_state_id: readinessId } : {}) }],
    };
  });
  const onProps = axes.map((a, k) => ETSY_CUSTOM_PROPS[k]);
  const body = {
    products,
    price_on_property: axes.map((a, k) => a.per ? ETSY_CUSTOM_PROPS[k] : null).filter(Boolean),
    // shared_stock (src/etsyOptions.js): one count for all the options, as the piece had on Atyahara, so 4 in stock isn't sold as 4 of each.
    quantity_on_property: axes.length === 1 && !(axes[0].shared && axes[0].options.every(o => String(o.qty ?? "").trim() === "")) ? onProps : [],
    sku_on_property: sku ? onProps : [],
    ...(readinessId ? { readiness_state_on_property: [] } : {}),
  };
  try {
    const r = await etsyFetch(`https://openapi.etsy.com/v3/application/listings/${listingId}/inventory`, { method: "PUT", headers: hdrs, body: JSON.stringify(body) });
    if (r.ok) return await applyEtsyVariationImages(listingId, listing, axes, hdrs);
    const d = await r.json().catch(() => ({}));
    console.error("Etsy inventory update failed:", JSON.stringify(d));
    return `Etsy didn't take the sizes/options: ${d.error_description || d.error || d.message || r.status}`;
  } catch (e) { return `Etsy didn't take the variations: ${e.message}`; }
}

/* A listing without options keeps its price and stock in a one-product
   inventory, and once that inventory exists the listing PATCH's price and
   quantity are ignored — Etsy answers 200 and the old price stays. Every
   listing made here has one (the SKU goes on through it), so an update has to
   write the price there. A listing whose Etsy inventory has options this one
   doesn't know about is left alone rather than flattened. */
async function applyEtsyPlainInventory(listingId, listing, hdrs, readinessId, quantity) {
  if (etsyVariationAxes(listing).length) return "";
  const price = parseFloat((+listing.price_etsy || 0).toFixed(2));
  if (!(price > 0)) return "";
  try {
    const cur = await etsyFetch(`https://openapi.etsy.com/v3/application/listings/${listingId}/inventory`, { headers: hdrs });
    const inv = cur.ok ? await cur.json() : null;
    const products = inv?.products || [];
    if (products.length > 1) return "Etsy has options on this listing that the ERP doesn't — price left as it is there";
    const sku = (listingSku(listing) || products[0]?.sku || "").slice(0, 32);
    const r = await etsyFetch(`https://openapi.etsy.com/v3/application/listings/${listingId}/inventory`, {
      method: "PUT", headers: hdrs, body: JSON.stringify({
        products: [{ ...(sku ? { sku } : {}), property_values: [],
          offerings: [{ price, quantity, is_enabled: true, ...(readinessId ? { readiness_state_id: readinessId } : {}) }] }],
        price_on_property: [], quantity_on_property: [], sku_on_property: [],
        ...(readinessId ? { readiness_state_on_property: [] } : {}),
      }),
    });
    if (r.ok) return "";
    const d = await r.json().catch(() => ({}));
    console.error("Etsy price/stock update failed:", JSON.stringify(d));
    return `Etsy didn't take the new price: ${d.error_description || d.error || d.message || r.status}`;
  } catch (e) { return `Etsy didn't take the new price: ${e.message}`; }
}

async function updateEtsyListing(listingId, listing, ai, { forcePhotos = false } = {}) {
  const etsyTitle = etsySafe(ai?.etsy_title || listing.title);
  const etsyDesc  = etsySafe(withStandLine(ownShopText(stripWarehouseNote(ai?.etsy_description || listing.description || listing.title)), "etsy", listing.title));
  const etsyTags  = etsySafeTags(curatedTags(listing.tags, ai?.etsy_tags)).slice(0, 13);
  const quantity  = listing.type === "unique" ? 1 : Math.max(1, +listing.qty || 1);
  const dims      = listingDimensions(listing);
  const weight    = parseWeight(listing.weight);
  // Re-sync is also the repair path for the listings published under the old,
  // wrong taxonomy ids — the category on the form is what the listing gets.
  const taxonomyId = listing.etsy_taxonomy_id || ETSY_TAXONOMY[listing.productType] || ETSY_TAXONOMY.default;

  const hdrs = await etsyHeaders();
  // Re-sync is the repair path for listings that went out under whatever
  // profile the API happened to inherit: unticked means ready to ship, and a
  // listing saved before the tick existed counts as unticked.
  const readinessId = await pickReadinessState(listing, hdrs);
  /* A live listing moves section only when told to: the section picked on its
     EarthEditions tab (made on the shop if new), or one of the shop's own
     sections for its kind (Mini Hearts, Palmstones). Otherwise it stays put. */
  const eeName = etsyShop().key !== "atyahara" ? String(listing.etsy_ee_section || "").trim() : "";
  const sectionId = etsyShop().key === "atyahara" ? null
    : (eeName && await ensureSection(eeName, hdrs)) || await eeOwnSectionId(listing, hdrs);
  const patchBody = {
    title:       etsyTitle.slice(0, 140),
    ...(sectionId ? { shop_section_id: sectionId } : {}),
    description: etsyDesc,
    // With variations, price and stock live on each option (the inventory call below).
    ...(etsyVariationAxes(listing).length ? {} : { price: parseFloat((+listing.price_etsy || 0).toFixed(2)), quantity }),
    tags:        etsyTags,
    taxonomy_id: taxonomyId,
    ...(readinessId ? { readiness_state_id: readinessId } : {}),
    ...(etsyMaterials(listing.material).length ? { materials: etsyMaterials(listing.material) } : {}),
    should_auto_renew: listing.etsy_auto_renew ?? false,
    /* The only place a size goes. Etsy's Width / Height / Depth attributes were
       written to as well until they were deprecated — "Property id 512 is
       deprecated and cannot be used in this request" — and the attempts spent
       the per-second rate limit on requests that could never succeed. These
       fields are the supported ones, and the ones the shipping calculator reads. */
    ...(dims.width  ? { item_width:  dims.width  } : {}),
    ...(dims.height ? { item_height: dims.height } : {}),
    ...(dims.depth  ? { item_length: dims.depth  } : {}),
    ...(dims.width || dims.height || dims.depth
      ? { item_dimensions_unit: (DIM_UNITS[dims.unit] || DIM_UNITS.mm).api } : {}),
    ...(weight ? { item_weight: weight.value, item_weight_unit: weight.unit } : {}),
    ...(listingSku(listing) ? { skus: [listingSku(listing)] } : {}),
  };

  const existingStatus = listing.platforms?.etsy?.status || "draft";

  // Try shop-scoped endpoint first (works for both draft + active listings)
  let r = await etsyFetch(`https://openapi.etsy.com/v3/application/shops/${etsyShop().id}/listings/${listingId}`, {
    method: "PATCH", headers: hdrs, body: JSON.stringify(patchBody),
  });

  // Fall back to global endpoint
  if (!r.ok) {
    const fallback = await etsyFetch(`https://openapi.etsy.com/v3/application/listings/${listingId}`, {
      method: "PATCH", headers: hdrs, body: JSON.stringify(patchBody),
    });
    // If both fail, log and return existing data — NEVER create a new listing from an update path
    if (!fallback.ok) {
      const errData = await fallback.json().catch(() => ({}));
      const msg = errData.error_description || errData.error || errData.message || `HTTP ${fallback.status}`;
      console.warn(`Etsy PATCH failed for listing ${listingId}: ${msg} — skipping sync, keeping existing listing_id`);
      // The options are their own call — still send them, and say what Etsy refused.
      const varWarn = await applyEtsyVariations(listingId, listing, hdrs, readinessId);
      return { listing_id: listingId, status: existingStatus, sync_skipped: true,
        fieldsWarning: `Etsy refused the update: ${msg}${varWarn ? ` · ${varWarn}` : ""}`, ...(varWarn ? { variationsWarning: varWarn } : {}) };
    }
    r = fallback;
  }

  const data = await r.json();
  if (!r.ok) {
    const msg = data.error_description || data.error || data.message || JSON.stringify(data);
    console.warn(`Etsy update failed for ${listingId}: ${msg} — keeping existing listing_id`);
    const varWarn = await applyEtsyVariations(listingId, listing, hdrs, readinessId);
    return { listing_id: listingId, status: existingStatus, sync_skipped: true,
      fieldsWarning: `Etsy refused the update: ${msg}${varWarn ? ` · ${varWarn}` : ""}`, ...(varWarn ? { variationsWarning: varWarn } : {}) };
  }

  /* Photos, only when they've changed. Every sync used to upload all of them
     again on top of what Etsy held — slow, and a listing filled up with
     copies until Etsy's 10-photo cap turned the rest away. The listing
     remembers what it last sent (imagesSrc): the same list is left alone, a
     different one replaces Etsy's photos. With no record (put on Etsy by hand,
     or synced before this) photos already on Etsy are kept. */
  const imgUrls = (listing.images || []).filter(u => typeof u === "string" && u.startsWith("http")).slice(0, 10);
  const sent = listing.platforms?.etsy?.imagesSrc;
  const liveImgs = await etsyListingImages(listingId, hdrs);
  /* Not knowing what Etsy holds is a reason to do nothing. Uploading anyway is
     how a listing ends up showing the same stone twice, and a sync that skipped
     the photos costs nothing but another sync. */
  let photosWarning = "";
  let imagesSrc = Array.isArray(sent) ? sent : undefined;
  if (liveImgs == null) {
    photosWarning = "Couldn't read the photos already on Etsy, so they were left alone — re-sync to try again.";
  } else {
    /* Normally the listing's own record of what it last sent decides this, which
       is what stops every save re-uploading the same photos. But a photo edited
       in place keeps its URL, and a listing fixed by hand on Etsy has a record
       that no longer describes what is there — in both cases the record says
       "unchanged" and the new photos never go. Resync photos is the override:
       the operator has looked at both and knows they differ. */
    const photosChanged = forcePhotos
      || (Array.isArray(sent) ? sent.join("|") !== imgUrls.join("|") : !liveImgs.length);
    if (photosChanged && imgUrls.length) {
      /* Swapping the set without ever emptying the listing.

         Deleting all the old photos first and then uploading is the obvious
         order, and it is wrong: a live listing may not be left without a photo,
         so Etsy refuses the delete that would empty it. The whole swap was then
         abandoned and the new photos never went. It only ever worked while the
         listing was still a draft.

         So one old photo is held back to keep the listing legal, the new set
         goes up beside it, and it leaves last. Etsy caps a listing at ten, and
         that kept photo occupies one of them — hence the nine, with any tenth
         sent once the old one is gone.

         Which one stays is decided by rank rather than by the order the API
         happened to answer in, so it is the cover that holds the listing up
         while the rest are swapped underneath it. */
      const CAP = 10;
      const [keep, ...rest] = [...liveImgs].sort((a, b) => (a.rank || 0) - (b.rank || 0));

      /* Nothing is uploaded until every delete attempted so far has succeeded:
         a half-done swap is how a listing ends up showing the same stone twice. */
      const failed = [];
      for (const im of rest) {
        const d = await deleteEtsyImage(listingId, im.listing_image_id, hdrs);
        if (!d.ok) failed.push(d.error);
      }

      if (failed.length) {
        photosWarning = `Etsy wouldn't remove the old photos (${failed[0]}), so the new ones were held back rather than added on top — try Resync photos again.`;
      } else {
        const upload = async (urls, from) => {
          const bad = [];
          for (let i = 0; i < urls.length; i++) {
            const up = await uploadEtsyImage(listingId, urls[i], from + i + 1, etsyTitle, hdrs);
            if (!up.ok) bad.push(`photo ${from + i + 1}: ${up.error}`);
            if (i < urls.length - 1) await new Promise(r => setTimeout(r, 400));
          }
          return bad;
        };
        const headroom = CAP - (keep ? 1 : 0);
        const bad = await upload(imgUrls.slice(0, headroom), 0);

        // The kept cover goes now that the listing has others to stand on.
        if (keep) {
          const d = await deleteEtsyImage(listingId, keep.listing_image_id, hdrs);
          if (!d.ok) bad.push(`the old cover stayed (${d.error})`);
          else bad.push(...await upload(imgUrls.slice(headroom), headroom));
        }

        /* Then ask Etsy what it actually ended up holding. Every step above
           reports its own success, but only the listing itself can say whether
           the set as a whole came out right. */
        const after = await etsyListingImages(listingId, hdrs);
        const off = after == null ? "couldn't re-read the listing afterwards"
          : after.length !== imgUrls.length
            ? `Etsy has ${after.length} photo${after.length === 1 ? "" : "s"} on the listing, the ERP ${imgUrls.length}`
            : "";

        if (bad.length || off) {
          photosWarning = `Etsy took some but not all of the photos — ${[...bad, off].filter(Boolean).join("; ")}. Try Resync photos again.`;
          /* Not recorded as sent, so the next sync tries again rather than
             reading "no change" and stranding the missing ones. An empty list
             rather than nothing: with no record at all the next sync only acts
             on a listing with no photos, which this one still has. */
          imagesSrc = Array.isArray(sent) ? sent : [];
        } else {
          imagesSrc = imgUrls;
        }
      }
    } else {
      /* Nothing was sent. With a record that matches, the record still holds.
         With no record (a listing put on Etsy by hand, or synced before the
         record existed) Etsy's photos were kept, so none of ours are written
         down as sent: doing that told every later sync "no change", and a
         reshoot's photos never reached Etsy (4 listings, 17 Dec 2026). */
      imagesSrc = Array.isArray(sent) ? imgUrls : undefined;
    }
  }

  /* Optional listing video — best-effort. The listing remembers the file it
     last sent to Etsy; an unchanged one is left alone rather than re-uploaded
     (it is a ~100MB round trip on every save), and a changed one replaces what
     is there, so an edit made here actually shows on the listing. */
  let videoSrc = listing.platforms?.etsy?.videoSrc || "";
  if (listing.video && typeof listing.video === "string" && listing.video.startsWith("http")) {
    const live = await etsyListingVideos(listingId, hdrs);
    // As on Shopify: no record of what was sent means leave it be, unless the
    // clip was edited here and the listing is holding the older cut.
    /* Resync sends the video again too. A piece that landed on another piece's
       listing (the shared-SKU fault, Dec 2026) had no record of a video sent, so
       it kept the other stone's clip for good: the scolecite sold under the
       apophyllite's video. */
    const changed = forcePhotos || (videoSrc ? videoSrc !== listing.video : !!listing.videoEdit?.at);
    if (!live.length || changed) {
      if (changed) for (const v of live) await deleteEtsyVideo(listingId, v.video_id || v.listing_video_id, hdrs);
      if (await uploadEtsyVideo(listingId, listing.video, hdrs, etsyTitle)) videoSrc = listing.video;
    } else { videoSrc = listing.video; }
  }

  const varWarn     = await applyEtsyVariations(listingId, listing, hdrs, readinessId)
    || await applyEtsyPlainInventory(listingId, listing, hdrs, readinessId, quantity);
  const tagsWarning = await verifyEtsyTags(listingId, etsyTags, hdrs);

  const gaps = [];
  if (!etsyTags.length) gaps.push("no tags");
  if (!listing.material) gaps.push("no materials");
  if (!dims.width && !dims.height && !dims.depth) gaps.push("no dimensions");
  if (!weight) gaps.push("no weight");
  if (varWarn) gaps.push(varWarn);

  return { listing_id: listingId, status: existingStatus, tags_applied: etsyTags.length, videoSrc, imagesSrc, ...(photosWarning ? { photosWarning } : {}), ...(varWarn ? { variationsWarning: varWarn } : {}),
    ...(tagsWarning ? { tagsWarning } : {}),
    ...(gaps.length ? { fieldsWarning: `Synced with ${gaps.join(", ")} — fill these in on the listing form and re-sync.` } : {}) };
}

/* ── Etsy: delete/end listing ──────────────────────────────────────────────── */
async function unpublishEtsy(listingId) {
  const r = await etsyFetch(`https://openapi.etsy.com/v3/application/listings/${listingId}`, {
    method: "DELETE",
    headers: await etsyHeaders(false),
  });
  /* Etsy answers 404 both for a listing that's gone and for one this shop's
     key can't see (another shop's, or a stale id). Only a listing that can't
     be read back either counts as gone: a 125mm Allen amethyst stayed live on
     Etsy while the ERP forgot it (Sir 22 Dec 2026). */
  if (r.status === 404) {
    const back = await etsyFetch(`https://openapi.etsy.com/v3/application/listings/${listingId}`, { headers: await etsyHeaders(false) }).catch(() => null);
    const cur = back?.ok ? await back.json().catch(() => ({})) : null;
    if (cur && cur.state && cur.state !== "removed") throw new Error(`Etsy didn't delete it: listing ${listingId} is still ${cur.state} (it may be in the other shop)`);
  }
  if (!r.ok && r.status !== 404) {
    const d = await r.json().catch(() => ({}));
    /* A listing Etsy has already removed can't be deleted again — it's gone,
       which is what was asked. Only that answer counts as done; any other
       refusal is a real failure. */
    if (!/state:?\s*removed/i.test(String(d.error || ""))) throw new Error(`Etsy delete failed: ${d.error || r.status}`);
  }
  return { listing_id: listingId, status: "deleted" };
}

/* Out of stock, no sale: Etsy's own Deactivate. The listing, its photos and
   its reviews stay, it just stops selling; publishing it again puts it back.
   (Etsy won't take a quantity of 0 on a listing with no variations.) */
async function pauseEtsy(listingId) {
  const hdrs = await etsyHeaders();
  const r = await etsyFetch(`https://openapi.etsy.com/v3/application/shops/${etsyShop().id}/listings/${listingId}`,
    { method: "PATCH", headers: hdrs, body: JSON.stringify({ state: "inactive" }) });
  const d = await r.json().catch(() => ({}));
  // What Etsy says it is now settles it: already off sale is what was asked.
  const back = await etsyFetch(`https://openapi.etsy.com/v3/application/listings/${listingId}`, { headers: hdrs }).catch(() => null);
  const state = back?.ok ? (await back.json().catch(() => ({}))).state : "";
  if (state === "active" || (!r.ok && !state)) throw new Error(`Etsy didn't take it off sale: ${d.error || (r.ok ? "still active" : `HTTP ${r.status}`)}`);
  return { listing_id: listingId, status: "draft", state: state || "inactive" };
}

/* ── Shopify: publish product ──────────────────────────────────────────────── */
function shopifyImageUrls(images = []) {
  return [...new Set(images.filter(url => typeof url === "string" && /^https?:\/\//i.test(url)))].slice(0, 10);
}

async function syncShopifyImages(store, token, productId, images = []) {
  const urls = shopifyImageUrls(images);
  if (urls.length === 0) return { uploaded: 0 };

  const headers = { "Content-Type": "application/json", "X-Shopify-Access-Token": token };
  const existingResp = await fetch(`https://${store}/admin/api/2024-04/products/${productId}/images.json`, {
    headers,
  });
  const existingData = await existingResp.json().catch(() => ({}));
  if (!existingResp.ok) {
    throw new Error(`Shopify image lookup failed: ${JSON.stringify(existingData.errors || existingData)}`);
  }

  for (const image of existingData.images || []) {
    const deleteResp = await fetch(`https://${store}/admin/api/2024-04/products/${productId}/images/${image.id}.json`, {
      method: "DELETE",
      headers: { "X-Shopify-Access-Token": token },
    });
    if (!deleteResp.ok && deleteResp.status !== 404) {
      const deleteData = await deleteResp.json().catch(() => ({}));
      throw new Error(`Shopify image delete failed: ${JSON.stringify(deleteData.errors || deleteData)}`);
    }
  }

  let uploaded = 0;
  for (const [i, src] of urls.entries()) {
    const uploadResp = await fetch(`https://${store}/admin/api/2024-04/products/${productId}/images.json`, {
      method: "POST",
      headers,
      body: JSON.stringify({ image: { src, position: i + 1 } }),
    });
    const uploadData = await uploadResp.json().catch(() => ({}));
    if (!uploadResp.ok) {
      throw new Error(`Shopify image upload failed (${i + 1}/${urls.length}): ${JSON.stringify(uploadData.errors || uploadData)}`);
    }
    uploaded += 1;
  }

  return { uploaded };
}

// Turn the app's `variations` (each = one option axis with labelled options) into Shopify's
// product options + variant grid. Returns null when there's nothing publishable, in which case
// the caller falls back to a single default variant. Shopify caps a product at 3 option axes.
// Per-option price/qty only maps unambiguously to a single axis with per-variant pricing on;
// with multiple axes (a cartesian grid) every combo falls back to the listing's base price/qty.
function buildShopifyVariants(listing) {
  const axes = (Array.isArray(listing.variations) ? listing.variations : [])
    .map(v => ({
      name: String(v.name || "").trim(),
      perVariantPricing: !!v.perVariantPricing,
      options: (v.options || []).filter(o => String(o.label || "").trim()),
    }))
    .filter(v => v.name && v.options.length)
    .slice(0, 3);
  if (!axes.length) return null;

  const basePrice = String(listing.price_shopify || 0);
  const baseQty = listing.type === "unique" ? 1 : Math.max(0, +listing.qty || 0);
  const perVar = axes.length === 1 && axes[0].perVariantPricing;

  const options = axes.map(a => ({ name: a.name, values: a.options.map(o => o.label.trim()) }));

  // Cartesian product of every axis's options.
  let combos = [[]];
  for (const a of axes) {
    const next = [];
    for (const c of combos) for (const o of a.options) next.push([...c, o]);
    combos = next;
  }

  const variants = combos.map(combo => {
    const variant = { inventory_management: "shopify", inventory_policy: "deny" };
    combo.forEach((o, idx) => { variant[`option${idx + 1}`] = o.label.trim(); });
    const opt = combo[0];
    const optPrice = perVar && opt.price_shopify !== "" && opt.price_shopify != null ? +opt.price_shopify : NaN;
    variant.price = String(Number.isFinite(optPrice) && optPrice >= 0 ? optPrice : basePrice);
    const optQty = perVar && opt.qty !== "" && opt.qty != null ? +opt.qty : NaN;
    variant.inventory_quantity = Number.isFinite(optQty) && optQty >= 0 ? Math.floor(optQty) : baseQty;
    return variant;
  });

  return { options, variants };
}

/* ── Shopify: upload ONE listing video (staged upload → productCreateMedia) ─────
   Shopify ingests the file through a staged target before it is attached to the
   product. Best-effort — returns {ok,error} so a video hiccup never fails the
   product publish itself. */
async function pushShopifyVideo(store, token, productId, videoUrl) {
  if (!videoUrl || typeof videoUrl !== "string" || !videoUrl.startsWith("http")) return { ok: false, skipped: true };
  const cleanUrl = videoUrl.split("?")[0];
  const filename = cleanUrl.split("/").pop() || "video.mp4";
  const ext = filename.split(".").pop().toLowerCase();
  const mimeType = ext === "mov" ? "video/quicktime" : ext === "webm" ? "video/webm" : "video/mp4";
  const gqlUrl = `https://${store}/admin/api/2024-04/graphql.json`;
  const gqlHeaders = { "Content-Type": "application/json", "X-Shopify-Access-Token": token };
  try {
    // Some public storage/CDN HEAD responses omit content-length. Shopify rejects
    // a staged VIDEO upload with fileSize=0, so fetch once up front when needed and
    // reuse that blob for the multipart upload below.
    const headRes = await fetch(cleanUrl, { method: "HEAD" });
    let fileSize = +(headRes.headers.get("content-length") || 0);
    let videoBlob = null;
    if (!Number.isFinite(fileSize) || fileSize <= 0) {
      const videoRes = await fetch(cleanUrl);
      if (!videoRes.ok) throw new Error(`Fetching video failed: ${videoRes.status}`);
      videoBlob = await videoRes.blob();
      fileSize = videoBlob.size;
    }
    if (!fileSize) throw new Error("Video file is empty or its size could not be determined");
    const stagedRes = await fetch(gqlUrl, {
      method: "POST", headers: gqlHeaders,
      body: JSON.stringify({
        query: `mutation stagedUploadsCreate($input:[StagedUploadInput!]!){stagedUploadsCreate(input:$input){stagedTargets{url resourceUrl parameters{name value}}userErrors{field message}}}`,
        variables: { input: [{ filename, mimeType, resource: "VIDEO", httpMethod: "POST", fileSize }] },
      }),
    });
    const stagedData = await stagedRes.json();
    if (stagedData?.errors?.length) throw new Error(stagedData.errors.map(e => e.message).join(", "));
    const ue = stagedData?.data?.stagedUploadsCreate?.userErrors;
    if (ue?.length) throw new Error("Staged init: " + ue.map(e => e.message).join(", "));
    const target = stagedData?.data?.stagedUploadsCreate?.stagedTargets?.[0];
    if (!target?.url) throw new Error("No staged URL returned");
    if (!videoBlob) {
      const videoRes = await fetch(cleanUrl);
      if (!videoRes.ok) throw new Error(`Fetching video failed: ${videoRes.status}`);
      videoBlob = await videoRes.blob();
    }
    const form = new FormData();
    for (const { name, value } of target.parameters) form.append(name, value);
    form.append("file", videoBlob, filename);
    const up = await fetch(target.url, { method: "POST", body: form });
    if (!up.ok) throw new Error(`Staging upload failed ${up.status}: ${(await up.text()).slice(0, 200)}`);
    const resourceUrl = target.resourceUrl || target.url;
    const mediaRes = await fetch(gqlUrl, {
      method: "POST", headers: gqlHeaders,
      body: JSON.stringify({
        query: `mutation productCreateMedia($productId:ID!,$media:[CreateMediaInput!]!){productCreateMedia(productId:$productId,media:$media){media{mediaContentType status}mediaUserErrors{field message}}}`,
        variables: { productId: `gid://shopify/Product/${productId}`, media: [{ mediaContentType: "VIDEO", originalSource: resourceUrl }] },
      }),
    });
    const md = await mediaRes.json();
    if (md?.errors?.length) throw new Error(md.errors.map(e => e.message).join(", "));
    const me = md?.data?.productCreateMedia?.mediaUserErrors;
    if (me?.length) throw new Error(me.map(e => e.message).join(", "));
    const media = md?.data?.productCreateMedia?.media?.[0] || null;
    return { ok: true, mediaId: media?.id || "", status: media?.status || "" };
  } catch (e) {
    console.error("Shopify listing video push failed:", e.message);
    return { ok: false, error: e.message };
  }
}

/* ── Shopify: take a media item off a product ──────────────────────────────
   Shopify won't swap a video in place, so replacing one means removing the old
   media and staging the new file. Only ever called for a video the ERP itself
   put there, and only when the source it was made from has changed. */
async function deleteShopifyMedia(store, token, productId, mediaId) {
  if (!mediaId) return { ok: false, skipped: true };
  try {
    const r = await fetch(`https://${store}/admin/api/2024-04/graphql.json`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
      body: JSON.stringify({
        query: `mutation productDeleteMedia($productId:ID!,$mediaIds:[ID!]!){productDeleteMedia(productId:$productId,mediaIds:$mediaIds){deletedMediaIds mediaUserErrors{field message}}}`,
        variables: { productId: `gid://shopify/Product/${productId}`, mediaIds: [mediaId] },
      }),
    });
    const d = await r.json();
    const e = d?.data?.productDeleteMedia?.mediaUserErrors;
    if (d?.errors?.length) throw new Error(d.errors.map(x => x.message).join(", "));
    if (e?.length) throw new Error(e.map(x => x.message).join(", "));
    return { ok: true, deleted: d?.data?.productDeleteMedia?.deletedMediaIds || [] };
  } catch (err) {
    console.error("Shopify media delete failed:", err.message);
    return { ok: false, error: err.message };
  }
}

function normalizeShopifyVideoNode(node) {
  if (!node) return null;
  const sources = Array.isArray(node.sources) ? node.sources : [];
  const source = sources.find(s => s?.url && /mp4/i.test(s?.mimeType || s?.format || s?.url)) || sources.find(s => s?.url) || null;
  return {
    mediaId: node.id || "",
    videoStatus: node.status || "",
    videoUrl: source?.url || "",
    videoMimeType: source?.mimeType || "",
    videoPreviewUrl: node.preview?.image?.url || "",
  };
}

async function getShopifyVideoStatus(store, token, productId) {
  try {
    const r = await fetch(`https://${store}/admin/api/2024-04/graphql.json`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
      body: JSON.stringify({
        query: `query productVideo($id:ID!){
          product(id:$id){
            media(first:25){
              nodes{
                id
                mediaContentType
                status
                preview{image{url}}
                ... on Video{
                  sources{url mimeType format width height}
                }
              }
            }
          }
        }`,
        variables: { id: `gid://shopify/Product/${productId}` },
      }),
    });
    const d = await r.json();
    if (d?.errors?.length) throw new Error(d.errors.map(e => e.message).join(", "));
    const node = (d?.data?.product?.media?.nodes || []).find(n => n.mediaContentType === "VIDEO");
    const video = normalizeShopifyVideoNode(node);
    return video || { videoStatus: "NONE", videoUrl: "" };
  } catch (e) {
    return { videoStatus: "UNKNOWN", videoUrl: "", videoErr: e.message || "Could not check Shopify video" };
  }
}

async function shopifyProductHasVideo(store, token, productId) {
  const video = await getShopifyVideoStatus(store, token, productId);
  // A FAILED media record must be retryable. Only an existing upload or an
  // actively processing/ready media item should block a new attempt.
  return !!video.mediaId && ["UPLOADED", "PROCESSING", "READY"].includes(String(video.videoStatus || "").toUpperCase());
}

async function publishShopify(store, token, listing, ai, { activate = true } = {}) {
  const { title, qty = 0, type = "repeatable", price_shopify, productType, material, images = [] } = listing;

  const shopTitle = ai?.shopify_title || title;
  const bodyHtml  = ai?.shopify_description || `<p>${listing.description || title}</p>`;
  const tags      = curatedTags(listing.tags, ai?.shopify_tags, 255).join(", ");
  const quantity  = type === "unique" ? 1 : Math.max(0, +qty || 0);
  const variantBundle = buildShopifyVariants(listing);

  // Create product — with real variants when the listing defines variations, else a single default.
  const r = await fetch(`https://${store}/admin/api/2024-04/products.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
    body: JSON.stringify({
      product: {
        title: shopTitle,
        body_html: bodyHtml,
        product_type: productType || "Crystal",
        tags,
        status: activate ? "active" : "draft",
        ...(variantBundle
          ? { options: variantBundle.options, variants: variantBundle.variants }
          : { variants: [{
              sku: listingSku(listing),
              inventory_management: "shopify",
              inventory_policy: "deny",
              inventory_quantity: quantity,
              price: String(price_shopify || 0),
            }] }),
      },
    }),
  });
  const data = await r.json();
  if (!r.ok) throw new Error(`Shopify create failed: ${JSON.stringify(data.errors || data)}`);

  const product = data.product;
  const imageSync = await syncShopifyImages(store, token, product.id, images);

  // Video (one per listing) — best-effort, never fails the publish.
  let videoQueued = false, videoErr = "";
  if (listing.video) {
    const v = await pushShopifyVideo(store, token, product.id, listing.video);
    videoQueued = v.ok; videoErr = v.error || "";
  }
  const video = listing.video ? await getShopifyVideoStatus(store, token, product.id) : {};

  // SEO
  try {
    const seoTitle = ai?.seo_title || shopTitle;
    const seoDesc  = ai?.seo_description || "";
    await fetch(`https://${store}/admin/api/2024-04/graphql.json`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
      body: JSON.stringify({
        query: `mutation productUpdate($input:ProductInput!){productUpdate(input:$input){product{id}userErrors{field message}}}`,
        variables: { input: { id: `gid://shopify/Product/${product.id}`, seo: { title: seoTitle, description: seoDesc } } },
      }),
    });
  } catch {}

  return {
    product_id: product.id,
    url: `https://${store}/admin/products/${product.id}`,
    storefront_url: `https://${store.replace(".myshopify.com", "")}.com/products/${product.handle}`,
    status: activate ? "active" : "draft",
    images_uploaded: imageSync.uploaded,
    videoQueued,
    videoErr,
    videoSrc: listing.video || "",
    ...video,
  };
}

/* ── Shopify: delete product ───────────────────────────────────────────────── */
async function unpublishShopify(store, token, productId) {
  const r = await fetch(`https://${store}/admin/api/2024-04/products/${productId}.json`, {
    method: "DELETE",
    headers: { "X-Shopify-Access-Token": token },
  });
  if (!r.ok && r.status !== 404) throw new Error(`Shopify delete failed: ${r.status}`);
  return { product_id: productId, status: "deleted" };
}

/* ── Main handler ──────────────────────────────────────────────────────────── */
/* A request for another Etsy shop runs in that shop's context, and the
   listing it carries is shown to the code below as if that shop were Etsy:
   its own entry (platforms.etsy_ee) stands in for platforms.etsy, and the ids
   that only mean something on Atyahara — its shipping profile, return policy,
   section number, processing profile — are left off, so the shop's own are
   used. The browser files the result back under the shop's own entry. */
const ATYAHARA_ONLY_IDS = ["etsy_shipping_profile_id", "etsy_return_policy_id", "etsy_section_id", "etsy_readiness_state_id"];
function asShopListing(listing, shop) {
  if (!listing || typeof listing !== "object") return listing;
  const out = { ...listing, platforms: { ...(listing.platforms || {}), etsy: listing.platforms?.[shop.platform] || {} } };
  for (const k of ATYAHARA_ONLY_IDS) delete out[k];
  // The shop's own picks, made on its tab (etsy_ee_shipping_profile_id and so on).
  if (shop.platform === "etsy_ee")
    for (const k of ATYAHARA_ONLY_IDS) { const own = listing[k.replace(/^etsy_/, "etsy_ee_")]; if (own) out[k] = own; }
  return out;
}

export default function handler(req, res) {
  if (typeof req.body === "string") { try { req.body = JSON.parse(req.body); } catch {} }
  const shop = ETSY_SHOPS[shopKeyOf(req)] || ETSY_SHOPS.atyahara;
  if (shop.key !== "atyahara" && req.body?.listing) req.body = { ...req.body, listing: asShopListing(req.body.listing, shop) };
  return withEtsyShop(shop.key, () => listingHandler(req, res));
}

async function listingHandler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  if (req.method === "OPTIONS") return res.status(200).end();
  // store_sold is the retail store's webhook and checks its own secret below.
  const bodyAction = (() => { let b = req.body; if (typeof b === "string") { try { b = JSON.parse(b); } catch {} } return b?.action; })();
  const storeAction = req.method === "POST" && (bodyAction === "store_sold" || bodyAction === "etsy_active_ids" || bodyAction === "etsy_states" || bodyAction === "etsy_queue_tick" || bodyAction === "ee_sections_sync" || bodyAction === "raj_snapshot" || bodyAction === "raj_fallback" || bodyAction === "raj_audit" || bodyAction === "girton_tick" || bodyAction === "raj_telegram" || bodyAction === "agent_run");
  const user = storeAction ? null : await requireUser(req, res);
  if (!storeAction && !user) return;

  /* ── GET: fetch Etsy shop settings OR import all Etsy listings ── */
  if (req.method === "GET") {
    const url = new URL(req.url, `https://${req.headers.host}`);
    const action = url.searchParams.get("action");

    /* Photo relay for the in-app editor. Etsy's image CDN sends no CORS
       header, so the browser can't read those pixels itself (Safari just says
       "Load failed"). Only known photo hosts, so this can't be pointed at
       anything else. */
    if (action === "image") {
      let src;
      try { src = new URL(url.searchParams.get("url") || ""); } catch { return res.status(400).json({ error: "bad url" }); }
      const okHost = /(^|\.)(etsystatic\.com|shopify\.com|shopifycdn\.com|ebayimg\.com|supabase\.co|vercel-storage\.com)$/i;
      if (src.protocol !== "https:" || !okHost.test(src.hostname)) return res.status(400).json({ error: "host not allowed" });
      try {
        const pull = async u => {
          const r = await fetch(u);
          if (!r.ok) throw new Error(`upstream ${r.status}`);
          return { buf: Buffer.from(await r.arrayBuffer()), type: r.headers.get("content-type") || "image/jpeg" };
        };
        let img = await pull(src.href);
        /* A function reply tops out around 4.5 MB. Etsy keeps a 1588px copy of
           every photo; fall back to it for the rare original that's bigger. */
        if (img.buf.length > 4_300_000 && /il_fullxfull/.test(src.href)) img = await pull(src.href.replace("il_fullxfull", "il_1588xN"));
        if (!/^image\//.test(img.type)) return res.status(415).json({ error: "not an image" });
        res.setHeader("Content-Type", img.type);
        res.setHeader("Cache-Control", "public, max-age=86400, s-maxage=86400");
        return res.status(200).send(img.buf);
      } catch (e) {
        return res.status(502).json({ error: e.message });
      }
    }

    /* One listing's state on Etsy now (active, draft, sold_out…), for a piece
       put live or taken down on Etsy itself since the ERP last looked. */
    if (action === "etsy_listing_state") {
      const id = String(url.searchParams.get("id") || "").replace(/\D/g, "");
      if (!id) return res.status(400).json({ ok: false, error: "id required" });
      try {
        const r = await etsyFetch(`https://openapi.etsy.com/v3/application/listings/${id}`, { headers: await etsyHeaders(false) });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) return res.status(r.status === 404 ? 404 : 502).json({ ok: false, error: d?.error || `Etsy ${r.status}` });
        return res.json({ ok: true, state: d.state, url: d.url || `https://www.etsy.com/listing/${id}` });
      } catch (e) { return res.status(500).json({ ok: false, error: e.message }); }
    }

    /* Import all shop listings from Etsy → reconstruct listing objects */
    if (action === "import_etsy_listings") {
      try {
        const hdrs = await etsyHeaders(false);
        // Fetch active + draft listings (paginate up to 200)
        const allListings = [];
        for (const state of ["active", "draft"]) {
          let offset = 0;
          while (true) {
            const r = await fetch(
              `https://openapi.etsy.com/v3/application/shops/${etsyShop().id}/listings?state=${state}&limit=100&offset=${offset}&includes=Images`,
              { headers: hdrs }
            );
            const d = await r.json();
            const results = d.results || [];
            allListings.push(...results.map(l => ({
              id: `etsy-import-${l.listing_id}`,
              title: l.title || "",
              description: l.description || "",
              material: (l.materials || [])[0] || "",
              tags: l.tags || [],
              etsy_section_id: l.shop_section_id || null,
              images: (l.images || []).map(img => img.url_fullxfull || img.url_570xN).filter(Boolean),
              price_etsy: l.price?.amount ? (l.price.amount / l.price.divisor) : 0,
              type: l.quantity === 1 ? "unique" : "repeatable",
              qty: l.quantity || 1,
              sku: (l.skus || [])[0] || "",
              platforms: {
                etsy: {
                  listing_id: l.listing_id,
                  url: `https://www.etsy.com/listing/${l.listing_id}`,
                  status: l.state === "active" ? "active" : "draft",
                },
              },
              // Etsy moves creation_timestamp to the renewal date every time a
              // listing renews; the original is when it was really first listed.
              created_at: new Date((l.original_creation_timestamp || l.creation_timestamp) * 1000).toISOString(),
              updated_at: new Date(l.last_modified_timestamp * 1000).toISOString(),
            })));
            if (results.length < 100) break;
            offset += 100;
          }
        }
        return res.json({ ok: true, listings: allListings });
      } catch (e) {
        return res.status(500).json({ ok: false, error: e.message });
      }
    }

    /* Lightweight: map every live Etsy listing_id → its state (active|draft|...),
       when each was first listed (Etsy's original creation date, which a
       renewal doesn't move), and in dates its latest renewal (created_timestamp,
       which every renewal moves) and when its term ends. Used to reconcile local
       listing badges and dates without re-importing full objects. */
    if (action === "sync_etsy_states") {
      try {
        const hdrs = await etsyHeaders(false);
        const states = {}, firstListed = {}, info = {}, dates = {};
        const iso = ts => +ts > 0 ? new Date(ts * 1000).toISOString() : "";
        const dateOf = l => { const d = { renewed: iso(l.created_timestamp || l.creation_timestamp), ends: iso(l.ending_timestamp) }; if (d.renewed || d.ends) dates[l.listing_id] = d; };
        let renewed = 0;
        /* Expired and paused listings too: a piece put on Etsy by hand that has
           since expired is only matched to its ERP listing if Etsy lists it here,
           and only then can the ERP say "expired" rather than not listed. */
        for (const state of url.searchParams.get("only_check") ? [] : ["active", "draft", "expired", "inactive"]) {   // only_check: just the listings named in check
          let offset = 0;
          while (true) {
            const r = await fetch(
              `https://openapi.etsy.com/v3/application/shops/${etsyShop().id}/listings?state=${state}&limit=100&offset=${offset}`,
              { headers: hdrs }
            );
            const d = await r.json();
            const results = d.results || [];
            results.forEach(l => {
              states[l.listing_id] = l.state;
              // What an ERP listing can be matched on when it was put on Etsy by hand.
              info[l.listing_id] = { title: l.title || "", sku: (l.skus || [])[0] || "" };
              const first = l.original_creation_timestamp || l.creation_timestamp;
              if (first) firstListed[l.listing_id] = new Date(first * 1000).toISOString();
              dateOf(l);
              if (l.original_creation_timestamp && l.creation_timestamp > l.original_creation_timestamp) renewed++;
            });
            if (results.length < 100) break;
            offset += 100;
          }
        }
        /* Listings the ERP thinks are live but that are neither active nor a
           draft on Etsy: sold out, paused, expired — or gone. Asked about one
           by one (in batches), so the ERP stops showing them as live. */
        const check = String(url.searchParams.get("check") || "").split(",").filter(x => /^\d+$/.test(x) && !states[x]).slice(0, 500);
        for (let i = 0; i < check.length; i += 100) {
          const chunk = check.slice(i, i + 100);
          const r = await etsyFetch(`https://openapi.etsy.com/v3/application/listings/batch?listing_ids=${chunk.join(",")}`, { headers: hdrs });
          if (!r.ok) break;
          const d = await r.json().catch(() => ({}));
          for (const l of d.results || []) {
            states[l.listing_id] = l.state || "inactive";
            if (l.original_creation_timestamp) firstListed[l.listing_id] = iso(l.original_creation_timestamp);
            dateOf(l);
          }
          for (const id of chunk) if (!states[id]) states[id] = "removed";
        }
        return res.json({ ok: true, states, firstListed, renewed, info, dates });
      } catch (e) {
        return res.status(500).json({ ok: false, error: e.message });
      }
    }

    /* Import active products from a Shopify store → reconstruct listing objects */
    if (action === "import_shopify_listings") {
      const store_key = url.searchParams.get("store_key") || "earth";
      const storeEnvKey = store_key === "atyahara" ? "SHOPIFY_ATY_STORE"  : "SHOPIFY_EARTH_STORE";
      const tokenEnvKey = store_key === "atyahara" ? "SHOPIFY_ATY_TOKEN"  : "SHOPIFY_EARTH_TOKEN";
      const store = process.env[storeEnvKey] || process.env.SHOPIFY_STORE;
      const token = process.env[tokenEnvKey] || process.env.SHOPIFY_ACCESS_TOKEN;
      if (!store || !token) return res.status(400).json({
        error: `Shopify credentials not set. Add ${storeEnvKey} and ${tokenEnvKey} to Vercel env vars.`,
      });
      const platformKey = store_key === "atyahara" ? "shopify_aty" : "shopify_earth";
      const priceField  = store_key === "atyahara" ? "price_shopify_aty"  : "price_shopify_earth";
      try {
        const allListings = [];
        let nextUrl = `https://${store}/admin/api/2024-04/products.json?status=active&limit=250&fields=id,title,handle,body_html,product_type,tags,images,variants,status`;
        while (nextUrl) {
          const r = await fetch(nextUrl, { headers: { "X-Shopify-Access-Token": token } });
          const d = await r.json();
          if (!r.ok) throw new Error(d.errors ? JSON.stringify(d.errors) : "Shopify fetch failed");
          allListings.push(...(d.products || []).map(p => {
            const variant = p.variants?.[0] || {};
            const tags = (p.tags || "").split(",").map(t => t.trim()).filter(Boolean);
            return {
              id: `shopify-${store_key}-${p.id}`,
              title: p.title || "",
              description: p.body_html ? p.body_html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() : "",
              material: p.product_type || tags[0] || "",
              tags,
              images: (p.images || []).map(img => img.src).filter(Boolean),
              [priceField]: parseFloat(variant.price || 0),
              qty: parseInt(variant.inventory_quantity || 1, 10) || 1,
              type: parseInt(variant.inventory_quantity, 10) === 1 ? "unique" : "repeatable",
              sku: variant.sku || "",
              platforms: {
                [platformKey]: {
                  product_id: String(p.id),
                  url: `https://${store}/products/${p.handle}`,
                  status: "active",
                },
              },
            };
          }));
          // Follow cursor-based pagination via Link header
          const link = r.headers.get("link") || "";
          const nextMatch = link.match(/<([^>]+)>;\s*rel="next"/);
          nextUrl = nextMatch ? nextMatch[1] : null;
        }
        return res.json({ ok: true, listings: allListings });
      } catch (e) {
        return res.status(500).json({ ok: false, error: e.message });
      }
    }

    if (action !== "get_etsy_settings")
      return res.status(400).json({ error: "Unknown GET action" });
    try {
      const hdrs = await etsyHeaders(false); // no Content-Type for GETs
      const [spResp, rpResp, readinessProfiles] = await Promise.all([
        fetch(`https://openapi.etsy.com/v3/application/shops/${etsyShop().id}/shipping-profiles`, { headers: hdrs }),
        fetch(`https://openapi.etsy.com/v3/application/shops/${etsyShop().id}/return-policies`, { headers: hdrs }),
        etsyReadinessStates(hdrs),
      ]);
      const [spData, rpData] = await Promise.all([spResp.json(), rpResp.json()]);
      const shippingProfiles = (spData.results || []).map(p => ({
        id: p.shipping_profile_id,
        label: p.title,
      }));
      const returnPolicies = (rpData.results || []).map(p => ({
        id: p.return_policy_id,
        label: p.accepts_returns
          ? `Returns accepted (${p.return_deadline || "?"} days)`
          : "No returns",
      }));
      // Say why a list came back empty (an expired login, a shop on hold) instead of an empty menu.
      const why = (r, d) => r.ok ? "" : `${r.status} ${d?.error || d?.error_description || ""}`.trim();
      const error = [why(spResp, spData) && `shipping profiles: ${why(spResp, spData)}`, why(rpResp, rpData) && `return policies: ${why(rpResp, rpData)}`].filter(Boolean).join("; ");
      return res.json({ shippingProfiles, returnPolicies, readinessProfiles, ...(error ? { loadError: error } : {}) });
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }

  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });

  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { return res.status(400).json({ error: "Invalid JSON" }); } }

  const { action, platform, store_key } = body;
  let { listing } = body;   // publish_etsy may fill in an Etsy id it finds by SKU

  /* ── STORE ORDER (called by eartheditions.co's Stripe webhook) ────────────
     Files the paid order under Orders — one row per piece, as Mark sold does.
     Taking one-of-a-kind pieces down from Etsy/eBay is approved by hand from
     that order. Stock counts are left alone on purpose; adjusted by hand. Only the store can
     call this: it must present the shared secret. */
  /* The store's daily check: which Etsy listings are still live. A piece that
     sold (or was taken down) on Etsy must not stay for sale on the store. */
  /* The Etsy queue's hourly run, from Postgres (or the store secret). `dry`
     says what it would put live without touching Etsy. */
  /* Raj's mornings (lib/raj.js): the day's numbers at 07:45 IST, and at 09:30
     a numbers-only briefing if Claude on the Mac hasn't written one. Postgres
     knocks with the 'raj' cron key; the Mac's scripts use the same key. */
  /* Girton's hourly cost watch (lib/girton.js): Postgres knocks with the
     'raj' key; the ERP's Girton page asks for a refresh as a signed-in user. */
  if (action === "girton_tick") {
    if (!(await cronKeyOk(req, "raj"))) return res.status(401).json({ error: "Unauthorized" });
    try { return res.json({ ok: true, ...(await girtonTick({ sb: adminClient() })) }); }
    catch (e) { console.error("girton:", e); return res.status(500).json({ error: e.message || String(e) }); }
  }
  /* A Telegram line to Sir from the Mac's Raj / ad-desk scripts (raj-push.mjs telegram),
     sent with the server's bot so the Mac never holds the bot token. 'raj' cron key only. */
  /* A price set on the simple price screen (Photos → Start listing): Sir gets
     it on Telegram to look over. Any signed-in user; the text is built here
     from the numbers, so nothing free-form is relayed beyond the title. */
  if (action === "price_ai") {
    const b = body || {};
    const facts = JSON.stringify({ piece: b.piece, cost_inr: +b.cost_inr || 0, shipping_inr: +b.shipping_inr || 0, etsy_fee: +b.etsy_fee || .3, usd_inr: +b.usd_inr || 88,
      our_etsy_listings: (Array.isArray(b.ours) ? b.ours : []).slice(0, 20), other_shops: (Array.isArray(b.market) ? b.market : []).slice(0, 12) }).slice(0, 9000);
    const prompt = `You price mineral specimens and crystals for an Indian seller's Etsy shop (buyers mostly in the US). Decide what the customer should pay for ONE piece, in Indian rupees.

Facts (JSON): ${facts}

How to think:
- "our_etsy_listings" are the seller's own prices (pays_inr is what a buyer pays). Rows with same_lot true come from the same lot and matter most: price this piece at a similar rate for its weight, unless one row is plainly an outlier, which you ignore.
- Price per kilo falls as pieces get heavier, so lean on pieces of similar weight or size.
- "other_shops" are competitors' asking prices (their currency; usd_inr converts dollars). Compare only pieces of similar size and quality as far as the titles tell; ignore lots, tumbled stones, jewellery and anything clearly different.
- The seller pays cost_inr for the piece, shipping_inr to post it and etsy_fee of the price in fees. Never go below a price that leaves a profit.
- A one-of-a-kind display specimen can carry a premium over a plain piece of the same weight.

Answer with JSON only: {"pays_inr": number, "reason": "one plain sentence, under 30 words, saying what the price leans on"}`;
    try {
      const out = await aiJson(prompt, 300);
      const pays = Math.round(+out?.pays_inr || 0);
      if (!(pays > 0)) return res.status(502).json({ error: "The AI gave no price." });
      return res.json({ ok: true, pays_inr: pays, reason: String(out.reason || "").slice(0, 240) });
    } catch (e) { return res.status(502).json({ error: e.message || String(e) }); }
  }
  if (action === "price_review") {
    const n = v => Math.round(+v || 0), inr = v => `₹${n(v).toLocaleString("en-IN")}`, usd = v => `$${n(v).toLocaleString("en-US")}`;
    if (!n(body.listed)) return res.status(400).json({ error: "no price" });
    const kg = +body.weight_kg || 0;
    const lines = [
      "💰 Price to check",
      String(body.title || "Untitled piece").slice(0, 140),
      kg ? `Weight ${kg >= 1 ? `${+kg.toFixed(2)} kg` : `${Math.round(kg * 1000)} g`}` : "",
      "",
      `Etsy: customer pays ${inr(body.pays)}${n(body.sale) ? ` (listed ${inr(body.listed)}, ${n(body.sale)}% off)` : ""}`,
      n(body.ebay_usd) ? `eBay: ${usd(body.ebay_usd)}` : "",
      n(body.ee_usd) ? `Earth Editions: ${usd(body.ee_usd)}` : "",
      n(body.india_inr) ? `India: ${inr(body.india_inr)}` : "",
      "",
      n(body.cost) ? `Cost ${inr(body.cost)} · shipping ${inr(body.ship)} · we keep ${inr(body.keep)} on Etsy` : `No cost on its card · shipping ${inr(body.ship)}`,
      n(body.lot) ? `Same lot: ${n(body.lot)} priced at about ${inr(body.lot_rate)} a kilo${kg ? `; this one is ${inr(n(body.listed) / kg)}` : ""}` : "",
      n(body.similar) ? `Our ${n(body.similar)} similar Etsy ${n(body.similar) === 1 ? "piece is" : "pieces are"} at about ${inr(body.similar_rate)} a kilo${kg ? `; this one is ${inr(n(body.listed) / kg)}` : ""}` : "No similar piece of ours on Etsy",
      n(body.market) && Array.isArray(body.market_usd) && body.market_usd.length === 3 ? `Other Etsy shops: ${n(body.market)} similar, $${n(body.market_usd[0])} to $${n(body.market_usd[2])}, middle $${n(body.market_usd[1])}` : "Other Etsy shops: nothing similar found",
      `Set by ${String(user?.email || "someone").split("@")[0]}`,
      "",
      "Wrong? Change it in Listing Manager, this piece, Prices.",
    ].filter((l, i, a) => l !== "" || (i > 0 && a[i - 1] !== ""));
    const out = await sirTelegram(lines.join("\n"), adminClient());
    return res.status(out.sent ? 200 : 500).json({ ok: !!out.sent, ...(out.error ? { error: out.error } : {}) });
  }
  if (action === "raj_telegram") {
    if (!(await cronKeyOk(req, "raj"))) return res.status(401).json({ error: "Unauthorized" });
    const out = await sirTelegram(String(body.text || "").slice(0, 12000), adminClient());
    return res.status(out.sent ? 200 : 500).json({ ok: !!out.sent, ...out });
  }
  // Sir's yes/no on a Girton proposal (lib/girton-proposals.js). Admin only.
  if (action === "girton_decide") {
    if (!(await isAdminUser(user))) return res.status(403).json({ error: "Only the admin can approve Girton's proposals." });
    try { return res.json({ ok: true, proposal: await girtonDecide(adminClient(), String(body.id || ""), String(body.decision || ""), user.email || "Sir") }); }
    catch (e) { return res.status(400).json({ error: e.message || String(e) }); }
  }
  if (action === "girton_refresh") {
    try { return res.json({ ok: true, ...(await girtonTick({ sb: adminClient(), notify: false })) }); }
    catch (e) { return res.status(500).json({ error: e.message || String(e) }); }
  }
  if (action === "raj_audit") {
    if (!(await cronKeyOk(req, "raj"))) return res.status(401).json({ error: "Unauthorized" });
    try {
      const sum = await rajAudit({ sb: adminClient(), base: `https://${req.headers.host}` });
      return res.json({ ok: true, day: sum.day, totals: sum.totals, new_today: sum.new_today, resolved_today: sum.resolved_today, errors: sum.errors,
        checks: sum.by_check.map(c => `${c.check}|${c.channel}: ${c.count}`) });
    } catch (e) { console.error("raj audit:", e); return res.status(500).json({ error: e.message || String(e) }); }
  }
  if (action === "raj_snapshot" || action === "raj_fallback") {
    if (!(await cronKeyOk(req, "raj"))) return res.status(401).json({ error: "Unauthorized" });
    try {
      const base = `https://${req.headers.host}`;
      if (action === "raj_fallback") return res.json({ ok: true, ...(await rajFallback({ sb: adminClient(), base })) });
      const snap = await rajSnapshot({ sb: adminClient(), base });
      return res.json({ ok: true, id: snap.id, day: snap.day, errors: snap.errors });
    } catch (e) { console.error("raj:", e); return res.status(500).json({ error: e.message || String(e) }); }
  }

  /* Raj's morning briefing and Alex's / Soniya's Monday work, written by Claude on the
     server (lib/agents.js), so they run with the Mac asleep. Postgres knocks with the 'raj'
     key; `dry` returns the output without writing anything or messaging Sir. */
  if (action === "agent_run") {
    if (!(await cronKeyOk(req, "raj"))) return res.status(401).json({ error: "Unauthorized" });
    try { return res.json({ ok: true, ...(await runAgent({ sb: adminClient(), base: `https://${req.headers.host}`, job: String(body.job || ""), dry: body.dry === true, force: body.force === true })) }); }
    catch (e) { console.error("agent:", e); return res.status(500).json({ error: e.message || String(e) }); }
  }

  if (action === "etsy_queue_tick") {
    if (!hasStoreSecret(req) && !(await cronKeyOk(req, "etsy_queue"))) return res.status(401).json({ error: "Unauthorized" });
    try { return res.json({ ok: true, ...(await etsyQueueTick({ dry: body.dry === true })) }); }
    catch (e) { console.error("etsy queue:", e); return res.status(500).json({ error: e.message || String(e) }); }
  }

  /* EarthEditions' four sections, made if missing, and every listing on that
     shop filed into the one it belongs in. For pieces that went up before
     filing existed, or that were moved by hand. `dry` reports only. */
  if (action === "ee_sections_sync") {
    if (!(await cronKeyOk(req, "etsy_queue")) && !(await requireUser(req, res))) return;
    try {
      const out = await withEtsyShop("earth", async () => {
        const hdrs = await etsyHeaders();
        const { "Content-Type": _drop, ...bare } = hdrs;
        const ids = {};
        for (const name of EE_SECTIONS) ids[name] = body.dry ? await resolveSectionId({ etsy_section_name: name }, hdrs) : await ensureSection(name, hdrs);
        const moved = [], kept = [], failed = [];
        for (const state of ["active", "draft", "expired", "sold_out", "inactive"]) {
          for (let offset = 0; ; offset += 100) {
            const r = await etsyFetch(`https://openapi.etsy.com/v3/application/shops/${etsyShop().id}/listings?state=${state}&limit=100&offset=${offset}`, { headers: bare });
            const d = await r.json().catch(() => ({}));
            if (!r.ok) { failed.push({ state, error: d?.error || `Etsy ${r.status}` }); break; }
            for (const l of d.results || []) {
              const name = eeSectionFor({ title: l.title, tags: l.tags });
              const want = ids[name];
              // In a section of its own (picked in the listing steps, or made on Etsy): left where it is.
              if (l.shop_section_id && !Object.values(ids).map(String).includes(String(l.shop_section_id))) { kept.push({ id: l.listing_id, name: "own section" }); continue; }
              if (!want || String(l.shop_section_id || "") === String(want)) { kept.push({ id: l.listing_id, name }); continue; }
              if (body.dry) { moved.push({ id: l.listing_id, title: l.title, to: name }); continue; }
              const u = await etsyFetch(`https://openapi.etsy.com/v3/application/shops/${etsyShop().id}/listings/${l.listing_id}`,
                { method: "PATCH", headers: hdrs, body: JSON.stringify({ shop_section_id: want }) });
              if (u.ok) moved.push({ id: l.listing_id, title: l.title, to: name });
              else failed.push({ id: l.listing_id, title: l.title, error: (await u.json().catch(() => ({})))?.error || `Etsy ${u.status}` });
              await new Promise(z => setTimeout(z, 250));
            }
            if ((d.results || []).length < 100) break;
          }
        }
        return { sections: ids, moved, kept: kept.length, failed, ...(lastSectionError ? { sectionError: lastSectionError } : {}) };
      });
      return res.json({ ok: true, ...out });
    } catch (e) { console.error("ee sections:", e); return res.status(500).json({ error: e.message || String(e) }); }
  }

  if (action === "etsy_active_ids") {
    const secret = process.env.STORE_SYNC_SECRET;
    if (!secret || req.headers["x-store-secret"] !== secret) return res.status(401).json({ error: "Unauthorized" });
    const hdrs = await etsyHeaders(false);
    const ids = [];
    for (let offset = 0; ; offset += 100) {
      const r = await etsyFetch(`https://openapi.etsy.com/v3/application/shops/${etsyShop().id}/listings?state=active&limit=100&offset=${offset}`, { headers: hdrs });
      const d = await r.json();
      if (!r.ok) return res.status(502).json({ error: d?.error || `Etsy ${r.status}` });
      ids.push(...(d.results || []).map(l => String(l.listing_id)));
      if ((d.results || []).length < 100) break;
    }
    return res.json({ ok: true, ids });
  }

  /* The store's daily check asks what Etsy says about exactly the listings it
     carries: active, sold_out, inactive, draft, expired — or "removed" when Etsy
     no longer has it at all. Only a real sale should make a store piece Sold;
     a listing missing from the active list (a draft mid-publish, one paused or
     expired) is not one. */
  if (action === "etsy_states") {
    const secret = process.env.STORE_SYNC_SECRET;
    if (!secret || req.headers["x-store-secret"] !== secret) return res.status(401).json({ error: "Unauthorized" });
    const want = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).map(String).filter(x => /^\d+$/.test(x)))].slice(0, 3000);
    const hdrs = await etsyHeaders(false);
    const states = {};
    for (let i = 0; i < want.length; i += 100) {
      const chunk = want.slice(i, i + 100);
      const r = await etsyFetch(`https://openapi.etsy.com/v3/application/listings/batch?listing_ids=${chunk.join(",")}`, { headers: hdrs });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) return res.status(502).json({ error: d?.error || `Etsy ${r.status}` });
      for (const l of d.results || []) states[String(l.listing_id)] = l.state || "unknown";
      for (const id of chunk) if (!states[id]) states[id] = "removed";
    }
    return res.json({ ok: true, states });
  }

  if (action === "store_sold") {
    const secret = process.env.STORE_SYNC_SECRET;
    if (!secret || req.headers["x-store-secret"] !== secret) return res.status(401).json({ error: "Unauthorized" });
    const order = body.order || {};
    const sb = createClient(process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
    const readKey = async k => {
      if (isRowKey(k)) return readRows(sb, k);
      const { data } = await sb.from("app_data").select("value").eq("key", k).maybeSingle();
      const v = typeof data?.value === "string" ? JSON.parse(data.value) : data?.value;
      return Array.isArray(v) ? v : [];
    };
    const upsert = (k, item, prepend = true) => isRowKey(k)
      ? upsertRow(sb, k, item, prepend).then(() => ({ error: null }), e => ({ error: { message: e.message } }))
      : sb.rpc("app_data_upsert_item", { p_key: k, p_item: item, p_prepend: prepend });
    const [orders, listings] = await Promise.all([readKey("ng-orders-v1"), readKey("ng-listings-v1")]);
    const rows = storeOrderRows(order, listings);
    const results = [];
    // Raj tells Sir on Telegram the first time an order arrives (a re-sent order is already in Orders).
    const fresh = rows.length && !rows.some(r => orders.some(o => o.id === r.id));
    for (const [i, line] of (order.lines || []).entries()) {
      const L = listings.find(x => x.id === line.listing_id);
      if (!orders.some(o => o.id === rows[i].id)) await upsert("ng-orders-v1", rows[i]);
      // Taking the piece down elsewhere is approved by hand from the order in
      // Listing Manager → Orders; here only the store's own status is recorded.
      if (line.unique && L) {
        await upsert("ng-listings-v1", { ...L, platforms: { ...(L.platforms || {}), store: { ...(L.platforms?.store || {}), status: "sold" } }, updated_at: new Date().toISOString() }, false);
        results.push({ listing: L.id });
      }
    }
    if (fresh) {
      const inr = String(order.currency || "").toLowerCase() === "inr";
      const amt = n => inr ? `₹${Math.round(+n || 0).toLocaleString("en-IN")}` : `$${(+n || 0).toFixed(2).replace(/\.00$/, "")}`;
      const a = order.shipping || {};
      const aty = /^ATY-/.test(order.number || "");
      const express = aty ? +(/EXPRESS DELIVERY: ₹([\d,]+)/.exec(order.notes || "")?.[1] || "0").replace(/,/g, "") : 0;   // written by the store when the buyer pays for express
      const text = [`🛒 New ${aty ? "Atyahara" : "Earth Editions"} order ${order.number || ""}, Sir — ${amt(order.total)} ${order.gateway === "cod" ? "CASH ON DELIVERY, not paid yet" : `via ${order.gateway === "razorpay" ? "Razorpay" : "Stripe"}`}`,
        ...(express ? [`⚡ EXPRESS DELIVERY, ${amt(express)} charged: ship today by the fastest courier (1 to 2 days)`] : []),
        ...(order.gateway === "cod" ? [`Book it as a COD shipment: collect ${amt(order.total)}${(+order.shipping_cost || 0) > express ? ` (includes ${amt(order.shipping_cost - express)} COD charge)` : ""}`] : []),
        `${order.name || order.email || "Buyer"} · ${[a.city, a.country].filter(Boolean).join(", ")}`,
        ...(order.lines || []).map(l => `• ${l.title}${(+l.qty || 1) > 1 ? ` × ${l.qty}` : ""} — ${amt(l.price)}`),
        ...(+order.discount ? [`Code ${order.discount_code || ""} took ${amt(order.discount)} off`] : []),
        ...(String(order.notes || "").startsWith("⚠") ? [order.notes] : []),
        aty ? "Book the shipment on Shiprocket. It is filed in Listing Manager → Orders." : "Ship it from Listing Manager → Orders."].join("\n");
      const t = await sirTelegram(text, sb).catch(e => ({ error: e.message }));
      if (t?.error) console.error("raj order ping", t.error);
    }
    return res.json({ ok: true, results });
  }

  try {

    /* ── Price research: pieces like this one, for the admin only ────────── */
    if (action === "price_research") {
      // Etsy's own search is free and open to the team (the simple price screen runs it); the AI web search stays the admin's.
      if (body.mode === "web" && !(await isAdminUser(user))) return res.status(403).json({ error: "Web price research is for the admin only." });
      if (!listing) return res.status(400).json({ error: "listing required" });
      const items = body.mode === "web" ? await researchWeb(listing) : await researchEtsy(listing);
      return res.json({ ok: true, mode: body.mode === "web" ? "web" : "etsy", items, at: new Date().toISOString() });
    }

    /* ── AI: generate platform-specific content ──────────────────────────── */
    /* Raj's audit: draft the fix for a check's listings, for Sir to approve.
       Nothing is changed here; the proposals come back to the Raj page. */
    if (action === "raj_draft") {
      const { check, channel, items } = req.body || {};
      try { return res.json({ ok: true, ...(await draftFixes({ check, channel, items: Array.isArray(items) ? items : [], aiJson })) }); }
      catch (e) { return res.status(400).json({ error: e.message }); }
    }

    /* ── Photos module: write a piece's listing from its note ──────────────
       Step 2 of the Photos module. The same brain as the Telegram bot
       (lib/listingDraft.js): the note read as the bot reads a caption, the AI
       copy from the photos, the draft built the bot's way. It only returns the
       draft; the browser merges it into the piece's ERP draft. Nothing goes to
       Etsy, eBay or the shops, exactly as the bot does today. Exact or
       repeatable is the piece's own choice, whatever the note's count says. */
    if (action === "draft_from_note") {
      const note = String(body.note || "").trim();
      if (!note) return res.status(400).json({ error: "The piece has no note to write from." });
      const imageUrls = (Array.isArray(body.images) ? body.images : []).filter(u => typeof u === "string" && /^https:\/\//.test(u)).slice(0, 4);
      const parsed = parseListingCaption(note);
      if (body.type === "repeatable") parsed.qty = Math.max(2, +body.qty || +parsed.qty || 2);
      else if (body.type === "unique") parsed.qty = 1;
      // Measured on the piece in Photos: these win over anything read off the note.
      if (body.weight) parsed.weight = String(body.weight).slice(0, 30);
      if (body.dimensions) parsed.dimensions = String(body.dimensions).slice(0, 40);
      if (body.size) parsed.size = String(body.size).slice(0, 20);
      let ai = null, aiFailed = "";
      try {
        ai = await aiListingDraft({ caption: parsed.text || parsed.raw, imageUrls, hints: parsed, feature: "photo-shoot-listing" });
        if (!ai) aiFailed = "OPENAI_KEY is not set";
      } catch (e) { aiFailed = e.message || "unknown error"; console.error("Photos listing AI failed:", e.message); }
      const fx = await usdInrRate();
      const draft = buildListingDraft({ rate: fx.rate, parsed, ai, images: imageUrls.map(url => ({ url })), source: "photo-shoot" });
      return res.json({ ok: true, listing: draft.listing, category: draft.category?.label || "", priceUsd: draft.priceUsd, priceInr: draft.priceInr,
        converted: draft.converted, rate: fx.rate, rateLive: fx.live, ebay: !!parsed.ebay, aiFailed, aiNote: ai?.notes_for_seller || "" });
    }

    if (action === "ai_generate") {
      if (!listing) return res.status(400).json({ error: "listing required" });
      const ai = await aiGenerate(listing);
      return res.json({ ok: true, ai });
    }

    /* ── PUBLISH TO ETSY ─────────────────────────────────────────────────── */
    if (action === "publish_etsy") {
      const etsyToken = await getEtsyAccessToken();
      if (!etsyToken) return res.status(400).json({ error: "Etsy token not available — please re-authenticate" });
      if (!listing.price_etsy) return res.status(400).json({ error: "price_etsy required" });
      const ai = listing._ai || null;
      // sync_only=true → just update fields, never activate (used on every save)
      // sync_only=false (default) → explicit publish, activate the listing
      const syncOnly = req.body?.sync_only === true;
      const allowCreate = req.body?.allow_create === true;
      // Resync photos: re-send the set even when the listing thinks it already did.
      const forcePhotos = req.body?.force_photos === true;

      /* Etsy is asked before anything is made: is there already a listing
         carrying this piece's SKU? A create whose answer never got back to the
         ERP (the function timed out mid-photos, the phone lost signal, Etsy
         refused to activate and the reply was an error) left a listing on Etsy
         the ERP knew nothing about — and the next Publish made a second one.
         That is how one piece came to have two Etsy listings. Finding it by SKU
         makes publishing the same piece twice land on the same listing. */
      /* A listing deleted on Etsy (from the ERP, by hand on Etsy, or removed by
         Etsy) can't be updated — "Resource not found" — or put back on sale:
         Etsy answers "not publishable because it's frozen". Its old id stayed
         on the piece (a failed publish wrote it back), so every Publish aimed
         at the dead listing (440mm Bumblebee Jasper Tower, 18 Nov 2026). Etsy
         is asked whether the stored listing still exists; a gone one is
         forgotten and the piece gets a new listing below. */
      if (listing.platforms?.etsy?.listing_id) {
        const gone = await etsyFetch(`https://openapi.etsy.com/v3/application/listings/${listing.platforms.etsy.listing_id}`, { headers: await etsyHeaders(false) })
          .then(r => r.status === 404).catch(() => false);
        if (gone) listing = { ...listing, platforms: { ...(listing.platforms || {}), etsy: { status: "deleted" } } };
      }

      if (!listing.platforms?.etsy?.listing_id && listingSku(listing)) {
        const sku = listingSku(listing).slice(0, 32).toLowerCase();   // as written to Etsy
        const hdrs = await etsyHeaders(false);
        search: for (const state of ["active", "draft", "inactive"]) {
          for (let offset = 0; offset < 300; offset += 100) {
            const r = await etsyFetch(`https://openapi.etsy.com/v3/application/shops/${etsyShop().id}/listings?state=${state}&limit=100&offset=${offset}&sort_on=created&sort_order=desc`, { headers: hdrs });
            if (!r.ok) break;
            const d = await r.json().catch(() => ({}));
            /* A SKU the ERP made from this listing's own id belongs to this piece
               alone, so a listing of any age carrying it is this one. Any other
               SKU is shared: every exact piece listed from Photos carries its
               stock card's SKU, so a whole lot has one. "Same SKU, made this
               week" then matched the piece published just before, and each
               publish overwrote the last: 12 quartz pieces became one Etsy
               listing (18 Dec 2026). A shared SKU now counts only when the Etsy
               listing also has this piece's own title. */
            const ownSku = [listing.listing_order_id, listing.id].some(v => v && String(v).trim().toLowerCase() === sku);
            const cutoff = ownSku ? 0 : Date.now() - 7 * 864e5;
            const recent = (d.results || []).filter(l => (l.original_creation_timestamp || l.creation_timestamp || 0) * 1000 > cutoff);
            const flat = t => String(t || "").toLowerCase().replace(/&[a-z#0-9]+;/g, " ").replace(/[^a-z0-9]+/g, "").slice(0, 80);
            const mine = [...new Set([etsySafe(ai?.etsy_title || listing.title), listing.etsy_title, listing.title].map(flat).filter(t => t.length >= 12))];
            const hit = recent.find(l => (l.skus || []).some(s => String(s).trim().toLowerCase() === sku) && (ownSku || mine.includes(flat(l.title))));
            if (hit) { listing = { ...listing, platforms: { ...(listing.platforms || {}), etsy: { ...(listing.platforms?.etsy || {}), listing_id: hit.listing_id } } }; break search; }
            if (recent.length < (d.results || []).length || (d.results || []).length < 100) break;
          }
        }
      }

      let result;
      if (listing.platforms?.etsy?.listing_id) {
        const id = listing.platforms.etsy.listing_id;
        result = await updateEtsyListing(id, listing, ai, { forcePhotos });
        /* An explicit publish means "put it on sale", and that was only ever
           done on the way to creating a listing. An existing draft had its
           fields updated and stayed a draft, while the ERP reported success and
           offered the button again. Activation is attempted even when the field
           update failed: the draft is there, and going live is what was asked. */
        if (!syncOnly) {
          const act = await activateEtsyListing(id);
          result = act.ok
            ? { ...result, status: "active" }
            : { ...result, status: result?.status || "draft", activateError: act.error };
        }
      } else {
        if (syncOnly && !allowCreate) {
          return res.status(409).json({ ok: false, error: "Skipped Etsy sync: no existing Etsy listing_id" });
        }
        // New listing: create as draft always; only activate if user explicitly published
        result = await publishEtsy(listing, ai, { activate: !syncOnly });
      }
      /* Etsy refusing to put it on sale is not a successful publish. Saying so
         is the difference between a button that can be pressed again and a
         seller who believes the piece is live. */
      if (result?.activateError) {
        return res.status(502).json({ ok: false, platform: "etsy", result,
          error: `Etsy kept it as a draft: ${result.activateError}` });
      }
      return res.json({ ok: true, platform: "etsy", result });
    }

    /* ── UNPUBLISH FROM ETSY ─────────────────────────────────────────────── */
    if (action === "unpublish_etsy") {
      const listingId = listing?.platforms?.etsy?.listing_id;
      if (!listingId) return res.status(400).json({ error: "No Etsy listing_id on this listing" });
      const result = await unpublishEtsy(listingId);
      return res.json({ ok: true, platform: "etsy", result });
    }

    /* ── OUT OF STOCK ON ETSY (deactivated, never deleted) ───────────────── */
    if (action === "pause_etsy") {
      const listingId = listing?.platforms?.etsy?.listing_id;
      if (!listingId) return res.status(400).json({ error: "No Etsy listing_id on this listing" });
      return res.json({ ok: true, platform: "etsy", result: await pauseEtsy(listingId) });
    }

    /* ── PUBLISH TO SHOPIFY ──────────────────────────────────────────────── */
    if (action === "publish_shopify") {
      // store_key: "earth" or "atyahara"
      const storeEnvKey   = store_key === "atyahara" ? "SHOPIFY_ATY_STORE"   : "SHOPIFY_EARTH_STORE";
      const tokenEnvKey   = store_key === "atyahara" ? "SHOPIFY_ATY_TOKEN"   : "SHOPIFY_EARTH_TOKEN";
      const store  = listing.shopify_store  || process.env[storeEnvKey]  || process.env.SHOPIFY_STORE;
      const token  = listing.shopify_token  || process.env[tokenEnvKey]  || process.env.SHOPIFY_ACCESS_TOKEN;

      if (!store || !token) return res.status(400).json({
        error: `Shopify credentials not set for store "${store_key}". Add ${storeEnvKey} and ${tokenEnvKey} to env vars.`,
        missing: [!store && storeEnvKey, !token && tokenEnvKey].filter(Boolean),
      });

      const ai = listing._ai || null;
      const platformKey = store_key === "atyahara" ? "shopify_aty" : "shopify_earth";
      const existingId = listing.platforms?.[platformKey]?.product_id;
      const syncOnly = req.body?.sync_only === true;
      const allowCreate = req.body?.allow_create === true;

      let result;
      if (existingId) {
        // Update existing
        const priceField = store_key === "atyahara" ? "price_shopify_aty" : "price_shopify_earth";
        const resolvedPrice = listing[priceField] || listing.price_shopify || 0;
        // Rebuild the variant grid when variations are defined; Shopify replaces the product's
        // options + variants wholesale on PUT. Otherwise just reprice the single default variant.
        const variantBundle = buildShopifyVariants({ ...listing, price_shopify: resolvedPrice });
        const patchBody = {
          product: {
            id: existingId,
            title: ai?.shopify_title || listing.title,
            body_html: ai?.shopify_description || listing.description || "",
            tags: curatedTags(listing.tags, ai?.shopify_tags, 255).join(", "),
            ...(variantBundle
              ? { options: variantBundle.options, variants: variantBundle.variants }
              : { variants: [{ price: String(resolvedPrice) }] }),
          },
        };
        const r = await fetch(`https://${store}/admin/api/2024-04/products/${existingId}.json`, {
          method: "PUT",
          headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
          body: JSON.stringify(patchBody),
        });
        const d = await r.json();
        if (!r.ok) throw new Error(`Shopify update: ${JSON.stringify(d.errors || d)}`);
        const imageSync = await syncShopifyImages(store, token, existingId, listing.images || []);
        /* Video. A product carries one, so a plain re-sync must not add a second
           — but an edited clip has to actually reach the store, or the seller's
           tweak lives only in the ERP. The listing remembers which file it last
           pushed here (videoSrc); when that differs from the video it now holds,
           the old media comes off and the new one goes up. Unchanged, nothing
           happens and the sync stays cheap. */
        let videoQueued = false, videoErr = "", videoReplaced = false, video = {};
        if (listing.video && typeof listing.video === "string" && listing.video.startsWith("http")) {
          const pushedSrc = listing.platforms?.[platformKey]?.videoSrc || "";
          const live = await getShopifyVideoStatus(store, token, existingId);
          const holds = !!live.mediaId && ["UPLOADED", "PROCESSING", "READY"].includes(String(live.videoStatus || "").toUpperCase());
          /* Listings published before the ERP started recording what it sent
             have no videoSrc. Those are left alone unless the clip was actually
             edited here — an edit is the one case where the store is known to
             be holding the wrong cut. */
          const changed = pushedSrc ? pushedSrc !== listing.video : !!listing.videoEdit?.at;
          if (holds && changed) {
            const del = await deleteShopifyMedia(store, token, existingId, live.mediaId);
            videoReplaced = del.ok;
            if (!del.ok) videoErr = del.error || "Could not remove the old video";
          }
          if (!holds || (changed && videoReplaced)) {
            const v = await pushShopifyVideo(store, token, existingId, listing.video);
            videoQueued = v.ok; videoErr = v.error || videoErr;
          }
          video = await getShopifyVideoStatus(store, token, existingId);
        }
        result = { product_id: existingId, status: "active", images_uploaded: imageSync.uploaded,
          videoQueued, videoErr, videoReplaced, videoSrc: listing.video || "", ...video };
      } else {
        if (syncOnly && !allowCreate) {
          return res.status(409).json({ ok: false, error: `Skipped ${platformKey} sync: no existing product_id` });
        }
        const priceField = store_key === "atyahara" ? "price_shopify_aty" : "price_shopify_earth";
        // Made by a save (sync): a draft. Only an explicit publish puts it on sale.
        result = await publishShopify(store, token, { ...listing, price_shopify: listing[priceField] || listing.price_shopify }, ai, { activate: !syncOnly });
      }
      result = await cleanupReadyVideo(listing, result, platformKey);
      return res.json({ ok: true, platform: store_key, result });
    }

    /* ── CHECK SHOPIFY VIDEO STATUS ──────────────────────────────────────── */
    if (action === "check_shopify_video") {
      const storeEnvKey = store_key === "atyahara" ? "SHOPIFY_ATY_STORE" : "SHOPIFY_EARTH_STORE";
      const tokenEnvKey = store_key === "atyahara" ? "SHOPIFY_ATY_TOKEN" : "SHOPIFY_EARTH_TOKEN";
      const store = listing?.shopify_store || process.env[storeEnvKey] || process.env.SHOPIFY_STORE;
      const token = listing?.shopify_token || process.env[tokenEnvKey] || process.env.SHOPIFY_ACCESS_TOKEN;
      const platformKey = store_key === "atyahara" ? "shopify_aty" : "shopify_earth";
      const productId = listing?.platforms?.[platformKey]?.product_id || listing?.product_id;
      if (!store || !token) return res.status(400).json({ error: `Shopify credentials not set for store "${store_key}".` });
      if (!productId) return res.status(400).json({ error: `No ${platformKey} product_id` });
      // One deletion path only — cleanupReadyVideo enforces the READY check, the
      // opt-in policy flag, and the grace window before anything is removed.
      const status = await getShopifyVideoStatus(store, token, productId);
      const result = await cleanupReadyVideo(listing, status, platformKey);
      return res.json({ ok: true, platform: store_key, result: { product_id: productId, ...result } });
    }

    /* ── UNPUBLISH FROM SHOPIFY ──────────────────────────────────────────── */
    if (action === "unpublish_shopify") {
      const storeEnvKey = store_key === "atyahara" ? "SHOPIFY_ATY_STORE" : "SHOPIFY_EARTH_STORE";
      const tokenEnvKey = store_key === "atyahara" ? "SHOPIFY_ATY_TOKEN" : "SHOPIFY_EARTH_TOKEN";
      const store = listing?.shopify_store || process.env[storeEnvKey] || process.env.SHOPIFY_STORE;
      const token = listing?.shopify_token || process.env[tokenEnvKey] || process.env.SHOPIFY_ACCESS_TOKEN;
      const platformKey = store_key === "atyahara" ? "shopify_aty" : "shopify_earth";
      const productId = listing?.platforms?.[platformKey]?.product_id;
      if (!productId) return res.status(400).json({ error: `No ${platformKey} product_id` });
      const result = await unpublishShopify(store, token, productId);
      return res.json({ ok: true, platform: store_key, result });
    }

    return res.status(400).json({ error: `Unknown action: ${action}` });

  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message });
  }
}
