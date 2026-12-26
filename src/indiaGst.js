/* GST on Atyahara's sales inside India (Sir, 26 Dec 2026): 0.25%, as IGST when the
   buyer's state is not Maharashtra, as CGST + SGST when it is. The price a buyer
   pays already includes it, so the tax is taken out of the price, never added on.

   Orders carry the country as "IN" (websites, Shopify, Etsy); records typed by hand
   say "India". Both are India: read as only "India", home sales printed as exports. */
export const INDIA_GST = 0.25;
export const isIndia = c => /^(in|ind|india|bharat)$/i.test(String(c || "").trim());
export const isMaharashtra = s => /^(mh|mahara\w*)$/i.test(String(s || "").trim());

const r2 = n => Math.round((+n + Number.EPSILON) * 100) / 100;

/* Lines whose amounts are what the buyer paid → the same lines before tax, at `rate`.
   The total stays exactly what was paid; the last line takes any odd paisa. */
export function gstInsidePrice(items, rate = INDIA_GST) {
  const paid = r2((items || []).reduce((s, i) => s + (+i.amt || 0), 0));
  const taxable = r2(paid / (1 + rate / 100));
  let left = taxable;
  const lines = (items || []).map((it, i, all) => {
    const amt = i === all.length - 1 ? r2(left) : r2((+it.amt || 0) / (1 + rate / 100));
    left = r2(left - amt);
    const qty = +it.qty || 1;
    return { ...it, amt, rate: String(Math.round(amt / qty * 10000) / 10000), igst: rate, gst: String(rate) };
  });
  return { items: lines, total: paid, taxable, tax: r2(paid - taxable) };
}
