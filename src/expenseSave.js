// Saving a Nikhil Gems expense from the browser: always one ledger line, saved as
// one record. The rules are in lib/expenseLines.js, which the Telegram bot shares.
import { loadKFresh, upsertItemK, deleteItemK, uid } from "./utils.js";
import { NG_LEDGER, expensesFromLedger, buildExpenseTxn, applyExpenseEdit, isTypedExpenseLine, isExpenseLine } from "../lib/expenseLines.js";

export { NG_LEDGER, expensesFromLedger, isExpenseLine };

const freshLine = async id => {
  const list = await loadKFresh(NG_LEDGER);
  return (Array.isArray(list) ? list : []).find(t => t?.id === id) || null;
};

// A new expense typed on a screen. Returns the ledger line that was saved.
export async function addExpenseLineK(exp, { source = "expenses-screen" } = {}) {
  const txn = buildExpenseTxn(exp, { id: uid(), source });
  await upsertItemK(NG_LEDGER, txn);
  return txn;
}

// An edit to an expense row. The ledger line is read fresh, so a change someone
// else made to it in the meantime is kept. Returns { txn, bankKept }.
export async function patchExpenseLineK(ledgerTxnId, draft) {
  const current = await freshLine(ledgerTxnId);
  if (!current) throw Object.assign(new Error("This entry is no longer in the ledger. Reload and look again."), { code: "GONE" });
  const out = applyExpenseEdit(current, draft);
  await upsertItemK(NG_LEDGER, out.txn);
  return out;
}

// Deleting an expense deletes its ledger line only when the line was typed in as
// an expense. A bank line stays: it is a fact from the statement.
export async function deleteExpenseLineK(ledgerTxnId) {
  const current = await freshLine(ledgerTxnId);
  if (!current) return { gone: true };
  if (!isTypedExpenseLine(current)) throw Object.assign(new Error("This expense is a bank entry, so it cannot be deleted here.\n\nIf it is not an expense, open it in the Ledger and change how it is classified."), { code: "BANK_LINE" });
  await deleteItemK(NG_LEDGER, ledgerTxnId);
  return { gone: true };
}
