// The one way a purchase bill is saved from the browser. Every screen that
// creates a bill goes through here: Purchases (typed, uploaded, bulk, from an
// order), the no-GST bill maker and "+ Add bill" while classifying a payment.
// The rules themselves live in lib/billRules.js, which the Telegram bot shares.
import { loadK, saveK, upsertItemK, today } from "./utils.js";
import { findBillClash, billLabel, nextMiscNumber, vendorForName } from "../lib/billRules.js";

export { findBillClash, billLabel, nextMiscNumber };

const NG_PURCHASES = "ng-purch-v5";
const MISC_COUNTER = "ng-misc-bill-counter-v1";

/* The duplicate rule is switched on for Nikhil Gems only. */
export const billCheckApplies = key => key === NG_PURCHASES;

/* Checks a bill against the list before it is saved and, when it repeats one
   already there, tells the user. Returns one of:
     { action: "save" }           go ahead
     { action: "open", bill }     already entered; the user wants to see that one
     { action: "skip" }           already entered; bulk upload moves to the next file
     { action: "cancel" }         stay on the form, nothing saved
   canOpen:false is for screens that cannot show another bill (the no-GST maker). */
export function reviewBillBeforeSave(key, bill, list, { bulk = false, canOpen = true } = {}) {
  if (!billCheckApplies(key)) return { action: "save" };
  const { exact, similar } = findBillClash(bill, list, { todayIso: today() });
  if (exact) {
    const head = `This bill is already entered, so it has not been saved again:\n\n${billLabel(exact)}`;
    if (bulk) { window.alert(`${head}\n\nThis file is skipped.`); return { action: "skip" }; }
    if (!canOpen) { window.alert(`${head}\n\nYou will find it in Purchases.`); return { action: "cancel" }; }
    return window.confirm(`${head}\n\nOpen the bill that is already there?`) ? { action: "open", bill: exact } : { action: "cancel" };
  }
  if (similar) {
    const go = window.confirm(`This looks like a bill that is already entered:\n\n${billLabel(similar)}\n\nPress OK only if this is a different bill and should be saved as well.`);
    return go ? { action: "save" } : { action: "cancel" };
  }
  return { action: "save" };
}

/* Saves one bill as one record: a single request that touches only this bill,
   so a stale screen elsewhere cannot write the rest of the list back. */
export async function saveBillK(key, bill, { prepend = true } = {}) {
  const slim = bill?.docData ? { ...bill, docData: undefined } : bill;
  return upsertItemK(key, slim, { prepend });
}

/* The next no-GST bill number, and the repaired counter saved back as a number. */
export async function takeMiscBillNumber(list) {
  const stored = await loadK(MISC_COUNTER);
  const next = nextMiscNumber(list, stored);
  await saveK(MISC_COUNTER, next.counter);
  return next.billNumber;
}

// The vendor a bill is linked to: the one already in the list under that name,
// or a new one saved as a single record. Returns its id ("" when there is no name).
export async function ensureVendorK(vendorsKey, name, extra = {}) {
  const clean = String(name || "").trim();
  if (!clean || !vendorsKey) return "";
  const vendors = (await loadK(vendorsKey)) || [];
  const found = vendorForName(clean, vendors);
  if (found) return found.id;
  const vendor = { id: Math.random().toString(36).slice(2, 11), name: clean, gstin: "", location: "", country: "India", contact: "", email: "", notes: "", ...extra };
  await upsertItemK(vendorsKey, vendor);
  return vendor.id;
}
