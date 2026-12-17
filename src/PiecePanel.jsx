/* The steps on a piece's card in Photos, in Listing Manager's own order
   (Sir, 17 Dec 2026):

   1. What it is. AI writes the one line ("cubic green apophyllite specimen
      with some stilbite") from the photo; the person confirms it once, or
      corrects it.
   2. Its stock card: link one, or make one here. A linked card shows what it
      is still missing (cost price, vendor, where it is kept) to fill in.
   3. Size and weight (in src/PhotoShoots.jsx, as before).
   4. Price and where to list. Shipping is reckoned at ₹1,000 a kg.
   Then Approve makes and writes the listing, and Post it carries on in
   Listing Manager with those places ticked.

   Nothing here publishes anything. */
import React, { useState, useMemo, useEffect } from "react";
import { C, FI } from "./ui.jsx";
import { mob } from "./utils.js";
import { CHANNELS } from "./listingChannels.js";

export const SHIP_PER_KG = 1000;   // rupees, roughly, to send a kilo
// Where a piece can be listed: the places Listing Manager's own steps offer (CHANNELS in src/listingChannels.js).
export const PLACES = CHANNELS.map(c => [c.key, c.key === "etsy_ee" ? "Etsy · EE" : c.label]);
const LAST_PLACES = "ng-photos-places-v1";
const lastPlaces = () => { try { const v = JSON.parse(localStorage.getItem(LAST_PLACES) || "null"); const ok = Array.isArray(v) ? v.filter(k => CHANNELS.some(c => c.key === k)) : []; return ok.length ? ok : ["etsy"]; } catch { return ["etsy"]; } };
// The places ticked on a piece: its own once touched, else what the last piece used.
export const placesOf = d => Array.isArray(d?.places) ? d.places : lastPlaces();
export const priceOf = d => ({ amount: +String(d?.price ?? "").replace(/,/g, "") || 0, cur: d?.price_cur === "INR" ? "INR" : "USD" });
// The note the listing writer reads: the line, with the price the way the Telegram line carries it.
export const noteWithPrice = d => { const p = priceOf(d); return `${String(d?.note || "").trim()}${p.amount ? ` ${p.cur === "INR" ? "₹" : "$"}${p.amount}` : ""}`; };

// What still stands between a piece and its listing, in words; nothing when it is ready.
export function missingToList(d = {}) {
  const out = [];
  if (!String(d.note || "").trim()) out.push("what it is");
  else if (d.note_ai && !d.note_ok) out.push("your OK on what it is");
  if (!(priceOf(d).amount > 0)) out.push("a price");
  if (!placesOf(d).length) out.push("where to list it");
  return out;
}

const label = { fontSize: 10.5, fontWeight: 700, color: C.inkFaint, textTransform: "uppercase", letterSpacing: .6, marginBottom: 4 };
const small = (extra = {}) => ({ background: "transparent", color: C.inkMid, border: `1px solid ${C.border}`, borderRadius: 8, padding: mob ? "8px 11px" : "5px 10px", fontSize: 12, fontWeight: 600, cursor: "pointer", fontFamily: "inherit", ...extra });
const solid = (bg, extra = {}) => ({ ...small(), background: bg, color: "#fff", borderColor: bg, fontWeight: 700, ...extra });
const inr = n => `₹${Math.round(n).toLocaleString("en-IN")}`;
const stockText = s => [s?.material, s?.shape, s?.size].filter(Boolean).join(" · ") || s?.sku || "Stock card";

/* 1. What it is. */
export function NameStep({ d, open, naming, onDetail }) {
  const guess = !!d.note_ai && !d.note_ok, has = !!String(d.note || "").trim();
  return (
    <div>
      <div style={label}>What it is{guess ? <span style={{ color: C.amber }}> · AI's guess, confirm it</span> : d.note_ok ? <span style={{ color: C.green }}> · confirmed</span> : ""}</div>
      <div style={{ display: "flex", gap: 6, alignItems: "flex-start" }}>
        <textarea value={d.note || ""} disabled={!open} rows={2}
          placeholder={naming ? "AI is naming the pieces…" : "e.g. cubic green apophyllite specimen with some stilbite"}
          onChange={e => onDetail({ note: e.target.value, note_ok: false, note_ai: false }, { debounce: true })}
          style={{ ...FI, flex: 1, resize: "vertical", minHeight: 46, ...(guess ? { borderColor: C.amber, background: C.amberBg } : d.show_missing && !has ? { borderColor: C.red, background: C.redBg } : {}) }} />
        {open && guess && <button onClick={() => onDetail({ note_ok: true })} style={solid(C.green, { flex: "none" })}>✓ Right</button>}
      </div>
    </div>
  );
}

/* 2. Its stock card. */
export function StockStep({ d, open, exact, stock, loadStock, onDetail, onSaveStock }) {
  const [q, setQ] = useState("");
  const [making, setMaking] = useState(null);   // the new card being typed
  const [fill, setFill] = useState({});          // values typed for a linked card's gaps
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  useEffect(() => { if (d.stock_id) loadStock(); }, [d.stock_id]); // eslint-disable-line react-hooks/exhaustive-deps
  const card = useMemo(() => d.stock_id && stock ? stock.find(s => s.id === d.stock_id) : null, [d.stock_id, stock]);
  const hits = useMemo(() => {
    const t = q.trim().toLowerCase();
    if (!t || !stock) return [];
    return stock.filter(s => [s.material, s.shape, s.size, s.sku, s.location].some(v => String(v || "").toLowerCase().includes(t))).slice(0, 8);
  }, [q, stock]);
  const link = s => onDetail({ stock_id: s.id, stock_label: stockText(s), stock_location: s.location || "", stock_sku: s.sku || "", stock_material: s.material || "", stock_size: s.size || "",
    ...(s.unit === "pcs" && +s.qty > 1 && d.type === "repeatable" ? { qty: +s.qty } : {}) });
  const run = async fn => { setBusy(true); setErr(""); try { await fn(); } catch (e) { setErr(e.message || String(e)); } finally { setBusy(false); } };
  const field = (obj, set, k, ph, extra = {}) => <input value={obj[k] ?? ""} placeholder={ph} onChange={e => set({ ...obj, [k]: e.target.value })} style={{ ...FI, padding: "6px 8px", ...extra }} inputMode={/cost|qty/i.test(k) ? "decimal" : undefined} />;

  if (d.stock_id) {
    const gaps = card ? [["costPrice", "Cost price ₹"], ["vendor", "Vendor"], ["location", "Box / shelf"]].filter(([k]) => !String(card[k] ?? "").trim()) : [];
    const typed = gaps.some(([k]) => String(fill[k] ?? "").trim());
    return (
      <div>
        <div style={label}>Stock card</div>
        <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5, color: C.ink, background: C.card, borderRadius: 8, padding: "6px 9px" }}>
          <span style={{ flex: 1, minWidth: 0 }}>📦 {card ? stockText(card) : d.stock_label}
            <span style={{ color: C.inkFaint }}>{[card?.sku || d.stock_sku, card?.location || d.stock_location, card && +card.costPrice > 0 ? `cost ${inr(+card.costPrice)}` : "", card?.vendor].filter(Boolean).map(v => ` · ${v}`).join("")}</span>
          </span>
          {open && <button onClick={() => { setFill({}); onDetail({ stock_id: "", stock_label: "", stock_location: "", stock_sku: "", stock_material: "", stock_size: "" }); }} title="Unlink this card"
            style={{ background: "transparent", border: "none", cursor: "pointer", fontSize: 13, color: C.inkFaint, fontFamily: "inherit" }}>×</button>}
        </div>
        {open && gaps.length > 0 && (
          <div style={{ marginTop: 6, background: C.amberBg, borderRadius: 8, padding: "7px 9px" }}>
            <div style={{ fontSize: 11.5, fontWeight: 700, color: C.amber, marginBottom: 5 }}>The card is missing {gaps.map(g => g[1].replace(" ₹", "").toLowerCase()).join(", ")}: fill in what you know</div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {gaps.map(([k, ph]) => <React.Fragment key={k}>{field(fill, setFill, k, ph, { flex: "1 1 90px", minWidth: 0 })}</React.Fragment>)}
              <button disabled={busy || !typed} onClick={() => run(async () => { const saved = await onSaveStock(fill, card.id); setFill({}); if (saved) link(saved); })} style={solid(C.ink, { opacity: busy || !typed ? .5 : 1 })}>{busy ? "Saving…" : "Save to card"}</button>
            </div>
          </div>
        )}
        {err && <div style={{ fontSize: 12, color: C.red, marginTop: 4 }}>{err}</div>}
      </div>
    );
  }
  if (!open) return null;
  return (
    <div>
      <div style={label}>Stock card{exact ? <span style={{ color: C.red }}> · needed for exact</span> : " (optional)"}</div>
      {!making ? (
        <div style={{ display: "flex", gap: 6 }}>
          <div style={{ position: "relative", flex: 1 }}>
            <input value={q} onFocus={loadStock} onChange={e => setQ(e.target.value)} placeholder="Find its card: stone, SKU or box"
              style={{ ...FI, ...(exact && d.show_missing ? { borderColor: C.red, background: C.redBg } : {}) }} />
            {q && (
              <div style={{ position: "absolute", left: 0, right: 0, top: "100%", zIndex: 10, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 8, boxShadow: "0 8px 24px rgba(0,0,0,.12)", maxHeight: 240, overflow: "auto" }}>
                {!stock && <div style={{ padding: 8, fontSize: 12, color: C.inkFaint }}>Loading stock…</div>}
                {stock && !hits.length && <div style={{ padding: 8, fontSize: 12, color: C.inkFaint }}>No card matches. Make a new one →</div>}
                {hits.map(s => (
                  <div key={s.id} onClick={() => { link(s); setQ(""); }} style={{ padding: "7px 9px", fontSize: 12.5, cursor: "pointer", borderBottom: `1px solid ${C.border}` }}>
                    {stockText(s)} <span style={{ color: C.inkFaint }}>{[s.location, s.sku, s.qty ? `${s.qty} ${s.unit || ""}` : ""].filter(Boolean).join(" · ")}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
          <button onClick={() => { loadStock(); setMaking({ material: String(d.note || "").trim().slice(0, 60), shape: "", qty: String(d.type === "repeatable" ? d.qty || 1 : 1), location: "", costPrice: "", vendor: "" }); }} style={small({ flex: "none" })}>+ New card</button>
        </div>
      ) : (
        <div style={{ background: C.card, borderRadius: 8, padding: 8, display: "grid", gap: 6 }}>
          <div style={{ display: "flex", gap: 6 }}>{field(making, setMaking, "material", "Stone (e.g. Green apophyllite)", { flex: 2, minWidth: 0 })}{field(making, setMaking, "shape", "Shape (specimen, sphere…)", { flex: 1, minWidth: 0 })}</div>
          <div style={{ display: "flex", gap: 6 }}>{field(making, setMaking, "qty", "Qty", { width: 56 })}{field(making, setMaking, "location", "Box / shelf", { flex: 1, minWidth: 0 })}{field(making, setMaking, "costPrice", "Cost ₹", { width: 84 })}</div>
          <div style={{ display: "flex", gap: 6 }}>
            {field(making, setMaking, "vendor", "Vendor (optional)", { flex: 1, minWidth: 0 })}
            <button disabled={busy || !stock} onClick={() => run(async () => { const saved = await onSaveStock(making, ""); if (saved) { link(saved); setMaking(null); } })} style={solid(C.ink, { opacity: busy || !stock ? .5 : 1 })}>{busy ? "Making…" : "Make card"}</button>
            <button onClick={() => { setMaking(null); setErr(""); }} style={small()}>Cancel</button>
          </div>
        </div>
      )}
      {err && <div style={{ fontSize: 12, color: C.red, marginTop: 4 }}>{err}</div>}
    </div>
  );
}

/* 4. Price and where to list. */
export function PriceStep({ d, open, stock, onDetail }) {
  const p = priceOf(d), places = placesOf(d);
  const card = d.stock_id && stock ? stock.find(s => s.id === d.stock_id) : null;
  const kg = (+d.weight_g || 0) / 1000, ship = kg * SHIP_PER_KG, cost = +card?.costPrice || 0;
  const toggle = k => { const next = places.includes(k) ? places.filter(x => x !== k) : [...places, k]; try { localStorage.setItem(LAST_PLACES, JSON.stringify(next)); } catch { /* not kept */ } onDetail({ places: next }); };
  const miss = d.show_missing;
  return (
    <div>
      <div style={label}>Price and where to list</div>
      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
        <div style={{ display: "flex", flex: "none" }}>
          {[["USD", "$"], ["INR", "₹"]].map(([c, s], i) => (
            <button key={c} disabled={!open} onClick={() => onDetail({ price_cur: c })}
              style={{ ...small({ padding: mob ? "8px 12px" : "6px 11px", borderRadius: i ? "0 8px 8px 0" : "8px 0 0 8px", ...(i ? { borderLeft: "none" } : {}) }), ...(p.cur === c ? { background: C.ink, color: "#fff", borderColor: C.ink } : {}) }}>{s}</button>
          ))}
        </div>
        <input inputMode="decimal" disabled={!open} value={d.price ?? ""} placeholder={p.cur === "INR" ? "Price in ₹" : "Price in $"}
          onChange={e => onDetail({ price: e.target.value.replace(/[^\d.]/g, "") }, { debounce: true })}
          style={{ ...FI, flex: 1, minWidth: 0, fontWeight: 700, ...(miss && !(p.amount > 0) ? { borderColor: C.red, background: C.redBg } : {}) }} />
      </div>
      {(ship > 0 || cost > 0) && (
        <div style={{ fontSize: 11.5, color: C.inkMid, marginTop: 4 }}>
          {[cost > 0 && `Cost ${inr(cost)}`, ship > 0 && `shipping about ${inr(ship)} (${kg >= 1 ? `${Math.round(kg * 100) / 100} kg` : `${Math.round(kg * 1000)} g`} at ₹${SHIP_PER_KG.toLocaleString("en-IN")}/kg)`].filter(Boolean).join(" + ")}
          {cost > 0 && ship > 0 ? ` = ${inr(cost + ship)} before fees` : ""}
          {p.cur === "INR" && p.amount > 0 && cost + ship > 0 ? ` · leaves ${inr(p.amount - cost - ship)}` : ""}
        </div>
      )}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 5, marginTop: 7, ...(miss && !places.length ? { outline: `1px solid ${C.red}`, borderRadius: 8, padding: 3 } : {}) }}>
        {PLACES.map(([k, name]) => {
          const on = places.includes(k);
          return <button key={k} disabled={!open} onClick={() => toggle(k)} aria-pressed={on}
            style={{ ...small({ padding: mob ? "8px 11px" : "4px 10px", borderRadius: 20 }), ...(on ? { background: C.green, color: "#fff", borderColor: C.green } : {}) }}>{on ? "✓ " : ""}{name}</button>;
        })}
      </div>
    </div>
  );
}
