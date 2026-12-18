/* "This piece is already listed": the steps that put a fresh shoot onto the
   listing we have, in place of a second one (Sir, 17 Dec 2026).

   Two pages in the listing steps (src/ListSteps.jsx), opened from Photos:
   Photos, where the listing's own pictures and the new ones sit in one grid
   and each is kept or left out, and Update, which says what will change. The
   price, title and description are not touched; the size, weight, stock card
   and shelf place are filled in only where the listing has none. */
import { useEffect, useState } from "react";
import { C } from "./lmTheme.js";
import { linkOf } from "./listingChannels.js";

// Is the listing on sale on eartheditions.co now? When it isn't, the merge offers to put it there.
// Expired on Etsy (the Atyahara shop, the one the Renew tab renews): the merge can renew it, for Etsy's $0.20.
export const etsyExpired = form => { const k = linkOf(form, "etsy"); return k.linked && k.status === "expired"; };
export const onStoreNow = form => { const k = linkOf(form, "store"); return k.linked && k.status === "active"; };

const serif = "'Cormorant Garamond',Georgia,serif";
export const ETSY_MAX = 10;   // Etsy holds ten photos and one video

// A listing photo is a link, or (pulled from Etsy) a record of links.
export const srcOf = i => (typeof i === "string" ? i : i?.url_570xN || i?.url_fullxfull || i?.url_170x135 || i?.url || "");

/* A listing often says its size and weight only in words ("417gms Honey
   Calcite…", "Size: 120 x 80 x 60 mm" in the description) with the two boxes
   left empty (Sir, 17 Dec 2026). Those are read before the piece's own are
   offered: the title first, then the description. */
const NUM = "(\\d+(?:\\.\\d+)?)";
export function saidInText(form) {
  const texts = [form.title, String(form.description || "").replace(/<[^>]+>/g, " ")].map(t => String(t || ""));
  const first = re => { for (const t of texts) { const m = t.match(re); if (m) return m; } return null; };
  const w = first(new RegExp(`${NUM}\\s*(kgs?|kilos?|gms?|grams?|g)\\b`, "i"));
  const d3 = first(new RegExp(`${NUM}\\s*(?:mm|cm|in|inch|inches|")?\\s*[x×*]\\s*${NUM}\\s*(?:mm|cm|in|inch|inches|")?(?:\\s*[x×*]\\s*${NUM})?\\s*(mm|cm|inch|inches|in\\b|")`, "i"));
  const d1 = d3 ? null : first(new RegExp(`${NUM}\\s*(mm|cm|inch|inches)\\b`, "i"));
  const unit = u => (/^(in|inch|inches|")$/i.test(u) ? "inch" : u.toLowerCase());
  return {
    weight: w ? `${w[1]} ${/^k/i.test(w[2]) ? "kg" : "g"}` : "",
    size: d3 ? `${[d3[1], d3[2], d3[3]].filter(Boolean).join(" x ")} ${unit(d3[4])}` : d1 ? `${d1[1]} ${unit(d1[2])}` : "",
  };
}

/* A photo of this shoot that the listing already holds isn't offered again
   (Sir, 18 Dec 2026: the same five shown twice). The listing may hold the
   captioned copy and the shoot the plain one, or a newer captioned copy: they
   are matched through the plain photo each was made from (original_images). */
const onListing = form => {
  const have = new Set();
  for (const i of form.images || []) { const u = srcOf(i); if (!u) continue; have.add(u); const o = (form.original_images || {})[u]; if (o) have.add(o); }
  return have;
};
const isFresh = (p, have) => !!p.url && !have.has(p.url) && !(p.original && have.has(p.original));

/* What is ticked when the page opens: everything on the listing, then the new
   photos as far as Etsy's ten go. Its own video stays unless it has none. */
export function mergeStart(form, merge) {
  const old = (form.images || []).filter(i => srcOf(i));
  const have = onListing(form);
  const fresh = (merge.photos || []).filter(p => isFresh(p, have));
  const room = Math.max(0, ETSY_MAX - old.length);
  const said = saidInText(form);
  return {
    keep: [...old.map(srcOf), ...fresh.slice(0, room).map(p => p.url)],
    video: form.video || (merge.videos || [])[0] || "",
    size: form.size ? "" : (said.size || merge.size || ""),
    weight: form.weight ? "" : (said.weight || merge.weight || ""),
    store: !onStoreNow(form),
  };
}

// The fields the listing takes from the merge: its photos and video, and what it was missing.
export function mergePatch(form, merge, mg) {
  const old = (form.images || []).filter(i => srcOf(i));
  const raw = new Map(old.map(i => [srcOf(i), i]));
  const madeFrom = new Map((merge.photos || []).filter(p => p.original && p.original !== p.url).map(p => [p.url, p.original]));
  const images = mg.keep.map(u => raw.get(u) || u);
  const originals = { ...(form.original_images || {}) };
  for (const u of mg.keep) if (madeFrom.has(u)) originals[u] = madeFrom.get(u);
  const sizeNew = !form.size && String(mg.size || "").trim();
  return {
    images, original_images: originals,
    ...(mg.video !== (form.video || "") ? { video: mg.video, videoEdit: null } : {}),
    ...(sizeNew ? { size: sizeNew } : {}),
    ...(sizeNew && sizeNew === merge.size && !form.width && merge.width ? { width: merge.width, height: merge.height || "", depth: merge.depth || "", dim_unit: merge.dim_unit || "mm" } : {}),
    ...(!form.weight && String(mg.weight || "").trim() ? { weight: String(mg.weight).trim() } : {}),
    ...(!form.linked_stock_id && merge.linked_stock_id ? { linked_stock_id: merge.linked_stock_id } : {}),
    ...(!form.officeLocation && merge.officeLocation ? { officeLocation: merge.officeLocation } : {}),
  };
}

const chip = on => ({ padding: "6px 11px", borderRadius: 20, border: `1px solid ${on ? C.ink : C.border}`, background: on ? C.ink : C.surface, color: on ? "#FAF0DC" : C.ink, fontSize: 12, fontWeight: 700, cursor: "pointer", fontFamily: "inherit" });

/* A click on the picture opens it full screen (Sir, 17 Dec 2026); the round
   badge in its corner is the tick that keeps it or leaves it out. */
function Tile({ src, n, video, onTap, onCover, onZoom, label }) {
  const on = n > 0;
  return (
    <div style={{ position: "relative" }}>
      <button type="button" onClick={onZoom || onTap} title="Open it full screen"
        style={{ display: "block", width: "100%", aspectRatio: "1", padding: 0, borderRadius: 10, overflow: "hidden", cursor: "zoom-in", background: C.card,
          border: `2.5px solid ${on ? C.green : C.border}`, opacity: on ? 1 : .42 }}>
        {video
          ? <video src={src} muted playsInline preload="metadata" style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />
          : <img src={src} alt="" loading="lazy" style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />}
      </button>
      <button type="button" onClick={onTap} title={on ? "Tap to leave it out" : "Tap to keep it"}
        style={{ position: "absolute", top: 5, left: 5, minWidth: 28, height: 28, padding: "0 8px", borderRadius: 14, display: "grid", placeItems: "center", fontSize: 12, fontWeight: 800, cursor: "pointer", fontFamily: "inherit",
          border: "2px solid #fff", background: on ? C.green : "rgba(0,0,0,.6)", color: "#fff" }}>{on ? (label || n) : "+"}</button>
      {video && <span style={{ position: "absolute", bottom: 6, left: 6, fontSize: 11, fontWeight: 800, color: "#fff", background: "rgba(0,0,0,.6)", borderRadius: 6, padding: "1px 6px", pointerEvents: "none" }}>▶ video</span>}
      {on && !video && n > 1 && onCover && <button type="button" onClick={onCover} title="Make this the cover photo"
        style={{ position: "absolute", top: 4, right: 4, width: 26, height: 26, borderRadius: 13, border: "none", background: "rgba(255,255,255,.92)", color: C.gold, fontSize: 14, cursor: "pointer", lineHeight: 1 }}>★</button>}
    </div>
  );
}

// One photo or video, as large as the screen allows, with the same choices and arrows to the next.
function Viewer({ items, at, setAt, placeOf, onTap, onCover }) {
  const it = items[at];
  useEffect(() => {
    const key = e => { if (e.key === "Escape") setAt(-1); else if (e.key === "ArrowRight") setAt(i => Math.min(items.length - 1, i + 1)); else if (e.key === "ArrowLeft") setAt(i => Math.max(0, i - 1)); };
    window.addEventListener("keydown", key); return () => window.removeEventListener("keydown", key);
  }, [items.length]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!it) return null;
  const n = placeOf(it), on = n > 0;
  const pill = (bg, col) => ({ padding: "10px 16px", borderRadius: 22, border: "none", background: bg, color: col, fontSize: 14, fontWeight: 800, cursor: "pointer", fontFamily: "inherit" });
  const arrow = side => ({ position: "fixed", top: "50%", [side]: 12, transform: "translateY(-50%)", width: 46, height: 46, borderRadius: 23, border: "none", background: "rgba(255,255,255,.18)", color: "#fff", fontSize: 22, cursor: "pointer" });
  return (
    <div onMouseDown={e => e.target === e.currentTarget && setAt(-1)} style={{ position: "fixed", inset: 0, zIndex: 5000, background: "rgba(12,9,4,.94)", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 12, padding: "14px 64px" }}>
      {it.video ? <video key={it.u} src={it.u} controls autoPlay muted playsInline style={{ maxWidth: "100%", maxHeight: "calc(100vh - 110px)", borderRadius: 8 }} />
        : <img src={it.u} alt="" style={{ maxWidth: "100%", maxHeight: "calc(100vh - 110px)", borderRadius: 8, objectFit: "contain" }} />}
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", justifyContent: "center" }}>
        <span style={{ color: "#FAF0DC", fontSize: 13 }}>{it.from} · {at + 1} of {items.length}</span>
        <button type="button" onClick={() => onTap(it)} style={pill(on ? C.green : "#FAF0DC", on ? "#fff" : "#1a1408")}>{on ? (it.video ? "✓ Kept · tap to take off" : `✓ Kept${n === 1 ? " · cover" : ` · place ${n}`} · tap to leave out`) : "+ Keep it"}</button>
        {on && !it.video && n > 1 && <button type="button" onClick={() => onCover(it)} style={pill("#FAF0DC", "#1a1408")}>★ Make cover</button>}
      </div>
      {at > 0 && <button type="button" onClick={() => setAt(at - 1)} style={arrow("left")}>‹</button>}
      {at < items.length - 1 && <button type="button" onClick={() => setAt(at + 1)} style={arrow("right")}>›</button>}
      <button type="button" onClick={() => setAt(-1)} style={{ position: "fixed", top: 12, right: 14, width: 42, height: 42, borderRadius: 21, border: "none", background: "rgba(255,255,255,.18)", color: "#fff", fontSize: 22, cursor: "pointer" }}>×</button>
    </div>
  );
}

const grid = { display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(96px, 1fr))", gap: 8 };
const head = { fontSize: 12, fontWeight: 800, color: C.ink, display: "flex", alignItems: "baseline", gap: 6 };

/* Page 1: every photo and video, old and new, in one grid. A tap keeps one or
   leaves it out; the number is its place on the listing and ★ makes it the cover. */
export function MergePhotos({ form, merge, mg, setMg }) {
  const old = (form.images || []).map(srcOf).filter(Boolean);
  const have = onListing(form);
  const fresh = (merge.photos || []).filter(p => isFresh(p, have)).map(p => p.url);
  const place = u => mg.keep.indexOf(u) + 1;
  const tap = u => setMg(x => ({ ...x, keep: x.keep.includes(u) ? x.keep.filter(k => k !== u) : [...x.keep, u] }));
  const cover = u => setMg(x => ({ ...x, keep: [u, ...x.keep.filter(k => k !== u)] }));
  const set = keep => setMg(x => ({ ...x, keep }));
  const vids = [...new Set([form.video, ...(merge.videos || [])].filter(Boolean))];
  const gone = old.filter(u => !mg.keep.includes(u)).length, added = fresh.filter(u => mg.keep.includes(u)).length;
  const tapVideo = u => setMg(x => ({ ...x, video: x.video === u ? "" : u }));
  // Everything in the grid, in the order it is drawn, for the full-screen view.
  const items = [...old.map(u => ({ u, from: "On the listing now" })), ...fresh.map(u => ({ u, from: "From this shoot" })), ...vids.map(u => ({ u, video: true, from: u === form.video ? "Its own video" : "New video" }))];
  const [zoom, setZoom] = useState(-1);
  const open = u => setZoom(items.findIndex(i => i.u === u));
  return <>
    {zoom >= 0 && <Viewer items={items} at={zoom} setAt={setZoom} placeOf={i => (i.video ? (mg.video === i.u ? 1 : 0) : place(i.u))} onTap={i => (i.video ? tapVideo(i.u) : tap(i.u))} onCover={i => cover(i.u)} />}
    <div style={{ fontFamily: serif, fontSize: 28, color: C.ink }}>Which photos stay?</div>
    <div style={{ fontSize: 13, color: C.inkMid, marginTop: -6, lineHeight: 1.45 }}>
      Piece {merge.n} goes onto <b style={{ color: C.ink }}>{form.title || "this listing"}</b>, not a new listing. Tap a photo to see it full screen. The round badge keeps it or leaves it out, the number is its place, and ★ makes it the cover.
    </div>
    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
      <button type="button" onClick={() => set([...fresh, ...old].slice(0, ETSY_MAX))} style={chip(false)}>New first, then the old</button>
      <button type="button" onClick={() => set(fresh)} style={chip(false)}>Only the new</button>
      <button type="button" onClick={() => set(old)} style={chip(false)}>Only what it has</button>
    </div>
    <div style={head}>On the listing now <span style={{ fontWeight: 500, color: C.inkMid }}>· {old.length}{gone ? ` · ${gone} coming off` : ""}</span></div>
    {old.length ? <div style={grid}>{old.map(u => <Tile key={u} src={u} n={place(u)} label={place(u) === 1 ? "Cover" : ""} onTap={() => tap(u)} onCover={() => cover(u)} onZoom={() => open(u)} />)}</div>
      : <div style={{ fontSize: 12.5, color: C.inkFaint }}>It has no photos yet.</div>}
    <div style={head}>From this shoot <span style={{ fontWeight: 500, color: C.inkMid }}>· {fresh.length}{added ? ` · ${added} going on` : ""}</span></div>
    {fresh.length ? <div style={grid}>{fresh.map(u => <Tile key={u} src={u} n={place(u)} label={place(u) === 1 ? "Cover" : ""} onTap={() => tap(u)} onCover={() => cover(u)} onZoom={() => open(u)} />)}</div>
      : <div style={{ fontSize: 12.5, color: C.inkFaint }}>This shoot's photos are already on this listing: nothing new to add. Press Next.</div>}
    {mg.keep.length > ETSY_MAX && <div style={{ fontSize: 12.5, color: C.amber, fontWeight: 700 }}>{mg.keep.length} photos chosen: Etsy shows only the first {ETSY_MAX}.</div>}
    {mg.keep.length === 0 && <div style={{ fontSize: 12.5, color: C.red, fontWeight: 700 }}>Keep at least one photo.</div>}
    {vids.length > 0 && <>
      <div style={head}>Video <span style={{ fontWeight: 500, color: C.inkMid }}>· a listing holds one</span></div>
      <div style={grid}>
        {vids.map(u => <Tile key={u} video src={u} n={mg.video === u ? 1 : 0} label={u === form.video ? "Its own" : "New"} onTap={() => tapVideo(u)} onZoom={() => open(u)} />)}
      </div>
      {!mg.video && <div style={{ fontSize: 12, color: C.inkFaint }}>No video ticked: the listing will have none.</div>}
    </>}
  </>;
}

const line = { display: "flex", justifyContent: "space-between", gap: 12, alignItems: "center", fontSize: 13, padding: "8px 0", borderTop: `1px solid ${C.border}` };
const field = { border: `1px solid ${C.border}`, borderRadius: 8, padding: "7px 10px", fontSize: 13, background: C.surface, color: C.ink, width: 170, textAlign: "right", fontFamily: "inherit" };

/* Page 2: what changes and what doesn't, before anything is saved. */
export function MergeConfirm({ form, merge, mg, setMg, places = [] }) {
  const old = (form.images || []).map(srcOf).filter(Boolean);
  const gone = old.filter(u => !mg.keep.includes(u)).length, added = mg.keep.filter(u => !old.includes(u)).length;
  const videoSaid = mg.video === (form.video || "") ? (mg.video ? "its own, as before" : "none") : mg.video ? "the new one" : "taken off";
  const said = saidInText(form);
  const fill = (key, label, has, hint) => (
    <div style={line}>
      <span style={{ color: C.inkMid }}>{label}{!has && mg[key] && mg[key] === said[key] ? <span style={{ color: C.green, fontSize: 11.5 }}> · read from its title or description</span> : !has && mg[key] && mg[key] === merge[key] ? <span style={{ color: C.inkFaint, fontSize: 11.5 }}> · from this piece</span> : ""}</span>
      {has ? <span style={{ color: C.ink, fontWeight: 600 }}>{has} <span style={{ color: C.inkFaint, fontWeight: 500 }}>· stays</span></span>
        : <input value={mg[key] || ""} onChange={e => setMg(x => ({ ...x, [key]: e.target.value }))} placeholder={hint} style={{ ...field, borderColor: mg[key] ? C.green : C.border }} />}
    </div>
  );
  return <>
    <div style={{ fontFamily: serif, fontSize: 28, color: C.ink }}>Update the listing</div>
    <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12, padding: "12px 14px" }}>
      <div style={{ display: "flex", gap: 12, alignItems: "center", paddingBottom: 10 }}>
        {mg.keep[0] && <img src={mg.keep[0]} alt="" style={{ width: 60, height: 60, borderRadius: 9, objectFit: "cover", flex: "none" }} />}
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: 14.5, fontWeight: 700, color: C.ink }}>{form.title || "Untitled"}</div>
          <div style={{ fontSize: 12, color: C.green, fontWeight: 700, marginTop: 3 }}>Price, title and description stay exactly as they are.</div>
        </div>
      </div>
      <div style={line}><span style={{ color: C.inkMid }}>Photos</span>
        <span style={{ color: C.ink, fontWeight: 600 }}>{mg.keep.length}{added || gone ? <span style={{ color: C.inkFaint, fontWeight: 500 }}> · {[added && `${added} new`, gone && `${gone} taken off`].filter(Boolean).join(", ")}</span> : <span style={{ color: C.inkFaint, fontWeight: 500 }}> · no change</span>}</span></div>
      <div style={line}><span style={{ color: C.inkMid }}>Video</span><span style={{ color: C.ink, fontWeight: 600 }}>{videoSaid}</span></div>
      {fill("size", "Size", form.size, "e.g. 120 x 80 x 60 mm")}
      {fill("weight", "Weight", form.weight, "e.g. 500 g")}
      {(!form.linked_stock_id && merge.linked_stock_id || !form.officeLocation && merge.officeLocation) &&
        <div style={line}><span style={{ color: C.inkMid }}>Stock card and place</span><span style={{ color: C.ink, fontWeight: 600 }}>{merge.stock_label || "this piece's card"}{merge.officeLocation ? ` · 📍 ${merge.officeLocation}` : ""} <span style={{ color: C.inkFaint, fontWeight: 500 }}>· added</span></span></div>}
    </div>
    {!onStoreNow(form) && (
      <label style={{ display: "flex", gap: 10, alignItems: "flex-start", background: C.surface, border: `1.5px solid ${mg.store ? C.green : C.border}`, borderRadius: 10, padding: "10px 12px", cursor: "pointer" }}>
        <input type="checkbox" checked={!!mg.store} onChange={e => setMg(x => ({ ...x, store: e.target.checked }))} style={{ width: 16, height: 16, margin: "2px 0 0", accentColor: C.green }} />
        <span style={{ flex: 1 }}>
          <span style={{ display: "block", fontSize: 13.5, fontWeight: 800, color: C.ink }}>Also put it on sale on Earth Editions</span>
          <span style={{ display: "block", fontSize: 11.5, color: C.inkMid, marginTop: 2 }}>This listing isn't on eartheditions.co{merge.dupOn?.includes("Earth Editions") ? ", and the copy that is there is the one being taken down" : ""}. Ticked, it goes on sale there now at its own price. No fee.</span>
        </span>
      </label>
    )}
    {etsyExpired(form) && (
      <label style={{ display: "flex", gap: 10, alignItems: "flex-start", background: C.surface, border: `1.5px solid ${mg.renew ? C.amber : C.border}`, borderRadius: 10, padding: "10px 12px", cursor: "pointer" }}>
        <input type="checkbox" checked={!!mg.renew} onChange={e => setMg(x => ({ ...x, renew: e.target.checked }))} style={{ width: 16, height: 16, margin: "2px 0 0", accentColor: C.amber }} />
        <span style={{ flex: 1 }}>
          <span style={{ display: "block", fontSize: 13.5, fontWeight: 800, color: C.ink }}>Renew it on Etsy · $0.20</span>
          <span style={{ display: "block", fontSize: 11.5, color: C.inkMid, marginTop: 2 }}>It has expired on Etsy, so it isn't on sale there. Ticked, it goes back on sale for four months once the new photos are on it, and Etsy charges its $0.20 listing fee. Left unticked, it stays expired and nothing is charged.</span>
        </span>
      </label>
    )}
    <div style={{ fontSize: 12.5, color: C.inkMid, lineHeight: 1.5 }}>
      {places.length ? <>It is updated where it already is: <b style={{ color: C.ink }}>{places.join(", ")}</b>. Nothing is listed anew{mg.renew && etsyExpired(form) ? ", and it is renewed on Etsy as ticked above" : " and nothing is renewed"}.</> : "It is an ERP draft, so only the draft changes."}
      {" "}Piece {merge.n} is then set aside as part of this listing{merge.dupOn?.length ? <>, and <b style={{ color: C.red }}>the separate listing made for it is taken down from {merge.dupOn.join(", ")} and deleted</b></> : merge.draft ? ", and the separate draft made for it is taken away" : ""}.
    </div>
  </>;
}
