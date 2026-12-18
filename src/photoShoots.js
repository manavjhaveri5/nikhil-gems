/* Photos module: the shoot store and the media steps behind src/PhotoShoots.jsx.

   A shoot is one upload from the Mac: everything AirDropped from a session,
   in the order it was shot. Grouping is by hand (Sir, 17 Dec 2026): Bapu
   shoots his hand, or an empty frame, between pieces, and in review that shot
   is marked with one click. It splits the strip there and never reaches a
   listing. A gap can also be split, or a break taken out, by clicking it.

   Storage, in app_rows (one row per item, read here with filters rather than
   through loadK, so opening the module never downloads every shoot):
   - ng-photo-shoots-v1: one row per shoot. The file list, the breaks, the
     hand shots and the files left out, plus a small `summary` the shoot list
     reads on its own.
   - ng-photo-groups-v1: one row per piece. Its note, exact/repeatable, stock
     card, Team Board card, video choice, status and, once approved, the id of
     the listing draft it made.
   A piece is named by the shoot and its first file ("<shoot>:<file>"), so the
   groups are worked out from the shoot each time and its details find it.

   Media never goes through Supabase's image transforms (metered at 100 a
   month on our plan). Photos are turned into a JPEG of at most 3000 px and a
   400 px thumbnail here in the browser, and HEIC is decoded here too (Chrome
   can't show it). Videos are brought down to a 1080p copy (videoLab), so a 4K
   take never fills storage. */
import { supabase } from "./supabase.js";
import { uploadToStorage } from "./storageUtils.js";
import { uid } from "./utils.js";

export const SHOOTS_KEY = "ng-photo-shoots-v1";
export const GROUPS_KEY = "ng-photo-groups-v1";
export const LISTINGS_KEY = "ng-listings-v1";

const PHOTO_EDGE = 3000;
const THUMB_EDGE = 400;
// A clip this short that shares its number with a photo is the Live Photo half.
const LIVE_MAX_SECONDS = 3.5;

/* ── Reading and writing ──────────────────────────────────────────────────── */
export async function listShoots(limit = 60) {
  const { data, error } = await supabase.from("app_rows")
    .select("id,updated_at,summary:data->summary")
    .eq("key", SHOOTS_KEY).eq("deleted", false)
    .order("updated_at", { ascending: false }).limit(limit);
  if (error) throw new Error(error.message);
  // A shoot taken off the list (deleteShoot) keeps its row; it is only left out here.
  return (data || []).filter(r => !r.summary?.removed).map(r => ({ id: r.id, updated_at: r.updated_at, ...(r.summary || {}) }));
}

export async function getShoot(id) {
  const { data, error } = await supabase.from("app_rows").select("data")
    .eq("key", SHOOTS_KEY).eq("id", id).eq("deleted", false).maybeSingle();
  if (error) throw new Error(error.message);
  return data?.data || null;
}

export async function getGroups(shootId) {
  const { data, error } = await supabase.from("app_rows").select("data")
    .eq("key", GROUPS_KEY).eq("deleted", false).eq("data->>shoot_id", shootId);
  if (error) throw new Error(error.message);
  return (data || []).map(r => r.data).filter(Boolean);
}

export async function getListingRow(id) {
  if (!id) return null;
  const { data, error } = await supabase.from("app_rows").select("data")
    .eq("key", LISTINGS_KEY).eq("id", id).eq("deleted", false).maybeSingle();
  if (error) throw new Error(error.message);
  return data?.data || null;
}

async function upsertRow(key, item) {
  const { error } = await supabase.rpc("app_rows_upsert", { p_key: key, p_item: item, p_prepend: true });
  if (error) throw new Error(error.message);
}

export async function saveShoot(shoot) {
  const next = { ...shoot, updated_at: new Date().toISOString() };
  next.summary = { ...summaryOf(next), ...(next.removed_at ? { removed: true } : {}) };
  await upsertRow(SHOOTS_KEY, next);
  return next;
}

/* A shoot taken off the list. Nothing is erased: the shoot keeps its row with
   a removed mark (the database's own delete would empty it for good), and the
   pieces, the listings made from it and every photo stay as they are. */
export async function deleteShoot(id, who = "") {
  const s = await getShoot(id);
  if (!s) return;
  const next = { ...s, removed_at: new Date().toISOString(), removed_by: who, updated_at: new Date().toISOString() };
  next.summary = { ...summaryOf(next), removed: true };
  await upsertRow(SHOOTS_KEY, next);
}

export async function saveGroup(g) {
  const next = { ...g, updated_at: new Date().toISOString() };
  await upsertRow(GROUPS_KEY, next);
  return next;
}

/* ── The pieces, worked out from the shoot ────────────────────────────────── */
export const groupId = (shootId, firstFileId) => `${shootId}:${firstFileId}`;

export function groupsOf(shoot) {
  const breaks = new Set(shoot?.breaks || []);
  const seps = new Set(shoot?.seps || []);
  const unused = new Set(shoot?.unused || []);
  const out = [];
  let cur = null;
  const close = () => { if (cur?.files.length) out.push(cur); cur = null; };
  for (const f of shoot?.files || []) {
    if (unused.has(f.id) || f.kind === "live") continue;
    if (seps.has(f.id)) { close(); continue; }
    if (!cur) cur = { id: groupId(shoot.id, f.id), first: f.id, files: [] };
    cur.files.push(f);
    if (breaks.has(f.id)) close();
  }
  close();
  return out.map((g, i) => ({ ...g, n: i + 1 }));
}

export function summaryOf(shoot, groups) {
  const files = shoot.files || [];
  const g = groups || groupsOf(shoot);
  const st = shoot.groupStatus || {};
  const first = files.find(f => f.kind === "photo" && !(shoot.seps || []).includes(f.id) && !(shoot.unused || []).includes(f.id));
  return {
    title: shoot.title || "",
    created_at: shoot.created_at, created_by: shoot.created_by || "",
    status: shoot.status || "review",
    files: files.filter(f => f.kind !== "live").length,
    photos: files.filter(f => f.kind === "photo").length,
    videos: files.filter(f => f.kind === "video").length,
    groups: g.length,
    approved: g.filter(x => st[x.id] === "approved").length,
    skipped: g.filter(x => st[x.id] === "skipped").length,
    cover: first?.thumb || "",
  };
}

/* ── Sorting what was chosen ──────────────────────────────────────────────── */
const extOf = name => (String(name).match(/\.([a-z0-9]+)$/i)?.[1] || "").toLowerCase();
export const kindOf = file => {
  const ext = extOf(file.name), t = String(file.type || "");
  if (/^(heic|heif)$/.test(ext) || /hei[cf]/.test(t)) return "heic";
  if (t.startsWith("image/") || /^(jpe?g|png|webp)$/.test(ext)) return "image";
  if (t.startsWith("video/") || /^(mov|mp4|m4v)$/.test(ext)) return "video";
  return "";
};
// The last run of digits in the name: IMG_4102.HEIC → 4102.
const seqOf = name => { const m = String(name).replace(/\.[^.]+$/, "").match(/(\d+)(?!.*\d)/); return m ? +m[1] : null; };
const baseOf = name => String(name).replace(/\.[^.]+$/, "").toLowerCase();

export function sortChosen(files) {
  return [...files].sort((a, b) => {
    const sa = seqOf(a.name), sb = seqOf(b.name);
    if (sa != null && sb != null && sa !== sb) return sa - sb;
    if ((sa == null) !== (sb == null)) return (a.lastModified || 0) - (b.lastModified || 0);
    const k = (kindOf(a) === "video") - (kindOf(b) === "video");   // a photo before its own clip
    return k || String(a.name).localeCompare(String(b.name)) || (a.lastModified || 0) - (b.lastModified || 0);
  });
}

// Where the files go back into the shoot's order once they are in.
export const orderFiles = files => [...files].sort((a, b) =>
  (a.seq ?? Infinity) - (b.seq ?? Infinity) || (a.kind === "video") - (b.kind === "video") ||
  String(a.name).localeCompare(String(b.name)) || (a.at || 0) - (b.at || 0));

/* A shoot that came as folders, one per piece: the pieces are the folders.
   Only when every file has a folder and there are at least two; the files are
   put folder by folder (their place is kept in seq, so adding more later
   doesn't scatter them), each folder closes a piece, and its name is the
   piece's note unless it says nothing ("1", "New Folder"). Null otherwise. */
export function splitByFolders(shoot) {
  const files = (shoot?.files || []).filter(f => f.kind !== "live");
  if (files.length < 2 || files.some(f => !f.dir)) return null;
  const dirs = [...new Set(files.map(f => f.dir))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  if (dirs.length < 2) return null;
  const ordered = dirs.flatMap(d => orderFiles(files.filter(f => f.dir === d)));
  const breaks = [], notes = {};
  dirs.forEach(d => {
    const mine = ordered.filter(f => f.dir === d);
    breaks.push(mine[mine.length - 1].id);
    const name = d.split("/").pop().replace(/[_-]+/g, " ").trim();
    const parent = dirs.some(x => x !== d && x.startsWith(`${d}/`));
    if (!parent && /[a-z]{3}/i.test(name) && !/^(new|untitled) folder/i.test(name)) notes[mine[0].id] = name.slice(0, 140);
  });
  return { files: ordered.map((f, i) => ({ ...f, seq0: f.seq0 ?? f.seq ?? null, seq: i + 1 })), breaks, notes, n: dirs.length };
}

/* ── Media ────────────────────────────────────────────────────────────────── */
const canvasJpeg = (src, w, h, edge, q) => {
  const k = Math.min(1, edge / Math.max(w, h));
  const cv = document.createElement("canvas");
  cv.width = Math.max(1, Math.round(w * k)); cv.height = Math.max(1, Math.round(h * k));
  cv.getContext("2d").drawImage(src, 0, 0, cv.width, cv.height);
  return new Promise((ok, no) => cv.toBlob(b => b ? ok({ blob: b, w: cv.width, h: cv.height }) : no(new Error("Couldn't make the JPEG")), "image/jpeg", q));
};

async function photoBitmap(file) {
  if (kindOf(file) === "heic") {
    // Safari reads HEIC itself; Chrome and the desktop app need the decoder (≈3 MB, loaded once).
    try { return await createImageBitmap(file, { imageOrientation: "from-image" }); } catch {}
    const { heicTo } = await import("heic-to");
    return heicTo({ blob: file, type: "bitmap" });
  }
  return createImageBitmap(file, { imageOrientation: "from-image" });
}

export async function preparePhoto(file) {
  const bmp = await photoBitmap(file);
  try {
    const full = await canvasJpeg(bmp, bmp.width, bmp.height, PHOTO_EDGE, 0.9);
    const thumb = await canvasJpeg(bmp, bmp.width, bmp.height, THUMB_EDGE, 0.8);
    return { full, thumb };
  } finally { bmp.close?.(); }
}

// Duration (and a frame for the thumbnail) through a <video> element.
function videoMeta(blob, grab = false) {
  return new Promise(resolve => {
    const v = document.createElement("video");
    const url = URL.createObjectURL(blob);
    let done = false;
    const finish = r => { if (done) return; done = true; URL.revokeObjectURL(url); v.removeAttribute("src"); v.load?.(); resolve(r); };
    const timer = setTimeout(() => finish({ dur: 0, frame: null }), 20000);
    v.muted = true; v.playsInline = true; v.preload = "auto";
    v.onloadedmetadata = () => {
      const dur = isFinite(v.duration) ? v.duration : 0;
      if (!grab) { clearTimeout(timer); return finish({ dur, frame: null }); }
      v.currentTime = Math.min(1, dur / 2 || 0);
    };
    v.onseeked = async () => {
      clearTimeout(timer);
      try {
        const frame = await canvasJpeg(v, v.videoWidth, v.videoHeight, THUMB_EDGE, 0.8);
        finish({ dur: isFinite(v.duration) ? v.duration : 0, frame, w: v.videoWidth, h: v.videoHeight });
      } catch { finish({ dur: v.duration || 0, frame: null }); }
    };
    v.onerror = () => { clearTimeout(timer); finish({ dur: 0, frame: null }); };
    v.src = url;
  });
}
export const videoDuration = async file => (await videoMeta(file)).dur;

/* Fetch the video part while the page is fresh, so an update that lands
   mid-shoot can't take it away before the first video is added. */
export const warmVideo = () => import("./videoLab.js").catch(() => {});

export async function prepareVideo(file, onProgress) {
  const { videoTo1080 } = await import("./videoLab.js");
  /* The ERP was updated while this tab stayed open: the video part of the old
     version is gone from the server, and what comes back is an empty stand-in
     (this read "s is not a function"). Say what to do instead. */
  if (typeof videoTo1080 !== "function") throw new Error("the ERP was updated while this tab was open. Reload the page, then add this video again");
  const out = await videoTo1080(file, { onProgress });
  const meta = await videoMeta(out, true);
  return { full: { blob: out, w: meta.w || 0, h: meta.h || 0 }, thumb: meta.frame, dur: meta.dur };
}

/* Live Photo halves: a short clip whose name matches a photo's. They are left
   out of the shoot (not uploaded): a listing never wants them. */
export async function findLiveClips(files) {
  const photoBases = new Set(files.filter(f => kindOf(f) !== "video").map(f => baseOf(f.name)));
  const live = new Set();
  for (const f of files) {
    if (kindOf(f) !== "video" || !photoBases.has(baseOf(f.name))) continue;
    const dur = await videoDuration(f).catch(() => 0);
    if (dur && dur <= LIVE_MAX_SECONDS) live.add(f);
  }
  return live;
}

/* One file, start to finish: made ready here, then uploaded (photo and
   thumbnail, or the 1080p clip and its frame). Returns the shoot's record. */
export async function processFile(shootId, file, { onStep } = {}) {
  const id = uid();
  const kind = kindOf(file);
  const base = `shoots/${shootId}/${id}`;
  const rec = { id, name: file.name, size: file.size, seq: seqOf(file.name), at: file.lastModified || 0, kind: kind === "video" ? "video" : "photo" };
  if (file._dir) rec.dir = String(file._dir).slice(0, 200);
  let ready;
  if (kind === "video") {
    onStep?.("1080p copy", 0);
    ready = await prepareVideo(file, p => onStep?.("1080p copy", p));
    rec.dur = Math.round((ready.dur || 0) * 10) / 10;
  } else {
    onStep?.(kind === "heic" ? "HEIC → JPEG" : "JPEG", 0);
    ready = await preparePhoto(file);
  }
  rec.w = ready.full.w; rec.h = ready.full.h; rec.bytes = ready.full.blob.size;
  onStep?.("Uploading", 0);
  const ext = kind === "video" ? "mp4" : "jpg";
  rec.url = await uploadToStorage(`${base}.${ext}`, new File([ready.full.blob], `${id}.${ext}`, { type: kind === "video" ? "video/mp4" : "image/jpeg" }),
    { onProgress: p => onStep?.("Uploading", p) });
  if (ready.thumb?.blob) {
    rec.thumb = await uploadToStorage(`shoots/${shootId}/t/${id}.jpg`, new File([ready.thumb.blob], `${id}.jpg`, { type: "image/jpeg" }), { onProgress: () => {} });
  }
  return rec;
}

/* ── The listing draft an approved piece makes ────────────────────────────── */
/* The same shape the Telegram bot's buildListingDraft writes (api/telegram.js),
   so Listing Manager, the Renew tab and the Team Board read it as they read any
   other. ERP only: nothing goes to a marketplace from here. The note is kept as
   shoot_note — step 2 will write the copy from it the way the bot does. */
export function listingFromGroup({ group, detail, shoot, stock, prior, who }) {
  const id = prior?.id || uid();
  const now = new Date().toISOString();
  const photos = orderedPhotos(group, detail);
  const video = detail.video_url || (group.files.find(f => f.id === detail.video_id) || group.files.find(f => f.kind === "video"))?.url || "";
  const note = String(detail.note || "").trim();
  const day = shoot.created_at ? new Date(shoot.created_at).toLocaleDateString("en-IN", { day: "numeric", month: "short" }) : "";
  const repeat = detail.type === "repeatable";
  const m = measuresOf(detail);
  return {
    ...(prior || {}),
    id,
    listing_order_id: prior?.listing_order_id || `NG-LST-${new Date().getFullYear()}-${id.slice(-6).toUpperCase()}`,
    title: prior?.title && prior.title !== prior.shoot_title ? prior.title : (note.split("\n")[0].slice(0, 140) || `Shoot ${day} · piece ${group.n}`),
    shoot_title: note.split("\n")[0].slice(0, 140) || `Shoot ${day} · piece ${group.n}`,
    description: prior?.description || "",
    material: prior?.material || stock?.material || "",
    shape: prior?.shape || "",
    origin: prior?.origin || "",
    size: m.size || prior?.size || stock?.size || "",
    weight: m.weight || prior?.weight || "",
    sku: prior?.sku || stock?.sku || "",
    productType: prior?.productType || "",
    type: repeat ? "repeatable" : "unique",
    qty: repeat ? Math.max(1, +detail.qty || 1) : 1,
    linked_stock_id: stock?.id || "",
    officeLocation: stock?.location || "",
    boxNumber: prior?.boxNumber || "",
    tags: prior?.tags || [],
    images: photos.map(f => f.url),
    video,
    videoEdit: detail.video_edit || null,
    price_etsy: prior?.price_etsy || "", price_etsy_usd: prior?.price_etsy_usd || "",
    price_shopify_earth: prior?.price_shopify_earth || "", price_shopify_aty: prior?.price_shopify_aty || "", price_ebay: prior?.price_ebay || "",
    etsy_section_name: prior?.etsy_section_name || "", etsy_shipping_profile_id: prior?.etsy_shipping_profile_id ?? null,
    platforms: prior?.platforms || { etsy: {}, shopify_earth: {}, shopify_aty: {}, ebay: {} },
    width: m.width || prior?.width || "", height: m.height || prior?.height || "", depth: m.depth || prior?.depth || "", dim_unit: m.width ? m.unit : (prior?.dim_unit || "mm"),
    variations: prior?.variations || [],
    etsy_section_id: prior?.etsy_section_id ?? null, etsy_taxonomy_id: prior?.etsy_taxonomy_id ?? null,
    etsy_return_policy_id: prior?.etsy_return_policy_id ?? null, etsy_made_to_order: false,
    etsy_readiness_state_id: prior?.etsy_readiness_state_id ?? null, etsy_auto_renew: !!prior?.etsy_auto_renew, etsy_ads: !!prior?.etsy_ads,
    created_at: prior?.created_at || now,
    updated_at: now,
    source: "photo-shoot",
    shoot_id: shoot.id,
    photo_group_id: group.id,
    shoot_note: note,
    shoot_by: who || prior?.shoot_by || "",
    pricePending: prior ? !!prior.pricePending : true,
  };
}

/* The piece's own measurements (asked for on every exact piece, Sir 17 Dec):
   three sides and a weight in grams, in the listing's fields: width / height /
   depth + dim_unit, weight as "320 g", and the longest side as the size. */
/* A sphere has one measurement, its diameter (Sir, 17 Dec 2026): the piece's
   line or its stock card says it is one. The diameter is kept in all three
   sides, so everything that reads width / height / depth still has them. */
export const isSphere = (d = {}) => /\b(sphere|ball|orb)s?\b/i.test(`${d.note || ""} ${d.stock_label || ""}`);
/* Measured by one diameter or by three sides: guessed from the name (a sphere),
   and switched by hand on the card when the guess is wrong (dim_mode). */
export const isRound = (d = {}) => d.dim_mode ? d.dim_mode === "dia" : isSphere(d);
export function measuresOf(d = {}) {
  const sides = [d.dim_l, d.dim_w, d.dim_h].map(v => String(v ?? "").trim());
  const unit = d.dim_unit === "cm" ? "cm" : "mm";
  const nums = sides.map(Number).filter(n => n > 0);
  const round = isRound(d) && sides.every(Boolean) && sides.every(v => v === sides[0]);
  return {
    width: sides[0], height: sides[1], depth: sides[2], unit,
    size: nums.length ? `${Math.max(...nums)}${unit}` : "",
    dimensions: round ? `${sides[0]}${unit} diameter` : sides.every(Boolean) ? `${sides.join(" x ")}${unit}` : "",
    weight: +d.weight_g > 0 ? `${+d.weight_g} g` : "",
  };
}
export function missingForExact(d = {}) {
  const miss = [];
  if (!d.stock_id) miss.push("stock card");
  if (![d.dim_l, d.dim_w, d.dim_h].every(v => +v > 0)) miss.push("dimensions");
  if (!(+d.weight_g > 0)) miss.push("weight");
  return miss;
}

// The piece's photos, cover first, in shooting order otherwise.
export function orderedPhotos(group, detail) {
  let photos = group.files.filter(f => f.kind === "photo");
  // An order set by hand on the card (photo_order): those first, as ordered; any other photo after, as shot.
  const order = Array.isArray(detail?.photo_order) ? detail.photo_order : [];
  if (order.length) { const at = id => { const i = order.indexOf(id); return i < 0 ? order.length : i; }; photos = [...photos].sort((a, b) => at(a.id) - at(b.id)); }
  const cover = photos.find(f => f.id === detail?.cover_id);
  return cover ? [cover, ...photos.filter(f => f !== cover)] : photos;
}

// Published anywhere: a listing that has gone to a marketplace isn't rewritten from here.
export const isPublished = l => !!l && Object.values(l.platforms || {}).some(p => p && (p.listing_id || p.id || p.product_id || p.item_id || p.status));

/* ── Step 2: the listing written from the note ───────────────────────────── */
/* What the server wrote (the Telegram bot's draft, built from the note and the
   photos) laid over the piece's own draft. The piece keeps what it already
   knows: its id, photos in the order chosen, video, stock card, where it came
   from, exact or repeatable. The copy, the facts read off the note and the
   prices come from the writer. */
export function mergeWritten(prior, written, detail) {
  const keep = ["id", "listing_order_id", "created_at", "images", "video", "videoEdit", "linked_stock_id", "officeLocation",
    "platforms", "shoot_id", "photo_group_id", "shoot_note", "shoot_by", "shoot_title"];
  const out = { ...prior };
  for (const [k, v] of Object.entries(written || {})) {
    if (keep.includes(k) || k === "telegram_caption" || k === "source") continue;
    out[k] = v;
  }
  if (!written?.sku && prior.sku) out.sku = prior.sku;
  if (!written?.boxNumber && prior.boxNumber) out.boxNumber = prior.boxNumber;
  const repeat = detail?.type === "repeatable";
  out.type = repeat ? "repeatable" : "unique";
  out.qty = repeat ? Math.max(1, +detail.qty || +written?.qty || 1) : 1;
  const m = measuresOf(detail);
  if (m.width) Object.assign(out, { width: m.width, height: m.height, depth: m.depth, dim_unit: m.unit });
  if (m.size) out.size = m.size;
  if (m.weight) out.weight = m.weight;
  out.source = "photo-shoot";
  out.shoot_note = String(detail?.note || prior.shoot_note || "").trim();
  out.shoot_title = out.title;   // a title edited by hand later differs from this, and a re-approve keeps it
  out.written_at = new Date().toISOString();
  out.updated_at = out.written_at;
  return out;
}
