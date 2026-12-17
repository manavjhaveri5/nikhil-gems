/* Photos, the step between the upload and the piece cards: every shot of the
   shoot in one grid, in file-name order, each with the number of the piece it
   belongs to. A blank frame, or anything left out, has no number.

   Beside the grid is the list of pieces. Select a piece there, then click
   shots to put them in it or take them out, wherever they are in the shoot;
   the arrows reorder the pieces. Any shot opens full screen. When the numbers
   are right the person approves, and only then do the piece cards (note,
   stock card, Approve → draft) appear.

   The numbers the grid opens with are AI's first pass over the thumbnails
   (src/shootAi.js; Sir, 17 Dec 2026: numbering by hand is tedious). When it
   can't answer, the rough guess in src/shootSort.js stands in. */
import React, { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { C } from "./ui.jsx";
import { mob } from "./utils.js";
import { aiNumber } from "./shootAi.js";
import { signFiles, proposeSplits, wantsSort, howSaid, applyPieces, asUploaded, byName } from "./shootSort.js";

const shown = s => { const out = new Set([...(s?.seps || []), ...(s?.unused || [])]); return (s?.files || []).filter(f => f.kind !== "live" && !out.has(f.id)); };
const unread = f => !f.sig || f.flat == null;

/* Runs the sort when a shoot wants one: after its upload, or when a shoot that
   was never sorted is opened. `busy` holds it back while files are uploading. */
export function useShootSort({ shoot, shootRef, mutate, busy }) {
  const [phase, setPhase] = useState("");          // "" | "sorting"
  const [progress, setProgress] = useState(null);  // { done, total } while the shots are read
  const running = useRef(false);
  const tried = useRef(new Set());                 // shots that couldn't be read aren't asked for again

  const run = useCallback(async ({ again = false } = {}) => {
    if (running.current || !shootRef.current) return;
    running.current = true; setPhase("sorting"); setProgress(null);
    try {
      if (again) tried.current = new Set();
      const todo = (shootRef.current.files || []).filter(f => f.kind !== "live" && unread(f) && !tried.current.has(f.id));
      const sigs = todo.length ? await signFiles(todo, (done, total) => setProgress({ done, total })) : {};
      todo.forEach(f => tried.current.add(f.id));
      // The first numbering, by AI; the rough guess below is what's used if it can't answer.
      let ai = null, aiErr = "";
      setProgress(null); setPhase("ai");
      try { ai = await aiNumber(byName((shootRef.current.files || []).filter(f => f.kind !== "live"))); } catch (e) { aiErr = String(e?.message || e).slice(0, 140); }
      mutate(s => {
        const read = { ...s, files: (s.files || []).map(f => sigs[f.id] ? { ...f, ...sigs[f.id] } : f) };
        // Someone approved a piece while the shots were being read: its files stay where they are.
        if (Object.values(s.groupStatus || {}).some(v => v && v !== "suggested")) return read;
        const next = asUploaded(read);
        if (ai) {
          const have = new Set(next.files.map(f => f.id));
          const laid = applyPieces({ ...next, seps: ai.blank.filter(id => have.has(id)) }, ai.pieces.map(p => p.filter(id => have.has(id))));
          return { ...laid, sort_ok: false, sorted: { at: new Date().toISOString(), how: { ai: true, blanks: laid.seps.length, model: ai.model }, n: ai.pieces.length } };
        }
        const p = proposeSplits(next);
        p.how.aiErr = aiErr;
        return { ...next, seps: p.seps, breaks: p.breaks, sort_ok: false, sorted: { at: new Date().toISOString(), how: p.how, n: p.pieces } };
      }, { now: true });
    } finally { running.current = false; setPhase(""); setProgress(null); }
  }, [mutate, shootRef]);

  useEffect(() => {
    if (!shoot || busy || running.current || !wantsSort(shoot)) return;
    // Sorted already: only again when shots have come in since.
    if (shoot.sorted?.at && !shown(shoot).some(f => unread(f) && !tried.current.has(f.id))) return;
    run();
  }, [shoot, busy, run]);

  const reviewing = !!shoot?.sorted?.at && wantsSort(shoot);
  return {
    active: !busy && (!!phase || reviewing), phase, progress,
    again: () => run({ again: true }),
    setPieces: pieces => mutate(s => applyPieces(s, pieces)),
    approve: () => mutate(s => ({ ...s, sort_ok: true }), { now: true }),
  };
}

const btn = (bg, color, extra = {}) => ({ background: bg, color, border: "none", borderRadius: 8, padding: mob ? "11px 14px" : "9px 16px", fontSize: 13, fontWeight: 700, cursor: "pointer", fontFamily: "inherit", ...extra });
const ghost = (extra = {}) => ({ background: "transparent", color: C.inkMid, border: `1px solid ${C.border}`, borderRadius: 8, padding: mob ? "9px 11px" : "6px 11px", fontSize: 12, fontWeight: 600, cursor: "pointer", fontFamily: "inherit", ...extra });
const TONES = ["#B4532A", "#1F6F8B", "#5B7F2B", "#8E3B8A", "#B8860B", "#2B5FA8", "#A63D4A", "#3E7D6A", "#6B4FB0", "#7A5A2E"];
const tone = i => TONES[i % TONES.length];
const CELL = mob ? 74 : 104;

function Steps() {
  const step = (n, text, state) => (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 11.5, fontWeight: 700, color: state === "now" ? C.ink : C.inkFaint }}>
      <span style={{ width: 18, height: 18, borderRadius: 9, display: "inline-grid", placeItems: "center", fontSize: 10.5, background: state === "done" ? C.green : state === "now" ? C.ink : C.card, color: state === "next" ? C.inkFaint : "#fff" }}>{state === "done" ? "✓" : n}</span>
      {text}
    </span>
  );
  return (
    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: mob ? 8 : 12, marginBottom: 10 }}>
      {step(1, "Upload", "done")}<span style={{ color: C.inkFaint }}>→</span>
      {step(2, "Number the pieces", "now")}<span style={{ color: C.inkFaint }}>→</span>
      {step(3, "Notes and drafts", "next")}
    </div>
  );
}

// One shot, as large as the screen allows, with the arrows (and the arrow keys) to walk the shoot in file-name order.
function Viewer({ files, at, pieceOf, onMove, onClose }) {
  const f = files[at];
  useEffect(() => {
    const key = e => { if (e.key === "Escape") onClose(); else if (e.key === "ArrowRight") onMove(1); else if (e.key === "ArrowLeft") onMove(-1); };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onMove, onClose]);
  if (!f) return null;
  const n = pieceOf.get(f.id);
  const arrow = side => ({ position: "fixed", top: "50%", [side]: mob ? 6 : 18, transform: "translateY(-50%)", width: mob ? 40 : 52, height: mob ? 56 : 72, borderRadius: 10, border: "none", background: "rgba(255,255,255,.16)", color: "#fff", fontSize: 26, cursor: "pointer", fontFamily: "inherit" });
  return (
    <div onClick={onClose} style={{ position: "fixed", inset: 0, zIndex: 2000, background: "rgba(20,15,8,.92)", display: "grid", placeItems: "center", padding: mob ? 8 : 24 }}>
      {f.kind === "video"
        ? <video key={f.id} src={f.url} controls autoPlay muted playsInline style={{ maxWidth: "94vw", maxHeight: "86vh", borderRadius: 8 }} onClick={e => e.stopPropagation()} />
        : <img key={f.id} src={f.url || f.thumb} alt="" style={{ maxWidth: "94vw", maxHeight: "86vh", borderRadius: 8 }} onClick={e => e.stopPropagation()} />}
      <button onClick={e => { e.stopPropagation(); onMove(-1); }} disabled={at === 0} aria-label="Previous shot" style={{ ...arrow("left"), opacity: at === 0 ? .3 : 1 }}>‹</button>
      <button onClick={e => { e.stopPropagation(); onMove(1); }} disabled={at === files.length - 1} aria-label="Next shot" style={{ ...arrow("right"), opacity: at === files.length - 1 ? .3 : 1 }}>›</button>
      <button onClick={onClose} aria-label="Close" style={{ position: "fixed", top: 12, right: 14, width: 40, height: 40, borderRadius: 20, border: "none", background: "rgba(255,255,255,.16)", color: "#fff", fontSize: 20, cursor: "pointer", fontFamily: "inherit" }}>×</button>
      <div style={{ position: "fixed", bottom: 12, left: 0, right: 0, textAlign: "center", color: "#FAF0DC", fontSize: 12.5 }}>
        {n != null ? <b style={{ background: tone(n), borderRadius: 5, padding: "1px 8px", marginRight: 8 }}>Piece {n + 1}</b> : <span style={{ opacity: .7, marginRight: 8 }}>No piece</span>}
        {f.name} · {at + 1} of {files.length}
      </div>
    </div>
  );
}

export function SortReview({ shoot, groups, sort }) {
  const [sel, setSel] = useState(null);      // the piece being filled: its place in the list, or pieces.length for a new one
  const [newAt, setNewAt] = useState(null);  // where a new piece goes in the list (its number minus one); null = at the end
  const [view, setView] = useState(null);    // the shot open full screen: its place in file-name order
  const files = useMemo(() => byName((shoot.files || []).filter(f => f.kind !== "live")), [shoot.files]);
  const pieces = useMemo(() => groups.map(g => g.files.map(f => f.id)), [groups]);
  const pieceOf = useMemo(() => { const m = new Map(); pieces.forEach((p, i) => p.forEach(id => m.set(id, i))); return m; }, [pieces]);
  const move = useCallback(d => setView(v => v == null ? v : Math.max(0, Math.min(files.length - 1, v + d))), [files.length]);
  const close = useCallback(() => setView(null), []);
  const card = { background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12, padding: mob ? 12 : 16, marginBottom: 12 };

  if (sort.phase) {
    const p = sort.progress;
    return (
      <div style={card}>
        <Steps />
        <div style={{ fontSize: 14, fontWeight: 700, color: C.ink }}>Numbering the pieces…</div>
        <div style={{ fontSize: 12.5, color: C.inkMid, marginTop: 4 }}>{sort.phase === "ai" ? "AI is looking at the thumbnails and grouping the shots by piece. About a minute" : p ? `Looking at shot ${Math.min(p.done + 1, p.total)} of ${p.total}` : "Working out where each piece ends"}. Nothing to do yet.</div>
        {p && <div style={{ height: 6, background: C.card, borderRadius: 3, marginTop: 10, overflow: "hidden" }}><div style={{ width: `${Math.round(p.done / p.total * 100)}%`, height: "100%", background: C.green, transition: "width .2s" }} /></div>}
      </div>
    );
  }

  const picked = sel != null;
  const isNew = picked && sel >= pieces.length;
  // A click on a shot while a piece is selected: into that piece, or out of it if it is in it already.
  const toggle = id => {
    const cur = pieceOf.get(id);
    const next = pieces.map(p => p.filter(x => x !== id));
    const spot = isNew ? Math.min(newAt ?? next.length, next.length) : sel;
    if (cur !== sel) { if (isNew) next.splice(spot, 0, [id]); else next[sel] = [...next[sel], id]; }
    let at = spot;
    setNewAt(null);
    // A piece left with nothing in it is gone, and the ones after it move up.
    const empty = next.findIndex(p => !p.length);
    if (empty >= 0) { if (empty === at) at = null; else if (empty < at) at -= 1; }
    setSel(at);
    sort.setPieces(next);
  };
  const shift = (i, d) => {
    const j = i + d; if (j < 0 || j >= pieces.length) return;
    const next = [...pieces]; [next[i], next[j]] = [next[j], next[i]];
    if (sel === i) setSel(j); else if (sel === j) setSel(i);
    sort.setPieces(next);
  };
  const drop = i => {
    if (!window.confirm(`Take the number off all ${pieces[i].length} shot${pieces[i].length === 1 ? "" : "s"} of piece ${i + 1}? They stay in the grid with no number, and are left out unless you put them in a piece.`)) return;
    setSel(s => s == null ? s : s === i ? null : s > i ? s - 1 : s);
    sort.setPieces(pieces.filter((_, k) => k !== i));
  };
  const count = g => { const v = g.files.filter(f => f.kind === "video").length, ph = g.files.length - v; return [ph && `${ph} photo${ph === 1 ? "" : "s"}`, v && `${v} video${v === 1 ? "" : "s"}`].filter(Boolean).join(" · "); };
  const loose = files.length - pieceOf.size;

  const list = (
    <div style={mob ? { ...card, padding: 10, position: "sticky", top: 0, zIndex: 20, marginBottom: 10 } : { ...card, position: "sticky", top: 12, width: 270, flex: "none", maxHeight: "calc(100vh - 24px)", overflowY: "auto", marginBottom: 0 }}>
      <div style={{ fontSize: 13, fontWeight: 800, color: C.ink, marginBottom: 2 }}>Pieces · {pieces.length}</div>
      <div style={{ fontSize: 11.5, color: picked ? C.amber : C.inkFaint, fontWeight: picked ? 700 : 500, marginBottom: 8, lineHeight: 1.4 }}>
        {picked ? `Now click shots to put them in ${isNew ? `the new piece (it will be number ${Math.min(newAt ?? pieces.length, pieces.length) + 1})` : `piece ${sel + 1}`}, or take them out. Click the piece again when done.` : "Select a piece, then click shots to add or remove them."}
      </div>
      <div style={mob ? { display: "flex", gap: 6, overflowX: "auto", paddingBottom: 4, alignItems: "center" } : { display: "grid", gap: 2 }}>
        {groups.map((g, i) => {
          const on = sel === i, cover = g.files.find(f => f.kind === "photo") || g.files[0];
          const here = isNew && newAt === i;
          return (
            <React.Fragment key={g.id}>
            {i > 0 && <button onClick={() => { if (here) { setSel(null); setNewAt(null); } else { setNewAt(i); setSel(pieces.length); } }} aria-pressed={here}
              title={`New piece here, between ${i} and ${i + 1}: it becomes number ${i + 1}`}
              style={{ flex: "none", display: "flex", alignItems: "center", gap: 6, padding: mob ? "0 6px" : 0, height: mob ? "auto" : here ? 22 : 12, border: "none", background: "transparent", cursor: "pointer", fontFamily: "inherit", color: here ? tone(i) : C.inkFaint, fontSize: 11, fontWeight: 800 }}>
              {!mob && <span style={{ flex: 1, height: here ? 2 : 1, background: here ? tone(i) : C.border }} />}
              <span style={{ width: 18, height: 18, borderRadius: 9, border: `1px solid ${here ? tone(i) : C.border}`, background: here ? tone(i) : C.surface, color: here ? "#fff" : C.inkMid, display: "grid", placeItems: "center", lineHeight: 1 }}>+</span>
              {here && !mob && <span>new piece {i + 1} goes here</span>}
              {!mob && <span style={{ flex: 1, height: here ? 2 : 1, background: here ? tone(i) : C.border }} />}
            </button>}
            <div onClick={() => { setNewAt(null); setSel(on ? null : i); }} role="button" aria-pressed={on}
              style={{ display: "flex", alignItems: "center", gap: 7, flex: "none", padding: "5px 6px", borderRadius: 9, cursor: "pointer", border: `2px solid ${on ? tone(i) : "transparent"}`, background: on ? C.card : "transparent" }}>
              <span style={{ width: 24, height: 24, borderRadius: 6, background: tone(i), color: "#fff", fontSize: 12.5, fontWeight: 800, display: "grid", placeItems: "center", flex: "none" }}>{i + 1}</span>
              {cover?.thumb && <img src={cover.thumb} alt="" style={{ width: 30, height: 30, borderRadius: 5, objectFit: "cover", flex: "none" }} />}
              {!mob && <span style={{ fontSize: 11.5, color: C.inkMid, flex: 1, minWidth: 0 }}>{count(g)}</span>}
              {(!mob || on) && <span style={{ display: "flex", gap: 2, flex: "none" }} onClick={e => e.stopPropagation()}>
                <button onClick={() => shift(i, -1)} disabled={i === 0} title="Move this piece earlier" style={ghost({ padding: "2px 6px", opacity: i === 0 ? .3 : 1 })}>{mob ? "◀" : "▲"}</button>
                <button onClick={() => shift(i, 1)} disabled={i === pieces.length - 1} title="Move this piece later" style={ghost({ padding: "2px 6px", opacity: i === pieces.length - 1 ? .3 : 1 })}>{mob ? "▶" : "▼"}</button>
                <button onClick={() => drop(i)} title="Not a piece: take the number off its shots" style={ghost({ padding: "2px 6px" })}>×</button>
              </span>}
            </div>
            </React.Fragment>
          );
        })}
        <div onClick={() => { const on = isNew && newAt == null; setNewAt(null); setSel(on ? null : pieces.length); }} role="button" aria-pressed={isNew && newAt == null}
          style={{ display: "flex", alignItems: "center", gap: 7, flex: "none", padding: "5px 6px", borderRadius: 9, cursor: "pointer", border: `2px ${isNew && newAt == null ? "solid" : "dashed"} ${isNew && newAt == null ? tone(pieces.length) : C.border}`, fontSize: 12, fontWeight: 700, color: C.inkMid }}>
          <span style={{ width: 24, height: 24, borderRadius: 6, background: C.card, display: "grid", placeItems: "center", flex: "none" }}>+</span>New piece at the end
        </div>
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 10 }}>
        <button onClick={sort.approve} disabled={!pieces.length} style={btn(C.green, "#fff", { flex: "1 1 100%", opacity: pieces.length ? 1 : .5 })}>✓ Numbers are right · {pieces.length} piece{pieces.length === 1 ? "" : "s"}</button>
        <button onClick={() => { if (window.confirm("Number the whole shoot afresh? The changes made here are replaced.")) { setSel(null); sort.again(); } }} style={ghost({ flex: 1 })}>Number again</button>
      </div>
    </div>
  );

  return (
    <div>
      <div style={card}>
        <Steps />
        <div style={{ fontSize: 15, fontWeight: 800, color: C.ink }}>Every shot, with its piece number</div>
        <div style={{ fontSize: 12.5, color: C.inkMid, marginTop: 5, lineHeight: 1.5 }}>
          The shots are in file-name order. {howSaid(shoot.sorted?.how)} {loose > 0 && <>{loose} shot{loose === 1 ? " has" : "s have"} no number and {loose === 1 ? "is" : "are"} left out. </>}
          <b>To change a piece:</b> select it in the list, then click the shots that belong to it. <b>⤢</b> opens a shot full screen.
        </div>
      </div>

      <div style={mob ? {} : { display: "flex", gap: 14, alignItems: "flex-start" }}>
        {mob && list}
        <div style={{ ...card, flex: 1, minWidth: 0, marginBottom: 12, display: "grid", gridTemplateColumns: `repeat(auto-fill, minmax(${CELL}px, 1fr))`, gap: mob ? 6 : 8 }}>
          {files.map((f, k) => {
            const n = pieceOf.get(f.id), inSel = picked && n === sel;
            return (
              <div key={f.id} onClick={() => picked ? toggle(f.id) : setView(k)} title={picked ? (inSel ? "Take it out of this piece" : "Put it in this piece") : f.name}
                style={{ position: "relative", aspectRatio: "1", borderRadius: 8, overflow: "hidden", background: C.card, cursor: "pointer",
                  outline: inSel ? `3px solid ${tone(n)}` : "none", outlineOffset: -3, opacity: picked && !inSel ? .5 : n == null ? .6 : 1 }}>
                {f.thumb ? <img src={f.thumb} alt="" loading="lazy" style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />
                  : <div style={{ display: "grid", placeItems: "center", height: "100%", fontSize: 22 }}>{f.kind === "video" ? "🎬" : "🖼"}</div>}
                {n != null && <span style={{ position: "absolute", left: 4, top: 4, minWidth: 22, height: 22, padding: "0 5px", borderRadius: 6, background: tone(n), color: "#fff", fontSize: 13, fontWeight: 800, display: "grid", placeItems: "center", boxShadow: "0 1px 4px rgba(0,0,0,.4)" }}>{n + 1}</span>}
                {f.kind === "video" && <span style={{ position: "absolute", left: 4, bottom: 4, background: "rgba(0,0,0,.65)", color: "#fff", fontSize: 10, fontWeight: 700, borderRadius: 4, padding: "0 5px" }}>▶{f.dur ? ` ${Math.round(f.dur)}s` : ""}</span>}
                <button onClick={e => { e.stopPropagation(); setView(k); }} title="Open full screen" aria-label="Open full screen"
                  style={{ position: "absolute", right: 3, top: 3, width: mob ? 28 : 24, height: mob ? 28 : 24, borderRadius: 6, border: "none", background: "rgba(0,0,0,.55)", color: "#fff", fontSize: 13, cursor: "pointer", fontFamily: "inherit", padding: 0 }}>⤢</button>
              </div>
            );
          })}
        </div>
        {!mob && list}
      </div>

      {view != null && <Viewer files={files} at={view} pieceOf={pieceOf} onMove={move} onClose={close} />}
    </div>
  );
}
