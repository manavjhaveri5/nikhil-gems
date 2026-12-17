/* The first numbering of a shoot, by AI (Photos, src/ShootSort.jsx).

   Sir, 17 Dec 2026: "use a lil bit of ai to do the first numbering its tedious
   otherwise". Numbering 120 shots by hand is; and telling one stone from the
   next (or the same stone against another wall) is what a vision model is good
   at and counting colours is not.

   What is sent is small: the thumbnails, tiled into a few contact sheets with
   each shot's number drawn on it, in one request to the ERP's own AI route
   (/api/claude, which the meter counts under this file's name). Never the full
   photos. It answers with which numbers are the same piece and which are blank
   frames. The person still checks the grid: this only saves the first pass.
   If it can't answer, the rough guess in src/shootSort.js is used instead. */
import { fetchWithRetry } from "./aiClient.js";
import { DEMO_MODE } from "./utils.js";

const COLS = 6, ROWS = 5, TILE = 236, PER = COLS * ROWS;
const MODEL = "gpt-4.1";

const SYSTEM = `You sort a product photo shoot of crystals, minerals and carvings into pieces.
You are given contact sheets. Every tile is one shot, in the order it was taken, with its number in the corner. A tile marked ▶ is a frame from a video.
Group the tiles that show the same physical specimen.
- One specimen is shot several times in a row from different angles, usually ending with one or two videos. Different angles of one specimen can look quite different; a new specimen differs in shape, colour AND texture.
- The same specimen can come back later in the shoot, even against another background. Put those tiles in the same group.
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
export async function contactSheets(files, onProgress) {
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
      const label = `${at + i + 1}${f.kind === "video" ? " ▶" : ""}`;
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
  const { pieces, blank } = readNumbers(body.content?.[0]?.text, files.length);
  const id = v => files[v - 1].id;
  return { pieces: pieces.map(p => p.map(id)), blank: blank.map(id), usage: body.usage || null, model: body.model || MODEL };
}
