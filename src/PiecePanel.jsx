/* The steps on a piece's card in Photos, in Listing Manager's own order
   (Sir, 17 Dec 2026):

   1. What it is. AI writes the one line ("cubic green apophyllite specimen
      with some stilbite") from the photo; the person confirms it once, or
      corrects it.
   2. Its stock card: link one, or make one here. A linked card shows what it
      is still missing (cost price, vendor, where it is kept) to fill in.
   3. Size and weight (in src/PhotoShoots.jsx, as before).
   Then Approve makes and writes the listing, and "List it" carries on in
   Listing Manager's own steps (src/ListSteps.jsx): where it goes, the piece,
   the price, publish. Price and places are not asked for here: that flow
   already does it, with the fees and the shipping worked out.

   Nothing here publishes anything. */
import React, { useState, useMemo, useEffect } from "react";
import { C, FI } from "./ui.jsx";
import { mob, uid, loadK, upsertItemK } from "./utils.js";
import { CHANNELS, linkOf, nextLocation, knownLocations } from "./listingChannels.js";
import { SHAPES } from "../lib/listingCategories.js";

// What still stands between a piece and its listing, in words; nothing when it is ready.
export function missingToList(d = {}) {
  const out = [];
  if (!String(d.note || "").trim()) out.push("what it is");
  else if (d.note_ai && !d.note_ok) out.push("your OK on what it is");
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
/* What is already listed from a stock card, or from its box (Sir, 17 Dec
   2026): seen the moment the card is linked, so the same piece isn't listed
   twice. From the ERP's own listings, which carry the Etsy ones. */
const imgOf = l => { const i = (l.images || [])[0]; return typeof i === "string" ? i : i?.url_170x135 || i?.url_570xN || i?.url_fullxfull || i?.url || ""; };
// Where a listing is: every place it is on, the ones on sale, and a link to it.
export const listedOn = l => {
  const on = CHANNELS.map(c => ({ c, k: linkOf(l, c.key) })).filter(x => x.k.linked);
  const live = on.filter(x => x.k.status === "active");
  return { on, live, url: (live[0] || on[0])?.k.live || "" };
};
export function ListingRow({ l, note, on, live, url, onSame, first = false }) {
  return (
    <a href={url || undefined} target="_blank" rel="noreferrer"
      style={{ display: "flex", gap: 9, alignItems: "center", padding: "6px 10px", borderTop: first ? "none" : `1px solid ${C.border}`, textDecoration: "none", color: "inherit", cursor: url ? "pointer" : "default" }}>
      <div style={{ width: 40, height: 40, borderRadius: 6, overflow: "hidden", background: C.card, flex: "none", display: "grid", placeItems: "center" }}>
        {imgOf(l) ? <img src={imgOf(l)} alt="" loading="lazy" style={{ width: "100%", height: "100%", objectFit: "cover" }} /> : "🏷️"}</div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 12.5, fontWeight: 650, color: C.ink, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{l.title || "Untitled"}</div>
        <div style={{ fontSize: 11, color: C.inkFaint, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
          {[note, [l.size, l.weight].filter(Boolean).join(" · "), +l.price_etsy > 0 && `₹${Math.round(+l.price_etsy).toLocaleString("en-IN")}`].filter(Boolean).join(" · ")}</div>
      </div>
      <span style={{ fontSize: 11, fontWeight: 800, whiteSpace: "nowrap", borderRadius: 8, padding: "2px 7px", flex: "none",
        color: live.length ? "#fff" : C.inkMid, background: live.length ? C.green : C.card }}>
        {live.length ? `Live · ${live.map(x => x.c.short || x.c.label).join(", ")}` : on.length ? `Not on sale · ${on.map(x => x.c.short || x.c.label).join(", ")}` : "ERP draft"}</span>
      {onSame && <button type="button" onClick={e => { e.preventDefault(); e.stopPropagation(); onSame(l); }} title="This piece is that listing: put these photos on it, no second listing"
        style={{ flex: "none", padding: "5px 9px", borderRadius: 8, border: "none", background: C.ink, color: "#FAF0DC", fontSize: 11.5, fontWeight: 800, cursor: "pointer", fontFamily: "inherit", whiteSpace: "nowrap" }}>It's this one →</button>}
    </a>
  );
}
// Shown on the first step of listing a piece (src/StartSteps.jsx).
export function AlreadyListed({ card, listings, mine, onSame, bare = false }) {
  const [all, setAll] = useState(false);
  const rows = useMemo(() => {
    if (!card || !Array.isArray(listings)) return null;
    const box = String(card.location || "").trim().toLowerCase();
    return listings.filter(l => l && l.id !== mine && !l.deleted).map(l => {
      const same = l.linked_stock_id === card.id;
      const inBox = !same && !!box && [l.officeLocation, l.boxNumber].some(v => String(v || "").trim().toLowerCase() === box);
      if (!same && !inBox) return null;
      return { l, same, ...listedOn(l) };
    }).filter(Boolean).sort((a, b) => (b.same - a.same) || (b.live.length - a.live.length));
  }, [card, listings, mine]);
  if (!card) return null;
  if (!rows) return <div style={{ fontSize: 11.5, color: C.inkFaint, marginTop: 6 }}>Checking what is already listed from this card…</div>;
  if (!rows.length) return <div style={{ fontSize: 11.5, color: C.green, marginTop: 6 }}>✓ Nothing is listed from this card{card.location ? ` or from ${card.location}` : ""} yet.</div>;
  return (
    <div style={{ marginTop: bare ? 0 : 8, border: `1px solid ${C.border}`, borderRadius: 10, background: C.surface, overflow: "hidden" }}>
      <div style={{ padding: "7px 10px", fontSize: 11.5, fontWeight: 800, color: C.ink, background: C.card }}>Listed from its stock card{card.location ? ` or ${card.location}` : ""} · {rows.length}</div>
      {(all ? rows : rows.slice(0, 6)).map(r => <ListingRow key={r.l.id} {...r} note={r.same ? "this card" : "same box"} onSame={onSame} />)}
      {rows.length > 6 && <button onClick={() => setAll(v => !v)} style={{ width: "100%", padding: "6px 10px", border: "none", borderTop: `1px solid ${C.border}`, background: "transparent", fontSize: 12, color: C.inkMid, cursor: "pointer", fontFamily: "inherit" }}>{all ? "Show fewer" : `Show all ${rows.length}`}</button>}
    </div>
  );
}

/* Stock keeps its cost per its first unit. Bought by the kilo, the price per
   kilo × the kilos, shared over the pieces, is that price (as Listing Manager). */
export const stockTotal = ns => !+ns.price ? 0 : ns.per === "unit2" ? +ns.price * (+ns.qty2 || 0) : +ns.price * (+ns.qty || 1);
export const stockCostPerUnit = ns => { const t = stockTotal(ns); return t ? Math.round(t / Math.max(1, +ns.qty || 1) * 100) / 100 : 0; };
/* A stock card is named for the stone alone, with its shape beside it (Sir, 18
   Dec 2026): "polished bumblebee freeform" → Bumblebee + Freeform, not the
   whole line. The shape is the word in the piece's line that is one of our
   shapes (or a word for one); finish words and whatever follows "with" are
   the listing's business, not the card's. */
const SHAPE_WORDS = { sphere: "Sphere", ball: "Sphere", orb: "Sphere", heart: "Heart", palmstone: "Palmstone", palm: "Palmstone", tower: "Tower", obelisk: "Tower", tumbled: "Tumbled", tumble: "Tumbled",
  bracelet: "Bracelet", pendant: "Pendant", pendulum: "Pendulum", bowl: "Bowl", rough: "Rough", raw: "Rough", chunk: "Rough", specimen: "Mineral", mineral: "Mineral", cluster: "Mineral", geode: "Mineral", druzy: "Mineral",
  egg: "Egg", skull: "Skull", pyramid: "Pyramid", chips: "Chips", freeform: "Freeform", set: "Set", mala: "Mala", wand: "Wand", point: "Point", slab: "Slab", slice: "Slab", plate: "Slab" };
const FINISH = new Set(["polished", "natural", "genuine", "large", "small", "big", "mini", "xl", "medium", "beautiful", "high", "quality", "aaa", "a", "an", "the", "some", "piece", "crystal", "stone", "carved", "carving", "shaped", "shape"]);
export function stoneAndShape(line) {
  const words = String(line || "").toLowerCase().replace(/[^a-z\s-]/g, " ").split(/\s+/).filter(Boolean);
  let shape = "";
  const keep = [];
  let past = false;   // past "with": only the shape is still looked for
  for (const w0 of words) {
    if (w0 === "with" || w0 === "and" || w0 === "on") { if (keep.length) past = true; continue; }   // "… with peach stilbite": the second stone is not the card's name
    const w = w0.replace(/s$/, "") in SHAPE_WORDS ? w0.replace(/s$/, "") : w0;
    if (SHAPE_WORDS[w]) { shape = shape && shape !== "Mineral" ? shape : SHAPE_WORDS[w]; continue; }
    if (past || FINISH.has(w0)) continue;
    keep.push(w0);
  }
  const cap = v => v.replace(/(^|[\s-])([a-z])/g, (m, a, b) => a + b.toUpperCase()).replace(/\b(In|Of)\b/g, x => x.toLowerCase());
  return { material: cap(keep.join(" ").replace(/\s+(in|of)$/, "")).slice(0, 60), shape };
}
// A new card's form, opened for a piece: its weight goes in as the kilos, so a per-kilo cost works straight away.
const blankCard = (d, over = {}) => { const kg = +d.weight_g > 0 ? Math.round(+d.weight_g) / 1000 : 0;
  const named = stoneAndShape(d.note);
  return { material: named.material || String(d.note || "").trim().replace(/^./, c => c.toUpperCase()).slice(0, 60), shape: named.shape, vendor: "", vendorId: "", qty: String(d.type === "repeatable" ? d.qty || 1 : 1), unit: "pcs",
    qty2: kg ? String(kg) : "", unit2: "kg", price: "", per: kg ? "unit2" : "unit", sku: "", location: "", ...over }; };

export function StockStep({ d, open, exact, stock, listings = [], loadStock, onDetail, onSaveStock }) {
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

  /* The stock card form: the same fields as Listing Manager's "New stock card"
     (src/ListingManagerApp.jsx newStockForm): stone and shape from lists, our
     vendors to pick from, two units, cost per unit or per kilo, the next free
     box, SKU. */
  const [vendors, setVendors] = useState(null);
  const [vendorOpen, setVendorOpen] = useState(false);
  useEffect(() => {
    if (!making || vendors) return;
    loadK("ng-vendors-v5").then(v => setVendors((Array.isArray(v) ? v : []).filter(x => x?.name).map(x => ({ id: x.id, name: String(x.name).trim() })).sort((x, y) => x.name.localeCompare(y.name)))).catch(() => setVendors([]));
  }, [making, vendors]);
  const addVendor = name => run(async () => {
    const v = { id: uid(), name: name.trim(), companyName: "", gstin: "", pan: "", location: "", country: "India", contact: "", email: "", notes: "", files: [], addedFrom: "photos" };
    await upsertItemK("ng-vendors-v5", v, { prepend: true });
    setVendors(list => [...(list || []), { id: v.id, name: v.name }].sort((x, y) => x.name.localeCompare(y.name)));
    setMaking(x => ({ ...x, vendor: v.name, vendorId: v.id })); setVendorOpen(false);
  });
  const stones = useMemo(() => [...new Set((stock || []).map(x => String(x.material || "").trim()).filter(Boolean))].sort().slice(0, 400), [stock]);
  const places = useMemo(() => (making ? knownLocations(listings || [], stock || []) : []), [making, listings, stock]);
  const makeForm = () => {
    const ns = making, upd = patch => setMaking(x => ({ ...x, ...patch }));
    const fi = (extra = {}) => ({ ...FI, padding: "7px 9px", ...extra });
    const L = ({ children }) => <div style={{ fontSize: 10.5, fontWeight: 700, color: C.inkFaint, textTransform: "uppercase", letterSpacing: .5, marginBottom: 3 }}>{children}</div>;
    const total = stockTotal(ns), each = stockCostPerUnit(ns);
    const three = v => String(v || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 3).padEnd(3, "X");
    const prefix = `${three(ns.material)}-${three(ns.shape)}`;
    const autoSku = `${prefix}-${String((stock || []).filter(x => String(x.sku || "").startsWith(prefix)).length + 1).padStart(3, "0")}`;
    const vq = String(ns.vendor || "").trim().toLowerCase();
    const vhits = (vendors || []).filter(v => !vq || v.name.toLowerCase().includes(vq)).slice(0, 8);
    return (
      <div style={{ background: C.card, borderRadius: 10, padding: 10, border: `1.5px solid ${C.ink}` }}>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
          <div><L>Stone</L><input value={ns.material || ""} onChange={e => upd({ material: e.target.value })} list="pp-stones" placeholder="Ruby in Zoisite" style={fi()} /><datalist id="pp-stones">{stones.map(x => <option key={x} value={x} />)}</datalist></div>
          <div><L>Shape</L><input value={ns.shape || ""} onChange={e => upd({ shape: e.target.value })} list="pp-shapes" placeholder="Pick or type, e.g. Specimen" style={fi()} /><datalist id="pp-shapes">{SHAPES.map(x => <option key={x} value={x} />)}</datalist></div>
          <div style={{ gridColumn: "1 / -1", position: "relative" }}><L>Vendor</L>
            <input value={ns.vendor || ""} onFocus={() => setVendorOpen(true)} onBlur={() => setTimeout(() => setVendorOpen(false), 150)}
              onChange={e => { upd({ vendor: e.target.value, vendorId: "" }); setVendorOpen(true); }} placeholder="Type to search our vendors" style={fi()} />
            {vendorOpen && (
              <div style={{ position: "absolute", left: 0, right: 0, top: "100%", zIndex: 5, marginTop: 4, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 10, boxShadow: "0 8px 24px rgba(0,0,0,.12)", overflow: "hidden" }}>
                {vhits.map(v => <button key={v.id} type="button" onMouseDown={e => e.preventDefault()} onClick={() => { upd({ vendor: v.name, vendorId: v.id }); setVendorOpen(false); }}
                  style={{ display: "block", width: "100%", textAlign: "left", padding: "8px 11px", border: "none", borderBottom: `1px solid ${C.border}`, background: v.id === ns.vendorId ? C.amberBg : "transparent", cursor: "pointer", fontSize: 13.5, color: C.ink, fontFamily: "inherit" }}>{v.name}</button>)}
                {vq && !(vendors || []).some(v => v.name.toLowerCase() === vq) && <button type="button" onMouseDown={e => e.preventDefault()} onClick={() => addVendor(ns.vendor)}
                  style={{ display: "block", width: "100%", textAlign: "left", padding: "9px 11px", border: "none", background: "transparent", cursor: "pointer", fontSize: 13.5, fontWeight: 800, color: C.ink, fontFamily: "inherit" }}>+ Add “{ns.vendor.trim()}” as a new vendor</button>}
                {!vhits.length && !vq && <div style={{ padding: "8px 11px", fontSize: 12.5, color: C.inkFaint }}>{vendors ? "No vendors yet: type a name to add one" : "Loading vendors…"}</div>}
              </div>
            )}
          </div>
          <div><L>Quantity</L><div style={{ display: "flex", gap: 5 }}>
            <input type="number" inputMode="decimal" value={ns.qty ?? ""} onChange={e => upd({ qty: e.target.value })} style={fi({ flex: 1, minWidth: 0 })} />
            <select value={ns.unit || "pcs"} onChange={e => upd({ unit: e.target.value })} style={fi({ width: 70 })}>{["pcs", "kg", "gm", "ct", "lot"].map(u => <option key={u} value={u}>{u}</option>)}</select></div></div>
          <div><L>Second unit</L><div style={{ display: "flex", gap: 5 }}>
            <input type="number" inputMode="decimal" value={ns.qty2 ?? ""} onChange={e => upd({ qty2: e.target.value })} placeholder="e.g. 3.9" style={fi({ flex: 1, minWidth: 0 })} />
            <select value={ns.unit2 || "kg"} onChange={e => upd({ unit2: e.target.value })} style={fi({ width: 70 })}>{["kg", "gm", "ct", "pcs"].map(u => <option key={u} value={u}>{u}</option>)}</select></div></div>
          <div><L>Cost price</L><input type="number" inputMode="decimal" value={ns.price ?? ""} onChange={e => upd({ price: e.target.value })} placeholder="₹" style={fi()} /></div>
          <div><L>Per</L><select value={ns.per || "unit"} onChange={e => upd({ per: e.target.value })} style={fi()}>
            <option value="unit">{ns.unit || "pcs"}</option>{ns.qty2 && <option value="unit2">{ns.unit2 || "kg"}</option>}</select></div>
          {total > 0 && <div style={{ gridColumn: "1 / -1", fontSize: 12.5, color: C.ink }}>Total cost <b>{inr(Math.round(total))}</b>{+ns.qty > 1 ? ` · ${inr(each)} per ${ns.unit || "pcs"}` : ""}</div>}
          <div style={{ gridColumn: "1 / -1" }}><L>Stored at</L>
            <div style={{ display: "flex", gap: 5, alignItems: "center", flexWrap: "wrap" }}>
              <input value={ns.location || ""} onChange={e => upd({ location: e.target.value })} list="pp-places" placeholder="Shelf, box, drawer…" style={fi({ flex: 1, minWidth: 110 })} />
              <datalist id="pp-places">{places.map(l => <option key={l.label} value={l.label} />)}</datalist>
              {[["box", "Next free box number"], ["stk", "Next free STK shelf"]].map(([series, title]) => {
                const next = nextLocation([...(stock || []), ...(listings || []).map(l => ({ location: l.officeLocation }))], series);
                return <button key={series} type="button" title={title} onClick={() => upd({ location: next })} style={small({ flex: "none", whiteSpace: "nowrap" })}>{series === "box" ? `Next box ${next}` : `+ ${next}`}</button>;
              })}
            </div></div>
          <div style={{ gridColumn: "1 / -1" }}><L>SKU</L><input value={ns.sku || ""} onChange={e => upd({ sku: e.target.value.toUpperCase() })} placeholder={autoSku} style={fi({ fontFamily: "monospace" })} /></div>
        </div>
        <div style={{ display: "flex", gap: 6, marginTop: 9 }}>
          <button onClick={() => { setMaking(null); setErr(""); }} style={small()}>Cancel</button>
          <button disabled={busy || !stock || !String(ns.material || "").trim()} onClick={() => run(async () => { const saved = await onSaveStock(making, making._edit || ""); if (saved) { link(saved); setMaking(null); } })}
            style={solid(C.ink, { flex: 1, opacity: busy || !stock || !String(ns.material || "").trim() ? .5 : 1 })}>{busy ? "Saving…" : making._edit ? "Save card" : "Make card & link"}</button>
        </div>
      </div>
    );
  };

  if (d.stock_id) {
    /* A box often holds more than the stone its card is named for: a white
       scolecite kept in the green apophyllite's box was linked to that card,
       and stock went on saying the box held apophyllite only (Sir, 17 Dec
       2026). When the card's stone isn't in the piece's own line, say so and
       offer the piece a card of its own in the same box. */
    const words = v => String(v || "").toLowerCase().split(/[^a-z]+/).filter(w => w.length > 3 && !["mineral", "specimen", "cluster", "crystal", "natural", "with", "some"].includes(w));
    const other = !!card && words(card.material || card.desc).length > 0 && words(d.note).length > 0 && !words(card.material || card.desc).some(w => words(d.note).includes(w));
    const ownCard = () => {
      const kg = (+d.weight_g || 0) / 1000, perKg = String(card?.unit || "").toLowerCase() === "kg" || String(card?.unit2 || "").toLowerCase() === "kg";
      // The lot's rate carries over when the lot is costed by the kilo: the piece's own kilos × that rate.
      setMaking(blankCard(d, { qty: "1", location: card?.location || d.stock_location || "", vendor: card?.vendor || "", vendorId: card?.vendorId || "",
        ...(+card?.costPrice > 0 && perKg && /kg/i.test(`${card.unit}`) && kg ? { price: String(+card.costPrice), per: "unit2" } : {}) }));
    };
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
          <div style={{ display: "flex", flexDirection: "column", gap: 5, flex: "none" }}>
            {card && <button onClick={() => setMaking({ _edit: card.id, material: card.material || "", shape: card.shape || "", vendor: card.vendor || "", vendorId: card.vendorId || "", qty: String(card.qty ?? ""), unit: card.unit || "pcs",
              qty2: String(card.qty2 ?? ""), unit2: card.unit2 || "kg", price: card.costPrice ? String(card.costPrice) : "", per: "unit", sku: card.sku || "", location: card.location || "" })}
              style={{ padding: "6px 11px", borderRadius: 8, border: "none", background: C.ink, color: "#FAF0DC", fontSize: 12, fontWeight: 800, cursor: "pointer", fontFamily: "inherit" }}>Edit</button>}
            {open && <button onClick={() => { setFill({}); setMaking(null); onDetail({ stock_id: "", stock_label: "", stock_location: "", stock_sku: "", stock_material: "", stock_size: "" }); }}
              style={{ padding: "6px 11px", borderRadius: 8, border: `1px solid ${C.border}`, background: C.surface, color: C.red, fontSize: 12, fontWeight: 700, cursor: "pointer", fontFamily: "inherit" }}>Unlink</button>}
          </div>
        </div>
        {making && (open || making._edit) && <div style={{ marginTop: 6 }}>
          <div style={{ fontSize: 11.5, fontWeight: 700, color: C.inkMid, marginBottom: 4 }}>{making._edit ? `Editing this stock card (${card?.sku || "no SKU"}): the change shows everywhere the card is used` : "A new card for this piece"}</div>
          {makeForm()}</div>}
        {card && away(card) > 0 && <div style={{ marginTop: 6, border: `1.5px solid ${C.amber}`, background: C.amberBg, borderRadius: 10, padding: "7px 10px", fontSize: 12, color: C.ink }}>
          <b>🎪 This stock is at {card.showTag || "a show"}</b>: it isn't on the shelf. List it only once it's back.</div>}
        {open && !making && card && (other
          ? <div style={{ marginTop: 6, border: `1.5px solid ${C.amber}`, background: C.amberBg, borderRadius: 10, padding: "8px 10px", fontSize: 12.5, color: C.ink, lineHeight: 1.45 }}>
              <b>This card is {nameOf(card)}.</b> Linking this piece to it doesn't add the piece to the box: stock still shows only what the card says.
              <div style={{ marginTop: 6 }}><button onClick={ownCard} style={solid(C.ink)}>Give it its own card{card.location ? ` in ${card.location}` : ""}</button></div>
            </div>
          : <button onClick={ownCard} style={{ marginTop: 5, background: "none", border: "none", padding: 0, fontSize: 12, color: C.inkMid, textDecoration: "underline", cursor: "pointer", fontFamily: "inherit" }}>A different stone in the same box? Give it its own card</button>)}
        {open && !making && gaps.length > 0 && (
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
            <button onClick={() => { loadStock(); setMaking(blankCard(d)); }} style={small({ flex: "none", borderRadius: 20 })}>+ New card</button>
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
        makeForm()
      )}
      {err && <div style={{ fontSize: 12, color: C.red, marginTop: 4 }}>{err}</div>}
    </div>
  );
}
