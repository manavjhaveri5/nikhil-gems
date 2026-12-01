/* Demat holding statements (NSDL/CDSL depository participants) → one
   "demat" asset in Finance → Investments.

   Built on Maximus Securities' "Transaction/Holding/Bill" statement (Estro
   back office, DP IN300409): a holdings table of ISIN, company, qty, rate and
   value, the valuation date, and the DP's own bill. Each row is checked
   (qty × rate ≈ value) and so is the statement total, so a mis-read amount is
   refused rather than saved.

   Only what the Investments tab needs is kept: BO ID, holder names, holdings,
   the valuation date and the DP bill. Address, e-mail and phone are dropped. */

const num = s => +String(s || "").replace(/,/g, "");
const NUM = String.raw`\d[\d,]*\.?\d*`;
const toIso = d => { const m = /(\d{2})\/(\d{2})\/(\d{2,4})/.exec(d || ""); if (!m) return ""; const y = m[3].length === 2 ? `20${m[3]}` : m[3]; return `${y}-${m[2]}-${m[1]}`; };
const titleCase = s => String(s || "").toLowerCase().replace(/\b([a-z])/g, c => c.toUpperCase()).replace(/\s+/g, " ").trim();

export function isDematStatement(text = "") {
  return /Statement of Holding/i.test(text) && /\bIN[A-Z0-9]{10}\b/.test(text) && /BO ID|Client ID|DP ID/i.test(text);
}

export function parseDematStatement(text = "") {
  if (!isDematStatement(text)) throw new Error("This doesn't look like a demat holding statement.");
  const pick = re => (re.exec(text) || [])[1]?.trim() || "";
  const dp = pick(/^\s*(.+?)\s*\(DP ID\s*:\s*IN\d+\)/m);
  const dpId = pick(/DP ID\s*:\s*(IN\d+)/i);
  const boId = pick(/BO ID\s*:\s*(\d+)/i);
  const holder = pick(/BO Name\s*:\s*([A-Z][A-Z .]+?)\s*$/m);
  const joint = pick(/Joint\(s\)\s*:\s*([A-Z][A-Z .]*?)\s+(?:Family Code|$)/m);
  const valuedAt = toIso(pick(/Holding Valuation as on\s*(\d{2}\/\d{2}\/\d{4})/i));
  if (!boId || !valuedAt) throw new Error("Couldn't read the BO ID or the valuation date.");

  // The holdings table runs from its header to "Total <amount>".
  const start = text.search(/ISIN\s+Company Name/i);
  const tail = text.slice(start);
  const totalM = new RegExp(String.raw`^\s*Total\s+(${NUM})\s*$`, "m").exec(tail);
  const table = totalM ? tail.slice(0, totalM.index) : tail;
  const chunks = table.split(/(?=\bIN[A-Z0-9]{10}\b)/).filter(c => /^IN[A-Z0-9]{10}\b/.test(c));
  const holdings = chunks.map(c => {
    const isin = c.slice(0, 12);
    const flat = c.slice(12).replace(/\s+/g, " ").trim();
    const nums = new RegExp(String.raw`(${NUM})\s+(${NUM})\s+(${NUM})\s*$`).exec(flat);
    if (!nums) throw new Error(`Couldn't read qty, rate and value for ${isin}.`);
    const qty = num(nums[1]), rate = num(nums[2]), value = num(nums[3]);
    if (Math.abs(qty * rate - value) > Math.max(1, value * 0.001)) throw new Error(`${isin}: ${qty} × ${rate} isn't ${value}.`);
    const name = flat.slice(0, nums.index)
      .replace(/Beneficiary|Pledged|Locked[- ]?in|Free|Pending[^ ]*/gi, " ")
      .replace(/\((?:EQ|EQUITY)[^)]*\)|\bEQ NEW F\.?V\.?.*$|\bEQ\b.*$/i, " ")
      .replace(/\s+/g, " ").trim().replace(/\s+E$/, "");
    return { isin, name: titleCase(name), qty, rate, value };
  });
  if (!holdings.length) throw new Error("No holdings found in the statement.");
  const total = +holdings.reduce((s, h) => s + h.value, 0).toFixed(2);
  if (totalM && Math.abs(total - num(totalM[1])) > 1) throw new Error(`Holdings add up to ${total}, the statement says ${num(totalM[1])}.`);

  // The DP's bill: "… Current Bill Balance / 1607.62 Dr. - - .89 1608.51 Dr."
  const ledger = /Ledger Summary[\s\S]*?\n[^\n]*\n\s*([\d.,]+)\s*(Dr|Cr)\.?[^\n]*?([\d.,]+)\s*(Dr|Cr)\.?\s*$/im.exec(text);
  const dueM = /Bill No[^\n]*Due Date[^\n]*\n\s*\S+\s+\S+\s+\S+\s+\S+\s+(\d{2}\/\d{2}\/\d{2,4})/i.exec(text);
  const dpBill = ledger ? { balance: num(ledger[3]), side: ledger[4], dueDate: toIso(dueM?.[1]) } : null;

  return { dp: dp || "Depository participant", dpId, boId, holder: titleCase(holder), joint: titleCase(joint), valuedAt, holdings, total, dpBill };
}

/* Merge a parsed statement into the assets list: the demat asset for that BO ID
   is updated (or created), and its valuation history keeps one point per date. */
export function applyDematStatement(assets = [], st, { uid, now = new Date().toISOString(), fileName = "" } = {}) {
  const old = assets.find(a => a.type === "demat" && String(a.folio) === String(st.boId));
  const history = [...(old?.valuations || []).filter(v => v.date !== st.valuedAt), { date: st.valuedAt, value: st.total }]
    .sort((a, b) => a.date.localeCompare(b.date));
  const owner = [st.holder, st.joint && `joint: ${st.joint}`].filter(Boolean).join(" · ");
  const rec = {
    ...(old || { id: uid(), createdAt: now, risk: "High", liquidity: "T+1", active: true, investedAmount: "", notes: "" }),
    type: "demat", name: old?.name || `${st.dp.replace(/\s+(Ltd|Limited)\.?$/i, "")} demat`,
    owner: old?.owner || owner, institution: `${st.dp}${st.dpId ? ` (${st.dpId})` : ""}`, folio: st.boId,
    currency: "INR", currentValue: st.total, valuedAt: st.valuedAt, holdings: st.holdings, valuations: history,
    dpBill: st.dpBill, statementFile: fileName || old?.statementFile || "", updatedAt: now,
  };
  return [rec, ...assets.filter(a => a.id !== rec.id)];
}
