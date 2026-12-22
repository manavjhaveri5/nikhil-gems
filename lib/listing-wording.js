/* What's wrong with the words on a listing: tags for another product, tags cut
   short or misspelt, tags nobody shopping for a crystal types, and titles that
   are broken or disagree with themselves. Pure rules, no network, so Raj's audit
   (raj-audit.js) can run them on the whole catalogue every morning. Written from
   the 22 Dec 2026 check of both Etsy shops and eBay. */

export const plain = s => String(s || "").replace(/&quot;|&#34;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, "&").replace(/’/g, "'");
const words = s => plain(s).toLowerCase().match(/[a-z]+/g) || [];

/* ── A tag for a different product ───────────────────────────────────────── */
// Product word in a tag → what the title must say for that tag to be right.
const PRODUCT = {
  sphere: /sphere|orb\b|\bball/i, bowl: /bowl|dish|vessel/i, ganesha: /ganesh/i, heart: /heart/i,
  tower: /tower|point|obelisk|wand|spire|pencil/i, bracelet: /bracelet/i, lingam: /lingam|shiv/i,
  palmstone: /palm|flat ?stone|massag|worry|pebble/i, cabochon: /cab|flat ?stone/i, skull: /skull/i, egg: /egg|lingam|shiv/i,
};
// Phrases where the product word means something else ("heart chakra", "fried egg fluorite").
const NOT_PRODUCT = /heart chakra|chakra heart|fried egg|fluorite egg|egg fluorite|bowl filler|sphere bowl/;
const SEVERAL = /\b(bulk|mix|mixed|assorted|lot|shapes|wholesale|sets?|1 ?kg|collection)\b/i;
export function wrongProductTags(title, tags = []) {
  if (SEVERAL.test(title)) return [];
  return tags.filter(tag => {
    const t = plain(tag).toLowerCase();
    return !NOT_PRODUCT.test(t) && Object.entries(PRODUCT).some(([k, ok]) => new RegExp(`\\b${k}s?\\b`).test(t) && !ok.test(title));
  });
}

/* ── Cut short or misspelt ───────────────────────────────────────────────── */
const MISSPELT = { fuschite: "fuchsite", fuschsite: "fuchsite", stillbite: "stilbite", mooakite: "mookaite", chysocolla: "chrysocolla", botroidal: "botryoidal",
  rhodocrosite: "rhodochrosite", stictite: "stichtite", modernite: "mordenite", disintergator: "disintegrator", accupressure: "acupressure",
  spirtual: "spiritual", crysta: "crystal", garne: "garnet", housewarm: "housewarming" };
const misspelt = text => words(text).filter(w => Object.hasOwn(MISSPELT, w));

/* The words the shop itself uses in titles and in tags with room to spare. A
   tag at Etsy's 20-letter limit that ends in the start of one of these, and
   isn't one itself, was cut off ("single terminated wa"). */
export function knownWords(listings = []) {
  const known = new Set();
  for (const l of listings) {
    words(l.title).forEach(w => known.add(w));
    for (const t of l.tagList || []) if (plain(t).length < 18) words(t).forEach(w => known.add(w));
  }
  return known;
}
const WHOLE = new Set(["tip", "arrow", "bar", "gem", "orb"]);
const cutWord = (w, known) => {
  if (!w || known.has(w) || WHOLE.has(w)) return false;
  for (const k of known) if (k.length > w.length && k.startsWith(w) && !["s", "es", "d", "ed", "y", "ing", "al", "r", "er", "ic"].includes(k.slice(w.length))) return true;
  return false;
};
export function brokenTags(tags = [], known = new Set()) {
  return tags.filter(tag => {
    const t = plain(tag);
    return misspelt(t).length > 0 || /\baccessory hold$/i.test(t) || (t.length >= 18 && cutWord(words(t).pop(), known));
  });
}

/* ── Tags that bring nobody who wants the piece ──────────────────────────── */
const WASTED = /harry ?potter|^(cancer|gifts for cancer|manufacturing|magic|display|craft|accessories|point|star|strength)$|^earth editions?$|\bcheap\b|\byoni\b/i;
export const wastedTags = (tags = []) => tags.filter(t => WASTED.test(plain(t).trim()));

/* ── Titles ──────────────────────────────────────────────────────────────── */
export const TITLE_STATUS = /\b(sold|on reserve|reserved)\s*$/i;
export function titleErrors(raw) {
  const t = plain(raw), out = [];
  const status = t.match(TITLE_STATUS);
  if (status) out.push(`says "${status[0].trim()}" while live: check it is still for sale`);
  if ((t.match(/\(/g) || []).length !== (t.match(/\)/g) || []).length) out.push("a bracket never closes, so the end is cut off");
  if (/[-–—|:,&•]\s*$/.test(t)) out.push("ends in a stray mark");
  if (/\b(mm|cm|kg|g|gms?|inch)\s+\1\b/i.test(t)) out.push("a unit is written twice");
  if (/[—–|]\s*[—–|]/.test(t)) out.push("two dashes or bars in a row");
  if (/^\d+\s+(amethyst|quartz|calcite|ruby|geode)/i.test(t)) out.push("starts with a number that has no unit");
  const bad = [...new Set(misspelt(t))];
  if (bad.length) out.push(`misspelt: ${bad.map(w => `${w} (${MISSPELT[w]})`).join(", ")}`);
  return out;
}

/* A sphere's weight follows from its size, so a title that gives both can be
   checked: crystal runs from about 2.1 g/cc (opal, obsidian) to 4.3 (ruby). */
const HEAVY = /pyrite|hematite|galena|barite|malachite|garnet|magnetite/i;
export function sizeMismatch(raw) {
  const t = plain(raw);
  if (/\d\s*[-–]\s*\d+(\.\d+)?\s*(mm|gm?s?|kg)/i.test(t)) return "";
  const mm = +(t.match(/(\d+(?:\.\d+)?)\s*mm\b/i) || [])[1], w = t.match(/(\d+(?:\.\d+)?)\s*(kgs?|gms?|grams?|g)\b/i);
  if (!mm || !w) return "";
  const g = +w[1] * (/^k/i.test(w[2]) ? 1000 : 1);
  if (/sphere|\borb\b/i.test(t) && !/bowl|stand/i.test(t)) {
    const cc = Math.PI / 6 * (mm / 10) ** 3, d = g / cc;
    if (d < 1.95 || d > (HEAVY.test(t) ? 5.6 : 4.7)) return `a ${mm}mm sphere would weigh about ${Math.round(cc * 2.6)}–${Math.round(cc * 4)}g, the title says ${Math.round(g)}g`;
  }
  if (/palm ?stone/i.test(t) && mm < 25 && g > 60) return `${mm}mm can only be the thickness of a ${Math.round(g)}g palmstone`;
  return "";
}

/* A line of colour copied from another stone's title ("6 inch Rose Quartz Bowl -
   Earthy Crimson & Clay Waves", from the Mookaite bowl). The piece it came from
   can't be told apart by rule, so both are named. stonesOf(title) → Set. */
const COLOUR = /\b(crimson|clay|red|pink|blue|green|purple|violet|golden|gold|orange|peach|cream|brown|black|white|teal|turquoise|lilac|amber|grey|silver|rust)\b/i;
export function copiedColourLines(listings = [], stonesOf) {
  const by = new Map();
  for (const l of listings) {
    const parts = plain(l.title).split(/\s+[-–—|]\s+|(?<=\w)-\s/).slice(1).filter(p => COLOUR.test(p) && words(p).length >= 4 && !stonesOf(p).size);
    for (const p of parts) { const k = words(p).join(" "); if (!by.has(k)) by.set(k, []); by.get(k).push(l); }
  }
  const out = new Map();
  for (const ls of by.values()) for (const l of ls) {
    const mine = stonesOf(l.title); if (!mine.size) continue;
    const other = ls.find(o => { const s = stonesOf(o.title); return s.size && ![...s].some(x => mine.has(x)); });
    if (other) out.set(l.id, plain(other.title).slice(0, 60));
  }
  return out;
}

/* ── eBay titles (80 letters) ────────────────────────────────────────────── */
export function ebayTitleErrors(raw, known = new Set(), sameTitle = 0) {
  const t = plain(raw).trim(), out = titleErrors(t);
  const last = words(t).pop() || "";
  if (t.length >= 77 && cutWord(last, known)) out.push(`last word is cut off ("${last}")`);
  if (t.length < 50) out.push(`only ${t.length} of 80 letters used`);
  if (/cluster/i.test(t) && /natural polished|polished natural/i.test(t)) out.push("a raw cluster is called polished");
  if (sameTitle > 1) out.push(`${sameTitle} live listings share this title`);
  return out;
}
