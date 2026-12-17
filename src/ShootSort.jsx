/* Photos, the step between the upload and the pieces: the shoot is sorted into
   pieces by itself (src/shootSort.js), the sort is shown as rows of small
   shots, and the person approves it or changes it. Only then do the piece
   cards (note, stock card, Approve → draft) appear.

   Upload → sort → show the sort → approve or change (Sir, 17 Dec 2026).

   A split made here is an ordinary break, the same one a click on a gap makes
   in a piece card, so nothing is lost by approving: it can still be changed
   after. */
import React, { useState, useEffect, useRef, useCallback } from "react";
import { C } from "./ui.jsx";
import { mob } from "./utils.js";
import { signFiles, proposeSplits, wantsSort, howSaid, movePiece } from "./shootSort.js";

const shown = s => { const out = new Set([...(s?.seps || []), ...(s?.unused || [])]); return (s?.files || []).filter(f => f.kind !== "live" && !out.has(f.id)); };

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
      const todo = shown(shootRef.current).filter(f => (!f.sig || f.flat == null) && !tried.current.has(f.id));
      const sigs = todo.length ? await signFiles(todo, (done, total) => setProgress({ done, total })) : {};
      todo.forEach(f => tried.current.add(f.id));
      mutate(s => {
        const next = { ...s, files: (s.files || []).map(f => sigs[f.id] ? { ...f, ...sigs[f.id] } : f) };
        // Someone approved a piece while the shots were being read: its files stay where they are.
        if (Object.values(s.groupStatus || {}).some(v => v && v !== "suggested")) return next;
        // The blank frames the last sort set aside are looked at afresh; a hand shot marked by a person stays.
        const before = new Set(s.sorted?.blanks || []);
        next.seps = (s.seps || []).filter(id => !before.has(id));
        const p = proposeSplits(next);
        return { ...next, seps: [...next.seps, ...p.seps], breaks: p.breaks, sort_ok: false, sorted: { at: new Date().toISOString(), how: p.how, doubt: p.doubt, n: p.pieces, blanks: p.seps } };
      }, { now: true });
    } finally { running.current = false; setPhase(""); setProgress(null); }
  }, [mutate, shootRef]);

  useEffect(() => {
    if (!shoot || busy || running.current || !wantsSort(shoot)) return;
    // Sorted already: only again when shots have come in since.
    if (shoot.sorted?.at && !shown(shoot).some(f => (!f.sig || f.flat == null) && !tried.current.has(f.id))) return;
    run();
  }, [shoot, busy, run]);

  const reviewing = !!shoot?.sorted?.at && wantsSort(shoot);
  return {
    active: !busy && (phase === "sorting" || reviewing), phase, progress,
    again: () => run({ again: true }),
    moveInto: (g, into) => mutate(s => movePiece(s, g.files.map(f => f.id), into.files.map(f => f.id))),
    // Not a piece at all (a hand shot, a test frame): out of the strip and into "Left out", where it can be put back.
    leaveOut: g => mutate(s => { const ids = new Set(g.files.map(f => f.id)); return { ...s, unused: [...new Set([...(s.unused || []), ...ids])], breaks: (s.breaks || []).filter(id => !ids.has(id)) }; }),
    approve: () => mutate(s => ({ ...s, sort_ok: true }), { now: true }),
    byHand: () => mutate(s => ({ ...s, breaks: [], sort_ok: true, sorted: { ...(s.sorted || {}), doubt: [] } }), { now: true }),
  };
}

const btn = (bg, color, extra = {}) => ({ background: bg, color, border: "none", borderRadius: 8, padding: mob ? "11px 14px" : "9px 16px", fontSize: 13, fontWeight: 700, cursor: "pointer", fontFamily: "inherit", ...extra });
const ghost = (extra = {}) => ({ background: "transparent", color: C.inkMid, border: `1px solid ${C.border}`, borderRadius: 8, padding: mob ? "10px 12px" : "7px 12px", fontSize: 12, fontWeight: 600, cursor: "pointer", fontFamily: "inherit", ...extra });
const SZ = mob ? 54 : 68;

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
      {step(2, "Check the sort", "now")}<span style={{ color: C.inkFaint }}>→</span>
      {step(3, "Notes and drafts", "next")}
    </div>
  );
}

// The gap between two shots of a piece: a click splits the piece there. It says so, so nobody has to guess.
function Gap({ doubt, onClick, title }) {
  const [hover, setHover] = useState(false);
  const on = doubt || hover;
  return (
    <button onClick={onClick} onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)} title={title}
      style={{ width: doubt ? 44 : mob ? 26 : 22, height: SZ, padding: 0, border: "none", background: "transparent", cursor: "pointer", display: "grid", placeItems: "center", flex: "none", fontFamily: "inherit" }}>
      <span style={{ display: "grid", placeItems: "center", gap: 1, width: doubt ? 40 : mob ? 22 : 18, height: doubt ? SZ - 6 : hover ? SZ - 10 : 30, borderRadius: 6,
        background: doubt ? C.amberBg : hover ? C.card : "transparent", color: doubt ? C.amber : hover ? C.ink : C.inkFaint,
        border: `1px ${on ? "solid" : "dashed"} ${doubt ? C.amber : C.border}`, fontSize: 12, fontWeight: 800, lineHeight: 1.1 }}>
        {doubt && <span>?</span>}
        <span>✂</span>
        {doubt && <span style={{ fontSize: 9.5 }}>split</span>}
      </span>
    </button>
  );
}

export function SortReview({ shoot, groups, sort, onToggle, onJoin, onPreview }) {
  const card = { background: C.surface, border: `1px solid ${C.border}`, borderRadius: 12, padding: mob ? 12 : 16, marginBottom: 12 };
  if (sort.phase === "sorting") {
    const p = sort.progress;
    return (
      <div style={card}>
        <Steps />
        <div style={{ fontSize: 14, fontWeight: 700, color: C.ink }}>Sorting the shoot into pieces…</div>
        <div style={{ fontSize: 12.5, color: C.inkMid, marginTop: 4 }}>{p ? `Looking at shot ${Math.min(p.done + 1, p.total)} of ${p.total}` : "Working out where each piece ends"}. Nothing to do yet.</div>
        {p && <div style={{ height: 6, background: C.card, borderRadius: 3, marginTop: 10, overflow: "hidden" }}><div style={{ width: `${Math.round(p.done / p.total * 100)}%`, height: "100%", background: C.green, transition: "width .2s" }} /></div>}
      </div>
    );
  }
  const breaks = new Set(shoot.breaks || []);
  const doubt = new Set(shoot.sorted?.doubt || []);
  const unsure = groups.reduce((n, g) => n + g.files.filter((f, i) => doubt.has(f.id) && (i < g.files.length - 1 || breaks.has(f.id))).length, 0);
  const one = groups.length === 1;
  const count = g => { const v = g.files.filter(f => f.kind === "video").length, ph = g.files.length - v; return [ph && `${ph} photo${ph === 1 ? "" : "s"}`, v && `${v} video${v === 1 ? "" : "s"}`].filter(Boolean).join(" · "); };
  return (
    <div>
      <div style={card}>
        <Steps />
        <div style={{ fontSize: 15, fontWeight: 800, color: C.ink }}>
          {one ? "This looks like one piece" : `Sorted into ${groups.length} pieces. Is this right?`}
        </div>
        <div style={{ fontSize: 12.5, color: C.inkMid, marginTop: 5, lineHeight: 1.5 }}>
          {howSaid(shoot.sorted?.how)} Each row below is one piece.
          {" "}Press the <b>✂</b> between two shots to split a piece there. A piece shot in two goes: use <b>Same as another piece…</b> on its row. <b>Join</b> puts two pieces back together.
          {!shoot.sorted?.how?.rule && <> <b>To have it split exactly:</b> between pieces take one photo of nothing (a blank wall, or with the lens covered).</>}
          {unsure > 0 && <> The <span style={{ background: C.amberBg, color: C.amber, fontWeight: 800, borderRadius: 4, padding: "0 5px" }}>?</span> marks {unsure === 1 ? "the one place" : `the ${unsure} places`} it wasn't sure of: look at {unsure === 1 ? "that" : "those"} first.</>}
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 12 }}>
          <button onClick={sort.approve} style={btn(C.green, "#fff", mob ? { flex: "1 1 100%" } : {})}>✓ The sort is right · {groups.length} piece{one ? "" : "s"}</button>
          <button onClick={sort.again} title="Throw away the changes made here and sort the shoot afresh" style={ghost()}>Sort again</button>
          {!one && <button onClick={sort.byHand} title="Put everything back in one piece and split it yourself" style={ghost()}>Don't sort, I'll split it</button>}
        </div>
      </div>

      {groups.map((g, gi) => {
        const last = g.files[g.files.length - 1], nextG = groups[gi + 1];
        const joinable = nextG && breaks.has(last.id);
        return (
          <React.Fragment key={g.id}>
            <div style={{ ...card, padding: mob ? 10 : 12, marginBottom: 0 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 7 }}>
                <div style={{ fontSize: 12.5, fontWeight: 800, color: C.ink }}>Piece {g.n} <span style={{ fontWeight: 500, color: C.inkFaint }}>· {count(g)}</span></div>
                <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                {g.files.length <= 2 && <button onClick={() => sort.leaveOut(g)} title="A hand shot or a test frame: take it out of the shoot (it goes to Left out, below)" style={ghost({ padding: mob ? "7px 9px" : "3px 9px", fontSize: 11 })}>Not a piece · leave out</button>}
                {groups.length > 1 && (
                  <select value="" onChange={e => { const into = groups.find(x => x.id === e.target.value); if (into) sort.moveInto(g, into); }}
                    title="These shots are of a piece that is further up or down: put them with it"
                    style={{ fontSize: mob ? 16 : 12, fontFamily: "inherit", color: C.inkMid, background: C.surface, border: `1px solid ${C.border}`, borderRadius: 7, padding: mob ? "7px 8px" : "4px 6px", maxWidth: 170 }}>
                    <option value="">Same as another piece…</option>
                    {groups.filter(x => x.id !== g.id).map(x => <option key={x.id} value={x.id}>Put with piece {x.n}</option>)}
                  </select>
                )}
                </div>
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", rowGap: 6, alignItems: "center" }}>
                {g.files.map((f, i) => (
                  <React.Fragment key={f.id}>
                    <div onClick={() => onPreview(f)} title={f.name} style={{ position: "relative", width: SZ, height: SZ, borderRadius: 7, overflow: "hidden", background: C.card, cursor: "pointer", flex: "none" }}>
                      {f.thumb ? <img src={f.thumb} alt="" loading="lazy" style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />
                        : <div style={{ display: "grid", placeItems: "center", height: "100%", fontSize: 20 }}>{f.kind === "video" ? "🎬" : "🖼"}</div>}
                      {f.kind === "video" && <div style={{ position: "absolute", left: 3, bottom: 3, background: "rgba(0,0,0,.65)", color: "#fff", fontSize: 9.5, fontWeight: 700, borderRadius: 4, padding: "0 4px" }}>▶{f.dur ? ` ${Math.round(f.dur)}s` : ""}</div>}
                    </div>
                    {i < g.files.length - 1 && <Gap doubt={doubt.has(f.id)} onClick={() => onToggle(f.id)} title={doubt.has(f.id) ? "Not sure these two are the same piece. Click to split here" : "Split the piece here"} />}
                  </React.Fragment>
                ))}
              </div>
            </div>
            {nextG ? (
              <div style={{ display: "flex", alignItems: "center", gap: 10, margin: "5px 0" }}>
                <div style={{ flex: 1, height: 1, background: C.border }} />
                {joinable && doubt.has(last.id) && <span style={{ background: C.amberBg, color: C.amber, fontSize: 11, fontWeight: 800, borderRadius: 5, padding: "2px 7px" }}>? not sure these are two pieces</span>}
                <button onClick={() => onJoin(g, nextG)} style={ghost({ padding: mob ? "8px 12px" : "3px 10px", fontSize: 11 })}>⤒ Join {g.n} and {nextG.n}{joinable ? "" : " (hand shot between)"}</button>
                <div style={{ flex: 1, height: 1, background: C.border }} />
              </div>
            ) : <div style={{ height: 12 }} />}
          </React.Fragment>
        );
      })}

      {groups.length > 6 && (
        <div style={{ display: "flex", justifyContent: mob ? "stretch" : "flex-end", marginBottom: 12 }}>
          <button onClick={sort.approve} style={btn(C.green, "#fff", mob ? { flex: 1 } : {})}>✓ The sort is right · {groups.length} pieces</button>
        </div>
      )}
    </div>
  );
}
