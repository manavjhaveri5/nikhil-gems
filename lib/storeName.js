/* The name a piece wears on eartheditions.co: what it is, then its weight and
   size — "Alien Amethyst Cluster, 1.14 kg, 135 mm" (Sir, 24 Dec 2026: "Amethyst
   Specimen" says nothing). Worked out from the listing alone; nothing is added
   that the listing doesn't say. */
import { retailTitle } from "./retailTitle.js";

const decode = s => String(s || "").replace(/&quot;|&#34;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, "&").replace(/[“”]/g, '"').replace(/’/g, "'");
/* Notes are often dictated, and "Alien" comes out as "Allen". */
export const fixHeard = s => String(s || "").replace(/\bal+[ei]n(\s+amethyst)\b/gi, "Alien$1").replace(/\bcarribean\b/gi, "Caribbean").replace(/\bmodernite\b/gi, "Mordenite").replace(/\s+/g, " ").trim();

/* Trade names the shop uses. When the note names one and the title lost it,
   the name goes back. */
const TRADE_NAMES = [["Alien Amethyst", /\bamethyst\b/i]];

/* Pieces whose Etsy title can't give the right name: named by hand, by listing id. */
export const NAMED = {
  "akx4cejw9": "Calcite with Peach Stilbite on Chalcedony",           // the Etsy title says so after its dash
  "etsy-import-4349962919": "Red-Capped Alien Amethyst Cluster",      // Auralite-23 is Ontario material; this is from Telangana
};

const SMALL = "with|and|on|in|of", SMALL_RE = new RegExp(`^(${SMALL})$`, "i");
const FORM = "cluster|geode|slice|slab|sphere|heart|bowl|palmstone|tower|point|freeform|wand|specimen";
export function cleanName(raw) {
  // "1553g/8" Alien Amethyst": sizes joined by a slash, inches written as a quote mark.
  let t = fixHeard(decode(raw)).replace(/(\d)\s*"/g, "$1 inch ").replace(/^\s*[\d.]+\s*k?gs?m?s?\s*\/\s*/i, "")
    .replace(/^\s*[\d.]+\s*(?:g|gms?|kgs?)?\s*\/\s*(?=\d)/i, "").replace(/^\s*mm\s*\|\s*/i, "");
  let n = retailTitle(t).title.replace(/ #\d+$/, "");
  n = n.replace(/^\s*you pick!?\s*/i, "").replace(/\bAAA\b\s*/g, "")
    .replace(/\b(polished|hand[\s-]?sculpted|keepsake|petite|offering|ritual|natural)\b\s*/gi, "")
    .replace(/\b\d+(?:\.\d+)?(?:\s*[-–]\s*\d+(?:\.\d+)?)?[\s-]*(?:mm|cm|inch(?:es)?|kgs?|gms?|g)\b/gi, "")
    .replace(/\s*;.*?;\s*/g, " ")
    .replace(/\s+from\s+.*$/i, "").replace(/\s+with radiating.*$/i, "").replace(/\s+-\s+.*$/, "")
    .replace(/\b(?:mineral|crystal)\s+(specimen)\b/gi, "$1")
    .replace(new RegExp(`\\bcrystal\\s+(${FORM})\\b`, "gi"), "$1")
    .replace(new RegExp(`\\b(cluster|geode|slab|slice)\\s+(specimen|crystal|cluster)\\b`, "gi"), "$1")
    .replace(/^raw\s+(.*)$/i, "Raw $1").replace(/^(\w+)\s+raw$/i, "Raw $1")
    .replace(/\bmm\s*\|\s*/i, "").replace(/\s*\([^)]*specimen\)/i, "").replace(/\b(?:mineral|specimen)\s+(?=(?:with|on)\b)/i, "").replace(/\bdeep galactic\b/i, "")
    .replace(/\bstalactitic(?:\s+(?:specimen|formation))?$/i, "Stalactite").replace(/\(\s*[^)]*$/, "").replace(/\(\s*\)/g, "").replace(/\s{2,}/g, " ").replace(/^[\s,;:/&-]+|[\s,;:/&-]+$/g, "");
  return n.split(" ").map((w, i) => i && SMALL_RE.test(w) ? w.toLowerCase() : /^[A-Z]{5,}$/.test(w) ? w[0] + w.slice(1).toLowerCase() : w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

export function nameOf(l) {
  if (NAMED[l.id]) return NAMED[l.id];
  const typed = String(l.store_title || "").trim();
  let n = cleanName(typed || l.shopify_title || l.title);
  const note = fixHeard(l.shoot_note || l.telegram_caption || "");
  for (const [name, stone] of TRADE_NAMES)
    if (new RegExp(`\\b${name}\\b`, "i").test(note) && stone.test(n) && !new RegExp(name, "i").test(n)) n = n.replace(stone, name);
  /* "Specimen" says nothing. The Etsy title often says what it is further on
     ("Amethyst Specimen - Natural Purple Crystal Cluster"); else a name of two
     words or more stands without it. */
  if (/\bspecimen$/i.test(n)) {
    const bare = n.replace(/\s*\bspecimen$/i, "").trim(), rest = `${decode(l.title)} ${(l.tags || []).join(" ")} ${String(l.description || "").split("\n\n").slice(0, 3).join(" ")}`;
    const form = (rest.match(/\b(cluster|stalactite)\b/i) || [])[1];
    const words = bare.split(/\s+/).filter(w => !new RegExp(`^(${SMALL})$`, "i").test(w)).length;
    if (form && !new RegExp(`\\b(cluster|geode|matrix|stalactite|with|on)\\b`, "i").test(bare)) n = `${bare} ${form[0].toUpperCase()}${form.slice(1).toLowerCase()}`;
    else if (words >= 2) n = bare;
  }
  return n;
}

/* ── weight ─────────────────────────────────────────────────────────────── */
const grams = s => { const m = String(s || "").match(/(?<![\d.x×–-])(\d+(?:\.\d+)?)\s*(kgs?|kilograms?|gms?|grams?|g)\b(?!\s*[-–]\s*\d)/i); return m ? +m[1] * (/^k/i.test(m[2]) ? 1000 : 1) : 0; };
export const showGrams = g => !g ? "" : g >= 1000 ? `${Math.round(g / 10) / 100} kg` : `${g < 20 ? +g.toFixed(1) : Math.round(g)} g`;
const specLine = (d, re) => String(d || "").split("\n").filter(x => re.test(x)).join(" ");

/* ── size: the longest side, the way buyers ask for it ──────────────────── */
const UNIT = { mm: 1, cm: 10, cms: 10 };
export function sizeIn(text) {
  const s = decode(text).replace(/(\d)\s*(?:"|'')/g, "$1 inch");
  let m = s.match(/(\d+(?:\.\d+)?)\s*(mm|cms?|inch(?:es)?)?\s*[x×*]\s*(\d+(?:\.\d+)?)\s*(mm|cms?|inch(?:es)?)?(?:\s*[x×*]\s*(\d+(?:\.\d+)?)\s*\(?(mm|cms?|inch(?:es)?)?)?/i);
  if (m) {
    const u = (m[6] || m[4] || m[2] || "mm").toLowerCase(), max = Math.max(+m[1], +m[3], +m[5] || 0);
    // "7 x 5 x 4" with no unit: inches or centimetres, nobody wrote which.
    if (!m[6] && !m[4] && !m[2] && max < 25) return null;
    if (UNIT[u]) return { mm: max * UNIT[u] };
    return { inch: `${max}` };
  }
  m = s.match(/(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)\s*(cm|mm)\b/i);   // "15-6-6cm" is three sides, not a range
  if (m) return { mm: Math.max(+m[1], +m[2], +m[3]) * UNIT[m[4].toLowerCase()] };
  m = s.match(/(\d+(?:\.\d+)?)\s*(?:mm)?\s*[-–]\s*(\d+(?:\.\d+)?)\s*[- ]?(mm|cms?|inch(?:es)?)\b/i);
  if (m) { const u = m[3].toLowerCase(); return UNIT[u] ? { range: [+m[1] * UNIT[u], +m[2] * UNIT[u]] } : { inchRange: [m[1], m[2]] }; }
  m = s.match(/(\d+(?:\.\d+)?)\s*[- ]?(mm|cms?|inch(?:es)?)\b/i);
  if (m) { const u = m[2].toLowerCase(); return UNIT[u] ? { mm: +m[1] * UNIT[u] } : { inch: m[1] }; }
  return null;
}
export const showSize = z => !z ? "" : z.mm ? `${Math.round(z.mm)} mm` : z.range ? `${z.range[0]}–${z.range[1]} mm` : z.inch ? `${z.inch} inch` : `${z.inchRange[0]}–${z.inchRange[1]} inch`;

export function measuresOf(l) {
  const unique = l.type !== "repeatable";
  const title = decode(l.store_title || l.title), spec = specLine(l.description, /^\W*(weight|dimension|size|measure)/i);
  const note = l.shoot_note || l.telegram_caption || "";
  const sides = [l.width, l.height, l.depth].map(Number).filter(x => x > 0);
  const byField = sides.length >= 2 ? { mm: Math.max(...sides) * (UNIT[String(l.dim_unit || "mm").toLowerCase()] || 1) } : null;
  // Two or more sides written down beat one: the one is sometimes the thickness.
  const manySides = t => /\d\s*(?:mm|cm|inch|")?\s*[x×*]\s*\d|\d-\d+(?:\.\d+)?-\d/i.test(decode(t)) ? sizeIn(t) : null;
  // A stocked line is "one like this": only a size or range its own title gives.
  let size = unique ? byField || manySides(note) || manySides(spec) || sizeIn(spec) || sizeIn(l.size) || sizeIn(title) : sizeIn(l.size) || sizeIn(title);
  const ws = unique ? [grams(l.weight), grams(spec), grams(title), grams(note)].filter(Boolean) : [];
  /* Two weights or sizes for the same piece: neither goes on until someone has
     weighed or measured it. */
  const issues = [], differ = (a, tol) => a.length > 1 && Math.max(...a) > Math.min(...a) * (1 + tol);
  let g = ws[0] || 0;
  if (differ(ws, .06)) { issues.push(`weight written as ${[...new Set(ws)].map(showGrams).join(" and ")}`); g = 0; }
  const round = /\bsphere\b/i.test(`${l.shape} ${title}`) && !/spheres/i.test(title);
  const dia = [sizeIn(note), sizeIn(spec), sizeIn(title)].filter(z => z?.mm).map(z => z.mm);
  if (unique && round && differ(dia, .08)) { issues.push(`size written as ${[...new Set(dia)].join(" and ")} mm`); size = null; }
  // A ball's weight follows from its width: heavier than corundum can't be right.
  if (unique && round && g && size?.mm && g / (Math.PI / 6 * (size.mm / 10) ** 3) > 4.6) { issues.push(`${showGrams(g)} is too heavy for a ${size.mm} mm ball`); g = 0; size = null; }
  // A piece can't outweigh a solid block of its own longest side.
  if (g && size?.mm && g / (size.mm / 10) ** 3 > 4.6) { issues.push(`${showGrams(g)} doesn't fit in ${size.mm} mm`); size = null; }
  return { weight: showGrams(g), size: showSize(size), g, mm: size?.mm || 0, clash: issues.join("; ") };
}

export function storeName(l) {
  const name = nameOf(l), m = measuresOf(l);
  return { name, ...m, title: [name, m.weight, m.size].filter(Boolean).join(", ") };
}
