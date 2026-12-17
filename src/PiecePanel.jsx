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
const away = x => (x?.showId || x?.showTag) ? 1 : 0;   // out at a show, not on the shelf
const nameOf = x => x?.desc || [x?.material, x?.shape].filter(Boolean).join(" ") || "Stock item";
const photoOf = x => x?.photo || x?.photos?.[0] || "";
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
  // The same search as Listing Manager's stock box: every word typed must be on the card; cards out at a show come last.
  const hits = useMemo(() => {
    const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length || !stock) return [];
    return stock.filter(x => {
      if (x.soldDate && !(+x.qty > 0)) return false;
      const hay = [x.desc, x.material, x.shape, x.size, x.sku, x.location, x.showTag, x.grade, x.origin, x.notes].filter(Boolean).join(" ").toLowerCase();
      return terms.every(t => hay.includes(t));
    }).sort((a, b) => away(a) - away(b)).slice(0, 8);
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
        <div style={{ border: `1px solid ${C.border}`, borderRadius: 10, padding: 9, background: C.bg, display: "flex", gap: 10, alignItems: "flex-start" }}>
          {photoOf(card) ? <img src={photoOf(card)} alt="" style={{ width: 48, height: 48, borderRadius: 8, objectFit: "cover", flex: "none" }} />
            : <div style={{ width: 48, height: 48, borderRadius: 8, background: C.card, display: "grid", placeItems: "center", flex: "none" }}>💎</div>}
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 10.5, fontWeight: 800, color: C.inkFaint, textTransform: "uppercase", letterSpacing: .5 }}>Linked stock card{(card?.sku || d.stock_sku) ? ` · ${card?.sku || d.stock_sku}` : ""}</div>
            <div style={{ fontSize: 13.5, fontWeight: 800, color: C.ink }}>{card ? nameOf(card) : d.stock_label}</div>
            <div style={{ fontSize: 12.5, fontWeight: 700, color: (card?.location || d.stock_location) ? C.ink : C.red, marginTop: 2 }}>{(card?.location || d.stock_location) ? `📍 ${card?.location || d.stock_location}` : "📍 No location on this card"}</div>
            {card && <div style={{ fontSize: 12, color: C.inkMid, marginTop: 2, lineHeight: 1.45 }}>
              {card.qty} {card.unit || "pcs"}{String(card.qty2 ?? "").trim() ? ` · ${card.qty2} ${card.unit2 || ""}` : ""}
              {" · "}{+card.costPrice > 0 ? `Cost ${inr(+card.costPrice)} per ${card.unit || "pcs"}` : "No cost price"}{card.vendor ? ` · ${card.vendor}` : ""}
            </div>}
          </div>
          {open && <button onClick={() => { setFill({}); onDetail({ stock_id: "", stock_label: "", stock_location: "", stock_sku: "", stock_material: "", stock_size: "" }); }}
            style={{ padding: "6px 11px", borderRadius: 8, border: `1px solid ${C.border}`, background: C.surface, color: C.red, fontSize: 12, fontWeight: 700, cursor: "pointer", fontFamily: "inherit", flex: "none" }}>Unlink</button>}
        </div>
        {card && away(card) > 0 && <div style={{ marginTop: 6, border: `1.5px solid ${C.amber}`, background: C.amberBg, borderRadius: 10, padding: "7px 10px", fontSize: 12, color: C.ink }}>
          <b>🎪 This stock is at {card.showTag || "a show"}</b>: it isn't on the shelf. List it only once it's back.</div>}
        {open && gaps.length > 0 && (
          <div style={{ marginTop: 8 }}>
            <div style={{ fontSize: 11.5, fontWeight: 700, color: C.amber, marginBottom: 5 }}>Missing on the card: {gaps.map(g => g[1].replace(" ₹", "").toLowerCase()).join(", ")}. Fill in what you know.</div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {gaps.map(([k, ph]) => <React.Fragment key={k}>{field(fill, setFill, k, ph, { flex: "1 1 90px", minWidth: 0, padding: "8px 10px" })}</React.Fragment>)}
              <button disabled={busy || !typed} onClick={() => run(async () => { const saved = await onSaveStock(fill, card.id); setFill({}); if (saved) link(saved); })}
                style={{ padding: "8px 14px", borderRadius: 8, border: "none", background: C.ink, color: "#FAF0DC", fontSize: 12.5, fontWeight: 800, cursor: "pointer", fontFamily: "inherit", opacity: busy || !typed ? .5 : 1, flex: "none" }}>{busy ? "Saving…" : "Save to card"}</button>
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
        <>
          <div style={{ display: "flex", gap: 6 }}>
            <input value={q} onFocus={loadStock} onChange={e => setQ(e.target.value)} placeholder="🔎 Find its stock card: stone, SKU, box…"
              style={{ ...FI, flex: 1, minWidth: 0, borderRadius: 20, padding: "8px 12px", ...(exact && d.show_missing ? { borderColor: C.red, background: C.redBg } : {}) }} />
            <button onClick={() => { loadStock(); setMaking({ material: String(d.note || "").trim().slice(0, 60), shape: "", qty: String(d.type === "repeatable" ? d.qty || 1 : 1), location: "", costPrice: "", vendor: "" }); }} style={small({ flex: "none", borderRadius: 20 })}>+ New card</button>
          </div>
          {q && !stock && <div style={{ fontSize: 11.5, color: C.inkFaint, marginTop: 5 }}>Loading stock…</div>}
          {hits.length > 0 && (
            <div style={{ marginTop: 6, border: `1px solid ${C.border}`, borderRadius: 10, overflow: "hidden", background: C.surface }}>
              {hits.map((x, i) => {
                const out = away(x) > 0;
                return (
                  <button key={x.id} type="button" onClick={() => {
                      if (out && !window.confirm(`${x.sku || "This stock"} is at ${x.showTag || "a show"}, not on the shelf. Link it anyway?`)) return;
                      link(x); setQ(""); }}
                    style={{ display: "flex", gap: 10, alignItems: "center", width: "100%", textAlign: "left", padding: "7px 10px", border: "none", borderBottom: i < hits.length - 1 ? `1px solid ${C.border}` : "none",
                      background: out ? C.bg : "transparent", cursor: "pointer", opacity: out ? .75 : 1, fontFamily: "inherit" }}>
                    <div style={{ width: 36, height: 36, borderRadius: 6, overflow: "hidden", background: C.card, flex: "none", display: "grid", placeItems: "center", fontSize: 14 }}>
                      {photoOf(x) ? <img src={photoOf(x)} alt="" loading="lazy" style={{ width: "100%", height: "100%", objectFit: "cover", filter: out ? "grayscale(.6)" : "none" }} /> : "💎"}</div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 13, fontWeight: 650, color: C.ink, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{nameOf(x)}</div>
                      <div style={{ fontSize: 11, color: C.inkFaint, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                        {[x.sku, `${x.qty ?? "?"} ${x.unit || "pcs"}`, String(x.qty2 ?? "").trim() && `${x.qty2} ${x.unit2 || ""}`, x.weightGm && `${x.weightGm}g`, x.size].filter(Boolean).join(" · ")}</div>
                    </div>
                    {out
                      ? <span style={{ fontSize: 11.5, fontWeight: 800, color: C.amber, background: C.amberBg, border: `1px solid ${C.amber}60`, borderRadius: 8, padding: "3px 8px", whiteSpace: "nowrap", maxWidth: 130, overflow: "hidden", textOverflow: "ellipsis" }} title={x.showTag || ""}>🎪 At {x.showTag || "a show"}</span>
                      : <span style={{ fontSize: 12, fontWeight: 700, color: x.location ? C.ink : C.inkFaint, whiteSpace: "nowrap", maxWidth: 110, overflow: "hidden", textOverflow: "ellipsis" }}>{x.location ? `📍 ${x.location}` : "no location"}</span>}
                  </button>
                );
              })}
            </div>
          )}
          {q.trim() && stock && !hits.length && <div style={{ fontSize: 11.5, color: C.inkFaint, marginTop: 5 }}>No stock matches “{q}”. Make a new card for it.</div>}
        </>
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
