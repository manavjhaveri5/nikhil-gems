// Purchase bill rules shared by every way of entering a bill: the Purchases
// form, bulk upload, the no-GST bill maker, "+ Add bill" while classifying a
// payment, and the Telegram bot. Pure functions, no database access, so the
// browser and the server functions can both use them.
//
// The rule: one supplier's bill number is entered once per financial year.

const txt = v => String(v == null ? "" : v).trim();

export const billSupplier = b => txt(b?.supplier || b?.vendorName || b?.vendor);
export const billDateOf = b => txt(b?.billDate || b?.date).slice(0, 10);
export const isBillRecord = p => !!p && p.type !== "po";

/* Indian financial year of a YYYY-MM-DD date: "2026-27" for 1 Apr 2026 to 31 Mar 2027. */
export const billFy = date => {
  const m = /^(\d{4})-(\d{2})/.exec(txt(date));
  if (!m) return "";
  const y = +m[1] - (+m[2] < 4 ? 1 : 0);
  return `${y}-${String((y + 1) % 100).padStart(2, "0")}`;
};

/* "No. 063", "inv-63" and "63" are the same number. A blank, or a stand-in such
   as "Bill", is no number at all. */
export const normBillNo = n => {
  let s = txt(n).toLowerCase().replace(/[^a-z0-9]/g, "");
  s = s.replace(/^(invoiceno|invoice|billno|bill|invno|inv|no)(?=\d)/, "");
  s = s.replace(/^0+(?=\d)/, "");
  return ["", "bill", "na", "nil", "none", "0"].includes(s) ? "" : s;
};

const supplierTokens = name => txt(name).toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean);
export const normSupplier = name => supplierTokens(name).join(" ");

const sameSupplier = (a, b) => {
  if (a.vendorId && b.vendorId && a.vendorId === b.vendorId) return true;
  const x = normSupplier(billSupplier(a));
  return !!x && x === normSupplier(billSupplier(b));
};
/* "Naseeba" and "Naseeba Gems Stone": one name is the start of the other. Only
   ever a warning, never a refusal. */
const looseSupplier = (a, b) => {
  const x = supplierTokens(billSupplier(a)), y = supplierTokens(billSupplier(b));
  if (!x.length || !y.length) return false;
  const [s, l] = x.length <= y.length ? [x, y] : [y, x];
  if (s[0].length < 4) return false;
  return s.every((t, i) => l[i] === t);
};
const gstinOf = b => txt(b?.supplierGstin || b?.gstin).toUpperCase();
const sameGstin = (a, b) => gstinOf(a).length === 15 && gstinOf(a) === gstinOf(b);
const totalOf = b => +b?.totalAmount || 0;
const nearAmount = (a, b) => {
  const x = totalOf(a), y = totalOf(b);
  return x > 0 && y > 0 && Math.abs(x - y) <= Math.max(1, 0.01 * Math.max(x, y));
};

/* Looks for a bill already in `list` that this one would repeat.
     exact:   same supplier, same bill number, same financial year. Refuse it.
     similar: probably the same bill (supplier spelled differently, or the same
              supplier, date and amount under another number). Ask first.
   A bill that is already saved and whose supplier, number and year have not
   changed is left alone, so the copies that exist today can still be opened
   and edited. */
export function findBillClash(bill, list, { todayIso = "" } = {}) {
  const none = { exact: null, similar: null };
  if (!bill) return none;
  const rows = (Array.isArray(list) ? list : []).filter(isBillRecord);
  const date = billDateOf(bill) || todayIso;
  const fy = billFy(date);
  const no = normBillNo(bill.billNumber);
  const saved = rows.find(p => p.id === bill.id);
  if (saved && normBillNo(saved.billNumber) === no && normSupplier(billSupplier(saved)) === normSupplier(billSupplier(bill)) && billFy(billDateOf(saved)) === fy) return none;
  const others = rows.filter(p => p.id !== bill.id);
  const sameYear = p => !!fy && billFy(billDateOf(p)) === fy;
  if (no) {
    const exact = others.find(p => sameYear(p) && normBillNo(p.billNumber) === no && sameSupplier(p, bill));
    if (exact) return { exact, similar: null };
    const spelled = others.find(p => sameYear(p) && normBillNo(p.billNumber) === no && (looseSupplier(p, bill) || sameGstin(p, bill)));
    if (spelled) return { exact: null, similar: spelled };
  }
  const twin = others.find(p => billDateOf(p) === date && nearAmount(p, bill) && (sameSupplier(p, bill) || looseSupplier(p, bill)));
  return { exact: null, similar: twin || null };
}

const fmtDate = d => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(txt(d));
  return m ? `${+m[3]} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][+m[2] - 1]} ${m[1]}` : "no date";
};
const fmtAmount = b => `${txt(b?.currency) && b.currency !== "INR" ? b.currency + " " : "₹"}${Math.round(totalOf(b)).toLocaleString("en-IN")}`;

/* One line naming a bill, for the messages above. */
export const billLabel = b => `${billSupplier(b) || "Supplier"} · bill ${txt(b?.billNumber) || "(no number)"} · ${fmtDate(billDateOf(b))} · ${fmtAmount(b)}`;

/* The next no-GST bill number. The stored counter is not trusted: it was once
   saved as text, so adding 1 to it wrote "1", "11", "111" and so on. A counter
   that is not a sensible whole number is rebuilt from how many no-GST bills
   there are, and a number that is already on a bill is never given out again. */
export function nextMiscNumber(list, storedCounter) {
  const rows = (Array.isArray(list) ? list : []).filter(isBillRecord);
  const used = new Set(rows.map(p => txt(p.billNumber).toUpperCase()));
  const made = rows.filter(p => p.source === "misc-bill-maker" || /^MISC-/i.test(txt(p.billNumber))).length;
  const stored = typeof storedCounter === "number" || /^\d{1,5}$/.test(txt(storedCounter)) ? Number(storedCounter) : NaN;
  let n = Number.isSafeInteger(stored) && stored >= 0 && stored <= 99999 ? Math.max(stored, 0) : made;
  let billNumber;
  do { n += 1; billNumber = `MISC-${String(n).padStart(4, "0")}`; } while (used.has(billNumber));
  return { counter: n, billNumber };
}

// ── Vendor links ────────────────────────────────────────────────────────────
// A bill belongs to a vendor by its vendorId. A bill with no vendorId, or one
// that points at a vendor no longer in the list, falls back to the supplier's
// name, which is how every bill was linked before the IDs were added.
const lcName = s => txt(s).toLowerCase();
export const vendorForName = (name, vendors) => {
  const n = lcName(name);
  return n ? (vendors || []).find(v => lcName(v?.name) === n) || null : null;
};
export const billsOfVendor = (bills, vendor, vendors) => {
  if (!vendor) return [];
  const known = new Set((vendors || []).map(v => v?.id).filter(Boolean));
  const n = lcName(vendor.name);
  return (bills || []).filter(b => {
    if (!b) return false;
    if (b.vendorId && known.has(b.vendorId)) return b.vendorId === vendor.id;
    return !!n && lcName(billSupplier(b)) === n;
  });
};
// What a merge keeps: the target's own details, blanks filled from the vendor
// being merged in, files and advance balances of both.
export const mergeVendorRecords = (target, source) => {
  const out = { ...target };
  ["companyName", "gstin", "pan", "location", "country", "contact", "email", "panDocUrl", "panDocName"].forEach(k => { if (!txt(out[k]) && txt(source[k])) out[k] = source[k]; });
  if (!(out.panPhotos || []).length && (source.panPhotos || []).length) out.panPhotos = source.panPhotos;
  const files = [...(target.files || []), ...(source.files || [])];
  if (files.length) out.files = files;
  const credit = (+target.creditBalance || 0) + (+source.creditBalance || 0);
  if (credit) out.creditBalance = credit;
  const notes = [target.notes, source.notes].map(txt).filter(Boolean);
  if (notes.length > 1 && notes[0] !== notes[1]) out.notes = notes.join("\n");
  return out;
};
