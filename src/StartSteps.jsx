/* The first steps of listing a piece from Photos (Sir, 17 and 18 Dec 2026), in
   the same box as the listing steps that follow (src/ListSteps.jsx):

   1. Is it already listed? A search over every listing. "It's this one" puts
      the shoot onto that listing (src/MergeSteps.jsx) and nothing new is made.
   2. Its stock card: find it or make it. An exact piece can't go on without
      one. What is already listed from that card or its box shows here, since
      step 1 no longer knows the card.
   3. Size and weight, only when they aren't typed yet.

   Then the listing is written and the price and publish steps open. */
import { useEffect, useMemo, useRef, useState } from "react";
import { C } from "./lmTheme.js";
import { AlreadyListed, ListingRow, listedOn, StockStep } from "./PiecePanel.jsx";
import { reshootTargets, searchTargets, etsyIdIn } from "./reshoot.js";
import { isRound } from "./photoShoots.js";

const ETSY_STATE = { active: "On sale on Etsy", expired: "Expired on Etsy", draft: "A draft on Etsy", inactive: "Switched off on Etsy", sold_out: "Sold out on Etsy" };

const serif = "'Cormorant Garamond',Georgia,serif";
const sidesIn = d => [d.dim_l, d.dim_w, d.dim_h].every(v => +v > 0);

export default function StartSteps({ n, d, cover, card, listings, stock, loadStock, onDetail, onSaveStock, busy, onSame, onEtsyOnly, onNew, onSave, onClose, only = false }) {
  const exact = (d.type || "unique") === "unique";
  const [step, setStep] = useState("exists");
  // The search opens with the piece's own name typed in, less the small words ("ruby in fuchsite sphere" → "ruby fuchsite sphere").
  const [q, setQ] = useState(() => String(d.note || "").toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter(w => w && !["in", "on", "with", "and", "of", "the", "a", "an", "some", "specimen", "piece", "natural"].includes(w)).slice(0, 5).join(" "));
  const [m, setM] = useState({ dim_mode: isRound(d) ? "dia" : "sides", dim_l: d.dim_l ?? "", dim_w: d.dim_w ?? "", dim_h: d.dim_h ?? "", dim_unit: d.dim_unit === "cm" ? "cm" : "mm", weight_g: d.weight_g ?? "" });
  const sphere = m.dim_mode === "dia";
  const sized = sidesIn(m) && +m.weight_g > 0;
  const hadSize = useRef(sidesIn(d) && +d.weight_g > 0).current;
  // New: its stock card next, then size and weight, or straight to the listing when they are there already.
  const goNew = () => setStep("stock");
  const stockOk = !exact || !!d.stock_id;
  const afterStock = () => { if (busy || !stockOk) return; if (hadSize) onNew({}); else setStep("size"); };
  useEffect(() => { if (step === "stock") loadStock?.(); }, [step]); // eslint-disable-line react-hooks/exhaustive-deps
  const box = String(card?.location || "").trim().toLowerCase();
  const near = useMemo(() => !Array.isArray(listings) ? null : listings.filter(l => l && !l.deleted && l.id !== d.listing_id
    && (card && l.linked_stock_id === card.id || !!box && [l.officeLocation, l.boxNumber].some(v => String(v || "").trim().toLowerCase() === box))).length, [listings, card, box, d.listing_id]);
  /* The search goes over everything a piece could be: the ERP's listings and
     the Etsy listings the Renew tab last read (expired or ending soon) that
     the ERP holds no copy of. An Etsy link or number pasted in is found too. */
  const [targets, setTargets] = useState(null);
  useEffect(() => { let on = true; reshootTargets().then(t => on && setTargets(t)).catch(() => on && setTargets([])); return () => { on = false; }; }, []);
  const found = useMemo(() => searchTargets((targets || []).filter(t => !t.listing || t.listing.id !== d.listing_id), q, 40), [targets, q, d.listing_id]);
  const pasted = etsyIdIn(q);
  /* Fewer rows (Sir, 18 Dec 2026: "lil confusing"): only the listings that
     match every word typed; when none do, the three closest. The rest, and the
     Renew tab's waiting list, sit behind one link each. */
  const [more, setMore] = useState(false);
  const [showOwed, setShowOwed] = useState(false);
  useEffect(() => { setMore(false); }, [q]);
  const exactHits = found.filter(t => t.match >= .99);
  const shownHits = more ? found : exactHits.length ? exactHits.slice(0, 4) : found.slice(0, 3);
  // Renew cards waiting for a reshoot: the listings a fresh shoot is most likely for.
  const owed = useMemo(() => (targets || []).filter(t => t.owed).slice(0, 8), [targets]);
  // Nothing listed from its card or box: the question answers itself.
  const decided = useRef(false);
  useEffect(() => { if (near === 0 && targets !== null && !owed.length && !found.length && !decided.current && !only) { decided.current = true; goNew(); } else if (near > 0) decided.current = true; }, [near, targets]); // eslint-disable-line react-hooks/exhaustive-deps
  const STEPS = [["exists", "Already listed?"], ["stock", "Stock card"], ["size", "Size and weight"]];
  const at = Math.max(0, STEPS.findIndex(x => x[0] === step));
  const num = { border: `1px solid ${C.border}`, borderRadius: 9, padding: "11px 8px", fontSize: 16, textAlign: "center", background: C.surface, color: C.ink, width: 74, fontFamily: "inherit" };
  const set = (k, v) => setM(x => ({ ...x, [k]: String(v).replace(/[^\d.]/g, "") }));
  const next = () => { if (busy || (exact && !sized)) return; onNew(m); };
  return (
    <div onMouseDown={e => e.target === e.currentTarget && !busy && onClose()} style={{ position: "fixed", inset: 0, zIndex: 400, background: "rgba(20,15,8,.5)", display: "flex", alignItems: "center", justifyContent: "center", fontFamily: "'Figtree',system-ui,sans-serif" }}>
      <div style={{ background: C.bg, width: "100%", maxWidth: 560, maxHeight: "100%", height: innerWidth < 700 ? "100%" : "auto", overflowY: "auto", borderRadius: innerWidth < 700 ? 0 : 16, display: "flex", flexDirection: "column", boxShadow: "0 24px 70px rgba(0,0,0,.3)", animation: "ng-sheet .24s cubic-bezier(.2,.8,.2,1)" }}>
        <style>{`@keyframes ng-sheet { from { opacity: 0; transform: translateY(24px) } to { opacity: 1; transform: none } }`}</style>
        <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "calc(14px + env(safe-area-inset-top)) 18px 12px", background: C.surface, borderBottom: `1px solid ${C.border}`, position: "sticky", top: 0, zIndex: 2 }}>
          {cover && <img src={cover} alt="" style={{ width: 34, height: 34, borderRadius: 7, objectFit: "cover" }} />}
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: "flex", gap: 4 }}>{[0, 1, 2, 3, 4].map(i => <div key={i} style={{ flex: 1, height: 3, borderRadius: 2, margin: "5px 0", background: i <= at ? C.ink : C.border }} />)}</div>
            <div style={{ fontSize: 12, color: C.inkMid, marginTop: 2 }}><b style={{ color: C.ink }}>{STEPS[at][1]}</b> · piece {n}{only ? "" : " · then price and publish"}</div>
          </div>
          <button type="button" onClick={() => !busy && onClose()} style={{ border: "none", background: "none", fontSize: 24, color: C.inkMid, cursor: "pointer" }}>×</button>
        </div>

        <div style={{ padding: 18, display: "flex", flexDirection: "column", gap: 12, flex: 1 }}>
          {step === "exists" && <>
            <div style={{ fontFamily: serif, fontSize: 28, color: C.ink }}>Is it already listed?</div>
            <div style={{ fontSize: 13, color: C.inkMid, marginTop: -6, lineHeight: 1.45 }}><b style={{ color: C.ink }}>{String(d.note || "").trim() || `Piece ${n}`}</b>. If we list this piece already, pick it: its photos are updated and no second listing is made.</div>
            <div style={{ position: "relative" }}>
              <input value={q} onChange={e => setQ(e.target.value)} placeholder="🔎 Search every listing: name, SKU, or paste an Etsy link"
                style={{ width: "100%", boxSizing: "border-box", border: `1.5px solid ${C.ink}`, borderRadius: 22, padding: "11px 40px 11px 15px", fontSize: 16, background: C.surface, color: C.ink, fontFamily: "inherit" }} />
              {q && <button type="button" onClick={() => setQ("")} title="Clear the search" style={{ position: "absolute", right: 8, top: "50%", transform: "translateY(-50%)", border: "none", background: "none", fontSize: 18, color: C.inkMid, cursor: "pointer" }}>×</button>}
            </div>
            {q.trim() && targets === null && <div style={{ fontSize: 12.5, color: C.inkFaint }}>Reading the listings…</div>}
            {q.trim() && targets !== null && (found.length
              ? <div style={{ border: `1px solid ${C.border}`, borderRadius: 10, background: C.surface, overflow: "hidden" }}>
                  <div style={{ padding: "7px 10px", fontSize: 11.5, fontWeight: 800, color: C.ink, background: C.card }}>{exactHits.length ? "Looks like this piece" : "No exact match. The closest we have"}</div>
                  {shownHits.map((t, i) => t.listing
                  ? <ListingRow key={t.key} l={t.listing} first={i === 0} note={t.state === "expired" ? "expired on Etsy" : ""} onSame={onSame} {...listedOn(t.listing)} first={false} />
                  : <div key={t.key} style={{ display: "flex", gap: 9, alignItems: "center", padding: "6px 10px", borderTop: i ? `1px solid ${C.border}` : "none" }}>
                      <div style={{ width: 40, height: 40, borderRadius: 6, overflow: "hidden", background: C.card, flex: "none", display: "grid", placeItems: "center" }}>{t.img ? <img src={t.img} alt="" loading="lazy" style={{ width: "100%", height: "100%", objectFit: "cover" }} /> : "🏷️"}</div>
                      <a href={`https://www.etsy.com/listing/${t.etsyId}`} target="_blank" rel="noreferrer" style={{ flex: 1, minWidth: 0, textDecoration: "none", color: "inherit" }}>
                        <div style={{ fontSize: 12.5, fontWeight: 650, color: C.ink, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{t.title}</div>
                        <div style={{ fontSize: 11, color: C.inkFaint }}>Etsy only, no ERP copy{t.sku ? ` · ${t.sku}` : ""}</div>
                      </a>
                      <span style={{ fontSize: 11, fontWeight: 800, whiteSpace: "nowrap", borderRadius: 8, padding: "2px 7px", flex: "none", color: C.inkMid, background: C.card }}>{ETSY_STATE[t.state] || "On Etsy"}</span>
                      <button type="button" onClick={() => onEtsyOnly?.(t)} style={{ flex: "none", padding: "5px 9px", borderRadius: 8, border: "none", background: C.ink, color: "#FAF0DC", fontSize: 11.5, fontWeight: 800, cursor: "pointer", fontFamily: "inherit", whiteSpace: "nowrap" }}>It's this one →</button>
                    </div>)}
                  {found.length > shownHits.length && <button type="button" onClick={() => setMore(true)} style={{ display: "block", width: "100%", padding: "9px 10px", border: "none", borderTop: `1px solid ${C.border}`, background: "none", color: C.inkMid, fontSize: 12.5, fontWeight: 700, cursor: "pointer", fontFamily: "inherit", textDecoration: "underline" }}>Show {found.length - shownHits.length} more that are less alike</button>}
                </div>
              : pasted
              ? <button type="button" onClick={() => onEtsyOnly?.({ key: `e:${pasted}`, listing: null, etsyId: pasted, title: `Etsy listing ${pasted}`, img: "", sku: "", ref: "", state: "", plan: null, owed: false, lookup: true })}
                  style={{ alignSelf: "flex-start", padding: "9px 14px", borderRadius: 9, border: "none", background: C.ink, color: "#FAF0DC", fontSize: 13, fontWeight: 800, cursor: "pointer", fontFamily: "inherit" }}>Find Etsy listing {pasted} →</button>
              : <div style={{ fontSize: 12.5, color: C.inkFaint, lineHeight: 1.45 }}>No listing matches that. An expired Etsy listing we hold no copy of may not be here: paste its Etsy link or number and it is looked up.</div>)}
            {near === null && <div style={{ fontSize: 13, color: C.inkFaint }}>Checking what is already listed…</div>}
            {card && near !== null && <AlreadyListed card={card} listings={listings} mine={d.listing_id} onSame={onSame} bare />}
            {owed.length > 0 && !showOwed && <button type="button" onClick={() => setShowOwed(true)} style={{ alignSelf: "flex-start", border: "none", background: "none", padding: 0, color: C.inkMid, fontSize: 12.5, fontWeight: 700, cursor: "pointer", fontFamily: "inherit", textDecoration: "underline" }}>Or one of the {owed.length} listings waiting for new photos</button>}
            {owed.length > 0 && showOwed && (
              <div style={{ border: `1px solid ${C.border}`, borderRadius: 10, background: C.surface, overflow: "hidden" }}>
                <div style={{ padding: "7px 10px", fontSize: 11.5, fontWeight: 800, color: C.ink, background: C.card }}>Waiting for new photos (Renew tab) · {owed.length}</div>
                {owed.map(t => (
                  <div key={t.key} style={{ display: "flex", gap: 9, alignItems: "center", padding: "6px 10px", borderTop: `1px solid ${C.border}` }}>
                    <div style={{ width: 40, height: 40, borderRadius: 6, overflow: "hidden", background: C.card, flex: "none", display: "grid", placeItems: "center" }}>{typeof t.img === "string" && t.img ? <img src={t.img} alt="" loading="lazy" style={{ width: "100%", height: "100%", objectFit: "cover" }} /> : "🏷️"}</div>
                    <div style={{ flex: 1, minWidth: 0, fontSize: 12.5, fontWeight: 650, color: C.ink, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{t.title}</div>
                    <button type="button" onClick={() => onEtsyOnly?.(t)} style={{ flex: "none", padding: "5px 9px", borderRadius: 8, border: "none", background: C.ink, color: "#FAF0DC", fontSize: 11.5, fontWeight: 800, cursor: "pointer", fontFamily: "inherit", whiteSpace: "nowrap" }}>It's this one →</button>
                  </div>
                ))}
              </div>
            )}
          </>}

          {step === "stock" && <>
            <div style={{ fontFamily: serif, fontSize: 28, color: C.ink }}>Its stock card</div>
            <div style={{ fontSize: 13, color: C.inkMid, marginTop: -6, lineHeight: 1.45 }}>{exact ? "Find the card this piece came from, or make a new one. An exact piece needs its card." : "Find the card these come from, or make one. A repeatable can go on without."}</div>
            <StockStep d={d} open exact={exact} stock={stock} listings={listings || []} loadStock={loadStock || (() => {})} onDetail={onDetail} onSaveStock={onSaveStock} />
            {card && <AlreadyListed card={card} listings={listings} mine={d.listing_id} onSame={onSame} bare />}
            {busy && <div style={{ fontSize: 13, color: C.inkMid }}>Writing the listing…</div>}
          </>}

          {step === "size" && <>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
            <div style={{ fontFamily: serif, fontSize: 28, color: C.ink }}>Size and weight</div>
              <span style={{ display: "inline-flex", border: `1px solid ${C.border}`, borderRadius: 9, overflow: "hidden" }}>
                {[["sides", "L × W × H"], ["dia", "Ø Diameter"]].map(([v, l]) => (
                  <button key={v} type="button" onClick={() => setM(x => v === "dia" ? { ...x, dim_mode: "dia", dim_w: x.dim_l, dim_h: x.dim_l } : { ...x, dim_mode: "sides" })}
                    style={{ border: "none", padding: "8px 12px", fontSize: 13, fontWeight: 700, cursor: "pointer", fontFamily: "inherit", background: m.dim_mode === v ? C.ink : C.surface, color: m.dim_mode === v ? "#FAF0DC" : C.inkMid }}>{l}</button>
                ))}
              </span>
            </div>
            <div style={{ fontSize: 13, color: C.inkMid, marginTop: -6 }}>{exact ? sphere ? "Sold by its diameter and its weight." : "An exact piece is sold by its own measurements: all three sides and the weight." : "Optional for a repeatable: a typical piece's size and weight."}</div>
            <div style={{ display: "flex", gap: 7, alignItems: "center", flexWrap: "wrap" }}>
              {sphere && <>
                <span style={{ color: C.inkMid, fontWeight: 700 }}>Ø</span>
                <input autoFocus inputMode="decimal" value={m.dim_l} placeholder="Diameter" onChange={e => { const v = e.target.value.replace(/[^\d.]/g, ""); setM(x => ({ ...x, dim_l: v, dim_w: v, dim_h: v })); }} onKeyDown={e => e.key === "Enter" && next()} style={{ ...num, width: 120 }} />
              </>}
              {!sphere && [["dim_l", "L"], ["dim_w", "W"], ["dim_h", "H"]].map(([k, ph], i) => <span key={k} style={{ display: "flex", gap: 7, alignItems: "center" }}>
                {i > 0 && <span style={{ color: C.inkFaint }}>×</span>}
                <input autoFocus={i === 0} inputMode="decimal" value={m[k]} placeholder={ph} onChange={e => set(k, e.target.value)} onKeyDown={e => e.key === "Enter" && next()} style={num} />
              </span>)}
              <select value={m.dim_unit} onChange={e => setM(x => ({ ...x, dim_unit: e.target.value }))} style={{ ...num, width: 70, padding: "11px 4px" }}><option value="mm">mm</option><option value="cm">cm</option></select>
            </div>
            <div style={{ display: "flex", gap: 7, alignItems: "center" }}>
              <input inputMode="decimal" value={m.weight_g} placeholder="Weight" onChange={e => set("weight_g", e.target.value)} onKeyDown={e => e.key === "Enter" && next()} style={{ ...num, width: 120 }} />
              <span style={{ fontSize: 14, color: C.inkMid }}>grams</span>
            </div>
            {busy && <div style={{ fontSize: 13, color: C.inkMid }}>Writing the listing…</div>}
          </>}
          {step === "exists" && busy && <div style={{ fontSize: 13, color: C.inkMid }}>Writing the listing…</div>}
        </div>

        <div style={{ display: "flex", gap: 10, padding: "12px 18px calc(12px + env(safe-area-inset-bottom))", borderTop: `1px solid ${C.border}`, background: C.surface, position: "sticky", bottom: 0 }}>
          {step === "size" && onSave && <button type="button" disabled={busy} onClick={() => onSave(m)} title="Keep what is typed and carry on later" style={{ padding: "13px 14px", borderRadius: 10, border: "none", background: "none", color: C.inkMid, fontWeight: 700, fontSize: 13, cursor: "pointer", textDecoration: "underline" }}>Save & close</button>}
          {step !== "exists" && !only && <button type="button" disabled={busy} onClick={() => setStep(step === "size" ? "stock" : "exists")} style={{ padding: "13px 18px", borderRadius: 10, border: `1px solid ${C.border}`, background: C.surface, color: C.ink, fontWeight: 700, fontSize: 14, cursor: "pointer" }}>Back</button>}
          <div style={{ flex: 1 }} />
          {only
            ? <button type="button" onClick={onClose} style={{ padding: "13px 22px", borderRadius: 10, border: `1px solid ${C.border}`, background: C.surface, color: C.ink, fontWeight: 700, fontSize: 14, cursor: "pointer" }}>It isn't listed elsewhere</button>
            : step === "stock"
            ? <button type="button" disabled={busy || !stockOk} onClick={afterStock} title={stockOk ? "" : "Link its stock card first"} style={{ padding: "13px 26px", borderRadius: 10, border: "none", background: C.ink, color: "#FAF0DC", fontWeight: 800, fontSize: 15, cursor: busy ? "wait" : "pointer", opacity: busy || !stockOk ? .4 : 1 }}>{busy ? "Writing…" : !stockOk ? "Link its card first" : d.stock_id ? "Next →" : "No card, go on →"}</button>
            : step === "exists"
            ? <button type="button" disabled={busy || near === null} onClick={goNew} style={{ padding: "13px 22px", borderRadius: 10, border: "none", background: C.ink, color: "#FAF0DC", fontWeight: 800, fontSize: 15, cursor: "pointer", opacity: busy || near === null ? .5 : 1 }}>{busy ? "Writing…" : "No, it's new →"}</button>
            : <button type="button" disabled={busy || (exact && !sized)} onClick={next} style={{ padding: "13px 26px", borderRadius: 10, border: "none", background: C.ink, color: "#FAF0DC", fontWeight: 800, fontSize: 15, cursor: busy ? "wait" : "pointer", opacity: busy || (exact && !sized) ? .4 : 1 }}>{busy ? "Writing…" : "Next"}</button>}
        </div>
      </div>
    </div>
  );
}
