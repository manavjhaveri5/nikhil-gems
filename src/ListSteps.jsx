/* Listing a piece, one step at a time: where it's kept and where it goes,
   what the customer pays on each of those places and what that leaves us,
   then list it. Etsy's sale and sales tax are read from the shop's own recent
   orders, and each platform's fees are fixed, so there is nothing to set. */
import { useEffect, useMemo, useRef, useState, Fragment } from "react";
import { C } from "./lmTheme.js";
import { DEMO_MODE } from "./utils.js";
import { CHANNELS, linkOf, tradeRefOnly, isEtsyKey, statusShort, statusLong } from "./listingChannels.js";
import { storeSettings, storePriceFor } from "./StoreApp.jsx";
import { chooseEtsyPublish } from "./etsyQueue.jsx";
import { recommendCarriers, carrierLabel } from "./shipping.js";
import { MergePhotos, MergeConfirm, mergeStart, mergePatch, onStoreNow, etsyExpired } from "./MergeSteps.jsx";

const serif = "'Cormorant Garamond',Georgia,serif";
const DAY = 86400000;
const inr = v => `₹${Math.round(v).toLocaleString("en-IN")}`;
const usd = v => `$${(+v).toLocaleString("en-US", { maximumFractionDigits: +v >= 100 ? 0 : 2 })}`;
const median = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : 0; };
const t = o => Date.parse(o.created_at || o.date || "") || 0;

/* What Etsy buyers are paying right now, from the shop's recent orders: the
   sale running (the discount on the latest orders) and the sales tax Etsy
   puts on top for buyers who owe it. Shipping isn't guessed: it follows the
   listing's shipping profile, and Etsy ships free in the US over $35. */
export function etsyNow(orders = []) {
  const etsy = orders.filter(o => (o.platform === "etsy" || o.source === "etsy-sync") && !o.cancelled && !/cancel/i.test(o.status || "") && +o.list_price > 0)
    .sort((a, b) => t(b) - t(a));
  const recent = etsy.filter(o => Date.now() - t(o) < 30 * DAY).slice(0, 12);
  // The sale: the discount most of the latest orders carried.
  const counts = {};
  for (const o of recent) { const p = Math.round(100 * (+o.discount || 0) / +o.list_price); counts[p] = (counts[p] || 0) + 1; }
  const top = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  const sale = top ? +top[0] : null;
  const last100 = etsy.slice(0, 100);
  const taxed = last100.filter(o => +o.order_tax > 0 && (+o.order_subtotal || 0) + (+o.order_shipping || 0) > 0);
  const tax = taxed.length ? median(taxed.map(o => +o.order_tax / ((+o.order_subtotal || 0) + (+o.order_shipping || 0)))) : 0;
  const byCountry = {};
  for (const o of taxed) { const c = o.buyer_country || o.ship_country || ""; if (c) byCountry[c] = (byCountry[c] || 0) + 1; }
  const taxWhere = Object.entries(byCountry).sort((a, b) => b[1] - a[1])[0]?.[0] || "";
  return { sale, orders: recent.length, tax, taxShare: last100.length ? taxed.length / last100.length : 0, taxWhere };
}

/* What each platform keeps of a sale — fixed, so never asked for. Etsy: 30%
   all in, per Sir (2 Dec 2026). The order itself shows ~17-18% (transaction,
   processing, offsite ads); listing and renewal fees, Etsy Ads, GST on fees and
   currency conversion take it to 30%. At 11% Etsy prices looked profitable and
   were a loss on the books, so the floor price now covers the whole cut. eBay: final
   value fee and payments; the two sites: card processing. */
/* Wholesale is paid by wire, not by card, so there is no percentage to take.
   Charging 3% of a $600 kilo invented a Rs 1,734 cost that nobody pays. */
const FEES = { etsy: .30, etsy_ee: .30, ebay: .15, store: .03, trade: 0, store_in: .0236 };
const FEE_NAME = { etsy: "Etsy fees, ads & charges", etsy_ee: "Etsy fees, ads & charges", ebay: "eBay fees", store: "Card fees", trade: "Card fees", store_in: "Razorpay 2% + GST" };

const PLACE = {
  etsy: "Retail, worldwide · Atyahara shop",
  etsy_ee: "Retail, worldwide · EarthEditions shop",
  ebay: "Retail, US auctions & buy-now",
  store: "eartheditions.co · USA and India",
  trade: "trade.eartheditions.co · wholesale buyers",
};

const Box = ({ children, style }) => <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12, padding: "16px 18px", ...style }}>{children}</div>;

/* The cheapest carrier that has actually gone to that country, then to its
   region; null when there's only guesswork from other lanes. */
/* The house price rules (Sir, 18 Dec 2026). Etsy's price is the anchor:
   eBay sells at the same, Earth Editions about an eighth under it (he said
   10 to 15%), and India at 40% under Earth Editions' US price. */
/* Other shops' listings, read for comparison: the longest side and the weight
   from a title ("4.7in x 3.7in", "80 mm", "450g"), and their price in dollars
   (rough rates; it is a guide, not an invoice). */
const MKT_USD = { USD: 1, EUR: 1.08, GBP: 1.27, CAD: .73, AUD: .66, INR: 0 };
const titleMm = t => { let best = 0; const re = /(\d+(?:\.\d+)?)\s*(mm|cm|inches|inch|in|")(?![a-z])/gi; let m; const str = String(t || "");
  while ((m = re.exec(str))) { const n = +m[1], u = m[2].toLowerCase(); const mm = u === "mm" ? n : u === "cm" ? n * 10 : n * 25.4; if (mm > best && mm < 2000) best = mm; } return best; };
const titleKg = t => { const m = String(t || "").match(/(\d+(?:\.\d+)?)\s*(kg|kgs|g|gm|gms|grams?|lbs?|oz)\b/i); if (!m) return 0; const n = +m[1], u = m[2].toLowerCase();
  return u.startsWith("k") ? n : u.startsWith("l") ? n * .4536 : u === "oz" ? n * .02835 : n / 1000; };
const EE_UNDER_ETSY = 12.5;
const INDIA_UNDER_USA = 40;
const SHIP_PER_KG = 1000;   // rupees to send a kilo to the US, roughly
const SHIP_MIN = 700;       // and the least any US parcel costs
const laneBest = rec => !rec?.options?.length ? null
  : rec.options.find(o => o.exact && o.key !== "other") || rec.options.find(o => o.exact)
  || rec.options.find(o => /^\d+ to /.test(o.basis || "")) || null;

/* "Customer pays" can be typed too: the listed price is worked back from it
   through the sale. What's typed stays on screen while typing, so rounding the
   listed price never makes the number jump under the cursor. */
function PaysInput({ value, onSet, size = 30, width = 150 }) {
  const [typed, setTyped] = useState(null);
  return (
    <span style={{ display: "inline-flex", alignItems: "baseline", gap: 3, borderBottom: `1.5px dashed ${C.border}`, width }}>
      <span style={{ fontFamily: serif, fontSize: size * .7, color: C.inkMid }}>₹</span>
      <input type="number" inputMode="decimal" value={typed ?? (value || "")} placeholder="0" title="Type what the buyer should pay — the listed price is worked out from it"
        onFocus={() => setTyped(value ? String(value) : "")} onBlur={() => setTyped(null)}
        onChange={e => { setTyped(e.target.value); onSet(+e.target.value || 0); }}
        style={{ flex: 1, minWidth: 0, width: "100%", border: 0, outline: "none", background: "transparent", fontFamily: serif, fontSize: size, color: C.ink, textAlign: "right", padding: 0 }} />
    </span>
  );
}


/* Price by weight, your way: a rate per gram (or per kilo for lots) set by
   hand, or what the stone cost a gram times a multiplier, and the piece's
   prices worked out from its weight in one tap. The rate is the Etsy listed
   price, the same as the similar pieces' rates below, so the two read alike;
   India follows it after the Etsy sale (as the store does), the USA store via
   the store's own conversion. The last rate used for a stone and shape is
   remembered on this device, so the next piece of it starts there. */
const RATE_MEMO = "ng-rate-memo-v1";
const memoKey = f => `${String(f.material || "").toLowerCase().trim()}|${String(f.shape || "").toLowerCase().trim()}`;
const readMemo = () => { try { return JSON.parse(localStorage.getItem(RATE_MEMO) || "{}"); } catch { return {}; } };
function PriceByWeight({ form, weightKg: givenKg, onWeight, costPerKg, costPerPiece = 0, sale, fx, settings, pick, onFill, onCost }) {
  const perG = givenKg < 1, unitKg = perG ? .001 : 1, unit = perG ? "g" : "kg";
  /* The weight can be corrected here (a piece weighed again, a typo on the
     card): the prices follow it, and Use these prices saves it to the piece. */
  const [wt, setWt] = useState(givenKg ? String(perG ? Math.round(givenKg * 1000) : +givenKg.toFixed(3)) : "");
  const units = +wt || 0;
  const weightKg = units * unitKg;
  const wtChanged = givenKg ? Math.abs(weightKg - givenKg) > 1e-6 : weightKg > 0;
  useEffect(() => { onWeight?.(weightKg || givenKg); }, [weightKg]);   // eslint-disable-line react-hooks/exhaustive-deps
  const memo = readMemo()[memoKey(form)] || null;
  const costUnit = costPerKg ? costPerKg * unitKg : 0;
  // "piece": priced as a piece (a carving, a Ganesha), not by its weight.
  const [mode, setMode] = useState(memo?.mode || (!givenKg ? "piece" : costUnit ? "cost" : "rate"));
  const [pcCost, setPcCost] = useState(costPerPiece ? String(Math.round(costPerPiece)) : memo?.pcCost ? String(memo.pcCost) : "");
  const [pcPrice, setPcPrice] = useState("");
  const [rate, setRate] = useState(memo?.rate ? String(memo.rate) : "");
  const [cost, setCost] = useState(costUnit ? String(+costUnit.toFixed(2)) : memo?.cost ? String(memo.cost) : "");
  const [mult, setMult] = useState(memo?.mult ? String(memo.mult) : "4");
  const [india, setIndia] = useState(memo?.india != null ? String(memo.india) : ""); // % off Etsy for India; blank = the Etsy sale
  const r = mode === "rate" ? +rate || 0 : (+cost || 0) * (+mult || 0);
  const etsy = mode === "piece"
    ? (+pcPrice ? Math.round(+pcPrice) : Math.round((+pcCost || 0) * (+mult || 0) / 10) * 10)
    : Math.round(r * units / 10) * 10;
  /* The cost typed here (a piece's cost, or cost a gram/kilo × the weight)
     is what the piece costs us, for the profit lines below. */
  const myCost = mode === "piece" ? Math.round(+pcCost || 0) : mode === "cost" ? Math.round((+cost || 0) * units) : 0;
  useEffect(() => { onCost?.(myCost); }, [myCost]);   // eslint-disable-line react-hooks/exhaustive-deps
  const pays = Math.round(etsy * (1 - sale / 100));
  const indiaOff = india === "" ? sale : +india || 0;
  const inrIndia = Math.round(etsy * (1 - indiaOff / 100) / 10) * 10;
  const usa = etsy ? storePriceFor({ price_etsy: etsy }, fx, settings?.price_rounding, sale) || Math.round(pays / fx) : 0;
  const fmtRate = v => `₹${v >= 100 ? Math.round(v).toLocaleString("en-IN") : +(+v).toFixed(2)}/${unit}`;
  const fill = () => {
    if (!etsy) return;
    const out = {};
    if (pick.etsy || pick.etsy_ee) out.price_etsy = String(etsy);
    if (pick.store) { out.price_store = String(usa); out.price_store_inr = String(inrIndia); }
    if (wtChanged && units) out.weight = `${units} ${unit}`;
    onFill(out);
    try { localStorage.setItem(RATE_MEMO, JSON.stringify({ ...readMemo(), [memoKey(form)]: { mode, rate: +rate || undefined, cost: +cost || undefined, pcCost: +pcCost || undefined, mult: +mult || undefined, india: india === "" ? undefined : +india, used: mode === "piece" ? memo?.used : r } })); } catch { /* fine */ }
  };
  const inp = { width: 74, border: 0, borderBottom: `1.5px solid ${C.ink}`, outline: "none", background: "transparent", fontFamily: serif, fontSize: 20, color: C.ink, padding: "2px 0" };
  const tab = on => ({ border: "none", cursor: "pointer", fontSize: 12, fontWeight: 800, padding: "5px 11px", borderRadius: 7, background: on ? C.surface : "transparent", color: on ? C.ink : C.inkMid, boxShadow: on ? "0 1px 2px rgba(0,0,0,.08)" : "none", fontFamily: "inherit" });
  const label = t => <div style={{ fontSize: 10, fontWeight: 800, color: C.inkFaint, letterSpacing: .4, textTransform: "uppercase" }}>{t}</div>;
  return (
    <Box>
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <div style={{ flex: 1, minWidth: 180 }}>
          <div style={{ fontSize: 12, fontWeight: 800, color: C.ink }}>{mode === "piece" ? "Price by the piece" : "Price by weight"}</div>
          <div style={{ fontSize: 11.5, color: C.inkMid, marginTop: 2 }}>
            <span style={{ display: "inline-flex", alignItems: "baseline", gap: 4 }}>
              {givenKg ? "This piece is" : "Weight"}
              <input inputMode="decimal" value={wt} onChange={e => setWt(e.target.value.replace(/[^\d.]/g, ""))} placeholder="0" title="Change the weight; the prices follow it"
                style={{ width: 52, border: 0, borderBottom: `1.5px dashed ${C.inkMid}`, outline: "none", background: "transparent", fontSize: 12.5, fontWeight: 800, color: C.ink, padding: "0 2px", textAlign: "right", fontFamily: "inherit" }} />
              {unit}.{wtChanged && givenKg ? <span style={{ color: C.inkFaint }}> (was {perG ? Math.round(givenKg * 1000) : +givenKg.toFixed(3)} {unit}; saved with the prices)</span> : ""}
            </span>
            {memo?.used ? <> Last time for this stone: <b>{fmtRate(memo.used)}</b>.</> : ""}
          </div>
        </div>
        <div style={{ display: "inline-flex", gap: 2, padding: 3, background: C.card, borderRadius: 9 }}>
          <button type="button" style={tab(mode === "rate")} onClick={() => setMode("rate")}>My rate</button>
          <button type="button" style={tab(mode === "cost")} onClick={() => setMode("cost")}>Cost × multiplier</button>
          <button type="button" style={tab(mode === "piece")} onClick={() => setMode("piece")}>By piece</button>
        </div>
      </div>
      <div style={{ display: "flex", gap: 18, alignItems: "flex-end", flexWrap: "wrap", marginTop: 12 }}>
        {mode === "piece" ? <>
          <div>{label("Cost of the piece")}<div style={{ display: "flex", alignItems: "baseline", gap: 3 }}><span style={{ fontFamily: serif, fontSize: 18, color: C.inkMid }}>₹</span><input inputMode="decimal" value={pcCost} onChange={e => setPcCost(e.target.value.replace(/[^\d.]/g, ""))} placeholder="500" style={inp} /></div>
            {costPerPiece > 0 && <div style={{ fontSize: 10.5, color: C.inkFaint, marginTop: 2 }}>from the stock card</div>}</div>
          <div>{label("Multiplier")}<div style={{ display: "flex", alignItems: "baseline", gap: 3 }}><span style={{ fontFamily: serif, fontSize: 18, color: C.inkMid }}>×</span><input inputMode="decimal" value={mult} onChange={e => setMult(e.target.value.replace(/[^\d.]/g, ""))} style={{ ...inp, width: 50 }} /></div></div>
          <div>{label("or Etsy price")}<div style={{ display: "flex", alignItems: "baseline", gap: 3 }}><span style={{ fontFamily: serif, fontSize: 18, color: C.inkMid }}>₹</span><input inputMode="decimal" value={pcPrice} onChange={e => setPcPrice(e.target.value.replace(/[^\d.]/g, ""))} placeholder={+pcCost && +mult ? String(Math.round(+pcCost * +mult / 10) * 10) : "2000"} style={inp} /></div></div>
        </> : mode === "rate" ? (
          <div>{label(`Etsy price per ${unit}`)}<div style={{ display: "flex", alignItems: "baseline", gap: 3 }}><span style={{ fontFamily: serif, fontSize: 18, color: C.inkMid }}>₹</span><input inputMode="decimal" value={rate} onChange={e => setRate(e.target.value.replace(/[^\d.]/g, ""))} placeholder="90" style={inp} /></div></div>
        ) : <>
          <div>{label(`Cost per ${unit}`)}<div style={{ display: "flex", alignItems: "baseline", gap: 3 }}><span style={{ fontFamily: serif, fontSize: 18, color: C.inkMid }}>₹</span><input inputMode="decimal" value={cost} onChange={e => setCost(e.target.value.replace(/[^\d.]/g, ""))} placeholder="20" style={inp} /></div>
            {costUnit > 0 && <div style={{ fontSize: 10.5, color: C.inkFaint, marginTop: 2 }}>from the stock card</div>}</div>
          <div>{label("Multiplier")}<div style={{ display: "flex", alignItems: "baseline", gap: 3 }}><span style={{ fontFamily: serif, fontSize: 18, color: C.inkMid }}>×</span><input inputMode="decimal" value={mult} onChange={e => setMult(e.target.value.replace(/[^\d.]/g, ""))} style={{ ...inp, width: 50 }} /></div></div>
          {r > 0 && <div style={{ fontSize: 12, color: C.inkMid, paddingBottom: 6 }}>= {fmtRate(r)}</div>}
        </>}
        {pick.store && <div>{label("India, % off Etsy")}<div style={{ display: "flex", alignItems: "baseline", gap: 3 }}><input inputMode="decimal" value={india} onChange={e => setIndia(e.target.value.replace(/[^\d.]/g, ""))} placeholder={String(Math.round(sale))} style={{ ...inp, width: 44 }} /><span style={{ fontFamily: serif, fontSize: 18, color: C.inkMid }}>%</span></div></div>}
      </div>
      {etsy > 0 && (weightKg > 0 || mode === "piece") && (
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginTop: 14 }}>
          {(pick.etsy || pick.etsy_ee) && <span style={{ background: C.card, borderRadius: 8, padding: "6px 10px", fontSize: 12.5 }}>Etsy <b>{inr(etsy)}</b>{sale ? <span style={{ color: C.inkMid }}> · buyer pays {inr(pays)}</span> : ""}</span>}
          {pick.store && <span style={{ background: C.card, borderRadius: 8, padding: "6px 10px", fontSize: 12.5 }}>USA <b>{usd(usa)}</b></span>}
          {pick.store && <span style={{ background: C.card, borderRadius: 8, padding: "6px 10px", fontSize: 12.5 }}>India <b>{inr(inrIndia)}</b></span>}
          {mode === "cost" && +cost > 0 && <span style={{ fontSize: 11.5, color: C.inkMid }}>cost {inr(+cost * units)}</span>}
          {mode === "piece" && +pcCost > 0 && <span style={{ fontSize: 11.5, color: C.inkMid }}>cost {inr(+pcCost)} · {(etsy / +pcCost).toFixed(1)}×</span>}
          <button type="button" onClick={fill} style={{ marginLeft: "auto", background: C.ink, color: C.surface, border: "none", borderRadius: 9, padding: "8px 14px", fontWeight: 800, fontSize: 12.5, cursor: "pointer", fontFamily: "inherit" }}>Use these prices</button>
        </div>
      )}
    </Box>
  );
}

export default function ListSteps({ form, orders, stock = [], weightKg: weightKgIn = 0, comparables = [], rate = 88, start = "where", openWork = false, pickFirst = null, renderWhere, renderPlatform, onAI, aiBusy, onApply, onPublishOne, onRemove, renderLink, onUnlink, onUnhide, onClose, onDone, research = false, quick = false, onNext = null, merge = null }) {
  const [removing, setRemoving] = useState("");
  const [linking, setLinking] = useState("");
  /* The short way through, for a piece coming from Photos (quick): its stock
     card, place and the usual shops are already set there, so it opens on the
     price and goes straight to Publish. "All steps" brings the rest back, and
     anything missing puts them back by itself. */
  const [allSteps, setAllSteps] = useState(false);
  const [showWork, setShowWork] = useState(!!openWork);   // the simple price screen's full working, opened
  const [typedPay, setTypedPay] = useState("");     // what the customer pays, typed on the simple price screen
  const [step, setStep] = useState(merge ? "photos" : quick ? (form._loc && form.linked_stock_id ? "price" : "piece") : start);
  /* The piece is already listed (merge, from Photos): two pages put the fresh
     shoot on this listing in place of a second one. See src/MergeSteps.jsx. */
  const [mg, setMg] = useState(() => {
    if (!merge) return null;
    const start = mergeStart(form, merge), was = merge.saved;
    if (!was) return start;
    // Left half done and saved (Save & close): the same ticks, less any photo that has since gone.
    const have = new Set([...(form.images || []).map(i => (typeof i === "string" ? i : i?.url_570xN || i?.url_fullxfull || i?.url_170x135 || i?.url || "")), ...(merge.photos || []).map(x => x.url)]);
    return { ...start, ...was, keep: (was.keep || []).filter(u => have.has(u)) };
  });
  const [merging, setMerging] = useState(false);
  const mergeOn = !!merge && !allSteps;
  const mergeFields = () => (merge ? mergePatch(form, merge, mg) : {});
  // The piece's weight, as corrected on the Price by weight card: the cost,
  // shipping and rates below follow it before it's saved.
  const [weightKg, setWeightKg] = useState(weightKgIn);
  // An exception to the stock-card rule: a piece with no stock card (a sample,
  // consignment, a one-off bought in), kept on the listing with its reason.
  const [noStock, setNoStock] = useState(() => !!form.stock_exception);
  const [noStockWhy, setNoStockWhy] = useState(() => form.stock_exception?.reason || "");
  const stockException = () => (noStock && !form.linked_stock_id ? { reason: noStockWhy.trim(), at: new Date().toISOString() } : null);
  // Already there, or asked for from the Renew tab (pickFirst): those start ticked.
  const [pick, setPick] = useState(() => Object.fromEntries(CHANNELS.map(c => [c.key, linkOf(form, c.key).linked || !!pickFirst?.includes(c.key)])));
  // Both Etsy shops list at the same price_etsy, so either one asks for it.
  const pickEtsy = !!(pick.etsy || pick.etsy_ee);
  const [p, setP] = useState(() => ({
    price_etsy: form.price_etsy || "", price_ebay: form.price_ebay || "",
    price_store: form.price_store || "", price_store_inr: form.price_store_inr || "", price_trade: form.price_trade || "",
  }));
  /* A piece sold in variants with their own prices (sizes, grades) is priced
     per option here, not once: the first variation that's priced per option
     sets the rows, and Etsy's headline price becomes the cheapest of them. */
  const vi = (form.variations || []).findIndex(v => v?.perVariantPricing && (v.options || []).some(o => String(o.label || "").trim()));
  const varName = vi >= 0 ? form.variations[vi].name || "Variant" : "";
  const [vopts, setVopts] = useState(() => vi >= 0 ? form.variations[vi].options.filter(o => String(o.label || "").trim()).map(o => ({ ...o })) : []);
  const setOptPrice = (id, k, v) => setVopts(list => list.map(o => o.id === id ? { ...o, [k]: v } : o));
  const varMin = vopts.reduce((m, o) => +o.price_etsy > 0 && (!m || +o.price_etsy < m) ? +o.price_etsy : m, 0);
  const variantsPatch = () => {
    if (vi < 0) return {};
    const byId = Object.fromEntries(vopts.map(o => [o.id, o]));
    const variations = form.variations.map((v, i) => i !== vi ? v : { ...v, options: v.options.map(o => byId[o.id] ? { ...o, price_etsy: byId[o.id].price_etsy, price_shopify: byId[o.id].price_shopify, cost: byId[o.id].cost ?? o.cost ?? "" } : o) });
    return { variations, ...(varMin ? { price_etsy: String(varMin) } : {}) };
  };
  const costPatch = () => cardCost ? {} : {
    price_calc: { ...(form.price_calc || {}), cost: calcCost || "", cost_lines: costLines.filter(l => String(l.label).trim() || +l.amt) },
  };
  /* Price research (admin only): pieces like this one elsewhere. Nothing runs
     until asked — Etsy's own search is free, the web search is one AI call —
     and what came back is kept on the listing so it's never paid for twice. */
  const [rs, setRs] = useState(() => form.price_research || null);   // { etsy?: {items, at}, web?: {items, at} }
  const [rsBusy, setRsBusy] = useState("");
  const [rsErr, setRsErr] = useState("");
  const runResearch = async mode => {
    setRsBusy(mode); setRsErr("");
    try {
      const r = await fetch("/api/listing-manager", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "price_research", mode, listing: { title: form.title, material: form.material, shape: form.shape, size: form.size, weight: form.weight, origin: form.origin, images: (form.images || []).slice(0, 1) } }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `Research failed (${r.status})`);
      setRs(x => ({ ...(x || {}), [mode]: { items: d.items || [], at: d.at } }));
    } catch (e) { setRsErr(e.message || String(e)); }
    setRsBusy("");
  };
  const [s, setS] = useState(null);
  useEffect(() => { storeSettings().then(setS).catch(() => setS({})); }, []);
  useEffect(() => { const k = e => e.key === "Escape" && onClose(); addEventListener("keydown", k); return () => removeEventListener("keydown", k); }, [onClose]);

  const now = useMemo(() => etsyNow(orders), [orders]);
  // The sale running now, or the store's own setting when there are no recent orders to read it from.
  const sale = now.sale ?? (+s?.etsy_discount_pct || 0);
  const fx = +s?.fx_inr_per_usd || 84;
  const etsyPrice = (vi >= 0 && varMin) || +p.price_etsy || 0;
  const etsyPays = Math.round(etsyPrice * (1 - sale / 100));
  const listedFor = paid => paid ? String(Math.round(paid / (1 - sale / 100))) : "";
  /* The other channels from an Etsy listed price, by the house rules above:
     written onto the listing by the simple price screen, so they hold even
     if the Etsy sale changes later. eBay is left to follow Etsy (the same). */
  const ruled = listed => {
    const paid = Math.round((+listed || 0) * (1 - sale / 100));
    const ee = paid ? storePriceFor({ price_etsy: paid * (1 - EE_UNDER_ETSY / 100) }, fx, s?.price_rounding, 0) : 0;
    return { price_store: ee ? String(ee) : "", price_store_inr: ee ? String(Math.round(ee * fx * (1 - INDIA_UNDER_USA / 100) / 10) * 10) : "" };
  };
  // Until given their own, the store and eBay follow what an Etsy buyer pays.
  const storeUsd = +p.price_store || storePriceFor({ price_etsy: etsyPrice }, fx, s?.price_rounding, sale) || 0;
  const storeInr = +p.price_store_inr || (etsyPrice ? Math.round(etsyPays / 10) * 10 : 0);
  const ebayUsd = +p.price_ebay || (etsyPays ? Math.round(etsyPays / fx) : 0);
  /* A piece coming from Photos goes on eBay too when it sells for under $500
     (Sir, 17 Dec 2026): ticked by itself, and unticked again if the price
     goes to $500 or over. A tick changed by hand is left as it was set. */
  const EBAY_AUTO_UNDER = 500;
  const ebayAuto = useRef(false);
  useEffect(() => {
    if (!quick || merge || linkOf(form, "ebay").linked || !!pick.ebay !== ebayAuto.current) return;
    const want = ebayUsd > 0 && ebayUsd < EBAY_AUTO_UNDER;
    if (want !== ebayAuto.current) { ebayAuto.current = want; setPick(x => ({ ...x, ebay: want })); }
  }, [ebayUsd, pick.ebay]); // eslint-disable-line react-hooks/exhaustive-deps

  // What the piece cost us, from its stock card (an older listing may carry its own); 0 if unknown.
  /* No cost on a stock card (custom work, a piece with no card): it's worked
     out here instead, line by line — materials, making, packaging — and kept
     on the listing. A variant can carry its own cost over the top of it. */
  const card = form.linked_stock_id ? stock.find(x => x.id === form.linked_stock_id) : null;
  const cardUnit = String(card?.unit || "").toLowerCase();
  const cardCost = card && +card.costPrice && weightKg && weightKg !== weightKgIn && ["kg", "g", "gm"].includes(cardUnit)
    ? Math.round(+card.costPrice * weightKg * (cardUnit === "kg" ? 1 : 1000))
    : +form._stockCost || 0;
  const [pbwCost, setPbwCost] = useState(0);
  const [costLines, setCostLines] = useState(() => {
    const saved = form.price_calc?.cost_lines;
    if (Array.isArray(saved) && saved.length) return saved.map(l => ({ ...l }));
    return [{ id: "c1", label: "", amt: +form.price_calc?.cost ? String(form.price_calc.cost) : "" }];
  });
  const calcCost = costLines.reduce((n, l) => n + (+l.amt || 0), 0);
  // No stock card and nothing added up below: the cost typed in the price card.
  const cost = cardCost || calcCost || pbwCost;
  const optCost = o => +o.cost || cost;
  /* Wholesale quotes a piece, a lot or a kilo — whichever the Wholesale tab is
     set to — so the cost put against it has to be the same quantity. */
  const tradeUnit = String(form._tradeUnit || "").toLowerCase();
  const tradeCost = tradeUnit === "kg" ? (+form._costPerKg || 0)
    : tradeUnit === "lot" ? (+form._lotCost || 0)
    : cost;
  const tradeBasis = tradeUnit === "kg" ? "a kilo" : tradeUnit === "lot" ? "the lot" : "a piece";
  /* What shipping it to a US buyer should cost us, from what our past parcels
     cost at this weight (the piece plus about 300 g of packing). Ours to pay:
     Etsy ships free in the US over $35, and the sites and eBay price it in. */
  const shipEst = useMemo(() => {
    if (!weightKg) return null;
    const rec = recommendCarriers(orders, stock, { id: "_price", ship_country: "US", parcel_weight_kg: weightKg + 0.3 });
    const pick = laneBest(rec) || rec?.options?.[rec.options.length - 1];
    /* Never under the going rate (Sir, 17 Dec 2026): about ₹1,000 a kilo to
       the US, billed by the half kilo, so 1.3 kg packed is ₹1,500. The past
       parcels are mostly light ones, and their middle cost put a 1.3 kg
       piece at ₹618. They still count when they come out higher. */
    // No parcel to the US goes for under ₹700, however light.
    const rule = Math.max(SHIP_MIN, Math.ceil((weightKg + 0.3) * 2) / 2 * SHIP_PER_KG);
    if (pick && pick.expected >= rule) return { cost: pick.expected, carrier: pick.label || carrierLabel(pick.key), basis: pick.basis };
    return { cost: rule, carrier: "", basis: rule === SHIP_MIN ? `the least a US parcel costs` : `₹${SHIP_PER_KG.toLocaleString("en-IN")} a kg, billed by the half kilo` };
  }, [orders, stock, weightKg]);
  const [shipTyped, setShipTyped] = useState("");
  const ship = shipTyped !== "" ? +shipTyped || 0 : shipEst?.cost || 0;
  // Within India a parcel costs far less: from our past domestic parcels, else a courier's usual rate.
  const shipInEst = useMemo(() => {
    const rec = recommendCarriers(orders, stock, { id: "_price_in", ship_country: "IN", parcel_weight_kg: (weightKg || .5) + 0.3 });
    const pick = laneBest(rec);
    if (pick) return { cost: pick.expected, carrier: pick.label || carrierLabel(pick.key), basis: pick.basis };
    return { cost: Math.round(80 + 70 * Math.ceil((weightKg || .5) + .3)), carrier: "a domestic courier", basis: "usual rate" };
  }, [orders, stock, weightKg]);
  const [shipInTyped, setShipInTyped] = useState("");
  const shipIn = shipInTyped !== "" ? +shipInTyped || 0 : shipInEst.cost;
  /* Customer pays → platform fees → shipping → cost → profit, all in rupees.
     eBay charges its fee on the whole order, US sales tax included; Etsy
     only on the price. */
  /* What the buyer puts toward the freight, per channel.

     Every channel we sell on carries a shipping profile with a threshold: over
     it the postage is free and ours to absorb, under it the buyer is charged a
     flat rate we collect. Counting the postage as ours in both cases understated
     every sale below the threshold — a Rs 3,000 Etsy order read as losing Rs 600
     the buyer had in fact already paid.

     The threshold is set in dollars and the money arrives in rupees, so the two
     are put on the same footing before being compared rather than after.

     Known limits: the threshold is a CART threshold and this screen can only see
     one piece, so a buyer who adds a second item may cross it and pay nothing —
     the figure here is the single-item case. eBay is left as ours to pay until
     its profile is set. */
  const ETSY_SHIP = { free_usd: 35, rate_inr: 800 };   // until Store → Settings says otherwise
  const regions = s?.shipping?.regions || [];
  const usRegion = regions.find(r => (r.countries || []).includes("US"))
    || regions.find(r => (r.countries || []).includes("*"));

  const shipRule = pkey => {
    if (isEtsyKey(pkey)) return {
      rateInr: +s?.etsy_shipping?.rate_inr || ETSY_SHIP.rate_inr,
      freeUsd: s?.etsy_shipping?.free_over_usd ?? ETSY_SHIP.free_usd, set: true };
    if (pkey === "store") return {
      rateInr: (+usRegion?.rate || 0) * rate, freeUsd: +usRegion?.free_over || 0,
      set: !!(+usRegion?.rate || +usRegion?.free_over) };
    if (pkey === "store_in") return {
      rateInr: +s?.india_shipping?.rate || 0, freeUsd: (+s?.india_shipping?.free_over || 0) / rate,
      set: !!(+s?.india_shipping?.rate || +s?.india_shipping?.free_over) };
    // eBay: what the buyer pays for shipping, set on the eBay step (US $, 0 = free).
    if (pkey === "ebay") return { rateInr: (+form.shippingCost || 0) * rate, freeUsd: 0, set: +form.shippingCost > 0 };
    return null;   // trade bills freight separately
  };
  const shipUnset = pkey => { const r = shipRule(pkey); return r ? !r.set : false; };

  const money4 = (pkey, paid, cur, pieceCost = cost) => {
    if (!paid) return null;
    const gross = paid * (cur === "$" ? rate : 1);
    const shipping = pkey === "trade" ? 0 : pkey === "store_in" ? shipIn : ship;
    const r = shipRule(pkey);
    // Both sides into dollars, so a rupee price meets a dollar threshold squarely.
    const paidUsd = cur === "$" ? paid : paid / (rate || 1);
    const freeShip = !!(r && r.freeUsd > 0 && paidUsd >= r.freeUsd);
    const shipPaid = !r || !r.set ? 0 : freeShip ? 0 : r.rateInr;
    /* Etsy takes its cut of the postage as well as the price — the buyer paying
       Rs 800 toward shipping is Rs 800 more that Etsy charges its fee on, so
       crediting the postage without widening the fee base would overstate it. */
    // eBay charges its fee on the whole order: price plus shipping, tax included.
    const feeBase = pkey === "ebay" ? (gross + shipPaid) * (1 + (now.tax || 0))
      : isEtsyKey(pkey) ? gross + shipPaid : gross;
    const fees = feeBase * FEES[pkey];
    // A sale within India owes 0.25% GST on stones (HSN 7103), inside the price; exports carry none.
    const gst = pkey === "store_in" ? gross * .0025 / 1.0025 : 0;
    return { gross, fees, shipping, shipPaid, gst, pieceCost,
      freeShip,
      profit: gross + shipPaid - fees - shipping - gst - pieceCost,
      onTax: pkey === "ebay" && now.tax > 0, onShip: (isEtsyKey(pkey) || pkey === "ebay") && shipPaid > 0 };
  };
  const chosen = CHANNELS.filter(c => pick[c.key]);
  // Does any of them already hold this piece — live or as a draft?
  const anyLinked = chosen.some(c => linkOf(form, c.key).linked);
  // Where → the piece → prices → a page for each platform picked → publish.
  const pieceReady = !(chosen.some(c => c.key !== "trade") && !noStock && (!form._loc || !form.linked_stock_id));
  const short = quick && !allSteps && chosen.length > 0 && pieceReady;
  const STEPS = mergeOn ? [["photos", "Photos"], ["merge", "Update"]]
    : short ? [["price", "Price"], ["list", "Publish"]]
    : [["where", "Where"], ["piece", "The piece"], ...(research ? [["research", "Research"]] : []), ["price", "Price"],
    ...(renderPlatform ? chosen.map(c => [c.key, c.key === "store" ? "Retail" : c.label]) : []), ["list", "Publish"]];
  const at = Math.max(0, STEPS.findIndex(x => x[0] === step));
  /* Etsy, eBay and Earth Editions sell the actual piece, so it has to be
     findable and tied to its stock card; wholesale alone doesn't. */
  const retail = chosen.some(c => c.key !== "trade");
  // The exception covers pieces that aren't on a shelf at all (custom, made to
  // order, consignment) — so it waives the location along with the card.
  const pieceMissing = retail && !noStock ? [!form._loc && "where it's stored", !form.linked_stock_id && "its stock card"].filter(Boolean) : [];
  /* The simple price screen (a piece coming from Photos, one price, no variants):
     Next waits for a price, and for one that doesn't lose money when the cost
     is known. The full working, opened, lifts that: whoever opens it knows why. */
  /* A reshoot (merge) whose price is changed through "all steps" gets the
     same simple screen and slider (Sir, 21 Dec 2026), not the old working. */
  const simple = quick && vi < 0 && (merge ? allSteps : !allSteps);
  const simpleKeep = simple && etsyPays ? Math.round(money4("etsy", etsyPays, "₹")?.profit || 0) : 0;
  const priceStop = simple && !showWork && chosen.length > 0 ? (!etsyPrice ? "Pick a price first" : cost > 0 && simpleKeep < 0 ? "We lose money at this price" : "") : "";
  /* What other Etsy shops ask for pieces like it (Etsy's own search, no AI, no
     cost): looked up once when the simple price screen opens. */
  const mktAsked = useRef(false);
  useEffect(() => {
    if (!simple || step !== "price" || mktAsked.current || rs?.etsy || !(form.material || form.title)) return;
    mktAsked.current = true;
    if (DEMO_MODE && !window.__allowMarketInDemo) return;
    runResearch("etsy");
  }, [simple, step]); // eslint-disable-line react-hooks/exhaustive-deps
  /* The AI's opinion (Sir, 18 Dec 2026: "super smart"): one small call per
     piece, once the other shops' prices are in. It is handed everything the
     screen knows and answers with a price and a one-line reason; kept on the
     listing, so opening the piece again doesn't ask twice. */
  const aiAsked = useRef(false);
  useEffect(() => {
    if (!simple || step !== "price" || aiAsked.current || rs?.ai || rsBusy || !(rs?.etsy || rsErr)) return;
    aiAsked.current = true;
    if (DEMO_MODE && !window.__allowPriceAiInDemo) return;
    const row = c => ({ title: String(c.title || "").slice(0, 90), kg: +(+c.kg).toFixed(3), pays_inr: Math.round(c.price_etsy * (1 - sale / 100)), sold: !!c.sold,
      same_lot: !!form.linked_stock_id && c.linked_stock_id === form.linked_stock_id });
    fetch("/api/listing-manager", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "price_ai",
      piece: { title: form.title, stone: form.material, shape: form.shape, size: form.size, mm: [form.width, form.height, form.depth].filter(Boolean).join(" x "), unit: form.dim_unit || "mm", weight_kg: weightKg || 0, one_of_a_kind: form.type !== "repeatable" },
      cost_inr: cost || 0, shipping_inr: ship || 0, etsy_fee: FEES.etsy, usd_inr: rate,
      ours: comparables.filter(c => c.kg > 0 && c.price_etsy > 0).slice(0, 20).map(row),
      market: (rs?.etsy?.items || []).slice(0, 12).map(x => ({ title: String(x.title || "").slice(0, 110), price: x.price, currency: x.currency })) }) })
      .then(r => r.json()).then(d => { if (+d?.pays_inr > 0) setRs(x => ({ ...(x || {}), ai: { pays: Math.round(+d.pays_inr), reason: String(d.reason || "").slice(0, 220), at: new Date().toISOString() } })); })
      .catch(() => {});
  }, [simple, step, rsBusy, rs?.etsy, rsErr]); // eslint-disable-line react-hooks/exhaustive-deps
  const canNext = step === "photos" ? mg?.keep.length > 0 : step === "where" ? chosen.length > 0 : step === "piece" ? !pieceMissing.length : step === "price" ? !priceStop : true;

  // One platform at a time from the last step: publish it, then link to it live.
  const [one, setOne] = useState({});   // key → { busy, url, error }
  /* Publish sheet: every platform that would go on sale is ticked by hand,
     one by one, and starts unticked. "Publish all live" used to put every
     picked platform on sale at once, and the Etsy queue question it asked
     governed Etsy alone — so choosing "Add to the queue" put the piece on
     sale on eartheditions.co there and then (Rosetta Jasper, 16 Nov). */
  const [pubSheet, setPubSheet] = useState(null);   // null | { key → true }
  /* A piece not yet on sale asks instead: into the Etsy queue, or live now
     (a renewal just asks whether to). Resolves { now } to go ahead, null to stop. */
  const etsyGo = async key => {
    if (linkOf(form, key).status === "active") return { now: true };
    const pick = await chooseEtsyPublish(form, key);
    return pick ? { now: pick === "now" } : null;
  };
  /* Told to whoever opened the steps (Photos) the moment a publish starts, so
     the piece turns green there at once and not when the platform answers. */
  const sent = keys => { try { if (form?.id && keys.length) window.dispatchEvent(new CustomEvent("ng-listing-sent", { detail: { id: form.id, keys } })); } catch {} };
  const publishOne = async key => {
    let go = null;
    if (isEtsyKey(key) && !(go = await etsyGo(key))) return;
    setOne(x => ({ ...x, [key]: { busy: true } }));
    sent([key]);
    try {
      const out = await onPublishOne(pricesPatch(), key, { goLiveNow: !!go?.now });
      const url = typeof out === "string" ? out : out?.url;
      setOne(x => ({ ...x, [key]: { url: url || "", done: true, warning: out?.warning || "", queued: out?.queued || "" } }));
    } catch (e) { setOne(x => ({ ...x, [key]: { error: e.message || "Didn't publish" } })); }
  };
  // Every platform picked is live (published here, or already live) → the step is
  // done. Each publish already saved the listing, so Done just closes — no re-sync.
  const allLive = chosen.length > 0 && chosen.every(c => one[c.key]?.url || one[c.key]?.done || (linkOf(form, c.key).linked && linkOf(form, c.key).status === "active"));
  const pricesPatch = () => ({
      price_etsy: p.price_etsy,
      price_ebay: p.price_ebay || (pick.ebay && ebayUsd ? String(ebayUsd) : form.price_ebay || ""),
      price_store: p.price_store, price_store_inr: p.price_store_inr,
      price_trade: p.price_trade,
      ...mergeFields(),
      ...(p.weight ? { weight: p.weight } : {}),
      stock_exception: stockException(),
      ...variantsPatch(), ...costPatch(), ...(rs ? { price_research: rs } : {}), ...checkPatch(),
  });
  const apply = async (live, liveKeys = []) => {
    let go = null;
    // Only an Etsy shop ticked to go live is asked about (queue or now).
    const ek = ["etsy", "etsy_ee"].find(k => pick[k] && liveKeys.includes(k)) || null;
    if (live && ek && !(go = await etsyGo(ek))) return;
    const patch = {
      ...mergeFields(),
      stock_exception: stockException(),
      price_etsy: p.price_etsy,
      price_ebay: p.price_ebay || (pick.ebay && ebayUsd ? String(ebayUsd) : form.price_ebay || ""),
      price_store: p.price_store, price_store_inr: p.price_store_inr,
      price_trade: p.price_trade,
      ...(p.weight ? { weight: p.weight } : {}),
      ...variantsPatch(), ...costPatch(), ...(rs ? { price_research: rs } : {}), ...checkPatch(),
    };
    /* A platform it's already on but unticked here ("EarthEditions only",
       say) is left alone by this save. It used to be synced anyway, because
       a save updates everywhere the piece is linked. */
    const skipKeys = CHANNELS.filter(c => !pick[c.key] && linkOf(form, c.key).linked).map(c => c.key);
    askReview();
    if (live) sent(liveKeys);
    onApply(patch, Object.fromEntries(chosen.map(c => [c.key, true])), { live: live && liveKeys.length > 0, liveKeys: live ? liveKeys : [], skipKeys, etsyNow: !!go?.now });
  };

  /* The merge's own save: the photos, the video and what the listing lacked,
     and nothing else. Everywhere it already is takes the change; nowhere new
     is ticked, so nothing is listed or renewed. */
  const mergeNeeds = merge && form.type !== "repeatable" && !form._loc && !mergeFields().officeLocation && !mergeFields().linked_stock_id && !form.stock_exception;
  const applyMerge = next => {
    if (merging || !mg.keep.length || mergeNeeds) return;
    setMerging(true);
    setTimeout(() => setMerging(false), 12000);   // a save that was turned back leaves the button usable again
    if (next) onNext?.();
    // Earth Editions too, when ticked and it isn't on sale there: the one place a merge may add.
    const store = !!mg.store && !onStoreNow(form);
    // Renewed on Etsy only when ticked on the Update page (off by default): it costs Etsy's $0.20.
    const renewEtsy = !!mg.renew && etsyExpired(form);
    onApply(mergeFields(), store ? { store: true } : {}, { live: store, liveKeys: store ? ["store"] : [], skipKeys: [], renewEtsy, forcePhotos: true });
  };

  /* Save & close: stop here and carry on later. A merge keeps its ticks on the
     piece (nothing reaches the listing yet); a new listing saves what is typed
     to its ERP draft and lists it nowhere new. */
  /* A price set on the simple screen goes to Sir on Telegram to look over
     (he asked, 18 Dec 2026): once per price, never from the demo, and a
     failed message never holds up the save. */
  /* And it waits for him: the listing carries the price as "waiting" with the
     sums it was set on, which Photos lists for him to approve or change. His
     own prices wait too (the team prices from his profile as well). */
  const checkPatch = () => !simple || !etsyPrice || String(etsyPrice) === String(+form.price_etsy || "") ? {} : { price_check: {
    status: "waiting", at: new Date().toISOString(), listed: etsyPrice, pays: etsyPays, sale, cost, ship, keep: simpleKeep,
    ebay_usd: pick.ebay ? ebayUsd : 0, ee_usd: pick.store ? storeUsd : 0, india_inr: pick.store ? storeInr : 0,
    ai_pays: rs?.ai?.pays || 0, ai_reason: rs?.ai?.reason || "", rate } };
  const asked = useRef("");
  const askReview = () => {
    if (!simple || !etsyPrice || String(etsyPrice) === String(+form.price_etsy || "") || asked.current === String(etsyPrice)) return;
    asked.current = String(etsyPrice);
    if (DEMO_MODE && !window.__allowPriceAskInDemo) return;
    const like = comparables.filter(c => c.kg > 0 && c.price_etsy > 0 && weightKg > 0 && c.kg >= weightKg / 2 && c.kg <= weightKg * 2);
    fetch("/api/listing-manager", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "price_review",
      id: form.id || "", title: form.title || "", weight_kg: weightKg || 0, cost, ship, sale, listed: etsyPrice, pays: etsyPays, keep: simpleKeep,
      ebay_usd: pick.ebay ? ebayUsd : 0, ee_usd: pick.store ? storeUsd : 0, india_inr: pick.store ? storeInr : 0,
      market: (rs?.etsy?.items || []).length, market_usd: (() => { const v = (rs?.etsy?.items || []).map(x => (+x.price || 0) * (x.currency === "INR" ? 1 / rate : MKT_USD[x.currency] || 0)).filter(Boolean).sort((x, y) => x - y); return v.length ? [Math.round(v[0]), Math.round(v[Math.floor((v.length - 1) / 2)]), Math.round(v[v.length - 1])] : []; })(),
      lot: comparables.filter(c => c.kg > 0 && c.price_etsy > 0 && form.linked_stock_id && c.linked_stock_id === form.linked_stock_id).length,
      lot_rate: (() => { const v = comparables.filter(c => c.kg > 0 && c.price_etsy > 0 && form.linked_stock_id && c.linked_stock_id === form.linked_stock_id).map(c => c.price_etsy / c.kg).sort((x, y) => x - y); return v.length ? Math.round(v[Math.floor((v.length - 1) / 2)]) : 0; })(),
      similar: like.length, similar_rate: like.length ? Math.round(like.map(c => c.price_etsy / c.kg).sort((x, y) => x - y)[Math.floor((like.length - 1) / 2)]) : 0 }) }).catch(() => {});
  };
  const saveClose = () => {
    if (mergeOn) { merge.onPark?.(mg); onClose(); return; }
    askReview();
    onApply({ ...pricesPatch() }, {}, { live: false, liveKeys: [], skipKeys: [] });
  };

  const money = (field, cur, placeholder) => (
    <div style={{ display: "flex", alignItems: "baseline", gap: 4, borderBottom: `1.5px solid ${C.ink}`, minWidth: 0 }}>
      <span style={{ fontFamily: serif, fontSize: 24, color: C.inkMid }}>{cur}</span>
      <input type="number" min="0" inputMode="decimal" value={p[field]} placeholder={placeholder || "0"}
        onChange={e => setP(x => ({ ...x, [field]: e.target.value }))}
        style={{ flex: 1, minWidth: 0, width: "100%", border: 0, outline: "none", background: "transparent", fontFamily: serif, fontSize: 30, color: C.ink, padding: "2px 0" }} />
    </div>
  );
  const pays = (big, sub) => (
    <div style={{ textAlign: "right", flex: "none" }}>
      <div style={{ fontSize: 10.5, letterSpacing: ".16em", textTransform: "uppercase", color: C.inkFaint }}>Customer pays</div>
      <div style={{ fontFamily: serif, fontSize: 30, color: C.ink, lineHeight: 1.1 }}>{big}</div>
      {sub && <div style={{ fontSize: 11.5, color: C.inkMid, marginTop: 2 }}>{sub}</div>}
    </div>
  );
  /* Before a price is typed there is nothing to take fees from, but the cost
     and the postage are already known — and they are what a price is set
     against. So the sheet shows them, and the least a customer has to pay for
     this sale not to lose money: the first price, in steps of ₹10 or $1, whose
     profit is not below zero. Scanned rather than solved, because a price over
     the free-shipping line drops the postage the buyer pays. */
  const breakEven = (pkey, cur, pieceCost) => {
    const shipping = pkey === "trade" ? 0 : pkey === "store_in" ? shipIn : ship;
    const need = pieceCost + shipping;
    if (!need) return 0;
    const step = cur === "$" ? 1 : 10, top = (4 * need) / (cur === "$" ? rate || 1 : 1);
    for (let paid = step; paid <= top + step; paid += step) {
      if (money4(pkey, paid, cur, pieceCost).profit >= 0) return paid;
    }
    return 0;
  };
  const owed = (pkey, label, cur, pieceCost) => {
    const shipping = pkey === "trade" ? 0 : pkey === "store_in" ? shipIn : ship;
    if (!pieceCost && !shipping) return null;
    const even = breakEven(pkey, cur, pieceCost);
    const money = v => (cur === "$" ? usd(v) : inr(v));
    return (
      <div style={{ marginTop: 12, borderTop: `1px solid ${C.border}`, paddingTop: 8 }}>
        {label && <div style={{ fontSize: 11, color: C.inkFaint, marginBottom: 4 }}>{label}</div>}
        {[
          ...(pkey === "trade" ? [] : [[pkey === "store_in" ? "Shipping in India" : "Shipping", -shipping]]),
          [pkey === "trade" ? `Cost of ${tradeBasis}` : "Cost of the piece", -pieceCost],
        ].map(([k, v]) => (
          <div key={k} style={{ display: "flex", justifyContent: "space-between", fontSize: 13, color: C.inkMid, padding: "2px 0" }}>
            <span>{k}</span><span>{v ? `− ${inr(Math.abs(v))}` : "—"}</span>
          </div>
        ))}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", borderTop: `1px solid ${C.border}`, marginTop: 4, paddingTop: 6 }}>
          <span style={{ fontSize: 13, fontWeight: 800, color: C.ink }}>To break even{!pieceCost ? " · no cost entered" : ""}</span>
          <span style={{ fontFamily: serif, fontSize: 22, color: C.ink }}>
            {even ? money(even) : "—"}
            {isEtsyKey(pkey) && sale > 0 && even > 0 && <span style={{ fontFamily: "inherit", fontSize: 12, color: C.inkMid }}> · listed {inr(+listedFor(even))}</span>}
          </span>
        </div>
        <div style={{ fontSize: 11.5, color: C.inkFaint, marginTop: 2 }}>The least the customer pays to cover {FEES[pkey] ? "the fees, " : ""}{pkey === "trade" ? "" : "shipping and "}the piece. Type a price to see the profit.</div>
      </div>
    );
  };
  // The money under each platform: what's paid, what goes where, what's left.
  const sheet = (pkey, m, label, cur = "₹", pieceCost = cost) => !m ? owed(pkey, label, cur, pieceCost) : (
    <div style={{ marginTop: 12, borderTop: `1px solid ${C.border}`, paddingTop: 8 }}>
      {label && <div style={{ fontSize: 11, color: C.inkFaint, marginBottom: 4 }}>{label}</div>}
      {[
        ["Customer pays", m.gross, C.ink],
        ...(FEES[pkey] ? [[`${FEE_NAME[pkey]} · ${+(FEES[pkey] * 100).toFixed(2)}%${m.onTax && m.onShip ? " of price + shipping + tax" : m.onTax ? " of price + tax" : m.onShip ? " of price + shipping" : ""}`, -m.fees, C.inkMid]]
          : [["Paid by wire · no card fee", 0, C.inkFaint]]),
        ...(m.shipPaid ? [["Shipping the customer paid", m.shipPaid, C.inkMid]] : []),
        [(pkey === "trade" ? "Shipping · buyer pays freight"
          : pkey === "store_in" ? "Shipping in India" : "Shipping")
          + (m.freeShip ? " · free at this price, ours to pay" : ""), -m.shipping, C.inkMid],
        ...(m.gst ? [["GST · 0.25% (in the price)", -m.gst, C.inkMid]] : []),
        [pkey === "trade" ? `Cost of ${tradeBasis}` : "Cost of the piece", -m.pieceCost, C.inkMid],
      ].map(([k, v, col]) => (
        <div key={k} style={{ display: "flex", justifyContent: "space-between", fontSize: 13, color: col, padding: "2px 0" }}>
          <span>{k}</span><span>{v < 0 ? "− " : ""}{v ? inr(Math.abs(v)) : "—"}</span>
        </div>
      ))}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", borderTop: `1px solid ${C.border}`, marginTop: 4, paddingTop: 6 }}>
        <span style={{ fontSize: 13, fontWeight: 800, color: C.ink }}>Profit{!m.pieceCost ? " · no cost entered" : ""}</span>
        <span style={{ fontFamily: serif, fontSize: 24, color: m.profit >= 0 ? C.green : C.red }}>{m.profit < 0 ? "− " : ""}{inr(Math.abs(m.profit))}</span>
      </div>
    </div>
  );

  return (
    <div onMouseDown={e => e.target === e.currentTarget && onClose()} style={{ position: "fixed", inset: 0, zIndex: 400, background: "rgba(20,15,8,.5)", display: "flex", alignItems: "center", justifyContent: "center", visibility: "visible" }}>
      <div id="ls-box" style={{ background: C.bg, width: "100%", maxWidth: 560, maxHeight: "100%", height: innerWidth < 700 ? "100%" : "auto", overflowY: "auto", borderRadius: innerWidth < 700 ? 0 : 16, display: "flex", flexDirection: "column", boxShadow: "0 24px 80px rgba(0,0,0,.3)" }}>
        {/* steps */}
        <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "calc(14px + env(safe-area-inset-top)) 18px 12px", background: C.surface, borderBottom: `1px solid ${C.border}`, position: "sticky", top: 0, zIndex: 2 }}>
          {form.images?.[0] && typeof form.images[0] === "string" && <img src={form.images[0]} alt="" style={{ width: 34, height: 34, borderRadius: 7, objectFit: "cover" }} />}
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: "flex", gap: 4 }}>
              {STEPS.map(([k], i) => (
                <button key={k} type="button" onClick={() => i < at && setStep(k)} aria-label={STEPS[i][1]}
                  style={{ flex: 1, height: 14, border: "none", background: "none", padding: "5px 0", cursor: i < at ? "pointer" : "default" }}>
                  <div style={{ height: 3, borderRadius: 2, background: i <= at ? C.ink : C.border }} />
                </button>
              ))}
            </div>
            <div style={{ fontSize: 12, color: C.inkMid, marginTop: 2 }}><b style={{ color: C.ink }}>{STEPS[at][1]}</b> · {at + 1} of {STEPS.length}</div>
          </div>
          <button type="button" onClick={onClose} style={{ border: "none", background: "none", fontSize: 24, color: C.inkMid, cursor: "pointer" }}>×</button>
        </div>

        <div style={{ padding: 18, display: "flex", flexDirection: "column", gap: 12, flex: 1 }}>
          {mergeOn && step === "photos" && <MergePhotos form={form} merge={merge} mg={mg} setMg={setMg} />}
          {mergeOn && step === "merge" && <>
            <MergeConfirm form={form} merge={merge} mg={mg} setMg={setMg}
              places={CHANNELS.filter(c => linkOf(form, c.key).linked && !(c.key === "trade" && tradeRefOnly(form))).map(c => `${c.label}${linkOf(form, c.key).status === "active" ? "" : " (draft)"}`)} />
            {mergeNeeds && <div style={{ fontSize: 13, color: C.red }}>This listing has no shelf place or stock card, and the piece brings none. <button type="button" onClick={() => { setAllSteps(true); setStep("piece"); }} style={{ border: "none", background: "none", color: C.blue, fontWeight: 700, cursor: "pointer", padding: 0, fontSize: 13 }}>Set it on The piece</button></div>}
            <button type="button" onClick={() => { setAllSteps(true); setStep("price"); }} style={{ alignSelf: "flex-start", border: "none", background: "none", color: C.inkMid, fontSize: 12, textDecoration: "underline", cursor: "pointer", padding: 0 }}>Change its price or text too: all steps</button>
          </>}

          {step === "piece" && <>
            <div style={{ fontFamily: serif, fontSize: 28, color: C.ink }}>The piece</div>
            {renderWhere && renderWhere()}
            {pieceMissing.length > 0 && <div style={{ fontSize: 13, color: C.red }}>Etsy, eBay and Earth Editions need {pieceMissing.join(" and ")} before it can go on.</div>}
            {retail && !form.linked_stock_id && (
              <div style={{ display: "flex", flexDirection: "column", gap: 8, padding: "10px 12px", borderRadius: 10, border: `1px solid ${noStock ? C.amber : C.border}`, background: noStock ? C.amberBg : "transparent" }}>
                <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13.5, fontWeight: 700, color: C.ink, cursor: "pointer" }}>
                  <input type="checkbox" checked={noStock} onChange={e => setNoStock(e.target.checked)} style={{ width: 16, height: 16, margin: 0 }} />
                  Exception: no stock card or shelf for this piece
                </label>
                {noStock && <input value={noStockWhy} onChange={e => setNoStockWhy(e.target.value)} placeholder="Why? e.g. custom / made to order, sample, consignment (optional)"
                  style={{ border: `1px solid ${C.border}`, borderRadius: 8, padding: "8px 10px", fontSize: 13, background: C.surface, color: C.ink }} />}
              </div>
            )}
          </>}

          {renderPlatform && chosen.some(c => c.key === step) && <>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <div style={{ fontFamily: serif, fontSize: 28, color: C.ink, flex: 1 }}>{STEPS[at][1]}</div>
              {step !== "trade" && onAI && <button type="button" onClick={() => onAI(step)} disabled={aiBusy || !form.title}
                style={{ padding: "9px 14px", borderRadius: 10, border: "none", background: C.gold, color: "#fff", fontWeight: 800, fontSize: 13, cursor: aiBusy ? "wait" : "pointer", opacity: form.title ? 1 : .5 }}>
                {aiBusy ? "Filling…" : "✨ Fill with AI"}</button>}
            </div>
            {step !== "trade" && <div style={{ fontSize: 12, color: C.inkMid, marginTop: -4 }}>AI fills the title, description, tags, stone, shape, origin and section from what's there — only the empty ones.</div>}
            {renderPlatform(step)}
          </>}

          {step === "where" && <>
            <div style={{ fontFamily: serif, fontSize: 28, color: C.ink }}>Where should it go?</div>
            {/* One piece goes on one Etsy shop: Atyahara for one-of-a-kind,
                EarthEditions for repeatables. Both ticked is nearly always a slip. */}
            {pick.etsy && pick.etsy_ee && (
              <div style={{ background: C.amberBg, border: `1.5px solid ${C.amber}`, borderRadius: 12, padding: "12px 14px", fontSize: 13.5, color: C.ink, lineHeight: 1.45 }}>
                <b>⚠ Both Etsy shops are ticked.</b> A piece normally goes on one: {form.type === "repeatable" ? "this is a repeatable, so EarthEditions" : "this is one of a kind, so Atyahara"}.
                <div style={{ display: "flex", gap: 8, marginTop: 9, flexWrap: "wrap" }}>
                  <button type="button" onClick={() => setPick(x => ({ ...x, etsy_ee: false }))}
                    style={{ padding: "7px 12px", borderRadius: 8, border: `1px solid ${C.border}`, background: form.type === "repeatable" ? "#fff" : C.ink, color: form.type === "repeatable" ? C.ink : "#fff", fontWeight: 700, fontSize: 12.5, cursor: "pointer" }}>Atyahara only</button>
                  <button type="button" onClick={() => setPick(x => ({ ...x, etsy: false }))}
                    style={{ padding: "7px 12px", borderRadius: 8, border: `1px solid ${C.border}`, background: form.type === "repeatable" ? C.ink : "#fff", color: form.type === "repeatable" ? "#fff" : C.ink, fontWeight: 700, fontSize: 12.5, cursor: "pointer" }}>EarthEditions only</button>
                  <span style={{ fontSize: 12, color: C.inkMid, alignSelf: "center" }}>or leave both if you mean it</span>
                </div>
              </div>
            )}
            {CHANNELS.map(c => {
              const ln = linkOf(form, c.key);
              const on = !!pick[c.key];
              const clash = on && pick.etsy && pick.etsy_ee && (c.key === "etsy" || c.key === "etsy_ee");
              return (<Fragment key={c.key}>
                <div role="button" tabIndex={0} onClick={() => setPick(x => ({ ...x, [c.key]: !x[c.key] }))}
                  onKeyDown={e => { if (e.key === " " || e.key === "Enter") { e.preventDefault(); setPick(x => ({ ...x, [c.key]: !x[c.key] })); } }}
                  style={{ display: "flex", alignItems: "center", gap: 14, textAlign: "left", background: clash ? C.amberBg : C.surface, border: `${clash ? 2 : 1.5}px solid ${clash ? C.amber : on ? C.ink : C.border}`, borderRadius: 12, padding: "14px 16px", cursor: "pointer", WebkitTapHighlightColor: "transparent" }}>
                  <span style={{ width: 22, height: 22, borderRadius: 6, border: `1.5px solid ${on ? C.ink : C.borderHi}`, background: on ? C.ink : "transparent", color: "#fff", fontSize: 14, display: "flex", alignItems: "center", justifyContent: "center", flex: "none" }}>{on ? "✓" : ""}</span>
                  <span style={{ flex: 1 }}>
                    <span style={{ display: "block", fontSize: 16, fontWeight: 700, color: C.ink }}>{c.label}</span>
                    <span style={{ display: "block", fontSize: 12, color: C.inkMid }}>{PLACE[c.key]}</span>
                  </span>
                  {ln.linked && <span style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 6, flex: "none" }}>
                    <span style={{ fontSize: 11, fontWeight: 800, color: ln.status === "active" ? C.green : ln.status === "expired" || ln.status === "missing" ? C.red : C.amber }}>{statusShort(ln.status)}</span>
                    <span style={{ display: "flex", gap: 6 }} onClick={e => e.stopPropagation()}>
                      {(ln.live || ln.admin) && <a href={ln.live || ln.admin} target="_blank" rel="noreferrer"
                        style={{ fontSize: 12, fontWeight: 700, color: C.ink, textDecoration: "none", border: `1px solid ${C.border}`, borderRadius: 7, padding: "4px 9px", background: "#fff" }}>View ↗</a>}
                      {onUnhide && c.key === "store" && ln.status === "hidden" && <button type="button" disabled={!!removing}
                        onClick={async () => {
                          setRemoving(`show-${c.key}`);
                          try { await onUnhide(c.key); setPick(x => ({ ...x, [c.key]: true })); } catch (e) { alert(e.message); }
                          setRemoving("");
                        }}
                        style={{ fontSize: 12, fontWeight: 700, color: C.green, border: `1px solid ${C.border}`, borderRadius: 7, padding: "4px 9px", background: "#fff", cursor: removing ? "wait" : "pointer" }}>
                        {removing === `show-${c.key}` ? "Unhiding…" : "Unhide"}</button>}
                      {onRemove && !ln.ref && ln.status !== "hidden" && <button type="button" disabled={!!removing}
                        onClick={async () => {
                          if (!confirm(`Remove "${form.title || "this piece"}" from ${c.label}?`)) return;
                          setRemoving(c.key);
                          try { await onRemove(c.key); setPick(x => ({ ...x, [c.key]: false })); } catch (e) { alert(e.message); }
                          setRemoving("");
                        }}
                        style={{ fontSize: 12, fontWeight: 700, color: C.red, border: `1px solid ${C.border}`, borderRadius: 7, padding: "4px 9px", background: "#fff", cursor: removing ? "wait" : "pointer" }}>
                        {removing === c.key ? "Removing…" : "Remove"}</button>}
                      {onUnlink && <button type="button" title="Forget the link here — the listing on the platform stays as it is"
                        onClick={() => { if (confirm(`Unlink ${c.label}? The listing there stays as it is; this piece just stops updating it.`)) { onUnlink(c.key); setPick(x => ({ ...x, [c.key]: false })); } }}
                        style={{ fontSize: 12, fontWeight: 700, color: C.inkMid, border: `1px solid ${C.border}`, borderRadius: 7, padding: "4px 9px", background: "#fff", cursor: "pointer" }}>Unlink</button>}
                    </span>
                  </span>}
                  {!ln.linked && renderLink && <span onClick={e => e.stopPropagation()} style={{ flex: "none" }}>
                    <button type="button" onClick={() => setLinking(linking === c.key ? "" : c.key)}
                      style={{ fontSize: 12, fontWeight: 700, color: C.ink, border: `1px solid ${C.border}`, borderRadius: 7, padding: "4px 9px", background: linking === c.key ? C.bg : "#fff", cursor: "pointer" }}>
                      {linking === c.key ? "Cancel" : "Link existing"}</button>
                  </span>}
                </div>
                {linking === c.key && !ln.linked && renderLink(c.key, () => setLinking(""))}
              </Fragment>
              );
            })}
          </>}

          {step === "research" && <>
            <div style={{ fontFamily: serif, fontSize: 28, color: C.ink }}>Price research</div>
            <div style={{ fontSize: 13.5, color: C.inkMid, lineHeight: 1.5 }}>What pieces like this sell for elsewhere — only when you ask. Tap <b>Next</b> to skip.</div>
            <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
              <button type="button" disabled={!!rsBusy} onClick={() => runResearch("etsy")} style={{ padding: "11px 16px", borderRadius: 10, border: "none", background: C.ink, color: "#FAF0DC", fontWeight: 800, fontSize: 14, cursor: "pointer", opacity: rsBusy ? .5 : 1 }}>
                {rsBusy === "etsy" ? "Searching Etsy…" : rs?.etsy ? "↻ Search Etsy again" : "Search Etsy"} <span style={{ fontWeight: 500, opacity: .75 }}>· free</span></button>
              <button type="button" disabled={!!rsBusy} onClick={() => runResearch("web")} style={{ padding: "11px 16px", borderRadius: 10, border: `1px solid ${C.border}`, background: C.surface, color: C.ink, fontWeight: 800, fontSize: 14, cursor: "pointer", opacity: rsBusy ? .5 : 1 }}>
                {rsBusy === "web" ? "Searching the web… (up to a minute)" : rs?.web ? "↻ Search the web again" : "Search the web"} <span style={{ fontWeight: 500, color: C.inkMid }}>· uses AI</span></button>
            </div>
            {rsErr && <div style={{ fontSize: 13, color: C.red }}>⚠️ {rsErr}</div>}
            {["etsy", "web"].filter(k => rs?.[k]).map(k => {
              const FX = { USD: rate, INR: 1, GBP: rate * 1.27, EUR: rate * 1.08, CAD: rate * .73, AUD: rate * .66 };
              const items = rs[k].items || [];
              const inInr = x => FX[x.currency] ? x.price * FX[x.currency] : 0;
              const ps = items.map(inInr).filter(Boolean).sort((a, b) => a - b);
              const mid = ps.length ? ps[Math.floor(ps.length / 2)] : 0;
              return (
                <Box key={k}>
                  <div style={{ display: "flex", alignItems: "baseline", gap: 10, marginBottom: 6 }}>
                    <div style={{ flex: 1, fontSize: 12, fontWeight: 800, color: C.ink }}>{k === "etsy" ? "On Etsy" : "Around the web"} · {items.length}</div>
                    {ps.length > 1 && <div style={{ fontSize: 12, color: C.inkMid }}>{inr(ps[0])} – {inr(ps[ps.length - 1])} · middle <b style={{ color: C.ink }}>{inr(mid)}</b> ≈ {usd(Math.round(mid / rate))}</div>}
                  </div>
                  {!items.length && <div style={{ fontSize: 13, color: C.inkMid }}>Nothing close turned up.</div>}
                  {items.map(x => {
                    const r = inInr(x);
                    return (
                      <div key={x.id || x.url} style={{ display: "flex", gap: 12, padding: "10px 0", borderTop: `1px solid ${C.border}` }}>
                        {x.image ? <img src={x.image} alt="" style={{ width: 64, height: 64, objectFit: "cover", borderRadius: 8, flex: "none", background: C.card }} />
                          : <div style={{ width: 64, height: 64, borderRadius: 8, flex: "none", background: C.card, display: "grid", placeItems: "center", color: C.inkFaint, fontSize: 11 }}>{x.where?.slice(0, 10) || "web"}</div>}
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <a href={x.url} target="_blank" rel="noreferrer" style={{ fontSize: 13.5, fontWeight: 700, color: C.ink, textDecoration: "none", display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden" }}>{x.title} ↗</a>
                          <div style={{ fontSize: 12, color: C.inkMid, marginTop: 3, lineHeight: 1.45 }}>{x.where ? <b>{x.where}</b> : null}{x.where && x.note ? " · " : ""}{x.note}</div>
                        </div>
                        <div style={{ textAlign: "right", flex: "none" }}>
                          <div style={{ fontFamily: serif, fontSize: 20, color: C.ink }}>{r ? inr(r) : x.price ? `${x.price} ${x.currency}` : "—"}</div>
                          {r > 0 && x.currency !== "INR" && <div style={{ fontSize: 11, color: C.inkFaint }}>{x.price.toLocaleString()} {x.currency}</div>}
                          {r > 0 && vi < 0 && pickEtsy && <button type="button" onClick={() => setP(v => ({ ...v, price_etsy: listedFor(Math.round(r)) }))}
                            style={{ marginTop: 4, border: `1px solid ${C.border}`, background: "transparent", borderRadius: 6, padding: "3px 8px", fontSize: 11, fontWeight: 700, color: C.ink, cursor: "pointer" }}>Match on Etsy</button>}
                        </div>
                      </div>
                    );
                  })}
                  <div style={{ fontSize: 11, color: C.inkFaint, marginTop: 6 }}>Found {new Date(rs[k].at).toLocaleString()} · kept on this listing{k === "etsy" ? " · listed prices, before any sale they're running" : ""}</div>
                </Box>
              );
            })}
          </>}
          {step === "price" && <>
            {!simple && <div style={{ fontFamily: serif, fontSize: 28, color: C.ink }}>Prices</div>}
            {quick && !allSteps && (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
                <span style={{ fontSize: 12, fontWeight: 700, color: C.inkMid }}>Goes on</span>
                {CHANNELS.map(c => {
                  const on = !!pick[c.key];
                  return <button key={c.key} type="button" aria-pressed={on} onClick={() => setPick(x => ({ ...x, [c.key]: !x[c.key] }))}
                    style={{ fontSize: 12.5, fontWeight: 700, borderRadius: 20, padding: "5px 11px", cursor: "pointer", border: `1.5px solid ${on ? c.color : C.border}`, background: on ? c.color : C.surface, color: on ? "#fff" : C.inkMid }}>{on ? "✓ " : ""}{c.key === "etsy_ee" ? "Etsy · EE" : c.label}</button>;
                })}
                <button type="button" onClick={() => { setAllSteps(true); setStep("where"); }} style={{ marginLeft: "auto", fontSize: 12, background: "none", border: "none", color: C.inkMid, textDecoration: "underline", cursor: "pointer", padding: 0 }}>All steps</button>
              </div>
            )}
            {!chosen.length && <div style={{ color: C.inkMid, fontSize: 14 }}>Pick where it goes first.</div>}
            {/* The simple price (pieces coming from Photos): one question, three ready
                answers. The person listing is not the person who knows the fees, so
                the screen does the sum and says in plain words what we keep; the full
                working is still there behind a link. */}
            {simple && chosen.length > 0 && (() => {
              /* Our own Etsy prices for the same stone lead: what similar pieces
                 are listed at for their weight, low / middle / high. With none to
                 go by, 3, 4 and 5 times the cost as before. A price that loses
                 money is never offered. */
              const like = comparables.filter(c => c.kg > 0 && c.price_etsy > 0);
              const near = like.filter(c => weightKg > 0 && c.kg >= weightKg / 2 && c.kg <= weightKg * 2);
              const pool = near.filter(c => c.sameShape).length >= 2 ? near.filter(c => c.sameShape) : near.length >= 2 ? near : [];
              const rates = pool.map(c => c.price_etsy / c.kg).sort((x, y) => x - y);
              const at = q => rates[Math.min(rates.length - 1, Math.max(0, Math.round(q * (rates.length - 1))))];
              const mid = rates.length ? at(.5) : 0;
              const byEtsy = mid > 0 && weightKg > 0;
              /* Other shops first (Sir, 18 Dec 2026): pieces of about our size when
                 their titles give one, else by weight, else all that came back.
                 Their price is what a buyer pays, so ours is listed above it by the sale. */
              const ourMm = Math.max(...[form.width, form.height, form.depth].map(v => (+v || 0) * (form.dim_unit === "cm" ? 10 : form.dim_unit === "in" ? 25.4 : 1)), titleMm(form.size), 0);
              const mk = (rs?.etsy?.items || []).map(x => ({ inr: (+x.price || 0) * (x.currency === "INR" ? 1 : (MKT_USD[x.currency] || 0) * rate), mm: titleMm(x.title), kg: titleKg(x.title) })).filter(x => x.inr > 0);
              const q = (arr, f) => { const v = [...arr].sort((x, y) => x - y); return v[Math.round(f * (v.length - 1))]; };
              const sized = ourMm ? mk.filter(x => x.mm && x.mm >= ourMm * .6 && x.mm <= ourMm * 1.6) : [];
              const weighed = weightKg ? mk.filter(x => x.kg >= weightKg / 2 && x.kg <= weightKg * 2) : [];
              let mkPaid = [], mkNote = "";
              if (sized.length >= 3) { const v = sized.map(x => x.inr); mkPaid = [q(v, .25), q(v, .5), q(v, .75)]; mkNote = `${sized.length} pieces about this size in other Etsy shops sell for ${inr(q(v, 0))} to ${inr(q(v, 1))}.`; }
              else if (weighed.length >= 3) { const v = weighed.map(x => x.inr / x.kg); mkPaid = [q(v, .25), q(v, .5), q(v, .75)].map(r => r * weightKg); mkNote = `${weighed.length} pieces of about this weight in other Etsy shops sell at about ${inr(q(v, .5))} a kilo.`; }
              else if (mk.length >= 3) { const v = mk.map(x => x.inr); mkPaid = [q(v, .25), q(v, .5), q(v, .75)]; mkNote = `${mk.length} similar pieces in other Etsy shops sell for ${inr(q(v, 0))} to ${inr(q(v, 1))} (sizes not known, so a rough guide).`; }
              /* Everything we know about what it should sell for, each as "what the
                 customer pays" for this piece (Sir, 18 Dec 2026): the same lot's
                 pieces he has already priced count most, then the same vendor's,
                 then our own Etsy pieces of about this weight and other shops'.
                 The middle of each group is used, so one odd price doesn't drag it. */
              const off = 1 - sale / 100, perKg = arr => q(arr.map(c => c.price_etsy / c.kg), .5) * off;
              const vendorOf = id => { const k = stock.find(x => x.id === id); return k ? String(k.vendorId || k.vendor || "").toLowerCase() : ""; };
              const myVendor = vendorOf(form.linked_stock_id);
              const lot = weightKg > 0 && form.linked_stock_id ? like.filter(c => c.linked_stock_id === form.linked_stock_id) : [];
              const ven = weightKg > 0 && myVendor ? like.filter(c => !lot.includes(c) && vendorOf(c.linked_stock_id) === myVendor) : [];
              const venNear = ven.filter(c => c.kg >= weightKg / 2 && c.kg <= weightKg * 2);
              const signals = [
                lot.length && { key: "lot", label: `Same lot (${lot.length} priced)`, paid: perKg(lot) * weightKg, w: 5, color: "#7A3FB0" },
                ven.length && { key: "ven", label: "Same vendor", paid: perKg(venNear.length ? venNear : ven) * weightKg, w: 3, color: "#B0611A" },
                byEtsy && { key: "own", label: "Our Etsy", paid: mid * off * weightKg, w: 2, color: "#F1641E" },
                mkPaid.length && { key: "mkt", label: "Other shops", paid: mkPaid[1], w: 2, color: "#2B6CB0" },
                rs?.ai?.pays > 0 && { key: "ai", label: "AI", paid: rs.ai.pays, w: 3, color: "#0F766E" },
              ].filter(Boolean);
              const costPaid = cost > 0 ? (cost * 4 + ship) / (1 - FEES.etsy) : 0;
              const evenAt = cost > 0 ? breakEven("etsy", "₹", cost) : 0;
              const nice = v => { const u = v >= 20000 ? 500 : v >= 2000 ? 50 : 10; return Math.round(v / u) * u; };
              let suggest = signals.length ? signals.reduce((t, x) => t + x.paid * x.w, 0) / signals.reduce((t, x) => t + x.w, 0) : costPaid;
              const lifted = evenAt > 0 && suggest > 0 && suggest < evenAt * 1.15;
              if (lifted) suggest = evenAt * 1.15;
              suggest = nice(suggest);
              const marks = [
                evenAt > 0 && { key: "even", label: "No profit below", paid: evenAt, color: C.red },
                ...signals.map(x => ({ ...x, paid: nice(x.paid) })),
                !signals.length && costPaid > 0 && { key: "cost", label: "4× cost + posting", paid: nice(costPaid), color: C.inkMid },
                suggest > 0 && { key: "sug", label: "Suggested", paid: suggest, color: C.green },
              ].filter(Boolean);
              const all = marks.map(x => x.paid), lo = all.length ? nice(Math.min(...all) * .6) : 0, hi = all.length ? nice(Math.max(...all) * 1.5) : 0;
              const pos = v => Math.max(0, Math.min(100, (v - lo) / ((hi - lo) || 1) * 100));
              const why = signals.length
                ? `Suggested from ${signals.map(x => x.label.replace(/^(Same|Other|Our)/, w => w.toLowerCase())).join(", ")}${lifted ? ", raised so we still make money" : ""}.`
                : costPaid ? "Nothing similar to go by yet, so the suggestion is 4 times the cost plus posting and fees." : "";
              const payTo = v => { setTypedPay(""); setListed(+v ? +listedFor(+v) : 0); };
              const setListed = v => setP(x => ({ ...x, price_etsy: v ? String(v) : "", ...ruled(v), price_ebay: "" }));
              const even = cost > 0 ? breakEven("etsy", "₹", cost) : 0;
              const big = { fontFamily: serif, fontSize: 26, color: C.ink, lineHeight: 1.1 };
              return (
                <Box style={{ padding: "16px 16px 18px" }}>
                  <div style={{ fontFamily: serif, fontSize: 24, color: C.ink }}>What should the customer pay?</div>
                  {cardCost > 0
                    ? <div style={{ fontSize: 13.5, color: C.inkMid, marginTop: 4, lineHeight: 1.5 }}>It cost us <b style={{ color: C.ink }}>{inr(cost)}</b>{ship ? <>. Posting it to the US costs about <b style={{ color: C.ink }}>{inr(ship)}</b></> : ""}.</div>
                    : <label style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 10, background: C.amberBg, border: `1.5px solid ${C.amber}`, borderRadius: 10, padding: "10px 12px", flexWrap: "wrap" }}>
                        <span style={{ fontSize: 14, fontWeight: 800, color: C.ink, flex: 1, minWidth: 150 }}>First: what did we pay for this piece?</span>
                        <span style={{ fontSize: 18, color: C.inkMid }}>₹</span>
                        <input inputMode="numeric" value={calcCost || ""} placeholder="0" onChange={e => { const v = e.target.value.replace(/[^\d]/g, ""); setCostLines([{ id: "c1", label: "The piece", amt: v }]); }}
                          style={{ width: 120, border: `1px solid ${C.border}`, borderRadius: 9, padding: "10px 10px", fontSize: 18, fontFamily: "inherit", background: C.surface, color: C.ink }} />
                      </label>}
                  {rsBusy === "etsy" && <div style={{ fontSize: 12.5, color: C.inkMid, marginTop: 10 }}>Checking what other Etsy shops ask for pieces like it…</div>}
                  {suggest > 0 && <>
                    <div style={{ display: "flex", alignItems: "baseline", gap: 10, marginTop: 14, flexWrap: "wrap" }}>
                      <span style={{ fontFamily: serif, fontSize: 34, color: C.ink, lineHeight: 1 }}>{inr(etsyPays || suggest)}</span>
                      {!etsyPays
                        ? <button type="button" onClick={() => payTo(suggest)} style={{ marginLeft: "auto", padding: "11px 16px", borderRadius: 10, border: "none", background: C.green, color: "#fff", fontWeight: 800, fontSize: 14, cursor: "pointer", fontFamily: "inherit" }}>Use the suggested price</button>
                        : etsyPays !== suggest && <button type="button" onClick={() => payTo(suggest)} style={{ marginLeft: "auto", background: "none", border: "none", padding: 0, fontSize: 13, color: C.green, fontWeight: 700, textDecoration: "underline", cursor: "pointer", fontFamily: "inherit" }}>Back to suggested {inr(suggest)}</button>}
                    </div>
                    <div style={{ position: "relative", marginTop: 10, padding: "0 2px" }}>
                      <input type="range" className="ng-price-slide" aria-label="What the customer pays" min={lo} max={hi} step={10} value={Math.max(lo, Math.min(hi, etsyPays || suggest))}
                        onChange={e => payTo(nice(+e.target.value))} style={{ width: "100%", height: 36, margin: 0, accentColor: C.green, cursor: "pointer" }} />
                      <div style={{ position: "relative", height: 12, margin: "0 10px" }}>
                        {marks.map(x => <span key={x.key} title={`${x.label} ${inr(x.paid)}`} style={{ position: "absolute", left: `${pos(x.paid)}%`, top: 0, width: 3, height: x.key === "sug" ? 12 : 9, marginLeft: -1.5, borderRadius: 2, background: x.color }} />)}
                      </div>
                    </div>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
                      {marks.map(x => (
                        <button key={x.key} type="button" onClick={() => payTo(x.paid)} title="Tap to set this price"
                          style={{ display: "flex", alignItems: "center", gap: 6, padding: "7px 10px", borderRadius: 999, border: `1.5px solid ${etsyPays === x.paid ? x.color : C.border}`, background: C.surface, cursor: "pointer", fontFamily: "inherit", fontSize: 12.5, color: C.ink, minHeight: 36 }}>
                          <span style={{ width: 9, height: 9, borderRadius: 9, background: x.color, flex: "none" }} />{x.label} <b>{inr(x.paid)}</b>
                        </button>
                      ))}
                    </div>
                    {rsBusy !== "etsy" && why && <div style={{ fontSize: 12.5, color: C.inkMid, marginTop: 8, lineHeight: 1.45 }}>{why}{mkNote ? ` ${mkNote}` : ""}</div>}
                    {rs?.ai?.reason && <div style={{ fontSize: 12.5, color: C.ink, marginTop: 6, lineHeight: 1.45, background: "#E6F4F1", borderRadius: 9, padding: "8px 10px" }}><b>AI:</b> {rs.ai.reason}</div>}
                  </>}
                  <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 14, flexWrap: "wrap" }}>
                    <span style={{ fontSize: 14, fontWeight: 700, color: C.ink }}>{suggest > 0 ? "Or type what the customer pays" : "Type what the customer pays"}</span>
                    <span style={{ display: "flex", alignItems: "center", gap: 8, marginLeft: "auto", flex: "none" }}><span style={{ fontSize: 18, color: C.inkMid }}>₹</span>
                    <input inputMode="numeric" value={typedPay} placeholder={etsyPays && !typedPay ? String(etsyPays) : "0"} onChange={e => { const v = e.target.value.replace(/[^\d]/g, ""); setTypedPay(v); setListed(+v ? +listedFor(+v) : 0); }}
                      style={{ width: 140, border: `1.5px solid ${typedPay ? C.green : C.border}`, borderRadius: 10, padding: "11px 12px", fontSize: 20, fontFamily: "inherit", background: C.surface, color: C.ink }} /></span>
                  </div>
                  {etsyPays > 0 && (
                    <div style={{ marginTop: 14, borderRadius: 12, padding: "12px 14px", background: simpleKeep < 0 ? C.redBg : C.greenBg, border: `1.5px solid ${simpleKeep < 0 ? C.red : C.green}` }}>
                      {cost > 0
                        ? <div style={{ fontSize: 17, fontWeight: 800, color: simpleKeep < 0 ? C.red : C.green }}>{simpleKeep < 0 ? `✕ We lose ${inr(-simpleKeep)} at this price` : `✓ We keep ${inr(simpleKeep)}`}</div>
                        : <div style={{ fontSize: 15, fontWeight: 800, color: C.ink }}>Customer pays {inr(etsyPays)}</div>}
                      <div style={{ fontSize: 12.5, color: C.inkMid, marginTop: 3, lineHeight: 1.5 }}>
                        {simpleKeep < 0 && even ? <>The customer has to pay at least <b>{inr(even)}</b> to cover the piece, the shipping and the fees. </> : cost > 0 ? "After the piece, the shipping and the marketplace's fees. " : ""}
                        {pickEtsy && (money4("etsy", etsyPays, "₹")?.shipPaid || 0) > 0 ? <>On Etsy the buyer also pays {inr(money4("etsy", etsyPays, "₹").shipPaid)} shipping, because the price is under the free-shipping line. </> : null}
                        {pickEtsy && <>Etsy shows {sale ? <><s>{inr(etsyPrice)}</s> {inr(etsyPays)} ({sale}% off)</> : inr(etsyPrice)}. </>}
                        {pick.ebay && ebayUsd ? <>eBay the same, {usd(ebayUsd)}. </> : null}
                        {pick.store && storeUsd ? <>Earth Editions {usd(storeUsd)} ({EE_UNDER_ETSY}% under Etsy), India {inr(storeInr)} ({INDIA_UNDER_USA}% under that).</> : null}
                        {pick.store && storeInr > 0 && cost > 0 && (money4("store_in", storeInr, "₹")?.profit || 0) < 0 ? <b style={{ color: C.red }}> At the India price we lose {inr(-money4("store_in", storeInr, "₹").profit)}.</b> : null}
                      </div>
                      <div style={{ fontSize: 12, color: C.inkMid, marginTop: 6 }}>Sir gets this price on Telegram to check when you save.</div>
                    </div>
                  )}
                  <button type="button" onClick={() => setShowWork(v => !v)} style={{ marginTop: 12, background: "none", border: "none", padding: 0, fontSize: 12.5, color: C.inkMid, textDecoration: "underline", cursor: "pointer", fontFamily: "inherit" }}>
                    {showWork ? "Hide the full working" : "Show the full working (rates, fees, each marketplace)"}</button>
                </Box>
              );
            })()}
            {(!simple || showWork) && <>
            {chosen.length > 0 && vi < 0 && (pickEtsy || pick.store) && (
              <PriceByWeight form={form} weightKg={weightKgIn} onWeight={setWeightKg} sale={sale} fx={fx} settings={s} pick={pick}
                costPerPiece={card && +card.costPrice && ["pcs", "pc", "piece", "pieces", "nos", "no"].includes(String(card.unit || "pcs").toLowerCase()) ? +card.costPrice : +form._stockCost || 0}
                costPerKg={card && +card.costPrice && String(card.unit || "").toLowerCase() === "kg" ? +card.costPrice : card && +card.costPrice && ["g", "gm", "gram", "grams"].includes(String(card.unit || "").toLowerCase()) ? +card.costPrice * 1000 : 0}
                onCost={setPbwCost}
                onFill={out => {
                  setP(v => ({ ...v, ...out }));
                  // Kept with the listing: the price card's cost becomes its cost line.
                  if (!cardCost && !calcCost && pbwCost) setCostLines([{ id: "c1", label: "The piece", amt: String(pbwCost) }]);
                }} />
            )}
            {/* Priced by the kilo against the same stone already in the shop: each
                similar piece's price over its own weight, the middle of those, and
                what that rate makes this piece — one tap to use it. */}
            {comparables.length > 0 && chosen.length > 0 && (() => {
              const storeOf = c => c.price_store || (c.price_etsy ? storePriceFor({ price_etsy: c.price_etsy }, fx, s?.price_rounding, sale) : 0) || 0;
              // The India price as the store shows it: set, else the Etsy price after the sale.
              const indiaOf = c => c.price_store_inr || (c.price_etsy ? Math.round(c.price_etsy * (1 - sale / 100) / 10) * 10 : 0);
              const weighed = comparables.filter(c => c.kg > 0), pieces = comparables.filter(c => !c.kg);
              const med = a => { const v = a.filter(x => x > 0).sort((x, y) => x - y); if (!v.length) return 0; const m = Math.floor(v.length / 2); return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2; };
              // Per gram under a kilo (₹34/g reads; ₹34,000/kg doesn't), per kilo for lots.
              const perG = (weightKg || med(weighed.map(c => c.kg))) < 1;
              const unitKg = perG ? .001 : 1, unitName = perG ? "g" : "kg";
              const units = weightKg / unitKg;
              const rate = (price, kg) => price && kg ? price / (kg / unitKg) : 0;
              const fmtR = (v, cur) => cur === "₹" ? `₹${v >= 100 ? Math.round(v).toLocaleString("en-IN") : (+v.toFixed(1)).toLocaleString("en-IN")}` : `$${v >= 100 ? Math.round(v) : +v.toFixed(2)}`;
              const kgText = k => k < 1 ? `${Math.round(k * 1000)} g` : `${+k.toFixed(2)} kg`;
              /* Tap a rate to price this piece at it: rate × this piece's weight,
                 or the price itself for a piece compared by the piece. */
              const FIELDS = [["price_etsy", "Etsy", "₹", pickEtsy, c => c.price_etsy, 10], ["price_store", "USA", "$", pick.store, storeOf, 1], ["price_store_inr", "India", "₹", pick.store, indiaOf, 10]];
              const apply = (field, value, step) => setP(v => ({ ...v, [field]: String(Math.round(value / step) * step) }));
              const cols = "34px 1fr 56px 74px 66px 70px";
              const cellBtn = (on, txt, title, onClick) => <button type="button" disabled={!on} onClick={onClick} title={title}
                style={{ fontSize: 12, textAlign: "right", whiteSpace: "nowrap", border: "none", borderRadius: 6, padding: "4px 6px", background: on ? C.card : "transparent", color: on ? C.ink : C.inkFaint, cursor: on ? "pointer" : "default", fontFamily: "inherit" }}>{txt}</button>;
              const row = (r, byPiece) => (
                <div key={r.id} style={{ display: "grid", gridTemplateColumns: cols, gap: 6, alignItems: "center" }}>
                  <div style={{ width: 34, height: 34, borderRadius: 6, overflow: "hidden", background: C.card }}>{r.image && <img src={r.image} alt="" loading="lazy" style={{ width: "100%", height: "100%", objectFit: "cover" }} />}</div>
                  <div style={{ fontSize: 12, color: C.ink, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={r.title}>
                    {r.title}{!r.sameShape && r.shape ? <span style={{ color: C.inkFaint }}> · {r.shape}</span> : ""}{r.sold ? <span style={{ color: C.inkFaint }}> · sold</span> : ""}
                  </div>
                  <div style={{ fontSize: 12, color: C.inkMid, textAlign: "right" }}>{byPiece ? "a piece" : kgText(r.kg)}</div>
                  {FIELDS.map(([field, label, cur, chosenHere, priceOf, step]) => {
                    const price = priceOf(r);
                    if (!price) return <div key={field} style={{ fontSize: 12, color: C.inkFaint, textAlign: "right" }}>—</div>;
                    if (byPiece) return <div key={field} style={{ textAlign: "right" }}>{cellBtn(chosenHere && vi < 0, cur === "₹" ? inr(price) : usd(price), `Use ${cur === "₹" ? inr(price) : usd(price)} for ${label}`, () => apply(field, price, step))}</div>;
                    const r1 = rate(price, r.kg), mine = r1 * units;
                    return <div key={field} style={{ textAlign: "right" }}>{cellBtn(chosenHere && vi < 0 && weightKg > 0, <>{fmtR(r1, cur)}<span style={{ color: C.inkFaint }}>/{unitName}</span></>,
                      weightKg ? `Use ${fmtR(r1, cur)}/${unitName}: ${cur}${Math.round(mine / step) * step} for this ${kgText(weightKg)} piece on ${label}` : "Add this piece's weight to use a rate",
                      () => apply(field, mine, step))}</div>;
                  })}
                </div>
              );
              return <Box>
                <div style={{ fontSize: 12, fontWeight: 800, color: C.ink }}>Similar pieces in the shop</div>
                <div style={{ fontSize: 11.5, color: C.inkMid, marginTop: 2, marginBottom: 8 }}>
                  {weightKg ? <>Tap a rate to price this {kgText(weightKg)} piece at it.</> : <>Add this piece's weight to price it from these rates.</>} Per {unitName === "g" ? "gram" : "kilo"} of each piece's weight{pieces.length ? "; per piece where there's no weight" : ""}.
                </div>
                <div style={{ display: "grid", gridTemplateColumns: cols, gap: 6, fontSize: 10, fontWeight: 800, color: C.inkFaint, letterSpacing: .4, marginBottom: 4 }}>
                  <span /><span /><span style={{ textAlign: "right" }}>WEIGHT</span>{FIELDS.map(([f, l]) => <span key={f} style={{ textAlign: "right", paddingRight: 6 }}>{l.toUpperCase()}</span>)}
                </div>
                <div style={{ display: "grid", gap: 3, maxHeight: 260, overflowY: "auto" }}>
                  {weighed.map(r => row(r, false))}
                  {pieces.map(r => row(r, true))}
                </div>
              </Box>;
            })()}
            {chosen.some(c => c.key !== "trade") && <Box>
              <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                <div style={{ flex: 1 }}>
                  <div style={{ fontSize: 12, fontWeight: 800, color: C.ink }}>Shipping — what we pay</div>
                  <div style={{ fontSize: 11.5, color: C.inkMid, marginTop: 2 }}>
                    {shipEst ? <>≈ {inr(shipEst.cost)} to the US{shipEst.carrier ? ` by ${shipEst.carrier}` : ""} · {weightKg + .3 < 1 ? `${Math.round((weightKg + .3) * 1000)} g` : `${(weightKg + .3).toFixed(1)} kg`} packed · {shipEst.basis}</>
                      : weightKg ? "No past parcels to go on yet — type what it'll cost" : "Add the piece's weight (or its stock card's kilos) for an estimate, or type it"}
                  </div>
                </div>
                <div style={{ width: 130 }}>{/* typed shipping replaces the estimate */}
                  <div style={{ display: "flex", alignItems: "baseline", gap: 4, borderBottom: `1.5px solid ${C.ink}` }}>
                    <span style={{ fontFamily: serif, fontSize: 20, color: C.inkMid }}>₹</span>
                    <input type="number" inputMode="decimal" value={shipTyped} placeholder={shipEst ? String(shipEst.cost) : "0"} onChange={e => setShipTyped(e.target.value)}
                      style={{ flex: 1, minWidth: 0, width: "100%", border: 0, outline: "none", background: "transparent", fontFamily: serif, fontSize: 24, color: C.ink }} />
                  </div>
                </div>
              </div>
            </Box>}
            {cardCost > 0 && chosen.length > 0 && <Box>
              <div style={{ display: "flex", alignItems: "baseline", gap: 10 }}>
                <div style={{ flex: 1 }}>
                  <div style={{ fontSize: 12, fontWeight: 800, color: C.ink }}>What it costs us</div>
                  <div style={{ fontSize: 11.5, color: C.inkMid, marginTop: 2 }}>
                    From its stock card{card?.sku ? <> <b>{card.sku}</b></> : ""}
                    {card && +card.costPrice && !["pcs", "pc", "piece", "pieces", "nos", "no", "lot"].includes(String(card.unit || "pcs").toLowerCase())
                      ? ` · ${inr(+card.costPrice)} a ${String(card.unit).toLowerCase() === "kg" ? "kilo" : card.unit}` : " · cost price"}
                    {ship > 0 && <> · with shipping to the US, {inr(cardCost + ship)} before fees</>}
                  </div>
                </div>
                <div style={{ fontFamily: serif, fontSize: 26, color: C.ink }}>{inr(cardCost)}</div>
              </div>
            </Box>}
            {!cardCost && chosen.length > 0 && <Box>
              <div style={{ display: "flex", alignItems: "baseline", gap: 10 }}>
                <div style={{ flex: 1 }}>
                  <div style={{ fontSize: 12, fontWeight: 800, color: C.ink }}>What it costs us</div>
                  <div style={{ fontSize: 11.5, color: C.inkMid, marginTop: 2 }}>{!calcCost && pbwCost ? "From the cost in the price card above. Add lines here to count it differently." : form.linked_stock_id ? "Its stock card has no cost — add it up here." : "No stock card — add up what goes into it: material, making, packaging."}</div>
                </div>
                <div style={{ fontFamily: serif, fontSize: 26, color: C.ink }}>{calcCost ? inr(calcCost) : pbwCost ? inr(pbwCost) : "—"}</div>
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 10 }}>
                {costLines.map((l, i) => (
                  <div key={l.id} style={{ display: "flex", gap: 8, alignItems: "center" }}>
                    <input value={l.label} placeholder={["e.g. Acrylic sheet", "e.g. Laser cutting", "e.g. Labour", "e.g. Packaging"][i] || "What for"}
                      onChange={e => setCostLines(ls => ls.map(x => x.id === l.id ? { ...x, label: e.target.value } : x))}
                      style={{ flex: 1, minWidth: 0, border: `1px solid ${C.border}`, borderRadius: 8, padding: "8px 10px", fontSize: 13.5, background: C.surface, color: C.ink, outline: "none" }} />
                    <div style={{ display: "flex", alignItems: "baseline", gap: 3, borderBottom: `1.5px solid ${C.ink}`, width: 100 }}>
                      <span style={{ color: C.inkMid }}>₹</span>
                      <input type="number" inputMode="decimal" value={l.amt} placeholder="0"
                        onChange={e => setCostLines(ls => ls.map(x => x.id === l.id ? { ...x, amt: e.target.value } : x))}
                        style={{ flex: 1, minWidth: 0, width: "100%", border: 0, outline: "none", background: "transparent", fontSize: 17, color: C.ink }} />
                    </div>
                    <button type="button" onClick={() => setCostLines(ls => ls.length > 1 ? ls.filter(x => x.id !== l.id) : [{ id: "c1", label: "", amt: "" }])}
                      style={{ border: "none", background: "none", color: C.inkFaint, fontSize: 18, cursor: "pointer", padding: "0 4px" }}>×</button>
                  </div>
                ))}
                <button type="button" onClick={() => setCostLines(ls => [...ls, { id: `c${Date.now()}`, label: "", amt: "" }])}
                  style={{ alignSelf: "flex-start", border: `1px dashed ${C.border}`, background: "transparent", borderRadius: 8, padding: "6px 12px", fontSize: 12.5, fontWeight: 700, color: C.ink, cursor: "pointer" }}>+ Add a cost</button>
              </div>
            </Box>}
            {vi >= 0 && (pickEtsy || pick.store) && <Box>
              <div style={{ fontSize: 12, fontWeight: 800, color: C.ink, marginBottom: 2 }}>Prices by {varName.toLowerCase()}</div>
              <div style={{ fontSize: 11.5, color: C.inkMid, marginBottom: 8 }}>Each option's listed price. Customer pays is after your {sale ? `${sale}% ` : ""}sale; profit is after fees, shipping and that option's cost.</div>
              {vopts.map(o => {
                const lp = +o.price_etsy || 0, paysV = Math.round(lp * (1 - sale / 100));
                const mE = money4("etsy", paysV, "₹", optCost(o));
                const sUsd = +o.price_shopify || storePriceFor({ price_etsy: lp }, fx, s?.price_rounding, sale) || 0;
                const mS = money4("store", sUsd, "$", optCost(o));
                const cell = { display: "flex", alignItems: "baseline", gap: 3, borderBottom: `1.5px solid ${C.ink}`, width: 110 };
                const inp = { flex: 1, minWidth: 0, width: "100%", border: 0, outline: "none", background: "transparent", fontFamily: serif, fontSize: 22, color: C.ink };
                return (
                  <div key={o.id} style={{ borderTop: `1px solid ${C.border}`, padding: "10px 0", display: "flex", flexWrap: "wrap", gap: "8px 18px", alignItems: "flex-end" }}>
                    <div style={{ flex: "1 1 120px", fontSize: 14, fontWeight: 700, color: C.ink, alignSelf: "center" }}>{o.label}</div>
                    {pickEtsy && <div>
                      <div style={{ fontSize: 10.5, color: C.inkFaint, marginBottom: 2 }}>Etsy</div>
                      <div style={cell}><span style={{ color: C.inkMid }}>₹</span><input type="number" inputMode="decimal" value={o.price_etsy ?? ""} onChange={e => setOptPrice(o.id, "price_etsy", e.target.value)} style={inp} /></div>
                      <div style={{ fontSize: 11.5, color: C.inkMid, marginTop: 4 }}>pays <PaysInput value={paysV} size={14} width={70} onSet={v => setOptPrice(o.id, "price_etsy", listedFor(v))} />{mE && <> ≈ {usd(Math.round(paysV / rate))} · profit <b style={{ color: mE.profit >= 0 ? C.green : C.red }}>{mE.profit < 0 ? "− " : ""}{inr(Math.abs(mE.profit))}</b></>}</div>
                    </div>}
                    {!cardCost && <div>
                      <div style={{ fontSize: 10.5, color: C.inkFaint, marginBottom: 2 }}>Cost</div>
                      <div style={{ ...cell, width: 90 }}><span style={{ color: C.inkMid }}>₹</span><input type="number" inputMode="decimal" value={o.cost ?? ""} placeholder={cost ? String(Math.round(cost)) : "0"} onChange={e => setOptPrice(o.id, "cost", e.target.value)} style={inp} /></div>
                      <div style={{ fontSize: 11.5, color: C.inkFaint, marginTop: 4 }}>{o.cost ? "own cost" : "as calculated"}</div>
                    </div>}
                    {pick.store && <div>
                      <div style={{ fontSize: 10.5, color: C.inkFaint, marginBottom: 2 }}>Earth Editions</div>
                      <div style={cell}><span style={{ color: C.inkMid }}>$</span><input type="number" inputMode="decimal" value={o.price_shopify ?? ""} placeholder={sUsd ? String(sUsd) : ""} onChange={e => setOptPrice(o.id, "price_shopify", e.target.value)} style={inp} /></div>
                      <div style={{ fontSize: 11.5, color: C.inkMid, marginTop: 4 }}>{mS ? <>profit <b style={{ color: mS.profit >= 0 ? C.green : C.red }}>{mS.profit < 0 ? "− " : ""}{inr(Math.abs(mS.profit))}</b></> : "—"}</div>
                    </div>}
                  </div>
                );
              })}
            </Box>}
            {pickEtsy && <Box>
              <div style={{ fontSize: 12, fontWeight: 800, color: C.ink, marginBottom: 8 }}>Etsy</div>
              <div style={{ display: "flex", gap: 16, alignItems: "flex-end" }}>
                <div style={{ flex: 1, minWidth: 0 }}>{vi >= 0
                  ? <><div style={{ fontFamily: serif, fontSize: 30, color: C.ink }}>{varMin ? `from ${inr(varMin)}` : "—"}</div><div style={{ fontSize: 11.5, color: C.inkFaint, marginTop: 5 }}>Priced per {varName.toLowerCase()} below — Etsy shows the lowest</div></>
                  : <>{money("price_etsy", "₹")}<div style={{ fontSize: 11.5, color: C.inkFaint, marginTop: 5 }}>Listed price{sale ? ", shown crossed out" : ""}</div></>}</div>
                {pays(vi >= 0 ? (etsyPays ? inr(etsyPays) : "—") : <PaysInput value={etsyPays} onSet={v => setP(x => ({ ...x, price_etsy: listedFor(v) }))} />,
                  etsyPays ? <><span>≈ {usd(Math.round(etsyPays / rate))}</span>{sale ? <> <s style={{ color: C.inkFaint }}>{usd(Math.round(etsyPrice / rate))}</s> · {sale}% sale</> : ""}</> : sale ? `in your ${sale}% sale` : "no sale running",
                  )}
              </div>
              {sheet("etsy", money4("etsy", etsyPays))}
              <div style={{ fontSize: 12, color: C.inkMid, marginTop: 12, lineHeight: 1.55, borderTop: `1px solid ${C.border}`, paddingTop: 10 }}>
                {now.orders ? <>Sale read from your last {now.orders} Etsy order{now.orders === 1 ? "" : "s"}.</> : <>No Etsy orders in the last 30 days — using your store's {sale}% setting.</>}
                {now.tax > 0 && <> {now.taxWhere === "US" ? "US buyers" : "Some buyers"} also pay about {Math.round(now.tax * 100)}% sales tax on top — Etsy adds it at checkout and pays it over; it isn't yours.</>}
                {etsyPays > 0 && (() => {
                  // What lands on the buyer's card: the price, the postage they pay, and sales tax on both.
                  const shipB = money4("etsy", etsyPays)?.shipPaid || 0, all = (etsyPays + shipB) * (1 + (now.tax || 0));
                  return <div style={{ marginTop: 6, color: C.ink }}>All in for {now.tax > 0 ? (now.taxWhere === "US" ? "a US" : "a taxed") : "a"} buyer: about <b>{inr(all)}</b> ≈ {usd(Math.round(all / rate))}
                    <span style={{ color: C.inkMid }}> — {[inr(etsyPays) + " piece", shipB ? inr(shipB) + " shipping" : "free shipping", now.tax > 0 && `${Math.round(now.tax * 100)}% tax`].filter(Boolean).join(" + ")}</span></div>;
                })()}
              </div>
            </Box>}
            {pick.ebay && <Box>
              <div style={{ fontSize: 12, fontWeight: 800, color: C.ink, marginBottom: 8 }}>eBay</div>
              <div style={{ display: "flex", gap: 16, alignItems: "flex-end" }}>
                <div style={{ flex: 1, minWidth: 0 }}>{money("price_ebay", "$", ebayUsd ? String(ebayUsd) : "")}<div style={{ fontSize: 11.5, color: C.inkFaint, marginTop: 5 }}>{p.price_ebay ? "Your price" : "Same as an Etsy buyer pays, in dollars"}</div></div>
                {pays(ebayUsd ? usd(ebayUsd) : "—", ebayUsd ? `≈ ${inr(ebayUsd * rate)}` : "")}
              </div>
              {sheet("ebay", money4("ebay", ebayUsd, "$"), "", "$")}
              {now.tax > 0 && ebayUsd > 0 && <div style={{ fontSize: 12, color: C.inkMid, marginTop: 8, lineHeight: 1.55 }}>US buyers also pay about {Math.round(now.tax * 100)}% sales tax on top — eBay collects and pays it over. All in, with the shipping they pay: about <b>{usd(Math.round((ebayUsd + (money4("ebay", ebayUsd, "$")?.shipPaid || 0) / rate) * (1 + now.tax)))}</b>. eBay's fee is charged on that total, tax included.</div>}
            </Box>}
            {pick.store && <Box>
              <div style={{ fontSize: 12, fontWeight: 800, color: C.ink, marginBottom: 8 }}>Earth Editions</div>
              <div style={{ display: "flex", gap: 14 }}>
                <div style={{ flex: 1, minWidth: 0 }}>{money("price_store", "$", storeUsd ? String(storeUsd) : "")}<div style={{ fontSize: 11.5, color: C.inkFaint, marginTop: 5 }}>USA</div></div>
                <div style={{ flex: 1, minWidth: 0 }}>{money("price_store_inr", "₹", storeInr ? String(storeInr) : "")}<div style={{ fontSize: 11.5, color: C.inkFaint, marginTop: 5 }}>India</div></div>
              </div>
              <div style={{ fontSize: 12, color: C.inkMid, marginTop: 10 }}>
                {p.price_store || p.price_store_inr ? "Customer pays these." : "Leave empty and it follows what an Etsy buyer pays in the sale."}
              </div>
              {sheet("store", money4("store", storeUsd, "$"), "A US sale", "$")}
              {storeUsd > 0 && (() => { const shipB = money4("store", storeUsd, "$")?.shipPaid || 0;
                return <div style={{ fontSize: 12, color: C.ink, marginTop: 8 }}>All in for a US buyer: about <b>{usd(Math.round(storeUsd + shipB / rate))}</b>
                  <span style={{ color: C.inkMid }}> — {usd(storeUsd)} piece + {shipB ? `${usd(Math.round(shipB / rate))} shipping` : "free shipping"}</span></div>; })()}
              {storeUsd > 0 && shipUnset("store") && (
                <div style={{ fontSize: 11.5, color: C.amber, marginTop: 6, lineHeight: 1.5 }}>
                  No US shipping rate set, so this counts the postage as ours. Set the rate and the free-over figure on Store → Settings and a sale under the threshold will credit what the buyer pays.
                </div>
              )}
              {storeInr > 0 && <>
                <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 14, fontSize: 12, color: C.inkMid }}>
                  <span style={{ flex: 1 }}>Shipping in India ≈ {inr(shipInEst.cost)} by {shipInEst.carrier} · {shipInEst.basis}</span>
                  <span style={{ display: "flex", alignItems: "baseline", gap: 3, borderBottom: `1.5px solid ${C.ink}`, width: 90 }}>
                    <span style={{ color: C.inkMid }}>₹</span>
                    <input type="number" inputMode="decimal" value={shipInTyped} placeholder={String(shipInEst.cost)} onChange={e => setShipInTyped(e.target.value)}
                      style={{ flex: 1, minWidth: 0, width: "100%", border: 0, outline: "none", background: "transparent", fontSize: 16, color: C.ink }} />
                  </span>
                </div>
                {sheet("store_in", money4("store_in", storeInr), "An India sale · paid through Razorpay")}
                {shipUnset("store_in") && (
                  <div style={{ fontSize: 11.5, color: C.amber, marginTop: 6, lineHeight: 1.5 }}>
                    No India shipping rate set, so this counts the postage as ours.
                  </div>
                )}
              </>}
            </Box>}
            {pick.trade && <Box>
              <div style={{ fontSize: 12, fontWeight: 800, color: C.ink, marginBottom: 8 }}>Wholesale</div>
              <div style={{ display: "flex", gap: 16, alignItems: "flex-end" }}>
                <div style={{ flex: 1, minWidth: 0 }}>{money("price_trade", "$")}<div style={{ fontSize: 11.5, color: C.inkFaint, marginTop: 5 }}>Per piece, lot or kilo — as set on the Wholesale tab</div></div>
                {pays(+p.price_trade ? usd(+p.price_trade) : "—", +p.price_trade ? `≈ ${inr(+p.price_trade * rate)}` : "trade buyers")}
              </div>
              {sheet("trade", money4("trade", +p.price_trade, "$", tradeCost), "", "$", tradeCost)}
            </Box>}
            </>}
          </>}

          {step === "list" && <>
            <div style={{ fontFamily: serif, fontSize: 28, color: C.ink }}>Publish</div>
            <Box style={{ display: "flex", gap: 14, alignItems: "center" }}>
              {form.images?.[0] && typeof form.images[0] === "string" && <img src={form.images[0]} alt="" style={{ width: 64, height: 64, borderRadius: 9, objectFit: "cover", flex: "none" }} />}
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 15, fontWeight: 700, color: C.ink }}>{form.title || "Untitled"}</div>
                <div style={{ fontSize: 12, color: C.inkMid, marginTop: 3 }}>{(form.images || []).length} photo{(form.images || []).length === 1 ? "" : "s"}{form.video ? " + video" : ""}{form.officeLocation ? ` · 📍 ${form.officeLocation}` : ""}</div>
              </div>
            </Box>
            <Box style={{ padding: 0 }}>
              {chosen.length ? chosen.map((c, i) => {
                const price = isEtsyKey(c.key) ? (etsyPays ? `${inr(etsyPays)}${sale ? ` (${inr(etsyPrice)} − ${sale}%)` : ""}` : "No price")
                  : c.key === "ebay" ? (ebayUsd ? usd(ebayUsd) : "No price")
                  : c.key === "store" ? [storeUsd && usd(storeUsd), storeInr && inr(storeInr)].filter(Boolean).join(" · ") || "No price"
                  : tradeRefOnly(form) ? "Priced on the trade site"
                  : +p.price_trade ? usd(+p.price_trade) : "No price";
                return (
                  <div key={c.key} style={{ borderTop: i ? `1px solid ${C.border}` : "none" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "13px 16px" }}>
                    <span style={{ width: 8, height: 8, borderRadius: 4, background: c.color }} />
                    <span style={{ flex: 1, fontSize: 14, fontWeight: 700, color: C.ink }}>
                      {c.label}
                      {(() => {
                        const l = linkOf(form, c.key);
                        if (!l.linked) return null;
                        const isDraft = l.status !== "active";
                        const red = l.status === "expired" || l.status === "missing";
                        return <span style={{ marginLeft: 8, fontSize: 11.5, fontWeight: 800, letterSpacing: ".04em",
                          color: red ? C.red : isDraft ? C.amber : C.green }}>— {statusLong(l.status)}</span>;
                      })()}
                    </span>
                    <span style={{ fontSize: 14, color: /No price/.test(price) ? C.red : C.ink }}>{price}</span>
                  </div>
                  {/* Connected to a trade product of its own (a per-kilo lot, say):
                      this listing never writes to it, so there is nothing to
                      publish — only where to change it. */}
                  {c.key === "trade" && tradeRefOnly(form) ? (
                    <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "0 16px 12px 34px", flexWrap: "wrap" }}>
                      {linkOf(form, "trade").live && <a href={linkOf(form, "trade").live} target="_blank" rel="noreferrer" style={{ fontSize: 13, fontWeight: 800, color: C.green, border: `1.5px solid ${C.green}60`, borderRadius: 8, padding: "7px 12px", textDecoration: "none" }}>✓ View live ↗</a>}
                      <span style={{ fontSize: 12, color: C.inkMid }}>Connected for reference — its price, title and photos are changed on the trade site (✎ Edit product), not from here.</span>
                    </div>
                  ) : onPublishOne && (() => {
                    const st = one[c.key] || {};
                    const ln = linkOf(form, c.key);
                    const url = st.url || (ln.linked && ln.status === "active" ? ln.live : "");
                    /* Already over there but not on sale. The old test asked only
                       whether it was active, so a draft read as nothing at all —
                       the step offered to publish a piece that Etsy was already
                       holding, and said nothing about the draft sitting there. */
                    const expired = !url && ln.linked && ln.status === "expired";
                    const draft = !url && !expired && ln.linked && ln.status !== "deleted";
                    // A piece the site hides or sold has no page there to look at.
                    const draftUrl = draft && c.key !== "store" ? (ln.admin || ln.live || "") : "";
                    const noPrice = /No price/.test(price);
                    return (
                      <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "0 16px 12px 34px", flexWrap: "wrap" }}>
                        {st.error && <span style={{ flex: "1 1 100%", fontSize: 12, color: C.red }}>{st.error}</span>}
                        {st.warning && <span style={{ flex: "1 1 100%", fontSize: 12, color: C.amber, fontWeight: 600 }}>⚠ {st.warning}</span>}
                        {url && <a href={url} target="_blank" rel="noreferrer" style={{ fontSize: 13, fontWeight: 800, color: C.green, border: `1.5px solid ${C.green}60`, borderRadius: 8, padding: "7px 12px", textDecoration: "none" }}>✓ View live ↗</a>}
                        {draftUrl && <a href={draftUrl} target="_blank" rel="noreferrer" style={{ fontSize: 13, fontWeight: 800, color: C.amber, border: `1.5px solid ${C.amber}60`, borderRadius: 8, padding: "7px 12px", textDecoration: "none" }}>View the draft ↗</a>}
                        {st.done && !url && <span style={{ fontSize: 12.5, color: C.green, fontWeight: 700 }}>{st.queued ? `✓ Uploaded as a draft — goes live ${st.queued} from the Etsy queue` : "✓ Published — link appears once the platform confirms"}</span>}
                        <button type="button" disabled={st.busy || noPrice || pieceMissing.length > 0} onClick={() => publishOne(c.key)}
                          style={{ fontSize: 13, fontWeight: 800, borderRadius: 8, padding: "7px 14px", cursor: st.busy ? "wait" : "pointer", border: url ? `1px solid ${C.border}` : "none",
                            background: url ? C.surface : C.ink, color: url ? C.ink : "#FAF0DC", opacity: noPrice || pieceMissing.length ? .4 : 1 }}>
                          {st.busy ? (expired ? "Renewing…" : "Publishing…") : url ? "Update" : expired ? `Renew on ${c.label}` : draft ? "Update the draft" : `Publish on ${c.label}`}</button>
                        {st.busy && <span style={{ fontSize: 12, color: C.inkMid }}>You can close this — it carries on, and a message says when it's live.</span>}
                      </div>
                    );
                  })()}
                  </div>
                );
              }) : <div style={{ padding: 16, color: C.inkMid }}>Nowhere picked yet.</div>}
            </Box>
            {/* Anywhere it already exists is updated, never made again — saying so
                here is the difference between trusting the button and checking
                the shop afterwards to see what it did. */}
            <div style={{ fontSize: 12, color: C.inkFaint }}>
              Publish each one on its own and check it live, or tick the ones to put on sale under Publish….
              Save as drafts keeps it off sale everywhere (eBay has no drafts, so it isn't listed there).
              {anyLinked ? " Anywhere it is already listed is updated in place, not listed again." : ""}
            </div>
          </>}
        </div>

        <div style={{ display: "flex", gap: 10, padding: "12px 18px calc(12px + env(safe-area-inset-bottom))", borderTop: `1px solid ${C.border}`, background: C.surface, position: "sticky", bottom: 0 }}>
          {quick && <button type="button" onClick={saveClose} title="Keep what is done so far and carry on later" style={{ padding: "13px 14px", borderRadius: 10, border: "none", background: "none", color: C.inkMid, fontWeight: 700, fontSize: 13, cursor: "pointer", textDecoration: "underline" }}>Save & close</button>}
          {at > 0 && <button type="button" onClick={() => setStep(STEPS[at - 1][0])} style={{ padding: "13px 18px", borderRadius: 10, border: `1px solid ${C.border}`, background: C.surface, color: C.ink, fontWeight: 700, fontSize: 14, cursor: "pointer" }}>Back</button>}
          <div style={{ flex: 1 }} />
          {mergeOn && step === "merge"
            ? <>
                {onNext && <button type="button" disabled={merging || !!mergeNeeds} onClick={() => applyMerge(true)} style={{ padding: "13px 16px", borderRadius: 10, border: `1px solid ${C.border}`, background: C.surface, color: C.ink, fontWeight: 700, fontSize: 14, cursor: "pointer", opacity: merging || mergeNeeds ? .5 : 1 }}>Update & next piece →</button>}
                <button type="button" disabled={merging || !!mergeNeeds} onClick={() => applyMerge(false)} style={{ padding: "13px 24px", borderRadius: 10, border: "none", background: C.green, color: "#fff", fontWeight: 800, fontSize: 15, cursor: merging ? "wait" : "pointer", opacity: mergeNeeds ? .5 : 1 }}>{merging ? "Updating…" : "✓ Update the listing"}</button>
              </>
            : step !== "list"
            ? <button type="button" disabled={!canNext} onClick={() => { setStep(STEPS[at + 1][0]); const box = document.getElementById("ls-box"); if (box) box.scrollTop = 0; }}
                style={{ padding: "13px 26px", borderRadius: 10, border: "none", background: C.ink, color: "#FAF0DC", fontWeight: 800, fontSize: 15, cursor: canNext ? "pointer" : "not-allowed", opacity: canNext ? 1 : .4 }}>{step === "price" && priceStop ? priceStop : "Next"}</button>
            : Object.values(one).some(x => x?.busy)
            /* Something is publishing: it carries on without this window, so
               the way out is the next piece, not a wait. */
            ? <button type="button" onClick={() => { onNext?.(); (onDone || onClose)(); }}
                style={{ padding: "13px 26px", borderRadius: 10, border: "none", background: C.ink, color: "#FAF0DC", fontWeight: 800, fontSize: 15, cursor: "pointer" }}>{onNext ? "Next piece → it carries on" : "Close — it carries on"}</button>
            : allLive
            ? <button type="button" onClick={() => { onNext?.(); (onDone || onClose)(); }}
                style={{ padding: "13px 30px", borderRadius: 10, border: "none", background: C.green, color: "#fff", fontWeight: 800, fontSize: 15, cursor: "pointer" }}>{onNext ? "✓ Done · next piece →" : "✓ Done"}</button>
            : <>
                <button type="button" disabled={!chosen.length} onClick={() => apply(false)} style={{ padding: "13px 16px", borderRadius: 10, border: `1px solid ${C.border}`, background: C.surface, color: C.ink, fontWeight: 700, fontSize: 14, cursor: "pointer" }}>Save as drafts</button>
                <button type="button" disabled={!chosen.length || pieceMissing.length > 0} onClick={() => setPubSheet(ebayAuto.current && pick.ebay ? { ebay: true } : {})} style={{ padding: "13px 22px", borderRadius: 10, border: "none", background: C.ink, color: "#FAF0DC", fontWeight: 800, fontSize: 15, cursor: "pointer", opacity: chosen.length && !pieceMissing.length ? 1 : .4 }}>Publish…</button>
              </>}
        </div>
      </div>
      {pubSheet && (() => {
        /* What each tick does, said before it's done. A platform where it is
           already on sale is updated in place, so it needs no tick; one
           connected for reference only is never written to. */
        const rows = chosen.filter(c => !(c.key === "trade" && tradeRefOnly(form))).map(c => {
          const l = linkOf(form, c.key);
          const onSale = l.linked && l.status === "active";
          const what = onSale ? "Already on sale there — saving updates it"
            : isEtsyKey(c.key) ? `Uploads it to ${c.label}; next you choose the queue or live now ($0.20 fee)`
            : c.key === "store" ? `On sale on eartheditions.co now${storeInr ? ` at ${inr(storeInr)}` : ""}${storeUsd ? ` / ${usd(storeUsd)}` : ""}`
            : c.key === "ebay" ? `Listed on eBay now${ebayUsd ? ` at ${usd(ebayUsd)}` : ""}`
            : c.key === "trade" ? "Live on trade.eartheditions.co now"
            : `Live on ${c.label} now`;
          return { c, onSale, what };
        });
        const ticked = rows.filter(r => !r.onSale && pubSheet[r.c.key]).map(r => r.c.key);
        return (
          <div onMouseDown={e => e.target === e.currentTarget && setPubSheet(null)} style={{ position: "fixed", inset: 0, zIndex: 4000, background: "rgba(20,15,8,.5)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
            <div style={{ background: C.bg, borderRadius: 14, padding: 18, width: "100%", maxWidth: 440, boxShadow: "0 18px 50px rgba(0,0,0,.25)" }}>
              <div style={{ fontFamily: serif, fontSize: 24, color: C.ink }}>Where should it go on sale?</div>
              <div style={{ fontSize: 12, color: C.inkMid, marginTop: 4 }}>Tick each one to publish now. Anything left unticked is saved as a draft, or not listed at all on eBay.</div>
              <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 14 }}>
                {rows.map(({ c, onSale, what }) => (
                  <label key={c.key} style={{ display: "flex", gap: 10, alignItems: "flex-start", background: C.surface, border: `1.5px solid ${pubSheet[c.key] && !onSale ? c.color : C.border}`, borderRadius: 10, padding: "10px 12px", cursor: onSale ? "default" : "pointer" }}>
                    <input type="checkbox" disabled={onSale} checked={onSale || !!pubSheet[c.key]} onChange={e => setPubSheet(x => ({ ...x, [c.key]: e.target.checked }))}
                      style={{ accentColor: c.color, width: 16, height: 16, margin: "2px 0 0" }} />
                    <span style={{ flex: 1 }}>
                      <span style={{ display: "block", fontSize: 13.5, fontWeight: 800, color: C.ink }}>{c.label}</span>
                      <span style={{ display: "block", fontSize: 11.5, color: C.inkMid, marginTop: 2 }}>{what}</span>
                    </span>
                  </label>
                ))}
              </div>
              <div style={{ display: "flex", gap: 8, marginTop: 16, flexWrap: "wrap" }}>
                <button type="button" onClick={() => setPubSheet(null)} style={{ padding: "11px 16px", borderRadius: 10, border: `1px solid ${C.border}`, background: C.surface, color: C.ink, fontWeight: 700, fontSize: 14, cursor: "pointer" }}>Cancel</button>
                <div style={{ flex: 1 }} />
                {onNext && <button type="button" disabled={!ticked.length} onClick={() => { setPubSheet(null); onNext(); apply(true, ticked); }}
                  style={{ padding: "11px 16px", borderRadius: 10, border: "none", background: C.green, color: "#fff", fontWeight: 800, fontSize: 14, cursor: ticked.length ? "pointer" : "not-allowed", opacity: ticked.length ? 1 : .4 }}>Publish & next piece →</button>}
                <button type="button" disabled={!ticked.length} onClick={() => { setPubSheet(null); apply(true, ticked); }}
                  style={{ padding: "11px 18px", borderRadius: 10, border: "none", background: C.ink, color: "#FAF0DC", fontWeight: 800, fontSize: 14, cursor: ticked.length ? "pointer" : "not-allowed", opacity: ticked.length ? 1 : .4 }}>
                  {ticked.length ? `Publish on ${ticked.length === 1 ? rows.find(r => r.c.key === ticked[0]).c.label : `${ticked.length} platforms`}` : "Tick where to publish"}</button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
