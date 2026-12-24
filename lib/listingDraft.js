/* The listing brain shared by the Telegram bot (api/telegram.js) and the
   Photos module (api/listing-manager.js, action "draft_from_note"): the
   seller's one-line note read into price, size, box and the rest, the AI copy
   written from the photos in the shop's own style, and the ERP draft built
   around both. Moved here unchanged from api/telegram.js on 17 Dec 2026, so a
   line means exactly the same thing whichever way it arrives. */
import { houseDescription } from "./houseDescription.js";
import { aiFetch } from "./ai-meter.js";
import { fixHeard } from "./storeName.js";
import { ETSY_CATEGORIES, categoryByValue, sectionIdForCategory, inferCategoryValue } from "./listingCategories.js";

const uid = () => Math.random().toString(36).substr(2, 9);
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* INR per USD for the second price when a note only gives one currency. The
   live mid-market rate (Sir, 17 Dec 2026), from open.er-api.com, the free
   source the Finance tab already uses. Read at most every six hours per
   server instance; if it can't be reached, the last rate read is used, and
   before any has been read, LISTING_USD_INR (default 84). The reply always
   says the rate it used, so a stale number is visible, not silent. */
export const LISTING_USD_INR = Number(process.env.LISTING_USD_INR || 84);
let _fx = { rate: LISTING_USD_INR, at: 0, live: false };
export async function usdInrRate() {
  if (Date.now() - _fx.at < 6 * 3600e3) return _fx;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 4000);
    const r = await fetch("https://open.er-api.com/v6/latest/USD", { signal: ctrl.signal }).finally(() => clearTimeout(t));
    const inr = +(await r.json())?.rates?.INR;
    if (r.ok && inr > 50 && inr < 200) _fx = { rate: Math.round(inr * 100) / 100, at: Date.now(), live: true };
    else _fx = { ..._fx, at: Date.now() - 5 * 3600e3 };          // try again in an hour
  } catch { _fx = { ..._fx, at: Date.now() - 5 * 3600e3 }; }
  return _fx;
}

// "/list amethyst sphere 60mm $45 box A12 #crystal" → structured hints.
export const LISTING_CMD_RE = /^\/(list|listing)(@\w+)?\b[\s:,-]*/i;
export const LISTING_WORD_RE = /^(listing|list this|post this|list it|post|list)\b[\s:,-]+/i;

export function parseListingCaption(caption = "") {
  const raw = String(caption || "").replace(/\s+/g, " ").trim();
  let text = raw.replace(LISTING_CMD_RE, "").replace(LISTING_WORD_RE, "").trim();

  const take = re => {
    const m = text.match(re);
    if (!m) return null;
    text = text.replace(m[0], " ");
    return m;
  };

  // "ebay" routes the post; it must not survive into the product name.
  const ebay = /\be-?bay\b/i.test(text);
  text = text.replace(/\b(?:also\s+|and\s+|\+\s*)?(?:post\s+|list\s+|put\s+)?(?:on\s+|to\s+)?e-?bay\b/ig, " ");

  const tags = [];
  for (const m of text.matchAll(/#([a-z][a-z0-9 _-]{1,19})(?=$|[,.;|]|\s#)/gi)) tags.push(m[1].trim());
  text = text.replace(/#[a-z][a-z0-9 _-]{1,19}(?=$|[,.;|]|\s#)/gi, " ");

  /* A price is written either way round — "$45" and "650 usd" are both how a
     dealer types it — so both orders are read. \b on the currency words so
     "colours 3" or "hindustan 4" can't read as a price. */
  const takeAmount = patterns => { for (const re of patterns) { const m = take(re); if (m) return m; } return null; };
  const usd = takeAmount([
    /(?:us\s*\$|\$|\busd\b)\s*([\d,]+(?:\.\d+)?)/i,
    /([\d,]+(?:\.\d+)?)\s*(?:\$|\busd\b|\bdollars?\b)/i,
  ]);
  const inr = takeAmount([
    /(?:₹|\brs\.?|\binr\b)\s*([\d,]+(?:\.\d+)?)/i,
    /([\d,]+(?:\.\d+)?)\s*(?:₹|\binr\b|\brs\b|\brupees?\b|\/-)/i,
  ]);
  const box    = take(/\b(?:box|stk|stock|location|loc)\s*#?\s*([a-z0-9][a-z0-9-]*)/i);
  const sku    = take(/\bsku\s*[:#]?\s*([a-z0-9][a-z0-9/_-]*)/i);
  const origin = take(/\b(?:from|origin)\s*[:]?\s*([a-z][a-z ]{2,30}?)(?=$|[,.;|]|\s*\d)/i);
  const weight = take(/\b([\d.]+)\s*(kgs?|kilograms?|gms?|grams?|g)\b/i);
  /* "260 mm x 170mm x 130 mm": all the sides, read here rather than left to
     the AI, which once dropped the spaced "260 mm" and called a 260mm piece
     170mm on the title, the description and the shop. The longest side is the
     size buyers look for. */
  const DIM_RE = /\b(\d+(?:\.\d+)?)\s*(mm|cm)?\s*[x×*]\s*(\d+(?:\.\d+)?)\s*(mm|cm)?(?:\s*[x×*]\s*(\d+(?:\.\d+)?)\s*(mm|cm)?)?(?![\w.])/i;
  const dimPeek = text.match(DIM_RE);
  // Only in mm or cm: "2 x 3 inch" and "x 12 pcs" are read as before.
  const dimM = dimPeek && (dimPeek[6] || dimPeek[4] || dimPeek[2]) ? take(DIM_RE) : null;
  const dimUnit = dimM ? (dimM[6] || dimM[4] || dimM[2]).toLowerCase() : "";
  const sides = dimM ? [dimM[1], dimM[3], dimM[5]].filter(Boolean) : [];
  const dimensions = sides.length ? `${sides.join(" x ")}${dimUnit}` : "";
  // Bare "in" only counts glued to the number — "60 in stock" is not a size.
  const size   = sides.length ? [null, String(Math.max(...sides.map(Number))), dimUnit]
              : take(/\b(\d+(?:\.\d+)?(?:\s*[-–]\s*\d+(?:\.\d+)?)?)\s*(mm|cm|inch(?:es)?|")/i)
              || take(/\b(\d+(?:\.\d+)?)(in)\b/i);
  const qty    = take(/\b(?:qty\s*[:=]?\s*|x\s*)(\d{1,4})\b(?!\s*(?:mm|cm|g|kg|inch))/i)
              || take(/\b(\d{1,4})\s*(?:pcs?|pieces?|nos?\.?|units?)\b/i);

  /* No currency marked: a bare "160,000" or "1,60,000" is how a price is
     typed here, so the last standalone number that is written with commas or
     runs to four figures is read as rupees. Sizes, weights and counts were
     taken out above, so "165 mm" or "3.9 kgs" can't be mistaken for it. */
  let bareInr = null;
  if (!usd && !inr) {
    const cands = [...text.matchAll(/(?<![\w.])(\d{1,3}(?:,\d{2,3})+|\d{4,})(?:\.\d+)?(?![\w.%])/g)];
    const last = cands[cands.length - 1];
    if (last) { bareInr = last; text = text.slice(0, last.index) + " " + text.slice(last.index + last[0].length); }
  }

  const num = m => (m ? Number(String(m[1]).replace(/,/g, "")) : null);
  const leftover = text.replace(/[,:;|]+/g, " ").replace(/\s+/g, " ").trim();

  return {
    raw,
    text: leftover,
    tags,
    ebay,
    priceUsd: num(usd),
    priceInr: num(inr) ?? num(bareInr),
    qty: num(qty),
    box: box ? box[1] : "",
    sku: sku ? sku[1] : "",
    origin: origin ? origin[1].trim() : "",
    weight: weight ? `${weight[1]} ${weight[2].toLowerCase().replace(/s$/, "")}` : "",
    size: size ? formatSize(size[1], size[2]) : "",
    dimensions,
  };
}

// "60mm" reads better closed up; "12 inch" needs the space.
function formatSize(value, unit) {
  const u = String(unit).toLowerCase().replace(/^(in|inches)$/, "inch").replace(/^"$/, "inch");
  return `${String(value).replace(/\s+/g, "")}${u === "mm" || u === "cm" ? "" : " "}${u}`;
}

export const cleanListingTags = (list = []) => {
  const out = [];
  for (const t of list) {
    const tag = String(t || "").toLowerCase().replace(/[^a-z0-9 &'-]/g, "").replace(/\s+/g, " ").trim();
    if (!tag || tag.length > 20 || out.includes(tag)) continue;
    out.push(tag);
    if (out.length === 13) break;   // Etsy's hard cap
  }
  return out;
};

/* ── AI draft ────────────────────────────────────────────────────────────── */
// Vision over the photos plus whatever the caption said. Best-effort: a failure
// downgrades the draft to caption-only copy rather than losing the post.
/* The parts of a listing the shop writes the same way every time. Read off 400
   live listings: the "About Atyāhāra" paragraph appears verbatim on 137 of them,
   the lighting note on 61. Reproduced here rather than left to the model, which
   would paraphrase them a little differently every time and drift the shop's
   own words out from under it. */
// ATYAHARA_ABOUT, PHOTO_NOTE and the EXACT / SIMILAR lines live in lib/houseDescription.js,
// shared with the Listing Manager's AI fill.

/* The shop's own live Etsy titles and tags, so the model writes in the voice the
   shop already sells in rather than a generic one. Read off the listings as they
   stand; worth refreshing if the house style moves. */
const HOUSE_STYLE_EXAMPLES = [
  { t: "Cavansite with Pentagonite on Matrix — Wagholi, India",
    g: "indian cavansite, blue mineral, pentagonite crystal, rare indian mineral, crystal specimen, collectors minerals, cavansite specimen" },
  { t: "40–45mm | Bloodstone Fancy Jasper (Heliotrope) Sphere - Deep Green with Red Flecking",
    g: "bloodstone sphere, heliotrope sphere, desk crystal orb, handheld crystal, indian bloodstone, red fleck gemstone, altar decor stone" },
  { t: "Rhodolite Garnet Palmstones: Polished Deep Pink Crystal Stone",
    g: "rhodolite palm stone, garnet palm crystal, raspberry red stone, burgundy worry stone, crystal palm stone, garnet reiki stone" },
  { t: "Smoky Quartz Faceted Pendulum Pendant | Gold-Tone Setting | Grounding & Emotional Detox",
    g: "smoky quartz, pendulum necklace, grounding crystal, metaphysical gift, boho gift for her, meditation necklace" },
  { t: "3 Inch Rose Quartz & Green Aventurine Elephants - Hand Carved - Pastel Duo",
    g: "aventurine elephants, pastel stone decor, 3 inch figurines, feng shui elephant, elephant gift idea, boho crystal decor" },
  { t: "Polished Ruby Corundum Hexagon Crystal: South Indian Healing Stone",
    g: "natural ruby hexagon, raw ruby crystal, indian ruby crystal, ruby healing stone, collectible ruby gem, ruby collector stone" },
].map(e => `• ${e.t}\n  tags: ${e.g}`).join("\n");

/* The call that writes the copy is worth insisting on: everything else about a
   listing survives a bad moment on the network, but this one failing turns the
   seller's shorthand into the shop's title. */
const LISTING_AI_ATTEMPTS = 4;
const LISTING_AI_TIMEOUT_MS = 60000;
// The API's way of saying it could not fetch a photo, not that the call was bad.
const LISTING_AI_IMAGE_FAIL_RE = /invalid_image|image_url|timeout while downloading|downloading the image|unsupported image|failed to (?:download|fetch) image/i;

export async function aiListingDraft({ caption, imageUrls = [], hints = {}, feature = "telegram-listing" }) {
  if (!process.env.OPENAI_KEY) return null;
  const model = process.env.TELEGRAM_LISTING_MODEL || process.env.TELEGRAM_OPENAI_MODEL || "gpt-4.1-mini";
  const promptFor = photos => `You write Etsy listings for Nikhil Gems / Earth Editions, a crystal
and mineral shop that also sells what goes with them — display stands and
bases, cases, tools, labels, custom pieces. Match the shop's own titles and
tags — here are real ones:

${HOUSE_STYLE_EXAMPLES}

Measured across 400 live listings: titles run 55-100 characters (median 69),
separated by ":" most often, then "-", "|" or "–"; one in four leads with the
size or weight. Every listing carries 13 tags, two or three words each, under
20 characters, nearly always lowercase.

House rules for the title, read off those:
- Name the stone properly. What the seller types is shorthand for a mineral,
  not the title: "cavansite wagholi" is a Cavansite specimen from Wagholi, and
  the shop calls that "Cavansite with Pentagonite on Matrix — Wagholi, India".
- Keep the trade name the seller gives a stone: "alien amethyst" is Alien
  Amethyst, never plain "Amethyst". Notes are often dictated and misheard:
  "Allen amethyst" means Alien Amethyst.
- Never call a piece only "<Stone> Specimen". Say what it is: a cluster, a geode,
  a point, or the minerals it carries ("Calcite with Stilbite on Chalcedony").
- Shape it as: [size or weight, if worth leading with] Stone + Form, then, when
  there is something real to say, a separator (: | - —) and a short phrase that
  earns the search — colour, the locality, what it does, or who it is for.
- Title Case. Up to 95 characters. No ALL CAPS, no emoji, no price, no SKU, no box
  number, and never the seller's shorthand verbatim.
- One form word. A geode, cluster, point or sphere already says what it is:
  never "Geode Specimen", "Cluster Specimen", "Sphere Ball". "Specimen" is only
  for a piece with no other form word.
- No filler after the separator. "Natural White Crystal Formation", "Natural
  Mineral Specimen", "Beautiful Crystal" say nothing; if there is no locality,
  colour or feature worth naming, end the title at the stone and form.
- A piece like one listed before keeps the same plain title; the shop numbers
  repeats (#2, #3) itself. Never add words just to make a title different.

Tags, read off those: 13 of them, lowercase, two or three words each, under 20
characters. Cover the stone and its common variants and misspellings, the form,
the colour, the locality, the use (altar, reiki, desk, collector), and a gift
angle. No hashtags, no duplicates of one another.

${photos.length ? `The ${photos.length} photo(s) below are the product.` : "There are no photos — work from the note alone."}
Seller's note (facts, not the title): ${caption ? `"${fixHeard(caption)}"` : "(none)"}
Known already: ${JSON.stringify({ size: hints.size || "", dimensions: hints.dimensions || "", weight: hints.weight || "", origin: hints.origin || "", qty: hints.qty || "" })}

WHAT THE PRODUCT IS comes from the seller's note, never from the photos. If the
note names a product that isn't a stone — "custom acrylic display stand",
"specimen box", "label" — the listing is that product: title, body and tags are
about it, "material" is what it's made of (e.g. Acrylic), and any stone in the
photos is only there to show it in use. Never turn it into a listing for a stone
the note doesn't name, and never name a mine or locality for it.

The seller's note always wins on the facts — the stone, the locality, the size —
over what you think you see. Never invent an origin, a size or a weight that is
neither stated nor plainly visible: leave it "".

A place named in the note is the origin, and the shop writes it out in full —
"wagholi" is "Wagholi, Maharashtra, India", "jalgaon" is "Jalgaon Quarries,
Maharashtra, India". Naming the state and country of a locality the seller gave
is not inventing one; a locality nobody mentioned is.

The description is assembled around you: the shop's opening line, your paragraph,
a spec block, then the shop's "About Atyāhāra". Write the paragraph only — one
of them, 45-90 words, in this voice:

  "This Ruby in Rhyolite sphere is a natural ruby-bearing rhyolite featuring a
  striking central magenta-pink ruby crystal surrounded by creamy white and grey
  rhyolitic matrix. Additional ruby fragments appear throughout the stone,
  creating a distinctive scattered pattern, while the polished spherical surface
  enhances the contrast, lustre, and natural mineral textures. Ideal for display
  on a desk, shelf, or as a handheld piece."

Open with "This <stone> <form> is a…", describe what is actually in the photo —
colour, matrix, habit, lustre — and close on where it is at home. British
spelling (lustre, colour). No hype, no "stunning", no emoji, no claims about
healing powers, no price.

Return ONLY JSON:
{
  "title": "the Etsy title, in the house style above",
  "material": "the stone, e.g. Amethyst, Clear Quartz, Labradorite",
  "category": "one of: ${ETSY_CATEGORIES.map(c => c.value).join(", ")}",
  "body": "the one descriptive paragraph, in the voice above",
  "finish": "e.g. Polished, Natural, Hand carved, Tumbled — what the surface is",
  "pantone": "the shop quotes Pantone on most listings: 1-3 codes with names, e.g. \"19-2430 TCX Magenta + 11-4300 TCX Blanc de Blanc\", read off the photo. \"\" if there are no photos",
  "dimensions": "e.g. 64 x 45 x 23mm or 43mm diameter — only if stated or measurable from the note, else \"\"",
  "tags": ["exactly 13 lowercase search tags", "two or three words each, under 20 characters"],
  "size": "e.g. 60mm — only if stated or clearly visible, else \\"\\"",
  "weight": "e.g. 320 g — only if stated, else \\"\\"",
  "origin": "country or locality — only if stated, else \\"\\"",
  "notes_for_seller": "one short line on anything you were unsure about, else \\"\\""
}`;

  const callOnce = async photos => {
    const content = [{ type: "text", text: promptFor(photos) },
      ...photos.map(url => ({ type: "image_url", image_url: { url } }))];

    /* A read that hangs would otherwise sit here until the whole webhook dies,
       taking the Etsy draft with it. Cut it loose and let the loop try again. */
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), LISTING_AI_TIMEOUT_MS);
    let r;
    try {
      r = await aiFetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        signal: abort.signal,
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.OPENAI_KEY}` },
        body: JSON.stringify({
          model, max_tokens: 900, temperature: 0.3,
          response_format: { type: "json_object" },
          messages: [{ role: "user", content }],
        }),
      }, feature);
    } finally { clearTimeout(timer); }

    if (!r.ok) {
      const detail = (await r.text()).slice(0, 400);
      const err = new Error(`Listing AI ${r.status}: ${detail.slice(0, 160)}`);
      err.status = r.status;
      err.retryAfterMs = Math.round((Number(r.headers.get("retry-after")) || 0) * 1000);
      err.imageProblem = LISTING_AI_IMAGE_FAIL_RE.test(detail);
      err.outOfQuota = /insufficient_quota|exceeded your current quota|billing/i.test(detail);
      throw err;
    }
    const data = await r.json();
    const text = data.choices?.[0]?.message?.content || "";
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) throw new Error("Listing AI returned no JSON");
    return JSON.parse(match[0]);
  };

  /* Two stones posted one after the other are two four-photo vision calls
     seconds apart, which is exactly when this API answers 429 — and the listing
     that loses the call falls back to the caption as its title while its
     neighbour reads properly. So the call is given real attempts: backing off
     far enough to clear a rate limit, waiting as long as the API asks when it
     says, and retrying a dropped or timed-out connection too, not only a status
     code. If the complaint is about the photos themselves, one attempt is made
     on the seller's note alone — copy written blind still beats no copy. */
  let photos = imageUrls.slice(0, 4);
  let blind = false;
  for (let attempt = 0; ; attempt++) {
    try {
      return await callOnce(photos);
    } catch (e) {
      if (e?.imageProblem && photos.length && !blind) {
        console.error("Listing AI could not read the photos, retrying on the note alone:", e.message);
        photos = [];
        blind = true;
        continue;
      }
      /* A spent quota also answers 429, but no amount of waiting clears it —
         retrying it only delays telling the seller what is actually wrong. */
      const retryable = (!e?.status || e.status === 429 || e.status >= 500) && !e?.outOfQuota;
      if (!retryable || attempt >= LISTING_AI_ATTEMPTS - 1) throw e;
      const backoff = Math.min(Math.max(e?.retryAfterMs || 0, 2000 * 2 ** attempt), 20000);
      console.error(`Listing AI attempt ${attempt + 1} failed (${e.message}), retrying in ${backoff}ms`);
      await sleep(backoff + Math.floor(Math.random() * 400));
    }
  }
}



/* ── Draft assembly ──────────────────────────────────────────────────────── */
export function buildListingDraft({ parsed, ai, images = [], video = "", source = "telegram-photo", rate = LISTING_USD_INR }) {
  const id = uid();
  /* The AI's title has to be about what the seller named. One that shares no
     real word with the note (a stand retitled "Ruby Fuchsite Heart") is the AI
     describing a photo instead, so the note stands as the title. */
  const words = t => new Set(String(t || "").toLowerCase().match(/[a-z]{3,}/g) || []);
  const noteWords = [...words(parsed.text)].filter(w => !/^(the|and|for|with|from|this|that|piece|stone|crystal|mineral|natural)$/.test(w));
  const aiTitle = (ai?.title || "").trim();
  const offTopic = !!(aiTitle && noteWords.length >= 2 && !noteWords.some(w => words(aiTitle).has(w)));
  // Everything it wrote is about the wrong thing then, not just the title.
  if (offTopic) { for (const k of Object.keys(ai)) delete ai[k]; ai.notes_for_seller = `The AI took the photos for something else ("${aiTitle}"), so its copy was dropped — your line is the title; add the description and tags in Listing Manager.`; }

  const category = categoryByValue(ai?.category) || categoryByValue(inferCategoryValue(`${parsed.text} ${ai?.title || ""}`));
  /* The seller's line is shorthand for a mineral — "cavansite wagholi" — and a
     buyer searching Etsy is not typing that. The AI writes the title in the
     shop's own style and the line stays on the record as what was said; if the
     AI is unreachable the line is the name, which is better than nothing. */
  /* A size the title leads with must be the piece's size: with "260 x 170 x
     130 mm" in the note the AI once led with 170mm. */
  const title = ((ai?.title || "").trim() || fixHeard(parsed.text) || "Untitled listing")
    .replace(/^\d+(?:\.\d+)?\s*(?:mm|cm)\b/i, m => (parsed.size && parsed.dimensions ? parsed.size : m));

  const priceUsd = parsed.priceUsd ?? (parsed.priceInr ? Math.round((parsed.priceInr / rate) * 100) / 100 : null);
  const priceInr = parsed.priceInr ?? (parsed.priceUsd ? Math.round(parsed.priceUsd * rate) : null);
  const money = v => (v == null ? "" : String(v));

  /* The description is built the way the shop builds it — what you will receive,
     the piece itself, the spec block in its own order, then the shop's own
     paragraph about itself. Only the middle is written for this stone; the rest
     is the shop's, word for word. */
  const size = parsed.size || ai?.size || "";
  const weight = parsed.weight || ai?.weight || "";
  const dims = parsed.dimensions || (ai?.dimensions || "").trim();
  const body = (ai?.body || ai?.description || "").trim();
  const description = houseDescription({
    similar: parsed.qty > 1, body, title, photos: images.length > 0,
    specs: { material: ai?.material, finish: ai?.finish, origin: parsed.origin || ai?.origin, weight, dimensions: dims || size, pantone: ai?.pantone },
  });

  const listing = {
    id,
    listing_order_id: `NG-LST-${new Date().getFullYear()}-${id.slice(-6).toUpperCase()}`,
    title: title.slice(0, 140),
    description,
    material: (ai?.material || "").trim(),
    shape: category.shape,
    origin: parsed.origin || ai?.origin || "",
    size: parsed.size || ai?.size || "",
    weight: parsed.weight || ai?.weight || "",
    sku: parsed.sku || "",
    productType: category.productType,
    // More than one of the same piece is a stocked line, not a one-off — Shopify
    // and Etsy both publish quantity 1 for a "unique" listing.
    type: parsed.qty > 1 ? "repeatable" : "unique",
    qty: parsed.qty || 1,
    linked_stock_id: "",
    officeLocation: "",
    boxNumber: parsed.box || "",
    tags: cleanListingTags([...(parsed.tags || []), ...(ai?.tags || [])]),
    images: images.map(i => i.url).filter(Boolean),
    video,
    videoEdit: null,
    price_etsy: money(priceInr),
    // Etsy bills in INR here; the USD figure only picks the shipping profile,
    // so pass the real one rather than letting it be back-converted.
    price_etsy_usd: money(priceUsd),
    price_shopify_earth: money(priceUsd),
    price_shopify_aty: money(priceInr),
    price_ebay: money(priceUsd),
    // A section only when one is set for bot listings (TELEGRAM_ETSY_SECTION).
    etsy_section_name: process.env.TELEGRAM_ETSY_SECTION || "",
    etsy_shipping_profile_id: process.env.TELEGRAM_ETSY_SHIPPING_PROFILE_ID
      ? Number(process.env.TELEGRAM_ETSY_SHIPPING_PROFILE_ID) : null,
    platforms: { etsy: {}, shopify_earth: {}, shopify_aty: {}, ebay: {} },
    width: "", height: "", depth: "", dim_unit: "mm",
    variations: [],
    etsy_section_id: sectionIdForCategory(category.value),
    etsy_taxonomy_id: category.taxonomyId,
    etsy_return_policy_id: null,
    etsy_made_to_order: false,
    etsy_readiness_state_id: null,
    etsy_auto_renew: false,
    etsy_ads: false,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    source,
    telegram_caption: parsed.raw,
    pricePending: priceUsd == null && priceInr == null,
  };

  return { listing, category, priceUsd, priceInr, rate, converted: parsed.priceUsd == null || parsed.priceInr == null };
}
