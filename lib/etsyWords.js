/* Names Etsy must never see. "Bumblebee" can't be used on our Etsy listings
   (Sir, 18 Dec 2026): the stone goes out as Indonesian Orbicular Jasper, or
   Yellow Jasper where the word stood alone or the text must stay short (a tag
   is 20 characters at most). Applied to everything sent to Etsy — title,
   description, tags, materials — on both shops, whatever the ERP's own copy
   says; eBay, the store and the stock card keep the name. */
const BEE = /bumble[\s-]*bee/i;

export function etsySafe(text) {
  if (!BEE.test(String(text ?? ""))) return text;
  return String(text)
    .replace(/bumble[\s-]*bee[\s-]+jaspers?/gi, "Indonesian Orbicular Jasper")
    .replace(/bumble[\s-]*bees?/gi, "Yellow Jasper")
    .replace(/\b(jasper)(\s+jasper)+\b/gi, "$1");
}

// A tag: the short name, and no two the same once swapped.
export function etsySafeTags(tags) {
  const out = [], seen = new Set();
  for (const t of Array.isArray(tags) ? tags : []) {
    let tag = String(t ?? "");
    if (BEE.test(tag)) {
      tag = tag.replace(/bumble[\s-]*bee([\s-]+jaspers?)?/gi, "yellow jasper").replace(/\b(jasper)(\s+jasper)+\b/gi, "$1").replace(/\s+/g, " ").trim();
      if (tag.length > 20) tag = tag.replace(/yellow jasper/i, "jasper").trim();
      if (tag.length > 20) tag = "yellow jasper";
    }
    const k = tag.toLowerCase();
    if (!tag || seen.has(k)) continue;
    seen.add(k); out.push(tag);
  }
  return out;
}
