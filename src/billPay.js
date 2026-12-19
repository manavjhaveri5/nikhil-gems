// Nikhil Gems: saving anything that changes what is paid on a bill. Every route
// ends in ONE batched save (saveManyK: fresh read, version check, 20-second cut-off,
// no retry), so the ledger and the bill cannot half-save. Rules: lib/billPayments.js.
import { loadKFresh, saveManyK, uid } from "./utils.js";
import { ledgerPaidMap, settleBills, withPaidTotal, buildBillPaymentTxn, findUnlinkedMatch, linkTxnToBill, billAllocations, billPaymentLines, isBillPaymentLine } from "../lib/billPayments.js";

export { ledgerPaidMap, settleBills, withPaidTotal, findUnlinkedMatch, billAllocations, billPaymentLines, isBillPaymentLine };

export const NG_BILLS = "ng-purch-v5";
export const NG_TXNS = "ng-fin-txns-v1";

// Collects the lists a handler changes and saves them together. put() takes the list
// as it was and as it should be; only the records that differ (by reference) are sent,
// and they are applied to a fresh copy of each list, so someone else's change to
// another record is kept.
export function makeBatch() {
  const base = new Map(), cur = new Map();
  return {
    put(key, prev, next) { if (!base.has(key)) base.set(key, Array.isArray(prev) ? prev : []); cur.set(key, next); },
    get(key, fallback) { return cur.has(key) ? cur.get(key) : fallback; },
    changes() {
      const out = [];
      for (const [key, next] of cur) {
        const before = new Map(base.get(key).filter(r => r?.id).map(r => [r.id, r]));
        const ids = new Set((next || []).filter(r => r?.id).map(r => r.id));
        const upserts = (next || []).filter(r => r?.id && before.get(r.id) !== r);
        const deletes = [...before.keys()].filter(id => !ids.has(id));
        if (upserts.length || deletes.length) out.push({ key, upserts, deletes, prepend: true });
      }
      return out;
    },
    async commit() { const ch = this.changes(); if (ch.length) await saveManyK(ch); return ch; },
  };
}

// The bills a ledger line pays, before or after a change to it.
export const billIdsOf = (txn, bills) => Object.keys(billAllocations(txn, new Map((bills || []).map(b => [b.id, b]))));

const freshBoth = async () => {
  const [p, t] = await Promise.all([loadKFresh(NG_BILLS), loadKFresh(NG_TXNS)]);
  return { bills: Array.isArray(p) ? p : [], txns: Array.isArray(t) ? t : [] };
};

// "Record payment" on a bill: one ledger line linked to the bill, and the bill worked
// out again, in one save. linkTxnId links a payment already in the ledger instead of
// adding a line. Returns { bill, txn, bills, txns }.
export async function recordBillPaymentK(billId, { amount, date, accountFrom, note, linkTxnId } = {}) {
  const { bills, txns } = await freshBoth();
  const bill = bills.find(b => b.id === billId);
  if (!bill) throw new Error("This bill is no longer there. Reload and look again.");
  let txn, nextTxns;
  if (linkTxnId) {
    const cur = txns.find(t => t.id === linkTxnId);
    if (!cur || cur.classifiedAs) throw new Error("That ledger entry has been classified meanwhile. Reload and look again.");
    txn = linkTxnToBill(cur, bill);
    nextTxns = txns.map(t => (t.id === txn.id ? txn : t));
  } else {
    txn = buildBillPaymentTxn(bill, { id: uid(), amount, date, accountFrom, note });
    nextTxns = [txn, ...txns];
  }
  const nextBills = settleBills(bills, nextTxns, [billId], { prevTxns: txns, payDate: txn.date });
  await saveManyK([{ key: NG_TXNS, upserts: [txn], prepend: true }, { key: NG_BILLS, upserts: [nextBills.find(b => b.id === billId)] }]);
  return { bill: nextBills.find(b => b.id === billId), txn, bills: nextBills, txns: nextTxns };
}

// "This bill is paid ₹X in all" without a ledger line (Fully paid, Unpaid, write-off,
// an edit of the paid box). The part above the linked ledger lines is kept as paid
// outside the ledger. Returns { bill, ledgerPaid, bills }.
export async function setBillPaidTotalK(billId, wantPaid, extra = {}) {
  const { bills, txns } = await freshBoth();
  const bill = bills.find(b => b.id === billId);
  if (!bill) throw new Error("This bill is no longer there. Reload and look again.");
  const ledgerPaid = ledgerPaidMap(txns, bills).get(billId) || 0;
  const next = withPaidTotal(bill, wantPaid, ledgerPaid, extra);
  await saveManyK([{ key: NG_BILLS, upserts: [next] }]);
  return { bill: next, ledgerPaid, bills: bills.map(b => (b.id === billId ? next : b)) };
}

// Take back a payment that was recorded on the bill (a line typed there, not a bank
// line): the ledger line is deleted and the bill worked out again, in one save.
export async function removeBillPaymentK(txnId) {
  const { bills, txns } = await freshBoth();
  const txn = txns.find(t => t.id === txnId);
  if (!txn) return { bills, txns };
  if (txn.source !== "bill-payment") throw new Error("This payment is a bank entry, so it cannot be removed here.\n\nUnclassify it in the Ledger if it does not belong to this bill.");
  const ids = billIdsOf(txn, bills);
  const nextTxns = txns.filter(t => t.id !== txnId);
  const nextBills = settleBills(bills, nextTxns, ids, { prevTxns: txns });
  await saveManyK([{ key: NG_TXNS, deletes: [txnId] }, { key: NG_BILLS, upserts: nextBills.filter((b, i) => b !== bills[i]) }]);
  return { bills: nextBills, txns: nextTxns };
}
