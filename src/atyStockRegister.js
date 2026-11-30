// Atyahara day-wise stock register for the CA (Sir, 30 Nov 2026), in the layout of the
// "Day_Wise_Stock_Register" template: one row per movement, item by item, with the
// opening and closing quantity on every row and the closing stock value.
//
// Worked out from the stock book (at-acc-stock-v1), so the register always ends on the
// book's own closing quantities:
//   purchase  = a Nikhil Gems invoice line billed to Atyahara (bills on each item)
//   sale      = an Atyahara sales invoice line (outs on each item)
//   lot draw  = pieces a category sold when it had none, taken from the mixed bulk lot
//               (NG-62-2025/26) on the day of that sale. The book nets the draw once, at
//               the end, so a category that sold early and was billed later shows here as
//               drawn from the lot while the book shows it as covered by the later bill.
//               The total across all items is the same; items list both closings.
//   adjustment = a manual count correction kept on the item
// Values are at moving weighted-average cost, excluding GST; stock below zero has no value.
//
// Pure functions only, so scripts can import this too.

import { MIXED_LOT, UNCATEGORISED } from "./atyStock.js";

const r2 = n => Math.round((+n || 0) * 100) / 100;
const r4 = n => Math.round((+n || 0) * 10000) / 10000;
const ORDER = { opening: 0, purchase: 1, adjustment: 2, lot: 3, sale: 4 };

/* invoices: Atyahara sales invoices (at-invoices-v1), for each sale's rate and value.
   Returns { rows, monthly, items, from, to }. */
export function buildAtyStockRegister({ book = [], invoices = [], from = "2026-04-01", to = "9999-12-31" } = {}) {
  const invById = new Map(invoices.filter(Boolean).map(x => [x.id, x]));
  const invByNo = new Map(invoices.filter(x => x?.invNo).map(x => [x.invNo, x]));
  const pool = book.find(e => e.desc === MIXED_LOT && e.unit === "pcs");
  const item = e => (e.desc === MIXED_LOT ? `${MIXED_LOT} (NG-62-2025/26)` : e.desc);

  // Every movement, item by item.
  const ev = [];
  for (const e of book) {
    for (const b of e.bills || []) ev.push({ id: e.id, kind: "purchase", date: b.billDate || "", qty: +b.qty || 0, value: +b.amt || 0, doc: b.billNumber || "", party: b.supplier || "Nikhil Gems", note: b.item || "" });
    for (const o of e.outs || []) {
      const inv = invById.get(o.invId) || invByNo.get(o.invNo);
      const line = inv && (inv.items || []).find(l => l.id === o.lineId);
      const amt = line ? +line.amt || 0 : 0;
      const cur = inv?.currency || "INR";
      const rate = cur === "INR" ? 1 : (+inv?.exchangeRate || +inv?.exRate || +inv?.convRate || 0);
      ev.push({ id: e.id, kind: "sale", date: o.date || "", qty: +o.qty || 0, doc: o.invNo || "", party: o.buyer || "", note: o.item || "",
        saleValue: rate ? r2(amt * rate) : null, saleNote: !rate && amt ? `sale ${cur} ${amt}` : "" });
    }
    for (const a of e.adjustments || []) ev.push({ id: e.id, kind: "adjustment", date: a.date || "", qty: +a.qty || 0, note: a.note || "Count adjustment" });
  }
  ev.sort((a, b) => a.date.localeCompare(b.date) || ORDER[a.kind] - ORDER[b.kind] || a.doc.localeCompare(b.doc));

  // Walk the movements in date order, keeping qty and value per item.
  const st = new Map(book.map(e => [e.id, { qty: 0, value: 0 }]));
  const byId = new Map(book.map(e => [e.id, e]));
  const rows = [];
  const avg = s => (s.qty > 0 ? s.value / s.qty : 0);
  const push = (e, m, s, open, extra) => { if (m.date >= from && m.date <= to) rows.push({ date: m.date, item: item(e), hsn: e.hsn || "", unit: e.unit, openingQty: r4(open), closingQty: r4(s.qty), closingValue: r2(s.value), ...extra }); };
  // The stock each item holds when the period opens, as an opening row on the first day.
  let opened = false;
  const openPeriod = () => {
    opened = true;
    for (const e of book) { const s = st.get(e.id); if (Math.abs(s.qty) > 0.00005) rows.push({ date: from, item: item(e), hsn: e.hsn || "", unit: e.unit, openingQty: r4(s.qty), closingQty: r4(s.qty), closingValue: r2(s.value), remarks: "Opening stock" }); }
  };
  for (const m of ev) {
    if (!opened && m.date >= from) openPeriod();
    const e = byId.get(m.id), s = st.get(m.id);
    if (m.kind === "purchase") {
      // Stock below zero carries no value: a bill that brings it back up is valued at its own rate.
      const open = s.qty, rate = m.qty ? m.value / m.qty : 0; s.qty += m.qty;
      s.value = open < 0 ? Math.max(0, s.qty) * rate : s.value + m.value;
      push(e, m, s, open, { purchaseInvoice: m.doc, supplier: m.party, purchaseQty: m.qty, purchaseRate: m.qty ? r2(m.value / m.qty) : 0, purchaseValue: r2(m.value), remarks: m.note });
    } else if (m.kind === "adjustment") {
      const open = s.qty, a = avg(s); s.qty += m.qty; s.value = s.qty > 0 ? s.qty * a : 0;
      push(e, m, s, open, { remarks: `Adjustment: ${m.note}` });
    } else if (m.kind === "sale") {
      // Short of stock: take what the bulk lot supplies to this category first.
      const want = m.qty - Math.max(0, s.qty);
      // A pcs category that runs short draws from the bulk lot while the lot has pieces.
      const isCat = e !== pool && e.unit === "pcs" && e.desc !== UNCATEGORISED;
      const left = isCat && pool ? Math.max(0, st.get(pool.id).qty) : 0;
      if (want > 0 && left > 0 && pool) {
        const take = Math.min(want, left), ps = st.get(pool.id), pa = avg(ps) || +pool.avgCost || 0;
        const pOpen = ps.qty; ps.qty -= take; ps.value = Math.max(0, ps.value - take * pa);
        push(pool, m, ps, pOpen, { salesInvoice: "Transfer", customer: e.desc, salesQty: take, salesRate: r2(pa), salesValue: r2(take * pa), remarks: `Pieces moved to "${e.desc}" for ${m.doc}` });
        const open = s.qty; s.qty += take; s.value = open < 0 ? Math.max(0, s.qty) * pa : s.value + take * pa;
        push(e, m, s, open, { purchaseInvoice: "Transfer", supplier: "Bulk lot NG-62-2025/26", purchaseQty: take, purchaseRate: r2(pa), purchaseValue: r2(take * pa), remarks: `Pieces taken from the mixed bulk lot for ${m.doc}` });
      }
      const open = s.qty, a = avg(s); s.qty -= m.qty; s.value = s.qty > 0 ? Math.max(0, s.value - m.qty * a) : 0;
      push(e, m, s, open, { salesInvoice: m.doc, customer: m.party, salesQty: m.qty, salesRate: m.saleValue != null && m.qty ? r2(m.saleValue / m.qty) : null, salesValue: m.saleValue, remarks: [m.note, m.saleNote].filter(Boolean).join(" · ") });
    }
  }

  if (!opened) openPeriod();
  // Opening and closing per item for the period; monthly totals per item.
  const items = book.map(e => {
    const s = st.get(e.id);
    const before = ev.filter(m => m.id === e.id && m.date < from);
    return { item: item(e), hsn: e.hsn || "", unit: e.unit, closingQty: r4(s.qty), closingValue: r2(s.value), bookQty: +e.qty || 0, hadBefore: before.length > 0 };
  });
  const monthly = new Map();
  for (const r of rows) {
    const k = `${r.date.slice(0, 7)}|${r.item}|${r.unit}`;
    if (!monthly.has(k)) monthly.set(k, { month: r.date.slice(0, 7), item: r.item, unit: r.unit, openingQty: r.openingQty, purchaseQty: 0, salesQty: 0, purchaseValue: 0, salesValue: 0, closingQty: 0, closingValue: 0 });
    const x = monthly.get(k);
    x.purchaseQty = r4(x.purchaseQty + (+r.purchaseQty || 0)); x.salesQty = r4(x.salesQty + (+r.salesQty || 0));
    x.purchaseValue = r2(x.purchaseValue + (+r.purchaseValue || 0)); x.salesValue = r2(x.salesValue + (+r.salesValue || 0));
    x.closingQty = r.closingQty; x.closingValue = r.closingValue;
  }
  const mon = [...monthly.values()].sort((a, b) => a.month.localeCompare(b.month) || a.item.localeCompare(b.item) || a.unit.localeCompare(b.unit));
  return { from, to, rows, monthly: mon, items: items.filter(i => i.item !== UNCATEGORISED || i.closingQty) };
}

export const REGISTER_HEADERS = ["Date", "Purchase Invoice No.", "Supplier Name", "Sales Invoice No.", "Customer Name", "Item Name", "HSN Code", "Unit",
  "Opening Qty", "Purchase Qty", "Purchase Rate", "Purchase Value", "Sales Qty", "Sales Rate", "Sales Value", "Closing Qty", "Closing Stock Value", "Remarks"];
export const registerRowArray = r => [r.date, r.purchaseInvoice || "", r.supplier || "", r.salesInvoice || "", r.customer || "", r.item, r.hsn, r.unit,
  r.openingQty, r.purchaseQty ?? "", r.purchaseRate ?? "", r.purchaseValue ?? "", r.salesQty ?? "", r.salesRate ?? "", r.salesValue ?? "", r.closingQty, r.closingValue, r.remarks || ""];
export const SUMMARY_HEADERS = ["Month", "Item Name", "Unit", "Opening Qty", "Total Purchase Qty", "Total Sales Qty", "Closing Qty", "Purchase Value", "Sales Value", "Closing Stock Value"];
export const summaryRowArray = m => [m.month, m.item, m.unit, m.openingQty, m.purchaseQty, m.salesQty, m.closingQty, m.purchaseValue, m.salesValue, m.closingValue];

// Excel date serial for a YYYY-MM-DD string (no time part, no time zone).
export const excelDate = d => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(d || "")); return m ? (Date.UTC(+m[1], +m[2] - 1, +m[3]) - Date.UTC(1899, 11, 30)) / 86400000 : d; };

/* The register as an Excel workbook (pass the xlsx module in, so this file stays pure). */
export function registerWorkbook(XLSX, R) {
  const sheet = (head, rows, widths, dateCol = true) => {
    const ws = XLSX.utils.aoa_to_sheet([head, ...rows.map(r => r.map((v, i) => (i === 0 && dateCol ? excelDate(v) : v)))]);
    if (dateCol) for (let i = 1; i <= rows.length; i++) { const c = ws[XLSX.utils.encode_cell({ r: i, c: 0 })]; if (c && c.t === "n") c.z = "dd-mmm-yyyy"; }
    ws["!cols"] = widths.map(w => ({ wch: w }));
    ws["!autofilter"] = { ref: ws["!ref"] };
    return ws;
  };
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, sheet(REGISTER_HEADERS, R.rows.map(registerRowArray), [12, 16, 22, 18, 26, 44, 10, 6, 10, 10, 11, 13, 10, 11, 13, 10, 15, 46]), "Daily Stock Register");
  XLSX.utils.book_append_sheet(wb, sheet(SUMMARY_HEADERS, R.monthly.map(m => summaryRowArray({ ...m, month: `${m.month}-01` })), [12, 44, 6, 11, 14, 13, 11, 14, 13, 15]), "Monthly Summary");
  { const ws = wb.Sheets["Monthly Summary"]; for (let i = 1; i <= R.monthly.length; i++) { const c = ws[XLSX.utils.encode_cell({ r: i, c: 0 })]; if (c) c.z = "mmm-yyyy"; } }
  const close = R.items.filter(i => Math.abs(i.closingQty) > 0.00005).map(i => [i.item, i.hsn, i.unit, i.closingQty, i.closingValue]);
  XLSX.utils.book_append_sheet(wb, sheet(["Item Name", "HSN Code", "Unit", "Closing Qty", "Closing Stock Value"], close, [44, 10, 6, 12, 16], false), "Closing Stock");
  const notes = [["Atyahara day-wise stock register", ""], ["Period", `${R.from} to ${R.to}`],
    ["Source", "Worked out from the ERP's stock book: purchases are Nikhil Gems invoices billed to Atyahara, sales are Atyahara sales invoices (proforma and cancelled left out)."],
    ["Valuation", "Moving weighted-average cost, excluding GST. Stock below zero carries no value."],
    ["Bulk lot", "NG-62-2025/26 (25 Feb 2026) was a mixed lot. When a category sells a piece it has none of, the piece is moved from the bulk lot on that day (Transfer rows)."],
    ["Uncategorised", "Sales not yet linked to a stock category. Link them in the orders flow to move them into their category."]];
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(notes), "Notes");
  return wb;
}
