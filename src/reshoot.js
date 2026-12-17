/* A reshoot: new photos, and a video, for a listing we already have.

   Two screens send one. The Renew tab's team card (src/RenewalQueue.jsx),
   where Manav asked for new photos on an expired listing. And a piece in the
   Photos module (src/PhotoShoots.jsx, through src/ReshootPanel.jsx), where a
   shoot is split into pieces and one of them turns out to be a piece that is
   listed already. Both end in the same places: the Etsy listing, the ERP's own
   copy of it, and the piece's Renew card when it has one.

   Nothing here renews a listing or changes a price. An expired listing stays
   expired with its new photos on it, for Manav to check and put back on sale. */
import { uploadToStorage } from "./storageUtils.js";
import { loadK, loadKFresh, upsertItemK } from "./utils.js";

export const PLANS_KEY = "ng-etsy-renew-plan-v1";   // the Renew tab's cards: see RenewalQueue.jsx for what one holds
const LISTINGS_KEY = "ng-listings-v1";
export const ETSY_PHOTOS = 10;                      // Etsy holds ten photos and one video

/* The Renew tab's caches (the listings, their sales, three years of ledger)
   run to several hundred KB, so they live in IndexedDB. In localStorage they
   would crowd out the app's own data snapshot, which is dropped when the quota
   runs out, and every screen would lose its fast start. A browser that won't
   open IndexedDB (some private windows) just reads Etsy again. */
export const QUEUE_CACHE = "queue";
export const renewStore = (() => {
  let db = null;
  const open = () => db || (db = new Promise((res, rej) => {
    const r = indexedDB.open("ng-renew", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("kv");
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
  const run = (mode, fn) => open().then(d => new Promise((res, rej) => {
    const t = d.transaction("kv", mode), q = fn(t.objectStore("kv"));
    t.oncomplete = () => res(q.result);
    t.onerror = () => rej(t.error);
  }));
  return {
    get: k => run("readonly", s => s.get(k)).catch(() => null),
    set: (k, v) => run("readwrite", s => s.put(v, k)).catch(() => {}),
  };
})();

// Etsy sends its titles HTML-escaped.
export const plainTitle = t => String(t || "").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

/* /api/etsy answers with the shop's own login when the screen sends no token
   (Photos doesn't hold one); the Renew tab passes its fresh one. */
const tokenHeader = async getToken => { const tok = getToken ? await getToken() : null; return tok ? { "X-Etsy-Token": tok } : {}; };
const etsyGet = async (url, getToken) => {
  const r = await fetch(url, { headers: await tokenHeader(getToken), cache: "no-store" });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.ok) throw new Error(d.error || `Etsy didn't answer (${r.status})`);
  return d;
};
const etsyPost = async (url, body, getToken) => {
  const r = await fetch(url, { method: "POST", cache: "no-store", headers: { "Content-Type": "application/json", ...(await tokenHeader(getToken)) }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.error) throw new Error(d.error || `Etsy didn't answer (${r.status})`);
  return d;
};

/* New photos straight onto an Etsy listing: they go first, in the order given;
   `replace` takes the old ones off once the new are up (or before, as many as
   Etsy's ten-photo limit needs). A new video replaces the old one, since Etsy
   holds one. A photo or video with a `url` is in storage already (a piece from
   a shoot); a file from this device goes there first. Answers with the URLs
   that went up. */
export async function mediaToEtsy({ id, title = "", photos = [], video = null, replace = false, step = () => {}, getToken }) {
  const d = await etsyGet(`/api/etsy?action=renewal_listing&listing_id=${id}&_=${Date.now()}`, getToken);
  let old = (d.listing?.images || []).slice().sort((a, b) => (a.rank || 0) - (b.rank || 0)).map(im => im.listing_image_id);
  const over = old.length + photos.length - ETSY_PHOTOS;
  if (photos.length > ETSY_PHOTOS) throw new Error(`Etsy takes ${ETSY_PHOTOS} photos at most`);
  if (over > 0 && !replace) throw new Error(`Etsy holds ${ETSY_PHOTOS} photos and this listing has ${old.length}: tick "take the old photos off" or pick fewer`);
  const del = imageId => etsyPost(`/api/etsy?action=delete_listing_image`, { listing_id: id, listing_image_id: imageId }, getToken);
  let room = 0;
  if (over > 0) { for (const imageId of old.slice(-over)) { step("Making room…"); await del(imageId); room++; } old = old.slice(0, -over); }
  const up = [];
  let clip = "";
  for (let i = 0; i < photos.length; i++) {
    step(`Photo ${i + 1} of ${photos.length}…`);
    try {
      const url = photos[i].url || await uploadToStorage(`etsy-uploads/renew-${id}-${Date.now()}-${i}.${(photos[i].name.split(".").pop() || "jpg").toLowerCase()}`, photos[i]);
      await etsyPost(`/api/etsy?action=upload_listing_image&listing_id=${id}`, { image_url: url, rank: i + 1 }, getToken);
      up.push(url);
    } catch (e) {
      // Stopped part-way: say what the listing holds now, so nobody has to open Etsy to find out.
      throw new Error(`Photo ${i + 1} of ${photos.length} didn't go on (${e.message || e}). ${up.length ? `The first ${up.length === 1 ? "one is" : `${up.length} are`} on the listing` : "None of the new photos are on the listing"}`
        + `${room ? `, and ${room} of the old ${room === 1 ? "one was" : "ones were"} taken off to make room` : ""}. `
        + (replace ? "Send again to put the whole set on." : up.length ? "Sending again would put those on twice: tick “take the old photos off” first." : "Send again when it is sorted."));
    }
  }
  if (replace && photos.length) for (const imageId of old) { step("Taking the old photos off…"); await del(imageId); }
  if (video) {
    try {
      const url = clip = video.url || await uploadToStorage(`etsy-uploads/renew-${id}-${Date.now()}.${(video.name.split(".").pop() || "mp4").toLowerCase()}`, video,
        { onProgress: p => step(`Video ${Math.round(p * 100)}%…`) });
      const was = (d.listing?.videos || []).find(x => x.video_id && x.video_state !== "deleted");
      if (was) { step("Taking the old video off…"); await etsyPost(`/api/etsy?action=delete_listing_video`, { listing_id: id, video_id: was.video_id }, getToken); }
      step("Sending the video to Etsy…");
      await etsyPost(`/api/etsy?action=upload_listing_video&listing_id=${id}`, { video_url: url, name: String(title || "video").slice(0, 60) }, getToken);
    } catch (e) {
      if (!up.length) throw e;
      throw new Error(`The photos are on the listing, but the video didn't go (${e.message || e}).${replace ? " Send again to finish." : ""}`);
    }
  }
  return { images: up, video: clip };
}

/* ── Which listing a piece is a reshoot of ───────────────────────────────── */
const etsyIdOf = l => String(l?.platforms?.etsy?.listing_id || "");
// An Etsy link, or a listing number on its own, typed or pasted into the search.
export const etsyIdIn = text => { const s = String(text || "").trim(); return (s.match(/listing\/(\d{6,})/) || s.match(/^(\d{8,})$/) || [])[1] || ""; };
// The team still owes this Renew card its photos or its video.
const owesShoot = p => !!p && p.verdict === "renew" && !p.ready && !!p.reshoot &&
  ((p.shootPhoto !== false && !(p.newPhotos > 0)) || (p.shootVideo !== false && !p.newVideo));

/* Everything a piece could be a reshoot of: the ERP's listings, and the Etsy
   listings the Renew tab last read (expired, or ending soon) that the ERP has
   no copy of. A Renew card that is waiting for photos is always in the list,
   even on a device that has never opened the Renew tab. */
export async function reshootTargets() {
  const [plans, listings, cache] = await Promise.all([
    loadKFresh(PLANS_KEY).catch(() => []), loadK(LISTINGS_KEY).catch(() => []), renewStore.get(QUEUE_CACHE)]);
  const planBy = new Map((Array.isArray(plans) ? plans : []).map(p => [String(p.id), p]));
  const rows = new Map();
  for (const r of [...(cache?.data?.expired || []), ...(cache?.data?.ending || [])]) rows.set(String(r.id), r);
  const out = [], seen = new Set();
  for (const l of Array.isArray(listings) ? listings : []) {
    if (!l?.id) continue;
    const e = etsyIdOf(l), row = rows.get(e);
    if (e) seen.add(e);
    out.push({ key: `l:${l.id}`, listing: l, etsyId: e, title: l.title || plainTitle(row?.title) || "Untitled listing", img: l.images?.[0] || row?.img || "",
      sku: l.sku || row?.sku || "", ref: l.listing_order_id || "", state: row?.state || (e ? String(l.platforms?.etsy?.status || "") : ""), plan: planBy.get(e) || null });
  }
  for (const [id, r] of rows) {
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ key: `e:${id}`, listing: null, etsyId: id, title: plainTitle(r.title), img: r.img || "", sku: r.sku || "", ref: "", state: r.state || "", plan: planBy.get(id) || null });
  }
  for (const [id, p] of planBy) {
    if (seen.has(id) || !owesShoot(p)) continue;
    out.push({ key: `e:${id}`, listing: null, etsyId: id, title: plainTitle(p.title) || `Etsy listing ${id}`, img: "", sku: "", ref: "", state: "expired", plan: p });
  }
  return out.map(t => ({ ...t, owed: owesShoot(t.plan) }));
}

// Title, SKU, our own listing number or the Etsy number; the ones waiting for photos first.
/* The search, forgiving: not every word typed has to be in the listing. Each
   word is looked for whole, then by its stem (spheres → sphere), by a word it
   is often swapped with (sphere / ball / orb), and by a near spelling
   (fuschite → fuchsite). The listings that match the most come first; one that
   matches fewer than half of what was typed is left out. Filler words
   (specimen, natural, crystal…) count for little. An Etsy number or link still
   finds exactly that listing. */
const FILLER = new Set(["in", "on", "with", "and", "of", "the", "a", "an", "some", "specimen", "piece", "natural", "crystal", "mineral", "raw", "genuine", "polished", "stone", "gms", "gm", "g", "kg", "mm", "cm", "inch"]);
const ALIKE = [["sphere", "ball", "orb"], ["tower", "point", "obelisk", "generator"], ["heart", "hearts"], ["cluster", "druzy", "druse", "geode"], ["egg", "eggs"], ["bowl", "dish"],
  ["pyramid", "pyramids"], ["slab", "slice", "plate"], ["tumble", "tumbled", "tumbles"], ["palm", "palmstone", "worry"], ["rough", "raw", "chunk"], ["fuchsite", "fuschite", "zoisite"], ["apophyllite", "apophylite"]];
const stem = w => w.length > 4 ? w.replace(/(ies)$/, "y").replace(/(es|s)$/, "") : w;
const near = (a, b) => {   // edit distance, stopped once it passes what a word this long allows
  const max = a.length >= 8 ? 2 : a.length >= 5 ? 1 : 0;
  if (!max || Math.abs(a.length - b.length) > max) return false;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i]; let low = i;
    for (let j = 1; j <= b.length; j++) { row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); if (row[j] < low) low = row[j]; }
    if (low > max) return false;
    prev = row;
  }
  return prev[b.length] <= max;
};
const hayOf = t => { const l = t.listing || {};
  return `${t.title} ${t.sku} ${t.ref} ${t.etsyId} ${l.material || ""} ${l.shape || ""} ${l.sku || ""} ${l.listing_order_id || ""} ${l.officeLocation || ""} ${Array.isArray(l.tags) ? l.tags.join(" ") : ""}`.toLowerCase(); };
export function searchScore(hay, words) {
  const hw = hay.split(/[^a-z0-9.]+/).filter(Boolean);
  let got = 0, all = 0;
  for (const w of words) {
    const weight = FILLER.has(w) ? .25 : 1; all += weight;
    const st = stem(w);
    const hit = hay.includes(w) ? 1 : st.length > 2 && hay.includes(st) ? .95
      : (ALIKE.find(g => g.includes(w) || g.includes(st)) || []).some(x => hay.includes(x)) ? .8
      : hw.some(x => near(w, x)) ? .75
      : w.length >= 5 && hw.some(x => x.length >= 5 && (x.startsWith(w.slice(0, 5)) || w.startsWith(x.slice(0, 5)))) ? .5 : 0;
    got += hit * weight;
  }
  return all ? got / all : 0;
}
export function searchTargets(targets, q, limit = 8) {
  const id = etsyIdIn(q);
  const words = String(q || "").toLowerCase().split(/[^a-z0-9.]+/).filter(Boolean);
  if (!words.length) return [];
  if (id) return (targets || []).filter(t => t.etsyId === id).slice(0, limit);
  return (targets || []).map(t => ({ t, s: searchScore(hayOf(t), words) })).filter(x => x.s >= .5)
    .sort((a, b) => (b.s - a.s) || ((b.t.owed ? 1 : 0) - (a.t.owed ? 1 : 0))).slice(0, limit).map(x => ({ ...x.t, match: x.s }));
}

/* The listing as Etsy has it now: whether it is on sale (then buyers see the
   new photos at once), and how many photos it holds. `known` is false for a
   number someone pasted: one that is on sale is then checked to be this shop's
   own (another shop's expired or draft listing isn't shown to us at all). */
export async function etsyNow(id, { known = true, getToken } = {}) {
  const d = await etsyGet(`/api/etsy?action=renewal_listing&listing_id=${id}&_=${Date.now()}`, getToken);
  const l = d.listing || {};
  const state = String(l.state || "").toLowerCase();
  if (!known && state === "active") {
    const r = await fetch(`/api/etsy?action=link_check&listing_id=${id}&_=${Date.now()}`, { headers: await tokenHeader(getToken), cache: "no-store" });
    const c = await r.json().catch(() => ({}));
    if (!c.ok) throw new Error(c.error || `Etsy didn't answer (${r.status})`);
  }
  const images = (l.images || []).slice().sort((a, b) => (a.rank || 0) - (b.rank || 0));
  return { etsyId: String(id), title: plainTitle(l.title), state, photos: images.length, img: images[0]?.url_570xN || images[0]?.url_fullxfull || "",
    video: (l.videos || []).some(v => v.video_id && v.video_state !== "deleted") };
}

/* What the reshoot leaves on the ERP's copy of the listing, and on its Renew
   card. Kept apart from the saving so each can be checked on its own. */
export const listingAfterShoot = (cur, { images = [], clip = "", replace = true, edit = null }) => ({ ...cur,
  ...(images.length ? { images: replace ? images : [...images, ...(cur.images || []).filter(u => !images.includes(u))] } : {}),
  ...(clip ? { video: clip, videoEdit: edit || null } : {}) });
export function cardAfterShoot(plan, { images = [], clip = "", replace = true, who = "", at = new Date().toISOString() }) {
  const next = { ...plan, shotBy: who,
    ...(images.length ? { newPhotos: replace ? images.length : (plan.newPhotos || 0) + images.length, photosAt: at } : {}),
    ...(clip ? { newVideo: true, videoAt: at } : {}) };
  // The photos were all it asked for: nothing is left for the team, so it goes back to Manav.
  const back = !plan.ready && !!plan.reshoot && !plan.link && !plan.dims && !owesShoot(next);
  if (back) Object.assign(next, { ready: true, readyBy: who, readyAt: at, back: "" });
  // What the card still wants from the team, for the screen to say.
  const left = back || plan.ready ? [] : [
    !!plan.reshoot && plan.shootPhoto !== false && !(next.newPhotos > 0) && "photos",
    !!plan.reshoot && plan.shootVideo !== false && !next.newVideo && "a video",
    !!plan.link && !plan.stockOk && "its stock card",
    !!plan.dims && !plan.dimsSet && "its size",
  ].filter(Boolean);
  return { next, said: back ? "sent-back" : plan.ready ? "with-manav" : "ticked", left };
}

/* Send a piece's photos to the listing it is a reshoot of.
   1. Etsy, when the listing is on our Etsy shop: the photos (ten at most) and
      the video go on, the old ones come off.
   2. The ERP's own copy takes the same photos, so the next time the piece is
      put up or updated anywhere else, that place gets them too. Its
      updated_at is left alone: the Renew tab reads a fresh one as "renewed".
   3. Its Renew card, when Manav has one open for it: the photo step is ticked,
      and a card that asked for nothing else goes back to him to check.
   Answers with what happened, for the screen to say. */
export async function sendReshoot({ target, photos = [], video = null, replace = true, who = "", step = () => {}, getToken }) {
  const use = photos.slice(0, ETSY_PHOTOS);
  let images = use.map(p => p.url), clip = video?.url || "";
  if (target.etsyId) ({ images, video: clip } = await mediaToEtsy({ id: target.etsyId, title: target.title, photos: use, video, replace, step, getToken }));
  step("Saving…");
  const out = { etsy: !!target.etsyId, erp: false, card: "", photos: images.length, video: !!clip, warn: "" };
  try {
    const fresh = (await loadKFresh(LISTINGS_KEY).catch(() => null)) || [];
    const cur = fresh.find(l => target.listing ? l.id === target.listing.id : (!!target.etsyId && etsyIdOf(l) === String(target.etsyId))) || target.listing;
    if (cur && (images.length || clip)) {
      await upsertItemK(LISTINGS_KEY, listingAfterShoot(cur, { images, clip, replace, edit: video?.edit }), { prepend: false });
      out.erp = true;
    }
    if (target.etsyId) {
      const plan = ((await loadKFresh(PLANS_KEY).catch(() => null)) || []).find(p => String(p.id) === String(target.etsyId));
      if (plan?.verdict === "renew") {
        const { next, said, left } = cardAfterShoot(plan, { images, clip, replace, who });
        await upsertItemK(PLANS_KEY, next, { prepend: false });
        out.card = said; out.left = left;
      }
    }
  } catch (e) {
    // The photos are where they were going. Only the note of it didn't save, and the screen says so.
    if (!out.etsy) throw e;
    out.warn = e.message || "the ERP's copy didn't save";
  }
  return out;
}
