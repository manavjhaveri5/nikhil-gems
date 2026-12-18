/* Pieces that share one Etsy listing (Sir, 18 Dec 2026).

   Publish used to find "its" Etsy listing by SKU, and a whole lot listed from
   one stock card shares that card's SKU: each piece landed on the listing of
   the piece published before it and overwrote it (api/listing-manager.js,
   publish_etsy, fixed the same day). The ERP was left with several pieces all
   pointing at one Etsy listing and all marked as on sale, when only the last
   one published is really there.

   This panel shows each such group to the admin, asks Etsy which piece the
   listing shows now (that one keeps it), and on one press gives every other
   piece its own Etsy listing: its wrong link is cleared, then it is published
   as new. Each new listing costs the shop Etsy's $0.20, so nothing is sent
   until the button is pressed. */
import { useEffect, useMemo, useRef, useState } from "react";
import { C } from "./lmTheme.js";
import { DEMO_MODE } from "./utils.js";

const SHOPS = [["etsy", "Etsy · Atyahara", ""], ["etsy_ee", "Etsy · Earth Editions", "&shop=earth"]];
const flat = t => String(t || "").toLowerCase().replace(/&[a-z#0-9]+;/g, " ").replace(/[^a-z0-9]+/g, "").slice(0, 60);
/* Two listings made from the same photos are one stone listed twice (quartz #2
   and #7, 18 Dec 2026): the later one is left out, so it isn't put on Etsy as
   well. Matched on the plain photo the first picture was made from. */
const firstPhoto = l => { const i = (l.images || [])[0], u = typeof i === "string" ? i : i?.url || i?.url_570xN || ""; return (l.original_images || {})[u] || u; };
const twinsOf = list => {
  const seen = new Map(), out = {};
  for (const l of [...list].sort((a, b) => String(a.created_at || "").localeCompare(String(b.created_at || "")))) {
    const k = firstPhoto(l); if (!k) continue;
    if (seen.has(k)) out[l.id] = seen.get(k); else seen.set(k, l);
  }
  return out;   // listing id → the earlier listing with the same photos
};
const imgOf = l => { const i = (l.images || [])[0]; return typeof i === "string" ? i : i?.url_170x135 || i?.url_570xN || i?.url || ""; };

export function sharedEtsyGroups(listings) {
  const out = [];
  for (const [pk, label, q] of SHOPS) {
    const by = new Map();
    for (const l of listings || []) {
      const id = String(l?.platforms?.[pk]?.listing_id || "");
      if (!id || l.deleted) continue;
      (by.get(id) || by.set(id, []).get(id)).push(l);
    }
    for (const [id, list] of by) if (list.length > 1) out.push({ key: `${pk}:${id}`, pk, label, q, id, list });
  }
  return out.sort((a, b) => b.list.length - a.list.length);
}

export default function SharedEtsyFix({ listings, saveListing, publish, showToast }) {
  const groups = useMemo(() => sharedEtsyGroups(listings), [listings]);
  const [onEtsy, setOnEtsy] = useState({});   // group key → { title, state } | { error }
  const [keep, setKeep] = useState({});       // group key → listing id that keeps the Etsy listing
  const [run, setRun] = useState({});         // listing id → "busy" | "✓ …" | "⚠ …"
  const [busy, setBusy] = useState("");
  const [open, setOpen] = useState({});
  const [skip, setSkip] = useState({});       // listing id → true: left as it is, not published
  const twins = useMemo(() => Object.assign({}, ...groups.map(g => twinsOf(g.list))), [groups]);
  const skipped = l => skip[l.id] ?? !!twins[l.id];
  const asked = useRef(new Set());

  useEffect(() => {
    for (const g of groups) {
      if (asked.current.has(g.key)) continue;
      asked.current.add(g.key);
      fetch(`/api/etsy?action=renewal_listing&listing_id=${g.id}${g.q}&_=${Date.now()}`, { cache: "no-store" })
        .then(r => r.json()).then(d => {
          const l = d?.listing;
          if (!l) { setOnEtsy(x => ({ ...x, [g.key]: { error: d?.error || "Etsy didn't answer" } })); return; }
          setOnEtsy(x => ({ ...x, [g.key]: { title: l.title || "", state: l.state || "" } }));
          const t = flat(l.title);
          const hit = g.list.find(p => [p.etsy_title, p.title, p._ai?.etsy_title].some(v => v && flat(v) === t));
          if (hit) setKeep(k => k[g.key] ? k : { ...k, [g.key]: hit.id });
        }).catch(e => setOnEtsy(x => ({ ...x, [g.key]: { error: e.message || "Etsy didn't answer" } })));
    }
  }, [groups]);

  if (!groups.length) return null;

  const fix = async g => {
    const keeper = keep[g.key];
    if (!keeper || busy) return;
    if (DEMO_MODE && !window.__allowFixInDemo) { showToast("Not run in the demo."); return; }
    const others = g.list.filter(l => l.id !== keeper && !skipped(l));
    if (!others.length) return;
    if (!window.confirm(`Give ${others.length} piece${others.length === 1 ? "" : "s"} ${others.length === 1 ? "its" : "their"} own Etsy listing?\n\nEach is published to ${g.label} as a new listing and goes on sale now. Etsy charges $0.20 for each: about $${(others.length * .2).toFixed(2)}.`)) return;
    setBusy(g.key);
    for (const l of others) {
      setRun(r => ({ ...r, [l.id]: "busy" }));
      try {
        // Its link to the other piece's listing goes first, and is saved, so publish finds nothing to update and makes a new one.
        const cleared = { ...l, platforms: { ...(l.platforms || {}), [g.pk]: {} }, updated_at: new Date().toISOString() };
        await saveListing(cleared);
        const res = await publish(cleared, g.pk, { syncOnly: false, allowCreate: true, goLiveNow: true });
        const id = String(res?.listing_id || "");
        if (id && id === g.id) throw new Error("Etsy gave it the same listing again: stopped, nothing else sent");
        setRun(r => ({ ...r, [l.id]: `✓ its own listing${id ? ` ${id}` : ""}` }));
      } catch (e) {
        setRun(r => ({ ...r, [l.id]: `⚠ ${String(e.message || e).slice(0, 140)}` }));
        if (/same listing again/.test(String(e.message))) break;
      }
    }
    setBusy("");
    showToast("Done: check each line below.", 6000);
  };

  return (
    <div style={{ background: C.redBg || "#FDECEA", border: `1.5px solid ${C.red}`, borderRadius: 14, padding: "14px 16px", marginBottom: 16 }}>
      <div style={{ fontSize: 15, fontWeight: 800, color: C.ink }}>⚠ {groups.reduce((n, g) => n + g.list.length, 0)} pieces share {groups.length} Etsy listing{groups.length === 1 ? "" : "s"}</div>
      <div style={{ fontSize: 12.5, color: C.inkMid, marginTop: 3, lineHeight: 1.45 }}>Each group below points at one Etsy listing, so only one piece of it is really on Etsy. Choose the piece Etsy is showing; the others get a listing of their own.</div>
      {groups.map(g => {
        const e = onEtsy[g.key], k = keep[g.key], shown = open[g.key] || g.list.length <= 4;
        const others = g.list.filter(l => l.id !== k && !skipped(l)).length;
        return (
          <div key={g.key} style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12, padding: 10, marginTop: 10 }}>
            <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
              <div style={{ flex: "1 1 260px", minWidth: 0 }}>
                <div style={{ fontSize: 13, fontWeight: 800, color: C.ink }}>{g.label} · {g.list.length} pieces on listing <a href={`https://www.etsy.com/listing/${g.id}`} target="_blank" rel="noreferrer" style={{ color: C.blue }}>{g.id}</a></div>
                <div style={{ fontSize: 12, color: C.inkMid, marginTop: 2 }}>{!e ? "Asking Etsy what it shows…" : e.error ? `Etsy couldn't be asked (${e.error}): open the link and choose by hand.` : <>Etsy shows: <b style={{ color: C.ink }}>{e.title}</b>{e.state && e.state !== "active" ? ` (${e.state})` : ""}{k ? "" : ". No piece here has that title: choose by hand."}</>}</div>
              </div>
              <button type="button" disabled={!k || !!busy || !others} onClick={() => fix(g)}
                style={{ padding: "10px 14px", borderRadius: 9, border: "none", background: C.ink, color: "#FAF0DC", fontWeight: 800, fontSize: 13, cursor: !k || busy ? "not-allowed" : "pointer", opacity: !k || busy ? .45 : 1, fontFamily: "inherit" }}>
                {busy === g.key ? "Publishing…" : `Give the other ${others} ${others === 1 ? "its" : "their"} own listing · $${(others * .2).toFixed(2)}`}</button>
            </div>
            {!shown && <button type="button" onClick={() => setOpen(o => ({ ...o, [g.key]: true }))} style={{ marginTop: 6, border: "none", background: "none", padding: 0, color: C.inkMid, fontSize: 12.5, fontWeight: 700, textDecoration: "underline", cursor: "pointer", fontFamily: "inherit" }}>Show the {g.list.length} pieces</button>}
            {(shown || busy === g.key || g.list.some(l => run[l.id])) && g.list.map(l => (
              <label key={l.id} style={{ display: "flex", gap: 8, alignItems: "center", padding: "5px 2px", borderTop: `1px solid ${C.border}`, marginTop: 6, cursor: busy ? "default" : "pointer" }}>
                <input type="radio" name={`keep-${g.key}`} disabled={!!busy} checked={k === l.id} onChange={() => setKeep(x => ({ ...x, [g.key]: l.id }))} />
                {imgOf(l) ? <img src={imgOf(l)} alt="" loading="lazy" style={{ width: 34, height: 34, borderRadius: 6, objectFit: "cover", flex: "none" }} /> : <span style={{ width: 34 }} />}
                <span style={{ flex: 1, minWidth: 0, fontSize: 12.5, color: C.ink, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{l.title || l.id}{twins[l.id] && <b style={{ color: C.red }}> · same photos as “{String(twins[l.id].title || "").slice(0, 38)}”: the same stone, listed twice</b>}</span>
                {k !== l.id && !run[l.id] && <span onClick={e => e.preventDefault()} style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11.5, color: C.inkMid, whiteSpace: "nowrap" }}>
                  <input type="checkbox" disabled={!!busy} checked={!skipped(l)} onChange={e => setSkip(x => ({ ...x, [l.id]: !e.target.checked }))} /> publish</span>}
                <span style={{ fontSize: 11.5, fontWeight: 700, whiteSpace: "nowrap", color: k === l.id ? C.green : /^⚠/.test(run[l.id] || "") ? C.red : C.inkMid }}>{k === l.id ? "keeps this Etsy listing" : run[l.id] === "busy" ? "publishing…" : run[l.id] || (skipped(l) ? "left out" : "gets its own")}</span>
              </label>
            ))}
          </div>
        );
      })}
    </div>
  );
}
