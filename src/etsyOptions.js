/* A listing's options as Etsy holds them, read into the ERP's own variations,
   so a piece listed by hand on Atyahara can go up on the EarthEditions shop
   with the same choices, prices and stock.

   The ERP carries up to two options, a price on one of them, and either a
   count per choice (one option) or one count shared by all. A listing that
   needs more than that throws, saying why, rather than going up wrong. */
const decode = t => String(t ?? "").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").trim();
// Etsy keeps an inch mark as "&quot;", which buyers then see.
const clean = t => decode(t).replace(/(\d)\s*"/g, "$1in").replace(/"/g, "");
const labelOf = pv => [clean((pv.values || []).join(" ")), clean(pv.scale_name)].filter(Boolean).join(" ").slice(0, 45);
const money = o => o?.price?.amount != null ? +o.price.amount / (+o.price.divisor || 100) : +o?.price || 0;

export function optionsFromEtsy(inv, had = [], id = () => Math.random().toString(36).slice(2, 10)) {
  const rows = (inv?.products || []).filter(p => !p.is_deleted).map(p => {
    const o = (p.offerings || []).find(x => !x.is_deleted) || {};
    const qty = o.is_enabled === false ? 0 : Math.max(0, +o.quantity || 0);
    return { labels: (p.property_values || []).map(labelOf), names: (p.property_values || []).map(v => clean(v.property_name)), price: money(o), qty };
  });
  const names = rows[0]?.names || [];
  if (!rows.length || !names.length) throw new Error("Etsy didn't give its options");
  if (names.length > 2) throw new Error("it has more than two kinds of option");
  const selling = rows.filter(r => r.qty > 0);
  if (!selling.length) throw new Error("every option is out of stock");
  const lists = names.map((_, k) => [...new Set(rows.map(r => r.labels[k]))]);
  if (new Set(rows.map(r => r.labels.join("\n"))).size !== rows.length) throw new Error("two of its options have the same name");

  /* Etsy counts the stock once for the whole listing, or per choice. */
  const each = (inv.quantity_on_property || []).length > 0;
  if (names.length === 2) {
    if (rows.length !== lists[0].length * lists[1].length || selling.length !== rows.length) throw new Error("some combinations of its options aren't for sale");
    if (new Set(rows.map(r => r.qty)).size > 1) throw new Error("its combinations each have their own count");
  }
  // Which option the price goes by: every row of a choice has to cost the same.
  const priceBy = new Set(selling.map(r => r.price)).size === 1 ? -1
    : names.findIndex((_, k) => lists[k].every(l => new Set(rows.filter(r => r.labels[k] === l).map(r => r.price)).size === 1));
  if (priceBy < 0 && new Set(selling.map(r => r.price)).size > 1) throw new Error("its price depends on both options together");

  const own = names.length === 1 && each;
  const old = (k, label) => (had?.[k]?.options || []).find(o => clean(o.label).toLowerCase() === label.toLowerCase()) || {};
  const variations = names.map((name, k) => ({
    ...(had?.[k] || {}), id: had?.[k]?.id || id(), name, perVariantPricing: k === priceBy, shared_stock: !own,
    options: lists[k].map(label => {
      const r = rows.find(x => x.labels[k] === label), was = old(k, label);
      return { price_shopify: "", ...was, id: was.id || id(), label, price_etsy: k === priceBy ? String(r.price) : "", qty: own ? String(r.qty) : "" };
    }),
  }));
  return { variations, price: Math.min(...selling.map(r => r.price)), qty: own ? selling.reduce((n, r) => n + r.qty, 0) : selling[0].qty };
}
