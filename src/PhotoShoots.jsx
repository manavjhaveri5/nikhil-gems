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

   The piece card now follows Listing Manager's order (Sir, 17 Dec 2026; the
   steps are in src/PiecePanel.jsx): AI says what the piece is and the person
   confirms it, its stock card is linked or made (and its gaps filled), size
   and weight. One button, "Start listing", approves the piece, writes its
   listing and opens Listing Manager's own steps (where, the piece, price,
   publish) as a popup here, so the price and the places are set there and
   nowhere else, and nobody leaves Photos.
   The Team Board card is no longer asked for.

   Each piece gets a note (what used to go in the folder name; it can be the
   Telegram line, "Amethyst sphere 60mm $45 box A12", for step 2 to read),
   exact or repeatable, and optionally its stock card and Team Board card.
   Approve makes a listing draft in Listing Manager with the photos (cover
   first) and the video. Nothing is sent to Etsy, eBay or the shops. Store and
   media: src/photoShoots.js. */
import React, { useState, useEffect, useRef, useCallback, useMemo, Suspense } from "react";
import { C, FI } from "./ui.jsx";
import { mob, uid, loadK, upsertItemK, deleteItemK, DEMO_MODE } from "./utils.js";
import { KEYS } from "./constants.js";
import { markStockFromListing } from "./stockMarks.js";
import {
  listShoots, getShoot, getGroups, getListingRow, saveShoot, saveGroup, groupsOf, groupId, kindOf, sortChosen, orderFiles,
  findLiveClips, processFile, warmVideo, splitByFolders, deleteShoot, listingFromGroup, orderedPhotos, isPublished, mergeWritten, measuresOf, isRound, missingForExact, LISTINGS_KEY,
} from "./photoShoots.js";
import ReshootPanel, { reshootSaid } from "./ReshootPanel.jsx";
import { useShootSort, SortReview } from "./ShootSort.jsx";
import { isZip, expandZips, droppedFiles } from "./zipFiles.js";
import { NameStep, missingToList, stockCostPerUnit } from "./PiecePanel.jsx";
import { aiNames } from "./shootAi.js";
import { CHANNELS, linkOf } from "./listingChannels.js";
import { captionFor, stampPhoto } from "./autoCaption.js";
import StartSteps from "./StartSteps.jsx";
// Listing Manager's own form and steps, opened over Photos (its "embed" mode). Loaded only when first needed.
const ListingPopup = React.lazy(() => import("./ListingManagerApp.jsx"));
const PhotoEditor = React.lazy(() => import("./PhotoEditor.jsx"));
// A photo as it goes on the listing: its edited copy (the piece's edits) when it has one.
const shownUrl = (f, d) => d?.edits?.[f.id] || f.url;

const VideoEditor = React.lazy(() => import("./VideoEditor.jsx"));
const BOARD_KEY = "ng-team-board-v1";
const WORKERS = 2;
// On a phone three photos fill a row of the card (card padding 10 + page padding, two 14px split gaps between them).
const TH = mob ? Math.max(84, Math.min(124, Math.floor((Math.min(window.innerWidth, 520) - 46 - 28) / 3))) : 112;

const fmtDay = d => d ? new Date(d).toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short" }) : "";
// The same typeface as Listing Manager (Sir, 17 Dec 2026): Photos is one flow with it now.
const FONT = "'Figtree',system-ui,sans-serif";
const btn = (bg, color, extra = {}) => ({ background: bg, color, border: "none", borderRadius: mob ? 11 : 8, padding: mob ? "13px 16px" : "8px 14px", fontSize: mob ? 15 : 13, fontWeight: 700, cursor: "pointer", fontFamily: "inherit", ...extra });
const ghost = (extra = {}) => ({ background: "transparent", color: C.inkMid, border: `1px solid ${C.border}`, borderRadius: mob ? 11 : 8, padding: mob ? "11px 14px" : "6px 11px", fontSize: mob ? 14 : 12, fontWeight: 600, cursor: "pointer", fontFamily: "inherit", ...extra });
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
  /* Delete a shoot (Sir, 18 Dec 2026): asked twice, and only the shoot leaves
     the list. Its row is marked removed, not erased; the listings made from it
     and every photo stay exactly where they are, since listings use those photos. */
  const [delAsk, setDelAsk] = useState("");
  const [delBusy, setDelBusy] = useState(false);
  const removeShoot = async s => {
    setDelBusy(true);
    try { await deleteShoot(s.id, who); setShoots(list => (list || []).filter(x => x.id !== s.id)); setDelAsk(""); }
    catch (e) { setListErr(`Couldn't delete it: ${e.message || e}`); }
    setDelBusy(false);
  };

  const refresh = useCallback(() => listShoots().then(s => { setShoots(s); setListErr(""); }).catch(e => setListErr(e.message)), []);
  useEffect(() => { refresh(); }, [refresh]);

  const startNew = files => {
    const list = [...(files || [])].filter(f => kindOf(f) || isZip(f));   // a zip is opened once the shoot is (src/zipFiles.js)
    if (!list.length) return;
    pendingFiles.current = list;
    setOpenId(`new-${uid()}`);
  };

  if (openId) return (
    <ShootView key={openId} id={openId} who={who} isAdmin={isAdmin} initialFiles={pendingFiles.current}
      onBack={() => { pendingFiles.current = null; setOpenId(""); refresh(); }} onOpenModule={onOpenModule} currentUser={currentUser} />
  );

  return (
    <div style={{ minHeight: "100vh", background: C.bg, fontFamily: FONT }}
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
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontSize: 14, fontWeight: 700, color: C.ink }}>{s.title || fmtDay(s.created_at)}</div>
                  <div style={{ fontSize: 12, color: C.inkMid, marginTop: 3 }}>{s.photos || 0} photos · {s.videos || 0} videos · {s.groups || 0} pieces</div>
                  <div style={{ fontSize: 12, marginTop: 5, fontWeight: 700, color: s.status === "uploading" ? C.blue : left ? C.amber : C.green }}>
                    {s.status === "uploading" ? "Upload not finished" : s.status === "done" ? `Done · ${s.approved || 0} drafts` : left ? `${left} to approve · ${s.approved || 0} approved` : `${s.approved || 0} approved`}
                  </div>
                  {delAsk === s.id && (
                    <div onClick={e => e.stopPropagation()} style={{ marginTop: 8, background: C.redBg, border: `1px solid ${C.red}`, borderRadius: 9, padding: "8px 10px" }}>
                      <div style={{ fontSize: 12.5, color: C.ink, lineHeight: 1.4 }}>Delete this shoot{(s.approved || 0) > 0 ? ` (${s.approved} approved)` : ""}? It leaves this list. Listings already made from it keep their photos.</div>
                      <div style={{ display: "flex", gap: 6, marginTop: 7 }}>
                        <button disabled={delBusy} onClick={() => removeShoot(s)} style={btn(C.red, "#fff", { padding: "8px 14px", fontSize: 13, opacity: delBusy ? .6 : 1 })}>{delBusy ? "Deleting…" : "Yes, delete"}</button>
                        <button disabled={delBusy} onClick={() => setDelAsk("")} style={ghost({ padding: "8px 14px", fontSize: 13 })}>Keep it</button>
                      </div>
                    </div>
                  )}
                </div>
                {delAsk !== s.id && <button onClick={e => { e.stopPropagation(); setDelAsk(s.id); }} title="Delete this shoot" aria-label="Delete this shoot"
                  style={{ alignSelf: "flex-start", background: "none", border: "none", cursor: "pointer", color: C.inkFaint, fontSize: 16, padding: "4px 6px", minWidth: 32, minHeight: 32, fontFamily: "inherit" }}>🗑</button>}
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
    <div style={{ position: "sticky", top: 0, zIndex: 20, background: C.surface, borderBottom: `1px solid ${C.border}`, padding: mob ? "10px 12px" : "12px 24px", display: "flex", alignItems: "center", gap: mob ? 8 : 12, flexWrap: mob ? "wrap" : "nowrap" }}>
      <button onClick={onBack || onHome} style={ghost()}>{onBack ? "← Shoots" : "← Home"}</button>
      <div style={{ minWidth: 0, flex: 1 }}>
        <div style={{ fontSize: 16, fontWeight: 800, color: C.ink, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{title}</div>
        {sub && <div style={{ fontSize: 12, color: C.inkFaint }}>{sub}</div>}
      </div>
      {/* On a phone the buttons take their own row, so the title and its line aren't squeezed. */}
      {right && mob ? <div style={{ flexBasis: "100%", display: "flex", justifyContent: "flex-end" }}>{right}</div> : right}
    </div>
  );
}

/* ── One shoot ────────────────────────────────────────────────────────────── */
function ShootView({ id, who, isAdmin, initialFiles, onBack, onOpenModule, currentUser }) {
  const isNew = id.startsWith("new-");
  const [shoot, setShootState] = useState(null);
  const shootRef = useRef(null);
  const [details, setDetails] = useState({});
  const detailsRef = useRef({});   // the same, readable at once after a save (see setDetail)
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
  const stopRef = useRef(false);   // Cancel on the upload bar: no new file is started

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
        detailsRef.current = Object.fromEntries(gs.map(g => [g.id, g]));
        setDetails(detailsRef.current);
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
    const ticks = {};
    stopRef.current = false;
    /* Dropped as folders, one per piece: the folders are the pieces, as the files
       come in and not only at the end, so there is nothing to sort or number.
       Never once a piece has been approved or split by hand. */
    const byFolders = (s, last = false) => {
      const untouched = !Object.values(s.groupStatus || {}).some(x => x && x !== "suggested") && (s.sorted?.how?.folders || !s.sort_ok || (!(s.breaks || []).length && !(s.seps || []).length && !s.sorted));
      const f = untouched ? splitByFolders(s) : null;
      return f ? { ...s, files: f.files, breaks: f.breaks, seps: [], folder_notes: f.notes, sort_ok: true, sorted: { at: s.sorted?.at || new Date().toISOString(), how: { folders: f.n }, n: f.n } } : s;
    };
    const work = async slot => {
      while (next < todo.length && !stopRef.current) {
        const f = todo[next++];
        try {
          const rec = await processFile(shootRef.current.id, f, {
            // A few updates a second: every one redraws the screen, and two uploads tick many times a second.
            onStep: (step, p) => {
              const last = ticks[slot] || {}, t = Date.now();
              if (last.name === f.name && last.step === step && t - last.t < 400 && !(p >= 1)) return;
              ticks[slot] = { name: f.name, step, t };
              setJob(j => j && ({ ...j, now: { ...j.now, [slot]: { name: f.name, step, p } } }));
            },
          });
          mutate(s => byFolders({ ...s, files: orderFiles([...(s.files || []), rec]) }));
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
    mutate(s => ({ ...byFolders(s, true), status: "review" }), { now: true });
    if (stopRef.current) setJob(j => j && ({ ...j, stopped: true }));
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
  /* A piece keeps the same object while nothing about it changed, so its card
     isn't drawn again every time something else on the screen moves. */
  const lastGroups = useRef([]);
  const groups = useMemo(() => {
    const old = new Map(lastGroups.current.map(g => [g.id, g]));
    const out = (shoot ? groupsOf(shoot) : []).map(g => { const o = old.get(g.id); return o && o.n === g.n && o.files.length === g.files.length && o.files.every((f, i) => f === g.files[i]) ? o : g; });
    lastGroups.current = out;
    return out;
  }, [shoot]);
  const groupsRef = useRef(groups); groupsRef.current = groups;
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
  /* A piece is named after its first shot, so leaving that shot out (or
     splitting there) gives it a new id. Its details (what it is, size,
     weight, order) go with it to the new id instead of being lost (Sir 21 Dec
     2026: "i cant delete photos" - every × on the cover wiped the piece). */
  const carryFrom = fileId => {
    const g = groupsRef.current.find(x => x.first === fileId);
    const old = g && detailsRef.current[g.id];
    if (!g || !old || g.files.length < 2) return;
    const first = g.files[1].id, id = groupId(shootRef.current.id, first);
    if (detailsRef.current[id]) return;
    const { id: _i, first: _f, updated_at: _u, ...keep } = old;
    setDetail({ id, first }, { ...keep, photo_order: (old.photo_order || []).filter(x => x !== fileId), cover_id: old.cover_id === fileId ? "" : old.cover_id });
  };
  const toggleSep = fileId => guard([fileId]) && (carryFrom(fileId), true) && mutate(s => {
    const seps = new Set(s.seps || []); seps.has(fileId) ? seps.delete(fileId) : seps.add(fileId);
    return { ...s, seps: [...seps], breaks: (s.breaks || []).filter(x => x !== fileId) };
  });
  const setUnused = (fileId, on) => guard([fileId]) && (on && carryFrom(fileId), true) && mutate(s => ({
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
    /* From the ref, not this render's copy: approving and then writing the
       listing saves twice in one go, and the second save must build on the
       first (it used to put the piece back to "to approve"). */
    const cur = detailsRef.current[g.id] || details[g.id] || { id: g.id, shoot_id: shoot.id, first: g.first, status: "suggested", type: "unique", qty: 1, note: "" };
    const next = { ...cur, ...patch };
    detailsRef.current = { ...detailsRef.current, [g.id]: next };
    setDetails(d => ({ ...d, [g.id]: next }));
    clearTimeout(detailTimers.current[g.id]);
    const write = () => saveGroup(next).catch(e => setErr(`Not saved: ${e.message}`));
    if (debounce) detailTimers.current[g.id] = setTimeout(write, 900); else write();
    return next;
  };

  /* A stock card made here, or a linked one's gaps filled (cost price, vendor,
     where it is kept). The same card Inventory keeps: src/ListingManagerApp.jsx
     makes them this way from the Renew tab. */
  const saveStock = async (g, f, editId) => {
    const list = stock || [], at = new Date().toISOString(), clean = v => String(v ?? "").trim();
    // The form is Listing Manager's (src/PiecePanel.jsx): a price per unit or per kilo, kept on the card per its first unit.
    const cost = f => { const c = stockCostPerUnit(f); return c ? String(c) : ""; };
    let card;
    if (editId) {
      const was = list.find(x => x.id === editId);
      if (!was) throw new Error("that stock card no longer exists");
      card = { ...was, updatedAt: at };
      // The card itself edited from the piece (its Edit button): what was typed replaces what was there.
      if (f._edit) Object.assign(card, { material: clean(f.material) || was.material, shape: clean(f.shape), qty: clean(f.qty) || was.qty, unit: f.unit || was.unit || "pcs",
        qty2: clean(f.qty2), unit2: f.unit2 || was.unit2 || "kg", location: clean(f.location), costPrice: cost(f), vendor: clean(f.vendor), vendorId: f.vendorId || (clean(f.vendor) === clean(was.vendor) ? was.vendorId || "" : ""),
        sku: clean(f.sku) || was.sku || "" });
      else for (const k of ["costPrice", "vendor", "location"]) if (clean(f[k]) && !clean(was[k])) card[k] = k === "costPrice" ? clean(f[k]).replace(/[^\d.]/g, "") : clean(f[k]);
    } else {
      if (!clean(f.material)) throw new Error("type the stone's name");
      const three = v => String(v || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 3).padEnd(3, "X");
      const prefix = `${three(f.material)}-${three(f.shape)}`;
      const d = details[g.id] || {}, photo = orderedPhotos(g, d)[0]?.url || "";
      card = {
        id: uid(), material: clean(f.material), shape: clean(f.shape), origin: "", size: measuresOf(d).size || "", grade: "", hsn: "7103",
        qty: clean(f.qty) || "1", unit: f.unit || "pcs", qty2: clean(f.qty2), unit2: f.unit2 || "kg", weightGm: clean(d.weight_g), costPrice: cost(f), listPrice: "",
        location: clean(f.location), market: [], productType: "", photographed: !!photo, postedShopify: false, postedWix: false, postedEtsy: false,
        photo, photos: photo ? [photo] : [], video: "", notes: [`Made in Photos from shoot ${shoot.title}, piece ${g.n}`, +f.price && f.per === "unit2" && f.qty2 ? `Bought at ₹${f.price}/${f.unit2 || "kg"}` : ""].filter(Boolean).join(" · "), addedDate: at.slice(0, 10), source: "photo-shoot",
        sku: clean(f.sku) || `${prefix}-${String(list.filter(x => String(x.sku || "").startsWith(prefix)).length + 1).padStart(3, "0")}`,
        vendor: clean(f.vendor), vendorId: f.vendorId || "", region: "India", files: [], createdAt: at, updatedAt: at,
      };
    }
    const next = await upsertItemK(KEYS.stock, card, { prepend: !editId });
    const all = Array.isArray(next) && next.length ? next.filter(x => x && !x.soldDate) : editId ? list.map(x => x.id === card.id ? card : x) : [card, ...list];
    setStock(all);
    if (Array.isArray(next) && next.length) window.dispatchEvent(new CustomEvent("ng-stock-updated", { detail: next }));
    return card;
  };

  /* What each open piece is, said by AI in one line for the person to confirm
     (src/shootAi.js). Once, when the numbering has just been approved; the
     header's button asks again for any piece still without a line. */
  const [naming, setNaming] = useState(false);
  const namedOnce = useRef(false);
  const unnamed = () => groups.filter(g => statusOf(g) === "suggested" && !String(details[g.id]?.note || "").trim() && g.files.some(f => f.kind === "photo"));
  const nameThem = async () => {
    const todo = unnamed();
    if (!todo.length || naming) return;
    setNaming(true);
    try {
      const names = await aiNames(todo.map(g => ({ n: g.n, cover: orderedPhotos(g, details[g.id] || {})[0] || g.files[0] })));
      let n = 0;
      // A line typed while AI was looking stays.
      for (const g of todo) if (names[g.n] && !String(detailsRef.current[g.id]?.note || "").trim()) { setDetail(g, { note: names[g.n], note_ai: true, note_ok: false }); n++; }
      flash(`AI named ${n} piece${n === 1 ? "" : "s"}: check each line and press ✓ Right.`);
    } catch (e) { if (!/not run in the demo/.test(e.message)) flash(`AI couldn't name the pieces (${String(e.message).slice(0, 80)}). Type them, or try "Name the pieces".`); }
    finally { setNaming(false); }
  };
  /* AI names the pieces by itself (Sir, 18 Dec 2026: it shouldn't wait for a
     click): every piece that has no line yet, once the sort is settled and no
     upload is running. It used to run once a shoot, so pieces added later
     stayed blank. Each piece is asked about once (name_tried), so a piece AI
     couldn't name isn't paid for again on every visit; the button still asks.
     A piece about to take its folder's name is left to that. */
  const nameAsked = useRef(new Set());
  useEffect(() => {
    if (!shoot || sort.active || !shoot.sort_ok || shoot.status === "done" || shoot.status === "uploading" || (job && !job.finished) || naming || !groups.length) return;
    const tried = new Set(shoot.name_tried || []);
    const todo = unnamed().filter(g => !tried.has(g.id) && !nameAsked.current.has(g.id) && !(shoot.folder_notes?.[g.first] && !details[g.id]?.folder_named));
    if (!todo.length) return;
    todo.forEach(g => nameAsked.current.add(g.id));
    mutate(x => ({ ...x, named_at: x.named_at || new Date().toISOString(), name_tried: [...new Set([...(x.name_tried || []), ...todo.map(g => g.id)])].slice(-400) }), { now: true });
    nameThem();
  }, [shoot, sort.active, groups, details, job, naming]); // eslint-disable-line react-hooks/exhaustive-deps

  /* Start listing (Sir, 17 Dec 2026): one press. The piece is approved, its
     listing written, and Listing Manager's own steps open here over Photos,
     with the usual places ticked: an exact piece goes on Earth Editions and
     the Atyahara Etsy shop; a repeatable one on Earth Editions, the
     EarthEditions Etsy shop and wholesale. */
  const [listingFor, setListingFor] = useState(null);   // { id, pick, n, gid, merge? }: stays mounted, id "" while closed
  const listingForRef = useRef(null); listingForRef.current = listingFor;
  /* Start listing opens on two steps of its own (src/StartSteps.jsx): is it
     already listed, then its size and weight. Only then is a listing made. */
  const [pre, setPre] = useState(null);   // { gid, busy }
  /* An exact piece is never listed without its video (Sir, 18 Dec 2026): the
     buyer of a one-off stone wants to see it turn. Said on the card too. */
  const noVideo = (g, d) => (d.type || "unique") === "unique" && !d.video_url && !d.video_waived && !g.files.some(f => f.kind === "video");
  /* The piece's own "Upload video": the clip goes straight into this piece,
     after its last shot (its place kept in seq, as a moved piece's is). */
  const [videoBusy, setVideoBusy] = useState("");
  const addVideoTo = async (g, file) => {
    if (!file || videoBusy) return;
    if (kindOf(file) !== "video") { flash("That isn't a video."); return; }
    setVideoBusy(g.id);
    try {
      const rec = await processFile(shootRef.current.id, file, { onStep: (step, p) => setVideoBusy(`${g.id}|${step}${p ? ` ${Math.round(p * 100)}%` : "…"}`) });
      const lastId = g.files[g.files.length - 1].id;
      mutate(s => {
        const files = s.files || [], at = files.findIndex(f => f.id === lastId), anchor = files[at];
        if (at < 0) return { ...s, files: orderFiles([...files, rec]) };
        const put = { ...rec, seq0: rec.seq ?? null, seq: typeof anchor.seq === "number" ? anchor.seq + .00005 : rec.seq };
        // The piece ended at its last shot; it now ends at the video.
        const breaks = (s.breaks || []).map(x => x === lastId ? put.id : x);
        return { ...s, files: [...files.slice(0, at + 1), put, ...files.slice(at + 1)], breaks };
      }, { now: true });
      flash(`Video added to piece ${g.n}.`);
    } catch (e) { flash(`The video didn't upload: ${e.message || e}`); }
    setVideoBusy("");
  };
  /* The piece's own "Add photos" (Sir 21 Dec 2026: "if i want to add more
     photos how can i"): the shots go into this piece after its last one. On
     a listed piece they are stamped and sent to every place it is on (the
     photo resend, never a publish); on a draft they go into the draft. */
  const addPhotosTo = async (g, list) => {
    const files = [...list].filter(f => ["image", "heic"].includes(kindOf(f)));
    if (!files.length || videoBusy) { if (!files.length) flash("Those aren't photos."); return; }
    setVideoBusy(g.id);
    const added = [];
    try {
      for (let i = 0; i < files.length; i++) {
        const rec = await processFile(shootRef.current.id, files[i], { onStep: (step, p) => setVideoBusy(`${g.id}|photo ${i + 1}/${files.length} ${step}${p ? ` ${Math.round(p * 100)}%` : "…"}`) });
        added.push(rec);
      }
    } catch (e) { flash(`A photo didn't upload: ${e.message || e}`); }
    if (added.length) {
      const lastId = g.files[g.files.length - 1].id;
      mutate(s => {
        const all = s.files || [], at = all.findIndex(f => f.id === lastId), anchor = all[at];
        if (at < 0) return { ...s, files: orderFiles([...all, ...added]) };
        const base = typeof anchor.seq === "number" ? anchor.seq : null;
        const put = added.map((rec, k) => ({ ...rec, seq0: rec.seq ?? null, seq: base != null ? base + .00001 * (k + 1) : rec.seq }));
        const breaks = (s.breaks || []).map(x => x === lastId ? put[put.length - 1].id : x);
        return { ...s, files: [...all.slice(0, at + 1), ...put, ...all.slice(at + 1)], breaks };
      }, { now: true });
      const d0 = detailsRef.current[g.id] || {};
      setDetail(g, { added_photos: [...new Set([...(d0.added_photos || []), ...added.map(r => r.id)])] });
      flash(`${added.length} photo${added.length > 1 ? "s" : ""} added to piece ${g.n}.`);
      // Once the card has the new shots: into its draft, or out to where it is listed.
      setTimeout(() => {
        const fresh = groupsRef.current.find(x => x.id === g.id) || g, d = detailsRef.current[g.id] || {};
        if (statusOf(fresh) !== "approved" || !d.listing_id) return;
        ensureStamps(fresh, d).then(n => syncListing(fresh, n || d, { order: true })).catch(() => syncListing(fresh, d, { order: true }));
      }, 800);
    }
    setVideoBusy("");
  };
  const startListing = async g => {
    const d = detailsRef.current[g.id] || details[g.id] || {};
    if (noVideo(g, d)) { flash(`Exact piece ${g.n} has no video. Add its video before listing it.`); window.alert(`Piece ${g.n} has no video.\n\nAn exact piece can't be listed without one. Press "Upload video" on the piece, then list it.`); return false; }
    if (statusOf(g) === "approved" && d.listing_id) return openListing(g);
    const need = missingToList(d);
    if (need.length) { setDetail(g, { show_missing: true }); flash(`Piece ${g.n} still needs ${need.join(", ").replace(/, ([^,]*)$/, " and $1")}.`); return false; }
    loadStock(); loadListings();
    setPre({ gid: g.id, busy: false });
    return true;
  };
  // Found out later that an approved or listed piece is one we list already: the same first step, by itself.
  const linkLater = g => { loadStock(); loadListings(); setPre({ gid: g.id, busy: false, only: true }); };
  /* It is an Etsy listing the ERP holds no copy of (an expired one, usually):
     there is no listing here to open the steps on, so its photos go straight
     to Etsy through the Reshoot panel, opened on that listing. */
  const [reshootFor, setReshootFor] = useState(null);   // { gid, target }
  const reshotLater = async (g, r) => {
    const d = detailsRef.current[g.id] || {};
    let dropped = false;
    if (d.listing_id && d.listing_id !== r.target.listing?.id) {
      const own = await getListingRow(d.listing_id).catch(() => null);
      if (own && !isPublished(own)) { await deleteItemK(LISTINGS_KEY, d.listing_id).catch(() => {}); dropped = true; }
      else if (own) takeDown(d.listing_id);
    }
    reshot(g, r);
    setDetail(g, { merged: true, ...(dropped ? { listing_id: "", written_at: "" } : {}) });
  };
  const startNew = async (g, patch) => {
    if (Object.keys(patch || {}).length) setDetail(g, patch);
    setPre(p => p && { ...p, busy: true });
    try { await openListing(g); } finally { setPre(null); }
  };
  const openListing = async g => {
    let d = detailsRef.current[g.id] || details[g.id] || {};
    if (statusOf(g) !== "approved" || !d.listing_id) {
      d = await approve(g);
      if (!d?.listing_id) return false;
    } else if (!(d.listed || []).length && !stampsDone(g, d)) {
      setBusyGroup(g.id);
      try { d = await ensureStamps(g, d); await syncListing(g, d); } catch { /* goes up as shot */ } finally { setBusyGroup(""); }
    }
    setListingFor(x => ({ id: d.listing_id, gid: g.id, n: (x?.n || 0) + 1, pick: d.type === "repeatable" ? ["store", "etsy_ee", "trade"] : ["store", "etsy"] }));
    return true;
  };
  /* The piece is one we list already ("It's this one" on its stock card's
     list): the listing steps open here on that listing, on two pages of their
     own (src/MergeSteps.jsx): which photos and video stay, then Update. Its
     price and words are kept, and what it lacks (size, weight, stock card,
     place) comes from the piece. New photos take that listing's own line
     ("EXACT…" or "SIMILAR PIECE SHOWN"). */
  /* The listing made for a piece alone, once the piece has gone onto another
     listing, is a second copy: Listing Manager (mounted here as the popup)
     takes it off every place it is on and deletes it. */
  const takeDown = id => setListingFor(x => ({ ...(x || { id: "", gid: "", n: 0, pick: null }), removeDup: { id } }));
  const dupRemoved = (id, r) => {
    const g = groups.find(x => detailsRef.current[x.id]?.listing_id === id);
    if (!g) return;
    if (r.ok) { setDetail(g, { listing_id: "", listed: [], written_at: "" }); setAllListings(a => Array.isArray(a) ? a.filter(x => x.id !== id) : a); flash(`Piece ${g.n}: its second listing is taken down. Only the one it was merged into remains.`); }
    else flash(`Piece ${g.n}: its second listing is still up (${r.failed.join("; ")}). Take it down in Listing Manager.`);
  };
  // The listing a piece was merged into, opened in the steps: to put it on Earth Editions, change its price, publish.
  const openMerged = g => { const id = (detailsRef.current[g.id] || {}).reshoot_listing_id; if (id) setListingFor(x => ({ id, gid: g.id, n: (x?.n || 0) + 1, pick: ["store"] })); };
  const mergeInto = async (g, l, saved = null) => {
    let d = detailsRef.current[g.id] || details[g.id] || {};
    const type = l.type === "repeatable" ? "repeatable" : "unique";
    setBusyGroup(g.id);
    try { d = (await ensureStamps(g, { ...d, type })) || d; } catch { /* they go on as shot */ } finally { setBusyGroup(""); }
    const text = captionFor(type), m = measuresOf(d);
    const photos = orderedPhotos(g, d).map(f => (stampOk(f, d, text) ? { url: d.stamps[f.id].url, original: f.url } : shownUrl(f, d) !== f.url ? { url: shownUrl(f, d), original: f.url } : { url: f.url }));
    const videos = [...new Set([d.video_url, ...g.files.filter(f => f.kind === "video").map(f => f.url)].filter(Boolean))];
    setListingFor(x => ({ id: l.id, gid: g.id, n: (x?.n || 0) + 1, pick: null,
      merge: { n: g.n, photos, videos, size: m.size || "", weight: m.weight || "", width: m.width || "", height: m.height || "", depth: m.depth || "", dim_unit: m.unit,
        linked_stock_id: d.stock_id || "", officeLocation: d.stock_location || "", stock_label: d.stock_label || "", draft: !!d.listing_id && d.listing_id !== l.id && !(d.listed || []).length,
        dupOn: d.listing_id && d.listing_id !== l.id ? (d.listed || []).map(x => x.label) : [],
        // Save & close: the ticks are kept on the piece, and the card offers to carry on.
        saved, onPark: mg => { setDetail(g, { merge_draft: { listing_id: l.id, title: l.title || "", mg, at: new Date().toISOString() } }); flash(`Piece ${g.n}: saved. "Continue" on its card picks it up where you stopped.`); } } }));
  };
  /* The listing took it. The piece is set aside the way a reshoot is, saying
     where it went, and the draft made for it alone (if it had been approved,
     and went nowhere) is taken away so there aren't two. */
  // A merge saved half done: opened again on the same listing with the same ticks.
  const continueMerge = async g => {
    const md = (detailsRef.current[g.id] || {}).merge_draft;
    if (!md?.listing_id) return;
    const l = await getListingRow(md.listing_id).catch(() => null);
    if (!l) { setDetail(g, { merge_draft: null }); flash("That listing is no longer there: start the piece again."); return; }
    mergeInto(g, l, md.mg || null);
  };
  const mergedInto = async l => {
    const g = groups.find(x => x.id === listingForRef.current?.gid);
    if (!g) return;
    const d = detailsRef.current[g.id] || {};
    const etsyId = String(l.platforms?.etsy?.listing_id || l.platforms?.etsy_ee?.listing_id || "");
    let dropped = false;
    if (d.listing_id && d.listing_id !== l.id) {
      const own = await getListingRow(d.listing_id).catch(() => null);
      if (own && !isPublished(own)) { await deleteItemK(LISTINGS_KEY, d.listing_id).catch(() => {}); dropped = true; }
      else if (own) takeDown(d.listing_id);
    }
    setDetail(g, { status: "skipped", reshoot_of: etsyId || l.id, reshoot_listing_id: l.id, reshoot_title: l.title || "", reshoot_by: who, reshoot_at: new Date().toISOString(),
      merged: true, merge_draft: null, file_ids: g.files.map(f => f.id), ...(dropped ? { listing_id: "", written_at: "" } : {}) });
    mutate(s => ({ ...s, groupStatus: { ...(s.groupStatus || {}), [g.id]: "skipped" } }), { now: true });
    setAllListings(a => Array.isArray(a) ? a.filter(x => !(dropped && x.id === d.listing_id)).map(x => (x.id === l.id ? l : x)) : a);
    flash(`Piece ${g.n} is now part of “${String(l.title || "that listing").slice(0, 60)}”${dropped ? ": its own draft is taken away" : ""}.`);
  };

  /* "EXACT PIECE SHOWN" (or SIMILAR, for a repeatable) written into every
     photo of a piece as it is listed: src/autoCaption.js. Kept on the piece
     as stamps { fileId: { url, text } }, made once a photo and once a wording,
     and started in the background with the written listing so Start listing
     doesn't wait on it. A photo that can't be stamped goes up as shot. */
  const stampJobs = useRef({});
  const stampOk = (f, d, t) => { const st = d.stamps?.[f.id]; return !!st?.url && st.text === t && (st.from || f.url) === shownUrl(f, d); };
  const stampsDone = (g, d) => { const t = captionFor(d.type); return g.files.filter(f => f.kind === "photo").every(f => stampOk(f, d, t)); };
  const ensureStamps = (g, d0) => {
    if (DEMO_MODE && !window.__allowStampInDemo) return Promise.resolve(d0);
    const text = captionFor(d0.type);
    if (stampsDone(g, d0)) return Promise.resolve(d0);
    const key = `${g.id}|${text}`;
    if (stampJobs.current[key]) return stampJobs.current[key];
    const todo = g.files.filter(f => f.kind === "photo" && !stampOk(f, d0, text));
    const job = Promise.all(todo.map(f => { const from = shownUrl(f, d0); return stampPhoto(from, text).then(r => [f.id, { url: r.url, text, dark: r.dark, from }]).catch(() => null); })).then(done => {
      const made = Object.fromEntries(done.filter(Boolean));
      const cur = detailsRef.current[g.id] || d0;
      const next = Object.keys(made).length ? setDetail(g, { stamps: { ...(cur.stamps || {}), ...made } }) : cur;
      if (done.some(x => !x)) flash(`Piece ${g.n}: ${done.filter(x => !x).length} photo${done.filter(x => !x).length === 1 ? "" : "s"} couldn't take the "${text}" line and will go up as shot.`);
      return next;
    }).finally(() => { delete stampJobs.current[key]; });
    stampJobs.current[key] = job;
    return job;
  };
  // The listing's photos: the stamped copy of each where there is one, and which original each came from.
  const listingPhotos = (g, d) => {
    const text = captionFor(d.type), originals = {};
    const images = orderedPhotos(g, d).map(f => {
      const u = shownUrl(f, d);
      if (u !== f.url) originals[u] = f.url;
      if (stampOk(f, d, text)) { originals[d.stamps[f.id].url] = f.url; return d.stamps[f.id].url; }
      return u;
    });
    return { images, originals };
  };
  /* A photo opened from its piece can be edited in Listing Manager's own
     editor (src/PhotoEditor.jsx). The edited copy is kept on the piece
     (edits { fileId: url }); the photo as shot stays, and Reset brings it back. */
  const [editing, setEditing] = useState(null);   // { gid, fid }
  const editOf = f => {
    const g = groups.find(x => x.files.some(y => y.id === f.id));
    const d = g ? (details[g.id] || {}) : {};
    return g && f.kind === "photo" && (statusOf(g) === "suggested" || (statusOf(g) === "approved" && !(d.listed || []).length)) ? g : null;
  };
  const saveEdits = (g, pairs) => {
    const d = detailsRef.current[g.id] || {};
    const edits = { ...(d.edits || {}) };
    for (const [fid, u] of pairs) { const f = g.files.find(x => x.id === fid); if (!f) continue; if (!u || u === f.url) delete edits[fid]; else edits[fid] = u; }
    const next = setDetail(g, { edits });
    if (statusOf(g) === "approved") ensureStamps(g, next).then(n => syncListing(g, n || next)).catch(() => syncListing(g, next));
  };

  /* A change made on an approved piece's card (its cover, the order of its
     photos, its stock card) goes into its listing draft too. Once the listing
     is on a marketplace it is left alone: that is changed in the listing. */
  /* A listed piece's photos put in a new order on its card (drag, or ◀ ★ ▶;
     Sir 20 Dec 2026: "allow me to drag and change cover"). Four seconds after
     the last move the listing takes the order and Listing Manager (mounted
     here) sends the photos again to every place it is on. The listing's own
     copies (stamped) are reordered, matched to the shots by original_images. */
  const orderTimers = useRef({});
  const queueOrder = g => {
    clearTimeout(orderTimers.current[g.id]);
    orderTimers.current[g.id] = setTimeout(() => { delete orderTimers.current[g.id]; pushOrder(groupsRef.current.find(x => x.id === g.id) || g).catch(e => setErr(`Piece ${g.n}: the new photo order wasn't sent (${e.message || e})`)); }, 4000);
  };
  const pushOrder = async g => {
    const d = detailsRef.current[g.id] || {};
    const prior = d.listing_id ? await getListingRow(d.listing_id) : null;
    if (!prior || !Array.isArray(prior.images)) return;
    const ph = listingPhotos(g, d);
    const origOf = u => prior.original_images?.[u] || ph.originals[u] || u;
    const used = new Set(), images = [];
    const addedIds = new Set(d.added_photos || []), addedUrls = new Set(g.files.filter(f => addedIds.has(f.id)).map(f => f.url));
    for (const u of ph.images) {
      const hit = prior.images.find(p => !used.has(p) && (p === u || origOf(p) === origOf(u)));
      if (hit) { used.add(hit); images.push(hit); }
      // A photo added on the card ("Add photos") joins the listing in its place.
      else if (addedUrls.has(origOf(u))) images.push(u);
    }
    for (const p of prior.images) if (!used.has(p)) images.push(p);   // photos the listing has that aren't from this shoot keep their place at the end
    if (JSON.stringify(images) === JSON.stringify(prior.images)) return;
    flash(`Piece ${g.n}: sending the new photo order…`);
    setListingFor(x => ({ ...(x || { id: "", gid: "", n: 0, pick: null }), photoOrder: { id: d.listing_id, images, n: Date.now() } }));
  };
  const photosSent = (id, r) => {
    const g = groups.find(x => detailsRef.current[x.id]?.listing_id === id);
    if (g) { flash(r.ok ? `Piece ${g.n}: new photo order is live everywhere it's listed.` : `Piece ${g.n}: new order saved, but ${r.failed.join("; ")}`); checkListed(g); }
  };
  const syncListing = async (g, d, { order = false } = {}) => {
    if (d?.status !== "approved" || !d.listing_id) return;
    try {
      const prior = await getListingRow(d.listing_id);
      if (!prior) return;
      if (isPublished(prior)) {
        if (order) { queueOrder(g); return; }
        flash("It is already on a marketplace: change this in its listing."); return;
      }
      const ph = listingPhotos(g, d);
      await upsertItemK(LISTINGS_KEY, { ...prior, images: ph.images, original_images: { ...(prior.original_images || {}), ...ph.originals }, linked_stock_id: d.stock_id || "", officeLocation: d.stock_location || "",
        sku: d.stock_sku || prior.sku || "", updated_at: new Date().toISOString() });
    } catch (e) { setErr(`Not saved to its listing: ${e.message}`); }
  };

  /* Where a piece's listing stands on each place, read from the listing
     itself (Sir, 17 Dec 2026: once it is posted the card must say so). Read
     when the steps box closes, a little later too since a publish carries on
     after the box has gone, and when the shoot is opened. */
  const checkListed = async g => {
    const d = detailsRef.current[g.id] || {};
    // A piece that went onto a listing we already had: where that listing is now.
    const mergedTo = statusOf(g) === "skipped" && d.reshoot_listing_id ? d.reshoot_listing_id : "";
    if (!d.listing_id && !mergedTo) return;
    const l = await getListingRow(mergedTo || d.listing_id).catch(() => null);
    if (!l) return;
    /* The piece's stock card is marked from the listing it ended up on: on Etsy /
       eBay, photographed (src/stockMarks.js). The listing's own card too, when a
       merge put the piece onto a listing that belongs to another card. */
    if (d.stock_id) markStockFromListing(l, d.stock_id).catch(() => {});
    if (l.linked_stock_id && l.linked_stock_id !== d.stock_id) markStockFromListing(l).catch(() => {});
    if (mergedTo) {
      const on = CHANNELS.map(c => ({ c, k: linkOf(l, c.key) })).filter(x => x.k.linked)
        .map(({ c, k }) => ({ key: c.key, label: c.key === "etsy_ee" ? "Etsy · EE" : c.label, live: k.status === "active", state: k.status || "", url: k.live || "" }));
      if (JSON.stringify(d.merged_on || []) !== JSON.stringify(on)) setDetail(g, { merged_on: on });
      return;
    }
    const listed = CHANNELS.map(c => ({ c, k: linkOf(l, c.key) })).filter(x => x.k.linked)
      .map(({ c, k }) => ({ key: c.key, label: c.key === "etsy_ee" ? "Etsy · EE" : c.label, live: k.status === "active", url: k.live || "",
        // Its price there, so a listed piece says what it is selling for (Sir, 18 Dec 2026).
        price: listedPrice(l, c, etsySale),
        // Uploaded to Etsy and waiting its turn in the queue: as good as listed, it goes live by itself.
        queued: k.status !== "active" && !!l.platforms?.[c.key]?.queued_at }));
    const was = JSON.stringify(d.listed || []), now = JSON.stringify(listed);
    // The price set on it, and whether Sir has looked at it yet.
    /* Pieces priced before prices waited for him (Sir, 18 Dec 2026: "add them"):
       a recent shoot's priced listing with no check on it yet waits too, shown
       at its Etsy listed price since the sums weren't kept then. */
    const recent = String(shootRef.current?.created_at || "") >= "2026-12-08";
    const pc = l.price_check ? { ...l.price_check, title: l.title || "", weight: l.weight || "" }
      : recent && +l.price_etsy > 0 ? { status: "waiting", legacy: true, listed: +l.price_etsy, pays: 0, ee_usd: +l.price_store || 0, india_inr: +l.price_store_inr || 0, ebay_usd: +l.price_ebay || 0, title: l.title || "", weight: l.weight || "" }
      : null;
    const pcNew = JSON.stringify(pc) !== JSON.stringify(d.price_check || null);
    if (was !== now || pcNew) setDetail(g, { ...(was !== now ? { listed, listed_at: listed.length ? new Date().toISOString() : "" } : {}), ...(pcNew ? { price_check: pc } : {}) });
  };
  // A folder shoot: each piece starts with its folder's name, for him to confirm.
  useEffect(() => {
    const notes = shoot?.folder_notes;
    if (!notes || sort.active) return;
    for (const g of groups) if (notes[g.first] && statusOf(g) === "suggested" && !String(detailsRef.current[g.id]?.note || "").trim() && !detailsRef.current[g.id]?.folder_named)
      setDetail(g, { note: notes[g.first], note_ai: true, note_ok: false, folder_named: true });
  }, [shoot?.folder_notes, groups, sort.active]); // eslint-disable-line react-hooks/exhaustive-deps
  const checkedOnce = useRef(false);
  // Dollars to rupees, to set each platform's price beside Etsy's (the same lookup Listing Manager uses).
  const [usdInr, setUsdInr] = useState(88);
  const rateAsked = useRef(false);
  // The shop's usual Etsy sale, for prices set before the sale was kept with them (25% until it is read).
  const [etsySale, setEtsySale] = useState(25);
  /* A price tapped in Prices to check: the listing's price step opens with every
     platform's box showing. Saved there, so a listing already on sale is
     updated on the platform too, which a box typed into here would not do. */
  const editPrice = g => {
    const d = detailsRef.current[g.id] || {};
    if (!d.listing_id) return startListing(g);
    setListingFor(x => ({ id: d.listing_id, gid: g.id, n: (x?.n || 0) + 1, pick: null, start: "price", work: true }));
  };
  useEffect(() => {
    if (rateAsked.current || !Object.values(details).some(d => d?.price_check?.status === "waiting")) return;
    rateAsked.current = true;
    fetch("https://open.er-api.com/v6/latest/USD").then(r => r.json()).then(d => { if (d?.rates?.INR > 0) setUsdInr(d.rates.INR); }).catch(() => {});
    import("./StoreApp.jsx").then(m => m.storeSettings()).then(c => { if (c?.etsy_discount_pct != null && +c.etsy_discount_pct >= 0) setEtsySale(+c.etsy_discount_pct); }).catch(() => {});
  }, [details]);
  useEffect(() => { warmVideo(); }, []);
  /* A price waiting for Sir: approved here in one tap. The listing keeps who
     said yes and when; the piece's card and its green square drop the mark. */
  const approvePrice = async g => {
    const d = detailsRef.current[g.id] || {};
    if (!d.listing_id || !d.price_check) return;
    const ok = { ...d.price_check, status: "ok", ok_by: who || "", ok_at: new Date().toISOString() };
    setDetail(g, { price_check: ok });
    try { const l = await getListingRow(d.listing_id); if (l) await upsertItemK(LISTINGS_KEY, { ...l, price_check: { ...(l.price_check || {}), ...ok } }); }
    catch (e) { setDetail(g, { price_check: d.price_check }); flash(`Couldn't save that: ${e.message || e}`); }
  };
  useEffect(() => {
    if (!shoot || checkedOnce.current || !groups.length) return;
    checkedOnce.current = true;
    groups.filter(g => statusOf(g) === "approved" || (statusOf(g) === "skipped" && details[g.id]?.reshoot_listing_id)).slice(0, 60).forEach(g => checkListed(g));
  }, [shoot, groups]); // eslint-disable-line react-hooks/exhaustive-deps

  /* Green at once (Sir, 18 Dec 2026): the piece is done the moment its publish
     is sent, not when the platform answers a minute later, or the same piece
     gets opened twice. If nothing is on sale or queued 20 minutes on, the
     publish failed and it comes back to be listed. */
  const justSent = d => !!d.sent_at && Date.now() - new Date(d.sent_at).getTime() < 20 * 60000;
  useEffect(() => {
    const h = e => {
      const { id, keys = [] } = e.detail || {};
      const g = groupsRef.current.find(x => detailsRef.current[x.id]?.listing_id === id);
      if (g) setDetail(g, { sent_at: new Date().toISOString(), sent_keys: keys });
    };
    window.addEventListener("ng-listing-sent", h);
    return () => window.removeEventListener("ng-listing-sent", h);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // The steps box closed: back to the shoot. The next piece is picked by hand, where its photo shows.
  const listingClosed = reason => {
    const from = listingFor?.gid;
    setListingFor(x => x ? { ...x, id: "" } : x);
    const done = groups.find(g => g.id === from);
    if (done) [0, 15000, 45000, 120000, 300000, 600000].forEach(ms => setTimeout(() => checkListed(done), ms));
    if (reason === "missing") { flash("That piece's listing isn't saved yet: try again in a moment."); return; }
  };
  // Every AI line is right: one press instead of one a piece.
  const guessed = () => groups.filter(g => statusOf(g) === "suggested" && details[g.id]?.note_ai && !details[g.id]?.note_ok && String(details[g.id]?.note || "").trim());
  const allNamesRight = () => { const todo = guessed(); for (const g of todo) setDetail(g, { note_ok: true }); flash(`${todo.length} name${todo.length === 1 ? "" : "s"} confirmed.`); };

  // The ERP's listings, read once, for "already listed from this card" on the piece cards.
  const [allListings, setAllListings] = useState(null);
  const listingsAsked = useRef(false);
  // Done with: on sale or queued somewhere, or its photos went onto a listing we already had.
  const isDone = g => { const d = details[g.id] || {}, st = statusOf(g);
    return (st === "approved" && ((d.listed || []).some(x => x.live || x.queued) || justSent(d))) || (st === "skipped" && !!d.merged); };
  const [unfolded, setUnfolded] = useState(() => new Set());
  const unfold = (id, on) => { setUnfolded(s => { const n = new Set(s); on ? n.add(id) : n.delete(id); return n; });
    if (on) setTimeout(() => document.getElementById(`piece-${id}`)?.scrollIntoView({ behavior: "smooth", block: "start" }), 60); };
  const loadListings = () => { if (listingsAsked.current) return; listingsAsked.current = true; loadK(LISTINGS_KEY).then(l => setAllListings(Array.isArray(l) ? l : [])).catch(() => setAllListings([])); };
  const loadStock = () => { if (!stock) loadK(KEYS.stock).then(s => setStock((Array.isArray(s) ? s : []).filter(x => x && !x.soldDate))).catch(() => setStock([])); };

  const approve = async g => {
    const d = detailsRef.current[g.id] || details[g.id] || {};
    const photos = g.files.filter(f => f.kind === "photo");
    const videos = g.files.filter(f => f.kind === "video");
    if (!photos.length) { flash("A listing needs at least one photo."); return; }
    if (videos.length > 1 && !d.video_id && !d.video_url) { flash("This piece has two videos: choose one, or join them."); return; }
    if (noVideo(g, d)) { flash(`Exact piece ${g.n} has no video. Add its video before listing it.`); return; }
    // An exact piece is one stone: it needs its stock card, its three sides and its weight (Sir, 17 Dec).
    const need = missingToList(d);
    if (need.length) { setDetail(g, { show_missing: true }); flash(`Piece ${g.n} still needs ${need.join(", ").replace(/, ([^,]*)$/, " and $1")}.`); return; }
    if ((d.type || "unique") === "unique") {
      const miss = missingForExact(d);
      if (miss.length) { setDetail(g, { show_missing: true }); flash(`Exact piece ${g.n} needs its ${miss.join(", ").replace(/, ([^,]*)$/, " and $1")} before it can be approved.`); return; }
    }
    setBusyGroup(g.id);
    try {
      clearTimeout(detailTimers.current[g.id]);
      const stamped = await ensureStamps(g, d).catch(() => d);
      const prior = d.listing_id ? await getListingRow(d.listing_id).catch(() => null) : null;
      let listingId = d.listing_id || "";
      if (prior && isPublished(prior)) {
        flash("Its listing is already on a marketplace, so it was left as it is.");
      } else {
        const st = d.stock_id ? { id: d.stock_id, material: d.stock_material, size: d.stock_size, sku: d.stock_sku, location: d.stock_location } : null;
        const listing = listingFromGroup({ group: g, detail: { ...d, video_id: d.video_id || videos[0]?.id }, shoot, stock: st, prior, who });
        const ph = listingPhotos(g, { ...d, stamps: stamped?.stamps || d.stamps });
        listing.images = ph.images;
        listing.original_images = { ...(prior?.original_images || {}), ...ph.originals };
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
      flash(`Piece ${g.n} approved: writing its listing…`);
      // With a note, the listing is written straight away, as the Telegram bot does with a caption.
      if (String(d.note || "").trim() && !(prior && isPublished(prior))) await writeListing(g, approved);
      return approved;
    } catch (e) { setErr(`Couldn't approve piece ${g.n}: ${e.message}`); return null; }
    finally { setBusyGroup(""); }
  };
  /* Step 2: the listing written from the note by the Telegram bot's brain
     (lib/listingDraft.js through /api/listing-manager "draft_from_note"):
     title, description, tags, material, size and both prices (the second at
     the live USD/INR rate). Into the ERP draft only; nothing is published. */
  /* The written listing for a piece, asked for once: as soon as the piece has
     its confirmed line (and, for an exact piece, its card, sides and weight)
     it is written in the background, so "Start listing" opens at once. Kept
     by what went into it; a change to any of that asks again. */
  const drafts = useRef({});
  const draftKey = (g, d) => JSON.stringify([String(d.note || "").trim(), d.type || "unique", d.qty || 1, measuresOf(d), orderedPhotos(g, d).slice(0, 4).map(f => f.id)]);
  const askDraft = (g, d, { fresh = false } = {}) => {
    const key = draftKey(g, d), hit = drafts.current[g.id];
    if (hit && hit.key === key && !fresh) return hit.promise;
    const m = measuresOf(d);
    const promise = fetch("/api/listing-manager", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "draft_from_note", note: d.note, images: orderedPhotos(g, d).slice(0, 4).map(f => f.url), type: d.type || "unique", qty: d.qty || 1,
        weight: m.weight, dimensions: m.dimensions, size: m.size }) })
      .then(async r => { const out = await r.json().catch(() => ({})); if (!r.ok || !out.ok) throw new Error(out.error || `the server answered ${r.status}`); return out; });
    drafts.current[g.id] = { key, promise };
    promise.catch(() => { if (drafts.current[g.id]?.promise === promise) delete drafts.current[g.id]; });
    return promise;
  };
  const readyToWrite = d => !!String(d?.note || "").trim() && !(d.note_ai && !d.note_ok) && ((d.type || "unique") !== "unique" || !missingForExact(d).length);
  useEffect(() => {
    if (!shoot || sort.active || shoot.status === "done" || (DEMO_MODE && !window.__allowAiInDemo)) return;
    /* A line that has been confirmed (✓ Right on the AI's guess), or one
       typed by hand (Sir 21 Dec 2026: "this step takes too long" - a typed
       line was never written ahead, so Start listing waited for the AI). A
       typed line waits longer after the last key, so it isn't written at
       every pause. */
    const settled = d => d?.note_ok || (d && !d.note_ai && String(d.note || "").trim().length >= 3);
    const typed = groups.some(g => { const d = details[g.id]; return statusOf(g) === "suggested" && d && !d.note_ok && settled(d); });
    const t = setTimeout(() => {
      for (const g of groups) {
        const d = details[g.id];
        if (statusOf(g) !== "suggested" || !settled(d) || !readyToWrite(d)) continue;
        if (drafts.current[g.id]?.key !== draftKey(g, d)) askDraft(g, d).catch(() => {});
        if (!stampsDone(g, d)) ensureStamps(g, d).catch(() => {});
      }
    }, typed ? 6000 : 2500);   // after the typing stops
    return () => clearTimeout(t);
  }, [details, groups, sort.active]); // eslint-disable-line react-hooks/exhaustive-deps

  const writeListing = async (g, detail, opts) => {
    const d = detail || details[g.id] || {};
    if (!d.listing_id) { flash("Approve the piece first."); return false; }
    if (!String(d.note || "").trim()) { flash("Say what it is first."); return false; }
    setWriting(g.id);
    try {
      const prior = await getListingRow(d.listing_id);
      if (!prior) throw new Error("its listing draft isn't in Listing Manager any more");
      if (isPublished(prior)) { flash(`Piece ${g.n} is already on a marketplace: edit it in Listing Manager.`); return false; }
      const out = await askDraft(g, d, opts);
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
  const listedN = groups.filter(g => statusOf(g) === "approved" && (details[g.id]?.listed || []).some(x => x.live)).length;
  const tray = (shoot.files || []).filter(f => (shoot.seps || []).includes(f.id) || (shoot.unused || []).includes(f.id));
  const uploading = job && !job.finished;

  return (
    <div style={{ minHeight: "100vh", background: C.bg, fontFamily: FONT }}
      onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); if (!uploading) droppedFiles(e).then(upload); }}>
      <Header onBack={async () => { await flushSave(); onBack(); }} title={shoot.title}
        sub={`${(shoot.files || []).length} files · ${groups.length} pieces · ${approvedN} approved${listedN ? ` · ${listedN} listed` : ""}${left ? ` · ${left} to approve` : ""}`}
        right={<div style={{ display: "flex", gap: 8 }}>
          {(() => { const n = groups.filter(g => statusOf(g) === "approved" && !details[g.id]?.written_at && String(details[g.id]?.note || "").trim()).length;
            return (n > 0 || writeAll) && <button disabled={!!writeAll || !!writing} onClick={writeAllApproved} style={ghost({ opacity: writeAll ? .6 : 1 })}>
              {writeAll ? `Writing ${Math.min(writeAll.done + 1, writeAll.total)} of ${writeAll.total}…` : `✍️ Write all (${n})`}</button>; })()}
          {!sort.active && guessed().length > 1 && shoot.status !== "done" && <button onClick={allNamesRight} title="Confirm every AI line that is still waiting. Correct the wrong ones first, or after."
            style={ghost({ borderColor: C.green, color: C.green })}>✓ All names right ({guessed().length})</button>}
          {!sort.active && unnamed().length > 0 && shoot.status !== "done" && <button disabled={naming} onClick={nameThem} style={ghost({ opacity: naming ? .6 : 1 })}>{naming ? "Naming…" : `✨ Name the pieces (${unnamed().length})`}</button>}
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
        {job && <UploadBar onStop={() => { stopRef.current = true; setJob(j => j && ({ ...j, stopping: true })); }} job={job} onClose={() => setJob(null)} />}

        {sort.active && <SortReview shoot={shoot} groups={groups} sort={sort} onToggle={toggleBreak} onJoin={joinNext} onPreview={setPreview} />}

        {!sort.active && left === groups.length && groups.length > 0 && shoot.status !== "done" && (
          <div style={{ marginBottom: 12 }}>
            <button onClick={() => mutate(s => ({ ...s, sort_ok: false, sorted: s.sorted?.at ? s.sorted : { again: true } }), { now: true })}
              style={{ background: "none", border: "none", padding: 0, color: C.blue, fontSize: 12.5, fontWeight: 700, cursor: "pointer", fontFamily: "inherit", textDecoration: "underline" }}>← Back to the numbered grid</button>
          </div>
        )}

        {!groups.length && !uploading && <div style={{ color: C.inkFaint, fontSize: 13, padding: 20, textAlign: "center" }}>No files in this shoot yet. Drop them here or use + Add files.</div>}

        {/* Phone rules for the piece cards (iPhone-width screens): nothing under 16px in a
            field (iOS zooms the page into anything smaller), thumb-sized buttons, the size
            boxes share the row, taps answer at once, and room under the last card for the
            floating notes button. */}
        <style>{`
          .ng-pc button, .ng-done button { touch-action: manipulation; -webkit-tap-highlight-color: transparent; transition: transform .12s ease, opacity .15s ease, background-color .15s ease; }
          .ng-pc button:active:not(:disabled), .ng-done button:active { transform: scale(.96); }
          .ng-pc { animation: ng-in .22s ease; }
          @keyframes ng-in { from { opacity: 0; transform: translateY(6px) } to { opacity: 1; transform: none } }
          @media (max-width: 700px) {
            .ng-pc input:not([type=checkbox]), .ng-pc select, .ng-pc textarea { font-size: 16px !important; min-height: 44px; }
            .ng-pc button { min-height: 40px; }
            .ng-pc .ng-size input { flex: 1 1 0; width: auto !important; min-width: 0; }
            .ng-pc .ng-size select { flex: none; width: 70px !important; }
            .ng-pc .ng-acts > button { flex: 1 1 130px !important; }
            .ng-cards { padding-bottom: 96px; }
          }
          @media (prefers-reduced-motion: reduce) { .ng-pc, .ng-pc button, .ng-done button { animation: none; transition: none; } }
        `}</style>
        {/* Finished pieces (on sale, queued for Etsy, or put onto a listing we had) fold
            into green squares, a grid that grows as the shoot gets done. A click opens the
            full card again, where it was. */}
        {/* Prices the team has set, waiting for Sir: one row each, approve or change. */}
        {!sort.active && (() => {
          const wait = groups.filter(g => details[g.id]?.price_check?.status === "waiting");
          if (!wait.length) return null;
          const rs = v => `₹${Math.round(+v || 0).toLocaleString("en-IN")}`;
          return (
            <div style={{ marginBottom: 14, background: C.amberBg, border: `1.5px solid ${C.amber}`, borderRadius: 14, padding: mob ? "12px 10px" : "14px 16px" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 8, flexWrap: "wrap" }}>
                <div style={{ fontSize: 15, fontWeight: 800, color: C.ink, flex: 1, minWidth: 160 }}>Prices to check · {wait.length}</div>
                {wait.length > 1 && <button onClick={() => wait.forEach(approvePrice)} style={btn(C.green, "#fff", { padding: "9px 14px", fontSize: 13 })}>✓ Approve all {wait.length}</button>}
              </div>
              {wait.map(g => {
                const d = details[g.id] || {}, pc = d.price_check, f = orderedPhotos(g, d)[0];
                return (
                  <div key={g.id} style={{ display: "flex", alignItems: "center", gap: 10, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12, padding: 8, marginTop: 6, flexWrap: "wrap" }}>
                    {f && <img src={f.thumb || shownUrl(f, d)} alt="" loading="lazy" style={{ width: 58, height: 58, objectFit: "cover", borderRadius: 9, flex: "none" }} />}
                    <div style={{ flex: "1 1 170px", minWidth: 0 }}>
                      <div style={{ fontSize: 12.5, fontWeight: 700, color: C.ink, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{g.n}. {pc.title || d.note || "Piece"}</div>
                      <div style={{ fontSize: 20, fontWeight: 800, color: C.ink, lineHeight: 1.25 }}><span role="button" onClick={() => editPrice(g)} title="Change this price" style={{ cursor: "pointer", borderBottom: `1.5px dashed ${C.inkFaint}` }}>{rs(pc.pays || (pc.legacy ? pc.listed * (1 - etsySale / 100) : pc.listed))}</span> {pc.legacy
                        ? <span style={{ fontSize: 12, fontWeight: 700, color: C.inkMid }}>buyer pays on Etsy after the {etsySale}% sale · listed {rs(pc.listed)}</span>
                        : <span style={{ fontSize: 12, fontWeight: 700, color: pc.keep < 0 ? C.red : C.green }}>{pc.cost ? (pc.keep < 0 ? `we lose ${rs(-pc.keep)}` : `we keep ${rs(pc.keep)}`) : "no cost on its card"}</span>}</div>
                      <div style={{ fontSize: 11.5, color: C.inkMid, lineHeight: 1.4 }}>
                        {[pc.weight, pc.cost ? `cost ${rs(pc.cost)}` : "", pc.ai_pays ? `AI says ${rs(pc.ai_pays)}` : ""].filter(Boolean).join(" · ")}</div>
                      <PlatformPrices pc={pc} rate={pc.rate || usdInr} sale={etsySale} onEdit={() => editPrice(g)} />
                    </div>
                    <div style={{ display: "flex", gap: 6, flex: mob ? "1 1 100%" : "none" }}>
                      <button onClick={() => approvePrice(g)} style={btn(C.green, "#fff", { flex: 1, padding: "10px 16px", fontSize: 14 })}>✓ OK</button>
                      <button onClick={() => startListing(g)} style={ghost({ flex: 1, padding: "10px 14px", fontSize: 13 })}>Change</button>
                    </div>
                  </div>
                );
              })}
            </div>
          );
        })()}
        {!sort.active && groups.some(g => isDone(g) && !unfolded.has(g.id)) && (
          <div className="ng-done" style={{ marginBottom: 12 }}>
            <div style={{ fontSize: 11.5, fontWeight: 800, color: C.green, textTransform: "uppercase", letterSpacing: .6, marginBottom: 6 }}>
              ✓ Done · {groups.filter(isDone).length} of {groups.length}</div>
            <div style={{ display: "grid", gridTemplateColumns: `repeat(auto-fill, minmax(${mob ? 84 : 104}px, 1fr))`, gap: 8 }}>
              {groups.filter(g => isDone(g) && !unfolded.has(g.id)).map(g => {
                const d = details[g.id] || {}, f = orderedPhotos(g, d)[0];
                const on = d.merged ? (d.merged_on || []).filter(x => x.live).map(x => x.label) : (d.listed || []).filter(x => x.live || x.queued).map(x => x.label);
                return (
                  <button key={g.id} onClick={() => unfold(g.id, true)} title={`Piece ${g.n}: ${d.reshoot_title || d.note || ""}${on.length ? ` · ${on.join(", ")}` : ""}. Click to open it`}
                    style={{ position: "relative", aspectRatio: "1 / 1", padding: 0, border: `2.5px solid ${C.green}`, borderRadius: 12, overflow: "hidden", background: C.greenBg, cursor: "pointer", fontFamily: "inherit", animation: "ng-fold .35s ease" }}>
                    {f && <img src={f.thumb || shownUrl(f, d)} alt="" loading="lazy" style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />}
                    <span style={{ position: "absolute", top: 5, left: 5, background: C.green, color: "#fff", borderRadius: 10, padding: "1px 7px", fontSize: 11, fontWeight: 800 }}>✓ {g.n}</span>
                    {(d.price_check?.pays || d.price_check?.listed) > 0 && <span title={d.price_check.status === "waiting" ? "Price waiting for Sir" : "Price approved"} style={{ position: "absolute", top: "50%", left: "50%", transform: "translate(-50%, -50%)", whiteSpace: "nowrap", background: d.price_check.status === "waiting" ? C.amber : "rgba(20,60,35,.82)", color: "#fff", borderRadius: 12, padding: "3px 9px", fontSize: 13, fontWeight: 800, boxShadow: "0 1px 6px rgba(0,0,0,.25)" }}>₹{Math.round(d.price_check.pays || d.price_check.listed).toLocaleString("en-IN")}</span>}
                    <span style={{ position: "absolute", left: 0, right: 0, bottom: 0, background: "rgba(20,60,35,.82)", color: "#fff", fontSize: 10, fontWeight: 700, padding: "3px 5px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                      {d.merged ? "Updated" : on.join(", ") || (d.sent_at ? "Publishing…" : "Listed")}</span>
                  </button>
                );
              })}
            </div>
            <style>{`@keyframes ng-fold { from { transform: scale(1.5); opacity: 0 } to { transform: scale(1); opacity: 1 } }`}</style>
          </div>
        )}

        <div className="ng-cards">{!sort.active && groups.map((g, i) => isDone(g) && !unfolded.has(g.id) ? null : (
          <React.Fragment key={g.id}>
            {isDone(g) && <div id={`piece-${g.id}`} style={{ display: "flex", justifyContent: "flex-end", marginBottom: 4 }}>
              <button onClick={() => unfold(g.id, false)} style={{ ...ghost({ padding: "3px 10px", fontSize: 11.5 }), color: C.green, borderColor: C.green }}>▣ Fold piece {g.n} back</button></div>}
            <FastPieceCard done={isDone(g)} g={g} d={details[g.id] || NO_DETAIL} status={statusOf(g)} busy={busyGroup === g.id}
              stock={stock} loadStock={loadStock} cards={cards}
              onSplit={toggleBreak} onSep={toggleSep} onUnused={f => setUnused(f, true)} onPreview={setPreview}
              onDetail={(patch, o) => { const next = setDetail(g, patch, o); if (["cover_id", "photo_order", "stock_id"].some(k => k in patch)) syncListing(g, next, { order: "photo_order" in patch || "cover_id" in patch }); }}
              noVideo={noVideo(g, details[g.id] || {})} isAdmin={isAdmin} videoBusy={videoBusy.startsWith(g.id) ? (videoBusy.split("|")[1] || "…") : ""} onAddVideo={f => addVideoTo(g, f)} onAddPhotos={fl => addPhotosTo(g, fl)}
              onWaiveVideo={() => { setDetail(g, { video_waived: { by: who || "Admin", at: new Date().toISOString() } }); flash(`Piece ${g.n} can be listed without a video.`); }}
              onApprove={() => approve(g)} onSkip={() => setStatus(g, "skipped")} onReopen={() => setStatus(g, "suggested")}
              onJoinVideos={() => setJoinFor(g)} onOpenListings={() => onOpenModule?.("etsy")}
              writing={writing === g.id} onWrite={() => writeListing(g, null, { fresh: true })} who={who} onReshot={r => reshot(g, r)} onSame={l => mergeInto(g, l)} onLinkLater={() => linkLater(g)} onTakeDown={() => takeDown((detailsRef.current[g.id] || {}).listing_id)} onOpenMerged={() => openMerged(g)} onContinueMerge={() => continueMerge(g)}
              naming={naming} listings={allListings} loadListings={loadListings} onSaveStock={(f, id) => saveStock(g, f, id)} onPost={() => startListing(g)} onEditPrice={() => editPrice(g)} />
            {groups[i + 1] && !(isDone(groups[i + 1]) && !unfolded.has(groups[i + 1].id)) && (
              <div style={{ display: "flex", alignItems: "center", gap: 10, margin: "4px 0 10px" }}>
                <div style={{ flex: 1, height: 1, background: C.border }} />
                <button onClick={() => joinNext(g, groups[i + 1])} style={ghost({ padding: "3px 10px", fontSize: 11 })}>⤒ Join piece {g.n} and {g.n + 1}</button>
                <div style={{ flex: 1, height: 1, background: C.border }} />
              </div>
            )}
          </React.Fragment>
        ))}</div>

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

      {editing && (() => {
        const g = groups.find(x => x.id === editing.gid); if (!g) return null;
        const d = details[g.id] || {};
        const ph = orderedPhotos(g, d), i = Math.max(0, ph.findIndex(f => f.id === editing.fid)), f = ph[i];
        if (!f) return null;
        return (
          <Suspense fallback={<div style={{ position: "fixed", inset: 0, zIndex: 2100, background: "rgba(20,15,8,.78)", display: "grid", placeItems: "center", color: "#FAF0DC" }}>Opening the photo editor…</div>}>
            <PhotoEditor url={shownUrl(f, d)} original={shownUrl(f, d) !== f.url ? f.url : ""} photos={ph.map(x => shownUrl(x, d))} index={i} showToast={flash}
              onSave={u => saveEdits(g, [[f.id, u]])} onSaveAll={next => saveEdits(g, ph.map((x, j) => [x.id, next[j]]))} onClose={() => setEditing(null)} />
          </Suspense>
        );
      })()}
      {reshootFor && (() => {
        const g = groups.find(x => x.id === reshootFor.gid); if (!g) return null;
        const d = details[g.id] || {};
        return (
          <div onMouseDown={e => e.target === e.currentTarget && setReshootFor(null)} style={{ position: "fixed", inset: 0, zIndex: 400, background: "rgba(20,15,8,.5)", display: "flex", alignItems: "center", justifyContent: "center", padding: 12 }}>
            <div style={{ background: C.bg, borderRadius: 14, padding: 16, width: "100%", maxWidth: 560, maxHeight: "92vh", overflowY: "auto", boxShadow: "0 24px 70px rgba(0,0,0,.3)" }}>
              <div style={{ fontSize: 14, fontWeight: 800, color: C.ink, marginBottom: 8 }}>Piece {g.n} onto its Etsy listing</div>
              <ReshootPanel g={g} d={d} who={who} photos={orderedPhotos(g, d).map(f => ({ ...f, url: shownUrl(f, d) }))} initial={reshootFor.target}
                onClose={() => setReshootFor(null)} onDone={r => { setReshootFor(null); reshotLater(g, r); }} />
            </div>
          </div>
        );
      })()}
      {pre && (() => {
        const g = groups.find(x => x.id === pre.gid); if (!g) return null;
        const d = details[g.id] || {};
        return <StartSteps key={g.id} n={g.n} d={d} busy={pre.busy} only={!!pre.only} cover={orderedPhotos(g, d)[0]?.thumb || orderedPhotos(g, d)[0]?.url || ""}
          card={d.stock_id && stock ? stock.find(x => x.id === d.stock_id) || null : null} listings={allListings}
          onSame={l => { setPre(null); mergeInto(g, l); }} onEtsyOnly={t => { setPre(null); setReshootFor({ gid: g.id, target: t }); }} stock={stock} loadStock={() => { loadStock(); loadListings(); }} onSaveStock={(f, id) => saveStock(g, f, id)}
          onDetail={(patch, o) => { const next = setDetail(g, patch, o); if ("stock_id" in patch) syncListing(g, next); }}
          onNew={patch => startNew(g, patch)} onSave={m => { setDetail(g, m); setPre(null); flash(`Piece ${g.n}: saved. Start listing carries on from here.`); }} onClose={() => setPre(null)} />;
      })()}
      {listingFor && (
        <React.Suspense fallback={<div style={{ position: "fixed", inset: 0, zIndex: 200, background: "rgba(0,0,0,.5)", display: "grid", placeItems: "center" }}>
          <div style={{ background: C.surface, borderRadius: 14, padding: "18px 24px", fontSize: 14, fontWeight: 700, color: C.ink }}>Opening the listing steps…</div></div>}>
          <ListingPopup currentUser={currentUser} embed={{ ...listingFor, onClose: listingClosed, onSaved: mergedInto, onDupRemoved: dupRemoved, onPhotosSent: photosSent, onRenewed: l => { const g = groups.find(x => detailsRef.current[x.id]?.reshoot_listing_id === l.id); if (g) checkListed(g); } }} />
        </React.Suspense>
      )}
      {preview && (
        <div onClick={() => setPreview(null)} style={{ position: "fixed", inset: 0, zIndex: 2000, background: "rgba(20,15,8,.85)", display: "grid", placeItems: "center", padding: 20 }}>
          {preview.kind === "video"
            ? <video src={preview.url} controls autoPlay muted playsInline style={{ maxWidth: "92vw", maxHeight: "88vh", borderRadius: 8 }} onClick={e => e.stopPropagation()} />
            : <img src={shownUrl(preview, details[editOf(preview)?.id] || {})} alt="" style={{ maxWidth: "92vw", maxHeight: "82vh", borderRadius: 8 }} />}
          {editOf(preview) && <button onClick={e => { e.stopPropagation(); setEditing({ gid: editOf(preview).id, fid: preview.id }); setPreview(null); }}
            style={{ position: "fixed", top: 16, right: 16, padding: "10px 18px", borderRadius: 10, border: "none", background: "#FAF0DC", color: "#1a1408", fontSize: 14, fontWeight: 800, cursor: "pointer", fontFamily: "inherit" }}>✎ Edit photo</button>}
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

/* Every platform's price for one piece, side by side (Sir, 18 Dec 2026): each
   in rupees, how far it sits from Etsy as a percentage, and a bar as long as
   its share of the highest. Etsy is what the buyer pays there when the sale
   is known, the listed price otherwise. */
/* What a listing is priced at on one platform, as the card says it: "₹13,400",
   or for the store "$69 · ₹3,930 in India". */
const listedPrice = (l, c, sale = 0) => {
  const n = v => Number(v).toLocaleString(c.cur === "₹" ? "en-IN" : "en-US");
  const v = +l[c.priceField];
  if (!(v > 0)) return "";
  // Etsy runs the shop sale on top: say what the buyer pays, the same figure as everywhere else in Photos.
  if (/^etsy/.test(c.key) && sale > 0) return `₹${n(+l.price_check?.pays || Math.round(v * (1 - sale / 100)))} after the ${sale}% sale · listed ₹${n(v)}`;
  const inr = c.key === "store" && +l.price_store_inr > 0 ? ` · ₹${Number(l.price_store_inr).toLocaleString("en-IN")} in India` : "";
  return `${c.cur}${n(v)}${inr}`;
};

function PlatformPrices({ pc, rate, sale = 25, onEdit }) {
  const rs = v => `₹${Math.round(+v || 0).toLocaleString("en-IN")}`;
  if (!(+pc.listed > 0) && !(+pc.pays > 0)) return null;
  // A price set before the sale was kept with it: the shop's usual sale is taken off the listed price.
  const pct0 = +pc.pays > 0 ? +pc.sale || 0 : sale;
  const base = +pc.pays > 0 ? +pc.pays : +pc.listed * (1 - pct0 / 100);
  // What each place takes (the same shares the price screen uses: src/ListSteps.jsx FEES).
  const rows = [
    { name: "Etsy", inr: base, fee: .30, sub: +pc.listed > 0 && Math.round(+pc.listed) !== Math.round(base) ? `listed ${rs(pc.listed)}, ${pct0}% sale${+pc.pays > 0 ? "" : " (usual)"}` : "buyer pays", base: true },
    +pc.ebay_usd > 0 && { name: "eBay", inr: pc.ebay_usd * rate, fee: .15, sub: `$${pc.ebay_usd}` },
    +pc.ee_usd > 0 && { name: "Earth Editions", inr: pc.ee_usd * rate, fee: .03, sub: `$${pc.ee_usd}` },
    +pc.india_inr > 0 && { name: "India", inr: +pc.india_inr, fee: .0236, sub: "" },
  ].filter(Boolean);
  const top = Math.max(...rows.map(r => r.inr));
  return (
    <div style={{ display: "grid", gridTemplateColumns: `repeat(auto-fit, minmax(${mob ? 140 : 160}px, 1fr))`, gap: 6, marginTop: 6 }}>
      {rows.map(r => {
        const pct = Math.round((r.inr / base - 1) * 100);
        const tone = r.base ? C.ink : pct < -1 ? C.amber : pct > 1 ? C.green : C.inkMid;
        const fee = r.inr * r.fee;
        return (
          <button key={r.name} type="button" onClick={onEdit} title={`Change the ${r.name} price`}
            style={{ background: C.card, border: `1px solid transparent`, borderRadius: 9, padding: "6px 8px", minWidth: 0, textAlign: "left", cursor: "pointer", fontFamily: "inherit", display: "block" }}
            onMouseEnter={e => { e.currentTarget.style.borderColor = C.ink; }} onMouseLeave={e => { e.currentTarget.style.borderColor = "transparent"; }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
              <span style={{ fontSize: 10.5, fontWeight: 800, color: C.inkMid, textTransform: "uppercase", letterSpacing: .4, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{r.name}</span>
              <span style={{ fontSize: 11, fontWeight: 800, color: "#fff", background: tone, borderRadius: 10, padding: "1px 7px", whiteSpace: "nowrap", flex: "none" }}>{r.base ? "base" : pct === 0 ? "same" : `${pct > 0 ? "+" : "−"}${Math.abs(pct)}%`}</span>
            </div>
            <div style={{ fontSize: 14.5, fontWeight: 800, color: C.ink, marginTop: 2, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{rs(r.inr)} <span style={{ fontSize: 11, color: C.inkFaint }}>✎</span>{r.sub && <span style={{ fontSize: 11, fontWeight: 600, color: C.inkMid }}> · {r.sub}</span>}</div>
            <div style={{ height: 5, background: C.border, borderRadius: 3, marginTop: 4, overflow: "hidden" }}><div style={{ width: `${Math.max(4, Math.round(r.inr / top * 100))}%`, height: "100%", background: tone, borderRadius: 3 }} /></div>
            <div style={{ fontSize: 11, color: C.inkMid, marginTop: 4, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>fees {+(r.fee * 100).toFixed(1)}% · {rs(fee)} · <b style={{ color: C.ink }}>we get {rs(r.inr - fee)}</b></div>
          </button>
        );
      })}
    </div>
  );
}

function UploadBar({ job, onClose, onStop }) {
  const pct = job.total ? Math.round(job.done / job.total * 100) : 0;
  const now = Object.values(job.now || {}).filter(Boolean);
  return (
    <div style={{ background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12, padding: 12, marginBottom: 14 }}>
      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13, fontWeight: 700, color: C.ink }}>
        <span>{job.finished ? `${job.stopped ? "Stopped. " : ""}Uploaded ${job.done - job.failed.length} of ${job.total}${job.stopped ? ". Add the same files again to carry on: the ones already in are skipped" : ""}` : job.stopping ? `Stopping after the file${now.length === 1 ? "" : "s"} in progress…` : `Uploading ${job.done} of ${job.total}… keep this tab open`}</span>
        {job.finished ? <button onClick={onClose} style={ghost({ padding: "2px 9px" })}>×</button>
          : onStop && job.total > 0 && !job.stopping && <button onClick={onStop} style={{ ...ghost({ padding: "5px 12px", fontSize: 12.5 }), color: C.red, borderColor: C.red }}>Cancel upload</button>}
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

/* The piece cards were all drawn again on every keystroke and every upload
   tick (Sir, 18 Dec 2026: "photos module lagging"): a shoot of 40 pieces is
   some 500 photos. FastPieceCard draws a card again only when what it shows
   has changed. Its buttons always call the newest handlers, through `latest`,
   so a card left alone never acts on an old copy of the shoot. */
const NO_DETAIL = Object.freeze({});
const PieceCardMemo = React.memo(props => <PieceCard {...props} />);
function FastPieceCard(props) {
  const latest = useRef(props); latest.current = props;
  const fns = useRef({});
  const out = {};
  for (const k in props) {
    if (typeof props[k] === "function") out[k] = fns.current[k] || (fns.current[k] = (...a) => latest.current[k]?.(...a));
    else out[k] = props[k];
  }
  return <PieceCardMemo {...out} />;
}

export function PieceCard({ onEditPrice, noVideo = false, isAdmin = false, videoBusy = "", onAddVideo, onAddPhotos, onWaiveVideo, done = false, onSame, onLinkLater, onTakeDown, onOpenMerged, onContinueMerge, g, d, status, busy, stock, loadStock, cards, onSplit, onSep, onUnused, onPreview, onDetail, onApprove, onSkip, onReopen, onJoinVideos, onOpenListings, writing, onWrite, who, onReshot, naming, onSaveStock, onPost, listings, loadListings }) {
  const open = status === "suggested";
  // Set aside because its photos went onto a listing we already have (Reshoot of…), not because it was skipped.
  const reshot = status === "skipped" && !!d.reshoot_of;
  // On sale somewhere, or sitting there as a draft: said on the card, with where.
  const listed = status === "approved" && Array.isArray(d.listed) ? d.listed : [];
  const liveOn = listed.filter(x => x.live), draftOn = listed.filter(x => !x.live);
  const [label, col, bg] = reshot ? ["Reshoot · photos sent", C.blue, C.blueBg]
    : liveOn.length ? [`✓ Listed · ${liveOn.map(x => x.label).join(", ")}`, "#fff", C.green]
    : draftOn.length ? [`Draft on ${draftOn.map(x => x.label).join(", ")}`, C.amber, C.amberBg]
    : (STATUS[status] || STATUS.suggested);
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
  /* The photos in the order the listing will show them (the first is the
     cover), then the videos. ◀ ★ ▶ under a photo change that order, on an
     approved piece too until it is on a marketplace. */
  const listing = orderedPhotos(g, d);
  const shown = [...listing, ...g.files.filter(f => f.kind !== "photo")];
  const asShot = shown.every((f, i) => f.id === g.files[i]?.id);   // splitting between two shots only means something in shooting order
  // Listed pieces too (Sir, 20 Dec 2026): the new order is sent to every place it is on.
  const canOrder = open || status === "approved";
  const move = (id, by) => {
    const ids = listing.map(f => f.id), i = ids.indexOf(id), to = Math.max(0, Math.min(ids.length - 1, i + by));
    if (i < 0 || to === i) return;
    ids.splice(to, 0, ids.splice(i, 1)[0]);
    onDetail({ photo_order: ids, cover_id: ids[0] });
  };
  // Drag a photo onto another to take its place (a photo dropped first becomes the cover).
  const dragId = useRef(null);
  const [dragOver, setDragOver] = useState(null);
  const moveTo = (from, to) => {
    const ids = listing.map(f => f.id), i = ids.indexOf(from), j = ids.indexOf(to);
    if (i < 0 || j < 0 || i === j) return;
    ids.splice(j, 0, ids.splice(i, 1)[0]);
    onDetail({ photo_order: ids, cover_id: ids[0] });
  };

  return (
    <div className="ng-pc" style={{ background: done ? C.greenBg : C.surface, border: done ? `2px solid ${C.green}` : `1px solid ${open && single ? C.amber : C.border}`, borderRadius: 12, padding: mob ? 10 : 14, marginBottom: 6, opacity: status === "skipped" && !reshot ? .7 : 1 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 10, flexWrap: "wrap" }}>
        <div style={{ fontSize: 14, fontWeight: 800, color: C.ink }}>Piece {g.n}</div>
        <div style={{ fontSize: 12, color: C.inkMid }}>{photos.length} photo{photos.length === 1 ? "" : "s"}{videos.length ? ` · ${videos.length} video${videos.length === 1 ? "" : "s"}` : ""}</div>
        {noVideo && !d.merged && status !== "skipped" && !listed.length && <span style={{ fontSize: 11.5, fontWeight: 800, color: "#fff", background: C.red, borderRadius: 20, padding: "3px 10px" }}>⚠ No video: can't be listed</span>}
        {noVideo && isAdmin && status !== "skipped" && !listed.length && <button onClick={onWaiveVideo} title="Only you see this: lets this one piece be listed with no video" style={{ background: "none", border: "none", padding: 0, fontSize: 11.5, color: C.inkMid, textDecoration: "underline", cursor: "pointer", fontFamily: "inherit" }}>List it without a video</button>}
        {listed.length
          /* Every place it is on, each one a link: on sale in green, uploaded but not yet on sale (an Etsy draft waiting in the queue) in amber. */
          ? <>
              <span style={{ fontSize: 11, fontWeight: 800, color: liveOn.length || listed.some(x => x.queued) ? C.green : C.amber }}>{liveOn.length || listed.some(x => x.queued) ? "✓ Listed on" : "Uploaded to"}</span>
              {listed.map(x => {
                const st = { fontSize: 11, fontWeight: 700, borderRadius: 20, padding: "2px 9px", textDecoration: "none", color: x.live ? "#fff" : x.queued ? C.green : C.amber, background: x.live ? C.green : x.queued ? C.greenBg : C.amberBg, border: x.live ? "none" : `1px solid ${x.queued ? C.green : C.amber}60` };
                const text = `${x.label}${x.live ? "" : x.queued ? " · in queue" : " · draft"}${x.url ? " ↗" : ""}`;
                return x.url ? <a key={x.key} href={x.url} target="_blank" rel="noreferrer" style={st} title={x.live ? `See it on ${x.label}` : `Not on sale on ${x.label} yet`}>{text}</a> : <span key={x.key} style={st}>{text}</span>;
              })}
            </>
          : <span style={{ fontSize: 11, fontWeight: 700, color: col, background: bg, borderRadius: 20, padding: "2px 9px" }}>{label}</span>}
        {open && single && <span style={{ fontSize: 11, color: C.amber }}>Only one file: a missed split?</span>}
      </div>

      <div style={{ display: "flex", flexDirection: mob ? "column" : "row", gap: 16 }}>
        <div style={{ flex: 1, minWidth: 0, display: "flex", flexWrap: "wrap", alignItems: "flex-start", rowGap: 8 }}>
          {shown.map((f, i) => (
            <React.Fragment key={f.id}>
              <div style={{ width: TH }}>
                <div style={{ position: "relative", borderRadius: 10, outline: dragOver === f.id ? `3px solid ${C.gold}` : "none", outlineOffset: 2, cursor: canOrder && f.kind === "photo" && photos.length > 1 ? "grab" : undefined }}
                  draggable={canOrder && f.kind === "photo" && photos.length > 1}
                  onDragStart={e => { dragId.current = f.id; e.dataTransfer.effectAllowed = "move"; try { e.dataTransfer.setData("text/plain", f.id); } catch {} }}
                  onDragOver={e => { if (dragId.current && f.kind === "photo") { e.preventDefault(); e.dataTransfer.dropEffect = "move"; if (dragOver !== f.id) setDragOver(f.id); } }}
                  onDragLeave={() => setDragOver(x => x === f.id ? null : x)}
                  onDragEnd={() => { dragId.current = null; setDragOver(null); }}
                  onDrop={e => { e.preventDefault(); const from = dragId.current; dragId.current = null; setDragOver(null); if (from && f.kind === "photo") moveTo(from, f.id); }}>
                  <Thumb f={d.edits?.[f.id] ? { ...f, thumb: d.edits[f.id] } : f} cover={f.id === coverId} onClick={() => onPreview(f)} />
                  {f.kind === "photo" && photos.length > 1 && <span style={{ position: "absolute", left: 5, top: 5, minWidth: 18, textAlign: "center", fontSize: 11, fontWeight: 800, borderRadius: 9, padding: "1px 5px",
                    background: i === 0 ? C.gold : "rgba(0,0,0,.6)", color: "#fff", pointerEvents: "none" }}>{i === 0 ? "Cover" : i + 1}</span>}
                </div>
                {canOrder && f.kind === "photo" && photos.length > 1 && (
                  <div style={{ display: "flex", justifyContent: "space-between", marginTop: 3 }}>
                    <button title="Earlier in the listing" disabled={i === 0} onClick={() => move(f.id, -1)} style={{ ...mini, opacity: i === 0 ? .25 : 1 }}>◀</button>
                    <button title="Make this the cover photo" onClick={() => move(f.id, -99)} style={{ ...mini, color: f.id === coverId ? C.gold : C.inkFaint }}>★</button>
                    <button title="Later in the listing" disabled={i === listing.length - 1} onClick={() => move(f.id, 1)} style={{ ...mini, opacity: i === listing.length - 1 ? .25 : 1 }}>▶</button>
                  </div>
                )}
                {open && (
                  <div style={{ display: "flex", justifyContent: "space-between", marginTop: 1 }}>
                    <button title="Hand / empty shot: split here, leave it out" onClick={() => onSep(f.id)} style={mini}>✋</button>
                    <button title="Leave this shot out" onClick={() => onUnused(f.id)} style={mini}>×</button>
                  </div>
                )}
              </div>
              {i < shown.length - 1 && (
                open && asShot
                  ? <div title="Split here: a new piece starts after this" onClick={() => onSplit(f.id)}
                      style={{ width: 14, alignSelf: "stretch", minHeight: TH, cursor: "col-resize", display: "flex", justifyContent: "center" }}
                      onMouseEnter={e => { e.currentTarget.firstChild.style.background = C.gold; }} onMouseLeave={e => { e.currentTarget.firstChild.style.background = "transparent"; }}>
                      <div style={{ width: 3, height: TH, borderRadius: 2, background: "transparent" }} />
                    </div>
                  : <div style={{ width: 8 }} />
              )}
            </React.Fragment>
          ))}
          {/* What it sells for on each platform, in the space under the photos (Sir, 19 Dec 2026: "prices on bottom left"). */}
          {listed.some(x => x.price) && (
            <div style={{ flexBasis: "100%", display: "flex", flexWrap: "wrap", gap: 8, marginTop: 6 }}>
              {listed.filter(x => x.price).map(x => {
                const [main, ...rest] = String(x.price).split(" ");
                const sub = rest.join(" ").replace(/^·\s*/, "");
                const box = { minWidth: 150, flex: mob ? "1 1 100%" : "0 1 190px", textAlign: "left", fontFamily: "inherit", cursor: onEditPrice ? "pointer" : "default", textDecoration: "none", borderRadius: 10, padding: "8px 11px", background: "#fff", border: `1px solid ${x.live ? C.green : C.amber}55`, color: C.ink, lineHeight: 1.3 };
                const inner = <>
                  <div style={{ fontSize: 10.5, fontWeight: 800, letterSpacing: ".06em", textTransform: "uppercase", color: x.live ? C.green : C.amber }}>{x.label}{x.live ? "" : x.queued ? " · in the queue" : " · draft"}</div>
                  <div style={{ fontSize: 19, fontWeight: 800 }}>{main}{onEditPrice && <span style={{ fontSize: 12, fontWeight: 600, color: C.inkFaint }}> ✎</span>}</div>
                  {sub && <div style={{ fontSize: 11.5, color: C.inkMid }}>{sub}</div>}
                </>;
                // A tap changes the price (Sir, 19 Dec 2026); the pills at the top of the card open the listing itself.
                return onEditPrice ? <button key={x.key} type="button" onClick={onEditPrice} title="Change the prices" style={box}>{inner}</button> : <div key={x.key} style={box}>{inner}</div>;
              })}
            </div>
          )}
        </div>

        <div style={{ width: mob ? "100%" : 360, maxWidth: "100%", minWidth: 0, flexShrink: 0, display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 9, alignContent: "start" }}>
          <NameStep d={d} open={open} naming={naming} onDetail={onDetail} />
          <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
            {[["unique", "Exact"], ["repeatable", "Repeatable"]].map(([v, l]) => (
              <button key={v} disabled={!open} onClick={() => onDetail({ type: v })}
                style={{ ...ghost({ flex: 1, padding: "6px 0" }), ...((d.type || "unique") === v ? { background: C.ink, color: "#fff", borderColor: C.ink } : {}) }}>{l}</button>
            ))}
            {d.type === "repeatable" && <input type="number" min={1} disabled={!open} value={d.qty || 1} onChange={e => onDetail({ qty: Math.max(1, +e.target.value || 1) }, { debounce: true })} style={{ ...FI, width: 70 }} title="Quantity" />}
          </div>

          {/* The stock card is the second step of listing now (Sir, 18 Dec 2026): the card here is only the name, the size and the weight. */}
          {d.stock_id && <div style={{ fontSize: 12, color: C.inkMid, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }} title="Its stock card: changed in the listing steps">💎 {d.stock_label || "Stock card linked"}{d.stock_location ? ` · 📍 ${d.stock_location}` : ""}</div>}

          {(() => {
            const exact = (d.type || "unique") === "unique";
            const flag = v => exact && d.show_missing && !(+v > 0);
            const box = v => ({ ...FI, padding: "6px 7px", textAlign: "center", ...(flag(v) ? { borderColor: C.red, background: C.redBg } : {}) });
            // Always on the card, so a whole shoot can be measured and filled in one pass; the listing steps ask only for what is still missing.
            return (
              <div>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 4 }}>
                  <span style={{ fontSize: 10.5, fontWeight: 700, color: C.inkFaint, textTransform: "uppercase", letterSpacing: .6 }}>Size and weight</span>
                  {/* Three sides or one diameter, by hand: the name's guess isn't always right. */}
                  <span style={{ display: "inline-flex", border: `1px solid ${C.border}`, borderRadius: 8, overflow: "hidden" }}>
                    {[["sides", "L × W × H"], ["dia", "Ø Diameter"]].map(([v, l]) => { const on = (isRound(d) ? "dia" : "sides") === v; return (
                      <button key={v} type="button" disabled={!open} onClick={() => onDetail(v === "dia" ? { dim_mode: "dia", dim_w: d.dim_l ?? "", dim_h: d.dim_l ?? "" } : { dim_mode: "sides" })}
                        style={{ border: "none", padding: mob ? "6px 10px" : "3px 8px", fontSize: 11.5, fontWeight: 700, cursor: open ? "pointer" : "default", fontFamily: "inherit", background: on ? C.ink : "transparent", color: on ? "#fff" : C.inkMid }}>{l}</button>
                    ); })}
                  </span>
                </div>
                <div className="ng-size" style={{ display: "flex", gap: 5, alignItems: "center" }}>
                  {/* A sphere: one box, its diameter, kept in all three sides. */}
                  {isRound(d) && <>
                    <span style={{ fontSize: 12, color: C.inkMid, fontWeight: 700 }}>Ø</span>
                    <input inputMode="decimal" disabled={!open} value={d.dim_l ?? ""} placeholder="Diameter" title="One diameter, kept as all three sides"
                      onChange={e => { const v = e.target.value.replace(/[^\d.]/g, ""); onDetail({ dim_l: v, dim_w: v, dim_h: v }, { debounce: true }); }} style={{ ...box(d.dim_l), width: 92 }} />
                  </>}
                  {!isRound(d) && [["dim_l", "L"], ["dim_w", "W"], ["dim_h", "H"]].map(([k, ph], i) => (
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

          <div className="ng-acts" style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            {open ? <>
              {d.merge_draft?.listing_id && onContinueMerge
                /* Saved half done (Save & close on the photo grid): carry on with the same listing and the same ticks. */
                ? <>
                    <button disabled={busy} onClick={onContinueMerge} title={`Carry on putting this piece onto “${d.merge_draft.title || "that listing"}”`}
                      style={btn(C.green, "#fff", { flex: 1, opacity: busy ? .6 : 1, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" })}>Continue: onto “{String(d.merge_draft.title || "that listing").slice(0, 26)}…” →</button>
                    <button disabled={busy} onClick={() => { onDetail({ merge_draft: null }); onPost(); }} style={ghost()}>Start over</button>
                  </>
                : noVideo
                  ? <>
                      <label style={btn(C.ink, "#fff", { flex: 1, textAlign: "center", cursor: videoBusy ? "wait" : "pointer", opacity: videoBusy ? .7 : 1 })}>
                        {videoBusy ? `Video: ${videoBusy}` : "🎥 Upload video"}
                        <input type="file" accept="video/*,.mov,.mp4" disabled={!!videoBusy} style={{ display: "none" }} onChange={e => { const f = e.target.files?.[0]; e.target.value = ""; if (f) onAddVideo?.(f); }} />
                      </label>
                      <button disabled title="An exact piece needs its video before it can be listed" style={btn("#B8B3A8", "#fff", { flex: 1, cursor: "not-allowed" })}>Start listing →</button>
                    </>
                  : <button disabled={busy || writing} onClick={onPost} title="Writes the listing, then opens the listing steps here: where it goes, the piece, the price, publish"
                    style={btn(C.green, "#fff", { flex: 1, opacity: busy || writing ? .6 : 1 })}>{busy || writing ? "Writing the listing…" : "Start listing →"}</button>}
              <button disabled={busy} onClick={onSkip} style={ghost()}>Skip</button>
            </> : <>
              {status === "approved" && <button disabled={writing} onClick={onWrite} style={btn(d.written_at ? C.card : C.ink, d.written_at ? C.ink : "#fff", { flex: 1, opacity: writing ? .6 : 1, border: d.written_at ? `1px solid ${C.border}` : "none" })}>
                {writing ? "Writing…" : d.written_at ? "✍️ Write again" : "✍️ Write listing"}</button>}
              {status === "approved" && <button disabled={writing} onClick={onPost} title="Opens the listing steps here: where it goes, the piece, the price, publish"
                style={listed.length ? ghost({ flex: 1 }) : btn(C.green, "#fff", { flex: 1, opacity: writing ? .5 : 1 })}>{listed.length ? "Open its listing" : "Continue listing →"}</button>}
              <button onClick={onReopen} style={ghost()}>Reopen</button>
            </>}
          </div>
          {status !== "skipped" && onAddPhotos && (
            <label title="Add more photos to this piece. On a listed piece they go to every place it is on." style={{ fontSize: 12, color: C.inkMid, textDecoration: "underline", cursor: videoBusy ? "wait" : "pointer", alignSelf: "flex-start" }}>
              {videoBusy ? `Uploading: ${videoBusy}` : "📷 Add photos to this piece"}
              <input type="file" multiple accept="image/*,.heic,.heif" disabled={!!videoBusy} style={{ display: "none" }} onChange={e => { const f = [...e.target.files]; e.target.value = ""; if (f.length) onAddPhotos(f); }} />
            </label>
          )}
          {/* Also before it is approved: a piece we list already needs no size or weight here, its listing has them (Sir 21 Dec 2026). */}
          {(status === "approved" || open) && onLinkLater && <button onClick={onLinkLater} title="A piece we list already: put its photos on that listing. No size or weight needed, the listing has them"
            style={{ background: "none", border: "none", padding: 0, fontSize: 12, color: C.inkMid, textDecoration: "underline", cursor: "pointer", fontFamily: "inherit", textAlign: "left" }}>Already listed elsewhere? Link it to that listing…</button>}
          {reshot && (
            <div style={{ fontSize: 12, color: C.ink, background: C.blueBg, borderRadius: 8, padding: "6px 9px", lineHeight: 1.45 }}>
              <div style={{ fontWeight: 700 }}>✓ Its photos went onto “{d.reshoot_title || "another listing"}”</div>
              <div style={{ color: C.inkMid }}>
                {/^\d+$/.test(String(d.reshoot_of)) ? <a href={`https://www.etsy.com/listing/${d.reshoot_of}`} target="_blank" rel="noreferrer" style={{ color: C.blue }}>See it on Etsy</a> : "In Listing Manager"}
                {d.reshoot_by ? ` · ${d.reshoot_by}` : ""}{d.reshoot_at ? ` · ${new Date(d.reshoot_at).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}` : ""}
              </div>
              {d.merged && d.listing_id && Array.isArray(d.listed) && d.listed.length
                ? <div style={{ color: C.red, fontWeight: 700, marginTop: 3 }}>⚠ The listing made for this piece alone is still on {d.listed.map(x => x.label).join(", ")}. {onTakeDown ? <button onClick={() => { if (confirm(`Take the second listing down from ${d.listed.map(x => x.label).join(", ")} and delete it? On Etsy that is a real delete.`)) onTakeDown(); }}
                    style={{ marginLeft: 6, padding: "4px 10px", borderRadius: 8, border: "none", background: C.red, color: "#fff", fontSize: 12, fontWeight: 800, cursor: "pointer", fontFamily: "inherit" }}>Take it down now</button> : "Take it down in Listing Manager so there aren't two."}</div>
                : <div style={{ color: C.inkFaint }}>No new listing was made from this piece.</div>}
              {/* Where the listing it went onto is now, so a piece is never left on sale nowhere without it showing. */}
              {d.reshoot_listing_id ? <div style={{ marginTop: 5, display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                {Array.isArray(d.merged_on) && (d.merged_on.some(x => x.live)
                  ? d.merged_on.map(x => x.url ? <a key={x.key} href={x.url} target="_blank" rel="noreferrer" style={{ fontSize: 11, fontWeight: 700, borderRadius: 20, padding: "2px 9px", textDecoration: "none", color: x.live ? "#fff" : C.amber, background: x.live ? C.green : C.amberBg }}>{x.label}{x.live ? "" : ` · ${x.state === "expired" ? "expired" : "not on sale"}`} ↗</a> : null)
                  : <span style={{ color: C.red, fontWeight: 700 }}>⚠ That listing isn't on sale anywhere right now{d.merged_on.length ? ` (${d.merged_on.map(x => `${x.label}: ${x.state || "off"}`).join(", ")})` : ""}.</span>)}
                {onOpenMerged && <button onClick={onOpenMerged} style={{ padding: "4px 10px", borderRadius: 8, border: "none", background: C.ink, color: "#FAF0DC", fontSize: 12, fontWeight: 800, cursor: "pointer", fontFamily: "inherit" }}>Open that listing →</button>}
              </div>
                : d.merged && <div style={{ color: C.amber, fontWeight: 700, marginTop: 3 }}>It is an Etsy-only listing with no ERP copy, so it can't be put on Earth Editions from here. If it has expired, renew it from the Renew tab.</div>}
            </div>
          )}
          {listed.length > 0 && (
            <div style={{ fontSize: 12.5, color: C.ink, background: liveOn.length ? C.greenBg : C.amberBg, borderRadius: 8, padding: "7px 10px", lineHeight: 1.5 }}>
              <div style={{ fontWeight: 800 }}>{liveOn.length ? "✓ Listed" : "Uploaded, not on sale yet"}{d.written_title ? ` · ${d.written_title}` : ""}</div>
              {listed.map(x => (
                <div key={x.key}>{x.live ? "On sale on" : "Draft on"} <b>{x.label}</b>
                  {x.url && <> · <a href={x.url} target="_blank" rel="noreferrer" style={{ color: C.blue }}>{x.live ? "see it" : "open"}</a></>}</div>
              ))}
            </div>
          )}
          {status === "approved" && d.written_at && !writing && !listed.length && (
            <div style={{ fontSize: 12, color: C.ink, background: C.greenBg, borderRadius: 8, padding: "6px 9px", lineHeight: 1.45 }}>
              <div style={{ fontWeight: 700 }}>✓ {d.written_title}</div>
              {d.written_price && <div style={{ color: C.inkMid }}>{d.written_price}{d.written_rate ? ` · converted at ₹${d.written_rate}/$ (live)` : ""}</div>}
              {d.write_note && <div style={{ color: C.inkMid }}>AI: {d.write_note}</div>}
              {d.write_ebay && <div style={{ color: C.inkMid }}>The note says eBay: publish it there from Listing Manager.</div>}
              <div style={{ color: C.inkFaint }}>A draft so far. “Continue listing” opens the steps again: where it goes, the price, publish.</div>
            </div>
          )}
          {status === "approved" && d.write_error && !writing && <div style={{ fontSize: 12, color: C.red }}>{d.write_error}</div>}
          {status === "approved" && d.approved_by && <div style={{ fontSize: 11, color: C.inkFaint }}>Approved by {d.approved_by}{d.approved_at ? ` · ${new Date(d.approved_at).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}` : ""}</div>}
        </div>
      </div>
    </div>
  );
}
// On a phone these are thumb-sized: a third of the photo's width each, 38px tall.
const mini = { background: "transparent", border: "none", cursor: "pointer", fontSize: mob ? 17 : 13, color: C.inkFaint, padding: mob ? 0 : "0 4px", fontFamily: "inherit", ...(mob ? { flex: 1, minHeight: 38 } : {}) };
