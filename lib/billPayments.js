// Nikhil Gems: what is paid on a purchase bill.
//
// Paid on a bill = the ledger lines linked to it + "paid outside the ledger".
//
// The ledger lines are bank and cash payments classified as a vendor bill payment
// and split over bills in `classifiedRef.billPayments`. "Paid outside the ledger"
// (`bill.paidOutsideLedger`) is one frozen figure per bill for money that has no
// ledger line: bills paid before the ledger began (February 2026), write-offs,
// set-offs, and a payment marked by hand.
//
// `bill.paidAmount` and `bill.status` are still stored, because every screen reads
// them, but they are never typed or adjusted any more: settleBills() works them out
// again from the two parts whenever a linked ledger line changes. That is the only
// way they are written for Nikhil Gems.
//
// Pure functions: shared by the browser (src/billPay.js) and the Telegram bot.

const r2 = n => Math.round((+n || 0) * 100) / 100;
const txt = v => (v == null ? "" : String(v)).trim();

export const isBillPaymentLine = t => !!t && t.classifiedAs === "vendor_bill" && !t.classifiedRef?.interCo;

// How one ledger line is split over bills: { billId: amount }. Lines classified
// before the split was stored carry only bill ids; those are shared out in order,
// each bill taking up to its total (the rule the classify screen has always used).
export function billAllocations(txn, billById) {
  if (!isBillPaymentLine(txn)) return {};
  const ref = txn.classifiedRef || {};
  if (ref.billPayments && typeof ref.billPayments === "object") return ref.billPayments;
  const ids = ref.billIds || (ref.billId ? [ref.billId] : []);
  let rem = +txn.amount || 0;
  const out = {};
  for (const id of ids) {
    if (rem <= 0.005) break;
    const bill = billById.get(id);
    const cap = Math.max(0, +bill?.totalAmount || rem);
    const applied = Math.min(cap || rem, rem);
    if (applied > 0) out[id] = applied;
    rem -= applied;
  }
  return out;
}

const indexBills = bills => new Map((bills || []).filter(Boolean).map(b => [b.id, b]));

// billId → total of the ledger lines linked to it.
export function ledgerPaidMap(txns, bills) {
  const byId = indexBills(bills);
  const paid = new Map();
  for (const t of txns || []) {
    if (!isBillPaymentLine(t)) continue;
    for (const [id, amt] of Object.entries(billAllocations(t, byId))) paid.set(id, r2((paid.get(id) || 0) + (+amt || 0)));
  }
  return paid;
}

// The ledger lines behind one bill, oldest first, for the bill's "Payments" list.
export function billPaymentLines(bill, txns, bills) {
  if (!bill) return [];
  const byId = indexBills(bills);
  const out = [];
  for (const t of txns || []) {
    if (!isBillPaymentLine(t)) continue;
    const amt = +billAllocations(t, byId)[bill.id] || 0;
    if (amt > 0.005) out.push({ txnId: t.id, date: txt(t.date).slice(0, 10), amount: r2(amt), lineAmount: r2(t.amount), accountFrom: t.accountFrom || "", payee: txt(t.payee), notes: txt(t.notes), typed: t.source === "bill-payment" });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

// A bill that has not been given its frozen figure yet (made after the one-time
// change, or by an older screen) gets it from what it shows today.
export const outsideLedgerOf = (bill, ledgerPaidBefore) =>
  bill.paidOutsideLedger != null && bill.paidOutsideLedger !== "" ? Math.max(0, r2(bill.paidOutsideLedger)) : Math.max(0, r2((+bill.paidAmount || 0) - (+ledgerPaidBefore || 0)));

const day = d => txt(d).slice(0, 10);
const latest = dates => dates.filter(Boolean).reduce((m, d) => (!m || day(d) > day(m) ? d : m), "");

// One bill with paid, status and payment date worked out from its two parts.
// A bill counts as paid within one rupee of its total (paise are rounded on transfers).
//   ledgerDate   date of the latest ledger line linked to the bill, when the caller knows it
//   outsideDate  date of the part paid outside the ledger, when the caller knows it
// The payment date shown on the bill is the latest of the two, so removing a payment
// takes the date back to the payment before it.
export function settleBill(bill, ledgerPaid, { outside, payDate, ledgerDate, outsideDate } = {}) {
  const out = Math.max(0, r2(outside != null ? outside : outsideLedgerOf(bill, ledgerPaid)));
  const led = +ledgerPaid || 0;
  const paid = r2(led + out);
  const total = +bill.totalAmount || 0;
  let status = bill.status;
  if (total > 0 && paid >= total - 1) status = "paid";
  else if (paid > 0.005) status = "partial";
  else if (total > 0 && (bill.status === "paid" || bill.status === "partial")) status = "confirmed";
  const paidOutsideDate = out > 0.005 ? (outsideDate || bill.paidOutsideDate || undefined) : undefined;
  let paymentDate;
  if (paid > 0.005) {
    // Without the ledger lines' own date, the date already on the bill stands in for them.
    const ledgerPart = led > 0.005 ? (ledgerDate || payDate || bill.paymentDate) : undefined;
    paymentDate = latest([ledgerPart, paidOutsideDate, led > 0.005 ? payDate : undefined]) || payDate || bill.paymentDate || undefined;
  }
  if (bill.paidOutsideLedger === out && (+bill.paidAmount || 0) === paid && bill.status === status && bill.paymentDate === paymentDate && bill.paidOutsideDate === paidOutsideDate) return bill;
  const next = { ...bill, paidOutsideLedger: out, paidAmount: paid, status, paymentDate };
  if (paidOutsideDate) next.paidOutsideDate = paidOutsideDate; else delete next.paidOutsideDate;
  return next;
}

// billId → date of the latest ledger line linked to it.
export function ledgerDateMap(txns, bills) {
  const byId = indexBills(bills);
  const last = new Map();
  for (const t of txns || []) {
    if (!isBillPaymentLine(t) || !t.date) continue;
    for (const [id, amt] of Object.entries(billAllocations(t, byId))) if ((+amt || 0) > 0.005 && (!last.get(id) || day(t.date) > day(last.get(id)))) last.set(id, day(t.date));
  }
  return last;
}

// Work the named bills out again after the ledger changed.
//   prevTxns   the ledger before the change: a bill without a frozen figure takes it
//              from what it showed then
//   outsideAdd { billId: amount } more paid outside the ledger (an advance applied)
// Bills not named, purchase orders and other records come back untouched.
export function settleBills(list, nextTxns, ids, { prevTxns, outsideAdd = {}, payDate } = {}) {
  const want = ids instanceof Set ? ids : new Set(ids || []);
  if (!want.size) return list;
  const after = ledgerPaidMap(nextTxns, list);
  const before = prevTxns ? ledgerPaidMap(prevTxns, list) : after;
  const dates = ledgerDateMap(nextTxns, list);
  return (list || []).map(b => {
    if (!b || !want.has(b.id) || b.type === "po") return b;
    const was = before.get(b.id) || 0, add = +outsideAdd[b.id] || 0;
    const outside = outsideLedgerOf(b, was) + add;
    // A bill with no ledger line so far: the date it shows belongs to the part paid outside
    // the ledger. An advance applied now is dated with this payment.
    const outsideDate = add > 0.005 ? latest([b.paidOutsideDate, payDate]) : (b.paidOutsideDate || (was <= 0.005 && outside > 0.005 ? b.paymentDate : undefined));
    return settleBill(b, after.get(b.id) || 0, { outside, ledgerDate: dates.get(b.id), outsideDate });
  });
}

// "This bill is paid ₹X in all" (mark paid, mark unpaid, write-off, an edit of the
// paid box): the part above the linked ledger lines becomes paid outside the ledger.
// It cannot go below what the ledger lines already pay.
export function withPaidTotal(bill, wantPaid, ledgerPaid, extra = {}) {
  const outside = Math.max(0, r2((+wantPaid || 0) - (+ledgerPaid || 0)));
  const had = outsideLedgerOf(bill, ledgerPaid);
  // The outside part keeps its date unless it grew and a date came with the change.
  const outsideDate = outside > had + 0.005 && extra.paymentDate ? latest([bill.paidOutsideDate, extra.paymentDate]) : (bill.paidOutsideDate || ((+ledgerPaid || 0) <= 0.005 ? bill.paymentDate : undefined) || extra.paymentDate);
  return settleBill({ ...bill, ...extra, paymentDate: bill.paymentDate }, ledgerPaid, { outside, outsideDate });
}

// A payment recorded on the bill itself, as a ledger line linked to that bill.
export function buildBillPaymentTxn(bill, { id, amount, date, accountFrom, note = "", vendorId = "", currency = "", now = new Date().toISOString() } = {}) {
  if (!id) throw new Error("buildBillPaymentTxn needs an id.");
  const amt = r2(amount);
  if (!(amt > 0)) throw new Error("Enter the amount paid.");
  const name = txt(bill.supplier || bill.vendorName);
  return {
    id, date: txt(date).slice(0, 10) || now.slice(0, 10), type: "debit", accountFrom: accountFrom || "",
    amount: amt, currency: currency || bill.currency || "INR", payee: name, category: "vendor_bill",
    notes: txt(note) || `Payment for bill ${txt(bill.billNumber) || ""}`.trim(), source: "bill-payment",
    classifiedAs: "vendor_bill",
    classifiedRef: { vendorId: vendorId || bill.vendorId || "", vendorName: name, billIds: [bill.id], billNumbers: [txt(bill.billNumber)].filter(Boolean), billPayments: { [bill.id]: amt } },
    classifiedAt: now, classifiedBy: "bill-payment", createdAt: now, updatedAt: now,
  };
}

// An unclassified payment already in the ledger that looks like this one: same
// amount, within a few days. Linking it is better than typing the payment again.
export function findUnlinkedMatch(txns, { amount, date, days = 5 } = {}) {
  const amt = r2(amount);
  const day = d => new Date(`${txt(d).slice(0, 10)}T12:00:00`).getTime() / 864e5;
  if (!(amt > 0) || !date) return null;
  return (txns || []).find(t => t && t.type === "debit" && !t.classifiedAs && (t.currency || "INR") === "INR" &&
    Math.abs(r2(t.amount) - amt) < 0.5 && t.date && Math.abs(day(t.date) - day(date)) <= days) || null;
}

// Link an existing ledger line to one bill for its full amount.
export function linkTxnToBill(txn, bill, { now = new Date().toISOString() } = {}) {
  const name = txt(bill.supplier || bill.vendorName);
  return {
    ...txn, category: "vendor_bill", classifiedAs: "vendor_bill",
    classifiedRef: { vendorId: bill.vendorId || "", vendorName: name, billIds: [bill.id], billNumbers: [txt(bill.billNumber)].filter(Boolean), billPayments: { [bill.id]: r2(txn.amount) } },
    classifiedAt: now, classifiedBy: "bill-payment", updatedAt: now,
  };
}
