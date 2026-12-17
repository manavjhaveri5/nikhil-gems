/* "Reshoot of…" on a piece in the Photos module (src/PhotoShoots.jsx).

   A shoot holds three kinds of piece: one that is new (Approve makes its
   listing draft), one Manav asked to have shot again before he renews it, and
   one that is listed already and simply has better photos now. For the last
   two this panel asks one thing, which listing, and puts the piece's photos
   and video on it (src/reshoot.js): onto Etsy, onto the ERP's own copy, and
   ticked on its Renew card when it has one.

   The listings waiting for photos are shown first, so the usual case is one
   tap. Any other is found by its title, SKU, or its Etsy link pasted in. */
import React, { useEffect, useMemo, useRef, useState } from "react";
import { C, FI } from "./ui.jsx";
import { mob } from "./utils.js";
import { channel } from "./listingChannels.js";
import { reshootTargets, searchTargets, etsyIdIn, etsyNow, sendReshoot, ETSY_PHOTOS } from "./reshoot.js";

const byName = n => !n || n === "Admin" ? "Manav" : n;
const STATE = { active: "On sale on Etsy", expired: "Expired on Etsy", draft: "A draft on Etsy", inactive: "Switched off on Etsy", sold_out: "Sold out on Etsy" };
const stateWord = t => !t.etsyId ? "Not on Etsy" : STATE[t.state] || "On Etsy";
// Where else the ERP's copy says it sells: those keep their own photos until it is updated there.
const elsewhere = l => Object.entries(l?.platforms || {})
  .filter(([k, p]) => k !== "etsy" && p && (p.listing_id || p.product_id || p.item_id || p.id))
  .map(([k]) => channel(k)?.label || k);
const list = names => names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0] || "";

export default function ReshootPanel({ g, d = {}, who = "", photos = [], onDone, onClose, initial = null }) {
  const [targets, setTargets] = useState(null);
  const [q, setQ] = useState("");
  const [picked, setPicked] = useState(null);
  const [now, setNow] = useState(null);         // the listing as Etsy has it: null while it is read
  const [replace, setReplace] = useState(true);
  const [busy, setBusy] = useState("");
  const [look, setLook] = useState(false);
  const [err, setErr] = useState("");
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    reshootTargets().then(t => { if (live.current) setTargets(t); }).catch(e => { if (live.current) { setTargets([]); setErr(e.message || "Couldn't read the listings"); } });
    return () => { live.current = false; };
  }, []);

  // The piece's video: the joined clip, the one chosen, or its only one.
  const videos = g.files.filter(f => f.kind === "video");
  const chosen = d.video_url ? { url: d.video_url, name: "video.mp4", edit: d.video_edit || null }
    : (g.files.find(f => f.id === d.video_id) || (videos.length === 1 ? videos[0] : null));
  const video = chosen ? { url: chosen.url, name: chosen.name || "video.mp4", edit: chosen.edit || null } : null;
  const twoVideos = videos.length > 1 && !video;
  const use = photos.slice(0, ETSY_PHOTOS);

  const waiting = useMemo(() => (targets || []).filter(t => t.owed).slice(0, 12), [targets]);
  const hits = useMemo(() => searchTargets(targets, q), [targets, q]);
  const pasted = etsyIdIn(q);

  const pick = async (t, known = true) => {
    setErr(""); setPicked(t); setNow(null);
    if (!t.etsyId) { setNow({ none: true }); return; }
    try {
      const n = await etsyNow(t.etsyId, { known });
      if (!live.current) return;
      setNow(n);
      setPicked(p => p && p.key === t.key ? { ...p, state: n.state || p.state, title: p.title || n.title, img: p.img || n.img } : p);
    } catch (e) { if (live.current) setNow({ error: e.message || "Couldn't read it from Etsy" }); }
  };
  // Opened on a listing already chosen (the "already listed?" step): straight to it.
  useEffect(() => { if (initial) pick(initial, !initial.lookup); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // A number or link that matches nothing we hold: ask Etsy for it.
  const lookUp = async () => {
    setErr(""); setLook(true);
    try {
      const n = await etsyNow(pasted, { known: false });
      if (!live.current) return;
      const t = { key: `e:${pasted}`, listing: null, etsyId: pasted, title: n.title || `Etsy listing ${pasted}`, img: n.img, sku: "", ref: "", state: n.state, plan: null, owed: false };
      setPicked(t); setNow(n);
    } catch (e) { if (live.current) setErr(e.message || "Couldn't find it on Etsy"); }
    if (live.current) setLook(false);
  };

  const send = async () => {
    setErr(""); setBusy("Starting…");
    try {
      const r = await sendReshoot({ target: picked, photos: use.map(f => ({ url: f.url, name: f.name || "photo.jpg" })), video, replace, who, step: m => { if (live.current) setBusy(m); } });
      onDone?.({ ...r, target: picked });
    } catch (e) { if (live.current) { setErr(e.message || "It didn't go through"); setBusy(""); } }
  };

  const what = [use.length && `${use.length} photo${use.length === 1 ? "" : "s"}`, video && "the video"].filter(Boolean).join(" and ");
  const others = elsewhere(picked?.listing);
  const faint = { fontSize: 12, color: C.inkFaint };
  const row = t => (
    <div key={t.key} onClick={() => pick(t)} style={{ display: "flex", gap: 9, alignItems: "center", padding: "7px 8px", cursor: "pointer", borderTop: `1px solid ${C.border}` }}>
      <div style={{ width: 40, height: 40, borderRadius: 6, background: C.card, flexShrink: 0, overflow: "hidden" }}>
        {t.img && <img src={t.img} alt="" loading="lazy" style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />}
      </div>
      <div style={{ minWidth: 0, flex: 1 }}>
        <div style={{ fontSize: 12.5, fontWeight: 700, color: C.ink, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{t.title}</div>
        <div style={{ fontSize: 11.5, color: C.inkMid, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
          {[stateWord(t), t.sku, t.owed && String(t.plan?.note || "").trim() && `${byName(t.plan.by)}: ${String(t.plan.note).trim()}`].filter(Boolean).join(" · ")}
        </div>
      </div>
    </div>
  );

  return (
    <div style={{ background: C.blueBg, border: `1px solid ${C.blue}`, borderRadius: 10, padding: 10, minWidth: 0, maxWidth: "100%", boxSizing: "border-box" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
        <div style={{ flex: 1, fontSize: 13, fontWeight: 800, color: C.ink }}>{picked ? "New photos for this listing" : "Which listing are these photos for?"}</div>
        <button type="button" disabled={!!busy} onClick={onClose} title="Close" style={{ background: "transparent", border: "none", cursor: "pointer", fontSize: 15, color: C.inkMid, padding: "0 4px", fontFamily: "inherit" }}>×</button>
      </div>

      {!picked && <>
        <input value={q} autoFocus={!mob} onChange={e => { setQ(e.target.value); setErr(""); }} placeholder="Title, SKU, or paste its Etsy link" style={FI} />
        <div style={{ background: C.surface, borderRadius: 8, marginTop: 8, maxHeight: 290, overflow: "auto" }}>
          {!targets && <div style={{ ...faint, padding: 9 }}>Reading the listings…</div>}
          {targets && !q.trim() && (waiting.length
            ? <>
                <div style={{ fontSize: 10.5, fontWeight: 700, color: C.inkFaint, textTransform: "uppercase", letterSpacing: .6, padding: "8px 8px 5px" }}>Waiting for new photos · {waiting.length}</div>
                {waiting.map(row)}
              </>
            : <div style={{ ...faint, padding: 9, lineHeight: 1.5 }}>No listing is waiting for new photos. Type the title or SKU of the one these belong to.</div>)}
          {targets && q.trim() && hits.map(row)}
          {targets && q.trim() && !hits.length && (pasted
            ? <div style={{ padding: 9 }}>
                <button type="button" disabled={look} onClick={lookUp} style={{ background: C.ink, color: "#fff", border: "none", borderRadius: 8, padding: "7px 12px", fontSize: 12.5, fontWeight: 700, cursor: "pointer", fontFamily: "inherit", opacity: look ? .6 : 1 }}>
                  {look ? "Asking Etsy…" : `Look up ${pasted} on Etsy`}</button>
              </div>
            : <div style={{ ...faint, padding: 9, lineHeight: 1.5 }}>Nothing matches. Paste the listing's Etsy link to find it there. If the piece isn't listed at all, close this and use Approve.</div>)}
        </div>
      </>}

      {picked && <>
        <div style={{ display: "flex", gap: 10, alignItems: "center", background: C.surface, borderRadius: 8, padding: 8 }}>
          <div style={{ width: 52, height: 52, borderRadius: 7, background: C.card, flexShrink: 0, overflow: "hidden" }}>
            {picked.img && <img src={picked.img} alt="" style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />}
          </div>
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ fontSize: 13, fontWeight: 700, color: C.ink, lineHeight: 1.3 }}>{picked.title}</div>
            <div style={{ fontSize: 11.5, color: C.inkMid, marginTop: 2 }}>
              {[stateWord(picked), now?.photos != null && `${now.photos} photo${now.photos === 1 ? "" : "s"}${now.video ? " + video" : ""} on it now`, picked.sku].filter(Boolean).join(" · ")}
            </div>
          </div>
        </div>

        {picked.owed && <div style={{ fontSize: 12, color: C.ink, marginTop: 7, lineHeight: 1.45 }}>
          {byName(picked.plan?.by)} asked for new photos on this one{String(picked.plan?.note || "").trim() ? `: “${String(picked.plan.note).trim()}”` : "."}</div>}
        {!now && <div style={{ ...faint, marginTop: 7 }}>Checking it on Etsy…</div>}
        {now?.error && <div style={{ fontSize: 12, color: C.red, marginTop: 7, lineHeight: 1.45 }}>⚠ {now.error}</div>}

        {now && !now.error && <>
          <div style={{ fontSize: 12.5, color: C.ink, marginTop: 8, lineHeight: 1.5 }}>
            {!what ? "This piece has no photos or video to send."
              : twoVideos ? "This piece has two videos: choose one, or join them, before sending."
              : <>
                  <b>{what.charAt(0).toUpperCase() + what.slice(1)}</b> from piece {g.n} {use.length + (video ? 1 : 0) === 1 ? "goes" : "go"} on it{use.length > 1 ? ", cover first" : ""}.
                  {photos.length > ETSY_PHOTOS && ` The piece has ${photos.length} photos; a listing on Etsy holds ${ETSY_PHOTOS}, so the first ${ETSY_PHOTOS} go.`}
                </>}
          </div>
          {use.length > 0 && !twoVideos && <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, color: C.ink, marginTop: 6, cursor: "pointer" }}>
            <input type="checkbox" checked={replace} disabled={!!busy} onChange={e => setReplace(e.target.checked)} /> Take the old photos off</label>}
          {picked.etsyId && now.state === "active" && <div style={{ fontSize: 12, color: C.amber, background: C.amberBg, borderRadius: 7, padding: "6px 8px", marginTop: 7, lineHeight: 1.45 }}>
            It is on sale on Etsy now, so buyers see the new photos as soon as they are up.</div>}
          {picked.etsyId && now.state === "expired" && <div style={{ ...faint, marginTop: 6, lineHeight: 1.45 }}>It stays expired. Nothing shows to buyers until Manav renews it.</div>}
          {!picked.etsyId && <div style={{ ...faint, marginTop: 6, lineHeight: 1.45 }}>It isn't on our Etsy shop, so only the ERP's copy of the listing changes.</div>}
          {others.length > 0 && <div style={{ ...faint, marginTop: 6, lineHeight: 1.45 }}>
            It is also on {list(others)}: {others.length === 1 ? "that keeps its" : "those keep their"} photos until it is updated there from Listing Manager.</div>}
        </>}

        {err && <div style={{ fontSize: 12, color: C.red, marginTop: 7, lineHeight: 1.45 }}>⚠ {err}</div>}
        <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
          <button type="button" disabled={!!busy || !now || !!now.error || !what || twoVideos} onClick={send}
            style={{ flex: 1, background: C.blue, color: "#fff", border: "none", borderRadius: 8, padding: mob ? "12px" : "9px 12px", fontSize: 13, fontWeight: 700, cursor: busy ? "wait" : "pointer", fontFamily: "inherit",
              opacity: busy || !now || now.error || !what || twoVideos ? .55 : 1 }}>{busy || "Put on the listing"}</button>
          <button type="button" disabled={!!busy} onClick={() => { setPicked(null); setNow(null); setErr(""); }}
            style={{ background: "transparent", color: C.inkMid, border: `1px solid ${C.border}`, borderRadius: 8, padding: mob ? "12px 11px" : "6px 11px", fontSize: 12, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>Another listing</button>
        </div>
      </>}
      {!picked && err && <div style={{ fontSize: 12, color: C.red, marginTop: 7, lineHeight: 1.45 }}>⚠ {err}</div>}
    </div>
  );
}

// What to say once it is done, for the screen that asked.
export function reshootSaid(r, n) {
  const what = [r.photos && `${r.photos} photo${r.photos === 1 ? "" : "s"}`, r.video && "the video"].filter(Boolean).join(" and ") || "nothing";
  const where = r.etsy ? " on Etsy" : " in Listing Manager";
  const card = r.card === "sent-back" ? " It went back to Manav to check."
    : r.card === "ticked" ? (r.left?.length ? ` Its Renew card still needs ${list(r.left)}.` : " Its Renew card is ready to send to Manav.") : "";
  const warn = r.warn ? ` ⚠ But the ERP's note of it didn't save: ${r.warn}` : "";
  return `Piece ${n}: ${what} ${r.photos + (r.video ? 1 : 0) === 1 ? "is" : "are"} on “${String(r.target?.title || "").slice(0, 40)}”${where}.${card}${warn}`;
}
