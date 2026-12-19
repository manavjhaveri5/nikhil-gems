// Nikhil Gems expenses are read from the ledger.
//
// The Expenses screen used to keep its own list (ng-expenses-v1), most of it a
// copy of ledger lines made when a payment was classified. The copies drifted:
// second copies, entries whose ledger line had been deleted or reclassified,
// and different amounts. An expense is now a ledger line classified as an
// expense, and nothing else. The old list stays in the database as an archive
// and is no longer read or written for Nikhil Gems.
//
// Pure functions only: the browser (src/expenseSave.js) and the Telegram bot
// (api/telegram.js) share them.

export const NG_LEDGER = "ng-fin-txns-v1";

const txt = v => (v == null ? "" : String(v)).trim();
const round2 = n => Math.round((+n || 0) * 100) / 100;
// A handful of ledger categories were saved with a broken dash ("Show u2014 Hotel").
const cleanCat = c => txt(c).replace(/\s*\\?u2014\s*/g, " — ") || "Other";

// Lines this app itself typed in as an expense. Their date, amount and account can
// be changed or the line deleted; a line that came from the bank cannot.
const TYPED_SOURCES = new Set(["expenses-screen", "expenses-archive", "remittance-fees", "telegram-expense"]);
export const isTypedExpenseLine = t => !!t && TYPED_SOURCES.has(t.source || "");

// Money that left an account and is classified as an expense. A credit (a refund,
// a cashback, money received and filed under an expense head) is not spending.
export const isExpenseLine = t => !!t && t.classifiedAs === "expense" && (t.type || "debit") === "debit";

// The bank's cut on a customer receipt, recorded on the receipt when it was classified.
export const receiptCharge = t => {
  const ref = t?.classifiedRef;
  if (!t || t.classifiedAs !== "customer_receipt" || !ref || ref.differenceMode !== "bank_charges") return 0;
  const d = +ref.differenceInr || 0;
  return d > 0 ? round2(d) : 0;
};

const firstFile = t => {
  const a = (Array.isArray(t.attachments) ? t.attachments : []).find(x => x?.url);
  if (a) return { receipt: a.url, receiptName: a.name || "Receipt" };
  return t.attachmentUrl ? { receipt: t.attachmentUrl, receiptName: t.attachmentName || "Receipt" } : { receipt: "", receiptName: "" };
};

// Ledger lines → the rows the Expenses screen, the vendor page, the home screen and
// the bot show. Same field names as the old list, so those screens did not change.
export function expensesFromLedger(txns) {
  const out = [];
  for (const t of Array.isArray(txns) ? txns : []) {
    if (!t?.id) continue;
    if (isExpenseLine(t)) {
      const ref = t.classifiedRef || {};
      out.push({
        id: "led-" + t.id, ledgerTxnId: t.id, fromLedger: true, typedHere: isTypedExpenseLine(t),
        date: txt(t.date).slice(0, 10), cat: cleanCat(ref.cat || t.category), party: txt(ref.party || t.payee),
        vendorId: ref.vendorId || "", amount: round2(t.amount), currency: t.currency || "INR",
        notes: txt(t.notes), payFromAccount: t.accountFrom || "", ...firstFile(t),
        source: t.source || "", createdAt: t.createdAt || "",
      });
      continue;
    }
    const fee = receiptCharge(t);
    if (fee) {
      const ref = t.classifiedRef || {};
      const invs = [...(ref.invNumbers || []), ref.invNumber].filter(Boolean);
      out.push({
        id: "fee-" + t.id, ledgerTxnId: t.id, fromLedger: true, receiptCharge: true, typedHere: false,
        date: txt(t.date).slice(0, 10), cat: "Bank Charges", party: txt(ref.buyer || t.payee),
        vendorId: "", amount: fee, currency: "INR",
        notes: `FX / bank charges on receipt${invs.length ? " for " + [...new Set(invs)].join(", ") : ""}`,
        payFromAccount: t.accountTo || t.accountFrom || "", receipt: "", receiptName: "",
        source: t.source || "", createdAt: t.createdAt || "",
      });
    }
  }
  return out.sort((a, b) => (b.date || "").localeCompare(a.date || "") || (b.createdAt || "").localeCompare(a.createdAt || ""));
}

// A typed expense as one ledger line. amount is what left the account: the typed
// amount plus its GST, as the Expenses screen has always debited it.
export function buildExpenseTxn(exp, { id, now = new Date().toISOString(), source = "expenses-screen", currency = "" } = {}) {
  if (!id) throw new Error("buildExpenseTxn needs an id.");
  const amount = round2((+exp.amount || 0) * (1 + (+exp.gst || 0) / 100));
  const cat = cleanCat(exp.cat || exp.category);
  const party = txt(exp.party);
  const txn = {
    id, date: txt(exp.date).slice(0, 10) || now.slice(0, 10), type: "debit",
    accountFrom: exp.payFromAccount || "", amount, currency: currency || exp.currency || "INR",
    payee: party, category: cat, notes: txt(exp.notes || exp.description),
    source, classifiedAs: "expense",
    classifiedRef: { cat, party, ...(exp.vendorId ? { vendorId: exp.vendorId } : {}) },
    classifiedAt: now, classifiedBy: source, createdAt: exp.createdAt || now, updatedAt: now,
  };
  if (exp.receipt && !String(exp.receipt).startsWith("data:")) {
    const name = exp.receiptName || "Receipt";
    txn.attachments = [{ id: id + "-r", url: exp.receipt, name, source, uploadedAt: now }];
    txn.attachmentUrl = exp.receipt; txn.attachmentName = name;
  }
  if (exp.remittanceId) txn.remittanceId = exp.remittanceId;
  if (exp.archiveExpenseId) txn.archiveExpenseId = exp.archiveExpenseId;
  return txn;
}

// What an edit on the Expenses screen changes on its ledger line. Category, party,
// notes and the receipt can always change. Date, amount and account change only on
// a line that was typed in as an expense; a bank line keeps what the bank shows.
// Returns { txn, bankKept } where bankKept says date/amount/account were left alone.
export function applyExpenseEdit(txn, draft, { now = new Date().toISOString() } = {}) {
  const ref = { ...(txn.classifiedRef || {}) };
  const next = { ...txn, updatedAt: now };
  if (draft.cat != null && txt(draft.cat)) { ref.cat = cleanCat(draft.cat); next.category = ref.cat; }
  if (draft.party != null) { ref.party = txt(draft.party); if (isTypedExpenseLine(txn)) next.payee = ref.party; }
  if (draft.vendorId != null) { if (draft.vendorId) ref.vendorId = draft.vendorId; else delete ref.vendorId; }
  if (draft.notes != null) next.notes = txt(draft.notes);
  next.classifiedRef = ref;
  if (draft.receipt && !String(draft.receipt).startsWith("data:") && !(txn.attachments || []).some(a => a?.url === draft.receipt) && txn.attachmentUrl !== draft.receipt) {
    const name = draft.receiptName || "Receipt";
    next.attachments = [...(Array.isArray(txn.attachments) ? txn.attachments : []), { id: txn.id + "-r" + ((txn.attachments || []).length + 1), url: draft.receipt, name, source: "expenses-screen", uploadedAt: now }];
    if (!next.attachmentUrl) { next.attachmentUrl = draft.receipt; next.attachmentName = name; }
  }
  let bankKept = false;
  const wantDate = draft.date != null && txt(draft.date).slice(0, 10) !== txt(txn.date).slice(0, 10);
  const wantAmt = draft.amount != null && draft.amount !== "" && Math.abs(round2(draft.amount) - round2(txn.amount)) > 0.005;
  const wantAcc = draft.payFromAccount != null && (draft.payFromAccount || "") !== (txn.accountFrom || "");
  if (isTypedExpenseLine(txn)) {
    if (wantDate) next.date = txt(draft.date).slice(0, 10);
    if (wantAmt) next.amount = round2(draft.amount);
    if (wantAcc) next.accountFrom = draft.payFromAccount || "";
  } else if (wantDate || wantAmt || wantAcc) bankKept = true;
  return { txn: next, bankKept };
}
