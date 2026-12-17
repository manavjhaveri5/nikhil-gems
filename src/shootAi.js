/* The first numbering of a shoot, by AI (Photos, src/ShootSort.jsx).

   Sir, 17 Dec 2026: "use a lil bit of ai to do the first numbering its tedious
   otherwise". Numbering 120 shots by hand is; and telling one stone from the
   next (or the same stone against another wall) is what a vision model is good
   at and counting colours is not.

   What is sent is small: the thumbnails, tiled into a few contact sheets with
   each shot's number drawn on it (30 a sheet), in one request to the ERP's own AI route
   (/api/claude, which the meter counts under this file's name). Never the full
   photos. It answers with which numbers are the same piece and which are blank
   frames. The person still checks the grid: this only saves the first pass.
   If it can't answer, the rough guess in src/shootSort.js is used instead. */
import { fetchWithRetry } from "./aiClient.js";
import { DEMO_MODE } from "./utils.js";

const COLS = 6, ROWS = 5, TILE = 236, PER = COLS * ROWS;   // 30 a sheet: about a rupee for a shoot of 120 (Sir, 17 Dec 2026: why spend more)
const MODEL = "gpt-4.1";

const SYSTEM = `You sort a product photo shoot of crystals, minerals and carvings into pieces.
You are given contact sheets. Every tile is one shot, in the order it was taken, with its number in the corner. A tile marked ▶ is a frame from a video.
Group the tiles that show the same physical specimen.
- THE ORDER MATTERS MOST. The photographer takes one specimen at a time: a few photos, then its video (sometimes two), then the next specimen. So a piece is a run of neighbouring tiles, and a video belongs with the photos just before it. After a video, the next photo is normally a new specimen.
- Different angles of one specimen can look quite different, and two different specimens of the same mineral can look alike. When unsure, trust the order: keep neighbouring tiles together, and never take some tiles out of a run to put them with a piece elsewhere.
- Only when a whole run is clearly the same specimen as an earlier one (shot again, perhaps against another background) do the two runs share a group.
- Two specimens of the same mineral are still two pieces if their shapes differ.
- A tile with no specimen in it (a bare wall, a covered lens, an empty hand, a blur) is "blank".
Every tile number appears exactly once, in a piece or in blank.
Answer with JSON only: {"pieces":[[1,2,3,4],[5,6,7]],"blank":[8]}`;

async function tileOf(f) {
  const src = f.thumb || (f.kind === "photo" ? f.url : "");
  if (!src) return null;
  try { const r = await fetch(src, { mode: "cors" }); return r.ok ? await createImageBitmap(await r.blob()) : null; } catch { return null; }
}

// The shoot as contact sheets: 30 shots a sheet, each with its number on it.
export async function contactSheets(files, onProgress, { COLS = 6, ROWS = 5, TILE = 236, labelOf } = {}) {
  const PER = COLS * ROWS;
  const sheets = [];
  let done = 0;
  for (let at = 0; at < files.length; at += PER) {
    const part = files.slice(at, at + PER);
    const bitmaps = await Promise.all(part.map(async f => { const b = await tileOf(f); onProgress?.(++done, files.length); return b; }));
    const cv = document.createElement("canvas");
    cv.width = COLS * TILE; cv.height = Math.ceil(part.length / COLS) * TILE;
    const x = cv.getContext("2d");
    x.fillStyle = "#fff"; x.fillRect(0, 0, cv.width, cv.height);
    part.forEach((f, i) => {
      const px = (i % COLS) * TILE, py = Math.floor(i / COLS) * TILE, b = bitmaps[i];
      if (b) { const side = Math.min(b.width, b.height); x.drawImage(b, (b.width - side) / 2, (b.height - side) / 2, side, side, px + 2, py + 2, TILE - 4, TILE - 4); b.close?.(); }
      else { x.fillStyle = "#ddd"; x.fillRect(px + 2, py + 2, TILE - 4, TILE - 4); }
      const label = labelOf ? labelOf(f, at + i) : `${at + i + 1}${f.kind === "video" ? " ▶" : ""}`;
      x.font = "bold 30px sans-serif"; x.textBaseline = "top";
      const w = x.measureText(label).width + 14;
      x.fillStyle = "#000"; x.fillRect(px + 2, py + 2, w, 38);
      x.fillStyle = "#fff"; x.fillText(label, px + 9, py + 6);
    });
    sheets.push(cv.toDataURL("image/jpeg", 0.82).split(",")[1]);
  }
  return sheets;
}

/* What the model said, made safe to use: numbers that exist, each once. One it
   forgot goes with the shot before it (shots of a piece are taken in a row),
   unless that shot is blank. */
export function readNumbers(text, n) {
  const m = String(text || "").match(/\{[\s\S]*\}/);
  if (!m) throw new Error("no answer to read");
  const said = JSON.parse(m[0]);
  const seen = new Set(), ok = v => Number.isInteger(v) && v >= 1 && v <= n && !seen.has(v) && (seen.add(v), true);
  const pieces = (Array.isArray(said.pieces) ? said.pieces : []).map(p => (Array.isArray(p) ? p : []).map(Number).filter(ok)).filter(p => p.length);
  const blank = (Array.isArray(said.blank) ? said.blank : []).map(Number).filter(ok);
  if (!pieces.length) throw new Error("it found no pieces");
  const at = new Map();
  pieces.forEach((p, i) => p.forEach(v => at.set(v, i)));
  for (let v = 1; v <= n; v++) if (!seen.has(v)) { const i = at.get(v - 1); if (i != null) { pieces[i].push(v); at.set(v, i); } else blank.push(v); }
  pieces.forEach(p => p.sort((a, b) => a - b));
  pieces.sort((a, b) => a[0] - b[0]);
  return { pieces, blank: blank.sort((a, b) => a - b) };
}

/* The order the shoot was taken in is held to, whatever the model said: one
   piece at a time, photos then its video. A stretch of the shoot runs from
   after one video to the end of the next. If the model took some shots out of
   a stretch and sent them to a piece that lives elsewhere, while their
   neighbours stayed in a piece of this stretch, they are brought back to the
   neighbour's piece. A whole stretch given to an earlier piece (the stone shot
   again) is left alone. kinds: "photo" | "video" for shot 1..n. */
export function holdOrder({ pieces, blank }, kinds) {
  const n = kinds.length, at = new Array(n + 1).fill(-1);
  pieces.forEach((p, i) => p.forEach(v => { at[v] = i; }));
  let from = 1;
  for (let v = 1; v <= n; v++) {
    const ends = v === n || (kinds[v - 1] === "video" && kinds[v] !== "video");
    if (!ends) continue;
    const run = []; for (let k = from; k <= v; k++) if (at[k] >= 0) run.push(k);
    from = v + 1;
    // A piece is at home in this stretch when all its shots are in it.
    const inRun = new Map(); run.forEach(k => inRun.set(at[k], (inRun.get(at[k]) || 0) + 1));
    const home = new Set([...inRun].filter(([i, c]) => c === pieces[i].length).map(([i]) => i));
    if (!home.size || home.size === inRun.size) continue;
    for (const k of run) {
      if (home.has(at[k])) continue;
      let best = -1, gap = Infinity;
      for (const j of run) if (home.has(at[j]) && Math.abs(j - k) < gap) { gap = Math.abs(j - k); best = at[j]; }
      if (best >= 0) at[k] = best;
    }
  }
  const out = new Map();
  for (let v = 1; v <= n; v++) if (at[v] >= 0) { if (!out.has(at[v])) out.set(at[v], []); out.get(at[v]).push(v); }
  return { pieces: [...out.values()].sort((a, b) => a[0] - b[0]), blank };
}

/* files: the shoot's shots in file-name order. Answers { pieces: [[file ids]],
   blank: [file ids], usage }. Throws when it couldn't be done; the caller falls
   back to the rough guess. Not run in the demo, which would spend real money. */
export async function aiNumber(files, onProgress) {
  if (DEMO_MODE && !window.__allowAiInDemo) throw new Error("not run in the demo");
  if (files.length < 2) throw new Error("nothing to sort");
  const sheets = await contactSheets(files, onProgress);
  const res = await fetchWithRetry("/api/claude", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-ai-feature": "photos-numbering" },
    body: JSON.stringify({
      model: MODEL, temperature: 0, max_tokens: 4000,
      messages: [
        { role: "system", content: SYSTEM },
        { role: "user", content: [
          { type: "text", text: `${files.length} shots, numbered 1 to ${files.length}, on ${sheets.length} sheet${sheets.length === 1 ? "" : "s"}.` },
          ...sheets.map(data => ({ type: "image", source: { media_type: "image/jpeg", data } })),
        ] },
      ],
    }),
  }, { tries: 1, timeoutMs: 150000 });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.error) throw new Error(body.error?.message || `the AI route answered ${res.status}`);
  const { pieces, blank } = holdOrder(readNumbers(body.content?.[0]?.text, files.length), files.map(f => f.kind));
  const id = v => files[v - 1].id;
  return { pieces: pieces.map(p => p.map(id)), blank: blank.map(id), usage: body.usage || null, model: body.model || MODEL };
}

/* The one line that says what each piece is, for the person to confirm
   (Sir, 17 Dec 2026): "cubic green apophyllite specimen with some stilbite",
   "brazilian kyanite skull", "scolecite specimen", "black calcite specimen".
   One request for the whole shoot: each piece's cover photo on a sheet with
   its piece number, twelve to a sheet so the stone can be seen. */
const NAME_SYSTEM = `You name crystals, minerals and carvings for a gem dealer's stock notes.
Each tile is one piece, with its piece number in the corner. Write one short line per piece saying what it is, the way a dealer jots it down:
"cubic green apophyllite specimen with some stilbite", "brazilian kyanite skull", "scolecite specimen", "black calcite specimen", "ruby in fuchsite sphere", "ocean jasper freeform".
- Lower case. The mineral, with its colour or habit when that tells it apart, then the form: specimen, cluster, sphere, skull, tower, freeform, slab, geode, carving.
- Mention a second mineral only when it is plainly there. Mention a country only when the look is typical of it.
- No sizes, prices, grades or selling words. If you are not sure of the mineral, give your best guess anyway.
Answer with JSON only: {"names":{"1":"...","2":"..."}}`;

export async function aiNames(pieces) {
  if (DEMO_MODE && !window.__allowAiInDemo) throw new Error("not run in the demo");
  const covers = pieces.map(x => ({ ...x.cover, n: x.n })).filter(c => c.thumb || c.url);
  if (!covers.length) throw new Error("no photos to look at");
  const sheets = await contactSheets(covers, null, { COLS: 4, ROWS: 3, TILE: 380, labelOf: f => `${f.n}` });
  const res = await fetchWithRetry("/api/claude", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-ai-feature": "photos-naming" },
    body: JSON.stringify({
      model: MODEL, temperature: 0, max_tokens: 3000,
      messages: [
        { role: "system", content: NAME_SYSTEM },
        { role: "user", content: [
          { type: "text", text: `${covers.length} pieces. Their numbers: ${covers.map(c => c.n).join(", ")}.` },
          ...sheets.map(data => ({ type: "image", source: { media_type: "image/jpeg", data } })),
        ] },
      ],
    }),
  }, { tries: 1, timeoutMs: 150000 });
  const body = await res.json().catch(() => ({}));
  if (body.error) throw new Error(body.error?.message || "the AI route refused");
  const m = String(body.content?.[0]?.text || "").match(/\{[\s\S]*\}/);
  if (!m) throw new Error("no answer to read");
  const names = JSON.parse(m[0]).names || {};
  const out = {};
  for (const c of covers) { const v = String(names[c.n] ?? names[String(c.n)] ?? "").replace(/\s+/g, " ").trim().slice(0, 140); if (v) out[c.n] = v; }
  if (!Object.keys(out).length) throw new Error("it named nothing");
  return out;
}
