/* Photos: a shoot goes from the Mac straight into the ERP, is split into
   pieces by hand, and each approved piece becomes a listing draft.

   Replaces the Google Drive step (Sir, 17 Dec 2026): Bapu AirDrops the shoot
   to the Mac, selects everything in Downloads and drops it here. The files
   are put in shooting order (the iPhone numbers photos and videos in one run),
   HEIC becomes JPEG, 4K video a 1080p copy, and everything uploads. Then the
   strip is split into pieces by hand. Bapu shoots his hand (or an empty frame)
   between pieces, and one click on that shot marks it: the strip splits there
   and the hand never reaches a listing. A gap can be split, and a break joined,
   with a click too. No AI, so nothing to pay for and nothing to second-guess.

   A shoot with no hand shots used to stay one piece. So once the upload is
   done the strip is sorted into pieces by itself (by how the shots look, in
   the browser; still no AI), the sort is shown, and it is approved or changed
   before the piece cards appear: src/ShootSort.jsx, src/shootSort.js.

   Each piece gets a note (what used to go in the folder name; it can be the
   Telegram line, "Amethyst sphere 60mm $45 box A12", for step 2 to read),
   exact or repeatable, and optionally its stock card and Team Board card.
   Approve makes a listing draft in Listing Manager with the photos (cover
   first) and the video. Nothing is sent to Etsy, eBay or the shops. Store and
   media: src/photoShoots.js. */
import React, { useState, useEffect, useRef, useCallback, useMemo, Suspense } from "react";
import { C, FI } from "./ui.jsx";
import { mob, uid, loadK, upsertItemK } from "./utils.js";
import { KEYS } from "./constants.js";
import {
  listShoots, getShoot, getGroups, getListingRow, saveShoot, saveGroup, groupsOf, kindOf, sortChosen, orderFiles,
  findLiveClips, processFile, listingFromGroup, orderedPhotos, isPublished, mergeWritten, measuresOf, missingForExact, LISTINGS_KEY,
} from "./photoShoots.js";
import ReshootPanel, { reshootSaid } from "./ReshootPanel.jsx";
import { useShootSort, SortReview } from "./ShootSort.jsx";
import { isZip, expandZips, droppedFiles } from "./zipFiles.js";

const VideoEditor = React.lazy(() => import("./VideoEditor.jsx"));
const BOARD_KEY = "ng-team-board-v1";
const WORKERS = 2;
const TH = mob ? 84 : 112;

const fmtDay = d => d ? new Date(d).toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short" }) : "";
const btn = (bg, color, extra = {}) => ({ background: bg, color, border: "none", borderRadius: 8, padding: "8px 14px", fontSize: 13, fontWeight: 700, cursor: "pointer", fontFamily: "inherit", ...extra });
const ghost = (extra = {}) => ({ background: "transparent", color: C.inkMid, border: `1px solid ${C.border}`, borderRadius: 8, padding: "6px 11px", fontSize: 12, fontWeight: 600, cursor: "pointer", fontFamily: "inherit", ...extra });
const STATUS = {
  suggested: ["To approve", C.amber, C.amberBg],
  approved: ["Approved · draft made", C.green, C.greenBg],
  skipped: ["Skipped", C.inkFaint, C.card],
};
const stockText = s => [s?.material, s?.shape, s?.size].filter(Boolean).join(" · ") || s?.sku || "Stock card";
const normStage = st => st === "listing" || st === "images" ? "photographed" : (["plan", "photographed", "listed"].includes(st) ? st : "plan");

export default function PhotoShoots({ onHome, currentUser, isAdmin, onOpenModule }) {
  const who = currentUser?.name || currentUser?.email || (isAdmin ? "Admin" : "");
  const [shoots, setShoots] = useState(null);
  const [listErr, setListErr] = useState("");
  const [openId, setOpenId] = useState("");
  const [drag, setDrag] = useState(false);
  const pendingFiles = useRef(null);
  const fileRef = useRef(null);

  const refresh = useCallback(() => listShoots().then(s => { setShoots(s); setListErr(""); }).catch(e => setListErr(e.message)), []);
  useEffect(() => { refresh(); }, [refresh]);

  const startNew = files => {
    const list = [...(files || [])].filter(f => kindOf(f) || isZip(f));   // a zip is opened once the shoot is (src/zipFiles.js)
    if (!list.length) return;
    pendingFiles.current = list;
    setOpenId(`new-${uid()}`);
  };

  if (openId) return (
    <ShootView key={openId} id={openId} who={who} initialFiles={pendingFiles.current}
      onBack={() => { pendingFiles.current = null; setOpenId(""); refresh(); }} onOpenModule={onOpenModule} />
  );

  return (
    <div style={{ minHeight: "100vh", background: C.bg }}
      onDragOver={e => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)}
      onDrop={e => { e.preventDefault(); setDrag(false); droppedFiles(e).then(startNew); }}>
      <Header onHome={onHome} title="Photos" sub="Shoot → pieces → listing drafts" />
      <div style={{ maxWidth: 1100, margin: "0 auto", padding: mob ? 12 : 24 }}>
        <div onClick={() => fileRef.current?.click()}
          style={{ border: `2px dashed ${drag ? C.gold : C.borderHi}`, background: drag ? C.goldLight : C.surface, borderRadius: 14,
            padding: mob ? "28px 16px" : "40px 24px", textAlign: "center", cursor: "pointer", marginBottom: 22 }}>
          <div style={{ fontSize: 30 }}>📷</div>
          <div style={{ fontSize: 16, fontWeight: 800, color: C.ink, marginTop: 6 }}>New shoot</div>
          <div style={{ fontSize: 13, color: C.inkMid, marginTop: 6, lineHeight: 1.5 }}>
            AirDrop the shoot to the Mac, then drop every file here, or click and press ⌘A in Downloads. A zip or a whole folder works too.<br />
            HEIC, JPG and MOV are all fine. Between pieces, take one photo of nothing (a blank wall, or with the lens covered): the shoot then splits itself there.
          </div>
          <input ref={fileRef} type="file" multiple accept="image/*,video/*,.heic,.heif,.mov,.zip,application/zip" style={{ display: "none" }}
            onChange={e => { startNew(e.target.files); e.target.value = ""; }} />
        </div>

        <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 1, color: C.inkFaint, textTransform: "uppercase", marginBottom: 10 }}>Shoots</div>
        {listErr && <div style={{ color: C.red, fontSize: 13, marginBottom: 10 }}>Couldn't load shoots: {listErr}</div>}
        {!shoots && !listErr && <div style={{ color: C.inkFaint, fontSize: 13 }}>Loading…</div>}
        {shoots && !shoots.length && <div style={{ color: C.inkFaint, fontSize: 13 }}>No shoots yet.</div>}
        <div style={{ display: "grid", gridTemplateColumns: mob ? "1fr" : "repeat(auto-fill,minmax(320px,1fr))", gap: 12 }}>
          {(shoots || []).map(s => {
            const left = Math.max(0, (s.groups || 0) - (s.approved || 0) - (s.skipped || 0));
            return (
              <div key={s.id} onClick={() => setOpenId(s.id)}
                style={{ display: "flex", gap: 12, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12, padding: 10, cursor: "pointer" }}>
                <div style={{ width: 72, height: 72, borderRadius: 8, background: C.card, flexShrink: 0, overflow: "hidden" }}>
                  {s.cover && <img src={s.cover} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} />}
                </div>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: 14, fontWeight: 700, color: C.ink }}>{s.title || fmtDay(s.created_at)}</div>
                  <div style={{ fontSize: 12, color: C.inkMid, marginTop: 3 }}>{s.photos || 0} photos · {s.videos || 0} videos · {s.groups || 0} pieces</div>
                  <div style={{ fontSize: 12, marginTop: 5, fontWeight: 700, color: s.status === "uploading" ? C.blue : left ? C.amber : C.green }}>
                    {s.status === "uploading" ? "Upload not finished" : s.status === "done" ? `Done · ${s.approved || 0} drafts` : left ? `${left} to approve · ${s.approved || 0} approved` : `${s.approved || 0} approved`}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function Header({ onHome, onBack, title, sub, right }) {
  return (
    <div style={{ position: "sticky", top: 0, zIndex: 20, background: C.surface, borderBottom: `1px solid ${C.border}`, padding: mob ? "10px 12px" : "12px 24px", display: "flex", alignItems: "center", gap: 12 }}>
      <button onClick={onBack || onHome} style={ghost()}>{onBack ? "← Shoots" : "← Home"}</button>
      <div style={{ minWidth: 0, flex: 1 }}>
        <div style={{ fontSize: 16, fontWeight: 800, color: C.ink, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{title}</div>
        {sub && <div style={{ fontSize: 12, color: C.inkFaint }}>{sub}</div>}
      </div>
      {right}
    </div>
  );
}

/* ── One shoot ────────────────────────────────────────────────────────────── */
function ShootView({ id, who, initialFiles, onBack, onOpenModule }) {
  const isNew = id.startsWith("new-");
  const [shoot, setShootState] = useState(null);
  const shootRef = useRef(null);
  const [details, setDetails] = useState({});
  const [err, setErr] = useState("");
  const [toast, setToast] = useState("");
  const [job, setJob] = useState(null);           // the upload under way
  const [preview, setPreview] = useState(null);
  const [joinFor, setJoinFor] = useState(null);   // group whose videos are being joined
  const [stock, setStock] = useState(null);
  const [cards, setCards] = useState([]);
  const [busyGroup, setBusyGroup] = useState("");
  const [writing, setWriting] = useState("");      // piece whose listing is being written
  const [writeAll, setWriteAll] = useState(null);  // { done, total } while writing every approved piece
  const saveTimer = useRef(null);
  const detailTimers = useRef({});
  const addRef = useRef(null);
  const started = useRef(false);

  const flash = m => { setToast(m); setTimeout(() => setToast(t => t === m ? "" : t), 3500); };

  /* Every change to the shoot goes through here: the ref is the truth (the
     upload and the person both change it), the screen follows, and the row is
     written a moment later, once, rather than on every click. */
  const flushSave = useCallback(async () => {
    clearTimeout(saveTimer.current); saveTimer.current = null;
    const s = shootRef.current; if (!s) return;
    try { const saved = await saveShoot(s); shootRef.current = { ...shootRef.current, summary: saved.summary }; setErr(""); }
    catch (e) { setErr(`Not saved: ${e.message}`); }
  }, []);
  const mutate = useCallback((fn, { now = false } = {}) => {
    const next = fn(shootRef.current);
    if (!next) return;
    shootRef.current = next; setShootState(next);
    clearTimeout(saveTimer.current);
    if (now) flushSave(); else saveTimer.current = setTimeout(flushSave, 1200);
  }, [flushSave]);
  useEffect(() => () => { if (saveTimer.current) flushSave(); }, [flushSave]);

  // Load (or start) the shoot, its pieces' details, and the Team Board's open photography cards.
  useEffect(() => {
    if (isNew) {
      const now = new Date();
      const s = { id: uid(), created_at: now.toISOString(), created_by: who, title: `${fmtDay(now)} · ${String(who).split(/[ @]/)[0] || "Shoot"}`,
        status: "uploading", files: [], breaks: [], seps: [], unused: [], groupStatus: {}, live_skipped: 0 };
      shootRef.current = s; setShootState(s);
    } else {
      Promise.all([getShoot(id), getGroups(id)]).then(([s, gs]) => {
        if (!s) { setErr("This shoot isn't there any more."); return; }
        shootRef.current = s; setShootState(s);
        setDetails(Object.fromEntries(gs.map(g => [g.id, g])));
      }).catch(e => setErr(e.message));
    }
    loadK(BOARD_KEY).then(b => setCards((Array.isArray(b) ? b : []).filter(c => c?.kind === "shoot" && normStage(c.stage) !== "listed"))).catch(() => {});
  }, [id, isNew, who]);

  /* ── Upload ── */
  const upload = useCallback(async given => {
    let files = given;
    // A zip among them is opened here, in the browser; what is inside uploads like loose files.
    if (files.some(isZip)) {
      setJob({ total: 0, done: 0, failed: [], now: {}, note: "Opening the zip…" });
      const opened = await expandZips(files, { wanted: kindOf, onStep: (name, n, of) => setJob(j => j && ({ ...j, note: `Opening ${name}: ${n} of ${of}` })) });
      files = opened.files;
      if (opened.problems.length) flash(opened.problems.slice(0, 2).join(" · "));
      if (!files.some(f => kindOf(f))) { setJob(null); return; }
    }
    const s0 = shootRef.current;
    const have = new Set((s0.files || []).map(f => `${f.name}|${f.size}`));
    const chosen = sortChosen(files.filter(f => kindOf(f)));
    const fresh = chosen.filter(f => !have.has(`${f.name}|${f.size}`));
    const already = chosen.length - fresh.length;
    if (!fresh.length) { flash(already ? "All of those are already in this shoot." : "Nothing to add."); return; }
    setJob({ total: fresh.length, done: 0, failed: [], now: {} , note: "Checking for Live Photo clips…" });
    const live = await findLiveClips(fresh);
    const todo = fresh.filter(f => !live.has(f));
    mutate(s => ({ ...s, status: "uploading", live_skipped: (s.live_skipped || 0) + live.size }), { now: true });
    setJob({ total: todo.length, done: 0, failed: [], now: {}, note: live.size ? `${live.size} Live Photo clip${live.size === 1 ? "" : "s"} left out` : "" });
    let next = 0, sinceSave = 0;
    const work = async slot => {
      while (next < todo.length) {
        const f = todo[next++];
        try {
          const rec = await processFile(shootRef.current.id, f, {
            onStep: (step, p) => setJob(j => j && ({ ...j, now: { ...j.now, [slot]: { name: f.name, step, p } } })),
          });
          mutate(s => ({ ...s, files: orderFiles([...(s.files || []), rec]) }));
          if (++sinceSave >= 6) { sinceSave = 0; await flushSave(); }
          setJob(j => j && ({ ...j, done: j.done + 1 }));
        } catch (e) {
          console.error("[photos] upload", f.name, e);
          setJob(j => j && ({ ...j, done: j.done + 1, failed: [...j.failed, `${f.name}: ${e.message || e}`] }));
        }
      }
      setJob(j => j && ({ ...j, now: { ...j.now, [slot]: null } }));
    };
    await Promise.all(Array.from({ length: Math.min(WORKERS, todo.length) }, (_, i) => work(i)));
    mutate(s => ({ ...s, status: "review" }), { now: true });
    setJob(j => j && ({ ...j, finished: true }));
  }, [mutate, flushSave]);

  useEffect(() => {
    if (isNew && shoot && initialFiles?.length && !started.current) { started.current = true; upload(initialFiles); }
  }, [isNew, shoot, initialFiles, upload]);

  // Closing the tab mid-upload loses the rest: ask first.
  useEffect(() => {
    if (!job || job.finished) return;
    const h = e => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, [job]);

  /* ── Pieces ── */
  const groups = useMemo(() => shoot ? groupsOf(shoot) : [], [shoot]);
  const statusOf = g => details[g.id]?.status || shoot?.groupStatus?.[g.id] || "suggested";
  const lockedFile = useMemo(() => {
    const m = new Set();
    groups.forEach(g => { if (statusOf(g) !== "suggested") g.files.forEach(f => m.add(f.id)); });
    return m;
  }, [groups, details, shoot]); // eslint-disable-line react-hooks/exhaustive-deps
  const guard = ids => { if (ids.some(x => lockedFile.has(x))) { flash("That piece is approved or skipped. Reopen it first."); return false; } return true; };

  const toggleBreak = fileId => guard([fileId]) && mutate(s => {
    const b = new Set(s.breaks || []); b.has(fileId) ? b.delete(fileId) : b.add(fileId);
    return { ...s, breaks: [...b] };
  });
  const toggleSep = fileId => guard([fileId]) && mutate(s => {
    const seps = new Set(s.seps || []); seps.has(fileId) ? seps.delete(fileId) : seps.add(fileId);
    return { ...s, seps: [...seps], breaks: (s.breaks || []).filter(x => x !== fileId) };
  });
  const setUnused = (fileId, on) => guard([fileId]) && mutate(s => ({
    ...s, unused: on ? [...new Set([...(s.unused || []), fileId])] : (s.unused || []).filter(x => x !== fileId),
    breaks: (s.breaks || []).filter(x => x !== fileId),
  }));
  // Join a piece with the next: its closing break goes, and a hand shot between them is set aside.
  const joinNext = (g, nextG) => {
    if (!guard([...g.files, ...nextG.files].map(f => f.id))) return;
    mutate(s => {
      const order = (s.files || []).map(f => f.id);
      const a = order.indexOf(g.files[g.files.length - 1].id), b = order.indexOf(nextG.files[0].id);
      const between = new Set(order.slice(a + 1, b));
      return {
        ...s,
        breaks: (s.breaks || []).filter(x => x !== g.files[g.files.length - 1].id),
        seps: (s.seps || []).filter(x => !between.has(x)),
        unused: [...new Set([...(s.unused || []), ...[...between].filter(x => (s.seps || []).includes(x))])],
      };
    });
  };

  // Upload → the shoot sorts itself into pieces → the sort is shown → approved or changed (src/ShootSort.jsx).
  const sort = useShootSort({ shoot, shootRef, mutate, busy: !!job && !job.finished });

  const setDetail = (g, patch, { debounce = false } = {}) => {
    const cur = details[g.id] || { id: g.id, shoot_id: shoot.id, first: g.first, status: "suggested", type: "unique", qty: 1, note: "" };
    const next = { ...cur, ...patch };
    setDetails(d => ({ ...d, [g.id]: next }));
    clearTimeout(detailTimers.current[g.id]);
    const write = () => saveGroup(next).catch(e => setErr(`Not saved: ${e.message}`));
    if (debounce) detailTimers.current[g.id] = setTimeout(write, 900); else write();
    return next;
  };

  const loadStock = () => { if (!stock) loadK(KEYS.stock).then(s => setStock((Array.isArray(s) ? s : []).filter(x => x && !x.soldDate))).catch(() => setStock([])); };

  const approve = async g => {
    const d = details[g.id] || {};
    const photos = g.files.filter(f => f.kind === "photo");
    const videos = g.files.filter(f => f.kind === "video");
    if (!photos.length) { flash("A listing needs at least one photo."); return; }
    if (videos.length > 1 && !d.video_id && !d.video_url) { flash("This piece has two videos: choose one, or join them."); return; }
    // An exact piece is one stone: it needs its stock card, its three sides and its weight (Sir, 17 Dec).
    if ((d.type || "unique") === "unique") {
      const miss = missingForExact(d);
      if (miss.length) { setDetail(g, { show_missing: true }); flash(`Exact piece ${g.n} needs its ${miss.join(", ").replace(/, ([^,]*)$/, " and $1")} before it can be approved.`); return; }
    }
    setBusyGroup(g.id);
    try {
      clearTimeout(detailTimers.current[g.id]);
      const prior = d.listing_id ? await getListingRow(d.listing_id).catch(() => null) : null;
      let listingId = d.listing_id || "";
      if (prior && isPublished(prior)) {
        flash("Its listing is already on a marketplace, so it was left as it is.");
      } else {
        const st = d.stock_id ? { id: d.stock_id, material: d.stock_material, size: d.stock_size, sku: d.stock_sku, location: d.stock_location } : null;
        const listing = listingFromGroup({ group: g, detail: { ...d, video_id: d.video_id || videos[0]?.id }, shoot, stock: st, prior, who });
        await upsertItemK(LISTINGS_KEY, listing);
        listingId = listing.id;
        // A Team Board photography card tied to this piece moves on by itself (Photographed, then Listed when live).
        const card = d.board_card_id && cards.find(c => c.id === d.board_card_id);
        if (card) {
          await upsertItemK(BOARD_KEY, { ...card, listingId, photos: (card.photos || []).length ? card.photos : [orderedPhotos(g, d)[0]?.url].filter(Boolean), updatedAt: new Date().toISOString() }).catch(() => {});
        }
      }
      const approved = setDetail(g, { status: "approved", listing_id: listingId, file_ids: g.files.map(f => f.id), approved_by: who, approved_at: new Date().toISOString() });
      mutate(s => ({ ...s, groupStatus: { ...(s.groupStatus || {}), [g.id]: "approved" } }), { now: true });
      flash(`Piece ${g.n} approved: draft made in Listing Manager`);
      // With a note, the listing is written straight away, as the Telegram bot does with a caption.
      if (String(d.note || "").trim() && !(prior && isPublished(prior))) writeListing(g, approved);
    } catch (e) { setErr(`Couldn't approve piece ${g.n}: ${e.message}`); }
    finally { setBusyGroup(""); }
  };
  /* Step 2: the listing written from the note by the Telegram bot's brain
     (lib/listingDraft.js through /api/listing-manager "draft_from_note"):
     title, description, tags, material, size and both prices (the second at
     the live USD/INR rate). Into the ERP draft only; nothing is published. */
  const writeListing = async (g, detail) => {
    const d = detail || details[g.id] || {};
    if (!d.listing_id) { flash("Approve the piece first."); return false; }
    if (!String(d.note || "").trim()) { flash("Add a note first: what it is, size, price (the Telegram line)."); return false; }
    setWriting(g.id);
    try {
      const prior = await getListingRow(d.listing_id);
      if (!prior) throw new Error("its listing draft isn't in Listing Manager any more");
      if (isPublished(prior)) { flash(`Piece ${g.n} is already on a marketplace: edit it in Listing Manager.`); return false; }
      const r = await fetch("/api/listing-manager", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "draft_from_note", note: d.note, images: (prior.images || []).slice(0, 4), type: d.type || "unique", qty: d.qty || 1,
          weight: measuresOf(d).weight, dimensions: measuresOf(d).dimensions, size: measuresOf(d).size }) });
      const out = await r.json().catch(() => ({}));
      if (!r.ok || !out.ok) throw new Error(out.error || `the server answered ${r.status}`);
      const next = mergeWritten(prior, out.listing, d);
      await upsertItemK(LISTINGS_KEY, next);
      const price = [out.priceUsd != null ? `$${out.priceUsd}` : "", out.priceInr != null ? `₹${Math.round(out.priceInr).toLocaleString("en-IN")}` : ""].filter(Boolean).join(" · ");
      setDetail(g, { written_at: next.written_at, written_title: next.title, written_price: price, written_rate: out.converted && price ? out.rate : null,
        write_error: out.aiFailed ? `AI copy failed (${String(out.aiFailed).slice(0, 120)}), so the title is the note. Write again to retry.` : "",
        write_note: out.aiNote || "", write_ebay: !!out.ebay });
      return true;
    } catch (e) {
      setDetail(g, { write_error: `Couldn't write the listing: ${e.message}` });
      return false;
    } finally { setWriting(""); }
  };
  const writeAllApproved = async () => {
    const todo = groups.filter(g => statusOf(g) === "approved" && !details[g.id]?.written_at && String(details[g.id]?.note || "").trim());
    if (!todo.length) { flash("Every approved piece with a note is already written."); return; }
    setWriteAll({ done: 0, total: todo.length });
    for (const g of todo) { await writeListing(g); setWriteAll(w => w && { ...w, done: w.done + 1 }); }
    setWriteAll(null);
    flash(`Wrote ${todo.length} listing${todo.length === 1 ? "" : "s"}`);
  };

  const setStatus = (g, status) => {
    // Reopened: a piece that went onto a listing as a reshoot is an open piece again.
    setDetail(g, { status, ...(status === "suggested" && details[g.id]?.reshoot_of ? { reshoot_of: "" } : {}) });
    mutate(s => ({ ...s, groupStatus: { ...(s.groupStatus || {}), [g.id]: status } }), { now: true });
  };
  /* The piece is one we list already: the Reshoot panel (src/ReshootPanel.jsx)
     has put its photos on that listing. It is set aside here, saying where they
     went, so it isn't also approved into a new draft. */
  const reshot = (g, r) => {
    setDetail(g, { status: "skipped", reshoot_of: r.target.etsyId || r.target.listing?.id || "", reshoot_listing_id: r.target.listing?.id || "",
      reshoot_title: r.target.title || "", reshoot_by: who, reshoot_at: new Date().toISOString(), file_ids: g.files.map(f => f.id) });
    mutate(s => ({ ...s, groupStatus: { ...(s.groupStatus || {}), [g.id]: "skipped" } }), { now: true });
    flash(reshootSaid(r, g.n));
  };

  if (err && !shoot) return <div style={{ padding: 30 }}><button onClick={onBack} style={ghost()}>← Shoots</button><div style={{ color: C.red, marginTop: 16 }}>{err}</div></div>;
  if (!shoot) return <div style={{ padding: 30, color: C.inkFaint }}>Loading…</div>;

  const left = groups.filter(g => statusOf(g) === "suggested").length;
  const approvedN = groups.filter(g => statusOf(g) === "approved").length;
  const tray = (shoot.files || []).filter(f => (shoot.seps || []).includes(f.id) || (shoot.unused || []).includes(f.id));
  const uploading = job && !job.finished;

  return (
    <div style={{ minHeight: "100vh", background: C.bg }}
      onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); if (!uploading) droppedFiles(e).then(upload); }}>
      <Header onBack={async () => { await flushSave(); onBack(); }} title={shoot.title}
        sub={`${(shoot.files || []).length} files · ${groups.length} pieces · ${approvedN} approved${left ? ` · ${left} to approve` : ""}`}
        right={<div style={{ display: "flex", gap: 8 }}>
          {(() => { const n = groups.filter(g => statusOf(g) === "approved" && !details[g.id]?.written_at && String(details[g.id]?.note || "").trim()).length;
            return (n > 0 || writeAll) && <button disabled={!!writeAll || !!writing} onClick={writeAllApproved} style={ghost({ opacity: writeAll ? .6 : 1 })}>
              {writeAll ? `Writing ${Math.min(writeAll.done + 1, writeAll.total)} of ${writeAll.total}…` : `✍️ Write all (${n})`}</button>; })()}
          <button disabled={uploading} onClick={() => addRef.current?.click()} style={ghost({ opacity: uploading ? .5 : 1 })}>+ Add files</button>
          {shoot.status !== "done"
            ? <button disabled={uploading} onClick={() => { if (left && !window.confirm(`${left} piece${left === 1 ? " is" : "s are"} not approved or skipped yet. Mark the shoot done anyway?`)) return; mutate(s => ({ ...s, status: "done" }), { now: true }); }}
                style={btn(C.ink, "#fff", { opacity: uploading ? .5 : 1 })}>Done</button>
            : <button onClick={() => mutate(s => ({ ...s, status: "review" }), { now: true })} style={ghost()}>Reopen shoot</button>}
          <input ref={addRef} type="file" multiple accept="image/*,video/*,.heic,.heif,.mov,.zip,application/zip" style={{ display: "none" }}
            onChange={e => { const f = [...e.target.files]; e.target.value = ""; upload(f); }} />
        </div>} />

      <div style={{ maxWidth: 1240, margin: "0 auto", padding: mob ? 10 : 20 }}>
        {err && <div style={{ background: C.redBg, color: C.red, borderRadius: 8, padding: "8px 12px", fontSize: 13, marginBottom: 12 }}>{err}</div>}
        {job && <UploadBar job={job} onClose={() => setJob(null)} />}

        {sort.active && <SortReview shoot={shoot} groups={groups} sort={sort} onToggle={toggleBreak} onJoin={joinNext} onPreview={setPreview} />}

        {!sort.active && <div style={{ fontSize: 12.5, color: C.inkMid, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 10, padding: "9px 12px", marginBottom: 14, lineHeight: 1.5 }}>
          <b>✋</b> on a photo marks the hand (or empty) shot: the strip splits there and it stays out of the listing.
          Click the <b>gap</b> between two photos to split a piece; <b>Join</b> puts two back together.
          <b> ★</b> sets the cover, <b>×</b> leaves a shot out.
          {left === groups.length && groups.length > 0 && shoot.status !== "done" && <> <button onClick={() => mutate(s => ({ ...s, sort_ok: false, sorted: s.sorted?.at ? s.sorted : { again: true } }), { now: true })}
            style={{ background: "none", border: "none", padding: 0, color: C.blue, fontSize: 12.5, fontWeight: 700, cursor: "pointer", fontFamily: "inherit", textDecoration: "underline" }}>Back to the numbered grid</button></>}
        </div>}

        {!groups.length && !uploading && <div style={{ color: C.inkFaint, fontSize: 13, padding: 20, textAlign: "center" }}>No files in this shoot yet. Drop them here or use + Add files.</div>}

        {!sort.active && groups.map((g, i) => (
          <React.Fragment key={g.id}>
            <PieceCard g={g} d={details[g.id] || {}} status={statusOf(g)} busy={busyGroup === g.id}
              shoot={shoot} stock={stock} loadStock={loadStock} cards={cards}
              onSplit={toggleBreak} onSep={toggleSep} onUnused={f => setUnused(f, true)} onPreview={setPreview}
              onDetail={(patch, o) => setDetail(g, patch, o)}
              onApprove={() => approve(g)} onSkip={() => setStatus(g, "skipped")} onReopen={() => setStatus(g, "suggested")}
              onJoinVideos={() => setJoinFor(g)} onOpenListings={() => onOpenModule?.("etsy")}
              writing={writing === g.id} onWrite={() => writeListing(g)} who={who} onReshot={r => reshot(g, r)} />
            {groups[i + 1] && (
              <div style={{ display: "flex", alignItems: "center", gap: 10, margin: "4px 0 10px" }}>
                <div style={{ flex: 1, height: 1, background: C.border }} />
                <button onClick={() => joinNext(g, groups[i + 1])} style={ghost({ padding: "3px 10px", fontSize: 11 })}>⤒ Join piece {g.n} and {g.n + 1}</button>
                <div style={{ flex: 1, height: 1, background: C.border }} />
              </div>
            )}
          </React.Fragment>
        ))}

        {!sort.active && tray.length > 0 && (
          <div style={{ marginTop: 22, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12, padding: 12 }}>
            <div style={{ fontSize: 13, fontWeight: 700, color: C.ink, marginBottom: 8 }}>Left out <span style={{ fontWeight: 500, color: C.inkFaint }}>· hand shots and removed files, never in a listing</span></div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
              {tray.map(f => {
                const sep = (shoot.seps || []).includes(f.id);
                return (
                  <div key={f.id} style={{ width: TH * 0.8 }}>
                    <Thumb f={f} size={TH * 0.8} dim onClick={() => setPreview(f)} />
                    <button onClick={() => sep ? toggleSep(f.id) : setUnused(f.id, false)} style={ghost({ width: "100%", marginTop: 4, padding: "3px 0", fontSize: 10.5 })}>
                      {sep ? "✋ Not a hand shot" : "↩ Put back"}
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}
        {shoot.live_skipped > 0 && <div style={{ fontSize: 11.5, color: C.inkFaint, marginTop: 10 }}>{shoot.live_skipped} Live Photo clip{shoot.live_skipped === 1 ? " was" : "s were"} left out and not uploaded.</div>}
      </div>

      {preview && (
        <div onClick={() => setPreview(null)} style={{ position: "fixed", inset: 0, zIndex: 2000, background: "rgba(20,15,8,.85)", display: "grid", placeItems: "center", padding: 20 }}>
          {preview.kind === "video"
            ? <video src={preview.url} controls autoPlay muted playsInline style={{ maxWidth: "92vw", maxHeight: "88vh", borderRadius: 8 }} onClick={e => e.stopPropagation()} />
            : <img src={preview.url} alt="" style={{ maxWidth: "92vw", maxHeight: "88vh", borderRadius: 8 }} />}
          <div style={{ position: "fixed", bottom: 14, left: 0, right: 0, textAlign: "center", color: "#FAF0DC", fontSize: 12 }}>{preview.name}</div>
        </div>
      )}

      {joinFor && (
        <Suspense fallback={<div style={{ position: "fixed", inset: 0, zIndex: 2100, background: "rgba(20,15,8,.78)", display: "grid", placeItems: "center", color: "#FAF0DC" }}>Loading the video editor…</div>}>
          <VideoEditor urls={joinFor.files.filter(f => f.kind === "video").map(f => f.url)} recipe={null} noEtsy={false} showToast={flash}
            onSave={(url, made) => { setDetail(joinFor, { video_url: url, video_edit: made ? { ...made, by: who } : null, video_id: "" }); }}
            onClose={() => setJoinFor(null)} />
        </Suspense>
      )}

      {toast && <div style={{ position: "fixed", bottom: 22, right: 22, zIndex: 9999, background: C.ink, color: "#fff", padding: "10px 18px", borderRadius: 8, fontSize: 13, boxShadow: "0 8px 30px rgba(0,0,0,.25)" }}>{toast}</div>}
    </div>
  );
}

function UploadBar({ job, onClose }) {
  const pct = job.total ? Math.round(job.done / job.total * 100) : 0;
  const now = Object.values(job.now || {}).filter(Boolean);
  return (
    <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12, padding: 12, marginBottom: 14 }}>
      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13, fontWeight: 700, color: C.ink }}>
        <span>{job.finished ? `Uploaded ${job.done - job.failed.length} of ${job.total}` : `Uploading ${job.done} of ${job.total}… keep this tab open`}</span>
        {job.finished && <button onClick={onClose} style={ghost({ padding: "2px 9px" })}>×</button>}
      </div>
      <div style={{ height: 6, background: C.card, borderRadius: 3, marginTop: 8, overflow: "hidden" }}>
        <div style={{ width: `${pct}%`, height: "100%", background: job.failed.length ? C.amber : C.green, transition: "width .3s" }} />
      </div>
      {now.map((n, i) => <div key={i} style={{ fontSize: 11.5, color: C.inkMid, marginTop: 6 }}>{n.name}: {n.step}{n.p ? ` ${Math.round(n.p * 100)}%` : "…"}</div>)}
      {job.note && <div style={{ fontSize: 11.5, color: C.inkFaint, marginTop: 6 }}>{job.note}</div>}
      {job.failed.length > 0 && (
        <div style={{ marginTop: 8, fontSize: 12, color: C.red }}>
          {job.failed.length} didn't upload. Choose the same files again with + Add files to retry them (the rest are skipped).
          {job.failed.slice(0, 5).map((f, i) => <div key={i} style={{ fontSize: 11, color: C.inkMid }}>{f}</div>)}
        </div>
      )}
    </div>
  );
}

function Thumb({ f, size = TH, dim, onClick, cover }) {
  return (
    <div onClick={onClick} style={{ position: "relative", width: size, height: size, borderRadius: 8, overflow: "hidden", background: C.card, cursor: "pointer", opacity: dim ? .55 : 1, outline: cover ? `2px solid ${C.gold}` : "none", outlineOffset: 1 }}>
      {f.thumb ? <img src={f.thumb} alt="" loading="lazy" style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />
        : <div style={{ display: "grid", placeItems: "center", height: "100%", fontSize: 22 }}>{f.kind === "video" ? "🎬" : "🖼"}</div>}
      {f.kind === "video" && <div style={{ position: "absolute", left: 4, bottom: 4, background: "rgba(0,0,0,.65)", color: "#fff", fontSize: 10, fontWeight: 700, borderRadius: 4, padding: "1px 5px" }}>▶ {f.dur ? `${Math.round(f.dur)}s` : ""}</div>}
    </div>
  );
}

export function PieceCard({ g, d, status, busy, stock, loadStock, cards, onSplit, onSep, onUnused, onPreview, onDetail, onApprove, onSkip, onReopen, onJoinVideos, onOpenListings, writing, onWrite, who, onReshot }) {
  const open = status === "suggested";
  // Set aside because its photos went onto a listing we already have (Reshoot of…), not because it was skipped.
  const reshot = status === "skipped" && !!d.reshoot_of;
  const [reshootOpen, setReshootOpen] = useState(false);
  const [label, col, bg] = reshot ? ["Reshoot · photos sent", C.blue, C.blueBg] : (STATUS[status] || STATUS.suggested);
  const photos = g.files.filter(f => f.kind === "photo");
  const videos = g.files.filter(f => f.kind === "video");
  const coverId = d.cover_id && photos.some(f => f.id === d.cover_id) ? d.cover_id : photos[0]?.id;
  const [q, setQ] = useState("");
  const hits = useMemo(() => {
    const t = q.trim().toLowerCase();
    if (!t || !stock) return [];
    return stock.filter(s => [s.material, s.shape, s.size, s.sku, s.location].some(v => String(v || "").toLowerCase().includes(t))).slice(0, 8);
  }, [q, stock]);
  const single = g.files.length === 1;

  return (
    <div style={{ background: C.surface, border: `1px solid ${open && single ? C.amber : C.border}`, borderRadius: 12, padding: mob ? 10 : 14, marginBottom: 6, opacity: status === "skipped" && !reshot ? .7 : 1 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 10, flexWrap: "wrap" }}>
        <div style={{ fontSize: 14, fontWeight: 800, color: C.ink }}>Piece {g.n}</div>
        <div style={{ fontSize: 12, color: C.inkMid }}>{photos.length} photo{photos.length === 1 ? "" : "s"}{videos.length ? ` · ${videos.length} video${videos.length === 1 ? "" : "s"}` : ""}</div>
        <span style={{ fontSize: 11, fontWeight: 700, color: col, background: bg, borderRadius: 20, padding: "2px 9px" }}>{label}</span>
        {open && single && <span style={{ fontSize: 11, color: C.amber }}>Only one file: a missed split?</span>}
      </div>

      <div style={{ display: "flex", flexDirection: mob ? "column" : "row", gap: 16 }}>
        <div style={{ flex: 1, display: "flex", flexWrap: "wrap", alignItems: "flex-start", rowGap: 8 }}>
          {g.files.map((f, i) => (
            <React.Fragment key={f.id}>
              <div style={{ width: TH }}>
                <Thumb f={f} cover={f.id === coverId} onClick={() => onPreview(f)} />
                {open && (
                  <div style={{ display: "flex", justifyContent: "space-between", marginTop: 3 }}>
                    <button title="Hand / empty shot: split here, leave it out" onClick={() => onSep(f.id)} style={mini}>✋</button>
                    {f.kind === "photo" && <button title="Cover photo" onClick={() => onDetail({ cover_id: f.id })} style={{ ...mini, color: f.id === coverId ? C.gold : C.inkFaint }}>★</button>}
                    <button title="Leave this shot out" onClick={() => onUnused(f.id)} style={mini}>×</button>
                  </div>
                )}
              </div>
              {i < g.files.length - 1 && (
                open
                  ? <div title="Split here: a new piece starts after this" onClick={() => onSplit(f.id)}
                      style={{ width: 14, alignSelf: "stretch", minHeight: TH, cursor: "col-resize", display: "flex", justifyContent: "center" }}
                      onMouseEnter={e => { e.currentTarget.firstChild.style.background = C.gold; }} onMouseLeave={e => { e.currentTarget.firstChild.style.background = "transparent"; }}>
                      <div style={{ width: 3, height: TH, borderRadius: 2, background: "transparent" }} />
                    </div>
                  : <div style={{ width: 8 }} />
              )}
            </React.Fragment>
          ))}
        </div>

        <div style={{ width: mob ? "100%" : 330, flexShrink: 0, display: "grid", gap: 9, alignContent: "start" }}>
          <textarea value={d.note || ""} disabled={!open} placeholder="Note (what went in the folder name), e.g. Amethyst sphere 60mm $45 box A12"
            onChange={e => onDetail({ note: e.target.value }, { debounce: true })} rows={2} style={{ ...FI, resize: "vertical", minHeight: 52 }} />
          <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
            {[["unique", "Exact"], ["repeatable", "Repeatable"]].map(([v, l]) => (
              <button key={v} disabled={!open} onClick={() => onDetail({ type: v })}
                style={{ ...ghost({ flex: 1, padding: "6px 0" }), ...((d.type || "unique") === v ? { background: C.ink, color: "#fff", borderColor: C.ink } : {}) }}>{l}</button>
            ))}
            {d.type === "repeatable" && <input type="number" min={1} disabled={!open} value={d.qty || 1} onChange={e => onDetail({ qty: Math.max(1, +e.target.value || 1) }, { debounce: true })} style={{ ...FI, width: 70 }} title="Quantity" />}
          </div>

          {(() => {
            const exact = (d.type || "unique") === "unique";
            const flag = v => exact && d.show_missing && !(+v > 0);
            const box = v => ({ ...FI, padding: "6px 7px", textAlign: "center", ...(flag(v) ? { borderColor: C.red, background: C.redBg } : {}) });
            return (
              <div>
                <div style={{ fontSize: 10.5, fontWeight: 700, color: C.inkFaint, textTransform: "uppercase", letterSpacing: .6, marginBottom: 4 }}>
                  Size and weight{exact ? <span style={{ color: C.red }}> · needed for exact</span> : " (optional)"}
                </div>
                <div style={{ display: "flex", gap: 5, alignItems: "center" }}>
                  {[["dim_l", "L"], ["dim_w", "W"], ["dim_h", "H"]].map(([k, ph], i) => (
                    <React.Fragment key={k}>
                      {i > 0 && <span style={{ color: C.inkFaint, fontSize: 12 }}>×</span>}
                      <input inputMode="decimal" disabled={!open} value={d[k] ?? ""} placeholder={ph} onChange={e => onDetail({ [k]: e.target.value.replace(/[^\d.]/g, "") }, { debounce: true })} style={{ ...box(d[k]), width: 52 }} />
                    </React.Fragment>
                  ))}
                  <select disabled={!open} value={d.dim_unit === "cm" ? "cm" : "mm"} onChange={e => onDetail({ dim_unit: e.target.value })} style={{ ...FI, width: 58, padding: "6px 4px" }}>
                    <option value="mm">mm</option><option value="cm">cm</option>
                  </select>
                  <input inputMode="decimal" disabled={!open} value={d.weight_g ?? ""} placeholder="g" onChange={e => onDetail({ weight_g: e.target.value.replace(/[^\d.]/g, "") }, { debounce: true })} style={{ ...box(d.weight_g), width: 62 }} title="Weight in grams" />
                  <span style={{ fontSize: 12, color: C.inkFaint }}>g</span>
                </div>
              </div>
            );
          })()}

          {d.stock_id
            ? <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5, color: C.ink, background: C.card, borderRadius: 8, padding: "6px 9px" }}>
                <span style={{ flex: 1 }}>📦 {d.stock_label}{d.stock_location ? ` · ${d.stock_location}` : ""}</span>
                {open && <button onClick={() => onDetail({ stock_id: "", stock_label: "", stock_location: "", stock_sku: "", stock_material: "", stock_size: "" })} style={mini}>×</button>}
              </div>
            : open && <div style={{ position: "relative" }}>
                <input value={q} onFocus={loadStock} onChange={e => setQ(e.target.value)}
                  placeholder={(d.type || "unique") === "unique" ? "Stock card (needed for exact): stone, SKU or box" : "Stock card (optional): stone, SKU or box"}
                  style={{ ...FI, ...((d.type || "unique") === "unique" && d.show_missing ? { borderColor: C.red, background: C.redBg } : {}) }} />
                {q && (
                  <div style={{ position: "absolute", left: 0, right: 0, top: "100%", zIndex: 10, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 8, boxShadow: "0 8px 24px rgba(0,0,0,.12)", maxHeight: 240, overflow: "auto" }}>
                    {!stock && <div style={{ padding: 8, fontSize: 12, color: C.inkFaint }}>Loading stock…</div>}
                    {stock && !hits.length && <div style={{ padding: 8, fontSize: 12, color: C.inkFaint }}>No card matches.</div>}
                    {hits.map(s => (
                      <div key={s.id} onClick={() => { onDetail({ stock_id: s.id, stock_label: stockText(s), stock_location: s.location || "", stock_sku: s.sku || "", stock_material: s.material || "", stock_size: s.size || "", ...(s.unit === "pcs" && +s.qty > 1 && d.type === "repeatable" ? { qty: +s.qty } : {}) }); setQ(""); }}
                        style={{ padding: "7px 9px", fontSize: 12.5, cursor: "pointer", borderBottom: `1px solid ${C.border}` }}>
                        {stockText(s)} <span style={{ color: C.inkFaint }}>{[s.location, s.sku, s.qty ? `${s.qty} ${s.unit || ""}` : ""].filter(Boolean).join(" · ")}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>}

          {cards.length > 0 && (open || d.board_card_id) && (
            <select value={d.board_card_id || ""} disabled={!open} onChange={e => {
              const c = cards.find(x => x.id === e.target.value);
              const fill = {};
              if (c) {
                const cm = (c.dimUnit || "cm") === "cm";
                if (!d.dim_l && c.dimL) Object.assign(fill, { dim_l: String(c.dimL), dim_w: String(c.dimW || ""), dim_h: String(c.dimH || ""), dim_unit: cm ? "cm" : "mm" });
                if (!d.weight_g && +c.weight > 0) fill.weight_g = String(c.weight);
              }
              onDetail({ board_card_id: e.target.value, ...fill });
            }} style={FI}>
              <option value="">Team Board card (optional)</option>
              {cards.map(c => <option key={c.id} value={c.id}>{c.title || c.stockLabel || "Photography card"}</option>)}
            </select>
          )}

          {videos.length > 1 && (
            <div style={{ background: C.card, borderRadius: 8, padding: "7px 9px", fontSize: 12.5 }}>
              <div style={{ fontWeight: 700, color: C.ink, marginBottom: 5 }}>Two videos: choose one or join them</div>
              {d.video_url
                ? <div style={{ color: C.green }}>✓ Joined into one clip {open && <button onClick={() => onDetail({ video_url: "", video_edit: null })} style={mini}>undo</button>}</div>
                : <>
                    {videos.map((v, i) => (
                      <label key={v.id} style={{ display: "flex", alignItems: "center", gap: 6, cursor: open ? "pointer" : "default" }}>
                        <input type="radio" disabled={!open} checked={d.video_id === v.id} onChange={() => onDetail({ video_id: v.id })} /> Video {i + 1}{v.dur ? ` (${Math.round(v.dur)}s)` : ""}
                      </label>
                    ))}
                    {open && <button onClick={onJoinVideos} style={ghost({ marginTop: 6, padding: "4px 10px" })}>Join both…</button>}
                  </>}
            </div>
          )}

          <div style={{ display: "flex", gap: 8 }}>
            {open ? <>
              <button disabled={busy} onClick={onApprove} style={btn(C.green, "#fff", { flex: 1, opacity: busy ? .6 : 1 })}>{busy ? "Approving…" : "Approve → draft"}</button>
              <button disabled={busy} onClick={() => setReshootOpen(v => !v)} title="New photos of a piece that is listed already: put them on that listing"
                style={ghost(reshootOpen ? { borderColor: C.blue, color: C.blue } : {})}>Reshoot of…</button>
              <button disabled={busy} onClick={onSkip} style={ghost()}>Skip</button>
            </> : <>
              {status === "approved" && <button disabled={writing} onClick={onWrite} style={btn(d.written_at ? C.card : C.ink, d.written_at ? C.ink : "#fff", { flex: 1, opacity: writing ? .6 : 1, border: d.written_at ? `1px solid ${C.border}` : "none" })}>
                {writing ? "Writing…" : d.written_at ? "✍️ Write again" : "✍️ Write listing"}</button>}
              {status === "approved" && <button onClick={onOpenListings} style={ghost()}>Listing Manager</button>}
              <button onClick={onReopen} style={ghost()}>Reopen</button>
            </>}
          </div>
          {open && reshootOpen && <ReshootPanel g={g} d={d} who={who} photos={orderedPhotos(g, d)}
            onClose={() => setReshootOpen(false)} onDone={r => { setReshootOpen(false); onReshot?.(r); }} />}
          {reshot && (
            <div style={{ fontSize: 12, color: C.ink, background: C.blueBg, borderRadius: 8, padding: "6px 9px", lineHeight: 1.45 }}>
              <div style={{ fontWeight: 700 }}>✓ Its photos went onto “{d.reshoot_title || "another listing"}”</div>
              <div style={{ color: C.inkMid }}>
                {/^\d+$/.test(String(d.reshoot_of)) ? <a href={`https://www.etsy.com/listing/${d.reshoot_of}`} target="_blank" rel="noreferrer" style={{ color: C.blue }}>See it on Etsy</a> : "In Listing Manager"}
                {d.reshoot_by ? ` · ${d.reshoot_by}` : ""}{d.reshoot_at ? ` · ${new Date(d.reshoot_at).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}` : ""}
              </div>
              <div style={{ color: C.inkFaint }}>No new listing was made from this piece.</div>
            </div>
          )}
          {status === "approved" && d.written_at && !writing && (
            <div style={{ fontSize: 12, color: C.ink, background: C.greenBg, borderRadius: 8, padding: "6px 9px", lineHeight: 1.45 }}>
              <div style={{ fontWeight: 700 }}>✓ {d.written_title}</div>
              {d.written_price && <div style={{ color: C.inkMid }}>{d.written_price}{d.written_rate ? ` · converted at ₹${d.written_rate}/$ (live)` : ""}</div>}
              {d.write_note && <div style={{ color: C.inkMid }}>AI: {d.write_note}</div>}
              {d.write_ebay && <div style={{ color: C.inkMid }}>The note says eBay: publish it there from Listing Manager.</div>}
              <div style={{ color: C.inkFaint }}>In Listing Manager as a draft. Nothing is published.</div>
            </div>
          )}
          {status === "approved" && d.write_error && !writing && <div style={{ fontSize: 12, color: C.red }}>{d.write_error}</div>}
          {status === "approved" && d.approved_by && <div style={{ fontSize: 11, color: C.inkFaint }}>Approved by {d.approved_by}{d.approved_at ? ` · ${new Date(d.approved_at).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}` : ""}</div>}
        </div>
      </div>
    </div>
  );
}
const mini = { background: "transparent", border: "none", cursor: "pointer", fontSize: 13, color: C.inkFaint, padding: "0 4px", fontFamily: "inherit" };
