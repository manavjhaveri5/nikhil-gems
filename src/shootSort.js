/* Sorting a shoot into pieces by itself (Photos module, src/PhotoShoots.jsx).

   A shoot comes in as one long strip. Bapu's hand shot between pieces splits
   it, but when there is none the whole shoot was one piece. So once the upload
   is done the strip is sorted here, the sort is shown, and the person approves
   it or changes it (src/ShootSort.jsx). No AI and nothing to pay for: it runs
   in the browser on the small thumbnails.

   Three things say "a new piece starts here", strongest first:
   1. The shot looks different from the last few of the piece so far. Each
      thumbnail is boiled down to what colours sit in its middle, where the
      piece is held; the hand and the garden behind are in every shot, so they
      cancel out.
   2. The video. Whoever shoots usually films each piece last (or first). Which
      of the two this shoot does is read from the shots themselves, and a
      video on that side of a boundary makes a split there likelier.
   3. A pause. Swapping pieces takes longer than turning one. Only used when
      the files kept their shooting times.

   It is a first guess and says where it is unsure. The splits it makes are
   ordinary breaks, the same as a click on a gap, so every one can be undone. */

const N = 32;                    // each thumbnail is read at 32 × 32
const HUES = 12, GREYS = 5;
const BINS = HUES * 2 + GREYS;   // 12 hues × pale/strong, then five greys from black to white
const RECENT = 4;                // a shot is compared with this many before it in the piece
const DEFAULT_CUT = 0.3;
const FLAT = 16;                 // below this a frame has nothing in it: a blank wall, or the lens covered

/* The blank frame between pieces is the one sign that is certain. Where a
   shoot has them (two or more), it is split there and nowhere else, and the
   blank frames are left out by themselves; what the colours suggest is only
   marked "?" for the person to accept with a tap. A shoot without them is
   split on the colours as a first guess (Sir, 17 Dec 2026: no AI). */
export const isBlank = f => f?.kind === "photo" && f.flat != null && f.flat < FLAT;

/* What colours are in the middle of the picture, as 29 numbers. Square roots
   of the shares, so two signatures multiply into how alike they are. */
export async function signatureOf(blob) {
  const bmp = await createImageBitmap(blob);
  try {
    const cv = document.createElement("canvas");
    cv.width = cv.height = N;
    const ctx = cv.getContext("2d", { willReadFrequently: true });
    const side = Math.min(bmp.width, bmp.height);
    ctx.drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, N, N);
    const px = ctx.getImageData(0, 0, N, N).data;
    const h = new Float32Array(BINS);
    const mid = (N - 1) / 2, spread = 2 * (N * 0.3) ** 2;
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      const i = (y * N + x) * 4;
      const r = px[i] / 255, g = px[i + 1] / 255, b = px[i + 2] / 255;
      const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
      const sat = max ? d / max : 0;
      // The middle counts most: the edges are hand, wall and garden.
      const w = Math.exp(-((x - mid) ** 2 + (y - mid) ** 2) / spread);
      if (sat < 0.18 || max < 0.14) {
        // Shared between the two nearest greys, so a little more or less sun doesn't move it to another box.
        const p = Math.min(GREYS - 1, max * (GREYS - 1)), lo = Math.floor(p), f = p - lo;
        h[HUES * 2 + lo] += w * (1 - f);
        if (lo + 1 < GREYS) h[HUES * 2 + lo + 1] += w * f;
      } else {
        let hue = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
        if (hue < 0) hue += 6;
        const p = hue * HUES / 6, lo = Math.floor(p) % HUES, f = p - Math.floor(p), strong = sat >= 0.5 ? HUES : 0;
        h[strong + lo] += w * (1 - f);
        h[strong + (lo + 1) % HUES] += w * f;
      }
    }
    let sum = 0;
    for (const v of h) sum += v;
    const out = new Uint8Array(BINS);
    for (let i = 0; i < BINS; i++) out[i] = Math.round(Math.sqrt(h[i] / (sum || 1)) * 255);
    /* How much is in the frame: it is cut into 6 × 6 blocks, and the biggest jump in colour
       from one block to its neighbour is kept. A blank frame only shades gently from block to
       block; a hand or a stone makes a jump, however smooth it is itself. */
    const G = 6, cell = Math.floor(N / G), mean = new Float32Array(G * G * 3);
    for (let by = 0; by < G; by++) for (let bx = 0; bx < G; bx++) for (let y = 0; y < cell; y++) for (let x = 0; x < cell; x++) {
      const i = ((by * cell + y) * N + bx * cell + x) * 4, o = (by * G + bx) * 3;
      mean[o] += px[i]; mean[o + 1] += px[i + 1]; mean[o + 2] += px[i + 2];
    }
    const jumpTo = (o, q) => Math.hypot(mean[o] - mean[q], mean[o + 1] - mean[q + 1], mean[o + 2] - mean[q + 2]) / (cell * cell);
    let step = 0;
    for (let by = 0; by < G; by++) for (let bx = 0; bx < G; bx++) {
      const o = (by * G + bx) * 3;
      if (bx + 1 < G) step = Math.max(step, jumpTo(o, o + 3));
      if (by + 1 < G) step = Math.max(step, jumpTo(o, o + G * 3));
    }
    return { sig: btoa(String.fromCharCode(...out)), flat: Math.round(step * 10) / 10 };
  } finally { bmp.close?.(); }
}

const bytesOf = s => { if (!s) return null; try { const b = atob(s); return b.length === BINS ? Uint8Array.from(b, c => c.charCodeAt(0)) : null; } catch { return null; } };
// 0 = the same colours in the same shares, 1 = nothing in common.
export function sigDistance(a, b) {
  let ab = 0, aa = 0, bb = 0;
  for (let i = 0; i < BINS; i++) { ab += a[i] * b[i]; aa += a[i] * a[i]; bb += b[i] * b[i]; }
  return aa && bb ? Math.max(0, 1 - ab / Math.sqrt(aa * bb)) : 1;
}

/* The thumbnails are in storage already; each is fetched and read. One that
   can't be (a video with no frame, a file that didn't upload whole) is left
   without a signature and the other two signs decide for it. */
export async function signFiles(files, onProgress) {
  const out = {};
  let next = 0, done = 0;
  const work = async () => {
    while (next < files.length) {
      const f = files[next++];
      try {
        const src = f.thumb || (f.kind === "photo" ? f.url : "");
        if (src) { const r = await fetch(src, { mode: "cors" }); if (r.ok) out[f.id] = await signatureOf(await r.blob()); }   // { sig, flat }
      } catch { /* no signature for this one */ }
      onProgress?.(++done, files.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, files.length) }, work));
  return out;
}

// The files a sort looks at, in runs: a hand shot or blank frame always splits, and a file left out isn't there.
function runsOf(shoot, blanks = []) {
  const seps = new Set([...(shoot?.seps || []), ...blanks]), unused = new Set(shoot?.unused || []);
  const runs = [];
  let cur = [];
  for (const f of shoot?.files || []) {
    if (unused.has(f.id) || f.kind === "live") continue;
    if (seps.has(f.id)) { if (cur.length) runs.push(cur); cur = []; continue; }
    cur.push(f);
  }
  if (cur.length) runs.push(cur);
  return runs;
}

/* How different is "a new piece"? Each shoot answers that itself. Where the
   distances between neighbours fall into two heaps (the same piece, a new
   piece), the cut is between them. Where they don't, most neighbours are still
   two shots of one piece, so the usual distance is what one piece looks like
   and a new piece is a good deal more than that. */
function cutFor(vals) {
  const v = vals.filter(x => x != null).sort((a, b) => a - b);
  if (v.length < 5) return { cut: DEFAULT_CUT, learned: false };
  const usual = { cut: Math.min(0.45, Math.max(0.06, v[Math.floor(v.length / 2)] * 2.2)), learned: false };
  let best = null;
  for (let k = 1; k < v.length; k++) {
    const lo = v.slice(0, k), hi = v.slice(k);
    const ml = lo.reduce((a, b) => a + b, 0) / lo.length, mh = hi.reduce((a, b) => a + b, 0) / hi.length;
    const score = lo.length * hi.length * (mh - ml) ** 2;
    if (!best || score > best.score) best = { score, ml, mh, edge: (v[k - 1] + v[k]) / 2, gap: v[k] - v[k - 1] };
  }
  // Two real heaps sit well apart, with clear air between them.
  if (best.mh - best.ml < 0.1 || best.mh < best.ml * 1.8 || best.gap < 0.04) return usual;
  return { cut: Math.min(0.55, Math.max(0.1, best.edge)), learned: true };
}

const median = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : 0; };

/* The sort itself. Answers with the breaks (the id of the last file of each
   piece but the last, as shoot.breaks holds them), the boundaries it is unsure
   of, and what it went by. */
export function proposeSplits(shoot) {
  const gone = new Set([...(shoot?.seps || []), ...(shoot?.unused || [])]);
  const blanks = (shoot?.files || []).filter(f => isBlank(f) && !gone.has(f.id)).map(f => f.id);
  const rule = blanks.length >= 2;   // shot with a blank frame between pieces
  const runs = runsOf(shoot, blanks);
  const all = runs.flat();
  const sig = new Map(all.map(f => [f.id, bytesOf(f.sig)]));
  const dist = (a, b) => { const x = sig.get(a.id), y = sig.get(b.id); return x && y ? sigDistance(x, y) : null; };
  const pairs = [];   // every pair of neighbours inside a run
  for (const run of runs) for (let i = 0; i < run.length - 1; i++) pairs.push({ a: run[i], b: run[i + 1], d: dist(run[i], run[i + 1]) });
  const seen = pairs.filter(p => p.d != null);
  const visual = seen.length >= Math.max(1, pairs.length * 0.5);
  const { cut, learned } = cutFor(seen.map(p => p.d));

  // Does a video close its piece, or open it? Whichever side the look changes on.
  const mean = list => list.length ? list.reduce((a, p) => a + p.d, 0) / list.length : null;
  const after = mean(seen.filter(p => p.a.kind === "video" && p.b.kind === "photo"));
  const before = mean(seen.filter(p => p.a.kind === "photo" && p.b.kind === "video"));
  const videos = all.filter(f => f.kind === "video").length;
  const video = videos < 2 ? ""
    : after == null && before == null ? "ends"                              // nothing to see: the usual habit
    : after != null && (before == null || (after > before * 1.3 && after > cut * 0.6)) ? "ends"
    : before != null && (after == null || (before > after * 1.3 && before > cut * 0.6)) ? "starts" : "";

  // The pauses, if the files kept the time they were shot.
  const gaps = pairs.map(p => (p.a.at > 0 && p.b.at > 0 ? Math.max(0, p.b.at - p.a.at - ((p.a.dur || 0) + (p.b.dur || 0)) * 1000) : null));
  const real = gaps.filter(g => g != null);
  const forward = pairs.filter(p => p.a.at > 0 && p.b.at > 0 && p.b.at >= p.a.at).length;
  const mid = median(real);
  const timed = real.length >= 4 && real.length === pairs.length && forward >= pairs.length * 0.9 && mid >= 1500;
  const pause = Math.max(12000, mid * 3);
  const gapOf = new Map(pairs.map((p, i) => [p.a.id, gaps[i]]));

  const breaks = [], doubt = [];
  for (const run of runs) {
    let start = 0;
    for (let i = 0; i < run.length - 1; i++) {
      const a = run[i], b = run[i + 1];
      const recent = run.slice(Math.max(start, i - RECENT + 1), i + 1);
      const near = f => { const ds = recent.map(m => dist(m, f)).filter(d => d != null); return ds.length ? Math.min(...ds) : null; };
      const d = near(b);
      const byVideo = (video === "ends" && a.kind === "video" && b.kind === "photo") || (video === "starts" && a.kind === "photo" && b.kind === "video");
      const gap = gapOf.get(a.id);
      const byPause = timed && gap != null && gap >= pause;
      const need = cut * (byVideo ? 0.55 : 1) * (byPause ? 0.75 : 1);
      let split;
      if (d == null) split = byVideo || (byPause && gap >= pause * 2);
      else {
        split = d > need;
        // One odd shot (another angle, a blurred frame) isn't a new piece when the shot after it is the old piece again.
        const c = run[i + 2];
        if (split && c && !byVideo && !byPause) {
          const back = near(c), onward = dist(b, c);
          if (back != null && back < cut * 0.8 && (onward == null || back < onward)) split = false;
        }
      }
      // Unsure: a close call either way, or a video that would usually close a piece and here didn't.
      if (rule) { if (split) doubt.push(a.id); continue; }   // only suggested: the blank frames are what split this shoot
      if (d != null) { const r = d / need; if (split ? r < 1.25 : (r > 0.8 || byVideo)) doubt.push(a.id); }
      else if (!split && a.kind !== b.kind) doubt.push(a.id);
      if (split) { breaks.push(a.id); start = i + 1; }
    }
  }

  /* A video left on its own belongs to a neighbour: the piece before it when
     videos close pieces (or nothing says otherwise), else the one after. */
  const cutSet = new Set(breaks);
  for (const run of runs) {
    let from = 0;
    for (let i = 0; i < run.length; i++) {
      const last = i === run.length - 1 || cutSet.has(run[i].id);
      if (!last) continue;
      const piece = run.slice(from, i + 1);
      if (piece.every(f => f.kind === "video") && run.length > piece.length) {
        const prev = from > 0 ? run[from - 1] : null, nextFile = i < run.length - 1 ? run[i + 1] : null;
        const toPrev = prev && (!nextFile || video !== "starts");
        if (toPrev) cutSet.delete(prev.id); else if (nextFile) cutSet.delete(run[i].id);
      }
      from = i + 1;
    }
  }
  const kept = breaks.filter(id => cutSet.has(id));
  return {
    breaks: kept,
    seps: blanks,
    doubt: doubt.filter(id => all.some(f => f.id === id)),
    pieces: runs.reduce((n, run) => n + 1 + run.filter(f => cutSet.has(f.id) && f !== run[run.length - 1]).length, 0),
    how: { visual, learned, cut: Math.round(cut * 100) / 100, video, timed, rule, blanks: blanks.length },
  };
}

/* Is this shoot one that should be sorted by itself? One that was never
   sorted and has no splits made by hand, or one whose sort is still being
   looked at (more files may have come in). Never one where a piece has been
   approved or set aside: the sort would move files between pieces. */
export function wantsSort(shoot) {
  if (!shoot || shoot.status === "uploading" || shoot.status === "done" || shoot.sort_ok) return false;
  if (Object.values(shoot.groupStatus || {}).some(s => s && s !== "suggested")) return false;
  if (runsOf(shoot).flat().length < 2) return false;
  return shoot.sorted ? true : !(shoot.breaks || []).length && !(shoot.seps || []).length;
}

// In words, for the review: what the sort went by.
export function howSaid(how) {
  if (!how) return "";
  if (how.folders) return `Split by the ${how.folders} folders they came in, each named from its folder: check the names.`;
  if (how.ai) return `AI numbered them from the thumbnails${how.blanks ? ` and left out ${how.blanks} blank frame${how.blanks === 1 ? "" : "s"}` : ""}: a first pass, so check it.`;
  if (how.aiErr) return `The AI numbering didn't come through (${how.aiErr}), so this is only a rough guess. "Number again" tries it once more.`;
  if (how.rule) return `Split at the ${how.blanks} blank frames, which are left out.`;
  const by = [how.visual && "how different the shots look", how.video === "ends" && "the video that closes each piece", how.video === "starts" && "the video that opens each piece", how.timed && "the pauses between shots"].filter(Boolean);
  const lead = how.blanks ? "One blank frame was left out. " : "";
  return by.length ? `${lead}A first guess, split by ${by.length > 1 ? `${by.slice(0, -1).join(", ")} and ${by[by.length - 1]}` : by[0]}.` : "The shots couldn't be read, so nothing was split.";
}

/* A piece that was shot in two goes (some shots now, the rest later against
   another wall) is two runs in the strip. This lifts one run and sets it down
   at the end of the piece it belongs to, so they are one piece. The files'
   place in the order (seq) moves with them, so adding files later doesn't
   send them back. */
export function movePiece(shoot, ids, intoIds) {
  const moving = new Set(ids), files = shoot.files || [];
  const lastInto = intoIds[intoIds.length - 1], lastMoved = ids[ids.length - 1];
  const anchor = files.find(f => f.id === lastInto);
  if (!anchor || !ids.length || ids.some(id => intoIds.includes(id))) return shoot;
  const moved = files.filter(f => moving.has(f.id)).map((f, i) => ({ ...f, seq0: f.seq0 ?? f.seq ?? null, seq: typeof anchor.seq === "number" ? anchor.seq + (i + 1) / 10000 : f.seq }));
  const rest = files.filter(f => !moving.has(f.id));
  const at = rest.findIndex(f => f.id === lastInto);
  const breaks = new Set(shoot.breaks || []);
  // The piece it joins ends where it ended before, only now after the shots that came over.
  const closed = breaks.has(lastInto) || at < rest.length - 1;
  breaks.delete(lastInto);
  ids.forEach(id => breaks.delete(id));
  if (closed) breaks.add(lastMoved);
  // What stood before the run that left must still end there.
  const was = files.findIndex(f => f.id === ids[0]);
  if (was > 0 && !moving.has(files[was - 1].id) && files[was - 1].id !== lastInto) breaks.add(files[was - 1].id);
  return { ...shoot, files: [...rest.slice(0, at + 1), ...moved, ...rest.slice(at + 1)], breaks: [...breaks] };
}

/* ── Pieces as the person arranges them (the grid in src/ShootSort.jsx) ─────
   On the grid a piece is any set of shots, wherever they sit in the shoot, and
   the pieces have an order of their own. The rest of Photos knows a piece as a
   run of neighbours in the strip. So the strip is laid out to match: each
   piece's shots together, pieces in their order, everything without a number
   after them and left out. Where a shot stood by file name is kept (o0), so
   the grid can always show the shoot in that order. */
export const byName = files => [...(files || [])].map((f, i) => [f, f.o0 ?? i]).sort((a, b) => a[1] - b[1]).map(x => x[0]);

export function applyPieces(shoot, pieces) {
  const files = (shoot.files || []).map((f, i) => f.o0 != null ? f : { ...f, o0: i, seq0: f.seq ?? null });
  const by = new Map(files.map(f => [f.id, f]));
  const sets = pieces.map(ids => byName([...new Set(ids)].map(id => by.get(id)).filter(Boolean))).filter(p => p.length);
  const numbered = new Set(sets.flat().map(f => f.id));
  const rest = byName(files.filter(f => !numbered.has(f.id)));
  const seps = (shoot.seps || []).filter(id => !numbered.has(id));
  return {
    ...shoot,
    files: [...sets.flat(), ...rest].map((f, i) => ({ ...f, seq: i })),
    breaks: sets.map(p => p[p.length - 1].id),
    seps,
    unused: rest.filter(f => f.kind !== "live" && !seps.includes(f.id)).map(f => f.id),
  };
}

// Back to how it came in: file-name order, nothing split, nothing left out. What "Sort again" starts from.
export function asUploaded(shoot) {
  return { ...shoot, files: byName(shoot.files).map(f => f.o0 != null ? { ...f, seq: f.seq0 } : f), breaks: [], seps: [], unused: [] };
}
